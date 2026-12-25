import { loopProgressProbe } from "@/lib/agent/registryLockHolderFixture";
import { Database } from "bun:sqlite";
import type { Subprocess } from "bun";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, test, spyOn } from "bun:test";

import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { readReaperReport } from "@/lib/reaperRuntime";

import { SqliteHandoffQueueStore } from "@/lib/runtime/handoffQueueStore";
import { loadTasks } from "@/lib/tasks/store";
import { checkStateDatabasesBeforeStores } from "@/lib/viewerInstrumentation";

import {
  backupsDue,
  backupDatabase,
  SchemaRecoveryError,
  checkDatabaseAtActivation,
  checkStateDatabasesAtActivation,
  checkpointHotStateRollbackMirrorsInWorker,
  databasesWithoutFreshCopy,
  DeploymentCopyRefusal,
  ensureDeploymentCopiesInWorker,
  ensureFreshCopies,
  FRESH_COPY_MAX_AGE_MS,
  freshCopyFailure,
  LARGE_STORES,
  listBackups,
  pruneBackups,
  raiseStorageIncidentCard,
  readStorageIncidents,
  reportBackupIntervalMode,
  runBackupPass,
  runBackupPassInWorker,
  removeDeadStateFiles,
  startStateDurability,
  STORAGE_INCIDENTS_FILE,
  storageIncidentTaskText,
  stateDatabases,
  sweepStaleTempFiles,
  type BackupIntervalMode,
  type StateDatabase,
  type StorageIncident,
} from "./durability";
import { BACKUP_SETTINGS_FILE, OFFSITE_COPY_CLOCK_SKEW_MS, OFFSITE_COPY_MAX_AGE_MS, readLargeStoreBackupInterval } from "./backupInterval";
import { readJsonCache, writeJsonDurably } from "./durableJson";
import { HOT_STATE_RELEASE_REVISION_ENV, publishHotStateAuthority } from "./hotStateAuthority";
import { legacyRollbackMirrorBudget } from "./checkpointRollbackMirrors";

/* #1870 slice 10 (docs/design/state-sqlite-migration.md §7). Every case runs in
   an mkdtemp state directory; the damaged database is a copy made here, never
   the live one. */

const saved = process.env.LLV_STATE_DIR;
const sandboxes: string[] = [];
const CHILD = path.join(import.meta.dir, "durability.sqliteChild.ts");
const HOUR = 60 * 60_000;
/** A writer's temp-name nonce, in the shape `crypto.randomUUID()` gives. */
const NONCE = ["0f8fad5b", "d9cb", "469f", "a165", "70867728950e"].join("-");

afterEach(() => {
  if (saved === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = saved;
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
});

function sandbox(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-durability-"));
  sandboxes.push(directory);
  process.env.LLV_STATE_DIR = directory;
  return directory;
}

test.each(["missing", "stale"] as const)("checkpoint worker refuses a %s fence before opening SQLite", (fault) => {
  const directory = sandbox();
  const revision = "6".repeat(40);
  const targetFile = path.join(directory, "viewer-release.json");
  writeJsonDurably(targetFile, { revision, endpoint: "http://127.0.0.1:1" });
  const { epoch } = publishHotStateAuthority(directory, "fencing", revision);
  publishHotStateAuthority(directory, "fencing", revision);
  const child = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../stateBackup.worker.ts")], {
    env: { ...process.env, LLV_VIEWER_DEPLOY_TARGET: targetFile, [HOT_STATE_RELEASE_REVISION_ENV]: revision },
    stdin: Buffer.from(JSON.stringify({
      stateDirectory: directory, operation: "checkpoint", lastRevisions: [],
      ...(fault === "stale" ? { fence: { epoch, releaseRevision: revision } } : {}),
    })),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual({
    outcomes: [],
    checkpointFailure: fault === "stale" ? "hot-state fence changed during rollback checkpoint"
      : "rollback checkpoint worker requires a hot-state fence",
  });
  expect(fs.existsSync(path.join(directory, "state.sqlite"))).toBe(false);
});

test("the legacy allowance counts nested mirrors and grows with the SQLite source", async () => {
  const directory = sandbox();
  const mib = 1024 ** 2;
  const file = (name: string, size: number) => {
    const filename = path.join(directory, name);
    fs.writeFileSync(filename, "");
    fs.truncateSync(filename, size);
  };
  file("pipelines-archive.json", 138 * mib);
  file("board.json", 18 * mib);
  file("lifecycle-journal.json", 14 * mib);
  expect(await legacyRollbackMirrorBudget(directory)).toEqual({ priorBytes: 32 * mib, timeoutMs: 34_000 });
  const nested = path.join(directory, "bridge-channels", "channel.json");
  fs.mkdirSync(path.dirname(nested));
  fs.writeFileSync(nested, "");
  fs.truncateSync(nested, 128 * mib);
  expect(await legacyRollbackMirrorBudget(directory)).toEqual({ priorBytes: 160 * mib, timeoutMs: 50_000 });
  file("state.sqlite", 48 * mib);
  file("state.sqlite-wal", 8 * mib);
  expect(await legacyRollbackMirrorBudget(directory)).toEqual({ priorBytes: 160 * mib, timeoutMs: 50_000 });
});

test.each(["legacy", "core", "absolute deadline"] as const)("the checkpoint worker obeys its %s copy allowance", async mode => {
  const directory = sandbox();
  const request = publishHotStateAuthority(directory, "fencing", "6".repeat(40));
  const workerPath = path.join(directory, "fixture-checkpoint.ts");
  const step = mode === "core" ? "pipelines_archive" : "legacy-mirrors";
  fs.writeFileSync(workerPath, `
    await Bun.stdin.text();
    process.stderr.write("[checkpoint-step] ${step}\\n");
    await Bun.sleep(2300);
    console.log(JSON.stringify({ outcomes: [], checkpoint: { flows: 1, pipelines: 2, pipelinesArchive: 3, workflows: 4 } }));
  `);
  const checkpoint = checkpointHotStateRollbackMirrorsInWorker(directory, request, {
    timeoutMs: 2_000,
    workerDeadline: performance.now() + (mode === "absolute deadline" ? 2_100 : 8_000),
    mirrorSizes: { pipelines_archive: 138 * 1024 ** 2 },
    legacy: { priorBytes: 32 * 1024 ** 2, timeoutMs: 5_000 },
    launch: { executable: process.execPath, workerPath },
  });
  if (mode === "legacy") {
    expect(await checkpoint).toEqual({ flows: 1, pipelines: 2, pipelinesArchive: 3, workflows: 4 });
  } else {
    await expect(checkpoint).rejects.toThrow(new RegExp(`collection=${step} elapsed=\\d+ms prior-bytes=${mode === "core" ? 138 * 1024 ** 2 : 32 * 1024 ** 2} outcome=timeout`));
  }
}, 15_000);

/** Write tasks through the production store in a child, which exits and
    leaves no connection behind in this process. */
function seedTasks(directory: string, ids: string[]): string[] {
  const child = Bun.spawnSync([process.execPath, CHILD, path.join(directory, "tasks.json"), ...ids], {
    env: { ...process.env, LLV_STATE_DIR: directory },
    stderr: "pipe",
  });
  if (child.exitCode !== 0) throw new Error(`seed child failed: ${child.stderr.toString()}`);
  return JSON.parse(child.stdout.toString()) as string[];
}

function readTaskIds(directory: string): string[] {
  const child = Bun.spawnSync([process.execPath, CHILD, "--read", path.join(directory, "tasks.json")], {
    env: { ...process.env, LLV_STATE_DIR: directory },
    stderr: "pipe",
  });
  if (child.exitCode !== 0) throw new Error(`read child failed: ${child.stderr.toString()}`);
  return JSON.parse(child.stdout.toString()) as string[];
}

function checkpoint(filename: string): void {
  const db = new Database(filename);
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
}

/** Overwrite bytes in the copy the test owns. */
function overwrite(filename: string, offset: number, bytes: Buffer): void {
  const descriptor = fs.openSync(filename, "r+");
  try { fs.writeSync(descriptor, bytes, 0, bytes.length, offset); } finally { fs.closeSync(descriptor); }
}

function stateDatabase(directory: string): StateDatabase {
  const found = stateDatabases(directory).find((database) => database.name === "state.sqlite");
  if (!found) throw new Error("state.sqlite is not a durable database");
  return found;
}

function backupDirectory(directory: string): string {
  return path.join(directory, "backups", "sqlite");
}

test("a corrupted state database is restored from the newest good backup and raises an incident", () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  expect(seedTasks(directory, ["older"])).toEqual(["older"]);
  const first = backupDatabase(database, { backupDirectory: backupDirectory(directory), now: new Date("2026-09-19T10:00:00Z") });
  expect(first.state).toBe("taken");
  seedTasks(directory, ["older", "newer"]);
  const second = backupDatabase(database, { backupDirectory: backupDirectory(directory), now: new Date("2026-09-19T16:00:00Z") });
  expect(second.state).toBe("taken");
  seedTasks(directory, ["older", "newer", "lost"]);
  checkpoint(database.filename);
  /* The newest backup is itself damaged: the fallback skips it. */
  if (second.state !== "taken") throw new Error("unreachable");
  overwrite(second.file, 0, Buffer.alloc(100, 0x41));
  const third = backupDatabase(database, { backupDirectory: backupDirectory(directory), now: new Date("2026-09-19T22:00:00Z") });
  expect(third.state).toBe("taken");
  if (third.state !== "taken") throw new Error("unreachable");
  overwrite(third.file, 0, Buffer.alloc(100, 0x41));
  /* Now damage the live copy: a page in the middle of the file. */
  const size = fs.statSync(database.filename).size;
  overwrite(database.filename, 4096, Buffer.alloc(Math.min(8192, size - 4096), 0xff));

  const incidents = checkStateDatabasesAtActivation(directory, { now: new Date("2026-09-19T22:30:00Z") });

  expect(incidents).toHaveLength(1);
  const [incident] = incidents;
  expect(incident).toMatchObject({ kind: "database-restored", database: "state.sqlite" });
  /* The two damaged backups were refused; the one before them won. */
  if (first.state !== "taken") throw new Error("unreachable");
  expect(incident?.backup).toBe(path.basename(first.file));
  expect(incident?.backupAt).toBe("2026-09-19T10:00:00.000Z");
  expect(incident?.message).toContain("2026-09-19T10:00:00.000Z");
  /* The damaged files are kept, never deleted. */
  expect(incident?.corruptFiles.length).toBeGreaterThan(0);
  for (const kept of incident?.corruptFiles ?? []) expect(fs.existsSync(path.join(directory, kept))).toBe(true);
  expect(fs.existsSync(`${database.filename}.restoring`)).toBe(false);
  /* The store serves the backup's rows. */
  expect(readTaskIds(directory)).toEqual(["older"]);
  /* The incident is durable, for the files route in another process. */
  expect(readStorageIncidents(directory, { now: new Date("2026-09-19T22:31:00Z") })).toEqual([incident!]);
});

test("a database whose header is not SQLite and has no readable backup starts fresh and serves an empty store", () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  seedTasks(directory, ["gone"]);
  checkpoint(database.filename);
  fs.writeFileSync(database.filename, Buffer.alloc(fs.statSync(database.filename).size, 0));

  const incidents = checkStateDatabasesAtActivation(directory, { now: new Date("2026-09-19T11:00:00Z") });

  expect(incidents).toHaveLength(1);
  expect(incidents[0]).toMatchObject({ kind: "database-fresh", database: "state.sqlite", backup: null });
  expect(fs.existsSync(database.filename)).toBe(false);
  /* The task store answers an empty board instead of an error. */
  expect(readTaskIds(directory)).toEqual([]);
  /* And writes again. */
  expect(seedTasks(directory, ["after"])).toEqual(["after"]);
});

