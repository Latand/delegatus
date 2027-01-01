import { reportScheduleReady, installReportSchedule, reportSource } from "./pipelineReportSchedule";
import { declaredIndexes } from "./declaredIndexes";
import { pipelineControllerObligationSql, refreshControllerKinds } from "./pipelineControllerIndex";
import type { Database } from "bun:sqlite";
import type { PipelineDelivery } from "../pipelines/types";
import { mayRunStateStartupMutation } from "@/lib/stateOwnership";

export const pipelineControllerScheduleIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS pipeline_tick_dirty ON pipeline_tick_work(dirty, row_order, row_key)",
  "CREATE INDEX IF NOT EXISTS pipeline_tick_due ON pipeline_tick_work(due_at, row_order, row_key)",
  "CREATE INDEX IF NOT EXISTS pipeline_tick_clean_due ON pipeline_tick_work(due_at, row_order, row_key) WHERE dirty=0",
  "CREATE INDEX IF NOT EXISTS pipeline_tick_order ON pipeline_tick_work(row_order, row_key)",
  "CREATE INDEX IF NOT EXISTS pipeline_controller_work_key ON pipeline_controller_work(row_key)",
]);

// These partial indexes contain headers only. Keep the queue separate from
// initial admission, since admission itself can create or withdraw queue rows.
const queue = "json_extract(value_json,'$.merge') IS NOT NULL OR json_extract(value_json,'$.refreshOf') IS NOT NULL";
const forgePredicates = {
  admission: `(${queue} OR json_extract(value_json,'$.state')='completed'
    OR json_extract(value_json,'$.delivery.pendingPullRequestRefresh') IS NOT NULL
    OR (json_extract(value_json,'$.delivery.target.pr') IS NOT NULL
      AND json_extract(value_json,'$.delivery.active')=1 AND json_extract(value_json,'$.delivery.publish')='enabled'))`,
  queue: `(${queue})`,
  holds: "json_extract(value_json,'$.mergeHeldBy') IS NOT NULL",
  finishes: "(json_array_length(value_json,'$.finishesTaskIds')>0 OR json_array_length(value_json,'$.taskFinishWaits')>0)",
  recovery: "json_extract(value_json,'$.merge.state')='merged' AND json_extract(value_json,'$.merge.postMergeWatch') IS NOT NULL",
};
export type ForgeSelection = keyof typeof forgePredicates;
const forgeWhere = (kind: ForgeSelection) => `collection='pipelines' AND json_valid(value_json) AND ${forgePredicates[kind]}`;
// A retained archive can contain unfinished lanes. Keep their keys available
// without decoding the settled history on board reads or seat ticks.
export const openArchivePredicate = `collection='pipelines_archive' AND json_valid(value_json)
  AND json_extract(value_json,'$.state') NOT IN ('completed','closed')
  AND json_extract(value_json,'$.hiddenAt') IS NULL`;

