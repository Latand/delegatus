import { worktreeMapStore, readProjectDocument, projectStoreSignature } from "@/lib/projects/persistence";
import fs from "node:fs";
import path from "node:path";

import { repositoryRootForPath } from "@/lib/projects/identity";
import { projectAliasResolver } from "@/lib/projects/aliases";
import { projectCurationSnapshot } from "@/lib/projects/curation";
import { stateDir } from "@/lib/configDir";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { readStateCollectionRevision, readStateCollectionRows, readStateRowProjections, type StateRowProjection } from "@/lib/state/sqliteStateStore";

import { globalCache } from "./caches";
import { PROJECT_CATALOG_FILE_NAME, projectCatalogSignature, readProjectCatalogFolders } from "./projectCatalogStore";
import { projectForCwd, projectRootForCwd } from "./describe";

const PROJECT_DIRECTORY_CACHE_MS = 10_000;

type ProjectDirectory = { cwd: string; project: string; projectRoot: string; checkoutRoot: string | null };
type ProjectDirectoryCacheEntry = {
  directories: ProjectDirectory[];
  expiresAt: number;
  stateIdentity: string;
};

const projectDirectoryCache = globalCache<ProjectDirectoryCacheEntry>("project-directories-v2");

function projectStateIdentity(directory: string): string {
  const files = [projectCatalogSignature(path.join(directory, PROJECT_CATALOG_FILE_NAME))];
  files.push(projectStoreSignature("worktree-map.json", directory));
  const database = path.join(directory, "state.sqlite");
  files.push(databaseFileIdentity(database) ?? "missing");
  for (const [collection, legacy] of [["flows", "flows.json"], ["pipelines", "pipelines.json"], ["workflows", "workflows.json"]] as const) {
    const revision = readStateCollectionRevision(database, collection);
    if (revision !== null) files.push(`${collection}:sqlite:${revision}`);
    else {
      const filename = path.join(directory, legacy);
      try {
        const stat = fs.statSync(filename);
        files.push(`${legacy}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`);
      } catch {
        files.push(`${legacy}:missing`);
      }
    }
  }
  return files.join("|");
}

