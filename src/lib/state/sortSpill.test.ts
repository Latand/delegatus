import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActivityStore, LOCAL_HOST_KEY } from "@/lib/activity/store";
import { boardSelection } from "@/lib/mcp/boardSelection";
import { storedRuleTexts } from "@/lib/memory/roleViewSource";
import { measureSpill, SPILL_LIMIT_BYTES } from "@/test-helpers/sortSpill";
import { initializeStateCollections, readStateCollectionFields, readStateCollectionSelection } from "./sqliteStateStore";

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
