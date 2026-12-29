import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActivityStore, LOCAL_HOST_KEY } from "@/lib/activity/store";
import { boardSelection } from "@/lib/mcp/boardSelection";
import { storedRuleTexts } from "@/lib/memory/roleViewSource";
import { measureSpill, SPILL_LIMIT_BYTES } from "@/test-helpers/sortSpill";
import { initializeStateCollections, visitSeatAgendaRows, readPipelineRowsForTasks, readStateCollectionFields, readStateCollectionSelection, SqliteStateCollection } from "./sqliteStateStore";

/* Whole-collection reads of state.sqlite and the activity store at the row
   counts and sizes of a long-lived installation. Asked for a row order the
   primary key does not have, SQLite carries every payload through its sorter
   and writes the read to temporary files. */
const ROWS = { project_catalog: 33_414, tasks: 10_622, role_memory: 21_181 };
const BYTES = { project_catalog: 830, tasks: 5_600, role_memory: 1_200 };
const PREFIX = { project_catalog: "f:", tasks: "t:", role_memory: "r:" };
const TURNS = 104_567;
type Name = keyof typeof ROWS;

const previousState = process.env.LLV_STATE_DIR;
let root = "", filename = "", activityFile = "";
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "state-spill-"));
  process.env.LLV_STATE_DIR = root;
  filename = path.join(root, "state.sqlite");
  activityFile = path.join(root, "activity.sqlite");
  initializeStateCollections(filename, (Object.keys(ROWS) as Name[]).map(collection => ({
    collection, schemaVersion: 1, migrationId: "fixture", key: (row: { id: string }) => row.id, loadRecords: () => [],
  })));
  const db = new Database(filename);
  db.exec("PRAGMA synchronous=OFF");
  db.transaction(() => {
    /* Keys do not follow the collection order, and pairs of rows share one. */
    for (const name of Object.keys(ROWS) as Name[]) db.run(`WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<?1-1)
      INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
      SELECT ?2,?3||printf('%08x-%08x',x*2654435761%4294967296,x),json_object('kind','rule','id',printf('%016x',x),
        'project','project-'||(x%24),'status',CASE WHEN x%20 THEN 'done' ELSE 'inbox' END,
        'rule','rule '||x||' '||replace(hex(zeroblob(150)),'0','r'),'why','why '||x||' '||replace(hex(zeroblob(100)),'0','w'),
        'value',json_object('cwd','/work/repository-'||(x%300)||'/checkout'),'pad',substr(replace(hex(zeroblob(?4)),'0','p'),1,max(1,?4-740))),
        (x*7919%?1)/2,1,0 FROM n`, [ROWS[name], name, PREFIX[name], BYTES[name]]);
  })();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const activity = ActivityStore.open(activityFile);
  activity.db.run(`WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<?2-1)
    INSERT INTO activity_turns(host,key,version,conversation,project,engine,role,pipeline,stage,start,"end")
    SELECT ?1,printf('%040x',x),x+1,'conversation_'||(x%5000),'project-'||(x%24),'codex','builder',printf('%036d',x%900),'build',
      x/2*60000,x/2*60000+300000-x%7*20000 FROM n`, [LOCAL_HOST_KEY, TURNS]);
  activity.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  activity.db.close();
}, 120_000);
afterAll(() => {
  if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  fs.rmSync(root, { recursive: true, force: true });
});

/** The statement as it was before, on a connection with default settings. */
function sorted<Row>(sql: string, bindings: SQLQueryBindings[] = [], file = filename) {
  const db = new Database(file, { readonly: true });
  try { return measureSpill(() => db.query<Row, SQLQueryBindings[]>(sql).all(...bindings)); }
  finally { db.close(); }
}

function bounded(label: string, before: number | null, now: number | null) {
  if (before === null || now === null) return;
  console.info(`${label}: ${(before / 1e6).toFixed(1)} MB written before, ${(now / 1e6).toFixed(1)} MB now`);
  expect(before).toBeGreaterThan(SPILL_LIMIT_BYTES);
  expect(now).toBeLessThan(SPILL_LIMIT_BYTES);
}

