import { isLegatusProject } from "./serviceProject";
import { projectAliasStore, projectRemoteStore, worktreeMapStore, readProjectDocument } from "./persistence";
import fs from "node:fs";

import { readWorktreeRecoveries } from "./worktreeRecoveryStore";

import { statePath } from "@/lib/configDir";
import { readStateCollectionRows } from "@/lib/state/sqliteStateStore";
import {
  isRepositoryProjectId,
  localRepositoryProjectId,
  projectIdentityFromRepositoryRoot,
  repositoryRootForPath,
  type RepositoryProjectIdentity,
} from "@/lib/projects/identity";

export interface ProjectAliasRegistration {
  source: string;
  target: string;
  displayName: string;
}

export interface ProjectAliasSnapshot {
  aliases: Record<string, string>;
  displayNames: Record<string, string>;
}

/** A remote-to-remote move the durable pass saw but may not alias on its own
    (rename-delegatus.md §2.4): only the forge can prove the two remotes are
    one repository, so it is handed to `forgeRename.ts`. */
export interface RemoteProjectMove {
  source: string;
  target: RepositoryProjectIdentity;
}

export interface DurableProjectAliasCandidates {
  registrations: ProjectAliasRegistration[];
  conflicts: string[];
  remoteMoves: RemoteProjectMove[];
}

function aliasesFile(): string { return statePath("project-aliases.json"); }
function readLegacySnapshot(_requireComplete = false): ProjectAliasSnapshot {
  return readProjectDocument(projectAliasStore, "project-aliases.json");
}

function readSnapshot(requireComplete = false): ProjectAliasSnapshot {
  return withRecoveredAliases(readLegacySnapshot(requireComplete));
}

/* Both inputs are revision-cached objects, so one merge serves every read of
   the same pair and an inverse index kept per snapshot stays valid with it. */
const recoveredMerges = new WeakMap<ProjectAliasSnapshot, { recovered: ReturnType<typeof readWorktreeRecoveries>; merged: ProjectAliasSnapshot }>();

function withRecoveredAliases(legacy: ProjectAliasSnapshot): ProjectAliasSnapshot {
  const recovered = readWorktreeRecoveries();
  if (!recovered.length) return legacy;
  const held = recoveredMerges.get(legacy);
  if (held?.recovered === recovered) return held.merged;
  const merged = mergeRecoveredAliases(legacy, recovered);
  recoveredMerges.set(legacy, { recovered, merged });
  return merged;
}

function mergeRecoveredAliases(legacy: ProjectAliasSnapshot, recovered: ReturnType<typeof readWorktreeRecoveries>): ProjectAliasSnapshot {
  const aliases = { ...legacy.aliases };
  const displayNames = { ...legacy.displayNames };
  for (const row of recovered) {
    if (aliases[row.source] && resolveAlias(aliases[row.source]!, aliases) !== resolveAlias(row.target, aliases)) {
      throw new Error("Worktree recovery conflicts with a project alias");
    }
    aliases[row.source] = row.target;
    displayNames[row.target] = row.displayName;
  }
  return { aliases, displayNames };
}

function resolveAlias(project: string, aliases: Readonly<Record<string, string>>): string {
  if (isLegatusProject(project)) return project;
  let current = project;
  const seen = new Set<string>();
  while (Object.hasOwn(aliases, current) && aliases[current] && !seen.has(current)) {
    const target = aliases[current]!;
    if (isLegatusProject(target)) break;
    seen.add(current);
    current = target;
  }
  return seen.has(current) ? project : current;
}

const aliasScope = globalThis as typeof globalThis & { __delegatusSynchronousAliasSnapshotV1?: ProjectAliasSnapshot };

/** A synchronous leased operation already pins the alias revision in SQLite.
 * Predicates in that operation reuse its snapshot without probing the database
 * and WAL for each row. The scope is restored before any asynchronous work. */
export function withProjectAliasSnapshot<R>(snapshot: ProjectAliasSnapshot, operation: () => R): R {
  const previous = aliasScope.__delegatusSynchronousAliasSnapshotV1;
  aliasScope.__delegatusSynchronousAliasSnapshotV1 = snapshot;
  try { return operation(); }
  finally { aliasScope.__delegatusSynchronousAliasSnapshotV1 = previous; }
}