export const pipelineObservationIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS pipeline_archive_open ON state_rows(collection,row_key) WHERE ${openArchivePredicate}`,
  "CREATE INDEX IF NOT EXISTS pipeline_tick_fair ON pipeline_tick_work(row_order, row_key) WHERE parked=0 OR dirty=1",
  `CREATE INDEX IF NOT EXISTS pipeline_forge_pr ON state_rows(
    json_extract(value_json,'$.delivery.target.repository'), json_extract(value_json,'$.delivery.target.pr'),
    json_extract(value_json,'$.delivery.epoch') DESC) WHERE collection='pipelines' AND json_valid(value_json)`,
  ...Object.keys(forgePredicates).map(kind => `CREATE INDEX IF NOT EXISTS pipeline_forge_${kind}
    ON state_rows(row_order,row_key,row_revision) WHERE ${forgeWhere(kind as ForgeSelection)}`),
]);

type ForgeHeader = { row_key: string; row_order: number; row_revision: number };

/** A later owner need not be mergeable or even have a PR. Mirror
 * deliverySuccessor's targets. The admission index already includes every
 * merge, so its independent merge-PR lookup needs no extra candidates. */
export function forgeSuccessors(db: Database, { target, epoch }: PipelineDelivery): ForgeHeader[] {
  const match = `collection='pipelines' AND json_valid(value_json)
    AND json_extract(value_json,'$.delivery.target.repository')=?
    AND json_extract(value_json,'$.delivery.disposition')='owner'
    AND json_extract(value_json,'$.delivery.ownerId')=row_key`;
  const newer = `AND json_extract(value_json,'$.delivery.epoch')>?
    ORDER BY json_extract(value_json,'$.delivery.epoch') DESC LIMIT 1`;
  const branch = db.query<ForgeHeader, [string, string, number]>(`SELECT row_key,row_order,row_revision
    FROM state_rows INDEXED BY pipeline_delivery_history WHERE ${match}
    AND collection IN ('pipelines','pipelines_archive') AND json_extract(value_json,'$.delivery.target.branch')=?
    ${target.pr == null ? "" : "AND json_extract(value_json,'$.delivery.target.pr') IS NULL"} ${newer}`)
    .all(target.repository, target.branch, epoch);
  if (target.pr == null) return branch;
  const pr = db.query<ForgeHeader, [string, number, number]>(`SELECT row_key,row_order,row_revision
    FROM state_rows INDEXED BY pipeline_forge_pr WHERE ${match}
    AND json_extract(value_json,'$.delivery.target.pr')=? ${newer}`).all(target.repository, target.pr, epoch);
  return [...branch, ...pr];
}

export function forgeSelectionPage(db: Database, kind: ForgeSelection, order: number, key: string) {
  return db.query<ForgeHeader, [number, string]>(`
    SELECT row_key,row_order,row_revision FROM state_rows INDEXED BY pipeline_forge_${kind}
    WHERE ${forgeWhere(kind)} AND (row_order,row_key)>(?,?) ORDER BY row_order,row_key LIMIT 16
  `).all(order, key);
}

const handoffDetail = "json_extract(value_json,'$.stateDetail')";
const handoffPredicate = `collection='pipelines' AND json_valid(value_json)
  AND json_extract(value_json,'$.state')='running'
  AND json_extract(value_json,'$.cursor.state')='committing'
  AND json_extract(value_json,'$.closedAt') IS NULL AND json_extract(value_json,'$.hiddenAt') IS NULL`;
export const pipelineHandoffWaitIndex = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS pipeline_handoff_wait ON state_rows(${handoffDetail}, row_key) WHERE ${handoffPredicate}`,
]);

/** The persisted wait origin is ordered within each pool. Only headers for
 * the free slots are needed before the ordinary lane walk can admit jobs. */
export function selectPipelineHandoffWaits(db: Database, prefix: string, excluded: readonly string[], limit: number) {
  // The prefix ends in a space. The next ASCII character bounds its range.
  return db.query<{ id: string; detail: string }, [string, string, string, number]>(`
    SELECT row_key AS id, ${handoffDetail} AS detail FROM state_rows INDEXED BY pipeline_handoff_wait
    WHERE ${handoffPredicate} AND ${handoffDetail} > ? AND ${handoffDetail} < ?
    AND row_key NOT IN (SELECT value FROM json_each(?))
    ORDER BY ${handoffDetail}, row_key LIMIT ?
  `).all(prefix, prefix.slice(0, -1) + "!", JSON.stringify(excluded), limit)
    .map(({ id, detail }) => [id, detail.slice(prefix.length)] as const);
}

