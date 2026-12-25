import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { initializeStateCollections, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { pipelineEvidenceIndexReady } from "@/lib/state/pipelineEvidenceIndex";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { buildPipeline, loadPipelines, loadArchivedPipelines, pipelineDeliveryLookup, pipelineStateCollectionSeeds } from "./store";

function fixture(id: string) {
  return { ...buildPipeline({ id, task: "Retained format upgrade", project: "fixture", repoDir: "/repo",
    stages: [{ id: "build", kind: "run", prompt: "Build", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2026-11-05T00:00:00.000Z" }),
    creationRequest: { key: `original-${id}`, digest: "original" },
    adoptedCreationRequest: { key: `prior-${id}`, digest: "prior" },
    adoptedCreationRequests: [{ key: `adopted-${id}`, digest: "adopted" }],
  };
}
async function isolated(run: (root: string) => void | Promise<void>) {
  const previous = process.env.LLV_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-format-upgrade-"));
  process.env.LLV_STATE_DIR = root;
  try { await run(root); }
  finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
function oldState(root: string) {
  const active = fixture("active"), archive = fixture("archive");
  const opaque = { ...fixture("opaque"), state: "future-state" };
  initializeStateCollections(path.join(root, "state.sqlite"), pipelineStateCollectionSeeds().map((seed, index) => ({
    ...seed, schemaVersion: 5, compatibleSchemaVersions: undefined, loadRecords: () => index === 0 ? [active, opaque] : [archive],
  })));
  const db = new Database(path.join(root, "state.sqlite"));
  try {
    db.exec("UPDATE state_collections SET revision=17,change_floor=3 WHERE collection='pipelines'");
    db.exec("UPDATE state_collections SET revision=9,change_floor=2 WHERE collection='pipelines_archive'");
    db.exec("UPDATE state_rows SET row_revision=(SELECT revision FROM state_collections WHERE collection=state_rows.collection)");
    db.exec("INSERT INTO state_changes(collection,revision,row_key,operation) VALUES ('pipelines',17,'active','upsert'),('pipelines_archive',9,'archive','upsert')");
    db.query("INSERT INTO state_imports(collection,source_name,source_sha256,source_bytes,row_count,row_digest,release,imported_at,mirror_sha256,mirror_revision,reconciled_sha256) VALUES ('pipelines',?,?,?,?,?,?,?,?,?,?)")
      .run("pipelines.json", "a".repeat(64), 123, 2, "b".repeat(64), "old-release", "2026-11-01T00:00:00.000Z", "c".repeat(64), 17, "d".repeat(64));
  } finally { db.close(); }
  fs.writeFileSync(path.join(root, "pipelines.json"), "stale invalid JSON must stay unread");
  fs.writeFileSync(path.join(root, "pipelines-archive.json"), "stale invalid archive must stay unread");
}
function snapshot(root: string) {
  const db = new Database(path.join(root, "state.sqlite"), { readonly: true });
  try { return {
    markers: db.query<{ collection: string; schema_version: number }, []>("SELECT collection,schema_version FROM state_collections ORDER BY collection").all(),
    metadata: db.query("SELECT collection,revision,change_floor,migration_id,imported_at FROM state_collections ORDER BY collection").all(),
    rows: db.query("SELECT * FROM state_rows ORDER BY collection,row_key").all(),
    changes: db.query("SELECT * FROM state_changes ORDER BY collection,revision,row_key").all(),
    imports: db.query("SELECT * FROM state_imports ORDER BY collection").all(),
    leases: db.query("SELECT * FROM state_leases ORDER BY collection").all(),
    receipts: db.query("SELECT * FROM pipeline_request_receipts ORDER BY collection,row_key,request_key").all(),
    controller: db.query("SELECT * FROM pipeline_controller_work").all().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    scheduling: db.query("SELECT * FROM pipeline_tick_work").all().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  }; } finally { db.close(); }
}

test("format five upgrades both authoritative collections without rewriting data or replay evidence", async () => isolated(root => {
  oldState(root);
  const before = snapshot(root);
  expect(loadPipelines().map(p => p.id)).toEqual(["active"]);
  expect(loadArchivedPipelines().map(p => p.id)).toEqual(["archive"]);
  const after = snapshot(root);
  expect(after.markers).toEqual([{ collection: "pipelines", schema_version: 6 }, { collection: "pipelines_archive", schema_version: 6 }]);
  expect({ ...after, markers: before.markers }).toEqual(before);
  for (const id of ["active", "archive"]) for (const prefix of ["original", "prior", "adopted"]) {
    expect(pipelineDeliveryLookup({ requestKey: `${prefix}-${id}` })?.id).toBe(id);
  }
  expect(fs.readFileSync(path.join(root, "pipelines.json"), "utf8")).toBe("stale invalid JSON must stay unread");
  initializeStateCollections(path.join(root, "state.sqlite"), pipelineStateCollectionSeeds());
  expect(snapshot(root)).toEqual(after);
}));


test.each(["mixed", "missing", "future", "migration"] as const)("format upgrade refuses %s metadata without changing retained evidence", async kind => isolated(root => {
  oldState(root);
  const db = new Database(path.join(root, "state.sqlite"));
  try {
    if (kind === "mixed") db.exec("UPDATE state_collections SET schema_version=6 WHERE collection='pipelines_archive'");
    if (kind === "missing") db.exec("DELETE FROM state_collections WHERE collection='pipelines_archive'");
    if (kind === "future") db.exec("UPDATE state_collections SET schema_version=7");
    if (kind === "migration") db.exec("UPDATE state_collections SET migration_id='unknown' WHERE collection='pipelines'");
  } finally { db.close(); }
  const before = snapshot(root);
  expect(loadPipelines).toThrow(kind === "mixed" ? "mixed collection versions" : kind === "missing" ? "both retained collections"
    : kind === "future" ? "unsupported pipelines SQLite schema: 7" : "unknown migration identity");
  expect(snapshot(root)).toEqual(before);
}));

test("format upgrade refuses a mismatched receipt schema without repairing or relabeling it", async () => isolated(root => {
  oldState(root);
  const db = new Database(path.join(root, "state.sqlite"));
  try { db.exec("DROP INDEX pipeline_request_receipt_key; CREATE INDEX pipeline_request_receipt_key ON pipeline_request_receipts(collection,row_key)"); }
  finally { db.close(); }
  const before = snapshot(root);
  expect(loadPipelines).toThrow("verified pipeline_request_receipt_key schema");
  expect(snapshot(root)).toEqual(before);
}));

test("a fault during the joint marker update rolls back backfill and both markers, then retry succeeds", async () => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite"), db = new Database(filename);
  try {
    db.exec("DELETE FROM pipeline_request_receipts WHERE request_key='adopted-active'");
    db.exec("CREATE TRIGGER reject_archive_format BEFORE UPDATE OF schema_version ON state_collections WHEN NEW.collection='pipelines_archive' AND NEW.schema_version=6 BEGIN SELECT RAISE(ABORT, 'fixture marker fault'); END");
  } finally { db.close(); }
  const before = snapshot(root);
  expect(loadPipelines).toThrow("fixture marker fault");
  expect(snapshot(root)).toEqual(before);
  const original = fs.readFileSync(filename + ".pre-format-six");
  const repair = new Database(filename);
  try { repair.exec("DROP TRIGGER reject_archive_format"); } finally { repair.close(); }
  expect(loadPipelines().map(p => p.id)).toEqual(["active"]);
  expect(snapshot(root).markers.every(marker => marker.schema_version === 6)).toBe(true);
  expect(pipelineDeliveryLookup({ requestKey: "adopted-active" })?.id).toBe("active");
  expect(snapshot(root).rows).toEqual(before.rows);
  expect(snapshot(root).metadata).toEqual(before.metadata);
  expect(fs.readFileSync(filename + ".pre-format-six")).toEqual(original);
  const restored = path.join(root, "restore");
  fs.mkdirSync(restored);
  fs.copyFileSync(filename + ".pre-format-six", path.join(restored, "state.sqlite"));
  expect(snapshot(restored)).toEqual(before);
}));

test.each(["non-owner", "after-marks"] as const)("format upgrade retains all evidence when startup authority is lost: %s", async mode => isolated(root => {
  oldState(root);
  const db = new Database(path.join(root, "state.sqlite"));
  try { db.exec("DELETE FROM pipeline_request_receipts WHERE request_key='adopted-active'"); } finally { db.close(); }
  const before = snapshot(root);
  const result = spawnSync(process.execPath, ["-e", `
    import { mock } from "bun:test";
    const mode = ${JSON.stringify(mode)};
    const ownership = await import("./src/lib/stateOwnership.ts");
    const check = ownership.assertStateStartupMutation;
    let publicationChecks = 0;
    mock.module("./src/lib/stateOwnership.ts", () => ({ ...ownership,
      assertStateStartupMutation: (directory, step) => {
        if (mode === "non-owner" && step === "pipeline format six migration"
          || mode === "after-marks" && step === "pipeline format six publication" && ++publicationChecks === 2) {
          throw new ownership.StateStartupMutationRefused(step, directory, {});
        }
        return check(directory, step);
      },
    }));
    const store = await import("./src/lib/pipelines/store.ts");
    try { store.loadPipelines(); process.exit(2); }
    catch (error) { if (!String(error).includes("pipeline format six")) throw error; }
  `], { cwd: process.cwd(), env: process.env, encoding: "utf8", timeout: 20_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(snapshot(root)).toEqual(before);
}));

test("a live or unidentified collection writer holds the format transition until its lease is released", async () => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite"), owner = captureProcessIdentity(process.pid);
  const db = new Database(filename);
  try {
    db.exec("DROP INDEX pipeline_repository_resolver_capacity");
    db.query("INSERT INTO state_leases(collection,owner_token,owner_pid,owner_start_identity,acquired_at) VALUES ('pipelines','live-fixture',?,?,?)")
      .run(owner.pid, owner.startIdentity, Date.now());
  } finally { db.close(); }
  const before = snapshot(root);
  expect(loadPipelines).toThrow(/collection writer|state migration is busy/);
  expect(snapshot(root)).toEqual(before);
  expect(fs.existsSync(filename + ".pre-format-six")).toBe(false);
  const unknown = new Database(filename);
  try { unknown.exec("UPDATE state_leases SET owner_start_identity=NULL WHERE owner_token='live-fixture'"); } finally { unknown.close(); }
  const uncertain = snapshot(root);
  expect(loadPipelines).toThrow(/collection writer|state migration is busy/);
  expect(snapshot(root)).toEqual(uncertain);
  const release = new Database(filename);
  try { release.exec("DELETE FROM state_leases WHERE owner_token='live-fixture'"); } finally { release.close(); }
  expect(loadPipelines().map(p => p.id)).toEqual(["active"]);
}));

test.skipIf(process.platform !== "linux")("a proven reused PID lease stays byte-for-byte during the format transition", async () => isolated(root => {
  oldState(root);
  const owner = captureProcessIdentity(process.pid);
  expect(owner.startIdentity).not.toBeNull();
  const db = new Database(path.join(root, "state.sqlite"));
  try { db.query("INSERT INTO state_leases(collection,owner_token,owner_pid,owner_start_identity,acquired_at) VALUES ('pipelines','prior-fixture',?,?,?)")
    .run(owner.pid, `${owner.startIdentity}-previous`, Date.now()); } finally { db.close(); }
  const before = snapshot(root);
  expect(loadPipelines().map(p => p.id)).toEqual(["active"]);
  const after = snapshot(root);
  expect(after.markers.every(marker => marker.schema_version === 6)).toBe(true);
  expect({ ...after, markers: before.markers }).toEqual(before);
}));

test.each(["backup", "future"])("refuses %s before installing missing schema through another collection", async mode => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite");
  const db = new Database(filename);
  try {
    db.exec("DROP INDEX pipeline_repository_resolver_capacity");
    if (mode === "future") db.exec("UPDATE state_collections SET schema_version=7");
    else fs.mkdirSync(filename + ".pre-format-six");
    const schema = () => db.query("SELECT name,sql FROM sqlite_master ORDER BY name").all();
    const before = snapshot(root), objects = schema();
    expect(() => initializeStateCollections(filename, [{ collection: "other", schemaVersion: 1,
      migrationId: "other", key: String, loadRecords: () => [] }])).toThrow(mode === "future" ? /unsupported pipelines/ : /invalid pipeline format five backup/);
    expect(schema()).toEqual(objects);
    expect(snapshot(root)).toEqual(before);
  } finally { db.close(); }
}));

test("a strict five writer held across a child upgrade cannot erase the new receipt", async () => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite");
  const strict = () => new SqliteStateCollection<{ id: string }>(filename, {
    collection: "pipelines", schemaVersion: 5, busyMessage: "busy", key: row => row.id,
    decode: value => value as { id: string }, clone: row => structuredClone(row),
  });
  const held = strict(), stale = held.snapshot();
  const result = spawnSync(process.execPath, ["-e", `
    import { loadPipelines, savePipelines } from "./src/lib/pipelines/store.ts";
    const rows = loadPipelines();
    rows[0].adoptedCreationRequests.push({ key: "after-cutover", digest: "new" });
    savePipelines(rows);
  `], { env: process.env, encoding: "utf8", timeout: 20000 });
  expect(result.status, result.stderr).toBe(0);
  const after = snapshot(root);
  expect(after.receipts).toContainEqual(expect.objectContaining({ request_key: "after-cutover" }));
  expect(strict).toThrow("unsupported pipelines SQLite schema: 6");
  expect(() => held.replaceSync(stale)).toThrow("unsupported pipelines SQLite schema: 6");
  expect(snapshot(root)).toEqual(after);
}));

