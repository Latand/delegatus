import { isCanonicalProjectId } from "./identity";
import { shortId, matchesShortId } from "@/lib/shortIds";
import path from "node:path";
import { projectSpelling, readableProjectName } from "@/lib/displayNames";
import { canonicalProject, projectAliasSnapshot, recordedProjectRemotes } from "./aliases";
import { projectCurationSnapshot } from "./curation";
import { projectNamer } from "./projectName";
import { isLegatusProject } from "./serviceProject";
import { reportNameSpelling } from "./settings";
import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { conversationCatalogProjectsSnapshot } from "@/lib/scanner/conversationCatalog";
import { projectInfoFromCwd } from "@/lib/scanner/describe";
import { projectKeyIndexSnapshot } from "./projectKeyIndex";
import { presentationName, projectPresentationSnapshot } from "./presentation";

type Member = { project: string; displayName?: string; projectName?: string; projectRoot?: string | null; cwd?: string | null; worktree?: string };
const catalogMembers = new WeakMap<readonly Member[], readonly Member[]>();

function uniqueCatalogMembers(files: readonly Member[] | undefined): readonly Member[] {
  if (!files) return [];
  const cached = catalogMembers.get(files);
  if (cached) return cached;
  const seen = new Set<string>();
  const members: Member[] = [];
  for (const file of files) {
    const identity = JSON.stringify([file.project, file.displayName, file.projectName, file.projectRoot, file.cwd, file.worktree]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    members.push(file);
  }
  catalogMembers.set(files, members);
  return members;
}

type Sources = {
  /** Seat admission and legacy recovery use only scanner-minted identities. */
  canonicalOnly?: boolean;
  /** Status polls can resolve retained project evidence without re-reading seats. */
  includeActiveSeats?: boolean;
  authorizedSeats?(): readonly { project?: string | null }[];
  callerProject?(): string | null;
  lastCompletedCatalog?(): { projectCatalog: readonly Member[]; files: readonly Member[] } | null;
};
export type NamedProjectSources = Sources;
export type ProjectDetail = { seat: boolean; folder: string | null };
/** The short distinguishing phrase shown beside a candidate's name. */
export function projectHint(detail: ProjectDetail, withFolder = true): string {
  return [detail.seat ? "seat" : "no seat", ...(withFolder && detail.folder ? [`folder ${detail.folder}`] : [])].join(", ");
}
export interface NamedProjectDirectory {
  names: Map<string, Set<string>>;
  identities: Map<string, Set<string>>;
  /** Spellings in `identities` that exist only because a project name normalizes
   * to them. They name projects like any other name and prove no key. */
  nameDerivedIdentities: Set<string>;
  encodedDirectories: Map<string, Set<string>>;
  /** The names these sources hold, which selection reads; the key itself stands
   * for a project they do not name. */
  labels: Map<string, string>;
  /** The name to print, null when nothing names the project; never a key. */
  nameOf(project: string): string | null;
  active: Set<string>;
  suggestions: Set<string>;
  canonical(project: string): string;
  /** What tells same-named candidates apart: seat presence and the project
   * folder's basename when one is recorded. */
  detail(project: string): ProjectDetail;
  /** Every retained source key whose spelling the resolver accepts for
   * `named`, before alias or parent canonicalization. The resolver's own
   * indexing records these, so a proof built from them covers every source
   * the resolver reads, including ones added later. */
  sources(named: string): string[];
}

/** Read retained membership only. A name lookup never starts a scanner or
 * walks registry history. Parent folding needs the scanner's worktree proof. */
export function namedProjectDirectory(sources: Sources = {}, extraKeys: readonly string[] = []): NamedProjectDirectory {
  const aliases = projectAliasSnapshot({ strict: true });
  const canonicalKeys = new Map<string, string>();
  const aliased = (key: string) => {
    let target = canonicalKeys.get(key);
    if (target === undefined) { target = canonicalProject(key); canonicalKeys.set(key, target); }
    return target;
  };
  const last = sources.lastCompletedCatalog?.();
  const memberKeys = new Set([
    ...conversationCatalogProjectsSnapshot(),
    ...projectKeyIndexSnapshot(),
  ]);
  const members: readonly Member[] = [...(last?.projectCatalog ?? []), ...uniqueCatalogMembers(last?.files), ...[...memberKeys].map(project => ({ project }))];
  const seats = sources.includeActiveSeats === false ? [] : activeOrchestratorSeats();
  const authorized = sources.authorizedSeats?.() ?? [];
  const manualProjects = projectCurationSnapshot().manualProjects;
  const presentation = projectPresentationSnapshot();
  const projectRoots = new Map([
    ...manualProjects.map(row => [aliased(row.project), row.root] as const),
    ...(last?.projectCatalog ?? []).flatMap(row => row.projectRoot ? [[aliased(row.project), row.projectRoot] as const] : []),
  ]);
  const caller = sources.callerProject?.();
  const parents = new Map<string, string>();
  const evidence = new Map<string, Set<string>>();
  const known = new Set([...members.map(row => aliased(row.project)), ...Object.keys(aliases.displayNames).map(aliased),
    ...Object.values(aliases.aliases).map(aliased), ...seats.map(row => aliased(row.project)),
    ...authorized.flatMap(row => row.project ? [aliased(row.project)] : []), ...manualProjects.map(row => aliased(row.project)),
    ...(caller ? [aliased(caller)] : []), ...extraKeys.map(aliased)]);
  const roots = new Map<string, ReturnType<typeof projectInfoFromCwd>>();
  // Retained conversation cwd/worktree fields cannot replace a member's
  // current root or its authoritative alias. Fold only catalog member roots.
  for (const row of last?.projectCatalog ?? []) {
    const cwd = row.projectRoot;
    if (!cwd) continue;
    if (!roots.has(cwd)) roots.set(cwd, projectInfoFromCwd(cwd));
    const info = roots.get(cwd);
    const key = aliased(row.project);
    if (key !== row.project) continue;
    if (info?.worktree && known.has(aliased(info.project))) {
      const targets = evidence.get(key) ?? new Set<string>();
      targets.add(aliased(info.project)); evidence.set(key, targets);
    }
  }
  for (const [key, targets] of evidence) {
    if (targets.size === 1) parents.set(key, [...targets][0]!);
  }
  const canonical = (key: string) => {
    key = aliased(key.trim());
    const seen = new Set<string>();
    while (parents.has(key) && !seen.has(key)) { seen.add(key); key = parents.get(key)!; }
    return key;
  };
  const active = new Set(seats.map(seat => canonical(seat.project)));
  for (const seat of authorized) if (seat.project) active.add(canonical(seat.project));
  const names = new Map<string, Set<string>>();
  const identities = new Map<string, Set<string>>();
  const encodedDirectories = new Map<string, Set<string>>();
  const labels = new Map<string, string>();
  // Accepted spelling -> the source keys that contributed it. Every name the
  // resolver can match is written here by the same call that indexes it.
  const origins = new Map<string, Set<string>>();
  const record = (spelling: string, origin: string) => {
    const keys = origins.get(spelling) ?? new Set<string>();
    keys.add(origin); origins.set(spelling, keys);
  };
  const index = (name: string | undefined | null, key: string, origin = key) => {
    if (sources.canonicalOnly && !isCanonicalProjectId(canonical(key))) return;
    const folded = name?.trim().toLowerCase();
    // Presentation placeholders do not name any one project.
    if (!folded || folded === "unnamed project" || folded === "unresolved project") return;
    const projects = names.get(folded) ?? new Set<string>();
    projects.add(canonical(key)); names.set(folded, projects);
    record(folded, origin);
  };
  const added = new Set<string>();
  const identify = (name: string | undefined | null, key: string, origin = key) => {
    if (sources.canonicalOnly && !isCanonicalProjectId(canonical(key))) return;
    const folded = name?.trim().toLowerCase();
    if (!folded) return;
    const projects = identities.get(folded) ?? new Set<string>();
    projects.add(canonical(key)); identities.set(folded, projects);
    record(folded, origin);
  };
  const add = (key: string, name?: string) => {
    if (sources.canonicalOnly && !isCanonicalProjectId(canonical(key))) return;
    const signature = JSON.stringify([key, name ?? null]);
    if (added.has(signature)) return;
    added.add(signature);
    const project = canonical(key);
    // A spelling, never the shown name: `legatus` in a message selects nothing.
    const label = presentationName(presentation[project], projectSpelling(project, aliases.displayNames[project] ?? (name && !["Unnamed project", "Unresolved project"].includes(name) ? name : undefined) ?? labels.get(project)), projectRoots.get(project));
    labels.set(project, label);
    identify(key, project, key); identify(shortId(key), project, key);
    index(key, project, key); index(project, project, key); index(name, project, key); index(label, project, key);
    index(reportNameSpelling(project), project, key);
  };
  for (const row of members) add(row.project, row.displayName ?? row.projectName);
  for (const [source, target] of Object.entries(aliases.aliases)) { add(target); identify(source, target, source); index(source, target, source); }
  for (const [key, name] of Object.entries(aliases.displayNames)) add(key, name);
  for (const row of manualProjects) {
    add(row.project, row.displayName);
    index(row.root, row.project);
    index(path.basename(row.root), row.project);
  }
  for (const seat of seats) add(seat.project);
  for (const seat of authorized) if (seat.project) add(seat.project);
  if (caller) add(caller);
  for (const key of extraKeys) add(key);
  for (const row of last?.projectCatalog ?? []) if (row.projectRoot) {
    if (sources.canonicalOnly && !isCanonicalProjectId(canonical(row.project))) continue;
    index(row.projectRoot, row.project);
    index(path.basename(row.projectRoot), row.project);
    const encoded = normalizeProjectName(path.resolve(row.projectRoot));
    const projects = encodedDirectories.get(encoded) ?? new Set<string>();
    projects.add(canonical(row.project));
    encodedDirectories.set(encoded, projects);
    record(encoded, row.project);
  }
  for (const [key, remote] of Object.entries(recordedProjectRemotes())) {
    if (!labels.has(canonical(key))) continue;
    const parts = remote.replace(/\.git$/u, "").split("/");
    index(parts.at(-1), key); index(parts.slice(-2).join("/"), key);
  }
  // Transcript index project names can contain path-encoded directory names.
  // Keep this vocabulary in the shared resolver so it cannot bypass ambiguity.
  const nameDerivedIdentities = new Set<string>();
  for (const [name, projects] of names) {
    const normalized = normalizeProjectName(name);
    if (!normalized || normalized === name) continue;
    if (!identities.has(normalized)) nameDerivedIdentities.add(normalized);
    const keys = identities.get(normalized) ?? new Set<string>();
    for (const project of projects) keys.add(project);
    identities.set(normalized, keys);
  }
  // What these sources left unnamed is shown by the one name rule: the scan
  // already in memory, the remote, the folder. Such a name is never indexed, so
  // it cannot change which project a message selects.
  const namer = projectNamer();
  const nameOf = (project: string) => {
    const label = isLegatusProject(project) ? null : readableProjectName(labels.get(project));
    return label && label !== project && label !== projectSpelling(project) ? label : namer.name(project);
  };
  const suggestions = new Set([...active, ...Object.keys(aliases.displayNames).map(canonical), ...Object.values(aliases.aliases).map(canonical)]);
  // The same lookups resolveProjectName performs: exact folded names and
  // identities, normalized spellings, short identity prefixes and encoded
  // directories. Over-inclusion only adds alias edges to a proof.
  const accepted = (named: string) => {
    const folded = named.trim().toLowerCase();
    const normalized = normalizeProjectName(folded);
    const prefix = /^(repo|dir)-[a-f0-9]{7,31}$/i.test(folded);
    const keys = new Set<string>();
    if (!folded) return [];
    for (const [spelling, from] of origins) {
      if (spelling !== folded && !(normalized && normalizeProjectName(spelling) === normalized)
        && !(prefix && matchesShortId(spelling, folded))) continue;
      for (const key of from) keys.add(key);
    }
    return [...keys].sort();
  };
  const detail = (project: string): ProjectDetail => {
    const root = projectRoots.get(project) ?? namer.root(project);
    return { seat: active.has(project), folder: root ? path.basename(root) || null : null };
  };
  return { names, identities, nameDerivedIdentities, encodedDirectories, labels, nameOf, active, suggestions, canonical, detail, sources: accepted };
}

function normalizeProjectName(value: string): string {
  return value.toLowerCase().replace(/[._/\\-]+/gu, "-").replace(/^-|-$/gu, "");
}

/** A refusal is English text for an agent; the short key follows the name there. */
const UNNAMED = "Unnamed project";

export class ProjectNameRefusal extends Error {
  constructor(message: string, readonly details: Record<string, unknown>) { super(message); }
}

interface ProjectLookup {
  normalizedNames: Map<string, Set<string>>;
  shortIdentities: Map<string, Set<string>>;
}

/** Compile retained names once for bulk reads. Misses need no fuzzy suggestions
 * on a metadata selection path; ambiguity uses the ordinary resolver's rules. */
export function indexedProjectResolver(directory: NamedProjectDirectory): (named: string) => string {
  const lookup: ProjectLookup = { normalizedNames: new Map(), shortIdentities: new Map() };
  const merge = (index: Map<string, Set<string>>, key: string, projects: Set<string>) => {
    const members = index.get(key) ?? new Set<string>();
    for (const project of projects) members.add(project);
    index.set(key, members);
  };
  for (const [name, projects] of directory.names) merge(lookup.normalizedNames, normalizeProjectName(name), projects);
  for (const [key, projects] of directory.identities) {
    if (!/^(repo|dir)-[a-f0-9]{32}$/i.test(key)) continue;
    for (let length = key.indexOf("-") + 8; length < key.length; length++) {
      merge(lookup.shortIdentities, key.slice(0, length), projects);
    }
  }
  return named => resolveProjectName(named, directory, false, lookup);
}

/** Exact folded names select a unique designated seat when several members
 * share a name. Several seated members remain an explicit operator choice. */
export function resolveNamedProject(named: string, directory: NamedProjectDirectory, requireActiveSeat = false): string {
  return resolveProjectName(named, directory, requireActiveSeat);
}

/** Every project this name could mean, seated or not. A reserved name checks it
 * before claiming the name for itself. */
export function projectsNamed(named: string, directory: NamedProjectDirectory): string[] {
  try { return [resolveNamedProject(named, directory)]; }
  catch (error) {
    if (!(error instanceof ProjectNameRefusal)) throw error;
    const { candidates } = error.details;
    return Array.isArray(candidates) ? candidates.filter(candidate => typeof candidate === "string") : [];
  }
}

function resolveProjectName(named: string, directory: NamedProjectDirectory, requireActiveSeat: boolean, lookup?: ProjectLookup): string {
  const requested = named.trim();
  const folded = requested.toLowerCase();
  const normalized = normalizeProjectName(folded);
  const normalizedNames = normalized ? lookup
    ? [...(lookup.normalizedNames.get(normalized) ?? [])]
    : [...directory.names].filter(([name]) => normalizeProjectName(name) === normalized).flatMap(([, projects]) => [...projects]) : [];
  const identity = [...new Set([
    // A spelling that only a name normalizes to is a name: the seat rule below decides among its projects.
    ...(directory.nameDerivedIdentities.has(folded) ? [] : directory.identities.get(folded) ?? []),
    ...(/^(repo|dir)-[a-f0-9]{7,31}$/i.test(folded) ? lookup
      ? lookup.shortIdentities.get(folded) ?? []
      : [...directory.identities.keys()].filter(key => matchesShortId(key, folded)).flatMap(key => [...directory.identities.get(key)!]) : []),
    ...(!normalizedNames.length && normalized ? directory.encodedDirectories.get(normalized) ?? [] : []),
  ])].sort();
  const namedCandidates = [...new Set([...(directory.names.get(folded) ?? []), ...normalizedNames])];
  const identityCollision = identity.length > 0 && namedCandidates.some(project => !identity.includes(project));
  const seatedNames = namedCandidates.filter(project => directory.active.has(project));
  if (identity.length === 1 && (!requireActiveSeat || directory.active.has(identity[0]!))
    && (!identityCollision || (seatedNames.length === 1 && seatedNames[0] === identity[0]))) return identity[0]!;
  if (identity.length > 1 || identityCollision) {
    const candidates = [...new Set([...identity, ...namedCandidates])].sort();
    const candidateNames = candidates.map(project => ({ project, name: directory.nameOf(project) ?? UNNAMED, ...directory.detail(project) }));
    throw new ProjectNameRefusal(`ambiguous project identity "${shortId(requested)}": ${candidateNames.map(row => `${row.name} (${shortId(row.project)}) [${projectHint(row)}]`).join(", ")}; ask which project`, {
      outcome: "not-executed", evidence: "project-resolution", nextAction: "new-request-permitted", retryable: false,
      code: "ambiguous_project", candidates, candidateNames,
    });
  }
  const all = namedCandidates.sort();
  const candidatesForName = all;
  const seated = candidatesForName.filter(key => directory.active.has(key));
  const candidates = seated.length ? seated : candidatesForName;
  const details = { outcome: "not-executed", evidence: "project-resolution", nextAction: "new-request-permitted", retryable: false };
  if (candidates.length > 1) {
    const candidateNames = candidates.map(project => ({ project, name: directory.nameOf(project) ?? UNNAMED, ...directory.detail(project) }));
    throw new ProjectNameRefusal(`ambiguous project "${shortId(requested)}": ${candidateNames.map(row => `${row.name} (${shortId(row.project)}) [${projectHint(row)}]`).join(", ")}; ask which project or pass a project key`, {
      ...details, code: "ambiguous_project", candidates, candidateNames,
    });
  }
  if (candidates.length === 1 && (!requireActiveSeat || directory.active.has(candidates[0]!))) return candidates[0]!;
  const closeMatches = lookup ? [] : [...directory.labels].filter(([project]) => !requireActiveSeat || directory.suggestions.has(project)).map(([project, name]) => ({ project, name: directory.nameOf(project) ?? UNNAMED, distance: Math.min(projectNameDistance(folded, name.toLowerCase()), projectNameDistance(folded, project.toLowerCase())) }))
    .filter(match => match.distance <= Math.max(2, Math.floor(folded.length / 3)))
    .sort((a, b) => a.distance - b.distance || a.project.localeCompare(b.project)).slice(0, 5).map(({ project, name }) => ({ project, name }));
  throw new ProjectNameRefusal(`no such project "${shortId(requested)}"; ${closeMatches.length
    ? `close matches: ${closeMatches.map(match => `${match.name} (${shortId(match.project)})`).join(", ")}`
    : "no close matches; pass a known project key, display name or repository name"}`, { ...details, code: "unknown_project", closeMatches });
}

function projectNameDistance(left: string, right: string): number {
  if (left.length > 256 || right.length > 256) return Infinity;
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 0; i < left.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < right.length; j++) next.push(Math.min(next[j]! + 1, row[j + 1]! + 1, row[j]! + (left[i] === right[j] ? 0 : 1)));
    row = next;
  }
  return row[right.length]!;
}
