import { monitorRefIn, MONITOR_REF_PREFIX, taskMonitorRef } from "@/lib/monitor/cards";
import { storedTaskHold } from "@/lib/tasks/hold";
import type { TaskHold } from "@/lib/tasks/types";
import { databaseFileIdentity } from "./currentDatabase";
import { readStateCollectionRevision, sharedStateReadonlyDatabase, StateSnapshotChangedError } from "./sqliteStateStore";
import { MARKER_WINDOW, taskFactsSql } from "./taskListIndexes";

/** A few facts of one stored task, answered by an index. They name the closed
 * tasks a reader still needs; it loads exactly those by id. */
export interface TaskFact {
  id: string;
  /** As stored, before aliases. */
  project: string;
  status: string;
  updatedAt: string;
  /** When the status was set, or else when the task was created. */
  waitingSince: string;
  order: number;
  /** On the board and not in a hidden group. */
  shown: boolean;
  /** The operator accepted the task. */
  chosen: boolean;
  /** An agent holds the task through one of its assignments. */
  assigned: boolean;
  hold?: TaskHold;
  /** What `taskMonitorRef` answers for a closed task. Not sought for an open one. */
  monitorRef: string | null;
  /** A prototype round may still owe a delivery. */
  unsettledRound: boolean;
}
export interface TaskFactsRevision { identity: string | null; revision: number }
/** What a reader that knew `prior` has to apply: a deleted task is null. `whole`
 * says the map holds every task, because nothing proves what changed. */
export interface TaskFactsChange extends TaskFactsRevision { whole: boolean; changed: ReadonlyMap<string, TaskFact | null> }
type FactRow = { row_key: string; row_order: number; project: string | null; status: string | null; updated_at: string | null;
  waiting_since: string | null; shown: number; chosen: number; assigned: number; hold: string | null;
  marker: string | null; mentions: number; unsettled: number };

const CHANGED_KEYS_LIMIT = 512;

/** The ref the one mention in the card settles, or undefined when only the
 * whole card can tell: several mentions, or one the window does not decide. */
function settledRef(marker: string | null, mentions: number): string | null | undefined {
  if (!mentions) return null;
  if (mentions > 1 || marker === null) return undefined;
  const ref = monitorRefIn(MONITOR_REF_PREFIX + marker);
  if (marker.length < MARKER_WINDOW) return ref;
  // The cut may hide what follows the ref on its line.
  return ref !== null && /^\s*\S+[^\S\n]*\n/.test(marker) ? ref : undefined;
}

function fact(row: FactRow, card: (key: string) => { text: string; details?: string } | null): TaskFact {
  const closed = row.status === "done";
  let monitorRef: string | null | undefined = closed ? settledRef(row.marker, row.mentions) : null;
  if (monitorRef === undefined) { const stored = card(row.row_key); monitorRef = stored && taskMonitorRef(stored); }
  const hold = row.hold === null ? undefined : storedTaskHold(JSON.parse(row.hold));
  return { id: row.row_key.slice(2), project: row.project ?? "", status: row.status ?? "", updatedAt: row.updated_at ?? "",
    waitingSince: row.waiting_since ?? "", order: row.row_order, shown: row.shown === 1, chosen: row.chosen === 1, assigned: row.assigned === 1,
    ...(hold ? { hold } : {}), monitorRef, unsettledRound: row.unsettled === 1 };
}

/** The facts that differ from `prior`, or all of them without one. Every row
 * comes from one revision. */
export function readTaskFacts(filename: string, prior?: TaskFactsRevision): TaskFactsChange {
  const identity = databaseFileIdentity(filename);
  const db = sharedStateReadonlyDatabase(filename);
  db.exec("BEGIN");
  let next: TaskFactsChange;
  try {
    const revision = readStateCollectionRevision(filename, "tasks");
    if (revision === null) throw new StateSnapshotChangedError();
    const journal = prior && identity !== null && prior.identity === identity && prior.revision <= revision
      ? db.query<{ revision: number; row_key: string }, [number, number, number]>(
        "SELECT revision,row_key FROM state_changes WHERE collection='tasks' AND revision>? AND revision<=? ORDER BY revision LIMIT ?",
      ).all(prior.revision, revision, CHANGED_KEYS_LIMIT + 1) : null;
    // A pruned or partial journal cannot prove what changed.
    const complete = journal !== null && journal.length <= CHANGED_KEYS_LIMIT
      && new Set(journal.map(row => row.revision)).size === revision - prior!.revision;
    const card = (key: string) => {
      const row = db.query<{ value_json: string }, [string]>("SELECT value_json FROM state_rows WHERE collection='tasks' AND row_key=?").get(key);
      return row && JSON.parse(row.value_json) as { text: string; details?: string };
    };
    const changed = new Map<string, TaskFact | null>();
    if (complete) {
      const read = db.query<FactRow, [string]>(`${taskFactsSql} AND row_key=?`);
      for (const key of new Set(journal.map(row => row.row_key))) {
        if (!key.startsWith("t:")) continue;
        const row = read.get(key);
        changed.set(key.slice(2), row && fact(row, card));
      }
    } else for (const row of db.query<FactRow, []>(taskFactsSql).iterate()) changed.set(row.row_key.slice(2), fact(row, card));
    next = { identity, revision, whole: !complete, changed };
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the failed read already ended it */ }
    throw error;
  }
  if (databaseFileIdentity(filename) !== identity) throw new StateSnapshotChangedError();
  return next;
}