test("a stale reimport decision still upgrades retained rows in place", async () => isolated(root => {
  oldState(root);
  const before = snapshot(root);
  initializeStateCollections(path.join(root, "state.sqlite"), pipelineStateCollectionSeeds(), { reimportExisting: true });
  const after = snapshot(root);
  expect(after.markers.map(marker => marker.schema_version)).toEqual([6, 6]);
  expect({ ...after, markers: before.markers }).toEqual(before);
}));

test.each(["changed", "extra", "missing"])("refuses a healthy five backup with %s rows before schema repair", async mode => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite");
  const db = new Database(filename);
  try {
    db.exec("DROP INDEX pipeline_repository_resolver_capacity");
    db.query("VACUUM INTO ?").run(filename + ".pre-format-six");
    const backup = new Database(filename + ".pre-format-six");
    try {
      if (mode === "changed") backup.exec("UPDATE state_rows SET value_json=json_set(value_json,'$.future',1) WHERE row_key='opaque'");
      if (mode === "extra") backup.exec("INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active) VALUES ('pipelines_archive','later','{}',1,1,0)");
      if (mode === "missing") backup.exec("DELETE FROM state_rows WHERE row_key='archive'");
    } finally { backup.close(); }
    const before = snapshot(root);
    expect(loadPipelines).toThrow(/pipeline format five backup/);
    expect(snapshot(root)).toEqual(before);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name='pipeline_repository_resolver_capacity'").get()).toBeNull();
  } finally { db.close(); }
}));