test("a healthy or absent database is left alone", () => {
  const directory = sandbox();
  expect(checkStateDatabasesAtActivation(directory)).toEqual([]);
  seedTasks(directory, ["kept"]);
  const before = fs.readdirSync(directory).sort();
  expect(checkStateDatabasesAtActivation(directory)).toEqual([]);
  expect(fs.readdirSync(directory).sort()).toEqual(before);
  expect(readTaskIds(directory)).toEqual(["kept"]);
});

test("agent registry quick_check leaves logical index damage for backup integrity validation", () => {
  const directory = sandbox();
  const registry = stateDatabases(directory).find((database) => database.name === "agent-registry.sqlite");
  if (!registry) throw new Error("agent-registry.sqlite is not a durable database");
  expect(registry.check).toBe("integrity_check");
  expect(registry.activationCheck).toBe("quick_check");

  const healthy = new Database(registry.filename, { create: true });
  healthy.exec("CREATE TABLE registry_meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE retained(value TEXT); CREATE INDEX retained_value ON retained(value)");
  healthy.query("INSERT INTO registry_meta VALUES (?, ?)").run("revision", "1");
  healthy.query("INSERT INTO retained VALUES (?)").run("indexed-key");
  const page = Number(healthy.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_master WHERE name = ?").get("retained_value")?.rootpage);
  const pageSize = Number(healthy.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size);
  healthy.close();

  const pageStart = (page - 1) * pageSize;
  const bytes = fs.readFileSync(registry.filename);
  const keyOffset = bytes.indexOf(Buffer.from("indexed-key"), pageStart);
  if (keyOffset < pageStart || keyOffset >= pageStart + pageSize) throw new Error("indexed key was not found on its index page");
  overwrite(registry.filename, keyOffset, Buffer.from("jndexed-key"));

  const damaged = new Database(registry.filename, { readonly: true });
  try {
    expect(damaged.query("PRAGMA quick_check").all()).toEqual([{ quick_check: "ok" }]);
    expect(damaged.query("PRAGMA integrity_check").all()).toContainEqual({ integrity_check: "row 1 missing from index retained_value" });
  } finally { damaged.close(); }

  expect(checkDatabaseAtActivation(registry, { stateDirectory: directory })).toEqual({ state: "ok" });
  expect(fs.existsSync(registry.filename)).toBe(true);

  const backup = backupDatabase(registry, {
    backupDirectory: backupDirectory(directory),
    now: new Date("2026-09-19T12:30:00Z"),
  });
  expect(backup.state).toBe("failed");
  if (backup.state === "failed") expect(backup.detail).toContain("row 1 missing from index retained_value");
  expect(fs.readdirSync(backupDirectory(directory))).toEqual([]);
});

test("agent registry schema repair rechecks with its activation pragma", () => {
  const directory = sandbox();
  const registry = stateDatabases(directory).find((database) => database.name === "agent-registry.sqlite");
  if (!registry) throw new Error("agent-registry.sqlite is not a durable database");
  fs.writeFileSync(registry.filename, "private fixture");
  const checks: string[] = [];
  const outcome = checkDatabaseAtActivation({ ...registry, rebuiltTriggers: ["retained_rebuild_trigger"] }, {
    stateDirectory: directory,
    now: new Date("2026-09-19T12:30:00Z"),
    testHooks: {
      inspect: (_filename, pragma) => {
        checks.push(pragma);
        return checks.length === 1
          ? { verdict: "incompatible", detail: "schema syntax is unsupported", object: "retained_rebuild_trigger", reason: "syntax error" }
          : { verdict: "ok" };
      },
      dropRebuiltTriggers: () => [],
    },
  });
  expect(outcome.state).toBe("repaired");
  expect(checks).toEqual(["quick_check", "quick_check"]);
});

test("a backup is skipped when nothing changed or it is not due, and taken after a change", () => {
  const directory = sandbox();
  writeSettings(directory, { offsiteCopyMarker: null });
  const database = stateDatabase(directory);
  const backups = backupDirectory(directory);
  expect(backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T10:00:00Z") }).state).toBe("absent");
  seedTasks(directory, ["a"]);
  const taken = backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T10:00:00Z") });
  expect(taken).toMatchObject({ state: "taken" });
  if (taken.state !== "taken") throw new Error("unreachable");
  expect(fs.readdirSync(backups).filter((name) => name.endsWith(".partial"))).toEqual([]);
  const copy = new Database(taken.file, { readonly: true });
  try { expect(copy.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" }); } finally { copy.close(); }

  /* Twenty minutes after the last copy the database is not due, changed or not. */
  expect(backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T10:20:00Z"), lastRevision: taken.revision }).state).toBe("not-due");
  expect(backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T16:00:00Z"), lastRevision: taken.revision }).state).toBe("unchanged");
  seedTasks(directory, ["a", "b"]);
  const revisions = new Map([["state.sqlite", taken.revision]]);
  expect(backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T10:20:00Z"), lastRevision: taken.revision }).state).toBe("not-due");
  expect(backupsDue(directory, revisions, new Date("2026-09-19T10:20:00Z"))).toEqual([]);
  /* An hour is too soon at the configured interval; six hours are due. */
  expect(backupsDue(directory, revisions, new Date("2026-09-19T11:00:00Z"))).toEqual([]);
  expect(backupsDue(directory, revisions, new Date("2026-09-19T15:59:59Z"))).toEqual([]);
  expect(backupsDue(directory, revisions, new Date("2026-09-19T16:00:00Z"))).toEqual(["state.sqlite"]);
  const next = backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T16:00:00Z"), lastRevision: taken.revision });
  expect(next.state).toBe("taken");
  expect(fs.readdirSync(backups).filter((name) => name.endsWith(".sqlite"))).toHaveLength(2);
});

/** A small database under the name of a large store: these cases are about
    when a copy is taken, never about what is in it. */
function touchStore(directory: string, name: string): void {
  const db = new Database(path.join(directory, name), { create: true });
  try {
    const revision = name === "state.sqlite" ? "state_collections(revision INTEGER)" : "registry_meta(key TEXT PRIMARY KEY, value TEXT)";
    db.exec(`PRAGMA synchronous = OFF; CREATE TABLE IF NOT EXISTS ${revision}`);
    if (name === "state.sqlite") db.exec("INSERT INTO state_collections VALUES (1)");
    else db.exec("INSERT INTO registry_meta VALUES ('revision', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1");
  } finally { db.close(); }
}

function touchLargeStores(directory: string): void {
  for (const name of LARGE_STORES) touchStore(directory, name);
}

function writeInterval(directory: string, contents: string): void {
  fs.writeFileSync(path.join(directory, BACKUP_SETTINGS_FILE), contents);
}

function writeSettings(directory: string, settings: Record<string, unknown>): void {
  writeInterval(directory, JSON.stringify(settings));
}

/** What the outside job does as its last successful step, at a chosen time. */
function touchMarker(marker: string, at: Date): void {
  fs.writeFileSync(marker, "");
  fs.utimesSync(marker, at, at);
}

const modeIncidents = (directory: string) => readStorageIncidents(directory, { now: new Date("2026-09-19T00:00:00Z") })
  .filter((incident) => incident.kind === "backup-interval-mode");

function copies(directory: string, name: string): string[] {
  return listBackups(backupDirectory(directory), name).map((copy) => new Date(copy.at).toISOString()).reverse();
}

test("both large stores are copied every six hours, and the receipts store stays on its day", () => {
  const directory = sandbox();
  writeSettings(directory, { offsiteCopyMarker: null });
  touchLargeStores(directory);
  const receipts = new Database(path.join(directory, "mcp-receipts.sqlite"), { create: true });
  receipts.exec("CREATE TABLE fixture(id)");
  receipts.close();
  const start = Date.parse("2026-09-19T00:00:00Z");
  const revisions = new Map<string, string>();
  /* The Viewer's clock over two days, asked every half hour. */
  for (let elapsed = 0; elapsed <= 48 * HOUR; elapsed += HOUR / 2) {
    const now = new Date(start + elapsed);
    const due = backupsDue(directory, revisions, now);
    expect(due.filter((name) => LARGE_STORES.includes(name))).toEqual(elapsed % (6 * HOUR) === 0 ? [...LARGE_STORES] : []);
    if (due.includes("mcp-receipts.sqlite")) expect(elapsed % (24 * HOUR)).toBe(0);
    if (!due.length) continue;
    runBackupPass(directory, revisions, { now });
    touchLargeStores(directory);
  }
  expect(stateDatabases(directory).find((database) => database.name === "mcp-receipts.sqlite")?.backup)
    .toEqual({ intervalMs: 24 * HOUR, retention: { kind: "newest", count: 3 } });
});

test("an interval raised and lowered between two passes decides the next one", () => {
  const directory = sandbox();
  touchLargeStores(directory);
  const revisions = new Map<string, string>();
  const at = (hours: number) => new Date(Date.parse("2026-09-19T00:00:00Z") + hours * HOUR);
  const dueAt = (hours: number) => backupsDue(directory, revisions, at(hours));
  runBackupPass(directory, revisions, { now: at(0) });
  touchLargeStores(directory);

  writeInterval(directory, JSON.stringify({ largeStoreIntervalHours: 1, offsiteCopyMarker: null }));
  expect(dueAt(0.9)).toEqual([]);
  expect(dueAt(1)).toEqual([...LARGE_STORES]);
  runBackupPass(directory, revisions, { now: at(1) });
  expect(copies(directory, "state.sqlite")).toEqual([at(0).toISOString(), at(1).toISOString()]);
  touchLargeStores(directory);

  writeInterval(directory, JSON.stringify({ largeStoreIntervalHours: 12, offsiteCopyMarker: null }));
  expect(dueAt(7)).toEqual([]);
  expect(dueAt(13)).toEqual([...LARGE_STORES]);

  /* Without the key the default applies again. */
  writeSettings(directory, { offsiteCopyMarker: null });
  expect(dueAt(6.9)).toEqual([]);
  expect(dueAt(7)).toEqual([...LARGE_STORES]);
  /* Without the file nothing proves an outside copy either: hourly. */
  fs.rmSync(path.join(directory, BACKUP_SETTINGS_FILE));
  expect(dueAt(1.9)).toEqual([]);
  expect(dueAt(2)).toEqual([...LARGE_STORES]);
  expect(readStorageIncidents(directory, { now: at(7) })).toEqual([]);
});

test.each([
  ["zero", '{"largeStoreIntervalHours":0,"offsiteCopyMarker":null}', 6],
  ["negative", '{"largeStoreIntervalHours":-1,"offsiteCopyMarker":null}', 6],
  ["far too long", '{"largeStoreIntervalHours":8760,"offsiteCopyMarker":null}', 6],
  ["beyond a number", '{"largeStoreIntervalHours":1e999,"offsiteCopyMarker":null}', 6],
  ["below the shortest", '{"largeStoreIntervalHours":0.001,"offsiteCopyMarker":null}', 6],
  ["text", '{"largeStoreIntervalHours":"1","offsiteCopyMarker":null}', 6],
  ["null", '{"largeStoreIntervalHours":null,"offsiteCopyMarker":null}', 6],
  ["broken JSON", '{"largeStoreIntervalHours":', 1],
  ["a list", "[1]", 1],
  ["a directory", null, 1],
  ["a marker that is a number", '{"offsiteCopyMarker":7}', 1],
  ["a marker with a relative path", '{"offsiteCopyMarker":"last-success"}', 1],
  ["an empty marker", '{"largeStoreIntervalHours":3,"offsiteCopyMarker":""}', 1],
] as const)("an unusable setting (%s) never stops the copies and is reported once", async (_label, contents, hours) => {
  const directory = sandbox();
  touchLargeStores(directory);
  if (contents === null) fs.mkdirSync(path.join(directory, BACKUP_SETTINGS_FILE));
  else writeInterval(directory, contents);
  const { intervalMs, problem } = readLargeStoreBackupInterval(directory);
  expect(intervalMs).toBe(hours * HOUR);
  expect(problem).toBeString();
  const now = new Date("2026-09-19T00:00:00Z");
  const revisions = new Map<string, string>();
  runBackupPass(directory, revisions, { now });
  touchLargeStores(directory);
  expect(backupsDue(directory, revisions, new Date(now.getTime() + hours * HOUR - 1))).toEqual([]);
  expect(backupsDue(directory, revisions, new Date(now.getTime() + hours * HOUR))).toEqual([...LARGE_STORES]);

  /* The running clock and a restarted one name the problem once between them. */
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (let boot = 0; boot < 2; boot += 1) {
      let ticks = 0;
      const ticked = Promise.withResolvers<void>();
      const clock = startStateDurability({ stateDirectory: directory, incidents: [], tickMs: 1, runPass: async () => {},
        ownsTraffic: () => { ticks += 1; if (ticks === 4) ticked.resolve(); return true; } });
      await ticked.promise;
      clock.stop();
    }
  } finally { errors.mockRestore(); }
  const reported = readStorageIncidents(directory).filter((incident) => incident.kind === "backup-interval-invalid");
  expect(reported).toHaveLength(1);
  expect(reported[0]).toMatchObject({ detail: problem, message: expect.stringContaining(BACKUP_SETTINGS_FILE) });
});

test("the configured interval applies only while the marker proves an outside copy from the last two hours", () => {
  const directory = sandbox();
  const now = new Date("2026-09-19T00:00:00Z");
  const marker = path.join(directory, "last-success");
  const interval = (hours?: number) => {
    writeSettings(directory, { ...(hours === undefined ? {} : { largeStoreIntervalHours: hours }), offsiteCopyMarker: marker });
    const read = readLargeStoreBackupInterval(directory, now);
    expect(read.problem).toBeNull();
    return [read.intervalMs / HOUR, read.fallback];
  };
  const aged = (ageMs: number) => { touchMarker(marker, new Date(now.getTime() - ageMs)); return interval(); };
  expect(aged(0)).toEqual([6, false]);
  expect(aged(OFFSITE_COPY_MAX_AGE_MS)).toEqual([6, false]);
  expect(aged(OFFSITE_COPY_MAX_AGE_MS + 1)).toEqual([1, true]);
  expect(aged(30 * 24 * HOUR)).toEqual([1, true]);
  expect(aged(-OFFSITE_COPY_CLOCK_SKEW_MS)).toEqual([6, false]);
  expect(aged(-OFFSITE_COPY_CLOCK_SKEW_MS - 1)).toEqual([1, true]);

  /* An interval of an hour or less has nothing to fall back to. */
  touchMarker(marker, new Date(0));
  expect(interval(12)).toEqual([1, true]);
  expect(interval(1)).toEqual([1, false]);
  expect(interval(0.5)).toEqual([0.5, false]);
});

test("a marker that proves no age means hourly copies; an explicit null keeps the configured interval", () => {
  const directory = sandbox();
  const now = new Date("2026-09-19T00:00:00Z");
  const marker = path.join(directory, "last-success");
  const read = () => { const { intervalMs, fallback, reason } = readLargeStoreBackupInterval(directory, now); return [intervalMs / HOUR, fallback, reason]; };
  /* No settings file, and a file that does not name a marker. */
  expect(read()).toEqual([1, true, expect.stringContaining("no marker")]);
  writeSettings(directory, { largeStoreIntervalHours: 6 });
  expect(read()).toEqual([1, true, expect.stringContaining("no marker")]);

  writeSettings(directory, { offsiteCopyMarker: marker });
  expect(read()).toEqual([1, true, expect.stringContaining("does not exist")]);
  fs.mkdirSync(marker);
  fs.utimesSync(marker, now, now);
  expect(read()).toEqual([1, true, expect.stringContaining("not a regular file")]);
  fs.rmdirSync(marker);

  /* Unreadable: a path that runs through a file, and one without permission. */
  touchMarker(marker, now);
  writeSettings(directory, { offsiteCopyMarker: path.join(marker, "inside") });
  expect(read()).toEqual([1, true, expect.stringContaining("could not be read")]);
  writeSettings(directory, { offsiteCopyMarker: marker });
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    fs.chmodSync(marker, 0);
    expect(read()).toEqual([1, true, expect.stringContaining("could not be read")]);
    fs.chmodSync(marker, 0o644);
  }
  expect(read()).toEqual([6, false, expect.any(String)]);

  for (const [settings, hours] of [[{ offsiteCopyMarker: null }, 6], [{ largeStoreIntervalHours: 12, offsiteCopyMarker: null }, 12]] as const) {
    writeSettings(directory, settings);
    expect(read()).toEqual([hours, false, expect.stringContaining("no outside copy is required")]);
  }
});

test("an outside copy that goes stale and recovers moves the running clock both ways, with one incident for each change", async () => {
  const directory = sandbox();
  touchLargeStores(directory);
  const marker = path.join(directory, "last-success");
  writeSettings(directory, { offsiteCopyMarker: marker });
  const start = Date.parse("2026-09-18T00:00:00Z");
  const at = (hours: number) => new Date(start + hours * HOUR);
  touchMarker(marker, at(0));

  let now = at(0), ticks = 0, passes: string[] = [];
  let waiting: { at: number; resolve: () => void } | null = null;
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const clock = () => startStateDurability({
    stateDirectory: directory, incidents: [], tickMs: 1, now: () => now,
    ownsTraffic: () => { ticks += 1; if (waiting && ticks >= waiting.at) waiting.resolve(); return true; },
    runPass: async (state, revisions) => {
      if ([...runBackupPass(state, revisions, { now }).values()].some((outcome) => outcome.state === "taken")) passes.push(now.toISOString());
      touchLargeStores(directory);
    },
  });
  /** Several ticks at one moment: a change has to show in the first and never repeat. */
  const tickAt = async (hours: number) => {
    now = at(hours); passes = [];
    const reached = Promise.withResolvers<void>();
    waiting = { at: ticks + 5, resolve: reached.resolve };
    await reached.promise;
    waiting = null;
    return passes.length;
  };
  const modes = () => modeIncidents(directory).map((incident) => [incident.at, incident.detail]);
  let running = clock();
  try {
    expect(await tickAt(0)).toBe(1);
    expect(modes()).toEqual([]);
    /* Fresh for two hours, so nothing is due; then the last copy is too old for the hourly rule. */
    expect(await tickAt(2)).toBe(0);
    expect(modes()).toEqual([]);
    expect(await tickAt(2.01)).toBe(1);
    const stale = [at(2.01).toISOString(), "hourly-fallback"];
    expect(modes()).toEqual([stale]);
    expect(await tickAt(3)).toBe(0);
    expect(await tickAt(3.01)).toBe(1);
    /* Another reason inside the same mode is no change, and neither is a restart. */
    fs.rmSync(marker);
    expect(await tickAt(3.5)).toBe(0);
    running.stop();
    running = clock();
    expect(await tickAt(3.6)).toBe(0);
    expect(modes()).toEqual([stale]);

    touchMarker(marker, at(4));
    const recovered = [at(4.5).toISOString(), "configured"];
    expect(await tickAt(4.5)).toBe(0);
    expect(modes()).toEqual([stale, recovered]);
    running.stop();
    running = clock();
    touchMarker(marker, at(8));
    expect(await tickAt(9)).toBe(0);
    expect(await tickAt(9.01)).toBe(1);
    expect(modes()).toEqual([stale, recovered]);

    expect(await tickAt(10.02)).toBe(1);
    expect(modes()).toEqual([stale, recovered, [at(10.02).toISOString(), "hourly-fallback"]]);
  } finally { running.stop(); errors.mockRestore(); }
});

test("an outside copy that keeps coming and going leaves earlier incidents on the record", () => {
  const directory = sandbox();
  const restored: StorageIncident = { kind: "database-restored", database: "state.sqlite", at: "2026-09-18T00:00:00.000Z", message: "fixture",
    corruptFiles: [], backup: null, backupAt: null, backupAgeMs: null, detail: null };
  writeJsonDurably(path.join(directory, STORAGE_INCIDENTS_FILE), { version: 1, incidents: [restored] });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    let mode: BackupIntervalMode | null = null;
    for (let change = 0; change < 120; change += 1) {
      writeSettings(directory, change % 2 ? { offsiteCopyMarker: null } : {});
      mode = reportBackupIntervalMode(directory, mode, new Date(Date.parse("2026-09-18T01:00:00Z") + change * 60_000));
    }
  } finally { errors.mockRestore(); }
  const recorded = readStorageIncidents(directory, { now: new Date("2026-09-19T00:00:00Z") });
  expect(recorded[0]).toEqual(restored);
  expect(recorded.slice(1).map((incident) => incident.detail)).toEqual(Array.from({ length: 10 }, (_, index) => index % 2 ? "configured" : "hourly-fallback"));
});

test.each(["configured", "hourly-fallback"] as const)("a release switch copies both stores in the %s mode, though the clock takes none", async (mode) => {
  const directory = sandbox();
  touchLargeStores(directory);
  const marker = path.join(directory, "last-success");
  writeSettings(directory, { offsiteCopyMarker: marker });
  const revisions = new Map<string, string>();
  const now = new Date();
  touchMarker(marker, new Date(now.getTime() - (mode === "configured" ? HOUR : 3 * HOUR)));
  runBackupPass(directory, revisions, { now: new Date(now.getTime() - 1.5 * HOUR) });
  /* Not due at six hours; due hourly, but unchanged since the last copy. */
  const regular = runBackupPass(directory, revisions, { now });
  expect(LARGE_STORES.map((name) => regular.get(name)?.state)).toEqual(mode === "configured" ? ["not-due", "not-due"] : ["unchanged", "unchanged"]);
  expect(LARGE_STORES.map((name) => copies(directory, name).length)).toEqual([1, 1]);

  /* The self-update asks the service's own dependencies; the container and
     checkout deployments call the same copy from their own processes. */
  const { productionDeps } = await import("@/lib/selfUpdate/instance");
  const { stateCopies } = productionDeps();
  expect(stateCopies.due()).toBe(true);
  const direct = ensureFreshCopies(directory, ["state.sqlite"]);
  expect(direct.get("state.sqlite")?.state).toBe("taken");
  expect(stateCopies.due()).toBe(true);
  await stateCopies.take();
  expect(stateCopies.due()).toBe(false);
  expect(LARGE_STORES.map((name) => copies(directory, name).length)).toEqual([2, 2]);
}, 30_000);

test("a copy from the last hour counts before a deployment; older, future and empty ones do not", () => {
  const directory = sandbox();
  writeSettings(directory, { offsiteCopyMarker: null });
  const now = new Date("2026-09-19T12:00:00Z");
  const missing = () => databasesWithoutFreshCopy(directory, LARGE_STORES, now).map((database) => database.name);
  /* A store that does not exist has nothing to copy. */
  expect(missing()).toEqual([]);
  expect(ensureFreshCopies(directory, LARGE_STORES, { now }).size).toBe(0);
  touchLargeStores(directory);
  expect(missing()).toEqual([...LARGE_STORES]);

  const fresh = fakeBackup(backupDirectory(directory), "state.sqlite", new Date(now.getTime() - FRESH_COPY_MAX_AGE_MS), 10);
  for (const [age, bytes] of [[FRESH_COPY_MAX_AGE_MS + 1, 10], [-1, 10], [1, 0]] as const) {
    const stale = fakeBackup(backupDirectory(directory), "agent-registry.sqlite", new Date(now.getTime() - age), bytes);
    expect(missing()).toEqual(["agent-registry.sqlite"]);
    fs.rmSync(path.join(backupDirectory(directory), stale));
  }

  /* An unchanged store copied two hours ago is copied again: the switch wants
     an hour, whatever the interval and the revision say. */
  fakeBackup(backupDirectory(directory), "agent-registry.sqlite", new Date(now.getTime() - 2 * HOUR), 10);
  expect(backupsDue(directory, new Map(), now)).toEqual([]);
  const outcomes = ensureFreshCopies(directory, LARGE_STORES, { now });
  expect([...outcomes].map(([name, outcome]) => [name, outcome.state])).toEqual([["agent-registry.sqlite", "taken"]]);
  expect(freshCopyFailure(outcomes)).toBeNull();
  expect(missing()).toEqual([]);
  expect(listBackups(backupDirectory(directory), "state.sqlite").map((copy) => copy.name)).toEqual([fresh]);
  /* The regular clock counts from that copy. */
  touchLargeStores(directory);
  expect(backupsDue(directory, new Map(), new Date(now.getTime() + 5 * HOUR))).toEqual(["state.sqlite"]);
});

test("a copy before a deployment applies the retention and keeps two generations", () => {
  const directory = sandbox();
  touchLargeStores(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  for (const name of LARGE_STORES) for (let hours = 2; hours <= 12; hours += 2) fakeBackup(backupDirectory(directory), name, new Date(now.getTime() - hours * HOUR), 10);
  ensureFreshCopies(directory, LARGE_STORES, { now, budgetBytes: 1 });
  for (const name of LARGE_STORES) expect(copies(directory, name)).toEqual(["2026-09-19T10:00:00.000Z", now.toISOString()]);
});

test("attempts whose second store is refused never pile up copies of the first", () => {
  const directory = sandbox();
  touchLargeStores(directory);
  const backups = backupDirectory(directory);
  const start = Date.parse("2026-09-19T12:00:00Z");
  for (const name of LARGE_STORES) for (const hours of [6, 12]) fakeBackup(backups, name, new Date(start - hours * HOUR), 5000);
  const registry = copies(directory, "agent-registry.sqlite");
  for (let attempt = 0; attempt < 5; attempt++) {
    const now = new Date(start + attempt * 61 * 60_000);
    let asked = 0;
    const outcomes = ensureFreshCopies(directory, LARGE_STORES, { now, budgetBytes: 1, freeBytes: () => (asked++ === 0 ? 1e12 : 1) });
    expect([...outcomes].map(([name, outcome]) => [name, outcome.state])).toEqual([["state.sqlite", "taken"], ["agent-registry.sqlite", "skipped-low-space"]]);
    expect(copies(directory, "state.sqlite")).toHaveLength(2);
    expect(copies(directory, "state.sqlite").at(-1)).toBe(now.toISOString());
    expect(copies(directory, "agent-registry.sqlite")).toEqual(registry);
  }
});

test.each([["state.sqlite", [6, 12, 18]], ["agent-registry.sqlite", [6, 12]]] as const)("the room a superseded copy of state.sqlite holds is freed before %s is copied", (last, ages) => {
  const directory = sandbox();
  touchLargeStores(directory);
  const backups = backupDirectory(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  const size = (name: string) => fs.statSync(path.join(directory, name)).size;
  for (const hours of ages) fakeBackup(backups, "state.sqlite", new Date(now.getTime() - hours * HOUR), size("state.sqlite"));
  for (const hours of [6, 12]) fakeBackup(backups, "agent-registry.sqlite", new Date(now.getTime() - hours * HOUR), size("agent-registry.sqlite"));
  const used = () => LARGE_STORES.flatMap((name) => listBackups(backups, name)).reduce((sum, copy) => sum + copy.bytes, 0);
  const names = LARGE_STORES.slice(0, LARGE_STORES.indexOf(last) + 1);
  /* A byte short for the last copy unless the superseded one goes first: it is
     there from the start, or this pass's own copy of state.sqlite makes it. */
  const capacity = used() + 2 * size(last) - 1 + (last === "state.sqlite" ? 0 : size("state.sqlite"));
  const outcomes = ensureFreshCopies(directory, names, { now, budgetBytes: 1, freeBytes: () => capacity - used() });
  expect([...outcomes].map(([name, outcome]) => [name, outcome.state])).toEqual(names.map((name) => [name, "taken"]));
  for (const name of names) expect(copies(directory, name)).toHaveLength(2);
});

test("a copy that cannot be made ends the pass with its reason", () => {
  const directory = sandbox();
  touchLargeStores(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  const low = ensureFreshCopies(directory, LARGE_STORES, { now, freeBytes: () => 1 });
  expect([...low.keys()]).toEqual(["state.sqlite"]);
  expect(freshCopyFailure(low)).toContain("free");
  expect(copies(directory, "agent-registry.sqlite")).toEqual([]);

  fs.writeFileSync(path.join(directory, "state.sqlite"), Buffer.alloc(8192));
  const damaged = ensureFreshCopies(directory, LARGE_STORES, { now });
  expect([...damaged].map(([name, outcome]) => [name, outcome.state])).toEqual([["state.sqlite", "failed"]]);
  expect(freshCopyFailure(damaged)).toContain("the copy of state.sqlite failed");
  expect(readStorageIncidents(directory, { now }).map((incident) => incident.kind).sort()).toEqual(["backup-failed", "backup-skipped-low-space"]);
});

test("a deployment gets its copies from the worker, and a refusal when they cannot be made", async () => {
  const directory = sandbox();
  touchLargeStores(directory);
  const launch = { executable: process.execPath, workerPath: path.join(import.meta.dir, "../stateBackup.worker.ts") };
  await ensureDeploymentCopiesInWorker(directory, { launch });
  const taken = LARGE_STORES.map((name) => copies(directory, name));
  expect(taken.map((list) => list.length)).toEqual([1, 1]);
  /* With both present no worker starts, so an unusable one changes nothing. */
  await ensureDeploymentCopiesInWorker(directory, { launch: { ...launch, workerPath: path.join(directory, "absent.ts") } });
  expect(LARGE_STORES.map((name) => copies(directory, name))).toEqual(taken);

  fs.rmSync(backupDirectory(directory), { recursive: true });
  fs.writeFileSync(path.join(directory, "agent-registry.sqlite"), Buffer.alloc(8192));
  const refused = await ensureDeploymentCopiesInWorker(directory, { launch }).then(() => null, (error: unknown) => error);
  expect(refused).toBeInstanceOf(DeploymentCopyRefusal);
  expect((refused as Error).message).toContain("agent-registry.sqlite");
  await expect(ensureDeploymentCopiesInWorker(directory, { launch: { ...launch, workerPath: path.join(directory, "absent.ts") } })).rejects.toThrow(DeploymentCopyRefusal);
}, 30_000);

/* The clock moved back past existing copies: stamps from before the step prove
   no age, and a new copy sorts below them until they are restamped. */

test.each(["configured", "hourly-fallback"] as const)("copies dated ahead of the clock never push out the copy before a deployment (%s mode)", (mode) => {
  const directory = sandbox();
  touchLargeStores(directory);
  const backups = backupDirectory(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  const marker = path.join(directory, "last-success");
  writeSettings(directory, { offsiteCopyMarker: marker });
  touchMarker(marker, new Date(now.getTime() + (mode === "configured" ? 0 : 3 * HOUR)));
  expect(readLargeStoreBackupInterval(directory, now).fallback).toBe(mode === "hourly-fallback");
  /* The copy dated five minutes ago is older than those ahead of it, so it is no fresh one. */
  for (const name of LARGE_STORES) for (const [hours, bytes] of [[2, 22], [1, 11], [-1 / 12, 5]] as const) {
    fakeBackup(backups, name, new Date(now.getTime() + hours * HOUR), bytes);
  }
  expect(databasesWithoutFreshCopy(directory, LARGE_STORES, now).map((database) => database.name)).toEqual([...LARGE_STORES]);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  let outcomes;
  try { outcomes = ensureFreshCopies(directory, LARGE_STORES, { now, budgetBytes: 1 }); } finally { errors.mockRestore(); }
  expect(freshCopyFailure(outcomes)).toBeNull();
  expect(databasesWithoutFreshCopy(directory, LARGE_STORES, now)).toEqual([]);
  for (const name of LARGE_STORES) {
    const outcome = outcomes.get(name);
    if (outcome?.state !== "taken") throw new Error(`${name}: ${outcome?.state}`);
    /* The new copy first, then the last one made before the step. */
    expect(listBackups(backups, name).map(({ file, at, bytes }) => [file, now.getTime() - at, bytes]))
      .toEqual([[outcome.file, 0, outcome.bytes], [expect.any(String), 1, 22]]);
  }
});

test("copies dated ahead keep their order, their contents and the names already taken", () => {
  const directory = sandbox();
  seedTasks(directory, ["a"]);
  const backups = backupDirectory(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  for (const [offset, bytes] of [[3 * HOUR, 33], [2 * HOUR, 22], [HOUR, 11], [-1, 5], [-HOUR, 6]] as const) {
    fakeBackup(backups, "state.sqlite", new Date(now.getTime() + offset), bytes);
  }
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try { expect(backupDatabase(stateDatabase(directory), { backupDirectory: backups, now }).state).toBe("taken"); } finally { errors.mockRestore(); }
  expect(listBackups(backups, "state.sqlite").slice(1).map(({ at, bytes }) => [now.getTime() - at, bytes]))
    .toEqual([[1, 5], [2, 33], [3, 22], [4, 11], [HOUR, 6]]);
});

test("a copy that is gone when the pass ends refuses the switch", async () => {
  const directory = sandbox();
  touchLargeStores(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  let asked = 0;
  /* The room is asked for before each copy: the first one is gone by the second. */
  const outcomes = ensureFreshCopies(directory, LARGE_STORES, { now, freeBytes: (backups) => {
    if (asked++ === 1) for (const copy of listBackups(backups, "state.sqlite")) fs.rmSync(copy.file);
    return 1e12;
  } });
  expect(asked).toBe(2);
  expect(LARGE_STORES.map((name) => outcomes.get(name)?.state)).toEqual(["failed", "taken"]);
  expect(freshCopyFailure(outcomes)).toContain("the copy of state.sqlite failed");
  expect(readStorageIncidents(directory, { now }).map((incident) => [incident.kind, incident.database])).toEqual([["backup-failed", "state.sqlite"]]);

  /* A worker that names no failure proves nothing: the caller looks for itself. */
  const workerPath = path.join(directory, "silent.ts");
  fs.writeFileSync(workerPath, 'process.stdout.write(JSON.stringify({ outcomes: [] }) + "\\n");');
  const refused = await ensureDeploymentCopiesInWorker(directory, { launch: { executable: process.execPath, workerPath } })
    .then(() => null, (error: unknown) => error);
  expect(refused).toBeInstanceOf(DeploymentCopyRefusal);
  expect((refused as Error).message).toContain("no copy from the last hour");
}, 30_000);

test.each([
  /* While the marker is ahead the interval is an hour. Once this clock reaches
     it, it proves a copy for two hours, then it is stale. In ticks of five minutes. */
  ["left in the future", 3, false, [0, 12, 24, 61, 73, 85]], ["left in the future", 8, false, [0, 12, 24, 36, 48, 60, 72, 84, 121, 133, 145]],
  ["kept fresh", 3, true, [0, 72, 144]], ["kept fresh", 8, true, [0, 72, 144]],
] as const)("after a step back, with the marker %s (%i h), the running clock copies at once and then at the interval in use", async (_label, step, fresh, expected) => {
  const directory = sandbox();
  touchLargeStores(directory);
  const marker = path.join(directory, "last-success");
  writeSettings(directory, { offsiteCopyMarker: marker });
  const before = Date.parse("2026-09-18T12:00:00Z");
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const revisions = new Map<string, string>();
  for (const hours of [-2, -1, 0]) {
    runBackupPass(directory, revisions, { now: new Date(before + hours * HOUR), budgetBytes: 1 });
    touchLargeStores(directory);
  }
  touchMarker(marker, new Date(before));

  const start = before - step * HOUR;
  const last = expected.at(-1)! + 5;
  const at = (tick: number) => new Date(start + tick * 5 * 60_000);
  let ticks = 0, tick = 0;
  const taken: number[] = [];
  const done = Promise.withResolvers<void>();
  const running = startStateDurability({
    stateDirectory: directory, incidents: [], tickMs: 1,
    now: () => {
      tick = ticks++;
      if (fresh) touchMarker(marker, at(tick));
      return at(tick);
    },
    ownsTraffic: () => { if (ticks <= last) return true; done.resolve(); return false; },
    runPass: async (state, seen) => {
      const now = at(tick);
      const outcomes = runBackupPass(state, seen, { now, budgetBytes: 1 });
      expect(LARGE_STORES.map((name) => outcomes.get(name)?.state)).toEqual(["taken", "taken"]);
      for (const name of LARGE_STORES) expect(copies(directory, name).at(-1)).toBe(now.toISOString());
      taken.push(tick);
      touchLargeStores(directory);
    },
  });
  try { await done.promise; } finally { running.stop(); errors.mockRestore(); }
  expect(taken).toEqual([...expected]);
  for (const name of LARGE_STORES) expect(copies(directory, name)).toHaveLength(2);
}, 30_000);

test("a clock one minute apart from the last copy is no step back", () => {
  const directory = sandbox();
  writeSettings(directory, { offsiteCopyMarker: null });
  touchLargeStores(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  const newest = (ahead: number) => {
    fs.rmSync(backupDirectory(directory), { recursive: true, force: true });
    for (const name of LARGE_STORES) fakeBackup(backupDirectory(directory), name, new Date(now.getTime() + ahead), 10);
    return backupsDue(directory, new Map(), now);
  };
  expect(newest(OFFSITE_COPY_CLOCK_SKEW_MS)).toEqual([]);
  expect(newest(OFFSITE_COPY_CLOCK_SKEW_MS + 1)).toEqual([...LARGE_STORES]);
});

test("a marker with a time no date can hold means hourly copies and stops neither the schedule nor a deployment", () => {
  const directory = sandbox();
  touchLargeStores(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  const marker = path.join(directory, "last-success");
  touchMarker(marker, now);
  writeSettings(directory, { offsiteCopyMarker: marker });
  const statSync = fs.statSync;
  for (const mtimeMs of [-8.64e15 - 1000, 8.64e15 + 1000]) {
    /* Few file systems store such a time, so the answer about the marker is made here. */
    const stat = spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, ...rest: []) => {
      const stats = statSync(file, ...rest);
      if (file !== marker) return stats;
      return Object.defineProperties(stats, { mtimeMs: { value: mtimeMs }, mtime: { value: new Date(mtimeMs) } });
    }) as typeof fs.statSync);
    try {
      expect(readLargeStoreBackupInterval(directory, now)).toMatchObject({ intervalMs: HOUR, fallback: true, reason: expect.stringContaining("no usable date") });
      expect(backupsDue(directory, new Map(), now)).toEqual([...LARGE_STORES]);
      expect(databasesWithoutFreshCopy(directory, LARGE_STORES, now)).toHaveLength(2);
    } finally { stat.mockRestore(); }
  }
});

test("a backup is skipped with an incident when free space is below twice the database", () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  seedTasks(directory, ["a"]);
  const outcome = backupDatabase(database, {
    backupDirectory: backupDirectory(directory),
    now: new Date("2026-09-19T10:00:00Z"),
    freeBytes: () => fs.statSync(database.filename).size,
  });
  expect(outcome.state).toBe("skipped-low-space");
  expect(fs.existsSync(backupDirectory(directory)) ? fs.readdirSync(backupDirectory(directory)) : []).toEqual([]);
  expect(readStorageIncidents(directory, { now: new Date("2026-09-19T10:01:00Z") }).map((incident) => incident.kind))
    .toEqual(["backup-skipped-low-space"]);
});

function fakeBackup(directory: string, database: string, at: Date, bytes: number): string {
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  const file = path.join(directory, `${database.replace(/\.sqlite$/, "")}-${stamp}.sqlite`);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes));
  return path.basename(file);
}

test("retention keeps the newest three, one per four hours for a day and one per day for three days", () => {
  const directory = sandbox();
  const backups = backupDirectory(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  const names: string[] = [];
  /* A generation every hour for five days. */
  for (let hours = 0; hours <= 5 * 24; hours += 1) {
    names.push(fakeBackup(backups, "state.sqlite", new Date(now.getTime() - hours * HOUR), 10));
  }
  const databases = stateDatabases(directory);
  pruneBackups(backups, databases, { now, budgetBytes: 2 * 1024 ** 3 });
  const kept = fs.readdirSync(backups).sort().reverse();
  /* Three newest, five four-hour windows the newest three leave open, three days. */
  expect(kept).toHaveLength(11);
  expect(kept.slice(0, 3)).toEqual(names.slice(0, 3));
  /* The four-hour tier starts outside the hours the newest three cover:
     12:00, 11:00 and 10:00 are kept, so the next kept copy is 07:00. */
  expect(kept[3]).toBe(names[5]!);
  /* The eight copies of the last day span seven four-hour windows: only 11:00 and 10:00 share one. */
  const windows = kept.slice(0, 8).map((name) => Math.floor((now.getTime() - names.indexOf(name) * HOUR) / (4 * HOUR)));
  expect(new Set(windows).size).toBe(7);
});

test("over a week at six hours each store keeps at least two generations and no more than hourly copies did", () => {
  const start = Date.parse("2026-09-13T00:00:00Z");
  const simulate = (everyHours: number, budgetBytes: number) => {
    const directory = sandbox();
    const backups = backupDirectory(directory);
    const databases = stateDatabases(directory);
    const kept: number[] = [];
    for (let hours = 0; hours <= 7 * 24; hours += everyHours) {
      const now = new Date(start + hours * HOUR);
      for (const name of LARGE_STORES) fakeBackup(backups, name, now, 100);
      pruneBackups(backups, databases, { now, budgetBytes });
      for (const name of LARGE_STORES) {
        const generations = listBackups(backups, name);
        expect(generations.length).toBeGreaterThanOrEqual(Math.min(2, hours / everyHours + 1));
        expect(generations[0]?.at).toBe(now.getTime());
        kept.push(generations.length);
      }
    }
    return { peak: Math.max(...kept), final: listBackups(backups, "state.sqlite").map((copy) => (start + 7 * 24 * HOUR - copy.at) / HOUR) };
  };
  const sixHourly = simulate(6, Number.MAX_SAFE_INTEGER);
  const hourly = simulate(1, Number.MAX_SAFE_INTEGER).peak;
  expect(sixHourly.peak).toBeLessThan(hourly);
  /* Deployments every two hours add copies and still stay under it. */
  expect(simulate(2, Number.MAX_SAFE_INTEGER).peak).toBeLessThanOrEqual(hourly);
  /* Twelve hours of single steps, the rest of the day, then one a day. */
  expect(sixHourly.final.slice(0, 4)).toEqual([0, 6, 12, 18]);
  expect(Math.max(...sixHourly.final)).toBeGreaterThanOrEqual(72);
  /* A budget smaller than one generation leaves the two protected ones. */
  expect(simulate(6, 1)).toEqual({ peak: 2, final: [0, 6] });
});

test("the size budget evicts the oldest generations first and never the newest two", () => {
  const directory = sandbox();
  const backups = backupDirectory(directory);
  const now = new Date("2026-09-19T12:00:00Z");
  const names: string[] = [];
  for (let hours = 0; hours < 72; hours += 1) {
    names.push(fakeBackup(backups, "state.sqlite", new Date(now.getTime() - hours * HOUR), 100));
  }
  pruneBackups(backups, stateDatabases(directory), { now, budgetBytes: 150 });
  expect(fs.readdirSync(backups).sort().reverse()).toEqual(names.slice(0, 2));
});

test("temp files of dead writers are swept; a live or young writer's temp file stays", () => {
  const directory = sandbox();
  const now = Date.parse("2026-09-19T12:00:00Z");
  const old = new Date(now - 2 * HOUR);
  const files = {
    dead: `.tasks.json.4000001.${NONCE}.tmp`,
    deadPlain: "limits-cache.json.4000002.tmp",
    live: `.board.json.4000003.${NONCE}.tmp`,
    young: `.attention.json.4000004.${NONCE}.tmp`,
    unowned: "notes.tmp",
    notTemp: "tasks.4000005.json",
  };
  for (const name of Object.values(files)) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, "x");
    if (name !== files.young) fs.utimesSync(file, old, old);
  }
  const removed = sweepStaleTempFiles(directory, { now, pidAlive: (pid) => pid === 4000003 });
  expect(removed.sort()).toEqual([files.dead, files.deadPlain].sort());
  expect(fs.readdirSync(directory).sort()).toEqual([files.live, files.young, files.unowned, files.notTemp].sort());
});

test("dead state files are removed: orchestrator.json and zero-byte stray databases", () => {
  const directory = sandbox();
  fs.writeFileSync(path.join(directory, "orchestrator.json"), "{}");
  fs.writeFileSync(path.join(directory, "pipelines.sqlite"), "");
  fs.writeFileSync(path.join(directory, "registry.sqlite"), "not empty");
  expect(removeDeadStateFiles(directory).sort()).toEqual(["orchestrator.json", "pipelines.sqlite"]);
  expect(fs.readdirSync(directory)).toEqual(["registry.sqlite"]);
});

test("a NUL-filled cache is discarded and rebuilt without an error", () => {
  const directory = sandbox();
  const cache = path.join(directory, "reaper-report.json");
  fs.writeFileSync(cache, Buffer.alloc(4096, 0));
  expect(readJsonCache(cache)).toBeUndefined();
  expect(fs.existsSync(cache)).toBe(false);

  fs.writeFileSync(cache, Buffer.alloc(4096, 0));
  expect(readReaperReport()).toBeNull();
  expect(fs.existsSync(cache)).toBe(false);
  writeJsonDurably(cache, { agents: [] }, { space: 0 });
  expect(fs.readFileSync(cache, "utf8")).toBe("{\"agents\":[]}\n");
  expect(readReaperReport()).toEqual({ agents: [] } as unknown as ReturnType<typeof readReaperReport>);
});

test("the activation hook restores before the stores open, and the incident card lands on the restored board once", async () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  seedTasks(directory, ["kept"]);
  const pass = runBackupPass(directory, new Map(), { now: new Date("2026-09-19T10:00:00Z") });
  expect(pass.get("state.sqlite")?.state).toBe("taken");
  seedTasks(directory, ["kept", "after-backup"]);
  checkpoint(database.filename);
  fs.writeFileSync(database.filename, Buffer.alloc(fs.statSync(database.filename).size, 0x5a));

  await checkStateDatabasesBeforeStores(directory);
  const [incident] = readStorageIncidents(directory);
  expect(incident).toMatchObject({ kind: "database-restored", database: "state.sqlite", backupAt: "2026-09-19T10:00:00.000Z" });

  const tasksFile = path.join(directory, "tasks.json");
  await raiseStorageIncidentCard(directory, incident!, "proj");
  await raiseStorageIncidentCard(directory, incident!, "proj");
  const tasks = loadTasks(tasksFile);
  expect(tasks.map((task) => task.id)).toContain("kept");
  expect(tasks.map((task) => task.id)).not.toContain("after-backup");
  const cards = tasks.filter((task) => task.text.startsWith("State database state.sqlite was restored"));
  expect(cards).toHaveLength(1);
  expect(cards[0]?.dueAt).toBeUndefined(); expect(cards[0]?.dueTz).toBeUndefined();
  expect(cards[0]?.text).toContain("2026-09-19T10:00:00.000Z");
  expect(cards[0]).toMatchObject({ project: "proj", status: "inbox", placement: "unplaced" });
});

test("an incident card with no named project lands on the Viewer's key this machine resolved, under either GitHub name", async () => {
  /* The release names Latand/delegatus while a checkout cloned before the
     GitHub rename still resolves Latand/live-log-viewer-next, and no alias
     joins the two yet. The card belongs on the board the operator sees. */
  const restoreRemote = process.env.LLV_VIEWER_CANONICAL_REMOTE;
  delete process.env.LLV_VIEWER_CANONICAL_REMOTE;
  try {
    const incident: StorageIncident = {
      kind: "database-fresh", database: "state.sqlite", at: "2026-09-23T10:00:00.000Z", message: "fresh",
      corruptFiles: [], backup: null, backupAt: null, backupAgeMs: null, detail: null,
    };
    const cardProject = async (ledger: Record<string, string>): Promise<string | undefined> => {
      const directory = sandbox();
      fs.writeFileSync(path.join(directory, "project-remotes.json"), JSON.stringify({ schemaVersion: 1, remotes: ledger }));
      await raiseStorageIncidentCard(directory, incident);
      return loadTasks(path.join(directory, "tasks.json")).find((task) => task.text.includes("state.sqlite"))?.project;
    };
    const oldKey = projectIdentityFromRemote("https://github.com/Latand/live-log-viewer-next.git", os.tmpdir())!;
    const newKey = projectIdentityFromRemote("https://github.com/Latand/delegatus.git", os.tmpdir())!;

    expect(await cardProject({ [oldKey.project]: oldKey.canonicalRemote })).toBe(oldKey.project);
    expect(await cardProject({ [newKey.project]: newKey.canonicalRemote, [oldKey.project]: oldKey.canonicalRemote })).toBe(newKey.project);
    expect(await cardProject({})).toBe(newKey.project);
  } finally {
    if (restoreRemote === undefined) delete process.env.LLV_VIEWER_CANONICAL_REMOTE;
    else process.env.LLV_VIEWER_CANONICAL_REMOTE = restoreRemote;
  }
});

/* ---- the swap under other processes' connections (review round 1) -------- */

const HOLDER = path.join(import.meta.dir, "durability.holderChild.ts");

/** A state database whose last pages can be damaged while a connection that
    only touches `probe` keeps working, as a crash-torn page would leave it. */
function probeDatabase(filename: string, labels: string[]): void {
  const db = new Database(filename, { create: true });
  try {
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE probe(label TEXT NOT NULL); CREATE TABLE filler(body BLOB);");
    db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO filler SELECT randomblob(1000) FROM n");
    for (const label of labels) db.query("INSERT INTO probe(label) VALUES (?)").run(label);
  } finally {
    db.close();
  }
}

function probeLabels(filename: string): string[] {
  const db = new Database(filename, { readonly: true });
  try { return db.query<{ label: string }, []>("SELECT label FROM probe ORDER BY rowid").all().map((row) => row.label); } finally { db.close(); }
}

type HolderReply = { ok: boolean; value?: unknown; error?: string; code?: string | null };

function holder(filename: string): { child: Subprocess<"pipe", "pipe", "inherit">; next(): Promise<HolderReply>; send(line: string): void } {
  const child = Bun.spawn([process.execPath, HOLDER, filename], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    child,
    async next() {
      for (;;) {
        const newline = buffered.indexOf("\n");
        if (newline >= 0) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          return JSON.parse(line) as HolderReply;
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error("holder exited");
        buffered += decoder.decode(chunk.value, { stream: true });
      }
    },
    send(line: string) {
      child.stdin.write(`${line}\n`);
      child.stdin.flush();
    },
  };
}

test("a connection held across the restore never writes into the set-aside files: its open transaction is refused and its next write lands in the restored database", async () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  probeDatabase(database.filename, ["before-backup"]);
  expect(backupDatabase(database, { backupDirectory: backupDirectory(directory), now: new Date("2026-09-19T10:00:00Z") }).state).toBe("taken");
  const late = new Database(database.filename);
  try { late.query("INSERT INTO probe(label) VALUES ('after-backup')").run(); late.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { late.close(); }

  const held = holder(database.filename);
  try {
    expect(await held.next()).toEqual({ ok: true, value: ["before-backup", "after-backup"] });
    held.send("begin");
    expect((await held.next()).ok).toBe(true);
    /* Crash damage in pages the holder does not touch. */
    const size = fs.statSync(database.filename).size;
    overwrite(database.filename, size - 3 * 4096, Buffer.alloc(3 * 4096, 0xff));

    const opensDuringSwap: HolderReply[] = [];
    const namesDuringSwap: string[][] = [];
    const outcome = checkStateDatabasesAtActivation(directory, {
      now: new Date("2026-09-19T10:30:00Z"),
      beforeSwapStep: (step) => {
        if (step === "set-aside-main") {
          /* A writer whose transaction began before the swap asks for the
             write lock while the swap holds it. */
          held.send("insert late-row");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        }
        if (step === "restore") {
          /* A process that opens in the window between the WAL moving aside
             and the restored file arriving. */
          const opened = Bun.spawnSync([process.execPath, HOLDER, database.filename, "--open-once"], { stderr: "inherit" });
          opensDuringSwap.push(JSON.parse(opened.stdout.toString()) as HolderReply);
          namesDuringSwap.push(fs.readdirSync(directory).filter((name) => /^state\.sqlite-(wal|shm)$/.test(name)));
        }
      },
    });

    expect(outcome.map((incident) => incident.kind)).toEqual(["database-restored"]);
    expect(opensDuringSwap).toHaveLength(1);
    expect(opensDuringSwap[0]).toMatchObject({ ok: false, code: "LLV_DATABASE_REPLACED" });
    expect(namesDuringSwap).toEqual([[]]);
    /* The insert went through inside the transaction; its commit is refused
       and rolled back, so it lands nowhere. */
    expect((await held.next()).ok).toBe(true);
    held.send("commit");
    expect(await held.next()).toMatchObject({ ok: false, code: "LLV_DATABASE_REPLACED" });
    /* The next write reopens and lands in the restored database. */
    held.send("write after-restore");
    expect(await held.next()).toEqual({ ok: true, value: null });
    held.send("labels");
    expect(await held.next()).toEqual({ ok: true, value: ["before-backup", "after-restore"] });
  } finally {
    held.send("exit");
    await held.child.exited;
  }
  expect(probeLabels(database.filename)).toEqual(["before-backup", "after-restore"]);
  const corrupt = fs.readdirSync(directory).filter((name) => name.includes(".corrupt-"));
  expect(corrupt.length).toBeGreaterThan(0);
  for (const name of corrupt) {
    const bytes = fs.readFileSync(path.join(directory, name));
    expect(bytes.includes("after-restore")).toBe(false);
    expect(bytes.includes("late-row")).toBe(false);
  }
  expect(fs.existsSync(`${database.filename}.swapping`)).toBe(false);
});

test("a failure after the damaged files move aside records an incident and a card, and keeps the damaged files", () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  seedTasks(directory, ["kept"]);
  expect(runBackupPass(directory, new Map(), { now: new Date("2026-09-19T10:00:00Z") }).get("state.sqlite")?.state).toBe("taken");
  checkpoint(database.filename);
  fs.writeFileSync(database.filename, Buffer.alloc(fs.statSync(database.filename).size, 0x5a));
  const damaged = fs.readFileSync(database.filename);

  const incidents = checkStateDatabasesAtActivation(directory, {
    now: new Date("2026-09-19T10:30:00Z"),
    beforeSwapStep: (step) => {
      if (step === "restore") throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    },
  });

  expect(incidents).toHaveLength(1);
  const [incident] = incidents;
  expect(incident).toMatchObject({ kind: "database-fallback-failed", database: "state.sqlite" });
  expect(incident?.message).toContain("ENOSPC");
  expect(incident?.message).toContain("starts empty");
  expect(readStorageIncidents(directory, { now: new Date("2026-09-19T10:31:00Z") })).toEqual([incident!]);
  expect(storageIncidentTaskText(incident!)).toStartWith("State database state.sqlite was damaged and could not be restored");
  /* The damaged bytes are kept aside; the name is free for a fresh store. */
  expect(incident?.corruptFiles.length).toBeGreaterThan(0);
  expect(fs.readFileSync(path.join(directory, incident!.corruptFiles[0]!))).toEqual(damaged);
  expect(fs.existsSync(database.filename)).toBe(false);
  expect(fs.existsSync(`${database.filename}.restoring`)).toBe(false);
  expect(readTaskIds(directory)).toEqual([]);
});

test("an unreadable incident record is kept aside, never discarded", () => {
  const directory = sandbox();
  const record = path.join(directory, "storage-incidents.json");
  fs.writeFileSync(record, "{\"version\":1,\"incidents\":[{\"kind\":\"database-res");
  expect(readStorageIncidents(directory)).toEqual([]);
  const kept = fs.readdirSync(directory).filter((name) => name.startsWith("storage-incidents.json.unreadable-"));
  expect(kept).toHaveLength(1);
  expect(fs.readFileSync(path.join(directory, kept[0]!), "utf8")).toContain("database-res");
});

test("a failing backup records an incident, once a day", () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  fs.writeFileSync(database.filename, Buffer.alloc(8192, 0));
  const first = runBackupPass(directory, new Map(), { now: new Date("2026-09-19T10:00:00Z") });
  expect(first.get("state.sqlite")?.state).toBe("failed");
  runBackupPass(directory, new Map(), { now: new Date("2026-09-19T10:10:00Z") });
  const recorded = readStorageIncidents(directory, { now: new Date("2026-09-19T10:11:00Z") }).filter((incident) => incident.kind === "backup-failed");
  expect(recorded.map((incident) => incident.database)).toEqual(["state.sqlite"]);
  expect(recorded[0]?.message).toContain("There is no backup yet");
  runBackupPass(directory, new Map(), { now: new Date("2026-09-20T10:00:01Z") });
  expect(readStorageIncidents(directory, { now: new Date("2026-09-20T10:01:00Z") }).filter((incident) => incident.kind === "backup-failed")).toHaveLength(2);
});

test("a backup pass of a realistic database runs in the worker and leaves the Viewer's event loop free", async () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  const db = new Database(database.filename, { create: true });
  try {
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE filler(body BLOB)");
    db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000) INSERT INTO filler SELECT randomblob(4000) FROM n");
  } finally {
    db.close();
  }
  expect(fs.statSync(database.filename).size).toBeGreaterThan(40_000_000);

  /* The same copy on this thread, for scale: what each request would wait. */
  const inline = performance.now();
  expect(backupDatabase(database, { backupDirectory: path.join(directory, "inline") }).state).toBe("taken");
  const inlineMs = performance.now() - inline;

  const go = path.join(directory, "backup-go");
  const workerPath = path.join(directory, "held-backup-worker.ts");
  fs.writeFileSync(workerPath, `import fs from "node:fs";
    while (!fs.existsSync(${JSON.stringify(go)})) await Bun.sleep(1);
    await import(${JSON.stringify(path.resolve("src/lib/stateBackup.worker.ts"))});
  `);
  const helper = await import("@/lib/helperLease");
  const spawn = helper.spawnLeasedHelper;
  const progress = loopProgressProbe();
  const launch = spyOn(helper, "spawnLeasedHelper").mockImplementation((...args) => {
    const child = spawn(...args);
    progress.arm(() => { fs.writeFileSync(go, "release"); });
    return child;
  });
  const lastRevisions = new Map<string, string>();
  const started = performance.now();
  let outcomes;
  try {
    outcomes = await progress.run(() => runBackupPassInWorker(directory, lastRevisions, { launch: { executable: process.execPath, workerPath } }));
  } finally { launch.mockRestore(); }
  console.info(`[durability] backup of ${fs.statSync(database.filename).size} bytes: inline ${inlineMs.toFixed(0)} ms, worker ${(performance.now() - started).toFixed(0)} ms`);
  expect(outcomes.get("state.sqlite")?.state).toBe("taken");
  expect(lastRevisions.get("state.sqlite")).toBeString();
}, 60_000);

