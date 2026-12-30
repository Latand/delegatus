import { outerWorktreeRoot } from "./worktreeChain";
import { worktreeMapStore, readProjectDocument } from "./persistence";
import fs from "node:fs";
import path from "node:path";

import { readProjectCatalogRecords } from "@/lib/scanner/projectCatalogStore";

import { normalizeRegistry } from "@/lib/agent/registry";
import { defaultRegistrySqliteFilename, resolveRegistryBackend } from "@/lib/agent/registryBackendIdentity";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { migrateBoardProjects } from "@/lib/board/store";
import { lifecycleEventId, lifecycleJournalPath, readLifecycleJournal } from "@/lib/lifecycle/journal";
import { operatorSafeSummary } from "@/lib/lifecycle/vocabulary";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { readWorktreeRecoveries, worktreeRecoveryCollection, type WorktreeRecoveryRow } from "./worktreeRecoveryStore";
import { stateDir, statePath } from "@/lib/configDir";
import { canonicalProject, projectAliasResolver, projectAliasSnapshot, projectAliasesCanAccept } from "@/lib/projects/aliases";
import { projectCurationSnapshot, type ManualProject } from "@/lib/projects/curation";
import { directoryProjectId, projectIdentityFromRemote, projectIdentityFromRepositoryRoot } from "@/lib/projects/identity";

interface CatalogFile {
  project: string;
  cwd?: string | null;
  projectRoot?: string | null;
}
/** The catalog by transcript path: a scan's own records, or the store's. */
type CatalogFiles = Readonly<Record<string, CatalogFile>> | ReadonlyMap<string, CatalogFile>;

function entriesOfCatalog(files: CatalogFiles): [string, CatalogFile][] {
  return files instanceof Map ? [...files] : Object.entries(files as Readonly<Record<string, CatalogFile>>);
}
interface WorktreeMapping { repo: string; worktree: string }
export interface WorktreeBackfillItem {
  cwd: string;
  checkout?: string;
  source: string;
  target?: string;
  repo?: string;
  recordedParent?: string;
  worktree?: string;
  sessions: number;
  reason: string;
}
export interface WorktreeBackfillReport {
  dryRun: boolean;
  folded: WorktreeBackfillItem[];
  leftAlone: WorktreeBackfillItem[];
  rescanned: boolean;
}

const TRANSCRIPT_HINT_MAX_BYTES = 32 * 1024 * 1024;
const NATIVE_RECORD_MAX_BYTES = 4 * 1024 * 1024;

/** Check complete native records, including those after a large prompt. A
    transcript over 32 MiB, a record over 4 MiB, or incomplete JSON vetoes the
    checkout: unchecked bytes may hold conflicting evidence. Never infer a
    repository from prose. */
