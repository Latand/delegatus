import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { admitTranscriptConversation } from "@/lib/conversation/transcriptAdmission";
import { measureSpill, sortSteps, SPILL_LIMIT_BYTES } from "@/test-helpers/sortSpill";
import type { FileEntry } from "@/lib/types";
import { AgentRegistry, normalizeRegistry } from "./registry";
import { directoryState } from "./registryDirectory";
import { orderedRecordsSql } from "./registryArchive";
import { SqliteAgentRegistryStore } from "./sqliteRegistryStore";

/* A registry of the live shape: most conversations are archived, and the
   archive also keeps superseded versions of them. The live store holds 38,000
   conversations; set LLV_SORT_SPILL_ROWS=38384 to measure at that size. */
const ROWS = Number(process.env.LLV_SORT_SPILL_ROWS ?? 12_000);
const COLD = Math.floor(ROWS * 0.73);
const PAYLOAD = ROWS > 12_000 ? 1_800 : 3_300;
const COLLECTION = "conversations";
/** The statement as it was before, over the view that unions both halves. */
const SORTED_VIEW = "SELECT row_key, value_json FROM registry_records WHERE collection = ? ORDER BY row_order";

type Row = { row_key: string; value_json: string };
let root = "", filename = "";
const open = () => new SqliteAgentRegistryStore(filename, {
  initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry,
});

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sort-spill-"));
  filename = path.join(root, "registry.sqlite");
  const seed = new AgentRegistry(path.join(root, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const template = JSON.stringify(seed.ensureConversation("codex", "/fixture/template.jsonl", null));
  seed.close();
  open().close();
  const db = new Database(filename);
  db.exec("PRAGMA synchronous=OFF");
  db.transaction(() => {
    /* Keys do not follow the collection order, so a key walk is no answer. */
    db.run(`WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<?2-1)
      INSERT INTO registry_rows(collection,row_key,value_json,row_order)
      SELECT '${COLLECTION}',id,json_set(?1,'$.id',id,
          '$.generations[0].id',printf('%08x-0000-4000-8000-%012x',x,x),'$.generations[0].path','/fixture/'||x||'.jsonl',
          '$.generations[0].launchProfile.cwd','/fixture/'||(x%17),
          '$.generations[0].launchProfile.title',substr(printf('%06d ',x)||replace(hex(zeroblob(${PAYLOAD})),'0','p'),1,max(1,?3-length(?1)))),x
      FROM (SELECT x,printf('conversation_%08x-0000-4000-8000-%012x',x*2654435761%4294967296,x) AS id FROM n)`,
    [template, ROWS, PAYLOAD]);
    for (const superseded of [true, false]) db.run(`INSERT INTO registry_archive(collection,row_key,value_json,row_order)
      SELECT collection,row_key,${superseded ? "json_set(value_json,'$.superseded',1)" : "value_json"},row_order
      FROM registry_rows WHERE collection='${COLLECTION}' AND row_order<? ORDER BY row_key`, [COLD]);
    db.run(`INSERT INTO registry_cold(collection,row_key,archive_id)
      SELECT collection,row_key,max(id) FROM registry_archive WHERE collection='${COLLECTION}' GROUP BY row_key`);
  })();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}, 120_000);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe("reading a whole registry collection in order", () => {
  test("streams both halves from their order indexes and returns the same rows in the same order", () => {
    const db = new Database(filename, { readonly: true });
    try {
      const view = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='registry_records'").get()!.sql;
      const streamed = orderedRecordsSql("registry_records", view);
      expect(sortSteps(db, SORTED_VIEW, COLLECTION)).toEqual(["USE TEMP B-TREE FOR ORDER BY"]);
      expect(sortSteps(db, streamed, COLLECTION)).toEqual([]);
      const before = measureSpill(() => db.query<Row, [string]>(SORTED_VIEW).all(COLLECTION));
      const after = measureSpill(() => db.query<Row, [string]>(streamed).all(COLLECTION));
      if (before.bytes !== null) {
        console.info(`${ROWS} conversations: ${(before.bytes / 1e6).toFixed(1)} MB written before, ${(after.bytes! / 1e6).toFixed(1)} MB now`);
        expect(before.bytes).toBeGreaterThan(SPILL_LIMIT_BYTES);
        expect(after.bytes!).toBeLessThan(SPILL_LIMIT_BYTES);
      }
      expect(after.value).toHaveLength(ROWS);
      expect(after.value.every((row, index) => row.row_key === before.value[index]!.row_key
        && row.value_json === before.value[index]!.value_json)).toBe(true);
    } finally { db.close(); }
  }, 120_000);

  test("scoped protection orders only the facts, including archived descendants and overlapping roots", () => {
    const db = new Database(filename, { readonly: true });
    const plans: string[][] = [];
    const reader = new SqliteAgentRegistryStore(filename, {
      readOnly: true, initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
      onWorktreeProtectionQuery: (_, sql, bindings) => { plans.push(sortSteps(db, sql, ...bindings)); },
    });
    try {
      const expected = reader.worktreeProtectionSnapshot().conversations;
      plans.length = 0;
      for (const paths of [["/fixture"], ["/fixture/3", "/fixture"], ["/fixture", "/fixture"]]) {
        const after = measureSpill(() => reader.worktreeProtectionSnapshot(paths).conversations);
        expect(Object.keys(after.value)).toEqual(Object.keys(expected));
        expect(after.value).toEqual(expected);
        if (after.bytes !== null) expect(after.bytes).toBeLessThan(SPILL_LIMIT_BYTES);
      }
      expect(plans).toEqual([[], [], [], [], [], []]);
    } finally { reader.close(); db.close(); }
  }, 120_000);

  test("a large registry opens before directory index repair and keeps the same answer across the upgrade", async () => {
    const db = new Database(filename);
    const reads: number[] = [];
    let payloads = 0;
    // Simulate an interrupted upgrade in a separate process. Leave the
    // second range and its cursor update uncommitted at process exit.
    const child = Bun.spawnSync([process.execPath, "-e", `
      import { Database } from "bun:sqlite";
      import { installDirectory, prepareDirectoryBatch } from "./src/lib/agent/registryDirectory";
      const db = new Database(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      installDirectory(db);
      prepareDirectoryBatch(db);
      db.exec("COMMIT; BEGIN IMMEDIATE");
      prepareDirectoryBatch(db);
      process.exit(23);
    `, filename]);
    expect(child.exitCode, child.stderr.toString()).toBe(23);
    expect(directoryState(db)).toBe("pending");
    expect(db.query("SELECT COUNT(*) n FROM registry_directory_facts").get()).toEqual({ n: 256 });
    const checkpoint = db.query<{ last_key: string }, []>(
      "SELECT last_key FROM registry_directory_progress WHERE source='registry_cold' AND collection='conversations'").get()!;
    // A restart from the beginning would touch a committed fact twice.
    db.exec(`CREATE TRIGGER reject_repeat BEFORE INSERT ON registry_directory_facts
      WHEN EXISTS (SELECT 1 FROM registry_directory_facts WHERE row_key=NEW.row_key AND collection=NEW.collection)
      BEGIN SELECT RAISE(ABORT,'repeated committed range'); END`);
    expect(db.query("SELECT max(row_key) last_key FROM registry_directory_facts").get()).toEqual(checkpoint);
    const store = new SqliteAgentRegistryStore(filename, {
      initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
      onRowPayloadRead: (collection, count) => { if (collection === "conversations") payloads += count; },
    });
    try {
      const read = () => {
        payloads = 0;
        const snapshot = store.worktreeProtectionSnapshot(["/fixture/3"]);
        reads.push(payloads);
        return Object.entries(snapshot.conversations);
      };
      expect(directoryState(db)).toBe("pending");
      const before = read();
      expect(before.length).toBeGreaterThan(0);
      await store.prepareWorktreeProtectionIndexes();
      expect(directoryState(db)).toBe("ready");
      db.exec("DROP TRIGGER reject_repeat");
      expect(read()).toEqual(before);
      expect(reads).toEqual([before.length, 0]);
    } finally { store.close(); db.close(); }
  }, 60_000);

  test("a write that enumerates the collection and a cleanup guard write no temporary files", () => {
    const store = open();
    try {
      const expected = new Database(filename, { readonly: true });
      const keys = expected.query<{ row_key: string }, []>(
        `SELECT row_key FROM registry_rows WHERE collection='${COLLECTION}' ORDER BY row_order`).all().map(row => row.row_key);
      expected.close();
      const write = measureSpill(() => store.mutate(file => Object.keys(file.conversations)).result);
      const guard = measureSpill(() => Object.keys(store.worktreeProtectionSnapshot().conversations));
      expect(write.value).toEqual(keys);
      expect(guard.value).toEqual(keys);
      for (const { bytes } of [write, guard]) if (bytes !== null) expect(bytes).toBeLessThan(SPILL_LIMIT_BYTES);
    } finally { store.close(); }
  }, 120_000);

  test("admitting one terminal conversation reads its own rows and leaves the history alone", () => {
    const copy = path.join(root, "admission.sqlite");
    fs.copyFileSync(filename, copy);
    const session = "12345678-1234-1234-1234-123456789abc";
    const transcript = path.join(root, `${session}.jsonl`);
    fs.writeFileSync(transcript, "{}\n");
    let rows = 0;
    const registry = new AgentRegistry(path.join(root, "admission.json"), undefined, undefined, {
      sqliteMode: "sqlite", sqliteFilename: copy, onSqliteRowPayloadRead: (_collection, count) => { rows += count; },
    });
    try {
      rows = 0;
      const admission = admitTranscriptConversation(registry, {
        path: transcript, root: "claude-projects", engine: "claude", cwd: root, title: "", project: "", parent: null, proc: null,
      } as unknown as FileEntry, { liveOwnership: () => null, resolveAccount: () => null });
      expect(admission).toMatchObject({ ok: true });
      expect(rows).toBeLessThan(100);
    } finally { registry.close(); }
  }, 120_000);

  test("a mapping onto another row's version keeps every row, and an older store keeps the plain statement", () => {
    const copy = path.join(root, "damaged.sqlite");
    fs.copyFileSync(filename, copy);
    const db = new Database(copy);
    const warn = console.warn;
    console.warn = () => {};
    try {
      db.run(`UPDATE registry_cold SET archive_id=(SELECT id FROM registry_archive ORDER BY id LIMIT 1)
        WHERE row_key=(SELECT max(row_key) FROM registry_cold)`);
      db.run("DROP VIEW registry_records");
      const store = new SqliteAgentRegistryStore(copy, {
        initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry,
      });
      try { expect(store.mutate(file => Object.keys(file.conversations).length).result).toBe(ROWS); }
      finally { store.close(); }
      const { sql } = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='registry_records'").get()!;
      expect(db.query<Row, [string]>(orderedRecordsSql("registry_records", sql)).all(COLLECTION)).toHaveLength(ROWS);
      expect(db.query<Row, [string]>(orderedRecordsSql("registry_records", undefined)).all(COLLECTION)).toHaveLength(ROWS);
    } finally { console.warn = warn; db.close(); }
  }, 120_000);
});
