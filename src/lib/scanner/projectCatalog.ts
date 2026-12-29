import path from "node:path";
import { projectListOmission, projectServiceRoots } from "@/lib/projects/listVisibility";

import { migrateBoardProjects } from "@/lib/board/store";
import { forEachCooperatively, mapCooperatively } from "@/lib/cooperative";
import {
  durableProjectAliasCandidates,
  persistProjectAliases,
  projectAliasesCanAccept,
  recordProjectRemote,
  type ProjectAliasRegistration,
} from "@/lib/projects/aliases";
import {
  forgeRenameCandidateFor,
  forgeRenameCandidatesFromMoves,
  scheduleForgeRenames,
  type ForgeRenameCandidate,
} from "@/lib/projects/forgeRename";
import {
  displayNameFromProjectIdentity,
  isRepositoryProjectId,
  localRepositoryProjectId,
  projectIdentityFromRepositoryRoot,
  repositoryRootForPath,
} from "@/lib/projects/identity";
import { projectSuccessionFor, recordProjectSuccessions } from "@/lib/projects/succession";

import type { Engine, Fmt, ProjectCatalogEntry, RootKey } from "../types";
import { replaceConversationCatalog, type ConversationCatalogEntry } from "./conversationCatalog";
import {
  describeFile,
  fileDescriptionIdentity,
  observeWorktreeResolution,
  reprojectFileDescription,
  type FileDescription,
} from "./describe";
import type { RawEntry } from "./discover";
import {
  isConversation,
  PROJECT_SUMMARY_VERSION,
  readProjectCatalog,
  writeProjectCatalog,
  type CachedProjectFile,
} from "./projectCatalogStore";
import { PROJECT_RESOLUTION_VERSION, projectResolutionStateKey } from "./projectState";

export type ParsedFileSummary = FileDescription;

type ProjectCatalogFile = Omit<CachedProjectFile, "stateKey"> & {
  stateKey: string;
  path: string;
  title: string;
  titleCached: boolean;
  engine: Engine;
  fmt: Fmt;
};

/** The catalog a pass reads: shared with every reader of the same revision,
    so a pass never writes into it. */
type ProjectCatalogState = {
  resolutionVersion: number;
  /** The state key of every record that names none of its own. */
  stateKey: string | null;
  files: ReadonlyMap<string, CachedProjectFile>;
};

const CATALOG_PERSISTENCE_DIAGNOSTIC_MS = 60_000;
let lastCatalogPersistenceDiagnosticAt = Number.NEGATIVE_INFINITY;
const projectCatalogRuntime = globalThis as typeof globalThis & {
  __llvProjectCatalogPublicationGeneration?: number;
  __llvProjectCatalogPersistenceGeneration?: number;
};

export interface ProjectCatalogScanToken {
  publication: number;
  persistence: number | null;
}

export function beginProjectCatalogScan(persist: boolean): ProjectCatalogScanToken {
  const publication = (projectCatalogRuntime.__llvProjectCatalogPublicationGeneration ?? 0) + 1;
  projectCatalogRuntime.__llvProjectCatalogPublicationGeneration = publication;
  if (!persist) return { publication, persistence: null };
  const persistence = (projectCatalogRuntime.__llvProjectCatalogPersistenceGeneration ?? 0) + 1;
  projectCatalogRuntime.__llvProjectCatalogPersistenceGeneration = persistence;
  return { publication, persistence };
}

export function isProjectCatalogScanCurrent(scanToken: ProjectCatalogScanToken): boolean {
  return projectCatalogRuntime.__llvProjectCatalogPublicationGeneration === scanToken.publication;
}

export function publishConversationCatalogForScan(
  entries: ConversationCatalogEntry[],
  scanToken: ProjectCatalogScanToken,
  complete: boolean,
): boolean {
  if (!isProjectCatalogScanCurrent(scanToken) || !complete) return false;
  replaceConversationCatalog(entries);
  return true;
}

export type RecordedProjectAttribution = { project: string; projectName?: string };

/** The persisted index, read once per committed revision. Its records are
    shared with every later reader: never mutate them. */