// Kill the process without unwinding the startup transaction or file cleanup.
// Each restart uses the production entry to check the pair and repair receipts.
test.each(["backup", "file-sync", "directory-sync", "schema", "migration", "receipts", "markers", "commit"])(
  "restart after a process dies at %s preserves both collections", async point => isolated(root => {
    oldState(root);
    const filename = path.join(root, "state.sqlite");
    const db = new Database(filename);
    try {
      db.exec("DROP INDEX pipeline_repository_resolver_capacity");
      db.exec("DELETE FROM pipeline_request_receipts WHERE request_key='adopted-active'");
    } finally { db.close(); }
    const before = snapshot(root);
    const start = `
      const store = await import("./src/lib/pipelines/store.ts");
      const state = await import("./src/lib/state/sqliteStateStore.ts");
      state.initializeStateCollections(process.env.LLV_STATE_DIR + "/state.sqlite", store.pipelineStateCollectionSeeds());
    `;
    const crash = spawnSync(process.execPath, ["-e", `
      import { mock } from "bun:test";
      const stop = point => { if (point === ${JSON.stringify(point)}) process.kill(process.pid, "SIGKILL"); };
      const ownership = await import("./src/lib/stateOwnership.ts");
      const check = ownership.assertStateStartupMutation;
      let published = false;
      mock.module("./src/lib/stateOwnership.ts", () => ({ ...ownership,
        assertStateStartupMutation: (directory, step) => {
          check(directory, step);
          if (step === "pipeline format six backup") stop("backup");
          if (step === "state database schema publication") stop("schema");
          if (step === "pipeline format six migration") stop("migration");
          if (step === "pipeline format six publication") {
            stop(published ? "markers" : "receipts");
            published = true;
          }
        },
      }));
      const durable = await import("./src/lib/state/durableJson.ts");
      const flush = durable.fsyncPath;
      mock.module("./src/lib/state/durableJson.ts", () => ({ ...durable,
        fsyncPath: file => {
          flush(file);
          if (file.endsWith(".pre-format-six.partial")) stop("file-sync");
          if (file === process.env.LLV_STATE_DIR) stop("directory-sync");
        },
      }));
      ${start}
      stop("commit");
    `], { encoding: "utf8", timeout: 20_000 });
    expect(crash.error).toBeUndefined();
    expect(crash.signal, crash.stderr).toBe("SIGKILL");
    const interrupted = snapshot(root);
    const committed = point === "commit";
    expect(interrupted.markers.map(m => m.schema_version)).toEqual(committed ? [6, 6] : [5, 5]);
    if (!committed) expect(interrupted).toEqual(before);
    const restart = spawnSync(process.execPath, ["-e", start], { encoding: "utf8", timeout: 20_000 });
    expect(restart.status, restart.stderr).toBe(0);
    const after = snapshot(root);
    expect(after.markers.map(m => m.schema_version)).toEqual([6, 6]);
    expect(after.receipts).toHaveLength(before.receipts.length + 1);
    expect(after.receipts).toContainEqual(expect.objectContaining({ request_key: "adopted-active" }));
    expect({ ...after, markers: before.markers, receipts: before.receipts }).toEqual(before);
    expect(fs.existsSync(filename + ".pre-format-six.partial")).toBe(false);
    const restore = path.join(root, "restore");
    fs.mkdirSync(restore);
    fs.copyFileSync(filename + ".pre-format-six", path.join(restore, "state.sqlite"));
    expect(snapshot(restore)).toEqual(before);
  }),
);

