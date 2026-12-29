import { redactMediaText } from "@/lib/externalRelay/mediaPrivacy";
import { worktreeMapStore, projectCurationStore, readProjectDocument, projectStoreSignature } from "@/lib/projects/persistence";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { systemScheduler, type DeadlineScheduler } from "@/lib/deadline";

import { outerWorktreeRoot } from "@/lib/projects/worktreeChain";
import { readWorktreeRecoveries } from "@/lib/projects/worktreeRecoveryStore";

import { stateDir } from "@/lib/configDir";
import { canonicalProject, projectAliasSnapshot } from "@/lib/projects/aliases";
import { readStateCollectionsRows } from "@/lib/state/sqliteStateStore";
import {
  directoryProjectId,
  displayNameFromProjectIdentity,
  isCanonicalProjectId,
  projectIdentityFromDirectory,
  projectIdentityFromRepositoryRoot,
  repositoryRootForPath,
  UNRESOLVED_PROJECT,
  UNRESOLVED_PROJECT_NAME,
  gitMetadataText,
} from "@/lib/projects/identity";

import type { Engine, Fmt, RootKey, TranscriptEngine } from "../types";
import { cleanTitle } from "../title";
import { globalCache } from "./caches";
import { nativeCodexSessionMetaResult } from "./codexNative";
import { HEAD_READ_CHUNK_BYTES, headFingerprint, readHead, type HeadReadResult } from "./head";
import { readJsonResult, recordValue, recordsValue, stringValue } from "./json";
import { openclawMessage } from "./openclawNative";
import { copilotWorkspaceTitle } from "./copilotNative";
import { readProjectCatalogFolders } from "./projectCatalogStore";
import { projectResolutionStateKey } from "./projectState";
import { CHECKOUTS_DIRECTORY } from "../checkouts/stageCheckouts";


export interface FileDescription {
  project: string;
  projectName: string;
  projectUnresolved?: true;
  worktree?: string;
  cwd?: string;
  sessionStartedAt?: string | null;
  nativeParentThreadId?: string | null;
  nativeForkSourceThreadId?: string | null;
  projectRoot?: string | null;
  title: string;
  engine: Engine;
  kind: string;
  fmt: Fmt;
}

export interface FileDescriptionIdentity {
  size: number;
  mtimeMs: number;
  sidecarSize: number | null;
  sidecarMtimeMs: number | null;
  complete: boolean;
}

export interface FileDescriptionResult {
  description: FileDescription;
  complete: boolean;
}

/** Everything derived from the transcript (and sidecar) bytes themselves.
    Keyed by file identity alone: reconciliation rewriting flows.json or the
    worktree map must never evict transcript-derived evidence (#287). */
type TranscriptMetadata = {
  cwd?: string;
  sessionStartedAt: string | null;
  nativeParentThreadId: string | null;
  nativeForkSourceThreadId: string | null;
  title: string;
  engine: Engine;
  kind: string;
  fmt: Fmt;
};

type CachedTranscriptMetadata = {
  identity: FileDescriptionIdentity;
  metadata: TranscriptMetadata;
};

/** Project/worktree resolution overlays the transcript metadata. It depends on
    the project-state files (flows, workflows, worktree map), so its cache keys
    on the state revision and the resolved cwd — a flow change recomputes only
    this overlay while transcript metadata stays untouched (#287). */
type ProjectOverlay = {
  project: string;
  projectName: string;
  projectUnresolved?: true;
  worktree?: string;
  projectRoot?: string | null;
};

type CachedProjectOverlay = ProjectOverlay & {
  stateKey: string;
  cwd?: string;
};

/* Earlier issue-171 builds retained full prompts in these global maps. Clear
   them during hot reload so the bounded scheme metadata shape takes effect
   without waiting for a process restart. */
globalCache<unknown>("meta-v4").clear();
globalCache<unknown>("title-v2").clear();
/* The pre-#287 composite description cache keyed transcript metadata on the
   project-state hash, so reconciliation invalidated it corpus-wide. */
globalCache<unknown>("meta-v6").clear();
const transcriptMetaCache = globalCache<CachedTranscriptMetadata>("meta-transcript-v7");
globalCache<unknown>("project-overlay-v1").clear();
const projectOverlayCache = globalCache<CachedProjectOverlay>("project-overlay-v2");
// Title and codex project live in the immutable head of a growing transcript.
// Resolved head values survive append-only growth, while the complete file
// identity invalidates same-size rewrites and truncations. A head that has not
// yet produced a title stays open so growth can still yield one.
export type ConversationSearchText = { title: string | null; firstPrompt: string | null };
type HeadMetadataCache<T> = {
  size: number;
  mtimeMs: number;
  value: T;
  headBytes: number;
  headFingerprint: string;
};
// Only a long-lived scanner can reuse per-path metadata across scans. In a
// one-shot worker the catalog already holds the derived summary, while the
// title cache alone could keep a full first prompt per file until exit.
const singlePass = process.env.LLV_FILE_SCANNER_WORKER === "1";
const titleCache = globalCache<HeadMetadataCache<string | null>>("title-v5");
/* Search text can be large and belongs to the list/search path. Its bounded
   cache lives with the search index; page hydration reads only its visible rows. */
globalCache<unknown>("conversation-search-v1").clear();
/* Subsumed by the split project-overlay cache above (#287). */
globalCache<unknown>("codex-project-v5").clear();
const repoSlugCache = globalCache<[number, string | null]>("repo-path-from-slug-v1");
/* The cwd follows the same append-only head reuse and rewrite invalidation. */
const cwdCache = globalCache<HeadMetadataCache<string | null>>("claude-cwd-v3");
const sessionStartedAtCache = globalCache<HeadMetadataCache<string | null>>("session-started-at-v1");

const HEAD_BYTES = HEAD_READ_CHUNK_BYTES;

function subagentSidecarPath(rootName: RootKey, pathname: string): string | null {
  if (rootName !== "claude-projects" || !path.basename(pathname).startsWith("agent-") || !pathname.endsWith(".jsonl")) {
    return null;
  }
  return pathname.slice(0, -".jsonl".length) + ".meta.json";
}

export function fileDescriptionIdentity(
  rootName: RootKey,
  pathname: string,
  st: fs.Stats,
): FileDescriptionIdentity {
  const sidecarPath = subagentSidecarPath(rootName, pathname);
  if (!sidecarPath) {
    return { size: st.size, mtimeMs: st.mtimeMs, sidecarSize: null, sidecarMtimeMs: null, complete: true };
  }
  try {
    const sidecar = fs.statSync(sidecarPath);
    return {
      size: st.size,
      mtimeMs: st.mtimeMs,
      sidecarSize: sidecar.size,
      sidecarMtimeMs: sidecar.mtimeMs,
      complete: true,
    };
  } catch (error) {
    return {
      size: st.size,
      mtimeMs: st.mtimeMs,
      sidecarSize: null,
      sidecarMtimeMs: null,
      complete: (error as NodeJS.ErrnoException).code === "ENOENT",
    };
  }
}

function sameFileDescriptionIdentity(left: FileDescriptionIdentity, right: FileDescriptionIdentity): boolean {
  return left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.sidecarSize === right.sidecarSize
    && left.sidecarMtimeMs === right.sidecarMtimeMs;
}