function installPriorityCursors(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_tick_priority_cursor (
    kind TEXT PRIMARY KEY CHECK(kind IN ('dirty','due')), due_at INTEGER NOT NULL,
    row_order INTEGER NOT NULL, row_key TEXT NOT NULL
  )`);
  db.exec("INSERT OR IGNORE INTO pipeline_tick_priority_cursor VALUES ('dirty',0,-1,''),('due',-1,-1,'')");
}

/** Headers only. Triggers keep old writers and raw SQL in the same queue;
 * acknowledgment is conditional on the revision that was actually observed.
 * `keepClocks` refreshes membership alone: a lane that stays keeps its due time,
 * so an upgrade never puts live lanes behind a wave of dirty finished ones. */
export function installPipelineControllerSchedule(db: Database, directory: string, refresh = false, keepClocks = false, deferred = false): void {
  const objects = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master").all().map(row => row.name));
  if ((deferred || !reportScheduleReady(objects)) && mayRunStateStartupMutation(directory)) installReportSchedule(db, directory, objects, deferred);
  if (!pipelineHandoffWaitIndex.ready(objects) && mayRunStateStartupMutation(directory)) pipelineHandoffWaitIndex.install(db, directory);
  if (objects.has("pipeline_tick_work") && !objects.has("pipeline_tick_fair") && mayRunStateStartupMutation(directory)
    && !db.query("SELECT 1 FROM pragma_table_info('pipeline_tick_work') WHERE name='parked'").get()) {
    // Existing work gets one ordinary observation. Its generation-checked
    // acknowledgment classifies it without changing queue position or due time.
    db.exec("ALTER TABLE pipeline_tick_work ADD COLUMN parked INTEGER NOT NULL DEFAULT 0");
  }
  if (!refresh && objects.has("pipeline_tick_delete")) {
    if (!pipelineControllerScheduleIndexes.ready(objects) && mayRunStateStartupMutation(directory)) {
      pipelineControllerScheduleIndexes.install(db, directory);
    }
    if (!pipelineObservationIndexes.ready(objects) && mayRunStateStartupMutation(directory)) pipelineObservationIndexes.install(db, directory);
    if (!objects.has("pipeline_tick_priority_cursor") && mayRunStateStartupMutation(directory)) installPriorityCursors(db);
    return;
  }
  if (!mayRunStateStartupMutation(directory)) return;
  if (refresh) for (const name of ["pipeline_tick_insert", "pipeline_tick_update", "pipeline_tick_delete"]) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_tick_work (
    row_key TEXT PRIMARY KEY, row_order INTEGER NOT NULL, generation INTEGER NOT NULL,
    dirty INTEGER NOT NULL DEFAULT 1, due_at INTEGER NOT NULL DEFAULT 0, attempt_cursor INTEGER NOT NULL DEFAULT 0,
    parked INTEGER NOT NULL DEFAULT 0
  )`);
  pipelineControllerScheduleIndexes.install(db, directory);
  pipelineObservationIndexes.install(db, directory);
  db.exec("CREATE TABLE IF NOT EXISTS pipeline_tick_cursor (id INTEGER PRIMARY KEY CHECK(id=1), row_order INTEGER NOT NULL, row_key TEXT NOT NULL)");
  db.exec("INSERT OR IGNORE INTO pipeline_tick_cursor VALUES (1,-1,'')");
  installPriorityCursors(db);
  db.exec("CREATE TABLE IF NOT EXISTS pipeline_tick_clock (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL)");
  db.exec("INSERT OR IGNORE INTO pipeline_tick_clock SELECT 1,COALESCE(MAX(row_revision),0) FROM state_rows");
  // A stop receipt can precede verified exit. Keep the final lane in
  // the fair walk until reconciliation can release its exact grant.
  const obligation = (row: string) => pipelineControllerObligationSql(row + ".value_json",
    objects.has("worker_active") ? row + ".row_key" : undefined);
  const put = `UPDATE pipeline_tick_clock SET revision=revision+1 WHERE id=1;
    DELETE FROM pipeline_tick_work WHERE row_key=NEW.row_key AND NOT (${obligation("NEW")});
    INSERT INTO pipeline_tick_work(row_key,row_order,generation) SELECT NEW.row_key,NEW.row_order,(SELECT revision FROM pipeline_tick_clock WHERE id=1) WHERE ${obligation("NEW")}
    ON CONFLICT(row_key) DO UPDATE SET row_order=excluded.row_order,generation=excluded.generation,dirty=1,due_at=0;`;
  db.exec(`CREATE TRIGGER pipeline_tick_insert AFTER INSERT ON state_rows WHEN NEW.collection='pipelines' BEGIN ${put} END`);
  db.exec(`CREATE TRIGGER pipeline_tick_update AFTER UPDATE ON state_rows
    WHEN OLD.collection='pipelines' OR NEW.collection='pipelines' BEGIN
      UPDATE pipeline_tick_clock SET revision=revision+1 WHERE id=1;
      DELETE FROM pipeline_tick_work WHERE row_key=OLD.row_key AND OLD.collection='pipelines'
        AND (NEW.collection!='pipelines' OR NEW.row_key!=OLD.row_key OR NOT (${obligation("NEW")}));
      INSERT INTO pipeline_tick_work(row_key,row_order,generation) SELECT NEW.row_key,NEW.row_order,(SELECT revision FROM pipeline_tick_clock WHERE id=1)
        WHERE NEW.collection='pipelines' AND (${obligation("NEW")}) ON CONFLICT(row_key) DO UPDATE SET
        row_order=excluded.row_order,generation=excluded.generation,dirty=1,due_at=0;
    END`);
  db.exec(`CREATE TRIGGER pipeline_tick_delete AFTER DELETE ON state_rows WHEN OLD.collection='pipelines'
    BEGIN DELETE FROM pipeline_tick_work WHERE row_key=OLD.row_key; END`);
  if (deferred) {
    // All new writes use the new triggers now. The prior candidate sets
    // remain usable while the controller catches up, running reports first.
    db.exec(`CREATE TABLE IF NOT EXISTS pipeline_controller_backfill (
      id INTEGER PRIMARY KEY CHECK(id=1), reports INTEGER NOT NULL, after_key TEXT NOT NULL);
      INSERT OR REPLACE INTO pipeline_controller_backfill VALUES (1,1,'')`);
    return;
  }
  if (refresh) db.exec(`DELETE FROM pipeline_tick_work WHERE NOT EXISTS (
    SELECT 1 FROM state_rows r WHERE r.collection='pipelines' AND r.row_key=pipeline_tick_work.row_key
      AND (${obligation("r")})
  )`);
  db.exec(`INSERT INTO pipeline_tick_work(row_key,row_order,generation)
    SELECT row_key,row_order,row_revision FROM state_rows r WHERE collection='pipelines'
      AND (${obligation("r")})
    ON CONFLICT(row_key) DO ${keepClocks ? "NOTHING" : "UPDATE SET dirty=1,due_at=0"}`);
}