test("strict five startup and direct open both refuse six before a missing index can be installed", async () => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite");
  initializeStateCollections(filename, pipelineStateCollectionSeeds());
  const db = new Database(filename);
  try {
    db.exec("DROP INDEX pipeline_repository_resolver_capacity");
    const version = () => db.query("PRAGMA data_version").get();
    const before = version();
    const strict = pipelineStateCollectionSeeds().map(seed => ({ ...seed, schemaVersion: 5, compatibleSchemaVersions: undefined }));
    expect(() => initializeStateCollections(filename, strict, { reimportExisting: true })).toThrow("unsupported pipelines SQLite schema: 6");
    expect(() => new SqliteStateCollection(filename, { collection: "pipelines", schemaVersion: 5,
      key: String, busyMessage: "busy", decode: String, clone: String })).toThrow("unsupported pipelines SQLite schema: 6");
    expect(version()).toEqual(before);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name='pipeline_repository_resolver_capacity'").get()).toBeNull();
  } finally { db.close(); }
}));

test("thousands of retained and opaque records survive promotion and offline restore byte for byte", async () => isolated(root => {
  const filename = path.join(root, "state.sqlite");
  const count = 2_500;
  initializeStateCollections(filename, pipelineStateCollectionSeeds().map(seed => ({
    ...seed, schemaVersion: 5, compatibleSchemaVersions: undefined,
    loadRecords: () => Array.from({ length: count }, (_, n) => {
      const row = fixture(seed.collection + "-" + n);
      return n % 2 ? row : { ...row, state: "future-state", future: [n, null, "Ω"] };
    }),
  })));
  const rows = (file: string) => {
    const db = new Database(file, { readonly: true });
    try {
      return db.query("SELECT * FROM state_rows ORDER BY collection,row_key").all();
    } finally { db.close(); }
  };
  const before = rows(filename);
  expect(before).toHaveLength(2 * count);
  initializeStateCollections(filename, pipelineStateCollectionSeeds(), { reimportExisting: true });
  const after = rows(filename);
  expect(after).toHaveLength(before.length);
  expect(after).toEqual(before);
  const restored = path.join(root, "restored.sqlite");
  fs.copyFileSync(filename + ".pre-format-six", restored);
  expect(rows(restored)).toEqual(before);
  const strict = pipelineStateCollectionSeeds().map(seed => ({ ...seed, schemaVersion: 5, compatibleSchemaVersions: undefined,
    loadRecords: () => { throw new Error("restore must use the snapshot"); } }));
  initializeStateCollections(restored, strict);
  expect(rows(restored)).toEqual(before);
}));