function readSearchHead(pathname: string, size: number): { text: string; read: number } | null {
  try {
    const fd = fs.openSync(pathname, "r");
    try {
      const buf = Buffer.alloc(Math.min(size, HEAD_BYTES));
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      return { text: buf.toString("utf8", 0, read), read };
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const skipTitlePrefixes = ["<", "#", "Caveat:", "{", "[", "This session is being continued"];

export function projectFromSlug(slug: string): string {
  return canonicalProject(slug);
}

/** Memory resolves lossy directory encodings asynchronously, outside synchronous recall. */
export async function projectForClaudeMemorySlug(slug: string): Promise<string> {
  const proof = await uniqueClaudeMemoryPath(slug);
  if (proof.cwd) return projectInfoFromCwd(proof.cwd)?.project ?? projectFromSlug(slug);
  const parentSlug = proof.absent ? worktreeFromSlug(slug)?.parentSlug : undefined;
  if (parentSlug) {
    const trusted = canonicalProject(parentSlug);
    if (trusted !== parentSlug) return trusted;
    const parent = await unambiguousProjectForClaudeMemorySlug(parentSlug);
    if (parent) return parent;
  }
  return projectFromSlug(slug);
}

/** No preferred repository, partial walk or expired proof can admit a raw slug. */
export async function unambiguousProjectForClaudeMemorySlug(slug: string, deadline = Infinity, cachedOnly = false): Promise<string | null> {
  const proof = await uniqueClaudeMemoryPath(slug, deadline);
  return proof.cwd ? (cachedOnly ? cachedProjectInfoFromCwd(proof.cwd) : projectInfoFromCwd(proof.cwd))?.project ?? null : null;
}

export type ClaudeMemoryDirectoryProof = Array<{ path: string; identity: string }>;

function directoryProofIdentity(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/** Validate the directories already examined by a bounded slug proof. No walk. */
export function claudeMemoryDirectoryProofCurrent(proof: ClaudeMemoryDirectoryProof): boolean {
  try { return proof.length > 0 && proof.length <= 256 && proof.every(entry => directoryProofIdentity(fs.statSync(entry.path)) === entry.identity); }
  catch { return false; }
}

export async function claudeMemoryScopeProof(slug: string, deadline: number, scheduler: DeadlineScheduler = systemScheduler): Promise<{ project: string | null; directories: ClaudeMemoryDirectoryProof }> {
  const directories: ClaudeMemoryDirectoryProof = [];
  const proof = await uniqueClaudeMemoryPath(slug, deadline, directories, scheduler);
  return { project: proof.cwd ? cachedProjectInfoFromCwd(proof.cwd)?.project ?? null : null, directories };
}

async function uniqueClaudeMemoryPath(slug: string, deadline = Infinity, directories?: ClaudeMemoryDirectoryProof, scheduler: DeadlineScheduler = systemScheduler): Promise<{ cwd: string | null; absent: boolean }> {
  const unresolved = { cwd: null, absent: false };
  const drive = process.platform === "win32" ? /^([A-Za-z])--/.exec(slug)?.[1] : undefined;
  if (!slug.startsWith("-") && !drive) return unresolved;
  async function read<T>(operation: Promise<T>): Promise<T> {
    if (!Number.isFinite(deadline)) return operation;
    let timer: unknown;
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = scheduler.setTimeout(() => reject(Error("slug identity deadline")), Math.max(0, Math.ceil(deadline - performance.now())));
      })]);
    } finally { scheduler.clearTimeout(timer); }
  }
  const matches: string[] = [];
  let frontier = [{ pathname: drive ? `${drive}:${path.sep}` : path.parse(path.resolve(path.sep)).root, encoded: drive ? `${drive}-` : "" }];
  try {
    for (let depth = 0; depth < 32 && frontier.length && matches.length < 16; depth++) {
      const next: typeof frontier = [];
      for (const parent of frontier) {
        if (performance.now() >= deadline) return unresolved;
        const before = directories ? directoryProofIdentity(await read(fs.promises.stat(parent.pathname))) : undefined;
        for (const entry of await read(fs.promises.readdir(parent.pathname, { withFileTypes: true }))) {
          if (performance.now() >= deadline) throw Error("slug identity deadline");
          const encoded = parent.encoded + "-" + entry.name.replace(/[^a-zA-Z0-9]/g, "-");
          if (encoded !== slug && !slug.startsWith(encoded + "-")) continue;
          const pathname = path.join(parent.pathname, entry.name);
          const directory = entry.isDirectory() || (entry.isSymbolicLink() && (await read(fs.promises.stat(pathname))).isDirectory());
          if (!directory) continue;
          if (encoded === slug) matches.push(pathname); else next.push({ pathname, encoded });
        }
        if (directories) {
          const after = directoryProofIdentity(await read(fs.promises.stat(parent.pathname)));
          if (before !== after || directories.length >= 256) return unresolved;
          directories.push({ path: parent.pathname, identity: after });
        }
      }
      if (next.length > 64) return unresolved;
      frontier = next;
    }
    if (performance.now() >= deadline || frontier.length) return unresolved;
    if (directories && matches.length === 1) directories.push({ path: matches[0]!, identity: directoryProofIdentity(await read(fs.promises.stat(matches[0]!))) });
    return { cwd: matches.length === 1 ? matches[0]! : null, absent: matches.length === 0 };
  } catch (error) { if (error instanceof Error && error.message === "slug identity deadline") throw error; return unresolved; }
}

/** Rejoins a `path.sep`-split absolute path into one.
 *
 * An empty prefix is the POSIX root. On Windows the same slice yields a bare
 * drive letter, and `C:` there means "the current directory on drive C", a
 * *relative* location that is not `C:\` — so it regains its separator. Without
 * this, a repo checked out at a drive root would name a different project
 * before and after its worktree was deleted, which is the one invariant the
 * recognisers exist to hold (AGENTS.md). */
function joinPathSegments(parts: string[]): string {
  const joined = parts.join(path.sep);
  if (!joined) return path.sep;
  return /^[A-Za-z]:$/.test(joined) ? joined + path.sep : joined;
}

function worktreeFromPath(cwd: string): { repo: string; worktree: string } | null {
  const marker = path.sep + ".claude" + path.sep + "worktrees" + path.sep;
  const index = cwd.indexOf(marker);
  if (index < 0) return null;
  const rest = cwd.slice(index + marker.length).split(path.sep).filter(Boolean);
  const worktree = rest[0];
  if (!worktree) return null;
  return { repo: cwd.slice(0, index), worktree };
}

/** Nested worktree conventions: `git worktree add worktrees/<name>` (or the
    dotted `.worktrees/<name>`) puts checkouts under a container dir INSIDE the
    repo, so the parent repo is literally the path prefix before that container.
    Recognizing them by path means a deleted nested worktree still names its
    repo — no on-disk `.git` needed. `.claude/worktrees` and
    `.codex/worktrees` have dedicated recognizers, so a `worktrees` segment
    sitting directly under `.claude`/`.codex` is left to them. The FIRST
    container wins, so a worktree-of-a-worktree groups under the outermost repo. */
function worktreeFromNested(cwd: string): { repo: string; worktree: string } | null {
  const parts = cwd.split(path.sep);
  for (let i = 1; i < parts.length - 1; i++) {
    if (parts[i] !== "worktrees" && parts[i] !== ".worktrees") continue;
    if (parts[i - 1] === ".claude" || parts[i - 1] === ".codex") return null;
    const worktree = parts[i + 1];
    if (!worktree) return null;
    return { repo: joinPathSegments(parts.slice(0, i)), worktree };
  }
  return null;
}

/** Checkouts lent by `scripts/stage-checkout.ts` sit in the repository's own
    Git directory, `<repo>/.git/delegatus-checkouts/<name>`, and are removed
    when their last holder ends. The path names the repo with or without them. */
function worktreeFromSharedCheckout(cwd: string): { repo: string; worktree: string } | null {
  const marker = path.sep + ".git" + path.sep + CHECKOUTS_DIRECTORY + path.sep;
  const index = cwd.indexOf(marker);
  if (index <= 0) return null;
  const worktree = cwd.slice(index + marker.length).split(path.sep).filter(Boolean)[0];
  return worktree ? { repo: cwd.slice(0, index), worktree } : null;
}

function repoPathFromSlug(slug: string): string | null {
  const cached = repoSlugCache.get(slug);
  if (cached && cached[0] > Date.now()) return cached[1];

  /* Slugs for repositories outside the two conventional roots are lossy:
     separators, dots, and spaces all become dashes. Walk only filesystem
     branches whose encoded prefix can still match, then accept a unique
     existing directory (preferring a git root when ambiguity remains).

     A slug always begins with the encoded separator of an absolute POSIX path.
     A Windows cwd encodes its drive letter first (`C--Users-...`), so every
     Windows slug is refused here and the deleted-cwd slug recovery is
     unavailable there: such a session groups through its recorded cwd instead,
     by the ordinary resolver. Seeding the frontier with each drive root is
     phase 2; the degrade is stated in the README. */
  if (!slug.startsWith("-")) return null;
  const matches: string[] = [];
  let frontier: Array<{ pathname: string; encoded: string }> = [{ pathname: path.parse(path.resolve(path.sep)).root, encoded: "" }];
  for (let depth = 0; depth < 32 && frontier.length > 0 && matches.length < 16; depth += 1) {
    const next: Array<{ pathname: string; encoded: string }> = [];
    for (const parent of frontier) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(parent.pathname, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const encoded = parent.encoded + "-" + entry.name.replace(/[^a-zA-Z0-9]/g, "-");
        if (encoded !== slug && !slug.startsWith(encoded + "-")) continue;
        const pathname = path.join(parent.pathname, entry.name);
        let directory = entry.isDirectory();
        if (!directory && entry.isSymbolicLink()) {
          try {
            directory = fs.statSync(pathname).isDirectory();
          } catch {
            directory = false;
          }
        }
        if (!directory) continue;
        if (encoded === slug) matches.push(pathname);
        else next.push({ pathname, encoded });
      }
    }
    frontier = next.slice(0, 64);
  }
  const repositories = matches.filter(hasGitMarker);
  const resolved = repositories.length === 1
    ? repositories[0]!
    : matches.length === 1 ? matches[0]! : null;
  repoSlugCache.set(slug, [Date.now() + 10_000, resolved]);
  return resolved;
}

/** Codex creates ephemeral worktrees at `~/.codex/worktrees/<hash>/<RepoName>`
    and deletes them once the task ends. While one lives, `worktreeFromGitFile`
    resolves it to the main repo via its `.git` pointer; once deleted that read
    fails and the session can fragment into its own `-codex-worktrees-<hash>-…`
    project. Recover the repo from known local repo roots so a finished
    worktree's session keeps the same project key as a live checkout. */
function worktreeFromCodexPath(cwd: string): { repo: string; worktree: string; projectHint: string } | null {
  const marker = path.sep + ".codex" + path.sep + "worktrees" + path.sep;
  const index = cwd.indexOf(marker);
  if (index < 0) return null;
  const rest = cwd.slice(index + marker.length).split(path.sep).filter(Boolean);
  const [worktree, repoName] = rest;
  if (!worktree || !repoName) return null;
  return { repo: "", worktree, projectHint: repoName };
}

/** Main-repo root + worktree name from a linked checkout's `.git` file
    content (`gitdir: <main>/.git/worktrees/<name>`). Pure for testability.

    Git for Windows writes that pointer with forward slashes and a drive letter
    (`gitdir: C:/repo/.git/worktrees/<name>`); `path.resolve` normalises it to
    backslashes before the split, so the recogniser needs no separate Windows
    form. */
export function parseWorktreeGitdir(cwd: string, gitFileText: string): { repo: string; worktree: string } | null {
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(gitFileText)?.[1];
  if (!target) return null;
  const parts = path.resolve(cwd, target).split(path.sep);
  const index = parts.lastIndexOf("worktrees");
  const worktree = index >= 0 ? parts[index + 1] : undefined;
  if (!worktree || parts[index - 1] !== ".git") return null;
  return { repo: joinPathSegments(parts.slice(0, index - 1)), worktree };
}