/** Run inside one short writer transaction. The cursor advances with the
 * projections, and a peer updating an earlier key runs the same triggers.
 * Use the existing running index to restore report priority before history. */
export function backfillControllerBatch(db: Database): boolean {
  const cursor = db.query<{ reports: number; after_key: string }, []>(
    "SELECT reports,after_key FROM pipeline_controller_backfill WHERE id=1").get();
  if (!cursor) return false;
  const keys = db.query<{ row_key: string }, [string]>(cursor.reports
    ? "SELECT row_key FROM pipeline_controller_work WHERE kind='running' AND row_key>? ORDER BY row_key LIMIT 16"
    : "SELECT row_key FROM state_rows WHERE collection='pipelines' AND row_key>? ORDER BY row_key LIMIT 16"
  ).all(cursor.after_key);
  if (!keys.length) {
    if (!cursor.reports) {
      db.exec("DELETE FROM pipeline_controller_backfill");
      return false;
    }
    db.exec("UPDATE pipeline_controller_backfill SET reports=0,after_key=''");
    return true;
  }
  const until = performance.now() + 12;
  for (const { row_key: key } of keys) {
    if (cursor.reports) db.query(reportSource("?")).run(key);
    else {
      refreshControllerKinds(db, key);
      const owed = db.query(`SELECT 1 FROM state_rows WHERE collection='pipelines' AND row_key=?
        AND (${pipelineControllerObligationSql("value_json", "state_rows.row_key")})`).get(key);
      if (owed) db.query(`INSERT OR IGNORE INTO pipeline_tick_work(row_key,row_order,generation)
        SELECT row_key,row_order,row_revision FROM state_rows WHERE collection='pipelines' AND row_key=?`).run(key);
      else db.query("DELETE FROM pipeline_tick_work WHERE row_key=?").run(key);
    }
    cursor.after_key = key;
    if (performance.now() >= until) break;
  }
  db.query("UPDATE pipeline_controller_backfill SET after_key=?").run(cursor.after_key);
  return true;
}

/** `priority` marks a row selected ahead of the walks; its selection leaves
 * the walk cursors where they were. */
export type PipelineTickWork = { row_key: string; row_order: number; generation: number; attempt_cursor: number; dirty: number; due_at: number;
  priority?: "provisioning" | "report"; reportDue?: number };