test("six rejects legacy schema replacement and cascading collection deletion inside SQLite", async () => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite");
  initializeStateCollections(filename, pipelineStateCollectionSeeds());
  const before = snapshot(root);
  const db = new Database(filename);
  try {
    db.exec("PRAGMA foreign_keys=ON");
    for (const name of ["pipelines", "pipelines_archive"]) {
      expect(() => db.query("DELETE FROM state_collections WHERE collection=?").run(name)).toThrow("unsupported pipelines SQLite schema: 6");
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DROP TABLE pipeline_ref_inputs; CREATE TABLE pipeline_ref_inputs(row_key TEXT PRIMARY KEY, value_json BLOB NOT NULL)");
      expect(() => db.exec("INSERT OR IGNORE INTO pipeline_evidence_clock VALUES (1,0)")).toThrow("unsupported pipelines SQLite schema: 6");
    } finally { db.exec("ROLLBACK"); }
    // The released installer reuses the reference table and seeds the
    // clock before replacing its three triggers in the same transaction.
    expect(() => db.exec("INSERT OR IGNORE INTO pipeline_evidence_clock VALUES (1,0)")).toThrow("unsupported pipelines SQLite schema: 6");
    db.exec("DROP TRIGGER pipeline_evidence_insert");
    initializeStateCollections(filename, pipelineStateCollectionSeeds());
    expect(pipelineEvidenceIndexReady(db)).toBe(true);
    expect(() => db.exec("INSERT OR IGNORE INTO pipeline_evidence_clock VALUES (1,0)")).toThrow("unsupported pipelines SQLite schema: 6");
  } finally { db.close(); }
  expect(snapshot(root)).toEqual(before);
}));