function transcriptHints(filename: string): { branches: string[]; remotes: string[]; unreadable: boolean } {
  const branches = new Set<string>();
  const remotes = new Set<string>();
  let checkedRecord = false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filename, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > TRANSCRIPT_HINT_MAX_BYTES) throw new Error("Transcript exceeds evidence bound");
    const buffer = Buffer.alloc(stat.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const read = fs.readSync(fd, buffer, bytes, buffer.length - bytes, bytes);
      if (read === 0) break;
      bytes += read;
    }
    const after = fs.fstatSync(fd);
    if (bytes !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error("Transcript changed during evidence read");
    for (let offset = 0; offset < bytes;) {
      const newline = buffer.indexOf(0x0a, offset);
      const end = newline < 0 || newline >= bytes ? bytes : newline;
      if (end - offset > NATIVE_RECORD_MAX_BYTES) throw new Error("Native record exceeds evidence bound");
      const line = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(offset, end));
      offset = end + 1;
      if (!line.trim()) continue;
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (!obj || typeof obj !== "object") throw new Error("Invalid native record");
      const meta = obj.type === "session_meta" ? obj.payload as Record<string, unknown> : obj;
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("Invalid native metadata");
      const git = meta.git as Record<string, unknown> | undefined;
      if (git !== undefined && (!git || typeof git !== "object" || Array.isArray(git))) throw new Error("Invalid native Git metadata");
      for (const value of [meta.gitBranch, git?.branch, git?.repository_url]) {
        if (value !== undefined && value !== null && typeof value !== "string") throw new Error("Invalid native Git hint");
      }
      for (const value of [meta.gitBranch, git?.branch]) if (typeof value === "string" && value.trim()) branches.add(value);
      for (const value of [git?.repository_url]) if (typeof value === "string" && value.trim()) remotes.add(value);
      checkedRecord = true;
    }
    if (!checkedRecord) throw new Error("No complete native record");
    return { branches: [...branches], remotes: [...remotes], unreadable: false };
  } catch {
    return { branches: [], remotes: [], unreadable: true };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function recordedMapping(cwd: string, map: Record<string, WorktreeMapping>): WorktreeMapping | undefined {
  for (let current = cwd; ; current = path.dirname(current)) {
    if (map[current]) return map[current];
    if (current === path.dirname(current)) return undefined;
  }
}

function removed(cwd: string): boolean {
  try { fs.lstatSync(cwd); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** Linked checkouts keep shared branch refs in their common Git directory. */
function branchRefsDirectory(repo: string): string | null {
  try {
    let directory = path.join(repo, ".git");
    if (fs.lstatSync(directory).isFile()) {
      const pointer = /^gitdir:\s*(.+?)\s*$/im.exec(fs.readFileSync(directory, "utf8"))?.[1];
      if (!pointer) return null;
      directory = path.resolve(repo, pointer);
    }
    try {
      const common = fs.readFileSync(path.join(directory, "commondir"), "utf8").trim();
      return common ? path.resolve(directory, common) : directory;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      return directory;
    }
  } catch { return null; }
}

function siblingSuffix(cwd: string, repo: string): string | null {
  const relative = path.relative(path.dirname(repo), cwd);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  const base = path.basename(repo);
  const name = relative.split(path.sep)[0]!;
  if (!name.startsWith(base + "-")) return null;
  const suffix = name.slice(base.length + 1);
  return /^(?:lane-[a-zA-Z0-9][a-zA-Z0-9._-]*|pipeline-[a-zA-Z0-9]+|review|v\d+(?:\.\d+)*-[a-zA-Z0-9][a-zA-Z0-9._-]*)$/.test(suffix) ? suffix : null;
}

/** Planning reads only the supplied catalog, map, checkout metadata and heads.
    Sibling naming only selects candidates; native evidence must confirm them. */
export function planWorktreeBackfill(
  files: CatalogFiles, map: Record<string, WorktreeMapping>, project?: string,
  manualProjects: readonly ManualProject[] = [],
  launchProject?: (filename: string, cwd: string) => string | undefined,
): WorktreeBackfillReport {
  const report: WorktreeBackfillReport = { dryRun: true, folded: [], leftAlone: [], rescanned: false };
  const resolveProject = projectAliasResolver();
  const repositories = new Map<string, { project: string; displayName: string }>();
  // Verify a shared repository only once in each independent evidence read.
  const identities = new Map<string, ReturnType<typeof projectIdentityFromRepositoryRoot>>();
  const identityAt = (root: string) => {
    if (!identities.has(root)) identities.set(root, projectIdentityFromRepositoryRoot(root));
    return identities.get(root);
  };
  const catalogEntries = entriesOfCatalog(files);
  for (const [, file] of catalogEntries) {
    if (!file.projectRoot || !file.project.startsWith("repo-")) continue;
    const identity = identityAt(file.projectRoot);
    if (identity && identity.project === resolveProject(file.project)) repositories.set(path.resolve(file.projectRoot), identity);
  }
  for (const entry of manualProjects) {
    const identity = identityAt(entry.root);
    if (identity?.project === resolveProject(entry.project)) repositories.set(path.resolve(entry.root), identity);
  }
  for (const entry of Object.values(map)) {
    const identity = identityAt(entry.repo);
    if (identity) repositories.set(path.resolve(entry.repo), identity);
  }
  const byFolder = new Map<string, Array<[string, CatalogFile]>>();
  const candidates = new Map<string, Array<[string, CatalogFile]>>();
  const hintsByFile = new Map<string, ReturnType<typeof transcriptHints>>();
  for (const [filename, file] of catalogEntries) {
    if (!file.cwd) continue;
    const folder = file.cwd;
    const siblings = byFolder.get(folder) ?? [];
    siblings.push([filename, file]);
    byFolder.set(folder, siblings);
    if (!file.project.startsWith("dir-")) continue;
    const entries = candidates.get(file.cwd) ?? [];
    entries.push([filename, file]);
    candidates.set(file.cwd, entries);
  }
  const folders = [...byFolder].map(([folder, rows]) => ({ folder: path.resolve(folder), rows }));
  // Prove missing links first. A child can precede its parent in the
  // catalog. Only a successful plan may supply the last link in its chain.
  const proven = new Map<string, string>();
  const rootFor = (repo: string) => outerWorktreeRoot(repo, cwd => map[cwd]?.repo ?? proven.get(cwd));
  const ordered = [...candidates].map(([cwd, entries]) => ({ cwd, entries, held: recordedMapping(cwd, map) }));
  ordered.sort((a, b) => Number(!!a.held) - Number(!!b.held));
  for (const { cwd, entries, held } of ordered) {
    const source = entries[0]![1].project;
    const item: WorktreeBackfillItem = { cwd, source, sessions: entries.length, reason: "" };
    const leave = (reason: string) => { report.leftAlone.push({ ...item, reason }); };
    if (!path.isAbsolute(cwd) || entries.some(([, file]) => file.project !== directoryProjectId(path.resolve(cwd)))) { leave("directory-identity-mismatch"); continue; }
    if (!removed(cwd)) { leave("checkout-present-or-unreadable"); continue; }
    const recordedRoot = held && rootFor(held.repo);
    const matches = [...repositories].filter(([repo]) => (
      held ? recordedRoot === repo : siblingSuffix(cwd, repo) !== null
    ));
    if (matches.length !== 1) { leave(matches.length ? "ambiguous-repository" : held ? "recorded-repository-not-known" : "no-known-sibling-repository"); continue; }
    const [repo, identity] = matches[0]!;
    const checkout = held ? path.resolve(cwd) : path.join(path.dirname(repo), path.relative(path.dirname(repo), cwd).split(path.sep)[0]!);
    if (!held && !removed(checkout)) { leave("checkout-present-or-unreadable"); continue; }
    // A root mapping applies to every descendant on the next scan. Validate
    // its entire catalog footprint, including records outside dir- projects.
    const affected = folders.flatMap(({ folder, rows }) =>
      folder === checkout || folder.startsWith(checkout + path.sep) ? rows : []);
    const hints = affected.map(([filename]) => {
      let hint = hintsByFile.get(filename);
      if (!hint) { hint = transcriptHints(filename); hintsByFile.set(filename, hint); }
      return hint;
    });
    if (hints.some(hint => hint.unreadable)) { leave("unreadable-transcript"); continue; }
    const remotes = hints.flatMap(hint => hint.remotes);
    if (remotes.some(remote => projectIdentityFromRemote(remote, repo)?.project !== identity.project)) { leave("conflicting-repository-hint"); continue; }
    if (affected.some(([, file]) => file.project.startsWith("dir-")
      ? file.project !== directoryProjectId(path.resolve(file.cwd!))
      : resolveProject(file.project) !== identity.project)) { leave("conflicting-project-identity"); continue; }
    if (Object.entries(map).some(([mappedCwd, mapping]) => (
      mappedCwd === checkout || mappedCwd.startsWith(checkout + path.sep)
    ) && rootFor(mapping.repo) !== repo)) { leave("conflicting-recorded-worktree"); continue; }
    const branches = hints.flatMap(hint => hint.branches);
    /* Branches corroborate against repository refs, including branches whose
       checkout was removed. A branch alone never chooses a repository. */
    const refsDirectory = branchRefsDirectory(repo);
    const branchProof = branches.some(branch => {
      if (!refsDirectory || branch === "HEAD" || branch.includes("..") || path.isAbsolute(branch)
        || /[\\\s:]/.test(branch)) return false;
      try {
        const refs = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
        if (refs.some(ref => fs.statSync(path.join(refsDirectory, ref), { throwIfNoEntry: false })?.isFile())) return true;
        return fs.readFileSync(path.join(refsDirectory, "packed-refs"), "utf8").split("\n")
          .some(line => refs.some(ref => line.endsWith(` ${ref}`)));
      } catch { return false; }
    });
    if (!held && !remotes.length && !branchProof) {
      // Detached HEAD identifies no repository. Only accept this fallback
      // for a unique deleted sibling when every native transcript records
      // detached Git activity and its exact launch agrees on the repository.
      const corroborated = hints.every(hint => hint.branches.length === 1 && hint.branches[0] === "HEAD")
        && affected.every(([filename, file]) => launchProject?.(filename, file.cwd!) === identity.project);
      if (!corroborated) {
        leave(branches.length ? "unproven-branch-hint" : "missing-native-evidence"); continue;
      }
    }
    const registrations = affected.filter(([, file]) => file.project.startsWith("dir-"))
      .map(([, file]) => ({ source: file.project, target: identity.project, displayName: identity.displayName }));
    if (!projectAliasesCanAccept(registrations)) { leave("project-alias-conflict"); continue; }
    if (project && identity.project !== project) { leave("target-outside-project"); continue; }
    if (!held) proven.set(checkout, repo);
    report.folded.push({ ...item, checkout, target: identity.project, repo, worktree: held?.worktree ?? path.basename(checkout),
      ...(held && held.repo !== repo ? { recordedParent: held.repo } : {}),
      reason: held ? "recorded-worktree" : remotes.length ? "sibling-name-and-repository-hint"
        : branchProof ? "sibling-name-and-branch-hint" : "detached-sibling-and-launch-repository" });
  }
  return report;
}

/** The stored catalog's records that name a project, or ENOENT while no
    scan has written one. */
function storedCatalogFiles(): Map<string, CatalogFile> {
  const records = readProjectCatalogRecords();
  if (records === null) throw Object.assign(new Error("No project catalog has been written"), { code: "ENOENT" });
  const files = new Map<string, CatalogFile>();
  for (const [filename, record] of records) {
    if (typeof record.project === "string") files.set(filename, record as unknown as CatalogFile);
  }
  return files;
}

function readRecoveryPlan(project?: string, files?: CatalogFiles): WorktreeBackfillReport {
  files ??= storedCatalogFiles();
  projectAliasSnapshot({ strict: true });
  const map: Record<string, WorktreeMapping> = { ...readProjectDocument(worktreeMapStore, "worktree-map.json") };
  for (const row of readWorktreeRecoveries()) {
    if (map[row.cwd] && map[row.cwd]!.repo !== row.repo) throw new Error("Worktree recovery conflicts with a recorded mapping");
    map[row.cwd] = { repo: row.repo, worktree: row.worktree };
  }
  // Opening the writer during a preview can import a registry. Use only
  // its existing path index and close this reader before a recovery write.
  const registryRead: { reader?: SqliteAgentRegistryStore } = {};
  const launchProject = (filename: string, cwd: string) => {
    try {
      if (!registryRead.reader) {
        const registry = statePath("agent-registry.json");
        const backend = resolveRegistryBackend(registry);
        if (backend.pendingJsonImport || (backend.mode !== "sqlite" && backend.mode !== "read")) return;
        const database = backend.sqliteFilename ?? defaultRegistrySqliteFilename(registry);
        if (!fs.existsSync(database)) return;
        registryRead.reader = new SqliteAgentRegistryStore(database, {
          readOnly: true, normalize: value => normalizeRegistry(value),
          initialSnapshot: () => { throw new Error("Worktree recovery cannot import the registry"); },
        });
      }
      const reader = registryRead.reader;
      const owner = reader.inventoryPathOwner(filename);
      if (!owner || reader.inventoryPathIsAmbiguous(filename)) return;
      const conversation = reader.reaperRow("conversations", owner);
      const latest = conversation?.generations.at(-1);
      if (!latest || latest.path !== filename || latest.launchProfile.cwd !== cwd) return;
      const key = latest.launchProfile.project;
      if (conversation?.projectOwnership && conversation.projectOwnership.project !== key) return;
      return key ?? undefined;
    } catch { return undefined; }
  };
  try {
    const report = planWorktreeBackfill(files, map, project, projectCurationSnapshot().manualProjects, launchProject);
    report.folded = report.folded.filter(item => canonicalProject(item.source) !== item.target);
    return report;
  } finally { registryRead.reader?.close(); }
}

/** Automatic writes are admitted only under the startup fence. No evidence
    means no initialization, leases, journal entries or cache writes. */
export function recoverWorktreeProjects(trigger: "startup" | "rescan", files?: CatalogFiles, project?: string): WorktreeBackfillReport {
  assertStateStartupMutation(stateDir(), "worktree project recovery");
  let report: WorktreeBackfillReport;
  try { report = readRecoveryPlan(project, files); }
  catch (error) {
    if (!files && (error as NodeJS.ErrnoException).code === "ENOENT") return { dryRun: false, folded: [], leftAlone: [], rescanned: false };
    throw error;
  }
  report.dryRun = false;
  if (!report.folded.length) return report;
  // Journal, alias and mapping writers serialize with this commit. A
  // failure to merge any board aborts the entire batch, including its evidence.
  return withFileTransactionAttempt(statePath("worktree-map.json"), "worktree recovery is busy", () =>
    withFileTransactionAttempt(statePath("project-aliases.json"), "project aliases are busy", () =>
      withFileTransactionAttempt(lifecycleJournalPath(), "lifecycle journal is busy", () => {
        const confirmed = readRecoveryPlan(project, files);
        confirmed.dryRun = false;
        if (!confirmed.folded.length) return confirmed;
        let seq = readLifecycleJournal().lastSeq;
        const rows: WorktreeRecoveryRow[] = confirmed.folded.map(item => {
          const displayName = projectIdentityFromRepositoryRoot(item.repo!)!.displayName;
          return {
            source: item.source, target: item.target!, displayName,
            cwd: item.checkout ?? item.cwd, repo: item.recordedParent ?? item.repo!, worktree: item.worktree!,
            event: {
              id: lifecycleEventId(`worktree-recovery:${item.source}:${item.target}`), seq: ++seq,
              at: new Date().toISOString(), type: "project_moved", state: "completed", project: item.target!,
              pipelineId: null, stageId: null, attempt: null, conversationId: null, role: null,
              // Keep both identities and the evidence before the unbounded
              // display name so the journal's summary budget preserves why.
              summary: operatorSafeSummary(`Worktree project ${item.source} folded into ${item.target}; ${item.reason}; ${item.sessions} sessions; ${trigger}; ${displayName}`),
            },
          };
        });
        migrateBoardProjects(new Map(rows.map(row => [row.source, row.target])), undefined, {
          collection: worktreeRecoveryCollection(), records: rows,
          validate: () => {
            const fresh = readRecoveryPlan(project, files);
            if (JSON.stringify(fresh.folded) !== JSON.stringify(confirmed.folded)) throw new Error("Worktree recovery evidence changed; retry on the next scan");
          },
        });
        return confirmed;
      })));
}

async function rescanRecoveredWorktrees(): Promise<void> {
  const { discoverFilesWithProjectCatalog } = await import("@/lib/scanner/discover");
  const scan = await discoverFilesWithProjectCatalog();
  if (!scan.complete) throw new Error("Worktree recovery catalog rescan is incomplete; the next full scan retries");
}

function applyWorktreeBackfill(project?: string) {
  const report = recoverWorktreeProjects("startup", undefined, project);
  const sources = new Set(readWorktreeRecoveries().map(row => row.source));
  const pendingProjection = sources.size > 0
    && entriesOfCatalog(storedCatalogFiles()).some(([, file]) => sources.has(file.project));
  return { report, rescanRequired: report.folded.length > 0 || pendingProjection };
}

/** Seats retain a read-only diagnostic. The HTTP/MCP endpoint refuses apply
    now that recovery is automatic. */
export async function backfillWorktreeProjects(options: { dryRun?: boolean; project?: string } = {},
  rescan: () => Promise<void> = rescanRecoveredWorktrees,
): Promise<WorktreeBackfillReport> {
  if (options.dryRun !== false) return readRecoveryPlan(options.project);
  const { report, rescanRequired } = applyWorktreeBackfill(options.project);
  if (rescanRequired) {
    await rescan();
    report.rescanned = true;
  }
  return report;
}

export async function runWorktreeRecoveryAtStartup(
  log: (...args: unknown[]) => void = console.error,
  rescan: () => Promise<void> = rescanRecoveredWorktrees,
  deferRescan?: (refresh: () => Promise<void>) => void,
): Promise<{ folded: number; leftAlone: number }> {
  const warn = () => log("[worktree recovery] startup recovery deferred; the next startup or full catalog scan retries");
  // This return is the worker's commit receipt. Transaction errors must reach
  // the caller so the seat tick stays fenced and recovery can retry.
  const { report, rescanRequired } = applyWorktreeBackfill();
  if (!rescanRequired) return { folded: report.folded.length, leftAlone: report.leftAlone.length };
  const refresh = async () => {
    try { await rescan(); }
    catch { warn(); }
  };
  if (deferRescan) deferRescan(refresh);
  else await refresh();
  return { folded: report.folded.length, leftAlone: report.leftAlone.length };
}
