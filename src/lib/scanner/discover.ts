import { isRelayConversationDir } from "@/lib/externalRelay/conversationPrivacy";
import { MCP_PROBE_READ_ONLY_ENV } from "@/lib/stateOwnership";
import fs from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import type { FileEntry, ProjectCatalogEntry, RootKey } from "../types";
import { forEachCooperatively, mapCooperatively } from "../cooperative";
import { sessionProjectProjection } from "../session/titleProjection";
import { scheduleTranscriptIndex, type TranscriptIndexFeed } from "../search/transcriptFeed";
import { conversationSearchProjection } from "./conversationSearchProjection";
import { claudeSessionIdFromName, claudeSubagentLineage, isClaudeWorkflowBookkeeping } from "./claudeNative";
import { codexThreadIdFromPath, nativeCodexParentThreadId } from "./codexNative";
import { isOpenclawTranscript } from "./openclawNative";
import { isAntigravityTranscriptPath } from "./antigravityNative";
import { isCopilotTranscriptPath } from "./copilotNative";
import { describe } from "./describe";
import { discoverOpenCodeSessions, type OpenCodeRawEntry } from "./opencodeSessions";
import { isOpenCodeSourcePath, openCodeSessionId } from "./opencodeNative";
import type { ConversationCatalogEntry } from "./conversationCatalog";
import {
  beginProjectCatalogScan,
  isProjectCatalogScanCurrent,
  projectCatalogSnapshotFromRaw,
  type ParsedFileSummary,
  type ProjectCatalogScanToken,
} from "./projectCatalog";
import { projectResolutionStateKey } from "./projectState";
import { EXTS, ROOTS, scanRootEntries } from "./roots";
import { selectSchemeWindow } from "./schemeWindow";
import { cachedTranscriptTurn, transcriptEngineForRoot, transcriptTurnResult } from "./activity";
import {
  canonicalizeTranscriptPaths,
  createTranscriptPathCanonicalizer,
  type TranscriptPathCanonicalizer,
} from "./transcriptIdentity";

export function taskParts(root: string, pathname: string): [string, string, string] | null {
  const parts = path.relative(root, pathname).split(path.sep);
  if (parts.length === 4 && parts[2] === "tasks" && parts[3]?.endsWith(".output")) {
    return [parts[0] ?? "", parts[1] ?? "", parts[3].slice(0, -".output".length)];
  }
  return null;
}

type RawPath = {
  rootName: RootKey;
  root: string;
  path: string;
};

export type RawEntry = (RawPath & { st: fs.Stats }) | OpenCodeRawEntry;

type Roots = Record<RootKey, string>;
type RootEntries = [RootKey, string][];
const DISCOVERY_BATCH_SIZE = 48;
type Discovery = { raw: RawEntry[]; complete: boolean; openCodeMembership?: string | null };
type ResourceScopeSnapshot = {
  files: FileEntry[];
  projectCatalog: ProjectCatalogEntry[];
  complete: boolean;
};
type TranscriptIndexScheduler = (feed: TranscriptIndexFeed) => void;
const DISCOVERY_DIAGNOSTIC_MS = 60_000;
let lastDiscoveryDiagnosticAt = Number.NEGATIVE_INFINITY;

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function discoveryFailure(operation: string, target: string, error: unknown): boolean {
  if (isMissing(error)) return true;
  const now = Date.now();
  if (now - lastDiscoveryDiagnosticAt >= DISCOVERY_DIAGNOSTIC_MS) {
    lastDiscoveryDiagnosticAt = now;
    const detail = error instanceof Error ? `${error.message}${"code" in error && error.code ? ` (${String(error.code)})` : ""}` : String(error);
    console.error(`[scanner discovery] ${operation} failed for ${target}: ${detail}; retaining the last completed scan`);
  }
  return false;
}

/** Preserve directory and root order (including rollout precedence) without
 * allocating a pending promise and a result array for every directory entry. */
