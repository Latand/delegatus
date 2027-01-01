import { databaseFileIdentity } from "./currentDatabase";
import { readStateCollectionRevision, sharedStateReadonlyDatabase, StateSnapshotChangedError } from "./sqliteStateStore";
import { taskFactsSql } from "./taskListIndexes";

/** A few facts of one stored task, answered by an index. They name the closed
 * tasks a reader still needs; it loads exactly those by id. */
export interface TaskFact {
  id: string;
  /** As stored, before aliases, until a reader resolves it. */
  project: string;
  status: string;
  updatedAt: string;
  order: number;
  /** On the board and not in a hidden group. */
  shown: boolean;
  /** Whether the operator chose the task, and the hold on it. Compared, never shown. */
  decision: string;
  /** The task carries a `monitor-ref:` line with this value. */
  monitorRef: string | null;
  /** A prototype round may still owe a delivery. */
  unsettledRound: boolean;
}
export interface TaskFacts { identity: string | null; revision: number; rows: ReadonlyMap<string, TaskFact> }
type FactRow = { row_key: string; row_order: number; project: string | null; status: string | null; updated_at: string | null;
  shown: number; decision: string; marker: string | null; unsettled: number };

const CHANGED_KEYS_LIMIT = 512;

function fact(row: FactRow): TaskFact {
  const ref = row.marker?.split(/[\r\n]/, 1)[0]!.trim();
  return { id: row.row_key.slice(2), project: row.project ?? "", status: row.status ?? "", updatedAt: row.updated_at ?? "", order: row.row_order,
    shown: row.shown === 1, decision: row.decision, monitorRef: ref && /^[A-Za-z0-9_-]{4,64}$/.test(ref) ? ref : null, unsettledRound: row.unsettled === 1 };
}

/** The facts at the current revision. With `prior`, only rows changed since it
 * are sought again. */
export function readTaskFacts(filename: string, prior?: TaskFacts): TaskFacts {
  const identity = databaseFileIdentity(filename);
  const db = sharedStateReadonlyDatabase(filename);
  db.exec("BEGIN");
  let next: TaskFacts;
  try {
    const revision = readStateCollectionRevision(filename, "tasks");
    if (revision === null) throw new StateSnapshotChangedError();
    const changed = prior && identity !== null && prior.identity === identity && prior.revision <= revision
      ? db.query<{ revision: number; row_key: string }, [number, number, number]>(
        "SELECT revision,row_key FROM state_changes WHERE collection='tasks' AND revision>? AND revision<=? ORDER BY revision LIMIT ?",
      ).all(prior.revision, revision, CHANGED_KEYS_LIMIT + 1) : null;
    // A pruned or partial journal cannot prove what changed.
    const complete = changed && changed.length <= CHANGED_KEYS_LIMIT
      && new Set(changed.map(row => row.revision)).size === revision - prior!.revision;
    if (complete && !changed.length) next = prior!;
    else if (complete) {
      const rows = new Map(prior!.rows);
      const read = db.query<FactRow, [string]>(`${taskFactsSql} AND row_key=?`);
      for (const key of new Set(changed.map(row => row.row_key))) {
        if (!key.startsWith("t:")) continue;
        const row = read.get(key);
        if (row) rows.set(key.slice(2), fact(row)); else rows.delete(key.slice(2));
      }
      next = { identity, revision, rows };
    } else {
      const rows = new Map<string, TaskFact>();
      for (const row of db.query<FactRow, []>(taskFactsSql).iterate()) { const value = fact(row); rows.set(value.id, value); }
      next = { identity, revision, rows };
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the failed read already ended it */ }
    throw error;
  }
  if (databaseFileIdentity(filename) !== identity) throw new StateSnapshotChangedError();
  return next;
}
