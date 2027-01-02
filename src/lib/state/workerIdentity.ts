import fs from "node:fs";
import type { Database } from "bun:sqlite";
import { statePath } from "@/lib/configDir";
import { projectAliasSnapshot, projectAliasResolver } from "@/lib/projects/aliases";
import { directoryProjectId, localRepositoryProjectId, repositoryRootForPath, projectIdentityFromRepositoryRoot } from "@/lib/projects/identity";
import { sharedStateReadonlyDatabase } from "./sqliteStateStore";
import { projectRootForCwd } from "@/lib/scanner/describe";
import type { WorkerKind } from "./workerPolicy";

type Active = {
  project: string; directory: string | null; owner: string; generation: string;
  conversation: string | null; grant_id: string; kind: WorkerKind; readonly: number; binding: string | null; dispatched: number;
};
const filename = () => statePath("state.sqlite");

function active(db: Database) {
  return db.query<Active, []>("SELECT * FROM worker_active ORDER BY owner").all();
}
function workerDatabase() {
  const file = filename();
  if (!fs.existsSync(file)) return null;
  const db = sharedStateReadonlyDatabase(file);
  return db.query("SELECT 1 FROM sqlite_master WHERE name='worker_active'").get() ? db : null;
}

export function activeWorker(id: string) {
  return workerDatabase()?.query<Active, [string]>(
    "SELECT * FROM worker_active WHERE grant_id=?").get(id) ?? null;
}

/** An owner, a lane included, occupies at most one slot. */
export function ownerWorker(owner: string) {
  return workerDatabase()?.query<Active, [string]>(
    "SELECT * FROM worker_active WHERE owner=?").get(owner) ?? null;
}

export function conversationWorker(id: string) {
  return workerDatabase()?.query<Active, [string]>(
    "SELECT * FROM worker_active WHERE conversation=?").get(id) ?? null;
}

export function activeWorkers() {
  const db = workerDatabase();
  return db ? active(db) : [];
}

// Prove path-derived predecessors without recording a remote or mutating aliases.
// Derive the map before grouping so directory visitation order cannot affect a grant.
export function identities(rows: Pick<Active, "directory" | "project">[]) {
  const snapshot = projectAliasSnapshot({ strict: true });
  const canonical = projectAliasResolver(snapshot);
  const moves = new Map<string, string>();
  for (const { directory, project } of rows) {
    if (!directory || !/^(dir|repo)-/.test(project)) continue;
    let real: string;
    try { real = fs.realpathSync.native(directory); } catch { continue; }
    const root = projectRootForCwd(real) ?? repositoryRootForPath(real);
    const target = root && projectIdentityFromRepositoryRoot(root)?.project;
    if (!root || !target) continue;
    const keys = [directoryProjectId(real), localRepositoryProjectId(root)];
    if (canonical(project) !== canonical(target) && !keys.includes(canonical(project))) continue;
    for (const key of keys) {
      if (!key || canonical(key) !== key) continue;
      if (moves.has(key) && moves.get(key) !== canonical(target)) throw new Error("ambiguous worker project");
      moves.set(key, canonical(target));
    }
  }
  return { aliases: JSON.stringify(snapshot.aliases), resolve: (key: string) => moves.get(canonical(key)) ?? canonical(key) };
}

export function workerProjectResolver() {
  return identities(activeWorkers()).resolve;
}
