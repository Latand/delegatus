import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { projectAliasResolver } from "./aliases";
import { readStateCollectionRevisions, readStateProjectKeys, sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";

const store = globalThis as typeof globalThis & {
  __llvProjectKeySources?: Map<string, ReadonlySet<string>>;
  __llvProjectKeyDatabase?: {
    identity: string;
    /** Each collection's own revision and keys: a pipeline save re-reads
        pipeline rows, never the task list or the archive. */
    collections: Map<string, Membership>;
  };
};

function sources(): Map<string, ReadonlySet<string>> {
  return store.__llvProjectKeySources ??= new Map();
}

export function replaceProjectKeySource(owner: string, projects: Iterable<string>): void {
  sources().set(owner, new Set(projects));
}

type Membership = { revision: number | null; rows: Map<string, string> | null; counts: Map<string, number> };
type Member = { row_key: string; project: string | null };
const maxRows = 100_000;
const maxDelta = 256;

function membership(filename: string, collection: string, revision: number | null, prior?: Membership): Membership {
  const empty: Membership = { revision, rows: new Map(), counts: new Map() };
  if (revision === null) return empty;
  const db = sharedStateReadonlyDatabase(filename);
  const project = "CASE WHEN json_valid(r.value_json) THEN CASE WHEN json_type(r.value_json,'$.project')='text' THEN json_extract(r.value_json,'$.project') END END";
  const update = (index: Membership, changes: Member[]) => {
    for (const row of changes) {
      const old = index.rows!.get(row.row_key);
      if (old === row.project) continue;
      if (old) {
        const remaining = index.counts.get(old)! - 1;
        if (remaining) index.counts.set(old, remaining);
        else index.counts.delete(old);
        index.rows!.delete(row.row_key);
      }
      if (row.project) {
        index.rows!.set(row.row_key, row.project);
        index.counts.set(row.project, (index.counts.get(row.project) ?? 0) + 1);
      }
    }
    index.revision = revision;
    return index;
  };
  if (prior?.rows && prior.revision !== null && revision > prior.revision && revision - prior.revision <= maxDelta) {
    const changes = db.query<Member & { revision: number }, [string, number, number, number]>(`
      SELECT c.revision,c.row_key,${project} AS project FROM state_changes c
      JOIN state_collections m ON m.collection=c.collection AND m.change_floor<=?2 AND m.revision=?3
      LEFT JOIN state_rows r ON r.collection=c.collection AND r.row_key=c.row_key
      WHERE c.collection=?1 AND c.revision>?2 AND c.revision<=?3 LIMIT ?4
    `).all(collection, prior.revision, revision, maxDelta + 1);
    if (changes.length <= maxDelta && prior.rows.size + changes.length <= maxRows
      && new Set(changes.map(row => row.revision)).size === revision - prior.revision) return update(prior, changes);
  }
  const rows = db.query<Member, [string, number]>(`
    SELECT r.row_key,${project} AS project FROM state_rows r WHERE r.collection=? LIMIT ?
  `).all(collection, maxRows + 1);
  if (rows.length <= maxRows) return update(empty, rows);
  return { revision, rows: null, counts: new Map(readStateProjectKeys(filename, [collection]).map(key => [key, 1])) };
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
    const revision = revisions.get(collection) ?? null;
    let held = cached.collections.get(collection);
    if (held?.revision !== revision) {
      held = membership(filename, collection, revision, held);
      cached.collections.set(collection, held);
    }
    for (const project of held.counts.keys()) keys.add(canonical(project));
  }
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
