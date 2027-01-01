import { lstat } from "node:fs/promises";
import path from "node:path";

import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import type { readConversationEntry } from "@/lib/agent/registry";
import { overlayAttentionDismissals } from "@/lib/attention/dismissals";
import { UNRESOLVED_PROJECT } from "@/lib/projects/identity";
import { applyEntryTitle } from "@/lib/session/titleStore";
import type { FileEntry, RootKey } from "@/lib/types";
import { transcriptEngineForRoot } from "./activity";
import { catalogEntryToFileEntry } from "./conversationCatalog";
import { describeTranscriptHeader, subagentSidecarPath } from "./describe";
import type { FileDescriptionIdentity } from "./fileIdentity";
import { readProjectCatalogFile } from "./projectCatalogStore";
import { pathAllowedWithRoots, scanRootEntries } from "./roots";
import { applyTranscriptFacts, readTranscriptFacts, storedTranscriptFacts, type TranscriptFacts } from "./transcriptFacts";
import { createTranscriptPathCanonicalizer } from "./transcriptIdentity";
import { withOpenTranscript, withTranscriptWindow, type OpenTranscript } from "./transcriptWindow";

export type EntryTarget = Extract<Awaited<ReturnType<typeof readConversationEntry>>, { path: string }>;

type ConversationRootKey = Exclude<RootKey, "claude-tasks">;

interface Description {
  header: { title: string; worktree?: string; kind: string; fmt: FileEntry["fmt"] };
  /** What the file itself says about its project. */
  project: { project?: string; cwd?: string };
  facts: TranscriptFacts;
}

/** The catalog row as an unfinished entry, for the readers that take one. */
function bareEntry(root: ConversationRootKey, directory: string, pathname: string, identity: FileDescriptionIdentity, header: Description["header"]) {
  return catalogEntryToFileEntry({
    ...header, project: UNRESOLVED_PROJECT, engine: transcriptEngineForRoot(root), root, name: path.relative(directory, pathname),
    path: pathname, firstPrompt: "", size: identity.size, mtime: identity.mtimeMs / 1000,
  });
}

/** What the last catalog pass wrote about exactly this file, or the same facts
    from at most 64 KiB of its head, its tail and its sidecar each. Null while
    the file is being replaced. */
async function describeTranscript(root: ConversationRootKey, directory: string, pathname: string, transcript: OpenTranscript): Promise<Description | null> {
  const { identity } = transcript;
  const row = readProjectCatalogFile(pathname, identity);
  const stored = storedTranscriptFacts(row?.facts);
  if (row && stored?.questionProven) {
    return { header: { title: row.title!, worktree: row.worktree, kind: row.kind, fmt: row.fmt! }, project: { project: row.project, cwd: row.cwd ?? undefined }, facts: stored };
  }
  const window = await transcript.read();
  if (!window) return null;
  return withTranscriptWindow(window, () => {
    const { metadata } = describeTranscriptHeader(root, pathname, transcript.stat, { ...identity, complete: true });
    const header = { title: metadata.title, kind: metadata.kind, fmt: metadata.fmt };
    return {
      header, project: row ? { project: row.project } : { cwd: metadata.cwd },
      facts: readTranscriptFacts(bareEntry(root, directory, pathname, identity, header), { tailOnly: window.clipped }),
    };
  });
}

/** Describes one transcript from its own catalog row or its own bytes, and its
    keyed registry record. Nothing is discovered, linked or listed, so the work
    grows with this conversation only. A reading this path cannot establish is
    left out of the answer, and a board row the client already holds keeps it. */
export async function describeEntry(target: EntryTarget, signal: AbortSignal) {
  const roots = scanRootEntries();
  if (!target.path.endsWith(".jsonl") || !pathAllowedWithRoots(target.path, roots)) return null;
  const pathname = createTranscriptPathCanonicalizer(roots.map(([, directory]) => directory))(target.path);
  const root = roots.filter((entry): entry is [ConversationRootKey, string] => entry[0] !== "claude-tasks" && pathname.startsWith(entry[1] + path.sep))
    .sort((left, right) => right[1].length - left[1].length)[0];
  if (!root) return null;
  const engine = transcriptEngineForRoot(root[0]);
  const registered = target.kind === "ready" ? target : null;
  if (registered && registered.engine !== engine) return null;
  return withOpenTranscript(pathname, subagentSidecarPath(root[0], pathname), signal, async (transcript) => {
    const described = await describeTranscript(root[0], root[1], pathname, transcript);
    signal.throwIfAborted();
    if (!described) throw new Error("the transcript was replaced while it was read");
    return entryAnswer(registered, bareEntry(root[0], root[1], pathname, transcript.identity, described.header), described, transcript);
  });
}

function entryAnswer(registered: Extract<EntryTarget, { kind: "ready" }> | null, file: Partial<FileEntry> & FileEntry, described: Description, transcript: OpenTranscript) {
  const pathname = file.path;
  const mtime = file.mtime;
  const profile = registered?.profile ?? null;
  const project = conversationProjectKey(registered?.ownership, profile, described.project);
  file.project = project ?? UNRESOLVED_PROJECT;
  file.pid = registered?.pid ?? null;
  if (file.pid !== null) file.proc = "running";
  applyTranscriptFacts(file, described.facts);
  if (registered) {
    file.conversationId = registered.id;
    file.generation = registered.generation;
    if (profile?.cwd) file.cwd = profile.cwd;
    file.title = profile?.title ?? file.title;
    file.launchModel = profile?.model ?? file.launchModel;
    file.effort = profile?.effort ?? file.effort;
    file.goal = profile?.goal ?? file.goal;
    file.plan = profile?.plan ?? file.plan;
    file.pendingPermission = registered.permission;
    const kill = registered.memory?.lastKill;
    if (kill) file.memoryKill = { at: kill.at, limitBytes: kill.limitBytes, limit: kill.limit, fatal: kill.fatal };
    if (registered.diedAt) {
      file.proc = "killed";
      file.activityReason = "registry_terminal";
      file.activity = Date.now() / 1000 - mtime < 900 ? "recent" : "idle";
      file.authoritativeTurn = { state: "terminal", source: "lifecycle", terminalAt: registered.diedAt };
    }
  }
  file.title = file.title.slice(0, 2_048);
  applyEntryTitle(file, registered?.aliases ?? [], registered?.paths ?? []);
  const dismissalRead = overlayAttentionDismissals([file]);

  const answer: Partial<FileEntry> = file;
  delete answer.parent;
  delete answer.waitingInput;
  if (!registered?.diedAt && file.pid === null) {
    delete answer.pid;
    delete answer.proc;
    delete answer.pendingQuestion;
  }
  for (const key of ["model", "launchModel", "effort", "ctx", "plan", "goal", "lastTurn", "pendingWakeup"] as const) if (answer[key] == null) delete answer[key];

  const { stat } = transcript;
  const unchanged = async () => {
    const after = await lstat(pathname).catch(() => null);
    return after !== null && after.isFile() && after.dev === stat.dev && after.ino === stat.ino && after.size >= stat.size
      && (after.size > stat.size || after.ctimeMs === stat.ctimeMs);
  };
  /* What waits on the operator is settled only when the transcript says so and
     the record of what they already dismissed could be read. */
  return { file: answer, project, stat, unchanged, attention: { complete: described.facts.questionProven && dismissalRead } };
}
