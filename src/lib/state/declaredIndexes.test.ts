import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { OWNERSHIP_PRELOAD, ownershipSandbox } from "./fixtures/ownershipSandbox";
import { initializeStateCollections } from "./sqliteStateStore";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { normalizeRegistry } from "@/lib/agent/registry";
import { installHistoryProjection } from "./historyProjection";
import { installPipelineControllerIndex } from "./pipelineControllerIndex";
import { StateStartupMutationRefused } from "@/lib/stateOwnership";

type Index = { name: string; sql: string };
function indexes(filename: string): Index[] {
  const db = new Database(filename);
  try { return db.query<Index, []>("SELECT name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").all().map(row => ({ ...row, sql: row.sql.replace(/('(?:[^']|'')*'|"(?:[^"]|"")*")|\s+/g, (token, quoted: string | undefined) => quoted ?? " ") })); }
  finally { db.close(); }
}
function schemaVersion(filename: string): number {
  using db = new Database(filename, { readonly: true });
  return db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
}
function data(filename: string): string {
  const db = new Database(filename);
  try {
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    return JSON.stringify(tables.map(({ name }) => [name, db.query(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify(row)).sort()]));
  } finally { db.close(); }
}

test("state reopens with every declared index and preserves all table data", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "declared-indexes-"));
  const filename = path.join(root, "state.sqlite");
  const open = () => {
    initializeStateCollections(filename, [{ collection: "fixture", schemaVersion: 1, migrationId: "fixture",
      key: (row: { id: string }) => row.id, loadRecords: () => [{ id: "row" }] }]);
    const db = new Database(filename);
    try { installHistoryProjection(db, root); } finally { db.close(); }
  };
  try {
    open();
    const fixture = new Database(filename);
    try {
      fixture.exec("INSERT INTO pipeline_tick_work(row_key,row_order,generation,dirty,due_at,attempt_cursor) VALUES ('fixture',4,9,0,424242,7)");
      fixture.exec("UPDATE pipeline_tick_cursor SET row_order=4,row_key='fixture'");
      fixture.exec("INSERT INTO pipeline_provision_slot VALUES ('fixture',424242,'cached')");
      fixture.exec("INSERT INTO pipeline_provision_wait VALUES ('fixture','resource',9,4)");
      fixture.exec("INSERT INTO pipeline_ref_inputs VALUES ('pipelines','fixture','{}')");
      fixture.exec("INSERT INTO pipeline_attempt_refs VALUES ('fixture',1,'build',1,0,0,0,1,1)");
      fixture.exec("INSERT INTO pipeline_owner_refs VALUES ('pipelines','fixture','conversation','conversation_fixture',1)");
    } finally { fixture.close(); }
    const declared = indexes(filename);
    expect(declared.length).toBeGreaterThan(30);
    const before = data(filename);
    const queueIndex = declared.find(index => index.name === "pipeline_tick_due")!;
    for (const index of [queueIndex, ...declared.filter(index => index !== queueIndex)]) {
      const db = new Database(filename);
      try { db.exec(`DROP INDEX "${index.name}"`); } finally { db.close(); }
      const version = schemaVersion(filename);
      open();
      if (index.name.startsWith("pipeline_provision_")) {
        expect(schemaVersion(filename)).toBe(version + 1);
        open();
        expect(schemaVersion(filename)).toBe(version + 1);
      }
      expect(indexes(filename).find(row => row.name === index.name), index.name).toEqual(index);
      expect(data(filename), `${index.name} must not rewrite tables`).toBe(before);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("controller index repair keeps the work already projected by row triggers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "controller-index-"));
  const filename = path.join(root, "fixture.sqlite");
  try {
    using db = new Database(filename, { create: true });
    db.exec("CREATE TABLE state_rows(collection TEXT, row_key TEXT, value_json TEXT, row_order INTEGER)");
    installPipelineControllerIndex(db, root);
    db.exec(`INSERT INTO state_rows VALUES ('pipelines','fixture','{"state":"running","runs":[]}',1)`);
    const before = data(filename);
    expect(db.query("SELECT row_key FROM pipeline_controller_work WHERE kind='running'").get()).toEqual({ row_key: "fixture" });
    db.exec("DROP INDEX pipeline_controller_work_order");
    const version = schemaVersion(filename);
    installPipelineControllerIndex(db, root);
    installPipelineControllerIndex(db, root);
    expect(schemaVersion(filename)).toBe(version + 1);
    expect(data(filename)).toBe(before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a unique-index repair refuses conflicting rows without changing data", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "declared-index-conflict-"));
  const filename = path.join(root, "state.sqlite");
  const open = () => initializeStateCollections(filename, [{collection:"pipelines",schemaVersion:1,migrationId:"fixture",key:(row:{id:string})=>row.id,loadRecords:()=>[]}]);
  try {
    open();
    const declared = indexes(filename).find(index=>index.name==="pipeline_creation_request")!;
    const db = new Database(filename);
    try {
      db.exec("DROP INDEX pipeline_creation_request");
      const put = db.query("INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active) VALUES ('pipelines',?,?,?,1,1)");
      for (const [order,id] of ["first","second"].entries()) {
        put.run(id,JSON.stringify({id,state:"completed",runs:[],stages:[],creationRequest:{key:"fixture"}}),order);
      }
    } finally {db.close();}
    const before = data(filename);
    expect(open).toThrow("UNIQUE constraint failed");
    expect(indexes(filename).some(index=>index.name===declared.name)).toBe(false);
    expect(data(filename)).toBe(before);
    const repair = new Database(filename);
    try {repair.exec("DELETE FROM state_rows WHERE collection='pipelines' AND row_key='second'");}
    finally {repair.close();}
    open();
    expect(indexes(filename).find(index=>index.name===declared.name)).toEqual(declared);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test("registry reopens with every declared index and preserves all table data", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "declared-registry-indexes-"));
  const filename = path.join(root, "registry.sqlite");
  const open = async () => {
    const store = new SqliteAgentRegistryStore(filename, { initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry });
    try { await store.prepareRecoveryIndexes(); } finally { store.close(); }
  };
  try {
    await open();
    const fixture = new Database(filename);
    try {
      fixture.exec("INSERT INTO registry_generation_identities VALUES ('conversation_fixture','entry_fixture','artifact_fixture')");
      fixture.exec("INSERT INTO registry_caller_roots VALUES ('conversation_fixture','2026-10-19T00:00:00.000Z',0)");
    } finally { fixture.close(); }
    const declared = indexes(filename);
    expect(declared.length).toBeGreaterThan(40);
    const before = data(filename);
    for (const index of declared) {
      const db = new Database(filename);
      try { db.exec(`DROP INDEX "${index.name}"`); } finally { db.close(); }
      const version = schemaVersion(filename);
      await open();
      if (/^registry_(caller_native_host|termination_|operator_launch)/.test(index.name)) {
        expect(schemaVersion(filename)).toBe(version + 1);
        await open();
        expect(schemaVersion(filename)).toBe(version + 1);
      }
      expect(indexes(filename).find(row => row.name === index.name), index.name).toEqual(index);
      expect(data(filename), `${index.name} must not rewrite tables`).toBe(before);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const [name, definition] of [
  ["registry_cold_archive", "registry_cold(archive_id)"],
  ["registry_archive_retirements_due", "registry_archive_retirements(observed_at,id)"],
  ["registry_archive_members_due", "registry_archive_members(generation,observed_at,id)"],
] as const) {
  test(`archive retirement indexes survive restricted opens and are repaired by full opens — ${name}`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "archive-retirement-indexes-"));
    const filename = path.join(root, "registry.sqlite");
    const open = (allowArchiveMigration: boolean, deferColdKeyInitialization = false) => new SqliteAgentRegistryStore(filename, {
      initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
      normalize: normalizeRegistry, allowArchiveMigration, deferColdKeyInitialization,
    }).close();
    try {
      open(true);
      const db = new Database(filename);
      try {
        db.exec("INSERT INTO registry_archive_retirement_state VALUES ('fixture', 42)");
        db.exec("INSERT INTO registry_rows VALUES ('receipts','current','{}',2)");
        db.exec("INSERT INTO registry_archive VALUES (1,'receipts','current','{}',2),(2,'receipts','old','{}',1)");
        db.exec("INSERT INTO registry_cold VALUES ('receipts','current',1)");
        db.exec("INSERT INTO registry_archive_retirements VALUES (2,'receipts',2,100)");
      } finally { db.close(); }
      const before = data(filename);
      const current = () => indexes(filename).find(row => row.name === name);
      const original = current();
      expect(original).toEqual({ name, sql: `CREATE INDEX ${name} ON ${definition}` });
      const writer = new Database(filename);
      try {
        writer.exec(`DROP INDEX "${name}"`);
        writer.exec("BEGIN IMMEDIATE");
        open(false);
        expect(current()).toBeUndefined();
        expect(data(filename)).toBe(before);
        expect(() => open(true,true)).toThrow("database is locked");
        expect(current()).toBeUndefined();
        writer.exec("ROLLBACK");
        open(true);
        expect(current()).toEqual(original);
        expect(data(filename)).toBe(before);
        writer.exec("BEGIN IMMEDIATE");
        open(true);
        expect(writer.inTransaction).toBe(true);
        expect(current()).toEqual(original);
        expect(data(filename)).toBe(before);
      } finally {
        if (writer.inTransaction) writer.exec("ROLLBACK");
        writer.close();
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

const legacyLookups = ["conversationId", "artifactPath", "command.operationId", "alias"];
const migrationLookups = [
  "engine", "migration.phase", "migration.intentId", "deliveryId", "clientAttemptId",
  "spawnCapabilityDigest", "pendingSpawnCapability.digest", "state", "status", "key.sessionId", "evidence.launchId",
];
const lookupName = (field: string) => `registry_lookup_${field.replaceAll(".", "_")}`;
function expectedLookups(fields: string[]) {
  return fields.map(field => {
    const name = lookupName(field);
    const jsonPath = field === "alias" ? "$" : `$.${field}`;
    const predicate = field === "alias" ? " WHERE collection = 'conversationAliases'" : "";
    return { name, sql: `CREATE INDEX ${name} ON registry_rows(collection, json_extract(value_json, '${jsonPath}'), row_order)${predicate}` };
  }).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

test("a pre-upgrade registry keeps only legacy lookups until a normal reopen", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "registry-pre-upgrade-"));
  const filename = path.join(root, "registry.sqlite");
  const open = (allowArchiveMigration: boolean) => new SqliteAgentRegistryStore(filename, {
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
    normalize: normalizeRegistry, allowArchiveMigration,
  }).close();
  const lookups = () => indexes(filename).filter(row => row.name.startsWith("registry_lookup_"));
  const archive = () => {
    const db = new Database(filename,{ readonly: true });
    try { return db.query("SELECT name FROM sqlite_master WHERE name='registry_archive'").get(); }
    finally { db.close(); }
  };
  try {
    open(false);
    expect(lookups()).toEqual(expectedLookups(legacyLookups));
    expect(archive()).toBeNull();
    const before = data(filename);
    open(false);
    expect(lookups()).toEqual(expectedLookups(legacyLookups));
    expect(archive()).toBeNull();
    expect(data(filename)).toBe(before);
    open(true);
    expect(archive()).toEqual({ name: "registry_archive" });
    expect(lookups()).toEqual(expectedLookups([...legacyLookups,...migrationLookups]));
    const upgraded = data(filename);
    open(false);
    expect(lookups()).toEqual(expectedLookups([...legacyLookups,...migrationLookups]));
    expect(data(filename)).toBe(upgraded);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("repeated refused registry initialization closes every SQLite handle", () => {
  const sandbox = ownershipSandbox();
  const directory = path.join(sandbox.home, ".config", "delegatus", "state");
  fs.mkdirSync(directory, { recursive: true });
  const filename = path.join(directory, "registry.sqlite");
  const previous = {
    state: process.env.LLV_STATE_DIR,
    owner: process.env.LLV_STATE_OWNER,
    temp: process.env.TMPDIR,
    node: process.env.NODE_ENV,
  };
  const testEnvironment = process.env as Record<string, string | undefined>;
  process.env.TMPDIR = sandbox.environment().TMPDIR;
  testEnvironment.NODE_ENV = "production";
  process.env.LLV_STATE_DIR = directory;
  const descriptorsForRegistry = () => fs.readdirSync("/proc/self/fd").filter(fd => {
    try { return fs.readlinkSync(`/proc/self/fd/${fd}`) === filename; } catch { return false; }
  }).length;
  try {
    process.env.LLV_STATE_OWNER = "viewer";
    const store = new SqliteAgentRegistryStore(filename, {
      initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry,
    });
    store.close();
    const db = new Database(filename);
    try { db.exec("DROP INDEX registry_rows_collection_order"); } finally { db.close(); }
    const before = descriptorsForRegistry();
    const dataBefore = data(filename);

    process.env.LLV_STATE_OWNER = "mcp";
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(() => new SqliteAgentRegistryStore(filename, {
        initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
        normalize: normalizeRegistry,
        allowArchiveMigration: false,
      })).toThrow(StateStartupMutationRefused);
    }
    expect(descriptorsForRegistry()).toBe(before);
    expect(indexes(filename).some(index => index.name === "registry_rows_collection_order")).toBe(false);
    expect(data(filename)).toBe(dataBefore);
  } finally {
    if (previous.state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous.state;
    if (previous.owner === undefined) delete process.env.LLV_STATE_OWNER; else process.env.LLV_STATE_OWNER = previous.owner;
    if (previous.temp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous.temp;
    if (previous.node === undefined) delete testEnvironment.NODE_ENV; else testEnvironment.NODE_ENV = previous.node;
    sandbox.release();
  }
});


// Use each store's writable initialization path. Read-only connections never
// repair schema. Background-owned indexes use the store's preparation entry.
const otherStores = [
  { name: "activity", async open(file: string) { const { ActivityStore } = await import("@/lib/activity/store"); ActivityStore.open(file).close(); } },
  { name: "team", async open(file: string) { const { TeamStore } = await import("@/lib/team/store"); new TeamStore(file).close(); } },
  { name: "telegram", async open(file: string) {
    const { TelegramBotStore } = await import("@/lib/telegram/bot/store"); new TelegramBotStore(file).close();
    const { outboundState } = await import("@/lib/telegram/bot/outbound"); await outboundState(file, true, () => {});
  } },
  { name: "handoff", async open(file: string) { const { SqliteHandoffQueueStore } = await import("@/lib/runtime/handoffQueueStore"); new SqliteHandoffQueueStore(file)["db"].close(); } },
  { name: "receipts", async open(file: string) { const { SqliteMcpReceiptStore } = await import("@/lib/mcp/server"); new SqliteMcpReceiptStore(file, { now: () => 0 }).close(); } },
  { name: "memory", file: "memory-index.sqlite", async open() { const { MemoryIndex } = await import("@/lib/memory/index"); const store = new MemoryIndex(); try { await store.search({ query: "fixture" }); } finally { store.close(); } } },
  { name: "transcripts", file: "transcript-search.sqlite", async open() { const { prepareTranscriptSearchIndexInBackground } = await import("@/lib/search/transcriptSearch"); prepareTranscriptSearchIndexInBackground(); } },
  { name: "progress", async open(file: string) {
    const { DeliveryProgressStore } = await import("@/lib/runtime/deliveryProgress");
    const store = new DeliveryProgressStore(file, () => 0);
    try { store.note("fixture", "conversation_fixture", { waitReason: "queued" }); expect(store.flush()).toBe(true); } finally { store.close(); }
    const { observeMarkerProgress } = await import("@/runtime-host/markerDeliveryProgress");
    // Install the witness schema. The pending delivery prevents issuing a cut.
    expect(observeMarkerProgress(file, "fence", "generation", ["conversation_fixture"], ["fixture"])).toBeNull();
  } },
  { name: "recorded-checks", async open(file: string) {
    const { RecordedCheckStore } = await import("@/lib/recordedChecks/store");
    new RecordedCheckStore(file).close();
  } },
  { name: "control-evidence", async open(file: string) {
    const { ControlEvidenceStore } = await import("@/lib/mcp/controlEvidence");
    new ControlEvidenceStore(file, () => 0).close();
  } },
  { name: "temporary-data", async open(file: string) {
    const { TemporaryDataStore } = await import("@/lib/runtime/temporaryDataStore");
    new TemporaryDataStore(file).close();
  } },
  { name: "attempt-protection", file: (root: string) =>
    path.join("attempt-protection", createHash("sha256").update(root).digest("hex"), "root.sqlite"),
    async open() {
      const { AttemptProtectionInventory } = await import("@/lib/runtime/attemptProtectionInventory");
      new AttemptProtectionInventory(process.env.LLV_STATE_DIR!, "fixture").close();
    },
  },
  { name: "journal", async open(file: string) {
    const { RuntimeJournal } = await import("@/runtime-host/journal");
    const journal = new RuntimeJournal(file, { now: () => 0 });
    const db = new Database(file);
    try {
      const deadline = performance.now() + 2000;
      while (!db.query("SELECT 1 FROM journal_meta WHERE key='session_host_metadata_ready' AND value='1'").get()) {
        if (performance.now() > deadline) throw new Error("session metadata did not become ready");
        await Bun.sleep(1);
      }
    } finally { db.close(); journal.close(); }
  } },
  { name: "delivery-ledger", file: "role-memory/delivery.sqlite", async open() {
    const { recordMemoryDelivery } = await import("@/lib/memory/deliveryLedger");
    await recordMemoryDelivery({ engine: "codex", conversationId: "conversation_fixture", cwd: process.cwd(), nativeMemoryEnabled: false }, true, () => undefined);
  } },
  { name: "native-queue", async open(file: string) {
    const { NativeQueueJournal } = await import("@/runtime-host/nativeQueueJournal");
    const db = new Database(file, { create: true });
    try { new NativeQueueJournal(db); } finally { db.close(); }
  } },
  { name: "attempt-temp", async open(file: string) {
    const { AttemptTempStore } = await import("@/lib/runtime/attemptTempRetention");
    new AttemptTempStore(file).close();
  } },
  { name: "conversation-search", async open(file: string) {
    const { ConversationSearchProjection } = await import("@/lib/scanner/conversationSearchProjection");
    const projection = new ConversationSearchProjection(file);
    try { await projection.search([], "fixture"); } finally { projection.close(); }
  } },
  { name: "delivery-index-worker", file: "role-memory/delivery.sqlite", async open() {
    const { prepareDeliveryLedgerIndexes } = await import("@/lib/memory/deliveryLedger");
    await prepareDeliveryLedgerIndexes();
  } },
];

test.each(otherStores)("$name reopens with every declared index", async store => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "declared-store-indexes-"));
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = root;
  const filename = path.join(root, typeof store.file === "function" ? store.file(root) : store.file ?? "fixture.sqlite");
  try {
    await store.open(filename);
    const declared = indexes(filename);
    expect(declared.length).toBeGreaterThan(0);
    for (const index of declared) {
      const db = new Database(filename);
      try { db.exec(`DROP INDEX "${index.name}"`); } finally { db.close(); }
      await store.open(filename);
      expect(indexes(filename).find(row => row.name === index.name), index.name).toEqual(index);
    }
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test.each(otherStores)("$name fences every missing index in operator-shaped state", async store => {
  const sandbox = ownershipSandbox();
  const directory = path.join(sandbox.home, ".config", "delegatus", "state");
  fs.mkdirSync(directory, { recursive: true });
  const previous = { state: process.env.LLV_STATE_DIR, owner: process.env.LLV_STATE_OWNER, temp: process.env.TMPDIR, node: process.env.NODE_ENV };
  process.env.TMPDIR = sandbox.environment().TMPDIR;
  Object.assign(process.env, { NODE_ENV: "production" });
  process.env.LLV_STATE_DIR = directory;
  const filename = path.join(directory, typeof store.file === "function" ? store.file(directory) : store.file ?? "fixture.sqlite");
  try {
    if (store.name === "temporary-data" || store.name === "attempt-protection") {
      process.env.LLV_STATE_OWNER = "mcp";
      await expect(store.open(filename)).rejects.toBeInstanceOf(StateStartupMutationRefused);
      expect(fs.existsSync(filename)).toBe(false);
    }
    process.env.LLV_STATE_OWNER = "viewer";
    await store.open(filename);
    const declared = indexes(filename);
    for (const index of declared) {
      const db = new Database(filename);
      try { db.exec(`DROP INDEX "${index.name}"`); } finally { db.close(); }
      const before = data(filename);
      process.env.LLV_STATE_OWNER = "mcp";
      // Some stores report refusal through a return value; either path must
      // leave the missing index and every existing row untouched.
      try { await store.open(filename); } catch { /* explicit refusal */ }
      expect(indexes(filename).some(row => row.name === index.name), index.name).toBe(false);
      expect(data(filename)).toBe(before);
      if (store.name === "temporary-data" || store.name === "attempt-protection") {
        process.env.LLV_STATE_OWNER = "tool";
        await expect(store.open(filename)).rejects.toBeInstanceOf(StateStartupMutationRefused);
        if (store.name === "attempt-protection") {
          const { AttemptProtectionInventory } = await import("@/lib/runtime/attemptProtectionInventory");
          expect(() => AttemptProtectionInventory.forSweep(directory, "fixture", directory, () => {})).toThrow(StateStartupMutationRefused);
        }
        expect(indexes(filename).some(row => row.name === index.name)).toBe(false);
        expect(data(filename)).toBe(before);
      }
      process.env.LLV_STATE_OWNER = "viewer";
      if (store.name === "attempt-protection") {
        const { prepareAttemptProtectionInventories, AttemptProtectionInventory } = await import("@/lib/runtime/attemptProtectionInventory");
        await prepareAttemptProtectionInventories();
        expect(indexes(filename)).toEqual(declared);
        process.env.LLV_STATE_OWNER = "tool";
        const traversal = AttemptProtectionInventory.forSweep(directory, "fixture", directory, () => {});
        try { expect(traversal.pending()).toBe(directory); } finally { traversal.close(); }
        const scratch = path.join(directory, "new-root");
        const sweep = () => AttemptProtectionInventory.forSweep(scratch, "fixture", scratch, () => {});
        expect(() => new AttemptProtectionInventory(scratch, "fixture")).toThrow(StateStartupMutationRefused);
        const first = sweep();
        try { first.record(scratch, "fixture", true, [], new Map()); } finally { first.close(); }
        const resumed = sweep();
        try { expect(resumed.pending()).toBeUndefined(); } finally { resumed.close(); }
        process.env.LLV_STATE_OWNER = "viewer";
      }
      await store.open(filename);
      expect(indexes(filename).find(row => row.name === index.name)).toEqual(index);
    }
  } finally {
    if (previous.state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous.state;
    if (previous.owner === undefined) delete process.env.LLV_STATE_OWNER; else process.env.LLV_STATE_OWNER = previous.owner;
    if (previous.temp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous.temp;
    Object.assign(process.env, { NODE_ENV: previous.node });
    sandbox.release();
  }
});

function operatorFixture() {
  const sandbox = ownershipSandbox();
  const directory = path.join(sandbox.home, ".config", "delegatus", "state");
  fs.mkdirSync(directory, { recursive: true });
  const run = (owner: string, source: string, expected = 0) => {
    const child = Bun.spawnSync({
      cmd: [process.execPath, "--preload", OWNERSHIP_PRELOAD, "-e", `
        try { ${source} } catch (error) {
          if (error.name !== "StateStartupMutationRefused") throw error;
          process.exit(7);
        }`],
      cwd: path.resolve(import.meta.dir, "../../.."),
      env: { ...sandbox.environment(), LLV_STATE_DIR: directory, LLV_STATE_OWNER: owner }, stdout: "pipe", stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(expected);
    return child.stdout.toString().trim();
  };
  return { directory, run, release: sandbox.release };
}

function versions(db: Database) {
  return [db.query("PRAGMA schema_version").get(), db.query("PRAGMA data_version").get()];
}

test("a peer completes task list repair before writer admission", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "peer-index-"));
  const file = path.join(root, "state.sqlite");
  const open = () => initializeStateCollections(file, [{ collection: "fixture", schemaVersion: 1, migrationId: "fixture",
    key: (row: { id: string }) => row.id, loadRecords: () => [] }]);
  const exec = Database.prototype.exec;
  try {
    open();
    using observer = new Database(file);
    observer.exec("DROP INDEX state_rows_task_list_v1");
    let peer: ReturnType<typeof versions> | undefined;
    let entered = false, builds = 0;
    Database.prototype.exec = function (this: Database, sql: string) {
      if (this.filename === file) {
        if (sql === "BEGIN IMMEDIATE" && !entered) {
          entered = true;
          open();
          peer = versions(observer);
        }
        if (/CREATE INDEX IF NOT EXISTS state_rows_task_list_v1 /.test(sql)) builds++;
      }
      return exec.call(this, sql);
    };
    open();
    expect(builds).toBe(1);
    expect(peer).toEqual(versions(observer));
  } finally { Database.prototype.exec = exec; fs.rmSync(root, { recursive: true, force: true }); }
});

test("relay startup repairs the current projection in place before incremental writes", () => {
  const { directory, run, release } = operatorFixture();
  const source = `
    const { externalRelayFile, writeRelayFile, prepareRelayCustodyIndex, custodyForConversation } = await import("./src/lib/externalRelay/store");
    const file = externalRelayFile("runs");
    const record = {requestId:"fixture",relayId:"relay",targetId:"target",conversationId:"conversation",ownerTurn:{entry:"fixture"}};
    const read = () => console.log(custodyForConversation("conversation").length);
  `;
  try {
    run("viewer", source + "writeRelayFile(file,{v:1,runs:[record]})");
    const ledger = path.join(directory, "external-relay/runs.json"), file = ledger + ".custody.sqlite";
    const snapshot = () => ({ ledger: fs.statSync(ledger).ino, projection: fs.statSync(file).ino,
      content: fs.readFileSync(ledger, "utf8"), rows: data(file) });
    const original = snapshot();
    const declared = indexes(file);
    expect(declared.map(index => index.name)).toEqual(["by_conversation"]);
    using observer = new Database(file);
    observer.exec("DROP INDEX by_conversation");
    const before = versions(observer);
    expect(run("mcp", source + "read()")).toBe("1");
    run("mcp", source + "prepareRelayCustodyIndex()", 7);
    expect(versions(observer)).toEqual(before);
    run("viewer", source + "prepareRelayCustodyIndex()");
    const repaired = versions(observer);
    expect(indexes(file)).toEqual(declared);
    run("viewer", source + "prepareRelayCustodyIndex()");
    expect(versions(observer)).toEqual(repaired);
    expect(snapshot()).toEqual(original);
    expect(run("viewer", source + 'writeRelayFile(file,{v:1,runs:[]},{requestId:"fixture"});read()')).toBe("0");
    expect(indexes(file)).toEqual(declared);
    expect(fs.statSync(file).ino).toBe(original.projection);
  } finally { release(); }
});

test("temporary data requires startup authority for missing tables and journal mode", () => {
  const { directory, run, release } = operatorFixture();
  const open = 'const {TemporaryDataStore}=await import("./src/lib/runtime/temporaryDataStore"); new TemporaryDataStore().close()';
  try {
    run("viewer", open);
    const file = path.join(directory, "temporary-data.sqlite");
    using observer = new Database(file);
    for (const sql of ["DROP TABLE metadata", "PRAGMA journal_mode=DELETE"]) {
      observer.exec(sql);
      const before = versions(observer);
      for (const owner of ["mcp", "tool"]) run(owner, open, 7);
      expect(versions(observer)).toEqual(before);
      // An existing DELETE connection caches its old mode until it reads
      // another page. Inspect what a new connection would actually use.
      const mode = () => {
        using fresh = new Database(file, { readonly: true });
        return fresh.query("PRAGMA journal_mode").get();
      };
      expect(mode()).toEqual({journal_mode: sql.startsWith("DROP") ? "wal" : "delete"});
      run("viewer", open);
      expect(mode()).toEqual({journal_mode:"wal"});
      expect(observer.query("SELECT * FROM metadata").all()).toEqual([]);
      run("tool", open);
    }
  } finally { release(); }
});

test("journal opens preserve current holds and fence stale holds and restored files", () => {
  const { directory, run, release } = operatorFixture();
  const source = `
    const { RuntimeJournal } = await import("./src/runtime-host/journal");
    const file = process.env.LLV_STATE_DIR+"/journal.sqlite";
    const options = {structuredHosts:true, now:()=>0};
  `;
  const open = source + "(await RuntimeJournal.open(file,options)).close()";
  const direct = source + "new RuntimeJournal(file,options).close()";
  try {
    for (const probe of [open, direct]) run("mcp", probe, 7);
    expect(fs.readdirSync(directory)).toEqual([]);
    run("runtime-host", source + `
      const {Database}=await import("bun:sqlite");
      const {SessionHostMetadata}=await import("./src/runtime-host/journalSessionMetadata");
      const {parseRuntimeCommand}=await import("./src/lib/runtime/commands");
      const journal=await RuntimeJournal.open(file,options);
      using db=new Database(file);
      new SessionHostMetadata(db).step();
      const conversationId="conversation_compacted";
      journal.append({scope:"session:"+conversationId,kind:"session-status",payload:{conversationId,sessionKey:{engine:"codex",sessionId:"thread-compacted"},hostKind:"codex-app-server",host:"hosted",turn:"running",activeTurnId:"active-a",accountId:"account-a",capabilities:{steer:true,structuredAttention:true,nativeQueue:true}}});
      journal.executeOperation(parseRuntimeCommand("send",{conversationId,operationId:"op-mapped",idempotencyKey:"key-op-mapped",text:"message",policy:"queue"}));
      journal.close();
    `);
    const file = path.join(directory, "journal.sqlite");
    const restored = path.join(directory, "restored.sqlite");
    using db = new Database(file);
    const holds = () => db.query("SELECT * FROM native_queue_operation_holds").all();
    const expected = holds();
    expect(expected).toHaveLength(1);
    const before = versions(db);
    for (const owner of ["runtime-host","mcp"]) {
      run(owner, open);
      expect(versions(db)).toEqual(before);
    }
    db.exec("UPDATE native_queue_operation_holds SET entry_id='stale'");
    const stale = versions(db);
    run("mcp", open, 7);
    expect(versions(db)).toEqual(stale);
    expect(holds()).not.toEqual(expected);
    run("runtime-host", open);
    expect(holds()).toEqual(expected);
    const declared = indexes(file);
    db.exec("DROP INDEX native_queue_conversation");
    db.query("VACUUM INTO ?").run(restored);
    const snapshot = () => ({ entries: fs.readdirSync(directory).sort(), bytes: fs.readFileSync(restored),
      indexes: indexes(restored), rows: data(restored) });
    const original = snapshot();
    const restore = open.replace("journal.sqlite", "restored.sqlite");
    for (const probe of [restore, direct.replace("journal.sqlite", "restored.sqlite")]) {
      run("mcp", probe, 7);
      expect(snapshot()).toEqual(original);
    }
    run("runtime-host", restore);
    expect(indexes(restored)).toEqual(declared);
    expect(data(restored)).toEqual(original.rows);
  } finally { release(); }
});

test("every persistent index declaration has a reopen fixture", () => {
  const covered = [
    "lib/state/sqliteStateStore.ts", "lib/state/pipelineControllerIndex.ts",
    "lib/state/pipelineControllerSchedule.ts", "lib/state/pipelineControllerReferences.ts", "lib/state/historyProjection.ts",
    "lib/state/pipelineEvidenceIndex.ts", "lib/state/taskListIndexes.ts", "lib/state/capacityQueue.ts",
    "lib/decisions/schema.ts", "lib/memory/rolePanelSchema.ts", "lib/monitor/seatAgendaSchema.ts",
    "lib/prototypeReview/legatusDecisionSchema.ts", "lib/prototypeReview/legatusTimerSchema.ts",
    "lib/agent/registryDeliveryVersions.ts", "lib/agent/registryEndings.ts",
    "lib/recordedChecks/store.ts", "lib/mcp/controlEvidence.ts", "lib/externalRelay/store.ts",
    "lib/runtime/attemptProtectionInventory.ts", "lib/runtime/temporaryDataStore.ts",
    "lib/runtime/attemptRetentionReporting.ts", "runtime-host/markerDeliveryProgress.ts",
    "lib/agent/sqliteRegistryStore.ts", "lib/agent/registryArchive.ts", "lib/agent/registryArchiveRetirement.ts",
    "lib/activity/store.ts", "lib/activity/tokenStore.ts", "lib/team/store.ts",
    "lib/telegram/bot/store.ts", "lib/telegram/bot/outbound.ts", "lib/runtime/handoffQueueStore.ts",
    "lib/runtime/deliveryProgress.ts", "lib/mcp/server.ts", "lib/memory/index.ts",
    "lib/memory/deliveryLedger.ts", "lib/search/transcriptSearch.ts",
    "lib/roleMemoryDeliveryIndex.worker.ts", "lib/runtime/attemptTempRetention.ts",
    "lib/scanner/conversationSearchProjection.ts",
    "runtime-host/journal.ts", "runtime-host/journalSessionMetadata.ts", "runtime-host/nativeQueueJournal.ts",
    // Process-local :memory: projection: each construction creates its tables and indexes together.
    "lib/mcp/boardSelection.ts",
    // The admission queue is owned by checkers, including MCP and tools. Its
    // reopen coverage below exercises repair without Viewer startup authority.
    "lib/runtime/cpuAdmission.ts",
  ];
  const sourceRoot = path.resolve(import.meta.dir, "../..");
  const declarations = [...new Bun.Glob("**/*.ts").scanSync(sourceRoot)].filter(file =>
    !/\.(?:test|fixture|seedChild|sqliteChild)\./.test(file)
    && /CREATE (?:UNIQUE )?INDEX /.test(fs.readFileSync(path.join(sourceRoot, file), "utf8").replace(/^\s*\/\/.*$/gm, "")));
  expect(declarations.sort()).toEqual(covered.sort());
});

test("the checker-owned CPU queue repairs its index and preserves queued work", async () => {
  const { CpuAdmissionQueue } = await import("@/lib/runtime/cpuAdmission");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "declared-cpu-indexes-"));
  const filename = path.join(root, "queue.sqlite");
  try {
    new CpuAdmissionQueue(filename, () => 0).close();
    const db = new Database(filename);
    try {
      db.exec("INSERT INTO tickets(key,since,polled,priority,fifo_seq) VALUES ('fixture',0,0,1,1)");
      db.exec("INSERT INTO deferred_publications VALUES ('queued',0,2,0)");
    }
    finally { db.close(); }
    const declared = indexes(filename);
    expect(declared.length).toBeGreaterThan(0);
    const before = data(filename);
    for (const index of declared) {
      const db = new Database(filename);
      try { db.exec(`DROP INDEX "${index.name}"`); } finally { db.close(); }
      const version = schemaVersion(filename);
      new CpuAdmissionQueue(filename, () => 0).close();
      expect(schemaVersion(filename)).toBe(version + 1);
      new CpuAdmissionQueue(filename, () => 0).close();
      expect(schemaVersion(filename)).toBe(version + 1);
      expect(indexes(filename).find(row => row.name === index.name)).toEqual(index);
      expect(data(filename)).toBe(before);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("fresh processes repair indexes only with startup authority", () => {
  const sandbox = ownershipSandbox();
  const directory = path.join(sandbox.home, ".config", "delegatus", "state");
  fs.mkdirSync(directory, { recursive: true });
  const source = `
    import { Database } from "bun:sqlite";
    const [kind, filename] = process.argv.slice(1);
    try {
      if (kind === "state") {
        const { initializeStateCollections } = await import("./src/lib/state/sqliteStateStore");
        initializeStateCollections(filename, [{ collection:"fixture", schemaVersion:1, migrationId:"fixture", key:r=>r.id, loadRecords:()=>[{id:"fixture"}] }]);
      }
      if (kind === "registry") {
        const { SqliteAgentRegistryStore } = await import("./src/lib/agent/sqliteRegistryStore");
        const { normalizeRegistry } = await import("./src/lib/agent/registry");
        new SqliteAgentRegistryStore(filename, { initialSnapshot: normalizeRegistry({version:2,entries:{},receipts:{}}), normalize: normalizeRegistry }).close();
      }
      if (kind === "journal") {
        const { RuntimeJournal } = await import("./src/runtime-host/journal");
        const { SessionHostMetadata } = await import("./src/runtime-host/journalSessionMetadata");
        const journal = new RuntimeJournal(filename, {now:()=>0});
        const db = new Database(filename);
        try { new SessionHostMetadata(db).step(); } finally { db.close(); journal.close(); }
      }
    } catch (error) { console.error(error.name); process.exit(7); }
  `;
  const run = (kind: string, filename: string, owner: string | undefined, extra: Record<string, string | undefined> = {}) => Bun.spawnSync({
    cmd: [process.execPath, "--preload", OWNERSHIP_PRELOAD, "-e", source, kind, filename],
    cwd: path.resolve(import.meta.dir, "../../.."),
    env: { ...sandbox.environment(), LLV_STATE_DIR: directory, LLV_STATE_OWNER: owner, ...extra }, stdout: "pipe", stderr: "pipe",
  });
  try {
    for (const [kind, missing] of [
      ["state", "pipeline_tick_due"], ["state", "history_path"], ["state", "pipeline_attempt_current"],
      ["state", "state_rows_task_project"], ["registry", "registry_caller_structured_pid"],
      ["registry", "registry_generation_identities_entry"], ["journal", "session_host_activity"],
      ["journal", "operations_retry_parent"], ["journal", "startup_active_operations_by_event"],
      ["state", "pipeline_provision_slot_cache"], ["state", "pipeline_provision_slot_due"], ["state", "pipeline_provision_wait_head"],
    ]) {
      const filename = path.join(directory, `${kind}.sqlite`);
      const seed = run(kind!, filename, "viewer");
      expect(seed.exitCode, seed.stderr.toString()).toBe(0);
      for (const owner of ["launcher", "mcp", "tool", "deploy-adapter"]) {
        // Registry writers already require startup authority for archive setup.
        if (kind === "registry") continue;
        const ready = run(kind!, filename, owner);
        expect(ready.exitCode, ready.stderr.toString()).toBe(0);
      }
      const declared = indexes(filename).find(row => row.name === missing)!;
      expect(declared).toBeDefined();
      for (const allowed of ["viewer", "runtime-host"]) {
        // Keep the WAL open across probes so data_version observes commits
        // against the same WAL generation.
        using observer = new Database(filename);
        observer.exec(`DROP INDEX "${missing}"`);
        const before = data(filename);
        const version = () => observer.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
        const unchanged = version();
        if (kind === "state") {
          const target = path.join(directory, "viewer-release.json");
          const authority = path.join(directory, "hot-state-authority.json");
          fs.writeFileSync(target, JSON.stringify({ endpoint: "http://127.0.0.1:1", revision: "a".repeat(40) }));
          fs.writeFileSync(authority, JSON.stringify({ schemaVersion: 1, epoch: 1, mode: "sqlite", releaseRevision: "a".repeat(40), updatedAt: "2026-10-19T00:00:00.000Z" }));
          try {
            const retired = run(kind, filename, "viewer", { LLV_HOT_STATE_RELEASE_REVISION: "b".repeat(40) });
            expect(retired.exitCode).toBe(7);
            expect(version(), `retired: ${missing}`).toBe(unchanged);
            expect(indexes(filename).some(row => row.name === missing)).toBe(false);
            expect(data(filename)).toBe(before);
          } finally { fs.unlinkSync(target); fs.unlinkSync(authority); }
        }
        for (const owner of [undefined, "launcher", "mcp", "tool", "deploy-adapter"]) {
          const result = run(kind!, filename, owner);
          // Matching collection markers permit a read-only state open (#3529).
          // The registry and journal constructors require the missing indexes.
          expect(result.exitCode, `${kind}:${missing}:${owner} ${result.stderr}`).toBe(kind === "state" ? 0 : 7);
          if (kind !== "state") expect(result.stderr.toString()).toContain("StateStartupMutationRefused");
          expect(version(), `${kind}:${missing}:${owner}`).toBe(unchanged);
          expect(indexes(filename).some(row => row.name === missing)).toBe(false);
          expect(data(filename)).toBe(before);
        }
        const repaired = run(kind!, filename, allowed);
        expect(repaired.exitCode, repaired.stderr.toString()).toBe(0);
        expect(indexes(filename).find(row => row.name === missing)).toEqual(declared);
        expect(data(filename)).toBe(before);
      }
    }
  } finally { sandbox.release(); }
}, 120_000);

test("restricted registry opens refuse required repairs and leave migrations to the owner", () => {
  const sandbox = ownershipSandbox();
  const directory = path.join(sandbox.home, ".config", "delegatus", "state");
  fs.mkdirSync(directory, { recursive: true });
  const filename = path.join(directory, "registry.sqlite");
  const source = `
    import { SqliteAgentRegistryStore } from "./src/lib/agent/sqliteRegistryStore";
    import { normalizeRegistry } from "./src/lib/agent/registry";
    const [file, mode] = process.argv.slice(1);
    try { new SqliteAgentRegistryStore(file, {initialSnapshot:normalizeRegistry({version:2,entries:{},receipts:{}}),normalize:normalizeRegistry,...(mode === "restricted" ? {allowArchiveMigration:false} : {})}).close(); }
    catch (error) { console.error(error.name); process.exit(7); }
  `;
  const run = (owner: string, mode: "full" | "restricted") => Bun.spawnSync({
    cmd: [process.execPath, "--preload", OWNERSHIP_PRELOAD, "-e", source, filename, mode],
    cwd: path.resolve(import.meta.dir, "../../.."),
    env: { ...sandbox.environment(), LLV_STATE_DIR: directory, LLV_STATE_OWNER: owner }, stdout: "pipe", stderr: "pipe",
  });
  try {
    const absent = run("mcp", "restricted");
    expect(absent.exitCode).toBe(7);
    expect(absent.stderr.toString()).toContain("StateStartupMutationRefused");
    expect(fs.existsSync(filename)).toBe(false);
    const predecessor = run("viewer", "restricted");
    expect(predecessor.exitCode, predecessor.stderr.toString()).toBe(0);
    const legacy = indexes(filename);
    const reader = run("mcp", "restricted");
    expect(reader.exitCode, reader.stderr.toString()).toBe(0);
    expect(indexes(filename)).toEqual(legacy);
    const seeded = run("viewer", "full");
    expect(seeded.exitCode, seeded.stderr.toString()).toBe(0);
    // A restricted connection skips archive and launch migrations. Exercise
    // both modes for those indexes too, including a full open without authority.
    const migrationOnly = new Set([
      ...migrationLookups.map(lookupName),
      "registry_changes_collection_seq", "registry_hot_operation", "registry_cold_archive",
      "registry_delivery_before_seq", "registry_hot_retired_host_cut",
      "registry_owner_endings_time", "registry_owner_endings_delivery", "registry_owner_endings_unparsed",
      "registry_launch_setup_by_key_v3", "registry_operator_launch_wakes",
    ]);
    const declared = indexes(filename);
    expect(declared.length).toBeGreaterThan(15);
    expect(declared).toEqual(expect.arrayContaining(expectedLookups(legacyLookups)));
    const before = data(filename);
    const complete = run("mcp", "restricted");
    expect(complete.exitCode, complete.stderr.toString()).toBe(0);
    expect(indexes(filename)).toEqual(expect.arrayContaining(declared));
    expect(data(filename)).toBe(before);
    for (const index of declared) {
      const db = new Database(filename);
      try { db.exec(`DROP INDEX "${index.name}"`); } finally { db.close(); }
      if (index.name === "registry_caller_native_host_artifact") {
        using restore = new Database(filename);
        restore.exec("PRAGMA journal_mode=DELETE");
      }
      const bytes = index.name === "registry_caller_native_host_artifact" ? fs.readFileSync(filename) : undefined;
      const missing = data(filename);
      const deferred = index.name.startsWith("registry_archive_") || migrationOnly.has(index.name);
      if (deferred) {
        const reader = run("mcp", "restricted");
        expect(reader.exitCode, `${index.name}: ${reader.stderr}`).toBe(0);
        expect(indexes(filename).some(row => row.name === index.name)).toBe(false);
        expect(data(filename)).toBe(missing);
      }
      const refused = run("mcp", deferred ? "full" : "restricted");
      expect(refused.exitCode, `${index.name}: ${refused.stderr.toString()}`).toBe(7);
      expect(refused.stderr.toString()).toContain("StateStartupMutationRefused");
      expect(indexes(filename).some(row => row.name === index.name), index.name).toBe(false);
      expect(data(filename)).toBe(missing);
      if (bytes) expect(fs.readFileSync(filename)).toEqual(bytes);
      const repaired = run("viewer", "full");
      expect(repaired.exitCode, repaired.stderr.toString()).toBe(0);
      expect(indexes(filename).find(row => row.name === index.name)).toEqual(index);
      expect(data(filename)).toBe(before);
    }
  } finally { sandbox.release(); }
}, 120_000);


// Opt-in production-sized rehearsal; every reopen runs in a fresh process over
// a copy of the same checkpointed synthetic fixture. No live store is read.
test.skipIf(process.env.LLV_INDEX_REPAIR_BENCHMARK !== "1")("index repair startup on retained history", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "index-startup-"));
  const seed = path.join(root, "seed.sqlite");
  const specs = [{ collection: "tasks", schemaVersion: 1, migrationId: "fixture", key: (row: { id: string }) => row.id, loadRecords: () => [] }];
  const source = `import { initializeStateCollectionsAsync } from "./src/lib/state/sqliteStateStore";
    import { prepareStateIndexesAtStartup } from "./src/lib/viewerInstrumentation";
    const start=performance.now();
    let last=start, maxGap=0, ticks=0;
    const tick=()=>{const now=performance.now();maxGap=Math.max(maxGap,now-last);last=now;ticks++};
    const timer=setInterval(tick,10);
    await prepareStateIndexesAtStartup(process.env.LLV_STATE_DIR);
    await initializeStateCollectionsAsync(process.argv[1], [{collection:"tasks",schemaVersion:1,migrationId:"fixture",key:r=>r.id,loadRecords:()=>[]}]);
    clearInterval(timer);tick();
    console.log(JSON.stringify({ms:performance.now()-start,maxGap,ticks}));`;
  try {
    initializeStateCollections(seed, specs);
    const db = new Database(seed);
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<99999)
        INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
        SELECT 'tasks',printf('task-%06d',i),json_object('id',printf('task-%06d',i),'project','repo-fixture','text',printf('%02048d',i),'status','inbox'),i,1,1 FROM n`);
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<53298)
        INSERT INTO pipeline_tick_work(row_key,row_order,generation,dirty,due_at,attempt_cursor) SELECT printf('pipeline-%06d',i),i,1,i%2,i*1000,i%8 FROM n`);
      db.exec("INSERT INTO pipeline_provision_slot SELECT row_key,due_at,row_key FROM pipeline_tick_work");
      db.exec("INSERT INTO pipeline_provision_wait SELECT row_key,'resource',row_order,row_order FROM pipeline_tick_work");
      db.exec("INSERT INTO pipeline_controller_work SELECT 'publication',row_key,row_order FROM pipeline_tick_work");
      db.exec("INSERT INTO pipeline_ref_inputs SELECT 'pipelines',row_key,'{}' FROM pipeline_tick_work");
      db.exec("INSERT INTO pipeline_attempt_refs SELECT row_key,1,'build',1,0,0,0,1,1 FROM pipeline_tick_work");
      db.exec("INSERT INTO pipeline_owner_refs SELECT 'pipelines',row_key,'conversation',row_key,1 FROM pipeline_tick_work");
      db.exec("INSERT INTO history_inputs SELECT 'pipelines',row_key,row_order,'repo-fixture','running','{}' FROM pipeline_tick_work");
      db.exec("INSERT INTO history_attempts(collection,row_key,run,attempt,conversationId,agentPath,historical,startedMs) SELECT 'pipelines',row_key,0,0,row_key,row_key,0,row_order FROM pipeline_tick_work");
      db.exec("INSERT INTO history_rounds SELECT row_key,0,row_key,row_key,row_order,'fixture' FROM pipeline_tick_work");
      db.exec("COMMIT");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { db.close(); }
    console.log(JSON.stringify({store:"provisioning",rows:53299,
      ...measureStartup(root, seed, source, ["pipeline_provision_slot_cache","pipeline_provision_slot_due","pipeline_provision_wait_head"])}));
    console.log(JSON.stringify({store:"state",fixture:{stateRows:100000,taskTextBytes:2048,queueRows:53299,attemptRows:53299,seedBytes:fs.statSync(seed).size},
      ...measureStartup(root, seed, source)}));
  } finally { fs.rmSync(root, {recursive:true,force:true}); }
}, 120_000);


function measureStartup(root: string, seed: string, source: string, selected?: readonly string[]) {
  const declared = indexes(seed);
  const dropped = selected ? declared.filter(index => selected.includes(index.name)) : declared;
  const samples: { completeMs: number; repairedMs: number; maxGap?: number; ticks?: number }[] = [];
  for (let round = 0; round < 3; round++) {
    const times: number[] = [];
    let loop = {};
    for (const repair of [false, true]) {
      const directory = fs.mkdtempSync(path.join(root, "sample-"));
      const file = path.join(directory, "state.sqlite");
      fs.copyFileSync(seed, file);
      if (repair) {
        const db = new Database(file);
        try {
          for (const index of dropped) db.exec(`DROP INDEX "${index.name}"`);
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } finally { db.close(); }
      }
      const child = Bun.spawnSync({cmd:[process.execPath,"-e",source,file],cwd:path.resolve(import.meta.dir,"../../.."),
        env:{...process.env,LLV_STATE_DIR:directory,LLV_VIEWER_CONTROL_URL:"http://127.0.0.1:1"},stdout:"pipe",stderr:"pipe"});
      expect(child.exitCode,child.stderr.toString()).toBe(0);
      const result = JSON.parse(child.stdout.toString()) as {ms:number; maxGap?:number; ticks?:number};
      times.push(result.ms);
      if (repair && result.maxGap !== undefined) {
        loop = {maxGap:result.maxGap,ticks:result.ticks};
        expect(result.ticks).toBeGreaterThan(1);
        expect(result.maxGap).toBeLessThan(1000);
        expect(result.ms).toBeLessThan(30_000);
      }
      expect(indexes(file)).toEqual(declared);
      fs.rmSync(directory, {recursive:true,force:true});
    }
    samples.push({completeMs:times[0]!,repairedMs:times[1]!,...loop});
  }
  return {indexes:dropped.length,samples};
}

test.skipIf(process.env.LLV_INDEX_REPAIR_BENCHMARK !== "1")("companion index repair startup on retained history", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "companion-index-startup-"));
  try {
    const registry = path.join(root, "registry.sqlite");
    const store = new SqliteAgentRegistryStore(registry, {initialSnapshot:normalizeRegistry({version:2,entries:{},receipts:{}}),normalize:normalizeRegistry});
    store.close();
    const db = new Database(registry);
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<53298)
        INSERT INTO registry_rows SELECT 'fixture',printf('row-%06d',i),json_object('text',printf('%02048d',i)),i FROM n`);
      db.exec("INSERT INTO registry_generation_identities SELECT row_key,row_key,row_key FROM registry_rows");
      db.exec("INSERT INTO registry_caller_roots SELECT row_key,'2026-10-19T00:00:00.000Z',row_order FROM registry_rows");
      db.exec("COMMIT");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { db.close(); }
    const registrySource = `import {SqliteAgentRegistryStore} from "./src/lib/agent/sqliteRegistryStore";
      import {normalizeRegistry} from "./src/lib/agent/registry";
      const start=performance.now();
      const store=new SqliteAgentRegistryStore(process.argv[1],{initialSnapshot:normalizeRegistry({version:2,entries:{},receipts:{}}),normalize:normalizeRegistry});
      store.close();console.log(JSON.stringify({ms:performance.now()-start}));`;
    console.log(JSON.stringify({store:"registry",fixture:{rows:53299,textBytes:2048,generationRows:53299,callerRows:53299,seedBytes:fs.statSync(registry).size},
      ...measureStartup(root,registry,registrySource,indexes(registry).filter(index=>/registry_(generation_identities|caller_)/.test(index.name)).map(index=>index.name))}));
    const journal = path.join(root, "journal.sqlite");
    const {SessionHostMetadata} = await import("@/runtime-host/journalSessionMetadata");
    const metadataDb = new Database(journal, {create:true});
    try {
      metadataDb.exec("PRAGMA journal_mode=WAL");
      metadataDb.exec("CREATE TABLE journal_meta(key TEXT PRIMARY KEY,value TEXT)");
      metadataDb.exec("CREATE TABLE entities(kind TEXT,id TEXT,state_json TEXT,checkpoint_seq INTEGER,updated_at INTEGER)");
      new SessionHostMetadata(metadataDb).step();
      metadataDb.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<23999)
        INSERT INTO entities SELECT 'session',printf('session-%06d',i),'{"host":"dead"}',i,i FROM n`);
      metadataDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {metadataDb.close();}
    const journalSource = `import {Database} from "bun:sqlite";
      import {SessionHostMetadata} from "./src/runtime-host/journalSessionMetadata";
      const start=performance.now();const db=new Database(process.argv[1]);
      const metadata=new SessionHostMetadata(db);metadata.start();
      if(!metadata.ready)throw Error("metadata did not reopen ready");
      metadata.close();db.close();console.log(JSON.stringify({ms:performance.now()-start}));`;
    console.log(JSON.stringify({store:"session-metadata",fixture:{rows:24000},...measureStartup(root,journal,journalSource)}));
  } finally {fs.rmSync(root,{recursive:true,force:true});}
},120_000);