/** Provisioning lanes whose job retry or step deadline has come, served
 * ahead of the walks. A lane before its first attempt bounds each wait by its
 * own step deadline, and that bound only holds if the lane runs when it comes
 * due. The due walk serves the oldest due row first, so a retry due seconds
 * from now otherwise waits behind every overdue lane. At most two per pass, and
 * never the whole pass, so the walks keep moving. The projection is the slot
 * table the real store maintains. */
const PROVISIONING_PRIORITY_PER_PASS = 2;
function dueProvisioningWork(db: Database, now: number, excluded: readonly string[], count: number): PipelineTickWork[] {
  if (count < 1 || !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pipeline_provision_slot'").get()) return [];
  return db.query<PipelineTickWork, [number, number, string, number]>(`SELECT w.* FROM pipeline_provision_slot s
    JOIN pipeline_tick_work w ON w.row_key=s.row_key
    WHERE s.due_at>0 AND s.due_at<=? AND (w.dirty=1 OR w.due_at<=?)
      AND w.row_key NOT IN (SELECT value FROM json_each(?))
    ORDER BY s.due_at,s.row_key LIMIT ?`).all(now, now, JSON.stringify(excluded), count)
    .map(row => ({ ...row, priority: "provisioning" as const }));
}

/** Reserve capacity for the fair walk even under continuous dirty writes.
 * It also covers runtime/account events that do not write a pipeline row. */
export function selectPipelineTickWork(db: Database, now: number, excluded: readonly string[], limit: number, preferred: readonly string[] = []): PipelineTickWork[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 4) throw new Error("invalid controller lane budget");
  if (preferred.length) {
    const byId = db.query<PipelineTickWork, [string]>("SELECT * FROM pipeline_tick_work WHERE row_key=?");
    const ready = [...new Set(preferred)].filter(id => !excluded.includes(id)).flatMap(id => byId.get(id) ?? []).slice(0, limit);
    if (ready.length === limit) return ready;
    return [...ready, ...selectPipelineTickWork(db, now, [...excluded, ...ready.map(row => row.row_key)], limit - ready.length)];
  }
  // Leave room for provisioning and the ordinary cursor under sustained load.
  if (limit > 1) {
    const reports = db.query<PipelineTickWork, [number, string, number]>(`SELECT w.*, r.due_at AS reportDue
      FROM pipeline_report_wait r INDEXED BY pipeline_report_due CROSS JOIN pipeline_tick_work w
      WHERE r.due_at<=? AND w.row_key=r.row_key AND r.row_key NOT IN (SELECT value FROM json_each(?))
      ORDER BY r.due_at,r.row_key LIMIT ?`).all(now, JSON.stringify(excluded), Math.min(2, limit - 1));
    // When all three walks have work, reserve a slot for each. Otherwise
    // a clean fair pick can keep the due walk at zero on every pass.
    if (reports.length === 2 && limit === 4
      && db.query("SELECT 1 FROM pipeline_tick_work WHERE dirty=1 LIMIT 1").get()
      && db.query("SELECT 1 FROM pipeline_tick_work WHERE dirty=0 AND due_at<=? LIMIT 1").get(now)) reports.pop();
    if (reports.length) {
      const skip = [...excluded, ...reports.map(row => row.row_key)];
      return [...reports.map(row => ({ ...row, priority: "report" as const })),
        ...selectRemainingWork(db, now, skip, limit - reports.length)];
    }
  }
  return selectRemainingWork(db, now, excluded, limit);
}

function selectRemainingWork(db: Database, now: number, excluded: readonly string[], limit: number) {
  const provisioning = dueProvisioningWork(db, now, excluded, Math.min(PROVISIONING_PRIORITY_PER_PASS, limit - 1));
  if (provisioning.length) {
    return [...provisioning, ...selectPipelineWalk(db, now, [...excluded, ...provisioning.map(row => row.row_key)], limit - provisioning.length)];
  }
  return selectPipelineWalk(db, now, excluded, limit);
}