test("activation checks a retained-size database off-thread and awaits its verdict before stores open", async () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  const db = new Database(database.filename, { create: true });
  try {
    db.exec("CREATE TABLE filler(body BLOB)");
    db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000) INSERT INTO filler SELECT randomblob(4000) FROM n");
  } finally { db.close(); }
  expect(fs.statSync(database.filename).size).toBeGreaterThan(40_000_000);
  const helper = await import("@/lib/helperLease");
  const go = path.join(directory, "activation-go");
  const workerPath = path.join(directory, "held-activation-worker.ts");
  fs.writeFileSync(workerPath, `import fs from "node:fs";
    while (!fs.existsSync(${JSON.stringify(go)})) await Bun.sleep(1);
    await import(${JSON.stringify(path.resolve("src/lib/stateBackup.worker.ts"))});
  `);
  const spawn = helper.spawnLeasedHelper;
  const progress = loopProgressProbe();
  let started = false;
  const launch = spyOn(helper, "spawnLeasedHelper").mockImplementation((name, spec, ...rest) => {
    started = true;
    const child = spawn(name, { ...spec, command: process.execPath, args: [workerPath] }, ...rest);
    return child;
  });
  progress.arm(() => { fs.writeFileSync(go, "release"); });
  const completed: Array<[number, number]> = [];
  try {
    await progress.run(() => checkStateDatabasesBeforeStores(directory, (done: number, total: number) => {
      completed.push([done, total]);
    }));
    const databaseCount = stateDatabases(directory).length;
    expect(completed).toEqual(Array.from({ length: databaseCount }, (_, index) => [index + 1, databaseCount]));
    expect(started).toBe(true);
    expect(readStorageIncidents(directory)).toEqual([]);
    expect(fs.existsSync(database.filename)).toBe(true);
  } finally { launch.mockRestore(); }
}, 60_000);

