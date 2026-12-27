import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";

import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import type { readConversationEntry } from "@/lib/agent/registry";
import { overlayAttentionDismissals } from "@/lib/attention/dismissals";
import { UNRESOLVED_PROJECT } from "@/lib/projects/identity";
import { applyEntryTitle } from "@/lib/session/titleStore";
import type { FileEntry } from "@/lib/types";
import { transcriptEngineForRoot, warmTranscriptTail } from "./activity";
import { catalogEntryToFileEntry, conversationCatalogEntry } from "./conversationCatalog";
import { describe } from "./describe";
import { pendingQuestionFor } from "./questions";
import { pathAllowedWithRoots, scanRootEntries } from "./roots";
import { hydrateTranscriptFacts } from "./transcriptFacts";
import { createTranscriptPathCanonicalizer } from "./transcriptIdentity";

export type EntryTarget = Extract<Awaited<ReturnType<typeof readConversationEntry>>, { path: string }>;

/** The file itself, never what a link at that name points to. */
async function regularFile(pathname: string): Promise<Stats | null> {
  const found = await lstat(pathname).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  return found?.isFile() ? found : null;
}

/** Describes one transcript from its own header, its tail window and its keyed
    registry record. Nothing is discovered, linked or listed, so the work grows
    with this conversation only. A reading this path cannot establish is left
    out of the answer, and a board row the client already holds keeps it. */
export async function describeEntry(target: EntryTarget, signal: AbortSignal) {
  const roots = scanRootEntries();
  if (!target.path.endsWith(".jsonl") || !pathAllowedWithRoots(target.path, roots)) return null;
  const pathname = conversationCatalogEntry(target.path) ? target.path
    : createTranscriptPathCanonicalizer(roots.map(([, directory]) => directory))(target.path);
  const root = roots.filter(([name, directory]) => name !== "claude-tasks" && pathname.startsWith(directory + path.sep))
    .sort((left, right) => right[1].length - left[1].length)[0];
  if (!root) return null;
  const engine = transcriptEngineForRoot(root[0]);
  const registered = target.kind === "ready" ? target : null;
  if (registered && registered.engine !== engine) return null;

  // A live agent appends while this reads. Take the window again on a newer
  // size; after the third the answer stands without turn evidence.
  let before: Stats | null = null;
  let complete = false;
  for (let attempt = 0; !complete && attempt < 3; attempt += 1) {
    signal.throwIfAborted();
    before = await regularFile(pathname);
    if (!before) return null;
    complete = await warmTranscriptTail(pathname, before);
  }
  if (!before) return null;

  const catalogued = conversationCatalogEntry(pathname);
  const size = before.size;
  const mtime = before.mtimeMs / 1000;
  let native = catalogued;
  if (!native) {
    const header = describe(root[0], root[1], pathname, before, undefined, undefined, { readOnly: true });
    if (header.engine !== engine) return null;
    native = { project: UNRESOLVED_PROJECT, worktree: header.worktree, title: header.title, engine, kind: header.kind,
      fmt: header.fmt, root: root[0], name: path.relative(root[1], pathname), path: pathname, firstPrompt: "", size, mtime };
  }
  const profile = registered?.profile ?? null;
  const project = conversationProjectKey(registered?.ownership, profile, catalogued ? { project: catalogued.project } : {});
  const file: Partial<FileEntry> & ReturnType<typeof catalogEntryToFileEntry> =
    catalogEntryToFileEntry({ ...native, project: project ?? UNRESOLVED_PROJECT, size, mtime });
  file.pid = registered?.pid ?? null;
  if (file.pid !== null) file.proc = "running";
  if (complete) {
    hydrateTranscriptFacts(file, { tailOnly: true });
    if (file.pid !== null) file.pendingQuestion = pendingQuestionFor(file);
  }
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
  overlayAttentionDismissals([file]);

  const answer: Partial<FileEntry> = file;
  delete answer.parent;
  delete answer.waitingInput;
  if (!registered?.diedAt && file.pid === null) {
    delete answer.pid;
    delete answer.proc;
    delete answer.pendingQuestion;
  }
  for (const key of ["model", "launchModel", "effort", "ctx", "plan", "goal"] as const) if (answer[key] == null) delete answer[key];

  const { dev, ino } = before;
  const unchanged = async () => {
    const after = await regularFile(pathname);
    return after?.dev === dev && after.ino === ino;
  };
  return { file: answer, project, unchanged, attention: { complete } };
}