test("an idle pre-bridge client cannot acquire a pipeline lease after promotion", async () => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite");
  const held = new Database(filename);
  try {
    held.exec("PRAGMA synchronous=FULL");
    const lease = held.query("INSERT INTO state_leases VALUES (?, 'old-writer', 1, NULL, 0)");
    initializeStateCollections(filename, pipelineStateCollectionSeeds());
    const before = snapshot(root), version = held.query("PRAGMA data_version").get();
    for (const collection of ["pipelines", "pipelines_archive"]) {
      expect(() => lease.run(collection)).toThrow("unsupported pipelines SQLite schema: 6");
      expect(held.query("PRAGMA data_version").get()).toEqual(version);
      expect(snapshot(root)).toEqual(before);
    }
    held.exec("PRAGMA synchronous=NORMAL");
    expect(lease.run("pipelines").changes).toBe(1);
  } finally { held.close(); }
}));

test("a hard-linked backup fails closed on every attempt and an independent restore survives checkpoint", async () => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite"), backup = filename + ".pre-format-six";
  const db = new Database(filename);
  try {
    const before = snapshot(root);
    fs.linkSync(filename, backup);
    for (let i = 0; i < 2; i++) {
      expect(() => initializeStateCollections(filename, pipelineStateCollectionSeeds())).toThrow("independent snapshot");
      expect(snapshot(root)).toEqual(before);
    }
    fs.unlinkSync(backup);
    initializeStateCollections(filename, pipelineStateCollectionSeeds());
    expect(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
    expect(snapshot(root).markers.map(m => m.schema_version)).toEqual([6, 6]);
    const restore = path.join(root, "restored");
    fs.mkdirSync(restore);
    fs.copyFileSync(backup, path.join(restore, "state.sqlite"));
    expect(snapshot(restore)).toEqual(before);
  } finally { db.close(); }
}));