function indexedCatalogState(): ProjectCatalogState {
  const view = readProjectCatalog();
  return { resolutionVersion: view.resolutionVersion ?? PROJECT_RESOLUTION_VERSION, stateKey: view.stateKey, files: view.files };
}

/**
 * The project each transcript holds now, without a scan and without writing
 * the index. A persisted record answers only under the checks a catalog pass
 * applies before reusing it (`cachedFile`): the working directories the
 * records name are observed for linked checkouts first, and a record whose
 * resolution state has moved since is projected again from its own metadata,
 * because a folder can become a worktree while its transcript keeps the same
 * bytes. A transcript the index does not hold, or holds for other bytes, is
 * described from its head. Null when more than `describeLimit` transcripts
 * need describing or one of them cannot be described completely: a caller
 * then has no proof of which projects exist.
 */
export async function currentProjectAttributions(
  entries: readonly RawEntry[],
  describeLimit: number,
): Promise<RecordedProjectAttribution[] | null> {
  const index = indexedCatalogState();
  const observed = new Set<string>();
  await forEachCooperatively(entries, (entry) => {
    const cwd = index.files.get(entry.path)?.cwd;
    if (!cwd || observed.has(cwd)) return;
    observed.add(cwd);
    observeWorktreeResolution(cwd);
  });
  const stateKey = projectResolutionStateKey();
  const projects = new Map<string, RecordedProjectAttribution>();
  let described = 0;
  let verified = true;
  await forEachCooperatively(entries, (entry) => {
    if (!verified) return;
    const record = index.files.get(entry.path);
    const recordedBytes = record?.summaryVersion === PROJECT_SUMMARY_VERSION
      && record.size === entry.st.size
      && record.mtimeMs === entry.st.mtimeMs;
    if (!recordedBytes && (described += 1) > describeLimit) {
      verified = false;
      return;
    }
    const file = cachedFile(entry, index, stateKey);
    if (file.summaryVersion !== PROJECT_SUMMARY_VERSION) {
      verified = false;
      return;
    }
    const project = file.project || "other";
    projects.set(`${project}\0${file.projectName ?? ""}`, { project, projectName: file.projectName });
  });
  return verified ? [...projects.values()] : null;
}

function persistenceDiagnostic(operation: string, target: string, error: unknown): void {
  const now = Date.now();
  if (now - lastCatalogPersistenceDiagnosticAt < CATALOG_PERSISTENCE_DIAGNOSTIC_MS) return;
  lastCatalogPersistenceDiagnosticAt = now;
  const detail = error instanceof Error ? `${error.message}${"code" in error && error.code ? ` (${String(error.code)})` : ""}` : String(error);
  console.error(`[project catalog] ${operation} failed for ${target}: ${detail}; a later scan will retry`);
}

function engineForRoot(rootName: RootKey): ProjectCatalogFile["engine"] {
  if (rootName === "codex-sessions") return "codex";
  if (rootName === "claude-projects") return "claude";
  if (rootName === "openclaw-sessions") return "openclaw";
  if (rootName === "copilot-sessions") return "copilot";
  if (rootName === "antigravity-sessions") return "antigravity";
  return "shell";
}

function fmtForRoot(rootName: RootKey): ProjectCatalogFile["fmt"] {
  if (rootName === "codex-sessions") return "codex";
  if (rootName === "claude-projects") return "claude";
  if (rootName === "openclaw-sessions") return "openclaw";
  if (rootName === "copilot-sessions") return "copilot";
  if (rootName === "antigravity-sessions") return "antigravity";
  return "plain";
}

function fallbackTitle(raw: RawEntry, kind: string): string {
  const filename = path.basename(raw.path);
  if (kind === "subagent") return "Subagent " + filename.slice("agent-".length).split(".")[0];
  if (raw.rootName === "codex-sessions") return "Codex session";
  if (raw.rootName === "claude-projects") return "Claude session";
  if (raw.rootName === "openclaw-sessions") return "OpenClaw session";
  if (raw.rootName === "copilot-sessions") return "Copilot session";
  if (raw.rootName === "antigravity-sessions") return "Antigravity session";
  return "Background task " + filename.split(".")[0];
}