function selectPipelineWalk(db: Database, now: number, excluded: readonly string[], limit: number): PipelineTickWork[] {
  const cursor = db.query<{ row_order: number; row_key: string; dirty: number | null }, []>(`
    SELECT cursor.row_order,cursor.row_key,work.dirty FROM pipeline_tick_cursor cursor
    LEFT JOIN pipeline_tick_work work ON work.row_key=cursor.row_key
    WHERE cursor.id=1`).get()!;
  // Dirty and due walks keep their positions across changes of lane class.
  // A lane selected while due can return dirty after its Git job checkpoints.
  const [dirtyCursor, dueCursor] = db.query<{ due_at: number; row_order: number; row_key: string }, []>(
    "SELECT due_at,row_order,row_key FROM pipeline_tick_priority_cursor ORDER BY kind",
  ).all();
  if (!dirtyCursor || !dueCursor) throw new Error("controller priority cursors are missing");
  // A deadline still records the selected row. After dirty work, give a
  // due lane the first await; after due work, give dirty retries their turn.
  const dueFirst = cursor.dirty !== 0;
  const skip = JSON.stringify(excluded);
  const dirtyPage = (after: boolean, count: number) => db.query<PipelineTickWork, [number, string, string, number]>(`SELECT * FROM pipeline_tick_work
    WHERE dirty=1 AND (row_order,row_key) ${after ? ">" : "<="} (?,?)
      AND row_key NOT IN (SELECT value FROM json_each(?))
    ORDER BY row_order,row_key LIMIT ?`).all(dirtyCursor.row_order, dirtyCursor.row_key, skip, count);
  // A deadline can leave the selected lane dirty. Resume past the last pick
  // before wrapping back to it, including on the priority path.
  const dirtyLimit = Math.max(1, limit - 2);
  const dirty = dirtyPage(true, dirtyLimit);
  if (dirty.length < dirtyLimit) dirty.push(...dirtyPage(false, dirtyLimit - dirty.length));
  // The partial index keeps due selection separate from dirty rows whose
  // due time is zero. The full range key permits a seek past the cursor.
  const duePage = (after: boolean, count: number) => db.query<PipelineTickWork, [number, number, number, string, string, number]>(`SELECT * FROM pipeline_tick_work INDEXED BY pipeline_tick_clean_due
    WHERE dirty=0 AND due_at<=? AND (due_at,row_order,row_key) ${after ? ">" : "<="} (?,?,?)
      AND row_key NOT IN (SELECT value FROM json_each(?))
    ORDER BY due_at,row_order,row_key LIMIT ?`).all(now, dueCursor.due_at, dueCursor.row_order, dueCursor.row_key, skip, count);
  const dueLimit = Math.max(dueFirst || !dirty.length ? 1 : 0, limit - dirty.length - 1);
  const due = dueLimit ? duePage(true, dueLimit) : [];
  if (due.length < dueLimit) due.push(...duePage(false, dueLimit - due.length));
  dirty.splice(limit - due.length);
  const fairSkip = JSON.stringify([...excluded,...dirty.map(row=>row.row_key),...due.map(row=>row.row_key)]);
  // A parked lane still wakes at its deadline, on any write (including a
  // legacy writer), or through an explicit capacity grant. Clean parked
  // history occupies no positions in this index, even before LIMIT.
  const fairPage = (after: boolean, count: number) => db.query<PipelineTickWork, [number, string, string, number]>(`SELECT * FROM pipeline_tick_work INDEXED BY pipeline_tick_fair
    WHERE (parked=0 OR dirty=1) AND (row_order,row_key) ${after ? ">" : "<="} (?,?) AND row_key NOT IN (SELECT value FROM json_each(?))
    ORDER BY row_order,row_key LIMIT ?`).all(cursor.row_order, cursor.row_key, fairSkip, count);
  const fairLimit = limit - dirty.length - due.length;
  const fair = fairLimit ? fairPage(true, fairLimit) : [];
  if (fair.length < fairLimit) fair.push(...fairPage(false, fairLimit - fair.length));
  const work = dueFirst ? [...due, ...dirty, ...fair] : [...dirty, ...due, ...fair];
  // The cursor may still name the only dirty row after a deadline. A wrapped
  // selection must give the other candidates a turn before retrying that row.
  const previous = work.findIndex(row => row.row_key === cursor.row_key);
  if (previous !== -1 && previous !== work.length - 1) work.push(...work.splice(previous, 1));
  return work;
}