test.if(process.platform === "linux" && fs.existsSync("/usr/bin/nice") && os.getPriority() < 19)(
  "the activation worker inherits Viewer priority and the backup worker yields CPU", async () => {
    const directory = sandbox();
    const observation = path.join(directory, "worker-priority");
    const workerPath = path.join(directory, "priority-worker.ts");
    fs.writeFileSync(workerPath, `import { writeFileSync } from "node:fs";
      import { getPriority } from "node:os";
      writeFileSync(${JSON.stringify(observation)}, String(getPriority()));
      await import(${JSON.stringify(path.resolve("src/lib/stateBackup.worker.ts"))});
    `);
    const helper = await import("@/lib/helperLease");
    const spawn = helper.spawnLeasedHelper;
    const launch = spyOn(helper, "spawnLeasedHelper").mockImplementation((name, spec, ...rest) =>
      spawn(name, { ...spec, args: [...spec.args.slice(0, -1), workerPath] }, ...rest));
    try {
      const viewerPriority = os.getPriority();
      await checkStateDatabasesBeforeStores(directory);
      expect(Number(fs.readFileSync(observation, "utf8"))).toBe(viewerPriority);
      await runBackupPassInWorker(directory, new Map());
      expect(Number(fs.readFileSync(observation, "utf8"))).toBe(Math.min(viewerPriority + 10, 19));
    } finally { launch.mockRestore(); }
  },
);