function readObject(filename: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(fs.readFileSync(filename, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function recordPaths(
  value: unknown,
  fields: readonly string[],
  paths: Set<string>,
): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  for (const field of fields) {
    const candidate = record[field];
    if (typeof candidate === "string" && candidate.trim()) paths.add(candidate);
  }
}

// Only the files worker keeps these three projections. The ten-second
// filesystem refresh must still notice directories appearing or disappearing,
// even when no stored paths changed. Keep SQLite row order for first matches.
const directoryRows = new Map<string, StateRowProjection>();
const directoryBytes = 4 * 1024 * 1024;

function directoryRecords(database: string, collection: string, fields: readonly string[]): unknown[] | null {
  if (process.env.LLV_FILES_RESPONSE_WORKER !== "1") return readStateCollectionRows(database, collection);
  const columns = fields.map(field => `'${field}', value_json -> '$.${field}'`);
  const [next] = readStateRowProjections(database, [{
    collection, prior: directoryRows.get(collection),
    expression: `json_object('ordinal', row_order, ${columns.join(", ")})`,
  }]);
  if (!next?.rows) {
    directoryRows.delete(collection);
    return next ? readStateCollectionRows(database, collection) : null;
  }
  let bytes = 0;
  const records = Array.from(next.rows, ([key, value]) => {
    const json = String(value);
    bytes += 2 * (key.length + json.length);
    return { key, record: JSON.parse(json) as { ordinal: number } };
  });
  if (bytes <= directoryBytes) directoryRows.set(collection, next);
  else directoryRows.delete(collection);
  return records.sort((a, b) => a.record.ordinal - b.record.ordinal || Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
    .map(row => row.record);
}

function projectPathsFromState(directory: string): string[] {
  const paths = new Set<string>();
  for (const folder of readProjectCatalogFolders(path.join(directory, PROJECT_CATALOG_FILE_NAME)).paths) paths.add(folder);
  const database = path.join(directory, "state.sqlite");
  for (const [filename, collection, fields] of [
    ["flows.json", "flows", ["cwd"]],
    ["pipelines.json", "pipelines", ["repoDir", "worktreeDir"]],
    ["workflows.json", "workflows", ["repoDir", "worktreeDir"]],
  ] as const) {
    const authoritative = directoryRecords(database, collection, fields);
    const values = authoritative ?? readObject(path.join(directory, filename))?.[collection];
    if (!Array.isArray(values)) continue;
    for (const value of values) recordPaths(value, fields, paths);
  }
  const worktrees = readProjectDocument(worktreeMapStore, "worktree-map.json", directory);
  if (worktrees) {
    for (const [cwd, value] of Object.entries(worktrees)) {
      paths.add(cwd);
      recordPaths(value, ["repo"], paths);
    }
  }
  return [...paths];
}

function localProjectDirectories(): ProjectDirectory[] {
  const directory = stateDir();
  const stateIdentity = projectStateIdentity(directory);
  const cached = projectDirectoryCache.get(directory);
  if (cached && cached.expiresAt > Date.now() && cached.stateIdentity === stateIdentity) {
    return cached.directories;
  }

  const directories: ProjectDirectory[] = [];
  const seen = new Set<string>();
  for (const cwd of projectPathsFromState(directory)) {
    try {
      if (!fs.statSync(cwd).isDirectory()) continue;
    } catch {
      continue;
    }
    const project = projectForCwd(cwd);
    /* A directory identity is minted from this cwd, which is also its launch
       root when no repository contains it. */
    const projectRoot = projectRootForCwd(cwd) ?? (project?.startsWith("dir-") ? cwd : undefined);
    const key = project ? `${project}\0${cwd}` : "";
    if (!project || !projectRoot || seen.has(key)) continue;
    seen.add(key);
    directories.push({ cwd, project, projectRoot, checkoutRoot: repositoryRootForPath(cwd) });
  }
  projectDirectoryCache.set(directory, {
    directories,
    expiresAt: Date.now() + PROJECT_DIRECTORY_CACHE_MS,
    stateIdentity,
  });
  return directories;
}

/** Deterministic cache isolation for focused scanner tests. */
export function resetProjectDirectoryCacheForTests(): void {
  projectDirectoryCache.clear();
  directoryRows.clear();
}

/** The distinct launch roots of every project the local state knows about;
    create-project anchors its directory suggestions on their parents (#1223). */
export function knownProjectRoots(max = 40): string[] {
  const roots: string[] = [];
  for (const entry of localProjectDirectories()) {
    if (roots.includes(entry.projectRoot)) continue;
    roots.push(entry.projectRoot);
    if (roots.length >= max) break;
  }
  return roots;
}

export function projectDirectoryCandidates(project: string, max = 10): string[] {
  if (!project) return [];
  return localProjectDirectories()
    .filter((entry) => entry.project === project)
    .slice(0, max)
    .map((entry) => entry.cwd);
}

export function projectDirectoryFallbacks(projects: Iterable<string>): Record<string, string> {
  const wanted = new Set([...projects].filter(Boolean));
  const fallbacks: Record<string, string> = {};
  for (const entry of localProjectDirectories()) {
    if (wanted.has(entry.project) && !fallbacks[entry.project]) fallbacks[entry.project] = entry.projectRoot;
  }
  return fallbacks;
}

/** Exact project and linked-checkout directories recorded by the scanner and launchers. */
export function knownProjectFileRoots(): string[] {
  return [...new Set(localProjectDirectories().flatMap(entry => [entry.projectRoot, entry.cwd, ...(entry.checkoutRoot ? [entry.checkoutRoot] : [])]))];
}

/** Recorded directories and explicit roots for one canonical project. */
export function knownProjectFileRootsForProject(project: string): string[] {
  if (!project) return [];
  const canonicalProject = projectAliasResolver();
  const key = canonicalProject(project);
  const recorded = localProjectDirectories().filter(entry => canonicalProject(entry.project) === key)
    .flatMap(entry => [entry.projectRoot, entry.cwd, ...(entry.checkoutRoot ? [entry.checkoutRoot] : [])]);
  const manual = projectCurationSnapshot().manualProjects.filter(entry => canonicalProject(entry.project) === key)
    .map(entry => entry.root);
  return [...new Set([...recorded, ...manual])];
}