export function canonicalProject(project: string): string {
  if (isLegatusProject(project)) return project;
  return resolveAlias(project, (aliasScope.__delegatusSynchronousAliasSnapshotV1 ?? readSnapshot()).aliases);
}

/** The alias snapshot one decision resolves every key against. Shared and
    read-only: callers never change it. */
export function pinnedProjectAliases(): ProjectAliasSnapshot {
  return aliasScope.__delegatusSynchronousAliasSnapshotV1 ?? readSnapshot();
}

const aliasInverses = new WeakMap<ProjectAliasSnapshot, ReadonlyMap<string, readonly string[]>>();

function aliasInverse(snapshot: ProjectAliasSnapshot): ReadonlyMap<string, readonly string[]> {
  const held = aliasInverses.get(snapshot);
  if (held) return held;
  const inverse = new Map<string, string[]>();
  for (const key of Object.keys(snapshot.aliases)) {
    const current = resolveAlias(key, snapshot.aliases);
    if (current === key) continue;
    const keys = inverse.get(current);
    if (keys) keys.push(key);
    else inverse.set(current, [key]);
  }
  aliasInverses.set(snapshot, inverse);
  return inverse;
}

/** Canonical key and its predecessors, resolved against one durable snapshot.
    The inverse map is built once per snapshot, so a decision about one project
    does not walk the alias map again. */
export function projectAliasKeys(project: string, snapshot: ProjectAliasSnapshot = pinnedProjectAliases()): string[] {
  if (isLegatusProject(project)) return [project];
  const current = resolveAlias(project, snapshot.aliases);
  return [current, ...aliasInverse(snapshot).get(current) ?? []];
}

/** Resolve a batch against one alias snapshot without filesystem reads per row. */
export function projectAliasResolver(snapshot: ProjectAliasSnapshot = readSnapshot()): (project: string) => string {
  const { aliases } = snapshot;
  return (project) => resolveAlias(project, aliases);
}

export function projectAliasSnapshot(options: { strict?: boolean } = {}): ProjectAliasSnapshot {
  const snapshot = readSnapshot(options.strict);
  return {
    aliases: { ...snapshot.aliases },
    displayNames: { ...snapshot.displayNames },
  };
}

function readObject(filename: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(fs.readFileSync(statePath(filename), "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function storedWorktreeRepositories(): ReadonlyMap<string, string> {
  const stored = readProjectDocument(worktreeMapStore, "worktree-map.json");
  if (!stored) return new Map();
  const repositories = new Map<string, string>();
  for (const [cwd, value] of Object.entries(stored)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const repo = (value as Record<string, unknown>).repo;
    if (typeof repo === "string" && repo.trim()) repositories.set(cwd, repo);
  }
  return repositories;
}

function projectPathPairs(filename: string, collection: string, pathField: string): Array<[string, string]> {
  const sqlite = ["flows", "pipelines", "workflows", "tasks"].includes(collection)
    ? readStateCollectionRows(statePath("state.sqlite"), collection)
    : null;
  const stored = sqlite ?? readObject(filename)?.[collection];
  if (!Array.isArray(stored)) return [];
  const pairs: Array<[string, string]> = [];
  for (const value of stored) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.project === "string" && record.project.trim()
      && typeof record[pathField] === "string" && record[pathField].trim()) {
      pairs.push([record.project, record[pathField]]);
    }
  }
  return pairs;
}

function collectionRecords(filename: string, collection: string): Record<string, unknown>[] {
  const sqlite = ["flows", "pipelines", "workflows", "tasks"].includes(collection)
    ? readStateCollectionRows(statePath("state.sqlite"), collection)
    : null;
  const stored = sqlite ?? readObject(filename)?.[collection];
  return Array.isArray(stored)
    ? stored.filter((value): value is Record<string, unknown> => (
        Boolean(value) && typeof value === "object" && !Array.isArray(value)
      ))
    : [];
}