test("activation leaves a busy healthy database intact while the Viewer timers progress", async () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  const holder = new Database(database.filename, { create: true });
  holder.exec("CREATE TABLE kept(value TEXT)");
  holder.exec("INSERT INTO kept VALUES ('retained')");
  holder.exec("BEGIN EXCLUSIVE");
  const progress = loopProgressProbe();
  progress.arm();
  try {
    await progress.run(() => checkStateDatabasesBeforeStores(directory));
    expect(holder.inTransaction).toBe(true);
    expect(readStorageIncidents(directory)).toEqual([]);
    expect(fs.readdirSync(directory).some(name => name.includes(".corrupt-"))).toBe(false);
    expect(holder.query("SELECT value FROM kept").get()).toEqual({ value: "retained" });
  } finally { holder.exec("ROLLBACK"); holder.close(); }
}, 20_000);

test("an activation worker launch refusal stops store initialization without a recovery verdict", async () => {
  const directory = sandbox();
  const helper = await import("@/lib/helperLease");
  const launch = spyOn(helper, "spawnLeasedHelper").mockImplementation(() => { throw new Error("fixture launch refused"); });
  try {
    await expect(checkStateDatabasesBeforeStores(directory)).rejects.toThrow("fixture launch refused");
    expect(readStorageIncidents(directory)).toEqual([]);
  } finally { launch.mockRestore(); }
});