/** A separate Git directory has no path back to its checkout. Match its
    common-directory metadata to a known main checkout's .git pointer instead
    of guessing from a sibling name or equating repositories by remote. */
function liveWorktreeGitdir(cwd: string, gitFileText: string, accessibleCwd = cwd): WorktreeInfo | null {
  const conventional = parseWorktreeGitdir(cwd, gitFileText);
  if (conventional) return conventional;
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(gitFileText)?.[1];
  if (!target) return null;
  try {
    const directory = fs.realpathSync.native(path.resolve(accessibleCwd, target));
    const commonText = gitMetadataText(path.join(directory, "commondir")).trim();
    if (!commonText) return null; // A main checkout with a separate .git pointer.
    const common = fs.realpathSync.native(path.resolve(directory, commonText));
    const relative = path.relative(common, directory).split(path.sep);
    if (relative.length !== 2 || relative[0] !== "worktrees" || !relative[1]) return null;
    const backlink = fs.readFileSync(path.join(directory, "gitdir"), "utf8").trim();
    if (!backlink || fs.realpathSync.native(path.resolve(directory, backlink)) !== fs.realpathSync.native(path.join(accessibleCwd, ".git"))) return null;

    const roots = new Set<string>();
    for (const [, , info] of projectInfoCwdCache.values()) if (info?.repo) roots.add(info.repo);
    for (const info of refreshWorktreeMap().values()) roots.add(info.repo);
    for (const root of readProjectCatalogFolders().projectRoots) roots.add(root);
    const curation = readProjectDocument(projectCurationStore, "project-curation.json");
    for (const entry of recordsValue(curation?.manualProjects)) {
      const root = stringValue(entry.root);
      if (root) roots.add(root);
    }
    const matches = new Set<string>();
    for (const root of roots) {
      try {
        const repo = fs.realpathSync.native(root);
        const marker = path.join(repo, ".git");
        const stat = fs.lstatSync(marker);
        const pointer = stat.isFile() ? /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(marker, "utf8"))?.[1] : undefined;
        const gitDirectory = stat.isDirectory() ? marker : pointer ? path.resolve(repo, pointer) : null;
        if (gitDirectory && fs.realpathSync.native(gitDirectory) === common && projectIdentityFromRepositoryRoot(repo)) matches.add(repo);
      } catch { /* A stale known root provides no ownership evidence. */ }
    }
    return matches.size === 1 ? { repo: [...matches][0]!, worktree: relative[1] } : null;
  } catch { return null; }
}

type ProjectInfo = {
  project: string;
  displayName: string;
  unresolved?: true;
  worktree?: string;
  repo?: string;
};
const projectInfoCwdCache = globalCache<[number, string, ProjectInfo | null]>("project-info-cwd-v2");
/** Optional recall uses the scanner's last verified identity, with no disk reads.
 * A cold cache supplies no predecessor proof; normal scans populate it. */
export function cachedProjectInfoFromCwd(cwd: string): ProjectInfo | null {
  return projectInfoCwdCache.get(cwd)?.[2] ?? null;
}
const PROJECT_INFO_CWD_TTL_MS = 10_000;
const persistedProjectCache = globalCache<[number, string, string, {
  byCwd: Map<string, { project: string; worktree?: string; repo?: string }>;
  byPath: Map<string, { project: string; worktree?: string; repo?: string }>;
  bySlug: Map<string, { project: string; worktree?: string; repo?: string }>;
}]>("persisted-project-v2");
const PERSISTED_PROJECT_TTL_MS = 10_000;

function unresolvedProjectInfo(worktree?: string): ProjectInfo {
  return {
    project: UNRESOLVED_PROJECT,
    displayName: UNRESOLVED_PROJECT_NAME,
    unresolved: true,
    ...(worktree ? { worktree } : {}),
  };
}

function aliasedProjectInfo(
  project: string,
  worktree?: string,
  repo?: string,
): ProjectInfo {
  const canonical = canonicalProject(project);
  if (canonical === project && canonical !== UNRESOLVED_PROJECT && !isCanonicalProjectId(canonical)) {
    return unresolvedProjectInfo(worktree);
  }
  const repositoryIdentity = repo ? projectIdentityFromRepositoryRoot(repo) : null;
  const displayName = repositoryIdentity?.project === canonical
    ? repositoryIdentity.displayName
    : projectAliasSnapshot().displayNames[canonical] ?? displayNameFromProjectIdentity(canonical);
  return {
    project: canonical,
    displayName,
    ...(canonical === UNRESOLVED_PROJECT ? { unresolved: true as const } : {}),
    ...(worktree ? { worktree } : {}),
    ...(repo ? { repo } : {}),
  };
}

/* A `git worktree add ../foo` checkout has NO recognizable path layout — unlike
   `.claude/worktrees/` (#1) and `.codex/worktrees/` (#3), its sibling path
   reveals nothing about the parent repo. While it lives, `worktreeFromGitFile`
   resolves it via the on-disk `.git` pointer; once deleted (and `git worktree
   prune`d) that pointer AND git's admin record are gone, so a purely path-based
   recognizer cannot exist. The only thing that survives deletion is a
   resolution we WROTE DOWN while the checkout was alive. This map is that
   record: `worktreeFromGitFile` stamps cwd→{repo,worktree} on every live
   resolution and `worktreeFromMemory` replays it after deletion, keeping the
   dead worktree's sessions grouped under the parent repo instead of
   fragmenting into a phantom `-…-<branch>` project. */
const WORKTREE_MAP_FILE = "worktree-map.json";
type WorktreeInfo = { repo: string; worktree: string };
/** `map` is what this process knows; `learned` holds what it resolved itself
    and has not written yet; `stamp` identifies the file `map` was read from. */
let worktreeMemory: { dir: string; map: Map<string, WorktreeInfo>; learned: Map<string, WorktreeInfo>; stamp: string | null } | null = null;

function worktreeMapStamp(file: string): string | null {
  const recovered = JSON.stringify(readWorktreeRecoveries().map(({ cwd, repo, worktree }) => [cwd, repo, worktree]));
  return `${projectStoreSignature("worktree-map.json", path.dirname(file))}:${recovered}`;
}

function readWorktreeMapFile(file: string): Map<string, WorktreeInfo> {
  const map = new Map<string, WorktreeInfo>();
  const raw = readProjectDocument(worktreeMapStore, "worktree-map.json", path.dirname(file));
  for (const [cwd, info] of Object.entries(raw)) map.set(cwd, info);
  for (const { cwd, repo, worktree } of readWorktreeRecoveries()) {
    const held = map.get(cwd);
    if (held && held.repo !== repo) throw new Error("Worktree recovery conflicts with a recorded mapping");
    map.set(cwd, { repo, worktree });
  }
  return map;
}

function worktreeMap(): Map<string, WorktreeInfo> {
  const dir = stateDir();
  if (worktreeMemory && worktreeMemory.dir === dir) return worktreeMemory.map;
  const file = path.join(dir, WORKTREE_MAP_FILE);
  const stamp = worktreeMapStamp(file);
  worktreeMemory = { dir, map: readWorktreeMapFile(file), learned: new Map(), stamp };
  return worktreeMemory.map;
}

/** Another process (an overlapping release generation, a dev Viewer on the
    same state) may have written the map since this one read it: re-read it
    when it changed, keeping what this process learned and has not written. */
function refreshWorktreeMap(): Map<string, WorktreeInfo> {
  const map = worktreeMap();
  const memory = worktreeMemory!;
  const file = path.join(memory.dir, WORKTREE_MAP_FILE);
  const stamp = worktreeMapStamp(file);
  if (stamp === memory.stamp) return map;
  const fresh = readWorktreeMapFile(file);
  for (const [cwd, info] of memory.learned) fresh.set(cwd, info);
  memory.map = fresh;
  memory.stamp = stamp;
  return fresh;
}

function rememberWorktree(cwd: string, info: WorktreeInfo): void {
  const map = worktreeMap();
  const prev = map.get(cwd);
  if (prev && prev.repo === info.repo && prev.worktree === info.worktree) return;
  map.set(cwd, info);
  worktreeMemory!.learned.set(cwd, info);
}

/** Remembered resolution of a now-deleted `git worktree add` checkout — the
    fallback that survives the checkout being removed from disk. A session
    that ran in a subdirectory of the checkout resolves through the checkout's
    own record: the worktree sweep records the checkout root before it removes
    it (#2202), not every directory a session happened to start in. */
function worktreeFromMemory(cwd: string, liveRepositoryRoot: string | null): WorktreeInfo | null {
  const lookup = (map: Map<string, WorktreeInfo>) => {
    for (let current = cwd, parent = path.dirname(cwd); ; current = parent, parent = path.dirname(parent)) {
      // A live repository owns itself and its descendants. A saved checkout
      // reached before that boundary still owns its path after deletion,
      // even when an unrelated repository encloses the checkout's parent.
      if (current === liveRepositoryRoot) return null;
      const found = map.get(current);
      if (found) return found;
      if (parent === current) return null;
    }
  };
  return lookup(refreshWorktreeMap());
}

/** Writes what this process learned into the map on disk. The file is read
    under the state lock and live Git evidence replaces an obsolete ordinary
    mapping when a checkout path is reused. Atomic recovery rows remain guarded
    against conflicting ownership (#2202). */