function cachedFile(raw: RawEntry, state: ProjectCatalogState, stateKey: string): ProjectCatalogFile {
  if (raw.rootName === "opencode-sessions") {
    return {
      ...raw.description,
      path: raw.path,
      rootName: raw.rootName,
      size: raw.st.size,
      mtimeMs: raw.st.mtimeMs,
      stateKey,
      summaryVersion: PROJECT_SUMMARY_VERSION,
      session: true,
      projectRoot: raw.description.projectRoot ?? null,
      titleCached: true,
    };
  }
  const cached = state.files.get(raw.path);
  /* A record names its own state key only when it differs from the catalog's. */
  const cachedStateKey = cached?.stateKey ?? state.stateKey;
  const identity = fileDescriptionIdentity(raw.rootName, raw.path, raw.st);
  const durableSummaryMatches = identity.complete
    && cached?.summaryVersion === PROJECT_SUMMARY_VERSION
    && cached.size === raw.st.size
    && cached.mtimeMs === raw.st.mtimeMs
    && cached.sidecarSize === identity.sidecarSize
    && cached.sidecarMtimeMs === identity.sidecarMtimeMs
    && cached.projectRoot !== undefined;
  if (durableSummaryMatches && (
    state.resolutionVersion !== PROJECT_RESOLUTION_VERSION
    || cachedStateKey !== stateKey
  )) {
    const description = reprojectFileDescription(raw.rootName, raw.root, raw.path, {
      project: cached.project,
      projectName: cached.projectName ?? displayNameFromProjectIdentity(cached.project),
      projectUnresolved: cached.projectUnresolved,
      worktree: cached.worktree,
      cwd: cached.cwd ?? undefined,
      sessionStartedAt: cached.sessionStartedAt,
      nativeParentThreadId: cached.nativeParentThreadId,
      nativeForkSourceThreadId: cached.nativeForkSourceThreadId,
      projectRoot: cached.projectRoot,
      title: cached.title ?? fallbackTitle(raw, cached.kind),
      engine: cached.engine ?? engineForRoot(raw.rootName),
      kind: cached.kind,
      fmt: cached.fmt ?? fmtForRoot(raw.rootName),
    }, stateKey);
    const file: ProjectCatalogFile = {
      ...cached,
      path: raw.path,
      stateKey,
      project: description.project,
      projectName: description.projectName,
      projectUnresolved: description.projectUnresolved,
      projectRoot: description.projectRoot ?? null,
      worktree: description.worktree,
      cwd: description.cwd,
      session: isConversation(raw.rootName, description.kind),
      title: description.title,
      titleCached: true,
      engine: description.engine,
      kind: description.kind,
      fmt: description.fmt,
    };
    return file;
  }
  if (
    state.resolutionVersion === PROJECT_RESOLUTION_VERSION &&
    identity.complete &&
    cached &&
    cached.size === raw.st.size &&
    cached.mtimeMs === raw.st.mtimeMs &&
    (cached.summaryVersion !== PROJECT_SUMMARY_VERSION || (
      cached.sidecarSize === identity.sidecarSize &&
      cached.sidecarMtimeMs === identity.sidecarMtimeMs
    )) &&
    cachedStateKey === stateKey &&
    cached.projectRoot !== undefined
  ) {
    if (cached.summaryVersion !== PROJECT_SUMMARY_VERSION) {
      const described = describeFile(raw.rootName, raw.root, raw.path, raw.st, stateKey, identity);
      const meta = described.description;
      const refreshProjectMetadata = cached.summaryIncomplete === true;
      return {
        ...cached,
        stateKey,
        summaryVersion: described.complete ? PROJECT_SUMMARY_VERSION : undefined,
        summaryIncomplete: refreshProjectMetadata && !described.complete ? true : undefined,
        sidecarSize: identity.sidecarSize,
        sidecarMtimeMs: identity.sidecarMtimeMs,
        path: raw.path,
        project: refreshProjectMetadata ? meta.project || "other" : cached.project,
        projectName: refreshProjectMetadata
          ? meta.projectName
          : cached.projectName ?? displayNameFromProjectIdentity(cached.project),
        projectUnresolved: refreshProjectMetadata ? meta.projectUnresolved : cached.projectUnresolved,
        projectRoot: refreshProjectMetadata ? meta.projectRoot ?? null : cached.projectRoot,
        kind: refreshProjectMetadata ? meta.kind : cached.kind,
        session: isConversation(raw.rootName, refreshProjectMetadata ? meta.kind : cached.kind),
        worktree: refreshProjectMetadata ? meta.worktree : cached.worktree,
        cwd: meta.cwd,
        sessionStartedAt: meta.sessionStartedAt,
        nativeParentThreadId: meta.nativeParentThreadId,
        nativeForkSourceThreadId: meta.nativeForkSourceThreadId,
        title: meta.title,
        titleCached: true,
        engine: meta.engine,
        fmt: meta.fmt,
      };
    }
    return {
      path: raw.path,
      ...cached,
      stateKey,
      session: isConversation(raw.rootName, cached.kind),
      cwd: cached.cwd ?? undefined,
      sessionStartedAt: cached.sessionStartedAt,
      nativeParentThreadId: cached.nativeParentThreadId,
      nativeForkSourceThreadId: cached.nativeForkSourceThreadId,
      title: cached.title ?? fallbackTitle(raw, cached.kind),
      titleCached: typeof cached.title === "string",
      engine: cached.engine ?? engineForRoot(raw.rootName),
      fmt: cached.fmt ?? fmtForRoot(raw.rootName),
    };
  }
  const described = describeFile(raw.rootName, raw.root, raw.path, raw.st, stateKey, identity);
  const meta = described.description;
  const prior = !described.complete && cached?.summaryVersion === PROJECT_SUMMARY_VERSION ? cached : undefined;
  const file: ProjectCatalogFile = {
    summaryVersion: described.complete ? PROJECT_SUMMARY_VERSION : undefined,
    summaryIncomplete: described.complete ? undefined : true,
    path: raw.path,
    rootName: raw.rootName,
    size: raw.st.size,
    mtimeMs: raw.st.mtimeMs,
    sidecarSize: identity.sidecarSize,
    sidecarMtimeMs: identity.sidecarMtimeMs,
    stateKey,
    project: prior?.project ?? (meta.project || "other"),
    projectName: prior?.projectName ?? meta.projectName,
    projectUnresolved: prior?.projectUnresolved ?? meta.projectUnresolved,
    projectRoot: prior ? prior.projectRoot ?? null : meta.projectRoot ?? null,
    kind: meta.kind,
    session: isConversation(raw.rootName, meta.kind),
    worktree: prior?.worktree ?? meta.worktree,
    cwd: prior ? prior.cwd ?? undefined : meta.cwd,
    sessionStartedAt: prior ? prior.sessionStartedAt : meta.sessionStartedAt,
    nativeParentThreadId: prior ? prior.nativeParentThreadId : meta.nativeParentThreadId,
    nativeForkSourceThreadId: prior ? prior.nativeForkSourceThreadId : meta.nativeForkSourceThreadId,
    title: meta.title,
    titleCached: true,
    engine: meta.engine,
    fmt: meta.fmt,
  };
  return file;
}