test("a prefix of a collection reads in collection order without a temporary file", () => {
  const before = sorted<{ row_key: string; value_json: string }>(
    "SELECT row_key,value_json FROM state_rows WHERE collection='project_catalog' AND row_key>='f:' AND row_key<'f;' ORDER BY row_order,row_key");
  const now = measureSpill(() => readStateCollectionSelection(filename, "project_catalog", { prefixes: ["f:"] })!.rows);
  bounded("project catalog rows", before.bytes, now.bytes);
  expect(now.value.map(row => [row.key, row.valueJson])).toEqual(before.value.map(row => [row.row_key, row.value_json]));
  const fields = measureSpill(() => readStateCollectionFields(filename, "project_catalog", "f:", ["$.value.cwd"])!.rows);
  expect(fields.value).toEqual(before.value.map(row => ({ key: row.row_key, values: [JSON.parse(row.value_json).value.cwd] })));
  if (fields.bytes !== null) expect(fields.bytes).toBeLessThan(SPILL_LIMIT_BYTES);
}, 120_000);

test("open task counts group two fields and leave the task payloads where they are", () => {
  const before = sorted<{ project: string; count: number }>(`SELECT json_extract(value_json,'$.project') AS project,
    SUM(CASE WHEN json_extract(value_json,'$.status') IN ('inbox','assigned','blocked') THEN 1 ELSE 0 END) AS count
    FROM state_rows WHERE collection='tasks' AND row_key GLOB 't:*' GROUP BY project`);
  const now = measureSpill(() => boardSelection(filename, "tasks").openTaskCounts({ filename } as never));
  bounded("open task counts", before.bytes, now.bytes);
  expect(now.value).toEqual(before.value);
  expect(now.value).toHaveLength(24);
}, 120_000);

test("the stored rule texts read in collection order without a temporary file", () => {
  const before = sorted<{ fields: string }>(`SELECT json_extract(value_json,'$.kind','$.id','$.rule','$.why') AS fields FROM state_rows
    WHERE collection='role_memory' AND row_key>'r:' AND row_key<'r;' ORDER BY row_order,row_key`);
  const now = measureSpill(() => storedRuleTexts());
  bounded("stored rule texts", before.bytes, now.bytes);
  expect(now.value).toEqual(before.value.map(row => { const [, , rule, why] = JSON.parse(row.fields); return { rule, why }; }));
}, 120_000);

test("a full history of agent turns reads by start without a temporary file", () => {
  const before = sorted<{ key: string }>(`SELECT key,version,conversation,project,engine,role,pipeline,stage,start,"end" FROM activity_turns
    WHERE host=? AND "end">=? AND start<=? ORDER BY start`, [LOCAL_HOST_KEY, 0, 1e15], activityFile);
  const store = ActivityStore.open(activityFile);
  try {
    const now = measureSpill(() => store.turns(LOCAL_HOST_KEY, 0, 1e15));
    bounded("agent turns", before.bytes, now.bytes);
    expect(now.value.map(turn => turn.key)).toEqual(before.value.map(row => row.key));
  } finally { store.db.close(); }
}, 120_000);