test.each([
  ["flow", "UPDATE state_rows SET value_json='{}', row_revision=2 WHERE collection='flows'"],
  ["missing flow", "DELETE FROM state_rows WHERE collection='flows'"],
  ["row field", "UPDATE state_rows SET task_due_ms=7000 WHERE row_key='active'"],
  ["change floor", "UPDATE state_collections SET change_floor=4 WHERE collection='pipelines'"],
  ["revision", "UPDATE state_collections SET revision=18 WHERE collection='pipelines'"],
  ["delete history", "INSERT INTO state_changes VALUES ('pipelines',17,'removed','delete')"],
  ["import", "UPDATE state_imports SET mirror_revision=16"],
  ["unknown table", "UPDATE other_history SET stamp=9007199254740993"],
])("a divergent %s refuses restore before schema repair", async (_kind, change) => isolated(root => {
  // The flow must predate the retained pair. A subsequent flow initializer
  // would itself complete the upgrade before this simulated interruption.
  const filename = path.join(root, "state.sqlite");
  initializeStateCollections(filename, [{ collection: "flows", schemaVersion: 3, migrationId: "flows-json-v1",
    loadRecords: () => [{ id: "flow" }], key: () => "flow" }]);
  oldState(root);
  const db = new Database(filename);
  try {
    db.exec("CREATE TABLE other_history(stamp INTEGER); INSERT INTO other_history VALUES(9007199254740992)");
    db.exec("DROP INDEX pipeline_repository_resolver_capacity");
    db.query("VACUUM INTO ?").run(filename + ".pre-format-six");
    db.exec(change!);
    const before = snapshot(root);
    expect(() => initializeStateCollections(filename, pipelineStateCollectionSeeds())).toThrow(/pipeline format five backup/);
    expect(snapshot(root)).toEqual(before);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name='pipeline_repository_resolver_capacity'").get()).toBeNull();
  } finally { db.close(); }
}));

test.each(["repair", "ready"])("flows first completes the retained upgrade across separate starts with %s schema", async mode => isolated(root => {
  oldState(root);
  const filename = path.join(root, "state.sqlite");
  const before = snapshot(root);
  if (mode === "repair") {
    const db = new Database(filename);
    try { db.exec("DROP TRIGGER pipeline_require_six_installer"); } finally { db.close(); }
  }
  const start = (source: string) => {
    const child = spawnSync(process.execPath, ["-e", source], { encoding: "utf8", timeout: 20_000 });
    expect(child.status, child.stderr).toBe(0);
  };
  start('import {loadFlows} from "./src/lib/flows/store"; loadFlows()');
  for (let i = 0; i < 2; i++) {
    start('import {initializeHotStateStoresAtStartup} from "./src/lib/viewerInstrumentation"; await initializeHotStateStoresAtStartup()');
    const after = snapshot(root);
    expect(after.markers.filter(m => m.collection.startsWith("pipelines")).map(m => m.schema_version)).toEqual([6, 6]);
    expect(after.markers).toContainEqual({ collection: "flows", schema_version: 3 });
    expect(after.rows).toEqual(expect.arrayContaining(before.rows));
    expect(after.receipts).toEqual(before.receipts);
  }
  const restored = path.join(root, "restore");
  fs.mkdirSync(restored);
  fs.copyFileSync(filename + ".pre-format-six", path.join(restored, "state.sqlite"));
  expect(snapshot(restored)).toEqual(before);
}), 60_000);