async function walkPaths(
  rootName: RootKey, root: string, dir: string,
  visit: (entry: RawPath) => Promise<void> | void,
): Promise<boolean> {
  let entries: fs.Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    return discoveryFailure("read directory", dir, error);
  }
  let complete = true;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".git")) continue;
      if (rootName === "claude-projects" && (entry.name === "tool-results" || isRelayConversationDir(entry.name))) continue;
      if (!await walkPaths(rootName, root, path.join(dir, entry.name), visit)) complete = false;
      continue;
    }
    if (!entry.isFile() || !EXTS.some((ext) => entry.name.endsWith(ext))) continue;
    if (process.env.OPENCODE_DB && isOpenCodeSourcePath(path.join(dir, entry.name))) continue;
    /* An OpenClaw sessions directory holds far more sidecars than transcripts
       (trajectories, ACP streams, checkpoint forks, prompt caches, dated
       backups). Filtering here rather than at hydration keeps them out of the
       resource-scope inventory too, which only checks the `.jsonl` suffix. */
    if (rootName === "openclaw-sessions" && !isOpenclawTranscript(entry.name)) continue;
    /* A Copilot session directory holds checkpoints, file snapshots and
       research notes beside its one transcript, `events.jsonl`. */
    if (rootName === "copilot-sessions" && !isCopilotTranscriptPath(root, path.join(dir, entry.name))) continue;
    /* An Antigravity session directory holds sidecar indexes beside `events.jsonl`. */
    if (rootName === "antigravity-sessions" && !isAntigravityTranscriptPath(root, path.join(dir, entry.name))) continue;
    const pending = visit({ rootName, root, path: path.join(dir, entry.name) });
    if (pending) await pending;
  }
  return complete;
}

async function hydrateRawPath(entry: RawPath, tasksRoot: string, claudeRoots: readonly string[]): Promise<Discovery> {
  const pathname = entry.path;
  let st: fs.Stats;
  try {
    st = await stat(pathname);
  } catch (error) {
    return { raw: [], complete: discoveryFailure("stat file", pathname, error) };
  }
  // Workflow bookkeeping (journal.jsonl event logs, *.meta.json sidecars) lives
  // under a parent session's subagents/ tree but is never a conversation
  // (issue #339). Drop it before it can surface as a phantom card.
  if (entry.rootName === "claude-projects" && isClaudeWorkflowBookkeeping(path.relative(entry.root, pathname))) {
    return { raw: [], complete: true };
  }
  const isTask = entry.rootName === "claude-tasks" ? taskParts(tasksRoot, pathname) : null;
  if (entry.rootName === "claude-tasks" && !isTask) return { raw: [], complete: true };
  if (st.size === 0 && !isTask) return { raw: [], complete: true };
  if (isTask) {
    const [slug, sid, tid] = isTask;
    /* A task whose subagent wrote a transcript is that transcript, whichever
       account's home holds it. */
    for (const claudeRoot of claudeRoots) {
      const twin = path.join(claudeRoot, slug, sid, "subagents", "agent-" + tid + ".jsonl");
      try {
        await fs.promises.access(twin);
        return { raw: [], complete: true };
      } catch (error) {
        if (!isMissing(error)) {
          return { raw: [], complete: discoveryFailure("access task-output twin", twin, error) };
        }
      }
    }
  }
  return { raw: [{ ...entry, st }], complete: true };
}

function deduplicateCodexRollouts<T extends Pick<RawEntry, "rootName" | "root" | "path">>(entries: T[]): T[] {
  const codexRollouts = new Map<string, T>();
  for (const entry of entries) {
    const filename = path.basename(entry.path);
    if (entry.rootName !== "codex-sessions" || !filename.startsWith("rollout-") || !filename.endsWith(".jsonl")) continue;
    const current = codexRollouts.get(filename);
    if (!current || current.root !== entry.root) codexRollouts.set(filename, entry);
  }
  return entries.filter((entry) => {
    const filename = path.basename(entry.path);
    return entry.rootName !== "codex-sessions"
      || !filename.startsWith("rollout-")
      || !filename.endsWith(".jsonl")
      || codexRollouts.get(filename) === entry;
  });
}

function rootEntries(roots: Roots | RootEntries): RootEntries {
  return Array.isArray(roots) ? roots : Object.entries(roots) as RootEntries;
}

/** Rewrites foreign root forms of a transcript onto the roots this scan walked. */
function canonicalizerFor(roots: Roots | RootEntries): TranscriptPathCanonicalizer {
  return createTranscriptPathCanonicalizer(rootEntries(roots).map(([, root]) => root));
}

export function transcriptIndexFeed(
  catalog: readonly ConversationCatalogEntry[],
  complete: boolean,
  projectByPath?: ReadonlyMap<string, string>,
  listedAt?: number,
): TranscriptIndexFeed {
  return {
    complete,
    ...(listedAt === undefined ? {} : { listedAt }),
    /* The full-text transcript index parses per-engine record shapes. OpenClaw
       is excluded because its body parser is not implemented; Copilot user and
       assistant message records are indexed by the Copilot parser. */
    sources: catalog.flatMap((entry) => (entry.engine === "openclaw" || entry.engine === "opencode" ? [] : [{
      path: entry.path,
      project: projectByPath?.get(entry.path) ?? entry.project,
      engine: entry.engine,
      size: entry.size,
      mtimeMs: entry.mtime * 1_000,
    }])),
  };
}