// Windows terminates the process immediately; this fixture delays POSIX SIGTERM.
test.if(process.platform !== "win32")("activation timeout awaits helper cleanup before stores can open", async () => {
  const directory = sandbox();
  const ready = path.join(directory, "ready");
  const ended = path.join(directory, "ended");
  const workerPath = path.join(directory, "delayed-exit-worker.ts");
  fs.writeFileSync(workerPath, `import fs from "node:fs";
    process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(ended)}, "ended"); process.exit(0); }, 30));
    fs.writeFileSync(${JSON.stringify(ready)}, "ready");
    process.stdin.resume(); setInterval(() => {}, 1000);
  `);
  const helper = await import("@/lib/helperLease");
  const spawn = helper.spawnLeasedHelper;
  const launch = spyOn(helper, "spawnLeasedHelper").mockImplementation((name, spec, ...rest) =>
    spawn(name, { ...spec, command: process.execPath, args: [workerPath] }, ...rest));
  const schedule = setTimeout;
  const accelerated = Object.assign((...parameters: Parameters<typeof setTimeout>) => {
    const [callback, ms, ...args] = parameters;
    if (ms !== 15 * 60_000) return schedule(callback, ms, ...args);
    return schedule(async () => {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(ready) && Date.now() < deadline) await Bun.sleep(1);
      callback(...args);
    }, 1);
  }, { __promisify__: schedule.__promisify__ }) as typeof setTimeout;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(accelerated);
  try {
    await expect(checkStateDatabasesBeforeStores(directory)).rejects.toThrow("was stopped");
    expect(fs.existsSync(ended)).toBe(true);
  } finally { timer.mockRestore(); launch.mockRestore(); }
}, 20_000);