function convergenceIdCollisions(registrations: readonly ProjectAliasRegistration[]): {
  labels: string[];
  sources: Set<string>;
} {
  const proposed = new Map(registrations.map((registration) => [registration.source, registration.target]));
  const labels = new Set<string>();
  const sources = new Set<string>();
  for (const [filename, collection] of [
    ["tasks.json", "tasks"],
    ["flows.json", "flows"],
    ["pipelines.json", "pipelines"],
    ["workflows.json", "workflows"],
  ] as const) {
    const seen = new Map<string, string>();
    for (const record of collectionRecords(filename, collection)) {
      if (typeof record.id !== "string" || !record.id.trim()
        || typeof record.project !== "string" || !record.project.trim()) continue;
      const current = canonicalProject(record.project);
      const target = proposed.get(current) ?? current;
      const key = `${target}\0${record.id}`;
      const held = seen.get(key);
      if (held && held !== current) {
        labels.add(`${collection} id collision`);
        if (proposed.has(held)) sources.add(held);
        if (proposed.has(current)) sources.add(current);
      } else {
        seen.set(key, current);
      }
    }
  }
  return { labels: [...labels], sources };
}

type TargetEvidence = {
  registration: ProjectAliasRegistration;
  records: number;
  identity: RepositoryProjectIdentity;
  /** The source is a key this checkout's path minted (or a legacy bucket), so
      the move is a #1874 succession rather than a changed remote. */
  pathDerived: boolean;
};

/**
 * Pre-change flow, pipeline, and workflow records carry both the legacy
 * project key and a repository path. Re-resolving those paths establishes an
 * alias even when the prior project catalog has already disappeared. One stale
 * record stamped with a foreign checkout must not poison a source the rest of
 * the records agree on, so each source resolves by strict record majority and
 * only a genuinely split source is reported as a conflict.
 */
export function durableProjectAliasCandidates(): DurableProjectAliasCandidates {
  const rememberedRepositories = storedWorktreeRepositories();
  const pairs = [
    ...projectPathPairs("flows.json", "flows", "cwd"),
    ...projectPathPairs("pipelines.json", "pipelines", "repoDir"),
    ...projectPathPairs("workflows.json", "workflows", "repoDir"),
  ];
  const targets = new Map<string, Map<string, TargetEvidence>>();
  const remoteMoves = new Map<string, RemoteProjectMove>();
  for (const [source, candidatePath] of pairs) {
    const root = repositoryRootForPath(candidatePath) ?? rememberedRepositories.get(candidatePath);
    const identity = root ? projectIdentityFromRepositoryRoot(root) : null;
    if (!identity) continue;
    /* A record whose checkout still mints its key is what fills the ledger on
       the first scan: the remote it names is the one a later rename moves. */
    if (source === identity.project) recordProjectRemote(identity);
    const sourceTargets = targets.get(source) ?? new Map<string, TargetEvidence>();
    const evidence = sourceTargets.get(identity.project) ?? {
      registration: { source, target: identity.project, displayName: identity.displayName },
      records: 0,
      identity,
      pathDerived: !isRepositoryProjectId(source) || source === (root ? localRepositoryProjectId(root) : null),
    };
    evidence.records += 1;
    sourceTargets.set(identity.project, evidence);
    targets.set(source, sourceTargets);
  }
  const registrations: ProjectAliasRegistration[] = [];
  const conflicts: string[] = [];
  for (const [source, sourceTargets] of targets) {
    /* A repository id that still points at its own repository is already a
       valid canonical identity. Historical records stamped with that same id
       while rooted in another repository are per-record corruption; turning
       them into a global alias would merge two unrelated boards. */
    if (sourceTargets.has(source)) {
      if (sourceTargets.size > 1) conflicts.push(source);
      continue;
    }
    const ranked = [...sourceTargets.values()].sort((left, right) => right.records - left.records);
    const total = ranked.reduce((sum, evidence) => sum + evidence.records, 0);
    const leader = ranked[0]!;
    if (leader.records * 2 <= total) {
      conflicts.push(source);
      continue;
    }
    /* §2.4: a repository id whose checkout now resolves to a different REMOTE
       id is a changed origin (renamed, transferred or re-pointed). Aliasing it
       on this evidence alone merged a re-pointed fork into the repository it
       replaced (#2035), so only the forge decides, and nothing is registered
       here. A path-derived source (a legacy or `dir-` key, or the checkout's
       own local id from before it had an origin) is what this pass exists
       for. */
    if (!leader.pathDerived && isRemoteRepositoryIdentity(leader.identity)) {
      remoteMoves.set(source, { source, target: leader.identity });
      continue;
    }
    registrations.push(leader.registration);
  }
  const collisions = convergenceIdCollisions(registrations);
  conflicts.push(...collisions.labels);
  return {
    registrations: registrations.filter((registration) => !collisions.sources.has(registration.source)),
    conflicts,
    remoteMoves: [...remoteMoves.values()],
  };
}