function writeWorktreeMap(): void {
  const memory = worktreeMemory;
  if (!memory) return;
  const file = path.join(memory.dir, WORKTREE_MAP_FILE);
  const learned = [...memory.learned];
  worktreeMapStore.patchRows(file, learned.length * 2, tx => {
    const recovered = new Map(readWorktreeRecoveries().map(row => [row.cwd, row]));
    for (const [cwd, info] of learned) {
      const recovery = recovered.get(cwd);
      if (recovery && (recovery.repo !== info.repo || recovery.worktree !== info.worktree)) throw new Error("Worktree recovery conflicts with a recorded mapping");
      const held = tx.get(cwd)?.value as WorktreeInfo | undefined;
      if (!held || held.repo !== info.repo || held.worktree !== info.worktree) tx.put({ key: cwd, value: info });
    }
  });
  memory.learned.clear();
  memory.stamp = null;
  refreshWorktreeMap();
}

/** Flush freshly-learned worktree resolutions to disk. Called once per scan
    from `linkEntries`; a no-op when nothing new was seen. A failed write keeps
    them for the next scan. */
export function persistWorktreeMap(): void {
  if (!worktreeMemory || worktreeMemory.learned.size === 0) return;
  try {
    writeWorktreeMap();
  } catch {
    /* best-effort: a lost map only re-fragments deleted worktrees */
  }
}

/** Reads a live linked checkout's `.git` pointer and writes its resolution to
    the worktree map before the checkout is removed (#2202), so every session
    that ran there keeps grouping under the parent repo afterwards. Returns the
    resolution on disk, or null when the checkout is not a linked worktree or
    the map could not be written: the caller must not remove it then. */
export function recordWorktreeResolution(cwd: string, accessibleCwd = cwd): { repo: string; worktree: string } | null {
  if (!cwd.trim()) return null;
  let info: { repo: string; worktree: string } | null = null;
  try {
    const gitPath = path.join(accessibleCwd, ".git");
    if (fs.lstatSync(gitPath).isFile()) info = liveWorktreeGitdir(cwd, fs.readFileSync(gitPath, "utf8"), accessibleCwd);
  } catch {
    return null;
  }
  if (!info) return null;
  rememberWorktree(cwd, info);
  /* Written even when this process already knew it: the file is what outlives the checkout. */
  worktreeMemory!.learned.set(cwd, info);
  try {
    writeWorktreeMap();
  } catch {
    return null;
  }
  return info;
}

/** Observe the checkout root even when the transcript starts in a descendant.
    A negative observation is never cached: a folder can become a worktree
    between catalog passes without changing its transcript bytes. */
export function observeWorktreeResolution(cwd: string): WorktreeInfo | null {
  for (let current = path.resolve(cwd); ; current = path.dirname(current)) {
    try {
      const marker = path.join(current, ".git");
      const stat = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
      if (stat?.isDirectory()) return null; // An independent nested repository.
      if (stat?.isFile()) {
        const info = liveWorktreeGitdir(current, gitMetadataText(marker, stat));
        if (!info) return null;
        rememberWorktree(current, info);
        /* A symlinked checkout must survive deletion under either spelling. */
        const physical = fs.realpathSync.native(current);
        rememberWorktree(physical, info);
        persistWorktreeMap();
        return info;
      }
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    }
    if (path.dirname(current) === current) return null;
  }
}

/** Keep the leaf checkout label, including when a pure path recognizer
    names a parent that was itself checked out beside the repository. */
function outerWorktree(info: WorktreeInfo | null): WorktreeInfo | null {
  if (!info?.repo) return info;
  const map = worktreeMap();
  const repo = outerWorktreeRoot(info.repo, root =>
    (worktreeFromPath(root) ?? worktreeFromNested(root) ?? worktreeFromSharedCheckout(root) ?? map.get(root))?.repo);
  return repo ? { ...info, repo } : null;
}

function worktreeFromGitFile(cwd: string): WorktreeInfo | null {
  return observeWorktreeResolution(cwd);
}

/** Explicit recovery writes the same map as live observation and the sweep.
    Refuse a competing mapping under the writer lock; never overwrite it. */
export function recordRecoveredWorktrees(entries: Array<{ cwd: string; repo: string; worktree: string }>): void {
  if (entries.some(({ cwd }) => !cwd.trim())) throw new Error("Worktree map key is empty");
  const file = path.join(stateDir(), WORKTREE_MAP_FILE);
  worktreeMapStore.patchRows(file, entries.length * 2, tx => {
    const recovered = new Map(readWorktreeRecoveries().map(row => [row.cwd, row]));
    for (const { cwd, repo, worktree } of entries) {
      const recovery = recovered.get(cwd);
      if (recovery && (recovery.repo !== repo || recovery.worktree !== worktree)) throw new Error("Worktree recovery conflicts with a recorded mapping");
      const held = tx.get(cwd)?.value as WorktreeInfo | undefined;
      if (held && (held.repo !== repo || held.worktree !== worktree)) throw new Error("Worktree recovery conflicts with a recorded mapping");
      if (!held) tx.put({ key: cwd, value: { repo, worktree } });
    }
  });
  refreshWorktreeMap();
  projectInfoCwdCache.clear();
}

function hasGitMarker(cwd: string): boolean {
  try {
    fs.lstatSync(path.join(cwd, ".git"));
    return true;
  } catch {
    return false;
  }
}

function readStateJson(name: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir(), name), "utf8")) as unknown;
  } catch {
    return null;
  }
}

function readStateRecords(name: "flows" | "workflows", rows: unknown[] | null): unknown[] {
  if (rows !== null) return rows;
  const legacy = readStateJson(`${name}.json`) as Record<string, unknown> | null;
  return Array.isArray(legacy?.[name]) ? legacy[name] : [];
}

function projectOverride(
  project: unknown,
  cwd: unknown,
  forceWorktree = false,
): { project: string; worktree?: string; repo?: string } | null {
  if (typeof project !== "string" || !project.trim() || typeof cwd !== "string" || !cwd.trim()) return null;
  const cwdProject = projectFromSlug(cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const worktree = forceWorktree || cwdProject !== project ? path.basename(cwd) : undefined;
  const repo = repositoryRootForPath(cwd);
  return { project, worktree, ...(repo ? { repo } : {}) };
}

function persistedProjects(stateKey = projectResolutionStateKey()): {
  byCwd: Map<string, { project: string; worktree?: string; repo?: string }>;
  byPath: Map<string, { project: string; worktree?: string; repo?: string }>;
  bySlug: Map<string, { project: string; worktree?: string; repo?: string }>;
} {
  const dir = stateDir();
  const cached = persistedProjectCache.get("state");
  if (cached && cached[0] > Date.now() && cached[1] === dir && cached[2] === stateKey) return cached[3];
  const byCwd = new Map<string, { project: string; worktree?: string; repo?: string }>();
  const byPath = new Map<string, { project: string; worktree?: string; repo?: string }>();
  const bySlug = new Map<string, { project: string; worktree?: string; repo?: string }>();
  const rememberSlug = (value: unknown, info: { project: string; worktree?: string; repo?: string } | null) => {
    if (!info || typeof value !== "string" || !value.endsWith(".jsonl")) return;
    const slug = path.basename(path.dirname(value));
    if (slug.startsWith("-")) bySlug.set(slug, info);
  };
  const rememberPath = (value: unknown, info: { project: string; worktree?: string; repo?: string } | null) => {
    if (info && typeof value === "string" && value.trim()) byPath.set(value, info);
    rememberSlug(value, info);
  };
  const sqliteRows = readStateCollectionsRows(path.join(dir, "state.sqlite"), ["flows", "workflows"]);
  const flows = readStateRecords("flows", sqliteRows.get("flows") ?? null);
  for (const value of flows) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const flow = value as Record<string, unknown>;
    const info = projectOverride(flow.project, flow.cwd);
    if (!info || typeof flow.cwd !== "string") continue;
    byCwd.set(flow.cwd, info);
    rememberPath(flow.implementerPath, info);
    const rounds = Array.isArray(flow.rounds) ? flow.rounds : [];
    for (const round of rounds) {
      if (!round || typeof round !== "object" || Array.isArray(round)) continue;
      rememberPath((round as Record<string, unknown>).reviewerPath, info);
    }
  }
  const workflows = readStateRecords("workflows", sqliteRows.get("workflows") ?? null);
  for (const value of workflows) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const workflow = value as Record<string, unknown>;
    const repoInfo = projectOverride(workflow.project, workflow.repoDir);
    if (repoInfo && typeof workflow.repoDir === "string") byCwd.set(workflow.repoDir, repoInfo);
    const worktreeInfo = projectOverride(workflow.project, workflow.worktreeDir, true);
    if (worktreeInfo && typeof workflow.worktreeDir === "string") byCwd.set(workflow.worktreeDir, worktreeInfo);
    const stageRuns = Array.isArray(workflow.stageRuns) ? workflow.stageRuns : [];
    for (const run of stageRuns) {
      if (!run || typeof run !== "object" || Array.isArray(run)) continue;
      rememberPath((run as Record<string, unknown>).agentPath, worktreeInfo ?? repoInfo);
    }
    rememberPath(workflow.fixerPath, worktreeInfo ?? repoInfo);
  }
  const maps = { byCwd, byPath, bySlug };
  persistedProjectCache.set("state", [Date.now() + PERSISTED_PROJECT_TTL_MS, dir, stateKey, maps]);
  return maps;
}

/* `~/.openclaw`, plus the `~/.openclaw-dev` and `~/.openclaw-<profile>`
   siblings the `--dev` and `--profile` flags create. */
const OPENCLAW_STATE_DIRECTORY = /^\.openclaw(?:-[A-Za-z0-9._-]+)?$/;