export function publishTranscriptIndexFeed(
  catalog: readonly ConversationCatalogEntry[],
  complete: boolean,
  scanToken: ProjectCatalogScanToken,
  projectByPath?: ReadonlyMap<string, string>,
  scheduler?: TranscriptIndexScheduler,
): void {
  if (process.env[MCP_PROBE_READ_ONLY_ENV] === "1" || !isProjectCatalogScanCurrent(scanToken)) return;
  if (complete && process.env.LLV_FILE_SCANNER_WORKER !== "1") {
    const projected = catalog.map(entry => {
      const project = projectByPath?.get(entry.path) ?? entry.project;
      return project === entry.project ? entry : { ...entry, project };
    });
    void conversationSearchProjection().prepare(projected).catch(() => undefined);
  }
  const publish = scheduler
    ?? (process.env.LLV_FILE_SCANNER_WORKER === "1" ? undefined : scheduleTranscriptIndex);
  publish?.(transcriptIndexFeed(catalog, complete, projectByPath));
}

async function discoverRaw(
  roots: Roots | RootEntries,
  includeOpenCode: boolean,
  onResourcePaths?: (paths: RawPath[]) => void,
): Promise<Discovery> {
  const tasksRoot = (Array.isArray(roots) ? ROOTS : roots)["claude-tasks"];
  const claudeRoots = rootEntries(roots).flatMap(([rootName, root]) => (rootName === "claude-projects" ? [root] : []));
  const raw: RawEntry[] = [];
  let complete = true;
  const hydrate = async (batch: RawPath[]) => {
    const results = await Promise.all(batch.map(entry => hydrateRawPath(entry, tasksRoot, claudeRoots)));
    for (const result of results) {
      if (!result.complete) complete = false;
      raw.push(...result.raw);
    }
  };

  // Only an early resource subscriber needs the complete path inventory
  // before the first stat. Otherwise consume paths as the walk emits them.
  const paths: RawPath[] = [];
  const visit = (entry: RawPath) => {
    paths.push(entry);
    if (!onResourcePaths && paths.length === DISCOVERY_BATCH_SIZE) return hydrate(paths.splice(0));
  };
  for (const [rootName, root] of rootEntries(roots)) {
    if (!await walkPaths(rootName, root, root, visit)) complete = false;
  }
  if (onResourcePaths && complete) {
    onResourcePaths(deduplicateCodexRollouts(paths));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  for (let i = 0; i < paths.length; i += DISCOVERY_BATCH_SIZE) {
    await hydrate(paths.slice(i, i + DISCOVERY_BATCH_SIZE));
  }
  paths.length = 0;
  const native = includeOpenCode ? await discoverOpenCodeSessions() : undefined;
  if (native) raw.push(...native.entries);
  /* Codex account roots follow the legacy root in registry order. A copied
     rollout therefore resolves to its managed-account copy before ranking. */
  return { raw: deduplicateCodexRollouts(raw), complete, openCodeMembership: native?.membership };
}

/* How recently a transcript must have been appended for the window to read its
   tail looking for an open turn. Past it the scanner already calls an open turn
   stalled. */
const OPEN_TURN_PROBE_WINDOW_MS = 180_000;
/* And how many such tails one scan will read. Genuinely just-appended
   transcripts number a handful; the ceiling keeps a pathological corpus (a
   restore that stamps a thousand files with the current time) from turning
   selection into a full-corpus read. */
const OPEN_TURN_PROBE_LIMIT = 32;

/**
 * The scheme bucket for one transcript. A resolved project is the bucket; an
 * unresolved one falls back to the transcript's own directory rather than to a
 * shared `"other"` key, so a path shape the resolver does not recognise can
 * never collapse hundreds of distinct projects into a single 80-card window.
 */
function schemeBucket(entry: RawEntry, projectByPath: ReadonlyMap<string, string>): string {
  const project = projectByPath.get(entry.path);
  if (project && project !== "other") return project;
  return `unresolved:${path.dirname(entry.path)}`;
}

/**
 * Transcripts the operator is working in right now: a registered host owns the
 * file, or turn evidence already held for this exact file identity says the
 * turn is still open. Reads no bytes, so the window can ask it for every
 * discovered transcript.
 */
function isLiveEntry(entry: RawEntry, hosted: ReadonlySet<string> | undefined): boolean {
  if (entry.rootName === "opencode-sessions") return false;
  if (hosted?.has(entry.path)) return true;
  if (!entry.path.endsWith(".jsonl")) return false;
  const turn = cachedTranscriptTurn(entry.path, entry.st.size, entry.st.mtimeMs, transcriptEngineForRoot(entry.rootName));
  return turn?.state === "busy";
}

/**
 * Reads the tail of the newest just-appended transcripts the window left out,
 * so an open turn nobody has evidence for yet still keeps its card. The reads
 * prime the very cache `isLiveEntry` and the rest of the scan consult, and they
 * yield between files. Reports whether any of them turned out to be open.
 */
async function primeElidedOpenTurns(ranked: readonly RawEntry[], selected: ReadonlySet<string>): Promise<boolean> {
  const horizon = Date.now() - OPEN_TURN_PROBE_WINDOW_MS;
  const candidates: Exclude<RawEntry, OpenCodeRawEntry>[] = [];
  for (const entry of ranked) {
    if (candidates.length >= OPEN_TURN_PROBE_LIMIT) break;
    if (entry.rootName === "opencode-sessions" || selected.has(entry.path) || !entry.path.endsWith(".jsonl") || entry.st.mtimeMs <= horizon) continue;
    const engine = transcriptEngineForRoot(entry.rootName);
    if (!cachedTranscriptTurn(entry.path, entry.st.size, entry.st.mtimeMs, engine)) candidates.push(entry);
  }
  let open = false;
  await forEachCooperatively(candidates, (entry) => {
    const turn = transcriptTurnResult(
      entry.path,
      entry.st.size,
      entry.st.mtimeMs,
      transcriptEngineForRoot(entry.rootName),
      false,
    );
    open ||= turn.turn.state === "busy";
  });
  return open;
}

function cappedEntries(
  ranked: RawEntry[],
  projectByPath: ReadonlyMap<string, string>,
  hosted?: ReadonlySet<string>,
): RawEntry[] {
  return selectSchemeWindow(
    ranked,
    (entry) => schemeBucket(entry, projectByPath),
    undefined,
    { protect: (entry) => isLiveEntry(entry, hosted) },
  );
}

function resourceActivity(previous: FileEntry | undefined, mtime: number, size: number): Pick<FileEntry, "activity" | "activityReason"> {
  const age = Date.now() / 1000 - mtime;
  if (previous?.size === size && previous.mtime === mtime) {
    if (previous.activityReason === "jsonl_turn_open" || previous.activityReason === "jsonl_turn_stalled") {
      return age < 180
        ? { activity: "live", activityReason: "jsonl_turn_open" }
        : { activity: "stalled", activityReason: "jsonl_turn_stalled" };
    }
    if (previous.activityReason === "jsonl_turn_completed") {
      return age < 900
        ? { activity: "recent", activityReason: "jsonl_turn_completed" }
        : { activity: "idle", activityReason: "jsonl_turn_completed" };
    }
  }
  if (age < 20) return { activity: "live", activityReason: "mtime_fresh" };
  if (age < 900) return { activity: "recent", activityReason: "mtime_recent" };
  return { activity: "idle", activityReason: "mtime_old" };
}

/** Placeholder card labels for the resource scope, which names a transcript
    before any of its bytes have been read. */
const ENGINE_LABEL = { codex: "Codex", claude: "Claude", openclaw: "OpenClaw", copilot: "Copilot", antigravity: "Antigravity" } as const;

function resourceScopeFromPaths(raw: RawPath[], baseline?: ResourceScopeSnapshot): ResourceScopeSnapshot {
  const previousByPath = new Map((baseline?.files ?? []).map((entry) => [entry.path, entry] as const));
  const conversations = raw.filter((entry) => entry.rootName !== "claude-tasks" && entry.path.endsWith(".jsonl"));
  const files = conversations.map((entry): FileEntry => {
    const previous = previousByPath.get(entry.path);
    const engine = entry.rootName === "codex-sessions"
      ? "codex" as const
      : entry.rootName === "openclaw-sessions" ? "openclaw" as const
        : entry.rootName === "copilot-sessions" ? "copilot" as const
          : entry.rootName === "antigravity-sessions" ? "antigravity" as const : "claude" as const;
    const mtime = previous?.mtime ?? Date.now() / 1000;
    const size = previous?.size ?? 1;
    const activity = resourceActivity(previous, mtime, size);
    const filename = path.basename(entry.path);
    return {
      path: entry.path,
      root: entry.rootName,
      name: path.relative(entry.root, entry.path),
      project: previous?.project ?? "other",
      projectName: previous?.projectName,
      projectUnresolved: previous?.projectUnresolved,
      cwd: previous?.cwd,
      sessionStartedAt: previous?.sessionStartedAt,
      nativeParentThreadId: previous?.nativeParentThreadId,
      nativeForkSourceThreadId: previous?.nativeForkSourceThreadId,
      projectRoot: previous?.projectRoot,
      worktree: previous?.worktree,
      title: previous?.title ?? (filename.startsWith("agent-") ? `Subagent ${filename.slice(6).split(".")[0]}` : `${ENGINE_LABEL[engine]} session`),
      engine,
      kind: previous?.kind ?? (filename.startsWith("agent-") ? "subagent" : "session"),
      fmt: engine,
      parent: previous?.parent ?? null,
      mtime,
      size,
      ...activity,
      proc: previous?.proc ?? null,
      pid: previous?.pid ?? null,
      model: null,
      pendingQuestion: null,
      waitingInput: null,
    };
  });
  return {
    files,
    projectCatalog: baseline?.projectCatalog ?? [],
    complete: true,
  };
}

async function canonicalProjectCatalog(
  projectByPath: ReadonlyMap<string, string>,
  conversationCatalog: readonly ConversationCatalogEntry[],
  excludedSummaryPaths?: ReadonlySet<string>,
  sourceCatalog: readonly ProjectCatalogEntry[] = [],
  canonicalizePath: TranscriptPathCanonicalizer = (pathname) => pathname,
): Promise<{ projectByPath: Map<string, string>; projectCatalog: ProjectCatalogEntry[] }> {
  const canonicalByPath = new Map(projectByPath);
  const registryProjection = sessionProjectProjection(true);
  /* The registry records whichever root form was current when a generation was
     written; discovery walks one canonical form. Without the rewrite the
     registry's authoritative project attribution silently misses every
     conversation whose account home symlinks into the shared store. */
  await forEachCooperatively([...registryProjection.projectByPath], ([pathname, project]) => {
    const canonical = canonicalizePath(pathname);
    if (canonicalByPath.has(canonical) && !openCodeSessionId(canonical)) canonicalByPath.set(canonical, project);
  });
  const groups = new Map<string, ProjectCatalogEntry>();
  const sourceMetadata = new Map<string, Pick<ProjectCatalogEntry, "projectRoot" | "displayName">>();
  await forEachCooperatively(sourceCatalog, (entry) => {
    sourceMetadata.set(entry.project, {
      projectRoot: entry.projectRoot,
      displayName: entry.displayName,
    });
  });
  await forEachCooperatively(conversationCatalog, (entry) => {
    if (excludedSummaryPaths?.has(entry.path)) return;
    const project = canonicalByPath.get(entry.path) ?? entry.project;
    const sourceProject = projectByPath.get(entry.path) ?? entry.project;
    const source = sourceMetadata.get(sourceProject);
    const projectedMetadata = registryProjection.projectMetadataByPath.get(entry.path);
    const group = groups.get(project) ?? {
      project,
      displayName: projectedMetadata?.displayName ?? source?.displayName ?? entry.projectName,
      smt: 0,
      conversations: 0,
    };
    group.smt = Math.max(group.smt, entry.mtime);
    group.conversations += 1;
    const projectRoot = projectedMetadata?.projectRoot ?? source?.projectRoot;
    if (!group.projectRoot && projectRoot) group.projectRoot = projectRoot;
    groups.set(project, group);
  });
  return {
    projectByPath: canonicalByPath,
    projectCatalog: [...groups.values()].sort((a, b) => b.smt - a.smt || a.project.localeCompare(b.project)),
  };
}

/** Finished subagents one parent brings into the window beside it, newest
    first, and the most a whole scan adds for them. */
const NATIVE_CHILDREN_PER_PARENT = 40;
const NATIVE_CHILDREN_PER_SCAN = 400;

/**
 * Keeps an engine-native family together across the scheme window.
 *
 * The window ranks transcripts by recency, so it can hold a subagent whose
 * parent was elided, or a parent whose finished subagents were. The first
 * would draw a subagent with no conversation to stand under, the second would
 * lose the only way to its transcript. Both ride along, children within a
 * bound. A parent is matched by its native session id, which is the one part of
 * its path an account switch keeps, and a Codex fork also answers for the
 * threads it was forked from.
 */
function nativeFamilies(
  raw: readonly RawEntry[],
  rawByCodexThread: ReadonlyMap<string, RawEntry>,
  summaryByPath: ReadonlyMap<string, ParsedFileSummary> | undefined,
  demoted: ReadonlySet<string> | undefined,
): (selected: RawEntry[], paths: Set<string>) => Promise<void> {
  const sessionsById = new Map<string, RawEntry>();
  const childrenByParent = new Map<string, RawEntry[]>();
  const taken = new Map<string, number>();
  let total = 0;
  let indexed = false;
  /* `path.relative` for the whole corpus, without resolving both paths each time. */
  const nameOf = (entry: RawEntry) => entry.path.startsWith(entry.root + path.sep)
    ? entry.path.slice(entry.root.length + path.sep.length) : path.relative(entry.root, entry.path);
  const parentKeyOf = (entry: RawEntry, readHeader: boolean): string | null => {
    if (entry.rootName === "claude-projects") {
      if (!entry.path.includes(`${path.sep}subagents${path.sep}`)) return null;
      const lineage = claudeSubagentLineage(nameOf(entry));
      return lineage ? `claude:${lineage.parentSessionId}` : null;
    }
    if (entry.rootName !== "codex-sessions" || !entry.path.endsWith(".jsonl")) return null;
    const persisted = summaryByPath?.get(entry.path)?.nativeParentThreadId;
    const parentThreadId = persisted === undefined && readHeader
      ? nativeCodexParentThreadId(entry.path, entry.st.size, entry.st.mtimeMs)
      : persisted;
    return parentThreadId ? `codex:${parentThreadId}` : null;
  };
  const ownKeysOf = (entry: RawEntry): string[] => {
    if (entry.rootName === "claude-projects") {
      const sid = claudeSessionIdFromName(nameOf(entry));
      return sid ? [`claude:${sid}`] : [];
    }
    if (entry.rootName !== "codex-sessions") return [];
    const keys: string[] = [];
    let threadId = codexThreadIdFromPath(entry.path);
    while (threadId && !keys.includes(`codex:${threadId}`)) {
      keys.push(`codex:${threadId}`);
      const generation = rawByCodexThread.get(threadId);
      threadId = generation ? summaryByPath?.get(generation.path)?.nativeForkSourceThreadId ?? null : null;
    }
    return keys;
  };
  return async (selected, paths) => {
    if (!indexed) {
      indexed = true;
      await forEachCooperatively(raw, (entry) => {
        if (entry.rootName === "claude-projects") {
          for (const key of ownKeysOf(entry)) if (!sessionsById.has(key)) sessionsById.set(key, entry);
        }
        /* The whole corpus is indexed from cached headers alone. */
        const key = parentKeyOf(entry, false);
        if (!key || demoted?.has(entry.path)) return;
        const children = childrenByParent.get(key);
        if (children) children.push(entry);
        else childrenByParent.set(key, [entry]);
      });
    }
    const include = (entry: RawEntry) => {
      paths.add(entry.path);
      selected.push(entry);
    };
    /* Entries pushed here are visited in the same pass, so a grandparent and a
       subagent's own subagents follow without another walk. */
    await forEachCooperatively(selected, (entry) => {
      const parentKey = parentKeyOf(entry, true);
      const parent = parentKey
        ? parentKey.startsWith("codex:") ? rawByCodexThread.get(parentKey.slice("codex:".length)) : sessionsById.get(parentKey)
        : undefined;
      if (parent && !paths.has(parent.path)) include(parent);
      for (const key of ownKeysOf(entry)) {
        for (const child of childrenByParent.get(key) ?? []) {
          if (total >= NATIVE_CHILDREN_PER_SCAN || (taken.get(key) ?? 0) >= NATIVE_CHILDREN_PER_PARENT) break;
          if (paths.has(child.path)) continue;
          taken.set(key, (taken.get(key) ?? 0) + 1);
          total += 1;
          include(child);
        }
      }
    });
  };
}

async function entriesFromRaw(
  raw: RawEntry[],
  projectByPath?: ReadonlyMap<string, string>,
  demotedInput?: ReadonlySet<string>,
  pinInput?: ReadonlySet<string>,
  summaryByPath?: ReadonlyMap<string, ParsedFileSummary>,
  canonicalizePath: TranscriptPathCanonicalizer = (pathname) => pathname,
  hosted?: ReadonlySet<string>,
): Promise<{ files: FileEntry[]; pinOverlayPaths?: string[] }> {
  const stateKey = projectResolutionStateKey();
  /* Demotion and pins arrive as registry paths, which may name a discovered
     transcript through an account home that symlinks into the shared store.
     Comparing those raw against the walked corpus made a live conversation
     miss its pin and — far worse — kept its own archived-predecessor demotion,
     which ranks below every current transcript and drops the card (issue #942). */
  const demoted = canonicalizeTranscriptPaths(demotedInput, canonicalizePath);
  const pin = canonicalizeTranscriptPaths(pinInput, canonicalizePath);
  raw.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const rawByCodexThread = new Map<string, RawEntry>();
  await forEachCooperatively(raw, (entry) => {
    if (entry.rootName !== "codex-sessions" || !entry.path.endsWith(".jsonl")) return;
    const threadId = codexThreadIdFromPath(entry.path);
    if (threadId) rawByCodexThread.set(threadId, entry);
  });
  /* Demoted transcripts (archived migration predecessors — their conversation
     lives on under a successor path) rank below every current transcript for
     the recency cap: an account-migration wave must not eat half the cap and
     churn live conversations in and out of the feed on every poll. */
  const ranked = demoted?.size
    ? [...raw.filter((entry) => !demoted.has(entry.path)), ...raw.filter((entry) => demoted.has(entry.path))]
    : raw;
  let selected = cappedEntries(ranked, projectByPath ?? new Map(), hosted);
  if (await primeElidedOpenTurns(ranked, new Set(selected.map((entry) => entry.path)))) {
    selected = cappedEntries(ranked, projectByPath ?? new Map(), hosted);
  }
  const selectedPaths = new Set(selected.map((entry) => entry.path));
  const includeFamilies = nativeFamilies(raw, rawByCodexThread, summaryByPath, demoted);
  await includeFamilies(selected, selectedPaths);
  const globalPaths = pin?.size ? new Set(selectedPaths) : undefined;
  const rawByPath = pin?.size ? new Map(raw.map((entry) => [entry.path, entry] as const)) : null;
  /* Deep-link targets ride along even when demotion or the cap excluded
     them: the client needs the requested entry and its current generation in
     one payload to resolve the conversation id and redirect the link. */
  for (const pinnedPath of pin ?? []) {
    if (selectedPaths.has(pinnedPath)) continue;
    const pinned = rawByPath?.get(pinnedPath);
    if (pinned) {
      selectedPaths.add(pinned.path);
      selected.push(pinned);
    }
  }
  if (globalPaths && selectedPaths.size > globalPaths.size) await includeFamilies(selected, selectedPaths);
  const files = await mapCooperatively<RawEntry, FileEntry>(selected, (entry) => {
    const meta = summaryByPath?.get(entry.path) ?? (entry.rootName === "opencode-sessions"
      ? entry.description : describe(entry.rootName, entry.root, entry.path, entry.st, stateKey));
    return {
      path: entry.path,
      root: entry.rootName,
      name: path.relative(entry.root, entry.path),
      project: projectByPath?.get(entry.path) ?? meta.project,
      projectName: meta.projectName,
      projectUnresolved: meta.projectUnresolved,
      worktree: meta.worktree,
      cwd: meta.cwd,
      sessionStartedAt: meta.sessionStartedAt,
      nativeParentThreadId: meta.nativeParentThreadId,
      nativeForkSourceThreadId: meta.nativeForkSourceThreadId,
      projectRoot: meta.projectRoot,
      title: meta.title,
      engine: meta.engine,
      kind: meta.kind,
      fmt: meta.fmt,
      parent: null,
      mtime: entry.st.mtimeMs / 1000,
      size: entry.st.size,
      activity: "idle",
      proc: null,
      pid: null,
      model: null,
      pendingQuestion: null,
      waitingInput: null,
    };
  });
  const pinOverlayPaths = globalPaths
    ? selected.filter((entry) => !globalPaths.has(entry.path)).map((entry) => entry.path)
    : [];
  return { files, ...(pinOverlayPaths.length ? { pinOverlayPaths } : {}) };
}

export async function discoverFilesWithProjectCatalog(
  roots?: Roots | RootEntries,
  _selectedProject?: string,
  options: {
    persist?: boolean;
    persistIndex?: boolean;
    demote?: ReadonlySet<string>;
    loadDemote?: () => ReadonlySet<string>;
    pin?: ReadonlySet<string>;
    /** Transcripts a live host owns right now; the scheme window never elides
        them (issue #942). */
    hosted?: ReadonlySet<string>;
    resourceBaseline?: ResourceScopeSnapshot;
    onResourceSnapshot?: (snapshot: ResourceScopeSnapshot) => void;
    /** Carries the uncapped catalog across the file-scanner process boundary. */
    transportConversationCatalog?: boolean;
    /** Focused-test seam for observing the non-awaited transcript index feed. */
    transcriptIndexScheduler?: TranscriptIndexScheduler;
  } = {},
): Promise<{
  files: FileEntry[];
  projectCatalog: ProjectCatalogEntry[];
  conversationCatalog?: ConversationCatalogEntry[];
  pinOverlayPaths?: string[];
  openCodeMembership?: string | null;
  complete: boolean;
}> {
  const scanToken = beginProjectCatalogScan(options.persist !== false || options.persistIndex === true);
  const scanRoots = roots ?? scanRootEntries();
  const discovery = await discoverRaw(
    scanRoots,
    roots === undefined,
    options.onResourceSnapshot
      ? (paths) => options.onResourceSnapshot!(resourceScopeFromPaths(paths, options.resourceBaseline))
      : undefined,
  );
  const canonicalizePath = canonicalizerFor(scanRoots);
  const demote = canonicalizeTranscriptPaths(options.demote ?? options.loadDemote?.(), canonicalizePath);
  const snapshot = await projectCatalogSnapshotFromRaw(discovery.raw, {
    persist: options.persist,
    persistIndex: options.persistIndex,
    excludedSummaryPaths: demote,
    scanToken,
    complete: discovery.complete,
  });
  const { projectCatalog, projectByPath } = await canonicalProjectCatalog(
    snapshot.projectByPath,
    snapshot.conversationCatalog,
    demote,
    snapshot.projectCatalog,
    canonicalizePath,
  );
  const entries = await entriesFromRaw(
    discovery.raw,
    projectByPath,
    demote,
    options.pin,
    snapshot.summaryByPath,
    canonicalizePath,
    canonicalizeTranscriptPaths(options.hosted, canonicalizePath),
  );
  publishTranscriptIndexFeed(
    snapshot.conversationCatalog,
    snapshot.complete,
    scanToken,
    projectByPath,
    options.transcriptIndexScheduler,
  );
  return {
    ...entries,
    projectCatalog,
    ...(options.transportConversationCatalog
      ? {
          conversationCatalog: snapshot.conversationCatalog.map((entry) => {
            const project = projectByPath.get(entry.path) ?? entry.project;
            return project === entry.project ? entry : { ...entry, project };
          }),
        }
      : {}),
    complete: snapshot.complete,
    openCodeMembership: discovery.openCodeMembership,
  };
}

export async function discoverFiles(
  roots?: Roots | RootEntries,
  demote?: ReadonlySet<string>,
  pin?: ReadonlySet<string>,
  hosted?: ReadonlySet<string>,
): Promise<FileEntry[]> {
  const scanToken = beginProjectCatalogScan(false);
  const scanRoots = roots ?? scanRootEntries();
  const discovery = await discoverRaw(scanRoots, roots === undefined);
  const canonicalizePath = canonicalizerFor(scanRoots);
  const snapshot = await projectCatalogSnapshotFromRaw(discovery.raw, { persist: false, scanToken, complete: discovery.complete });
  const { projectByPath } = await canonicalProjectCatalog(
    snapshot.projectByPath,
    snapshot.conversationCatalog,
    undefined,
    snapshot.projectCatalog,
    canonicalizePath,
  );
  const entries = await entriesFromRaw(
    discovery.raw,
    projectByPath,
    demote,
    pin,
    snapshot.summaryByPath,
    canonicalizePath,
    canonicalizeTranscriptPaths(hosted, canonicalizePath),
  );
  publishTranscriptIndexFeed(snapshot.conversationCatalog, snapshot.complete, scanToken, projectByPath);
  return entries.files;
}

/** Cold-start fallback for the list/search route. It builds only lightweight
 * catalog metadata and leaves the scheme processing pipeline untouched. */
export async function refreshConversationCatalog(roots?: Roots | RootEntries): Promise<void> {
  const scanToken = beginProjectCatalogScan(false);
  const discovery = await discoverRaw(roots ?? scanRootEntries(), roots === undefined);
  const snapshot = await projectCatalogSnapshotFromRaw(discovery.raw, { persist: false, scanToken, complete: discovery.complete });
  publishTranscriptIndexFeed(snapshot.conversationCatalog, snapshot.complete, scanToken, snapshot.projectByPath);
}