test("a production store held across a fresh fallback writes into the new database, not the damaged one", () => {
  const directory = sandbox();
  const filename = path.join(directory, "handoff-queue.sqlite");
  const store = new SqliteHandoffQueueStore(filename);
  store.saveDrainingGenerations(["gen-before"]);
  checkpoint(filename);
  fs.writeFileSync(filename, Buffer.alloc(fs.statSync(filename).size, 0));

  const incidents = checkStateDatabasesAtActivation(directory, { now: new Date("2026-09-19T12:00:00Z") });
  expect(incidents.map((incident) => [incident.kind, incident.database])).toEqual([["database-fresh", "handoff-queue.sqlite"]]);

  store.saveDrainingGenerations(["gen-after"]);
  expect(store.loadDrainingGenerations()).toEqual(["gen-after"]);
  const fresh = new Database(filename, { readonly: true });
  try {
    expect(fresh.query("SELECT generation FROM handoff_draining_generations").all()).toEqual([{ generation: "gen-after" }]);
  } finally {
    fresh.close();
  }
  for (const name of incidents[0]!.corruptFiles) {
    expect(fs.readFileSync(path.join(directory, name)).includes("gen-after")).toBe(false);
  }
});

test("a set-aside database that opens here is put back only when its incident names a statement SQLite could not compile", () => {
  const recorded = (directory: string, detail: string) => writeJsonDurably(path.join(directory, "storage-incidents.json"), { version: 1, incidents: [{
    kind: "database-fresh", database: "state.sqlite", at: "2026-10-20T08:00:00.000Z", message: "earlier release", detail,
    corruptFiles: ["state.sqlite.corrupt-2026-10-20T08-00-00-000Z"], backup: null, backupAt: null, backupAgeMs: null,
  }] });
  const seedAside = (directory: string) => {
    const aside = path.join(directory, "state.sqlite.corrupt-2026-10-20T08-00-00-000Z");
    const db = new Database(aside);
    try {
      db.exec("CREATE TABLE kept(value TEXT)");
      db.exec("INSERT INTO kept VALUES ('before the set-aside')");
    } finally { db.close(); }
    return aside;
  };

  const compile = sandbox();
  const aside = seedAside(compile);
  recorded(compile, 'SQLITE_CORRUPT: malformed database schema (pipeline_refs_insert) - near "ORDER": syntax error');
  const incidents = checkStateDatabasesAtActivation(compile, { now: new Date("2026-10-21T12:00:00.000Z") });
  expect(incidents.map((incident) => [incident.kind, incident.detail])).toEqual([["database-recovered", 'pipeline_refs_insert: near "ORDER": syntax error']]);
  const restored = new Database(path.join(compile, "state.sqlite"), { readonly: true });
  try { expect(restored.query("SELECT value FROM kept").all()).toEqual([{ value: "before the set-aside" }]); } finally { restored.close(); }
  expect(fs.existsSync(aside)).toBe(true);

  const damage = sandbox();
  seedAside(damage);
  recorded(damage, "SQLITE_CORRUPT: database disk image is malformed");
  expect(checkStateDatabasesAtActivation(damage, { now: new Date("2026-10-21T12:00:00.000Z") })).toEqual([]);
  expect(fs.existsSync(path.join(damage, "state.sqlite"))).toBe(false);
});