function mergeRegistrations(
  registrations: readonly ProjectAliasRegistration[],
  current = readSnapshot(),
): ProjectAliasSnapshot | null {
  const aliases = { ...current.aliases };
  const displayNames = { ...current.displayNames };
  for (const registration of registrations) {
    const source = registration.source.trim();
    const target = resolveAlias(registration.target.trim(), aliases);
    const displayName = registration.displayName.trim();
    if (!source || !target || !displayName || isLegatusProject(source) || isLegatusProject(target)) return null;
    const held = aliases[source] ? resolveAlias(aliases[source]!, aliases) : null;
    if (held && held !== target) return null;
    if (source !== target) aliases[source] = target;
    displayNames[target] = displayName;
  }
  return { aliases, displayNames };
}

export function projectAliasesCanAccept(registrations: readonly ProjectAliasRegistration[]): boolean {
  return mergeRegistrations(registrations) !== null;
}

export function persistProjectAliases(registrations: readonly ProjectAliasRegistration[]): boolean {
  if (!registrations.length) return true;
  try {
    return projectAliasStore.mutate(aliasesFile(), current => {
      const merged = mergeRegistrations(registrations, withRecoveredAliases(current));
      return { next: merged ?? undefined, result: merged !== null };
    });
  } catch { return false; }
}

/* ── The remote ledger (rename-delegatus.md §2.3) ──────────────────────────
   A repository id is a hash of its remote and cannot be reversed, and GitHub
   publishes no list of a repository's former names. So each machine records
   the remote behind every repository id it has seen, and a later rename can
   be checked against the forge from the old remote this ledger still holds. */

function remotesFile(): string { return statePath("project-remotes.json"); }
function readRemotes(_requireComplete = false): Record<string, string> {
  return readProjectDocument(projectRemoteStore, "project-remotes.json");
}

/** Whether an identity names a remote (as opposed to a repository with no
    `origin`, whose id is derived from its local path). */
export function isRemoteRepositoryIdentity(identity: Pick<RepositoryProjectIdentity, "canonicalRemote">): boolean {
  return !identity.canonicalRemote.startsWith("local:");
}

/** The remote this machine saw behind a repository id, or null. */
export function recordedProjectRemote(project: string): string | null {
  const remotes = readRemotes();
  return Object.hasOwn(remotes, project) ? remotes[project]! : null;
}

/** Known remote identities, for the operator's linked-project chooser. */
export function recordedProjectRemotes(options: { strict?: boolean } = {}): Readonly<Record<string, string>> {
  return { ...readRemotes(options.strict) };
}

/**
 * Remember the remote behind a repository id. Writes only when the entry is
 * missing or changed in a keyed SQLite transaction. A failed write is retried
 * by the next identity that asks.
 */
export function recordProjectRemote(identity: Pick<RepositoryProjectIdentity, "project" | "canonicalRemote">): void {
  if (!isRepositoryProjectId(identity.project) || !isRemoteRepositoryIdentity(identity)) return;
  if (readRemotes()[identity.project] === identity.canonicalRemote) return;
  try {
    projectRemoteStore.patchRows(remotesFile(), 2, tx => {
      if (tx.get(identity.project)?.value !== identity.canonicalRemote) tx.put({ key: identity.project, value: identity.canonicalRemote });
    });
  } catch { /* The next identity resolution retries the ledger entry. */ }
}

export function resetProjectAliasesForTests(): void { /* Reads use shared revision-keyed caches. */ }