/**
 * The OpenClaw workspace directory, recognized by path alone.
 *
 * Nearly every OpenClaw session runs in one shared directory — its sessions are
 * bound to messaging channels, not to repositories — and that directory happens
 * to be a git repository with no remote. Left to the ordinary resolution order
 * it would mint a `repo-` identity from its own `.git` while it exists and a
 * `dir-` identity once it is deleted, splitting every OpenClaw conversation
 * across two projects at once. AGENTS.md requires a pure path recognizer
 * wherever the path itself names the project, and this is that recognizer: it
 * runs before every disk-dependent resolver and reads nothing off disk, so the
 * identity is the same before and after the workspace is gone.
 *
 * The match is exact. A repository nested *under* the workspace keeps ordinary
 * repository attribution, and a session running somewhere else entirely keeps
 * whatever the normal resolvers give it.
 */
function projectInfoFromOpenclawWorkspace(cwd: string): ProjectInfo | null {
  const resolved = path.resolve(cwd);
  if (path.basename(resolved) !== "workspace") return null;
  const state = path.dirname(resolved);
  const configured = process.env.OPENCLAW_STATE_DIR?.trim();
  const recognized = (configured !== undefined && configured !== "" && path.resolve(configured) === state)
    || (path.dirname(state) === os.homedir() && OPENCLAW_STATE_DIRECTORY.test(path.basename(state)));
  if (!recognized) return null;
  /* Deliberately not `projectIdentityFromDirectory`: that helper resolves
     symlinks through the live filesystem, which is exactly the before/after
     deletion split this recognizer exists to remove. */
  return { project: directoryProjectId(resolved), displayName: "OpenClaw" };
}

/** The segments a seat rotation's handoff digest runs under:
    `<state>/orchestrator/handoff-digests/<request>/cwd` (`orchestrator/handoffDigest.ts`). */
const HANDOFF_DIGEST_CONTAINER = ["orchestrator", "handoff-digests"] as const;

/**
 * Every handoff digest as one project. Each digest runs in a fresh directory
 * of its own, which is removed when it finishes, so the directory rule gave
 * every rotation a project named `cwd` and the activity page listed dozens of
 * lookalike rows. The digest's container directory is the project, recognized
 * by path alone, so a digest groups the same way before and after its
 * directory is deleted.
 */
function projectInfoFromHandoffDigest(cwd: string): ProjectInfo | null {
  const parts = path.resolve(cwd).split(path.sep);
  for (let i = 0; i + HANDOFF_DIGEST_CONTAINER.length < parts.length; i += 1) {
    if (!HANDOFF_DIGEST_CONTAINER.every((segment, offset) => parts[i + offset] === segment)) continue;
    if (!parts[i + HANDOFF_DIGEST_CONTAINER.length]) return null;
    const container = joinPathSegments(parts.slice(0, i + HANDOFF_DIGEST_CONTAINER.length));
    /* The container outlives every digest; its real path keeps a state
       directory reached through a link on the same id. */
    let resolved = container;
    try { resolved = fs.realpathSync.native(container); } catch { /* Gone: the recorded path. */ }
    return { project: directoryProjectId(resolved), displayName: "Handoff digests" };
  }
  return null;
}

/** Project identity for a real cwd, shared by every engine: resolve a
    worktree checkout to its main repository, then derive the stable key and
    human label from that repository's canonical remote. */
export function projectInfoFromCwd(cwd: string, requestedState?: string, verifyLiveRepository = false): ProjectInfo | null {
  if (!cwd.trim()) return null;
  /* Observation records facts before any early return. Grouping still uses
     the canonical pure recognizers first, followed by the live pointer. */
  const liveWorktree = worktreeFromGitFile(cwd);
  const liveRepositoryRoot = liveWorktree?.repo || repositoryRootForPath(cwd);
  const resolutionState = requestedState ?? projectResolutionStateKey();
  const cached = projectInfoCwdCache.get(cwd);
  if (cached && cached[0] > Date.now() && cached[1] === resolutionState
    && (!liveRepositoryRoot || cached[2]?.repo === liveRepositoryRoot)
    && (!verifyLiveRepository || liveRepositoryRoot || !cached[2]?.repo || cached[2].worktree)
    && (cached[2]?.worktree || !liveWorktree)) return cached[2];
  const scratchpad = projectInfoFromClaudeTaskCwd(cwd) ?? projectInfoFromHandoffDigest(cwd);
  if (scratchpad) {
    projectInfoCwdCache.set(cwd, [Date.now() + PROJECT_INFO_CWD_TTL_MS, resolutionState, scratchpad]);
    return scratchpad;
  }
  const openclawWorkspace = projectInfoFromOpenclawWorkspace(cwd);
  if (openclawWorkspace) {
    projectInfoCwdCache.set(cwd, [Date.now() + PROJECT_INFO_CWD_TTL_MS, resolutionState, openclawWorkspace]);
    return openclawWorkspace;
  }
  const codexWorktree = worktreeFromCodexPath(cwd);
  let worktree =
    worktreeFromPath(cwd) ??
    worktreeFromNested(cwd) ??
    worktreeFromSharedCheckout(cwd) ??
    liveWorktree;
  if (!worktree && !hasGitMarker(cwd)) {
    /* An arbitrary-path or deleted Codex worktree whose `.git` is gone:
       no live recognizer matched, so consult a resolution recorded while it
       was alive before falling back to a bare Codex path hint. */
    worktree = worktreeFromMemory(cwd, liveRepositoryRoot);
    if (!worktree && !liveRepositoryRoot) {
      const persisted = persistedProjects(resolutionState).byCwd.get(cwd);
      if (persisted) {
        const resolved = aliasedProjectInfo(
          persisted.project,
          persisted.worktree ?? codexWorktree?.worktree,
          persisted.repo,
        );
        projectInfoCwdCache.set(cwd, [Date.now() + PROJECT_INFO_CWD_TTL_MS, resolutionState, resolved]);
        return resolved;
      }
    }
  }
  if (!worktree && codexWorktree) {
    worktree = codexWorktree;
  }
  /* No repository claims the cwd: the directory itself is the project
     (operator decision, 2026-08-04). "Unresolved project" remains only for
     cwds that name nothing at all. */
  const directoryProjectInfo = (): ProjectInfo => {
    const identity = projectIdentityFromDirectory(cwd);
    return identity
      ? { project: identity.project, displayName: identity.displayName, ...(worktree?.worktree ? { worktree: worktree.worktree } : {}) }
      : unresolvedProjectInfo(worktree?.worktree);
  };
  worktree = outerWorktree(worktree);
  const root = worktree?.repo || (liveWorktree ? null : liveRepositoryRoot);
  if (!root) {
    const resolvedInfo = codexWorktree?.projectHint
      ? aliasedProjectInfo(codexWorktree.projectHint, worktree?.worktree)
      : directoryProjectInfo();
    projectInfoCwdCache.set(cwd, [Date.now() + PROJECT_INFO_CWD_TTL_MS, resolutionState, resolvedInfo]);
    return resolvedInfo;
  }
  // Resolve the target before reading its metadata, so a linked root's verified
  // physical identity is available to optional recall without another git read.
  let physicalRoot = root;
  try { physicalRoot = fs.realpathSync.native(root); } catch { /* Deleted: retain the recorded root. */ }
  const identity = projectIdentityFromRepositoryRoot(physicalRoot);
  if (identity && physicalRoot !== root) projectInfoCwdCache.set(physicalRoot, [Date.now() + PROJECT_INFO_CWD_TTL_MS, resolutionState, {
    project: identity.project, displayName: identity.displayName, repo: physicalRoot,
  }]);
  // A deleted parent's directory alias is durable succession evidence. Keep
  // its worktrees on that project even after the parent's git metadata is gone.
  const rootDirectory = directoryProjectId(root);
  const trustedRoot = canonicalProject(rootDirectory);
  const resolved = identity
    ? { project: identity.project, displayName: identity.displayName, worktree: worktree?.worktree, repo: root }
    : trustedRoot !== rootDirectory
      ? aliasedProjectInfo(trustedRoot, worktree?.worktree, root)
      : directoryProjectInfo();
  projectInfoCwdCache.set(cwd, [Date.now() + PROJECT_INFO_CWD_TTL_MS, resolutionState, resolved]);
  return resolved;
}

/** The project key a session running in `cwd` gets from the scanner. The
    workflow engine stamps this on new workflows so their strip lands in the
    same dashboard group as the agents the worktree will host. */
export function projectForCwd(cwd: string): string | null {
  return projectInfoFromCwd(cwd)?.project ?? null;
}

/** A native checkout hint can recover a deleted worktree. Conflicting Git
    evidence makes the session unavailable until its attribution agrees. */