test.each([true, false])("schema recovery preserves a concurrent row (live file exists: %s)", liveExists => {
  const directory = sandbox();
  const filename = path.join(directory, "state.sqlite");
  const asideName = "state.sqlite.corrupt-2026-10-20T08-00-00-000Z";
  const aside = new Database(path.join(directory, asideName));
  try {
    aside.exec("CREATE TABLE kept(value TEXT)");
    aside.exec("INSERT INTO kept VALUES ('recovered')");
  } finally { aside.close(); }
  writeJsonDurably(path.join(directory, "storage-incidents.json"), { version: 1, incidents: [{
    kind: "database-fresh", database: "state.sqlite", at: "2026-10-20T08:00:00.000Z", message: "earlier release",
    detail: 'SQLITE_CORRUPT: malformed database schema (pipeline_refs_insert) - near "ORDER": syntax error',
    corruptFiles: [asideName], backup: null, backupAt: null, backupAgeMs: null,
  }] });
  let writer: Database | null = liveExists ? new Database(filename) : null;
  try {
    writer?.exec("CREATE TABLE kept(value TEXT)");
    let raced = false;
    expect(() => checkStateDatabasesAtActivation(directory, {
      now: new Date("2026-10-21T12:00:00.000Z"),
      beforeSwapStep: step => {
        if (step === "recovery-lock") {
          if (!writer) {
            writer = new Database(filename);
            writer.exec("CREATE TABLE kept(value TEXT)");
          }
          writer.exec("INSERT INTO kept VALUES ('new work')");
          raced = true;
        }
      },
    })).toThrow(SchemaRecoveryError);
    expect(raced).toBe(true);
    const live = new Database(filename, { readonly: true });
    try { expect(live.query("SELECT value FROM kept").all()).toEqual([{ value: "new work" }]); } finally { live.close(); }
    expect(fs.existsSync(path.join(directory, asideName))).toBe(true);
    expect(fs.readdirSync(directory).some(name => name.includes(".replaced-"))).toBe(false);
  } finally { writer?.close(); }
});

test.each(["restore", "recovery-lock"] as const)("schema recovery refuses initialization after a %s failure and restores on the next start", stepToFail => {
  const directory = sandbox();
  const filename = path.join(directory, "state.sqlite");
  const asideName = "state.sqlite.corrupt-2026-10-20T08-00-00-000Z";
  const asidePath = path.join(directory, asideName);
  const aside = new Database(asidePath);
  try {
    aside.exec("CREATE TABLE kept(value TEXT)");
    aside.exec("INSERT INTO kept VALUES ('recovered')");
  } finally { aside.close(); }
  const original = fs.readFileSync(asidePath);
  writeJsonDurably(path.join(directory, "storage-incidents.json"), { version: 1, incidents: [{
    kind: "database-fresh", database: "state.sqlite", at: "2026-10-20T08:00:00.000Z", message: "earlier release",
    detail: 'SQLITE_CORRUPT: malformed database schema (pipeline_refs_insert) - near "ORDER": syntax error',
    corruptFiles: [asideName], backup: null, backupAt: null, backupAgeMs: null,
  }] });
  new Database(filename).close();
  let initialized = false;
  expect(() => {
    checkStateDatabasesAtActivation(directory, {
      now: new Date("2026-10-21T12:00:00.000Z"),
      beforeSwapStep: step => { if (step === stepToFail) throw new Error(`EACCES at ${step}`); },
    });
    initialized = true;
  }).toThrow(`EACCES at ${stepToFail}`);
  expect(initialized).toBe(false);
  expect(fs.readFileSync(asidePath)).toEqual(original);
  const incidents = checkStateDatabasesAtActivation(directory, { now: new Date("2026-10-21T12:00:01.000Z") });
  expect(incidents.map(incident => incident.kind)).toEqual(["database-recovered"]);
  const live = new Database(filename, { readonly: true });
  try { expect(live.query("SELECT value FROM kept").all()).toEqual([{ value: "recovered" }]); } finally { live.close(); }
  expect(fs.readFileSync(asidePath)).toEqual(original);
});

test.each([[true, false], [false, false], [true, true], [false, true]])(
  "schema recovery refuses a copy failure before validation (live file exists: %s, partial copy: %s)", (liveExists, partial) => {
  const directory = sandbox();
  const filename = path.join(directory, "state.sqlite");
  const asideName = "state.sqlite.corrupt-2026-10-20T08-00-00-000Z";
  const asidePath = path.join(directory, asideName);
  const aside = new Database(asidePath);
  try {
    aside.exec("CREATE TABLE kept(value TEXT)");
    aside.exec("INSERT INTO kept VALUES ('recovered')");
  } finally { aside.close(); }
  if (liveExists) new Database(filename).close();
  const original = fs.readFileSync(asidePath);
  writeJsonDurably(path.join(directory, "storage-incidents.json"), { version: 1, incidents: [{
    kind: "database-fresh", database: "state.sqlite", at: "2026-10-20T08:00:00.000Z", message: "earlier release",
    detail: 'SQLITE_CORRUPT: malformed database schema (pipeline_refs_insert) - near "ORDER": syntax error',
    corruptFiles: [asideName], backup: null, backupAt: null, backupAgeMs: null,
  }] });
  const copyFile = fs.copyFileSync;
  const copy = spyOn(fs, "copyFileSync").mockImplementation((from, to, ...rest) => {
    if (String(from) === asidePath) {
      if (partial) fs.writeFileSync(to, original.subarray(0, 100));
      throw new Error("ENOSPC preparing recovery");
    }
    return copyFile(from, to, ...rest);
  });
  let initialized = false;
  try {
    expect(() => {
      checkStateDatabasesAtActivation(directory, { now: new Date("2026-10-21T12:00:00.000Z") });
      seedTasks(directory, ["fresh work"]);
      initialized = true;
    }).toThrow(SchemaRecoveryError);
    expect(initialized).toBe(false);
    expect(fs.readFileSync(asidePath)).toEqual(original);
    expect(fs.existsSync(`${filename}.restoring`)).toBe(partial);
    if (partial) expect(fs.readFileSync(`${filename}.restoring`)).toEqual(original.subarray(0, 100));
    expect(fs.existsSync(filename)).toBe(liveExists);
  } finally { copy.mockRestore(); }
  expect(checkStateDatabasesAtActivation(directory, { now: new Date("2026-10-21T12:00:01.000Z") }).map(incident => incident.kind))
    .toEqual(["database-recovered"]);
  const live = new Database(filename, { readonly: true });
  try { expect(live.query("SELECT value FROM kept").all()).toEqual([{ value: "recovered" }]); } finally { live.close(); }
  expect(fs.readFileSync(asidePath)).toEqual(original);
});

test.each(["copy", "wal-copy", "wal-stat", "validation", "validation-unrecorded", "publication", "lost-verdict"] as const)("the Viewer refuses stores after a recovery %s failure, and a fresh worker rechecks the candidate", async failure => {
  const directory = sandbox();
  const filename = path.join(directory, "state.sqlite");
  const asideName = "state.sqlite.corrupt-2026-10-20T08-00-00-000Z";
  const asidePath = path.join(directory, asideName);
  const aside = new Database(asidePath);
  try {
    aside.exec("CREATE TABLE kept(value TEXT)");
    aside.exec("INSERT INTO kept VALUES ('recovered')");
  } finally { aside.close(); }
  new Database(filename).close();
  const original = fs.readFileSync(asidePath);
  if (failure !== "validation-unrecorded") writeJsonDurably(path.join(directory, "storage-incidents.json"), { version: 1, incidents: [{
    kind: "database-fresh", database: "state.sqlite", at: "2026-10-20T08:00:00.000Z", message: "earlier release",
    detail: 'SQLITE_CORRUPT: malformed database schema (pipeline_refs_insert) - near "ORDER": syntax error',
    corruptFiles: [asideName], backup: null, backupAt: null, backupAgeMs: null,
  }] });
  if (failure === "wal-copy" || failure === "wal-stat") fs.writeFileSync(`${asidePath}-wal`, Buffer.alloc(0));
  const workerPath = path.join(directory, "refused-worker.ts");
  fs.writeFileSync(workerPath, `import fs from "node:fs";
    import { Database } from "bun:sqlite";
    const lstat = fs.lstatSync;
    fs.lstatSync = (file, ...rest) => {
      if (${JSON.stringify(failure)} === "wal-stat" && String(file) === ${JSON.stringify(`${asidePath}-wal`)}) {
        throw Object.assign(new Error("EACCES checking recovery WAL"), { code: "EACCES" });
      }
      return lstat(file, ...rest);
    };
    const query = Database.prototype.query;
    Database.prototype.query = function(sql, ...rest) {
      if (${JSON.stringify(failure.startsWith("validation"))} && this.filename.endsWith(".restoring") && sql === "PRAGMA integrity_check") {
        throw Object.assign(new Error("I/O error validating recovery"), { code: "SQLITE_IOERR" });
      }
      return query.call(this, sql, ...rest);
    };
    if (${JSON.stringify(failure)} === "lost-verdict") process.stdout.write = () => { process.exit(73); };
    const copy = fs.copyFileSync;
    fs.copyFileSync = (from, to, ...rest) => {
      if ((${JSON.stringify(failure)} === "copy" && String(from) === ${JSON.stringify(asidePath)})
        || (${JSON.stringify(failure)} === "wal-copy" && String(from) === ${JSON.stringify(`${asidePath}-wal`)})) {
        fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 100));
        throw new Error("ENOSPC preparing recovery");
      }
      return copy(from, to, ...rest);
    };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(from).endsWith(".restoring")) throw new Error("EACCES publishing recovery");
      return rename(from, to);
    };
    await import(${JSON.stringify(path.resolve("src/lib/stateBackup.worker.ts"))});
  `);
  const helper = await import("@/lib/helperLease");
  const spawn = helper.spawnLeasedHelper;
  const launch = spyOn(helper, "spawnLeasedHelper").mockImplementation((name, spec, ...rest) =>
    spawn(name, { ...spec, command: process.execPath, args: [workerPath] }, ...rest));
  try {
    await expect(checkStateDatabasesBeforeStores(directory)).rejects.toThrow(
      failure === "copy" || failure === "wal-copy" ? "ENOSPC preparing recovery"
        : failure === "wal-stat" ? "EACCES checking recovery WAL"
          : failure.startsWith("validation") ? "I/O error validating recovery"
            : failure === "publication" ? "EACCES publishing recovery" : "the backup worker exited with 73");
    expect(fs.readFileSync(asidePath)).toEqual(original);
    expect(fs.existsSync(filename)).toBe(failure === "copy" || failure.startsWith("wal-") || failure.startsWith("validation"));
    expect(fs.existsSync(`${filename}.restoring`)).toBe(true);
    if (failure === "copy") expect(fs.readFileSync(`${filename}.restoring`)).toEqual(original.subarray(0, 100));
    if (failure === "wal-copy" || failure === "wal-stat") {
      expect(fs.readFileSync(`${filename}.restoring`)).toEqual(original);
      expect(fs.readFileSync(`${asidePath}-wal`)).toEqual(Buffer.alloc(0));
    }
  } finally { launch.mockRestore(); }
  // The next real activation starts a fresh worker, with no inherited verdict.
  await checkStateDatabasesBeforeStores(directory);
  const live = new Database(filename, { readonly: true });
  try {
    if (failure === "validation-unrecorded") {
      // A successful check without schema-failure evidence makes this set
      // ineligible. The worker must recheck rather than reuse its I/O failure.
      expect(live.query("SELECT name FROM sqlite_master").all()).toEqual([]);
      expect(fs.existsSync(`${filename}.restoring`)).toBe(false);
    } else expect(live.query("SELECT value FROM kept").all()).toEqual([{ value: "recovered" }]);
  } finally { live.close(); }
  expect(fs.readFileSync(asidePath)).toEqual(original);
}, 60_000);