function claudeSlug(raw: RawEntry): string | null {
  if (raw.rootName !== "claude-projects" && raw.rootName !== "claude-tasks") return null;
  return path.relative(raw.root, raw.path).split(path.sep)[0] || null;
}

/** Whether `project` is the local repository id some folder in `folders`
    minted: of the folder itself, or of the repository it sits in while it
    exists. */
function pathDerivedRepositoryKey(project: string, folders: Iterable<string | null | undefined>): boolean {
  for (const folder of folders) {
    if (!folder?.trim()) continue;
    const roots = new Set([folder, repositoryRootForPath(folder)].filter((root): root is string => Boolean(root)));
    for (const root of roots) {
      if (localRepositoryProjectId(root) === project) return true;
    }
  }
  return false;
}

/** Project roots whose remote this process has already put in the ledger. */
const ledgerRecordedRoots = new Set<string>();

function migrationPlan(
  changes: ReadonlyMap<string, ReadonlySet<string>>,
  groups: ReadonlyMap<string, ProjectCatalogEntry>,
): { migrations: Map<string, string>; conflicts: string[] } {
  const migrations = new Map<string, string>();
  const conflicts: string[] = [];
  for (const [source, targets] of changes) {
    if (targets.size !== 1) {
      conflicts.push(source);
      continue;
    }
    let target = targets.values().next().value;
    const seen = new Set([source]);
    while (target && (groups.get(target)?.conversations ?? 0) === 0) {
      if (seen.has(target)) {
        target = undefined;
        break;
      }
      seen.add(target);
      const next = changes.get(target);
      if (next?.size !== 1) break;
      target = next.values().next().value;
    }
    if (target && target !== source && (groups.get(target)?.conversations ?? 0) > 0) migrations.set(source, target);
  }
  return { migrations, conflicts };
}

