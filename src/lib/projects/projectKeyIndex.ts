import path from "node:path";
import { statePath } from "@/lib/configDir";
import { projectAliasResolver } from "./aliases";
import { readStateRowProjections, ROW_PROJECT_SQL, type StateRowProjection } from "@/lib/state/sqliteStateStore";

const PROJECT_COLLECTIONS = ["tasks", "pipelines", "flows", "pipelines_archive"] as const;

type CollectionProjects = { projection: StateRowProjection | null; projects: ReadonlySet<string> };

const store = globalThis as typeof globalThis & {
  __llvProjectKeySources?: Map<string, ReadonlySet<string>>;
  /** Owned here. Per collection it holds at most MAX_STATE_ROW_PROJECTION
   * row keys; above that only the distinct names. A new database file
   * replaces it whole. */
  __llvProjectKeyDatabase?: {
    collections: readonly CollectionProjects[];
    projects: ReadonlySet<string>;
  };
};

function sources(): Map<string, ReadonlySet<string>> {
  return store.__llvProjectKeySources ??= new Map();
}

export function replaceProjectKeySource(owner: string, projects: Iterable<string>): void {
  sources().set(owner, new Set(projects));
}

/** Every project key a source or a stored task, lane or flow names. Stored
 * membership is carried forward per row from the state change log, so a
 * task or lane write costs a read of the rows it changed. */
export function projectKeyIndexSnapshot(): ReadonlySet<string> {
  const filename = statePath("state.sqlite");
  const prior = store.__llvProjectKeyDatabase;
  const projections = readStateRowProjections(filename, PROJECT_COLLECTIONS.map((collection, index) => ({
    collection, expression: ROW_PROJECT_SQL, prior: prior?.collections[index]?.projection })));
  let cached = prior;
  if (!cached || projections.some((projection, index) => projection !== prior?.collections[index]?.projection)) {
    const collections = projections.map((projection, index): CollectionProjects => {
      const held = prior?.collections[index];
      if (held && held.projection === projection) return held;
      const projects = projection?.overflowProjects ?? new Set(Array.from(projection?.rows?.values() ?? [], String));
      return { projection, projects };
    });
    const projects = new Set<string>();
    for (const entry of collections) for (const project of entry.projects) projects.add(project);
    cached = store.__llvProjectKeyDatabase = { collections, projects };
  }
  // Once a collection is present, its projection supersedes list snapshots
  // from this store. Other task directories and pre-import lists stand alone.
  const keys = new Set<string>();
  const directory = path.dirname(path.resolve(filename));
  for (const [owner, projects] of sources()) {
    const localTasks = owner.startsWith("tasks:") && path.dirname(path.resolve(owner.slice("tasks:".length))) === directory;
    const collection = localTasks ? "tasks" : owner;
    if (PROJECT_COLLECTIONS.some((name, index) => name === collection && projections[index])) continue;
    for (const project of projects) keys.add(project);
  }
  const canonical = projectAliasResolver();
  for (const project of cached.projects) keys.add(canonical(project));
  return keys;
}

/** Canonicalize a changed batch against one alias snapshot and each distinct
 * source key once. */
export function canonicalProjectKeys(projects: Iterable<string>): ReadonlySet<string> {
  const canonical = projectAliasResolver();
  const resolved = new Map<string, string>();
  for (const project of projects) if (!resolved.has(project)) resolved.set(project, canonical(project));
  return new Set(resolved.values());
}