/** A state database of its own, filled by `fill` and settled. */
function store(name: string, collections: string[], fill: (db: Database) => void): string {
  const file = path.join(root, `${name}.sqlite`);
  initializeStateCollections(file, collections.map(collection => ({
    collection, schemaVersion: 1, migrationId: "fixture", key: (row: { id: string }) => row.id, loadRecords: () => [],
  })));
  const db = new Database(file);
  try {
    db.exec("PRAGMA synchronous=OFF");
    db.transaction(() => fill(db))();
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  return file;
}

test("the lanes of a project's waiting tasks read in lane order without a temporary file", () => {
  /* 5,900 lanes; 675 of them carry 169 KB each and belong to 419 tasks. */
  const TASKS = 419, LINKED = 675, ACTIVE = 40;
  const file = store("lanes", ["pipelines", "pipelines_archive"], db => {
    db.run(`WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<5899)
      INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
      SELECT CASE WHEN x<?1 THEN 'pipelines' ELSE 'pipelines_archive' END,'lane-'||x,
        json_object('id','lane-'||x,'taskIds',json_array(CASE WHEN x<?2 THEN 'task-'||(x%?3) ELSE 'other-'||x END),
          'pad',replace(hex(zeroblob(CASE WHEN x<?2 THEN 84500 ELSE 100 END)),'0','p')),
        (x*7919%5900)/2,1,0 FROM n`, [ACTIVE, LINKED, TASKS]);
  });
  const requested = [...Array.from({ length: TASKS }, (_, index) => `task-${index}`), "task-missing", "task-3"];
  /* Named by id: an active and an archived lane already matched by task, and one matched by nothing else. */
  const named = ["lane-3", "lane-500", "lane-5000"];
  const bindings = [JSON.stringify(requested), JSON.stringify(named)];
  const statement = (membership: string) => `WITH matches AS MATERIALIZED (${membership}
      UNION SELECT r.collection,r.row_key FROM state_rows r
      WHERE r.collection IN ('pipelines','pipelines_archive') AND r.row_key IN (SELECT value FROM json_each(?)))
    SELECT r.value_json FROM matches m CROSS JOIN state_rows r
    WHERE r.collection=m.collection AND r.row_key=m.row_key ORDER BY r.collection,r.row_order,r.row_key`;
  const check = (label: string, membership: string) => {
    const before = sorted<{ value_json: string }>(statement(membership), bindings, file);
    const now = measureSpill(() => readPipelineRowsForTasks(file, requested, named) as { id: string }[]);
    let index = 0;
    const agenda = measureSpill(() => visitSeatAgendaRows(file, requested, named, (_, read) => {
      expect(JSON.stringify(read()) === before.value[index++]!.value_json).toBeTrue();
    }));
    expect(index).toBe(before.value.length);
    bounded(label + " in the agenda worker", before.bytes, agenda.bytes);
    bounded(label, before.bytes, now.bytes);
    expect(now.value).toHaveLength(LINKED + 1);
    expect(now.value.map(lane => lane.id)).toEqual(before.value.map(row => (JSON.parse(row.value_json) as { id: string }).id));
    expect(now.value.slice(0, ACTIVE).every(lane => Number(lane.id.slice(5)) < ACTIVE)).toBe(true);
  };
  check("lanes of waiting tasks", `SELECT m.collection,m.row_key FROM json_each(?) requested
    CROSS JOIN pipeline_task_membership m INDEXED BY pipeline_task_membership_lookup WHERE m.task_id=requested.value`);
  /* An installation whose membership index has not been built yet. */
  const db = new Database(file);
  try { db.exec("DROP INDEX pipeline_task_membership_lookup"); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
  check("lanes of waiting tasks, before the upgrade", `SELECT collection,row_key FROM state_rows r
    WHERE collection IN ('pipelines','pipelines_archive') AND EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(r.value_json) THEN r.value_json ELSE '{}' END,'$.taskIds')
      WHERE typeof(key)='integer' AND type='text' AND value IN (SELECT value FROM json_each(?)))`);
}, 120_000);

test("the open tasks cleanup reads come in collection order without a temporary file", () => {
  /* Open tasks of a long-lived installation hold 9.3 MB and grow with the board; a fifth more crosses the limit. */
  const file = store("open-tasks", ["tasks"], db => {
    db.run(`WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<10626)
      INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
      SELECT 'tasks','t:'||printf('%08x-%08x',x*2654435761%4294967296,x),json_object('id',x,
        'status',CASE WHEN x%19<2 THEN 'inbox' ELSE 'done' END,'pad',replace(hex(zeroblob(5000)),'0','p')),(x*7919%10627)/2,1,0 FROM n`);
  });
  const before = sorted<{ value_json: string }>(`SELECT value_json FROM state_rows WHERE collection=? AND row_key>=? AND row_key<?
    AND (value_json ->> '$.status') IS NOT ? ORDER BY row_order, row_key`, ["tasks", "t:", "t;", "done"], file);
  const tasks = new SqliteStateCollection<{ id: number }>(file, { collection: "tasks", schemaVersion: 1,
    key: row => String(row.id), busyMessage: "busy", decode: value => value as { id: number }, clone: structuredClone });
  try {
    tasks.revision();
    const now = measureSpill(() => tasks.rowsWithFieldNot("t:", "status", "done"));
    bounded("open tasks", before.bytes, now.bytes);
    expect(now.value).toHaveLength(1_120);
    expect(now.value.map(task => task.id)).toEqual(before.value.map(row => (JSON.parse(row.value_json) as { id: number }).id));
  } finally { tasks.close(); }
}, 120_000);