export async function projectCatalogSnapshotFromRaw(raw: RawEntry[], options: {
  persist?: boolean;
  persistIndex?: boolean;
  excludedSummaryPaths?: ReadonlySet<string>;
  scanToken?: ProjectCatalogScanToken;
  complete?: boolean;
  /** Internal second projection after an atomic recovery, using the same raw inventory. */
  recoverWorktrees?: boolean;
} = {}): Promise<{
  projectCatalog: ProjectCatalogEntry[];
  projectByPath: Map<string, string>;
  conversationCatalog: ConversationCatalogEntry[];
  summaryByPath: Map<string, ParsedFileSummary>;
  complete: boolean;
}> {
  const persistIndex = options.persist !== false || options.persistIndex === true;
  const scanToken = options.scanToken ?? beginProjectCatalogScan(persistIndex);
  const state = indexedCatalogState();
  /* A warm summary still sees the cwd alive. Learn before deciding whether
     cached project overlays are reusable, including catalog-only scans. */
  const observed = new Set<string>();
  await forEachCooperatively(raw, (entry) => {
    const cwd = state.files.get(entry.path)?.cwd;
    if (!cwd || observed.has(cwd)) return;
    observed.add(cwd);
    observeWorktreeResolution(cwd);
  });
  const stateKey = projectResolutionStateKey();
  const nextFiles: Record<string, CachedProjectFile> = {};
  const groups = new Map<string, ProjectCatalogEntry>();
  const rootCandidates = new Map<string, Map<string, { count: number; newest: number }>>();
  const priorWorktrees = new Map<string, CachedProjectFile>();
  const directoryFolders = new Map<string, string>();
  const projectByPath = new Map<string, string>();
  const previousProjects = new Map<string, string | undefined>();
  /* The folders a file's previous record named, read before it is
     re-described: what proves a changed key was minted from a path. */
  const previousFolders = new Map<string, Array<string | null | undefined>>();
  await forEachCooperatively(raw, (entry) => {
    const previous = state.files.get(entry.path);
    previousProjects.set(entry.path, previous?.project);
    previousFolders.set(entry.path, [previous?.projectRoot, previous?.cwd]);
  });
  const files = await mapCooperatively(raw, (entry) => cachedFile(entry, state, stateKey));
  const complete = options.complete !== false && files.every((file) => file.summaryVersion === PROJECT_SUMMARY_VERSION);
  const claudeSessionProjects = new Map<string, string>();
  await forEachCooperatively(raw, (entry, index) => {
    const file = files[index]!;
    const slug = file.rootName === "claude-projects" && file.session ? claudeSlug(entry) : null;
    if (slug) claudeSessionProjects.set(slug, file.project);
  });
  await forEachCooperatively(raw, (_entry, index) => {
    const slug = claudeSlug(raw[index]!);
    const project = slug ? claudeSessionProjects.get(slug) : undefined;
    if (project) files[index]!.project = project;
  });
  const changes = new Map<string, Set<string>>();
  const changedSourceFolders = new Map<string, Set<string>>();
  const projectsByCwd = new Map<string, Set<string>>();
  await forEachCooperatively(files, (file) => {
    nextFiles[file.path] = {
      summaryVersion: file.summaryVersion,
      summaryIncomplete: file.summaryIncomplete,
      rootName: file.rootName,
      size: file.size,
      mtimeMs: file.mtimeMs,
      sidecarSize: file.sidecarSize,
      sidecarMtimeMs: file.sidecarMtimeMs,
      stateKey: file.stateKey,
      project: file.project,
      projectName: file.projectName,
      projectUnresolved: file.projectUnresolved,
      projectRoot: file.projectRoot,
      kind: file.kind,
      session: file.session,
      worktree: file.worktree,
      cwd: file.cwd ?? null,
      sessionStartedAt: file.sessionStartedAt ?? null,
      nativeParentThreadId: file.nativeParentThreadId ?? null,
      nativeForkSourceThreadId: file.nativeForkSourceThreadId ?? null,
      title: file.titleCached ? file.title : undefined,
      engine: file.engine,
      fmt: file.fmt,
    };
    if (file.cwd && file.project) {
      const held = projectsByCwd.get(file.cwd) ?? new Set<string>();
      held.add(file.project);
      projectsByCwd.set(file.cwd, held);
    }
    const previousProject = previousProjects.get(file.path);
    if (previousProject && previousProject !== file.project) {
      // An index-only scan can resolve the full chain before recovery runs.
      // Keep the source identity until its alias has been considered.
      if (options.persist === false && file.worktree && previousProject.startsWith("dir-")
        && isRepositoryProjectId(file.project) && file.cwd && state.files.get(file.path)?.cwd === file.cwd) {
        priorWorktrees.set(file.path, state.files.get(file.path)!);
      }
      const targets = changes.get(previousProject) ?? new Set<string>();
      targets.add(file.project);
      changes.set(previousProject, targets);
      const folders = changedSourceFolders.get(previousProject) ?? new Set<string>();
      for (const folder of [...(previousFolders.get(file.path) ?? []), file.cwd, file.projectRoot]) {
        if (folder?.trim()) folders.add(folder);
      }
      changedSourceFolders.set(previousProject, folders);
    }
    const project = file.project || "other";
    projectByPath.set(file.path, project);
    let group = groups.get(project);
    if (!group) {
      group = {
        project,
        displayName: file.projectName ?? displayNameFromProjectIdentity(project),
        smt: 0,
        conversations: 0,
      };
      groups.set(project, group);
    }
    group.smt = Math.max(group.smt, file.mtimeMs / 1000);
    if (file.session) group.conversations += 1;
    if (file.cwd && project.startsWith("dir-") && !directoryFolders.has(project)) directoryFolders.set(project, file.cwd);
    if (file.projectRoot && !options.excludedSummaryPaths?.has(file.path)) {
      const candidates = rootCandidates.get(project) ?? new Map<string, { count: number; newest: number }>();
      const candidate = candidates.get(file.projectRoot) ?? { count: 0, newest: 0 };
      candidate.count += 1;
      candidate.newest = Math.max(candidate.newest, file.mtimeMs);
      candidates.set(file.projectRoot, candidate);
      rootCandidates.set(project, candidates);
    }
  });
  await forEachCooperatively([...rootCandidates], ([project, candidates]) => {
    const projectRoot = [...candidates]
      .sort(([leftPath, left], [rightPath, right]) =>
        right.count - left.count || right.newest - left.newest || leftPath.localeCompare(rightPath))[0]?.[0];
    if (projectRoot) groups.get(project)!.projectRoot = projectRoot;
  });
  await forEachCooperatively([...(options.excludedSummaryPaths ?? [])], (pathname) => {
    const file = nextFiles[pathname];
    const group = file ? groups.get(file.project || "other") : undefined;
    if (file?.session && group && group.conversations > 0) group.conversations -= 1;
  });
  const roots = projectServiceRoots();
  for (const group of groups.values()) {
    const folder = directoryFolders.get(group.project) ?? group.projectRoot;
    const omission = folder && projectListOmission(group.project, folder, roots);
    if (!omission) continue;
    // A temporary clone cannot hide the same remote's ordinary checkout.
    const candidates = rootCandidates.get(group.project);
    if (!directoryFolders.has(group.project) && candidates && candidates.size > 1
      && [...candidates.keys()].some(root => !projectListOmission(group.project, root, roots))) continue;
    group.listOmission = omission;
  }
  const conversationCatalog: ConversationCatalogEntry[] = [];
  const summaryByPath = new Map<string, ParsedFileSummary>();
  await forEachCooperatively(files, (file, index) => {
    summaryByPath.set(file.path, {
      project: file.project || "other",
      projectName: file.projectName ?? displayNameFromProjectIdentity(file.project || "other"),
      projectUnresolved: file.projectUnresolved,
      worktree: file.worktree,
      cwd: file.cwd ?? undefined,
      sessionStartedAt: file.sessionStartedAt,
      nativeParentThreadId: file.nativeParentThreadId,
      nativeForkSourceThreadId: file.nativeForkSourceThreadId,
      projectRoot: file.projectRoot,
      title: file.title,
      engine: file.engine,
      kind: file.kind,
      fmt: file.fmt,
    });
    if (!file.session || file.engine === "shell") return;
    conversationCatalog.push({
      path: file.path,
      root: file.rootName,
      name: path.relative(raw[index]!.root, file.path),
      project: file.project || "other",
      projectName: file.projectName,
      projectUnresolved: file.projectUnresolved,
      worktree: file.worktree,
      title: file.title,
      firstPrompt: "",
      engine: file.engine,
      kind: file.kind,
      fmt: file.fmt,
      mtime: file.mtimeMs / 1000,
      size: file.size,
    });
  });
  const isCurrentPersistence = scanToken.persistence !== null
    && projectCatalogRuntime.__llvProjectCatalogPersistenceGeneration === scanToken.persistence;
  publishConversationCatalogForScan(conversationCatalog, scanToken, complete);
  if (isCurrentPersistence && persistIndex && complete) {
    let boardHealed = true;
    const forgeCandidates: ForgeRenameCandidate[] = [];
    if (options.persist !== false) {
      /* Fill the remote ledger a forge-proven rename reads its old remote from
         (rename-delegatus.md §2.3), once per project root per process. */
      for (const group of groups.values()) {
        if (!group.projectRoot) continue;
        const seen = `${group.project}\0${group.projectRoot}`;
        if (ledgerRecordedRoots.has(seen)) continue;
        ledgerRecordedRoots.add(seen);
        try {
          const identity = projectIdentityFromRepositoryRoot(group.projectRoot);
          if (identity) recordProjectRemote(identity);
        } catch {
          ledgerRecordedRoots.delete(seen);
        }
      }
      try {
        const plan = migrationPlan(changes, groups);
        if (plan.conflicts.length > 0) throw new Error("ambiguous catalog project identity");
        const migrations = plan.migrations;
        /* A file re-described under a new key is the same unproven evidence
           as the durable pass's (§2.4, #2035). Between two repository ids the
           move is kept only when the old key is path-derived: the local id of
           the target's checkout, or of a folder the moved files' own records
           name (a checkout that once resolved as its own repository). Anything
           else is a changed origin, which only the forge may join; with no
           ledger entry for the old key it is never asked, and nothing moves. */
        for (const [source, target] of [...migrations]) {
          if (!isRepositoryProjectId(source) || !isRepositoryProjectId(target)) continue;
          const targetRoot = groups.get(target)?.projectRoot ?? null;
          if (pathDerivedRepositoryKey(source, [targetRoot, ...(changedSourceFolders.get(source) ?? [])])) continue;
          migrations.delete(source);
          const candidate = forgeRenameCandidateFor(source, targetRoot);
          if (candidate) forgeCandidates.push(candidate);
        }
        const registrations: ProjectAliasRegistration[] = [...migrations].map(([source, target]) => ({
          source,
          target,
          displayName: groups.get(target)?.displayName ?? displayNameFromProjectIdentity(target),
        }));
        /* A poisoned durable source must not defer the whole batch: its
           evidence lives in flows/pipelines/workflows state and is re-derived
           on every scan, so skipping it here loses nothing while the clean
           registrations, the board migration, and the catalog write proceed. */
        const durable = durableProjectAliasCandidates();
        forgeCandidates.push(...forgeRenameCandidatesFromMoves(durable.remoteMoves));
        let deferredSources = durable.conflicts.length;
        for (const registration of durable.registrations) {
          const held = migrations.get(registration.source);
          if (held && held !== registration.target) {
            deferredSources += 1;
            continue;
          }
          migrations.set(registration.source, registration.target);
          registrations.push(registration);
        }
        if (deferredSources > 0) {
          console.error(`[project catalog] ${deferredSources} durable project alias source(s) unresolved; persisting the clean batch and retrying them on a later scan`);
        }
        boardHealed = projectAliasesCanAccept(registrations);
        if (boardHealed) boardHealed = migrateBoardProjects(migrations);
        if (boardHealed) {
          boardHealed = persistProjectAliases(registrations);
        }
      } catch {
        boardHealed = false;
      }
    }
    if (boardHealed && options.persist !== false) {
      /* #1874: one working directory under two project keys in the same scan
         is the signature of a folder whose identity moved (it gained a
         repository or an origin after first use). Only those cwds are judged,
         so a scan costs nothing while no folder has moved; the next scan
         re-projects the old key's conversations through the recorded alias. */
      try {
        const movedCwds = [...projectsByCwd].filter(([, projects]) => projects.size > 1);
        recordProjectSuccessions(movedCwds
          .flatMap(([cwd, projects]) => [...projects].map((project) => projectSuccessionFor(project, cwd))));
        /* The same signal, for a remote that changed: a candidate for the
           forge, which alone may prove it a rename. */
        forgeCandidates.push(...movedCwds
          .flatMap(([cwd, projects]) => [...projects].map((project) => forgeRenameCandidateFor(project, cwd)))
          .filter((candidate): candidate is ForgeRenameCandidate => candidate !== null));
      } catch {
        console.error("[project catalog] project identity succession deferred; a later scan will retry");
      }
    }
    /* Network work stays detached from the scan. Unanswered checks can retry
       after the forge cooldown while the catalog keeps using local identity. */
    scheduleForgeRenames(forgeCandidates);
    if (boardHealed) {
      if (options.recoverWorktrees !== false) {
        try {
          const { recoverWorktreeProjects } = await import("@/lib/projects/worktreeBackfill");
          if (isProjectCatalogScanCurrent(scanToken)
            && projectCatalogRuntime.__llvProjectCatalogPersistenceGeneration === scanToken.persistence) {
            const evidence = priorWorktrees.size ? { ...nextFiles, ...Object.fromEntries(priorWorktrees) } : nextFiles;
            const recovery = recoverWorktreeProjects("rescan", evidence);
            if (recovery.folded.length) return projectCatalogSnapshotFromRaw(raw, { ...options, scanToken, recoverWorktrees: false });
          }
        } catch {
          for (const [file, previous] of priorWorktrees) nextFiles[file] = { ...previous, stateKey: previous.stateKey ?? state.stateKey ?? "" };
          console.error("[worktree recovery] catalog recovery deferred; the next startup or full catalog scan retries");
        }
      }
      // A newer read-only scan supersedes presentation, never a durable write.
      if (projectCatalogRuntime.__llvProjectCatalogPersistenceGeneration === scanToken.persistence) {
        try {
          writeProjectCatalog({ resolutionVersion: PROJECT_RESOLUTION_VERSION, stateKey, files: nextFiles });
        } catch (error) {
          persistenceDiagnostic("write", "the project catalog", error);
        }
      }
    } else {
      console.error("[project catalog] board project migration deferred; a later scan will retry");
    }
  }
  return {
    projectCatalog: [...groups.values()]
      .filter((entry) => entry.conversations > 0)
      .sort((a, b) => b.smt - a.smt || a.project.localeCompare(b.project)),
    projectByPath,
    conversationCatalog,
    summaryByPath,
    complete,
  };
}

export async function projectCatalogFromRaw(raw: RawEntry[]): Promise<ProjectCatalogEntry[]> {
  return (await projectCatalogSnapshotFromRaw(raw)).projectCatalog;
}