export function projectInfoForOpenCodeSession(cwd: string, hint?: { checkout: string; repository: string }): ProjectInfo | null {
  let checkoutExists = false;
  if (hint) {
    try {
      fs.lstatSync(hint.checkout);
      checkoutExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    if (checkoutExists) {
      // A remembered worktree mapping can outlive the checkout and must not
      // stand in for live evidence after the path has been reused.
      const liveRepository = worktreeFromGitFile(cwd)?.repo || repositoryRootForPath(cwd);
      if (!liveRepository) return null;
      try {
        const liveIdentity = projectIdentityFromRepositoryRoot(fs.realpathSync.native(liveRepository));
        const recordedIdentity = projectIdentityFromRepositoryRoot(fs.realpathSync.native(hint.repository));
        if (!liveIdentity || !recordedIdentity || liveIdentity.project !== recordedIdentity.project) return null;
      } catch {
        return null;
      }
    }
  }
  const info = projectInfoFromCwd(cwd, undefined, true) ?? unresolvedProjectInfo();
  if (!hint) return info;
  if (info.repo) {
    try {
      const liveIdentity = projectIdentityFromRepositoryRoot(fs.realpathSync.native(info.repo));
      const recordedIdentity = projectIdentityFromRepositoryRoot(fs.realpathSync.native(hint.repository));
      return liveIdentity && recordedIdentity && liveIdentity.project === recordedIdentity.project ? info : null;
    } catch {
      return null;
    }
  }
  if (info.worktree || info.project !== directoryProjectId(cwd)) return info;
  // A native Git relation is enough to recover a deleted checkout. Once the
  // path exists, however, it must resolve to that repository above. A plain
  // directory at the reused path is conflicting evidence too.
  if (checkoutExists) return null;
  try {
    const repository = fs.realpathSync.native(hint.repository);
    if (repositoryRootForPath(repository) !== repository) return info;
    const parent = projectInfoFromCwd(repository);
    if (parent?.repo === repository && parent.project.startsWith("repo-")) {
      return { ...parent, worktree: path.basename(hint.checkout) };
    }
  } catch { /* Missing or inaccessible repository. */ }
  return info;
}

export function describeOpenCodeSession(cwd: string, title: string, sessionStartedAt: string, info: ProjectInfo): FileDescription {
  return {
    cwd,
    project: info.project,
    projectName: info.displayName,
    projectUnresolved: info.unresolved,
    projectRoot: info.repo ?? projectRootForCwd(cwd) ?? null,
    worktree: info.worktree,
    sessionStartedAt,
    title: cleanTitle(title, 120) || "OpenCode session",
    engine: "opencode",
    kind: "session",
    fmt: "opencode",
  };
}

/** Resolve a conversation cwd to the repository root shared by its worktrees. */
export function projectRootForCwd(cwd: string): string | undefined {
  const scratchpad = projectInfoFromClaudeTaskCwd(cwd);
  if (scratchpad) return scratchpad.repo;
  /* The workspace's own remote-less `.git` would answer here while the
     directory exists and vanish with it, reintroducing across `projectRoot`
     the very before/after split the recognizer removes from `project`. */
  if (projectInfoFromOpenclawWorkspace(cwd)) return undefined;
  const liveRepositoryRoot = repositoryRootForPath(cwd);
  const worktree =
    worktreeFromPath(cwd) ??
    worktreeFromNested(cwd) ??
    worktreeFromSharedCheckout(cwd) ??
    worktreeFromGitFile(cwd) ??
    worktreeFromMemory(cwd, liveRepositoryRoot) ??
    worktreeFromCodexPath(cwd);
  return outerWorktree(worktree)?.repo || liveRepositoryRoot || undefined;
}

function worktreeFromSlug(slug: string): { project: string; worktree: string; repo?: string; parentSlug?: string } | null {
  const codexMarker = "--codex-worktrees-";
  const markers = ["--claude-worktrees-", codexMarker, "--worktrees-"];
  let marker: string | null = null;
  let index = Number.POSITIVE_INFINITY;
  for (const candidate of markers) {
    const candidateIndex = slug.indexOf(candidate);
    if (candidateIndex >= 0 && candidateIndex < index) {
      marker = candidate;
      index = candidateIndex;
    }
  }
  if (!marker || !Number.isFinite(index)) return null;
  const suffix = slug.slice(index + marker.length);
  if (marker === codexMarker) {
    const hashEnd = suffix.indexOf("-");
    if (hashEnd <= 0) return null;
    const worktree = suffix.slice(0, hashEnd);
    const repoAndNested = suffix.slice(hashEnd + 1);
    const nestedAt = ["--claude-worktrees-", "--codex-worktrees-", "--worktrees-", "-worktrees-"]
      .map((candidate) => repoAndNested.indexOf(candidate))
      .filter((candidateIndex) => candidateIndex >= 0)
      .sort((left, right) => left - right)[0];
    const repoName = nestedAt === undefined ? repoAndNested : repoAndNested.slice(0, nestedAt);
    if (!repoName) return null;
    return { project: repoName, worktree };
  }
  const nextAt = ["--claude-worktrees-", "--codex-worktrees-", "--worktrees-", "-worktrees-"]
    .map((candidate) => suffix.indexOf(candidate))
    .filter((candidateIndex) => candidateIndex >= 0)
    .sort((left, right) => left - right)[0];
  const worktree = nextAt === undefined ? suffix : suffix.slice(0, nextAt);
  if (!worktree) return null;
  const repoSlug = slug.slice(0, index);
  const project = projectFromSlug(repoSlug);
  if (!project) return null;
  return { project, worktree, repo: repoPathFromSlug(repoSlug) ?? undefined, parentSlug: repoSlug };
}

/** Claude places nested scratchpad agents under
    `<tmp>/claude-<uid>/<encoded-cwd>/<session>/scratchpad/...`. The encoded
    cwd retains dotted worktree containers as `--worktrees-`, which is enough
    to recover the parent project after the checkout and scratchpad disappear. */
function projectInfoFromClaudeTaskCwd(cwd: string): ProjectInfo | null {
  const parts = cwd.split(path.sep);
  const container = parts.findIndex((part) => /^claude-\d+$/.test(part));
  const slug = container >= 0 ? parts[container + 1] : undefined;
  const session = container >= 0 ? parts[container + 2] : undefined;
  if (!slug || !session || parts[container + 3] !== "scratchpad") return null;
  const worktree = worktreeFromSlug(slug);
  if (worktree?.repo) {
    const identity = projectIdentityFromRepositoryRoot(worktree.repo);
    if (identity) return { ...identity, worktree: worktree.worktree, repo: worktree.repo };
  }
  if (worktree) return aliasedProjectInfo(worktree.project, worktree.worktree, worktree.repo);
  const repo = repoPathFromSlug(slug);
  if (repo) {
    const identity = projectIdentityFromRepositoryRoot(repo);
    if (identity) return { ...identity, repo };
  }
  const project = projectFromSlug(slug);
  return project ? aliasedProjectInfo(project) : null;
}

function cwdFromLines(lines: string[]): string | null {
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      const record = recordValue(parsed);
      const cwd = stringValue(record?.cwd)
        ?? stringValue(recordValue(record?.payload)?.cwd)
        /* Antigravity: `session.start` / `session.resume` carry `data.cwd`. */
        ?? stringValue(recordValue(record?.data)?.cwd)
        /* Copilot: `session.start` / `session.resume` carry `data.context.cwd`. */
        ?? stringValue(recordValue(recordValue(record?.data)?.context)?.cwd);
      if (cwd) return cwd;
    } catch {
      continue;
    }
  }
  return null;
}

function goodTitle(text: unknown): string | null {
  const val = typeof text === "string" ? redactMediaText(text).trim() : "";
  return val && !skipTitlePrefixes.some((prefix) => val.startsWith(prefix)) ? val : null;
}

function userPromptFromRecord(obj: Record<string, unknown>, engine: TranscriptEngine): string | null {
  if (engine === "copilot" || engine === "antigravity") {
    /* `data.content` is what the operator typed; `transformedContent` adds
       the CLI's own datetime preamble and is not the prompt. */
    if (obj.type !== "user.message") return null;
    return stringValue(recordValue(obj.data)?.content)?.trim() || null;
  }
  if (engine === "openclaw") {
    /* OpenClaw wraps every role, the operator's included, in a top-level
       `message` envelope, so the Claude arm's `type === "user"` never fires. */
    const message = openclawMessage(obj);
    if (!message || message.role !== "user") return null;
    const content = message.content;
    if (typeof content === "string") return content.trim() || null;
    const text = recordsValue(content)
      .filter((part) => part.type === "text")
      .map((part) => stringValue(part.text) ?? "")
      .join(" ")
      .trim();
    return text || null;
  }
  if (engine === "codex") {
    const payload = recordValue(obj.payload) ?? {};
    if (payload.type === "user_message") {
      const prompt = typeof payload.message === "string" ? payload.message.trim() : "";
      return prompt || null;
    }
    if (payload.type === "message" && payload.role === "user") {
      const text = recordsValue(payload.content)
        .map((part) => stringValue(part.text) ?? stringValue(part.input_text) ?? "")
        .join(" ")
        .trim();
      return text || null;
    }
  } else if (obj.type === "user") {
    const content = recordValue(obj.message)?.content;
    if (typeof content === "string") return content.trim() || null;
    const text = recordsValue(content)
      .filter((part) => part.type === "text")
      .map((part) => stringValue(part.text) ?? "")
      .join(" ")
      .trim();
    return text || null;
  }
  return null;
}

function titleFromLines(lines: string[], engine: TranscriptEngine): string | null {
  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      obj = parsed;
    } catch {
      continue;
    }
    if (obj.type === "summary") {
      const title = goodTitle(obj.summary);
      if (title) return title;
    }
    if (obj.type === "ai-title") {
      const title = goodTitle(obj.aiTitle);
      if (title) return title;
    }
    const title = goodTitle(userPromptFromRecord(obj, engine));
    if (title) return title;
  }
  return null;
}

function conversationTextFromLines(lines: string[], engine: TranscriptEngine): ConversationSearchText {
  let title: string | null = null;
  let firstPrompt: string | null = null;
  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      obj = parsed;
    } catch {
      continue;
    }
    if (obj.type === "summary") {
      title ??= goodTitle(obj.summary);
    }
    // Compaction successors open with the raw continuation prompt; the
    // generated ai-title record names the conversation better.
    if (obj.type === "ai-title") {
      title ??= goodTitle(obj.aiTitle);
    }
    const rawPrompt = userPromptFromRecord(obj, engine);
    const prompt = rawPrompt ? redactMediaText(rawPrompt) : null;
    if (!prompt) continue;
    firstPrompt ??= prompt;
    title ??= goodTitle(prompt);
    if (title && firstPrompt) return { title, firstPrompt };
  }
  return { title, firstPrompt };
}

