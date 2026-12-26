import { isLegatusProject } from "@/lib/projects/serviceProject";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { projectAliasResolver } from "./aliases";
import { readStateCollectionRevisions, readStateProjectKeys } from "@/lib/state/sqliteStateStore";

const store = globalThis as typeof globalThis & {
  __llvProjectKeySources?: Map<string, ReadonlySet<string>>;
  __llvProjectKeyDatabase?: {
    identity: string;
    /** Each collection's own revision and keys: a pipeline save re-reads
        pipeline rows, never the task list or the archive. */
    collections: Map<string, { signature: string; projects: ReadonlySet<string> }>;
  };
};

function sources(): Map<string, ReadonlySet<string>> {
  return store.__llvProjectKeySources ??= new Map();
}

export function replaceProjectKeySource(owner: string, projects: Iterable<string>): void {
  sources().set(owner, new Set(projects));
}

export function projectKeyIndexSnapshot(): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const projects of sources().values()) for (const project of projects) keys.add(project);
  const filename = statePath("state.sqlite");
  const collections = ["tasks", "pipelines", "flows", "pipelines_archive"] as const;
  const revisions = readStateCollectionRevisions(filename, collections);
  let identity = "absent";
  try {
    const stat = fs.statSync(filename);
    identity = `${stat.dev}:${stat.ino}`;
  } catch { /* an uninitialized installation has no durable project rows */ }
  let cached = store.__llvProjectKeyDatabase;
  if (cached?.identity !== identity) {
    cached = store.__llvProjectKeyDatabase = { identity, collections: new Map() };
  }
  const canonical = projectAliasResolver();
  for (const collection of collections) {
    const signature = String(revisions.get(collection) ?? "-");
    let held = cached.collections.get(collection);
    if (held?.signature !== signature) {
      held = { signature, projects: new Set(readStateProjectKeys(filename, [collection])) };
      cached.collections.set(collection, held);
    }
    for (const project of held.projects) keys.add(canonical(project));
  }
  for (const project of keys) if (isLegatusProject(project)) keys.delete(project);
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