/** Parse the same bounded head for asynchronous catalog hydration. */
export function conversationSearchText(head: string, engine: TranscriptEngine): ConversationSearchText {
  return conversationTextFromLines(head.split("\n").slice(0, 151), engine);
}

interface MetadataReadResult<T> {
  value: T;
  complete: boolean;
  headPreserved: boolean;
}

function reusableGrowingHead<T>(
  cached: HeadMetadataCache<T>,
  st: fs.Stats,
  head: HeadReadResult,
): HeadMetadataCache<T> | null {
  if (st.size <= cached.size || !head.complete || !head.value || head.value.read < cached.headBytes) return null;
  const preserved = headFingerprint(head.value.bytes.subarray(0, cached.headBytes)) === cached.headFingerprint;
  if (!preserved || (cached.value === null && cached.headBytes < HEAD_BYTES)) return null;
  return {
    size: st.size,
    mtimeMs: st.mtimeMs,
    value: cached.value,
    headBytes: head.value.read,
    headFingerprint: headFingerprint(head.value.bytes),
  };
}

function cacheHeadMetadata<T>(st: fs.Stats, head: NonNullable<HeadReadResult["value"]>, value: T): HeadMetadataCache<T> {
  return {
    size: st.size,
    mtimeMs: st.mtimeMs,
    value,
    headBytes: head.read,
    headFingerprint: headFingerprint(head.bytes),
  };
}

function transcriptCwd(pathname: string, st: fs.Stats): MetadataReadResult<string | null> {
  const cached = cwdCache.get(pathname);
  if (cached?.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return { value: cached.value, complete: true, headPreserved: true };
  }
  const head = readHead(pathname, st.size, st.mtimeMs, { maxBytes: HEAD_BYTES });
  if (!head.complete || !head.value) return { value: cached?.value ?? null, complete: false, headPreserved: false };
  if (cached) {
    const reused = reusableGrowingHead(cached, st, head);
    if (reused) {
      cwdCache.set(pathname, reused);
      return { value: reused.value, complete: true, headPreserved: true };
    }
  }
  const cwd = cwdFromLines(head.value.text.split("\n").slice(0, 25));
  if (!singlePass) cwdCache.set(pathname, cacheHeadMetadata(st, head.value, cwd));
  return { value: cwd, complete: true, headPreserved: false };
}

function transcriptStartedAt(pathname: string, st: fs.Stats): MetadataReadResult<string | null> {
  const cached = sessionStartedAtCache.get(pathname);
  if (cached?.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return { value: cached.value, complete: true, headPreserved: true };
  }
  const head = readHead(pathname, st.size, st.mtimeMs, { maxBytes: HEAD_BYTES });
  if (!head.complete || !head.value) return { value: cached?.value ?? null, complete: false, headPreserved: false };
  if (cached) {
    const reused = reusableGrowingHead(cached, st, head);
    if (reused) {
      sessionStartedAtCache.set(pathname, reused);
      return { value: reused.value, complete: true, headPreserved: true };
    }
  }
  let startedAt: string | null = null;
  for (const line of head.value.text.split("\n").slice(0, 10)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as { timestamp?: unknown; payload?: { timestamp?: unknown } };
      const timestamp = typeof value.payload?.timestamp === "string"
        ? value.payload.timestamp
        : typeof value.timestamp === "string" ? value.timestamp : null;
      if (timestamp && Number.isFinite(Date.parse(timestamp))) {
        startedAt = new Date(timestamp).toISOString();
        break;
      }
    } catch {
      continue;
    }
  }
  if (!singlePass) sessionStartedAtCache.set(pathname, cacheHeadMetadata(st, head.value, startedAt));
  return { value: startedAt, complete: true, headPreserved: false };
}

function projectInfoFromTranscript(pathname: string, stateKey?: string): ProjectInfo | null {
  const persisted = persistedProjects(stateKey).byPath.get(pathname);
  return persisted ? aliasedProjectInfo(persisted.project, persisted.worktree, persisted.repo) : null;
}

function projectInfoFromSlug(slug: string, stateKey?: string): ProjectInfo | null {
  const persisted = persistedProjects(stateKey).bySlug.get(slug);
  return persisted ? aliasedProjectInfo(persisted.project, persisted.worktree, persisted.repo) : null;
}

function scanJsonlTitle(pathname: string, st: fs.Stats, engine: TranscriptEngine): MetadataReadResult<string | null> {
  const cached = titleCache.get(pathname);
  if (cached?.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return { value: cached.value, complete: true, headPreserved: true };
  }
  const head = readHead(pathname, st.size, st.mtimeMs, { maxBytes: HEAD_BYTES });
  if (!head.complete || !head.value) return { value: cached?.value ?? null, complete: false, headPreserved: false };
  if (cached) {
    const reused = reusableGrowingHead(cached, st, head);
    if (reused) {
      titleCache.set(pathname, reused);
      return { value: reused.value, complete: true, headPreserved: true };
    }
  }
  const title = titleFromLines(head.value.text.split("\n").slice(0, 151), engine);
  if (!singlePass) titleCache.set(pathname, cacheHeadMetadata(st, head.value, title));
  return { value: title, complete: true, headPreserved: false };
}

/** Title and first-prompt hydration owned entirely by list/search requests. */
export function searchTextForTranscript(pathname: string, size: number, engine: TranscriptEngine): ConversationSearchText {
  const head = readSearchHead(pathname, size);
  if (!head) return { title: null, firstPrompt: null };
  return conversationSearchText(head.text, engine);
}

function deriveTranscriptMetadata(
  rootName: RootKey,
  pathname: string,
  st: fs.Stats,
  identity: FileDescriptionIdentity,
): { metadata: TranscriptMetadata; complete: boolean; cwdComplete: boolean } {
  const fn = path.basename(pathname);
  let cwd: string | undefined;
  let cwdComplete = identity.complete;
  let sessionStartedAt: string | null = null;
  let nativeParentThreadId: string | null = null;
  let nativeForkSourceThreadId: string | null = null;
  let title: string | null = null;
  let engine: Engine = "claude";
  let kind = "";
  let fmt: Fmt = "plain";
  let complete = identity.complete;
  if (rootName === "codex-sessions") {
    const cwdRead = complete
      ? transcriptCwd(pathname, st)
      : { value: null, complete: false, headPreserved: false };
    complete &&= cwdRead.complete;
    cwdComplete = cwdRead.complete;
    cwd = cwdRead.value ?? undefined;
    if (complete) {
      const startedAtRead = transcriptStartedAt(pathname, st);
      complete &&= startedAtRead.complete;
      sessionStartedAt = startedAtRead.value;
    }
    if (complete) {
      /* One read of the identity header serves both edges it carries: the
         engine-native subagent parent (#339) and the provider-fork source
         (#708). Carrying the fork edge on the description is what keeps
         migration reconciliation off a second bounded prefix read per
         transcript — including a restart served from the persisted scan
         snapshot, where no in-process header cache survives. */
      const sessionMeta = nativeCodexSessionMetaResult(pathname, st.size, st.mtimeMs);
      complete &&= sessionMeta.complete;
      nativeParentThreadId = sessionMeta.parent;
      nativeForkSourceThreadId = sessionMeta.forkedFrom;
    }
    engine = "codex";
    kind = "session";
    fmt = "codex";
    if (complete) {
      const titleRead = scanJsonlTitle(pathname, st, "codex");
      complete &&= titleRead.complete;
      title = titleRead.value;
    }
    title ??= "Codex session";
  } else if (rootName === "claude-projects") {
    const cwdRead = complete
      ? transcriptCwd(pathname, st)
      : { value: null, complete: false, headPreserved: false };
    complete &&= cwdRead.complete;
    cwdComplete = cwdRead.complete;
    cwd = cwdRead.value ?? undefined;
    if (complete) {
      const startedAtRead = transcriptStartedAt(pathname, st);
      complete &&= startedAtRead.complete;
      sessionStartedAt = startedAtRead.value;
    }
    fmt = "claude";
    if (fn.startsWith("agent-")) {
      kind = "subagent";
      const sidecar = complete
        ? identity.sidecarSize === null
          ? { value: null, complete: identity.complete }
          : readJsonResult(pathname.slice(0, -".jsonl".length) + ".meta.json")
        : { value: null, complete: false };
      complete &&= sidecar.complete;
      const meta = sidecar.value ?? {};
      title = stringValue(meta.description) ?? stringValue(meta.name) ?? null;
      /* Workflow subagents (issue #339) ship no sidecar name/description. Their
         transcript still carries the delegated sidechain prompt, so the first
         real user message names the card instead of a generic «Subagent …». */
      if (!title && complete) {
        const titleRead = scanJsonlTitle(pathname, st, "claude");
        complete &&= titleRead.complete;
        title = titleRead.value;
      }
      title ??= "Subagent " + fn.slice("agent-".length).split(".")[0];
    } else {
      kind = "session";
      if (complete) {
        const titleRead = scanJsonlTitle(pathname, st, "claude");
        complete &&= titleRead.complete;
        title = titleRead.value;
      }
      title ??= "Claude session";
    }
  } else if (rootName === "openclaw-sessions") {
    /* The header record carries `cwd` and `timestamp` at the top level, the
       same place `transcriptCwd`/`transcriptStartedAt` already look, so both
       readers work unchanged. No OpenClaw record carries a title — there is no
       `summary` or `ai-title` analogue on disk — so the first user prompt
       names the card, through the same `goodTitle` path the other engines use. */
    const cwdRead = complete
      ? transcriptCwd(pathname, st)
      : { value: null, complete: false, headPreserved: false };
    complete &&= cwdRead.complete;
    cwdComplete = cwdRead.complete;
    cwd = cwdRead.value ?? undefined;
    if (complete) {
      const startedAtRead = transcriptStartedAt(pathname, st);
      complete &&= startedAtRead.complete;
      sessionStartedAt = startedAtRead.value;
    }
    engine = "openclaw";
    kind = "session";
    fmt = "openclaw";
    if (complete) {
      const titleRead = scanJsonlTitle(pathname, st, "openclaw");
      complete &&= titleRead.complete;
      title = titleRead.value;
    }
    title ??= "OpenClaw session";
  } else if (rootName === "copilot-sessions") {
    /* `session.start.data.context.cwd` names the directory; the title is the
       CLI's own `workspace.yaml` name, else the first user prompt. */
    const cwdRead = complete
      ? transcriptCwd(pathname, st)
      : { value: null, complete: false, headPreserved: false };
    complete &&= cwdRead.complete;
    cwdComplete = cwdRead.complete;
    cwd = cwdRead.value ?? undefined;
    if (complete) {
      const startedAtRead = transcriptStartedAt(pathname, st);
      complete &&= startedAtRead.complete;
      sessionStartedAt = startedAtRead.value;
    }
    engine = "copilot";
    kind = "session";
    fmt = "copilot";
    title = copilotWorkspaceTitle(pathname);
    if (!title && complete) {
      const titleRead = scanJsonlTitle(pathname, st, "copilot");
      complete &&= titleRead.complete;
      title = titleRead.value;
    }
    title ??= "Copilot session";
  } else if (rootName === "antigravity-sessions") {
    /* Host-written Antigravity `events.jsonl`: `session.start.data.cwd` names
       the workspace and `user.message.data.content` supplies the fallback title. */
    const cwdRead = complete
      ? transcriptCwd(pathname, st)
      : { value: null, complete: false, headPreserved: false };
    complete &&= cwdRead.complete;
    cwdComplete = cwdRead.complete;
    cwd = cwdRead.value ?? undefined;
    if (complete) {
      const startedAtRead = transcriptStartedAt(pathname, st);
      complete &&= startedAtRead.complete;
      sessionStartedAt = startedAtRead.value;
    }
    engine = "antigravity";
    kind = "session";
    fmt = "antigravity";
    if (complete) {
      const titleRead = scanJsonlTitle(pathname, st, "antigravity");
      complete &&= titleRead.complete;
      title = titleRead.value;
    }
    title ??= "Antigravity session";
  } else if (rootName === "claude-tasks") {
    engine = "shell";
    kind = "background";
    title = "Background task " + fn.split(".")[0];
  }
  const label = cleanTitle(title ?? fn, 120);
  return {
    metadata: {
      cwd,
      sessionStartedAt,
      nativeParentThreadId,
      nativeForkSourceThreadId,
      // Detach short slices from the original prompt, preserving UTF-16.
      title: singlePass ? Buffer.from(label, "utf16le").toString("utf16le") : label,
      engine,
      kind,
      fmt,
    },
    complete,
    cwdComplete,
  };
}

function resolveProjectOverlay(
  rootName: RootKey,
  root: string,
  pathname: string,
  cwd: string | undefined,
  cwdAuthoritative: boolean,
  stateKey: string,
): ProjectOverlay {
  const cached = projectOverlayCache.get(pathname);
  if (cwdAuthoritative && cached && cached.stateKey === stateKey && cached.cwd === cwd) {
    return {
      project: cached.project,
      projectName: cached.projectName,
      projectUnresolved: cached.projectUnresolved,
      worktree: cached.worktree,
      projectRoot: cached.projectRoot,
    };
  }
  let info: ProjectInfo | null = null;
  if (rootName === "codex-sessions") {
    info = (cwd ? projectInfoFromCwd(cwd, stateKey) : null) ?? projectInfoFromTranscript(pathname, stateKey);
  } else if (rootName === "claude-projects") {
    const rel = path.relative(root, pathname);
    const slug = rel.split(path.sep)[0] ?? "";
    const worktreeInfo = worktreeFromSlug(slug);
    info = (cwd ? projectInfoFromCwd(cwd, stateKey) : null)
      ?? projectInfoFromTranscript(pathname, stateKey)
      ?? (worktreeInfo
        ? aliasedProjectInfo(worktreeInfo.project, worktreeInfo.worktree, worktreeInfo.repo)
        : aliasedProjectInfo(projectFromSlug(slug)));
  } else if (rootName === "copilot-sessions" || rootName === "antigravity-sessions") {
    /* The same one algorithm as every other engine: a Copilot or Antigravity
       session started in a live or deleted worktree groups under its parent repository. */
    info = (cwd ? projectInfoFromCwd(cwd, stateKey) : null) ?? projectInfoFromTranscript(pathname, stateKey);
  } else if (rootName === "openclaw-sessions") {
    /* The workspace recognizer inside `projectInfoFromCwd` is what gives an
       OpenClaw session a stable project, and it only runs if this branch calls
       it: the overlay reaches `projectInfoFromCwd` from the Codex and Claude
       branches alone. */
    info = (cwd ? projectInfoFromCwd(cwd, stateKey) : null) ?? projectInfoFromTranscript(pathname, stateKey);
  } else if (rootName === "claude-tasks") {
    const rel = path.relative(root, pathname);
    const slug = rel.split(path.sep)[0] ?? "";
    info = projectInfoFromSlug(slug, stateKey) ?? aliasedProjectInfo(projectFromSlug(slug));
  }
  info ??= unresolvedProjectInfo();
  const overlay: ProjectOverlay = {
    project: info.project,
    projectName: info.displayName,
    projectUnresolved: info.unresolved,
    worktree: info.worktree,
    projectRoot: cwd ? projectRootForCwd(cwd) ?? null : undefined,
  };
  if (cwdAuthoritative && !singlePass) projectOverlayCache.set(pathname, { ...overlay, stateKey, cwd });
  return overlay;
}

/** Refresh state-backed project attribution from a durable complete summary.
    A resolver-version migration can reuse transcript metadata while deriving
    the current project, worktree, and canonical root. */
export function reprojectFileDescription(
  rootName: RootKey,
  root: string,
  pathname: string,
  description: FileDescription,
  stateKey = projectResolutionStateKey(),
): FileDescription {
  const overlay = resolveProjectOverlay(rootName, root, pathname, description.cwd, true, stateKey);
  return {
    ...description,
    project: overlay.project,
    projectName: overlay.projectName,
    projectUnresolved: overlay.projectUnresolved,
    worktree: overlay.worktree,
    projectRoot: overlay.projectRoot,
  };
}

export function describeFile(
  rootName: RootKey,
  root: string,
  pathname: string,
  st: fs.Stats,
  stateKey = projectResolutionStateKey(),
  identity = fileDescriptionIdentity(rootName, pathname, st),
): FileDescriptionResult {
  const cachedMeta = transcriptMetaCache.get(pathname);
  let metadata: TranscriptMetadata;
  let complete: boolean;
  let cwdAuthoritative: boolean;
  if (identity.complete && cachedMeta && sameFileDescriptionIdentity(cachedMeta.identity, identity)) {
    metadata = cachedMeta.metadata;
    complete = true;
    cwdAuthoritative = true;
  } else {
    const derived = deriveTranscriptMetadata(rootName, pathname, st, identity);
    metadata = derived.metadata;
    complete = derived.complete;
    cwdAuthoritative = derived.cwdComplete;
    if (complete && !singlePass) transcriptMetaCache.set(pathname, { identity, metadata });
  }
  const overlay = resolveProjectOverlay(rootName, root, pathname, metadata.cwd, cwdAuthoritative, stateKey);
  const description: FileDescription = {
    project: overlay.project,
    projectName: overlay.projectName,
    projectUnresolved: overlay.projectUnresolved,
    worktree: overlay.worktree,
    cwd: metadata.cwd,
    sessionStartedAt: metadata.sessionStartedAt,
    nativeParentThreadId: metadata.nativeParentThreadId,
    nativeForkSourceThreadId: metadata.nativeForkSourceThreadId,
    projectRoot: overlay.projectRoot,
    title: metadata.title,
    engine: metadata.engine,
    kind: metadata.kind,
    fmt: metadata.fmt,
  };
  return { description, complete };
}

export function describe(
  rootName: RootKey,
  root: string,
  pathname: string,
  st: fs.Stats,
  stateKey?: string,
  identity?: FileDescriptionIdentity,
  options: { readOnly?: boolean } = {},
): FileDescription {
  if (options.readOnly) {
    // The protected-host consumer needs native metadata, never project
    // attribution. Project documents can open a writer even on a read (and
    // checkpoint its WAL on close); keep that entire overlay out of this
    // opt-in path. Do not populate production attribution caches either.
    const { metadata, complete } = deriveTranscriptMetadata(rootName, pathname, st,
      identity === undefined ? fileDescriptionIdentity(rootName, pathname, st) : identity);
    if (!complete) throw new Error("Read-only native description incomplete");
    return { ...metadata, project: UNRESOLVED_PROJECT, projectName: UNRESOLVED_PROJECT_NAME, projectUnresolved: true };
  }
  // Preserve the production defaults' original order: state, then identity.
  const resolvedState = stateKey === undefined ? projectResolutionStateKey() : stateKey;
  const resolvedIdentity = identity === undefined ? fileDescriptionIdentity(rootName, pathname, st) : identity;
  return describeFile(rootName, root, pathname, st, resolvedState, resolvedIdentity).description;
}
