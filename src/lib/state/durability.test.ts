import { loopProgressProbe } from "@/lib/agent/registryLockHolderFixture";
import { Database } from "bun:sqlite";
import type { Subprocess } from "bun";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, setSystemTime, test, spyOn } from "bun:test";

import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { readReaperReport } from "@/lib/reaperRuntime";

import { SqliteHandoffQueueStore } from "@/lib/runtime/handoffQueueStore";
import { loadTasks, mutateTasks } from "@/lib/tasks/store";
import { checkStateDatabasesBeforeStores } from "@/lib/viewerInstrumentation";

import {
  backupsDue,
  backupDatabase,
  SchemaRecoveryError,
  checkDatabaseAtActivation,
  checkStateDatabasesAtActivation,
  checkpointHotStateRollbackMirrorsInWorker,
  listBackups,
  pruneBackups,
  raiseStorageIncidentCard,
  readStorageIncidents,
  runBackupPass,
  runBackupPassInWorker,
  removeDeadStateFiles,
  storageIncidentTaskText,
  stateDatabases,
  sweepStaleTempFiles,
  type StateDatabase,
  type StorageIncident,
} from "./durability";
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
  const second = backupDatabase(database, { backupDirectory: backupDirectory(directory), now: new Date("2026-09-19T11:00:00Z") });
  expect(second.state).toBe("taken");
  seedTasks(directory, ["older", "newer", "lost"]);
  checkpoint(database.filename);
  /* The newest backup is itself damaged: the fallback skips it. */
  if (second.state !== "taken") throw new Error("unreachable");
  overwrite(second.file, 0, Buffer.alloc(100, 0x41));
  const third = backupDatabase(database, { backupDirectory: backupDirectory(directory), now: new Date("2026-09-19T12:00:00Z") });
  expect(third.state).toBe("taken");
  if (third.state !== "taken") throw new Error("unreachable");
  overwrite(third.file, 0, Buffer.alloc(100, 0x41));
  /* Now damage the live copy: a page in the middle of the file. */
  const size = fs.statSync(database.filename).size;
  overwrite(database.filename, 4096, Buffer.alloc(Math.min(8192, size - 4096), 0xff));

  const incidents = checkStateDatabasesAtActivation(directory, { now: new Date("2026-09-19T12:30:00Z") });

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
  expect(readStorageIncidents(directory, { now: new Date("2026-09-19T12:31:00Z") })).toEqual([incident!]);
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

test.skipIf(process.platform !== "linux")("task preparation publishes a readable backup at a 400-byte state path", () => {
  const root = fs.realpathSync(sandbox());
  const padding = 400 - Buffer.byteLength(root) - 2;
  const directory = path.join(root, "x".repeat(Math.floor(padding / 2)), "y".repeat(Math.ceil(padding / 2)));
  fs.mkdirSync(directory, { recursive: true });
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { prepareTaskRows } from ${JSON.stringify(path.join(import.meta.dir, "../tasks/store.ts"))};
    console.log(prepareTaskRows());
  `], { env: { ...process.env, LLV_STATE_DIR: directory }, timeout: 15000 });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(child.stdout.toString().trim()).toBe("0");
  expect(fs.existsSync(path.join(directory, "tasks-row-preparation.json"))).toBe(true);
  const backups = listBackups(backupDirectory(directory), "state.sqlite");
  expect(backups).toHaveLength(1);
  using copy = new Database(backups[0]!.file, { readonly: true });
  expect(copy.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
});

test("startup gives VACUUM INTO a missing file in a private directory", () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  probeDatabase(database.filename, ["before"]);
  const query = Database.prototype.query;
  const backups = backupDirectory(directory);
  fs.mkdirSync(backups, { recursive: true, mode: 0o755 });
  let directoryMode: number | undefined;
  const guard = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
    const statement = query.call(this, sql);
    if (sql === "VACUUM INTO ?") {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        const file = String(args[0]);
        directoryMode = fs.statSync(path.dirname(file)).mode & 0o777;
        if (fs.existsSync(file)) throw new Error("output file already exists");
        return run(...args);
      };
    }
    return statement;
  } as typeof query);
  try {
    const result = backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T10:00:00Z") });
    if (result.state !== "taken") throw new Error(JSON.stringify(result));
    expect(probeLabels(result.file)).toEqual(["before"]);
    expect(directoryMode).toBeDefined();
    if (process.platform !== "win32") {
      expect(directoryMode).toBe(0o700);
      expect(fs.statSync(result.file).mode & 0o777).toBe(0o600);
    }
  } finally { guard.mockRestore(); }
});

test("startup refuses a partial name collision without removing the other copy", () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  probeDatabase(database.filename, ["before"]);
  const backups = backupDirectory(directory);
  fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
  const partial = `state.sqlite.${NONCE}.partial`;
  fs.writeFileSync(path.join(backups, partial), "other copy");
  const uuid = spyOn(crypto, "randomUUID").mockReturnValue(NONCE as ReturnType<typeof crypto.randomUUID>);
  try {
    const result = backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T10:00:00Z") });
    expect(result).toMatchObject({ state: "failed", detail: expect.stringContaining("EEXIST") });
    expect(fs.readdirSync(backups)).toEqual([partial]);
    expect(fs.readFileSync(path.join(backups, partial), "utf8")).toBe("other copy");
  } finally { uuid.mockRestore(); }
});

test("a backup is skipped when nothing changed or it is not due, and taken after a change", () => {
  const directory = sandbox();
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
  expect(backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T11:00:00Z"), lastRevision: taken.revision }).state).toBe("unchanged");
  seedTasks(directory, ["a", "b"]);
  const revisions = new Map([["state.sqlite", taken.revision]]);
  expect(backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T10:20:00Z"), lastRevision: taken.revision }).state).toBe("not-due");
  expect(backupsDue(directory, revisions, new Date("2026-09-19T10:20:00Z"))).toEqual([]);
  expect(backupsDue(directory, revisions, new Date("2026-09-19T11:00:00Z"))).toEqual(["state.sqlite"]);
  const next = backupDatabase(database, { backupDirectory: backups, now: new Date("2026-09-19T11:00:00Z"), lastRevision: taken.revision });
  expect(next.state).toBe("taken");
  expect(fs.readdirSync(backups).filter((name) => name.endsWith(".sqlite"))).toHaveLength(2);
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
  const pass = await runBackupPass(directory, new Map(), { now: new Date("2026-09-19T10:00:00Z") });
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

test("a failure after the damaged files move aside records an incident and a card, and keeps the damaged files", async () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  seedTasks(directory, ["kept"]);
  expect((await runBackupPass(directory, new Map(), { now: new Date("2026-09-19T10:00:00Z") })).get("state.sqlite")?.state).toBe("taken");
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

test("a failing backup records an incident, once a day", async () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  fs.writeFileSync(database.filename, Buffer.alloc(8192, 0));
  const first = await runBackupPass(directory, new Map(), { now: new Date("2026-09-19T10:00:00Z") });
  expect(first.get("state.sqlite")?.state).toBe("failed");
  await runBackupPass(directory, new Map(), { now: new Date("2026-09-19T10:10:00Z") });
  const recorded = readStorageIncidents(directory, { now: new Date("2026-09-19T10:11:00Z") }).filter((incident) => incident.kind === "backup-failed");
  expect(recorded.map((incident) => incident.database)).toEqual(["state.sqlite"]);
  expect(recorded[0]?.message).toContain("There is no backup yet");
  await runBackupPass(directory, new Map(), { now: new Date("2026-09-20T10:00:01Z") });
  expect(readStorageIncidents(directory, { now: new Date("2026-09-20T10:01:00Z") }).filter((incident) => incident.kind === "backup-failed")).toHaveLength(2);
});

test("task preparation takes its own checked backup during a paced snapshot", async () => {
  const directory = sandbox();
  const tasks = path.join(directory, "tasks.json");
  seedTasks(directory, ["before"]);
  const { filename, name } = stateDatabase(directory);
  const writer = new Database(filename);
  try {
    writer.exec("CREATE TABLE filler(body); INSERT INTO filler VALUES(zeroblob(19000000))");
    setSystemTime(new Date("2026-09-19T10:00:01Z"));
    const sync = fs.fsyncSync;
    let during: string[] = [];
    const flush = spyOn(fs, "fsyncSync").mockImplementation(fd => {
      sync(fd);
      const size = fs.fstatSync(fd).size;
      if (size < 1024 ** 2 || size >= 19000000) return;
      flush.mockRestore();
      mutateTasks(rows => {
        rows[0]!.text = "written during copy";
        return { tasks: rows, result: undefined };
      }, tasks);
      during = fs.readdirSync(backupDirectory(directory)).filter(file => file.endsWith(".sqlite"));
    });
    const pass = await runBackupPass(directory, new Map(), { now: new Date("2026-09-19T10:00:00Z"), budgetBytes: 1 })
      .finally(() => flush.mockRestore());
    const paced = pass.get(name);
    if (paced?.state !== "taken") throw new Error(JSON.stringify(paced));
    expect(during).toHaveLength(1);
    expect(loadTasks(tasks)[0]?.text).toBe("written during copy");
    const files = [during[0]!, path.basename(paced.file)].sort();
    expect(fs.readdirSync(backupDirectory(directory)).sort()).toEqual(files);
    for (const file of files) {
      const copy = new Database(path.join(backupDirectory(directory), file), { readonly: true });
      try {
        expect(copy.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
        expect(copy.query("SELECT json_extract(value_json, '$.text') AS text FROM state_rows WHERE row_key='t:before'").get())
          .toEqual({ text: "task before" });
      } finally { copy.close(); }
    }
  } finally { setSystemTime(); writer.close(); }
});

test("a paced sweep leaves an active synchronous partial in place", async () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  seedTasks(directory, ["before"]);
  const sync = fs.fsyncSync;
  let pass: ReturnType<typeof runBackupPass> | undefined;
  const flush = spyOn(fs, "fsyncSync").mockImplementation(fd => {
    sync(fd);
    if (!fs.fstatSync(fd).isFile()) return;
    flush.mockRestore();
    pass = runBackupPass(directory, new Map(), { now: new Date("2026-09-19T11:00:00Z") });
  });
  const snapshot = backupDatabase(database, { backupDirectory: backupDirectory(directory), now: new Date("2026-09-19T10:00:00Z") });
  flush.mockRestore();
  const paced = (await pass)?.get(database.name);
  expect(snapshot.state).toBe("taken");
  expect(paced?.state).toBe("taken");
});

test("overlapping passes cannot replace a checked snapshot or overwrite its final name", async () => {
  const directory = sandbox();
  const database = stateDatabase(directory);
  const now = new Date("2026-09-19T10:00:00Z");
  const writer = new Database(database.filename, { create: true });
  try {
    writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE state_collections(revision CHECK(revision > 0)); INSERT INTO state_collections VALUES(1)");
    let other: ReturnType<typeof runBackupPass> | undefined;
    const rename = fs.renameSync;
    const publish = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from).endsWith(".partial")) {
        publish.mockRestore();
        writer.exec("PRAGMA ignore_check_constraints=ON; UPDATE state_collections SET revision=-1");
        other = runBackupPass(directory, new Map(), { now });
      }
      rename(from, to);
    });
    const first = await runBackupPass(directory, new Map(), { now }).finally(() => publish.mockRestore());
    const winner = first.get(database.name);
    expect((await other)?.get(database.name)?.state).toBe("failed");
    if (winner?.state !== "taken") throw new Error("expected the first snapshot");
    const copy = new Database(winner.file, { readonly: true });
    try {
      expect(copy.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(copy.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
      expect(copy.query("SELECT revision FROM state_collections").get()).toEqual({ revision: 1 });
    } finally { copy.close(); }

    // Startup migrations force a backup even at the same timestamp.
    const saved = fs.readFileSync(winner.file);
    writer.exec("UPDATE state_collections SET revision=2");
    const forced = { ...database, backup: { ...database.backup!, intervalMs: 0 } };
    expect(backupDatabase(forced, { backupDirectory: backupDirectory(directory), now }).state).toBe("failed");
    expect(fs.readFileSync(winner.file)).toEqual(saved);
    expect(fs.readdirSync(backupDirectory(directory))).toEqual([path.basename(winner.file)]);
  } finally { writer.close(); }
});

test.skipIf(process.platform === "win32")("directory sync failure preserves both protected generations and leaves a retry due", async () => {
  const directory = sandbox();
  const { filename, name } = stateDatabase(directory);
  const backups = backupDirectory(directory);
  const revisions = new Map<string, string>();
  const writer = new Database(filename, { create: true });
  const start = Date.parse("2026-09-19T10:00:00Z");
  async function take(hour: number) {
    writer.exec("UPDATE state_collections SET revision=revision+1");
    return (await runBackupPass(directory, revisions, { now: new Date(start + hour * HOUR), budgetBytes: 1 })).get(name);
  }
  try {
    writer.exec("CREATE TABLE state_collections(revision); INSERT INTO state_collections VALUES(0)");
    const first = await take(0), second = await take(1);
    if (first?.state !== "taken" || second?.state !== "taken") throw new Error("expected two initial snapshots");
    const saved = [first, second].map(copy => fs.readFileSync(copy.file));
    const sync = fs.fsyncSync;
    const inode = fs.statSync(backups).ino;
    let visible = 0;
    const flush = spyOn(fs, "fsyncSync").mockImplementation(fd => {
      const file = fs.fstatSync(fd);
      if (file.isDirectory() && file.ino === inode && !visible) {
        visible = fs.readdirSync(backups).filter(entry => entry.endsWith(".sqlite")).length;
        throw new Error("EIO syncing backup directory");
      }
      sync(fd);
    });
    expect(await take(2).finally(() => flush.mockRestore())).toEqual({ state: "failed", detail: "EIO syncing backup directory" });
    expect(visible).toBe(3);
    expect(fs.readdirSync(backups).sort()).toEqual([first, second].map(copy => path.basename(copy.file)));
    expect([first, second].map(copy => fs.readFileSync(copy.file))).toEqual(saved);
    expect(revisions.get(name)).toBe(second.revision);
    const retry = new Date(start + 2 * HOUR + 60_000);
    expect(readStorageIncidents(directory, { now: retry })[0]?.backup).toBe(path.basename(second.file));
    expect(backupsDue(directory, revisions, retry)).toEqual([name]);
    expect((await runBackupPass(directory, revisions, { now: retry })).get(name)?.state).toBe("taken");
  } finally { writer.close(); }
});

test.skipIf(process.platform === "win32").each(["startup", "paced"])("a killed %s copy leaves only its own unfinished files for the next pass to reclaim", async kind => {
  const directory = sandbox();
  const { filename, name } = stateDatabase(directory);
  const backups = backupDirectory(directory);
  const writer = new Database(filename, { create: true });
  const now = new Date("2026-09-19T10:00:00Z");
  const revisions = new Map<string, string>();
  try {
    writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE state_collections(revision); INSERT INTO state_collections VALUES(1)");
    const previous = (await runBackupPass(directory, revisions, { now })).get(name);
    if (previous?.state !== "taken") throw new Error("expected a previous snapshot");
    const saved = fs.readFileSync(previous.file);
    writer.exec("CREATE TABLE filler(body); INSERT INTO filler VALUES(zeroblob(19000000)); UPDATE state_collections SET revision=2");
    const child = path.join(directory, "interrupt.ts");
    fs.writeFileSync(child, `import fs from "node:fs";
      import { backupDatabase, runBackupPass, stateDatabases } from ${JSON.stringify(path.join(import.meta.dir, "durability.ts"))};
      const sync = fs.fsyncSync;
      fs.fsyncSync = fd => {
        sync(fd);
        if (fs.fstatSync(fd).size > 1024 ** 2) process.kill(process.pid, "SIGKILL");
      };
      const directory = process.env.LLV_STATE_DIR;
      const now = new Date("2026-09-19T11:00:00Z");
      if (${JSON.stringify(kind)} === "startup") {
        backupDatabase(stateDatabases(directory).find(db => db.name === "state.sqlite"), { backupDirectory: ${JSON.stringify(backups)}, now });
      } else await runBackupPass(directory, new Map(), { now });
    `);
    const killed = Bun.spawnSync([process.execPath, child], { timeout: 15000 });
    expect(killed.signalCode).toBe("SIGKILL");
    expect(fs.readdirSync(backups).some(file => file.endsWith(".partial"))).toBe(true);
    const retry = new Date(now.getTime() + HOUR + 60_000);
    // Start another process while the retry owns its partial and journal.
    const sync = fs.fsyncSync;
    let contender: string | undefined;
    const flush = spyOn(fs, "fsyncSync").mockImplementation(fd => {
      sync(fd);
      if (contender || fs.fstatSync(fd).size < 1024 ** 2) return;
      const worker = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../stateBackup.worker.ts")], {
        stdin: Buffer.from(JSON.stringify({ stateDirectory: directory, lastRevisions: [] })), timeout: 15000,
      });
      const { outcomes } = JSON.parse(worker.stdout.toString());
      contender = new Map<string, { state: string }>(outcomes).get(name)?.state;
    });
    const pass = await runBackupPass(directory, revisions, { now: retry }).finally(() => flush.mockRestore());
    const taken = pass.get(name);
    expect(contender).toBe("failed");
    if (taken?.state !== "taken") throw new Error("expected a successful retry");
    expect(fs.readdirSync(backups).sort()).toEqual([previous, taken].map(copy => path.basename(copy.file)));
    expect(fs.readFileSync(previous.file)).toEqual(saved);
    expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
  } finally { writer.close(); }
}, 30_000);

test.each(["success", "slow flush", "flush failure", "WAL growth", ...(process.platform === "win32" ? [] : ["linked WAL growth"])])("paced worker snapshot with %s", async (scenario) => {
  const directory = sandbox();
  const { filename, name } = stateDatabase(directory);
  const backups = backupDirectory(directory);
  const revisions = new Map<string, string>();
  const linked = scenario === "linked WAL growth";
  const source = linked ? path.join(directory, "actual.sqlite") : filename;
  const writer = new Database(source, { create: true });
  if (linked) fs.symlinkSync(source, filename);
  const mib = 1024 ** 2;
  try {
    writer.exec("PRAGMA page_size = 8192; PRAGMA journal_mode = WAL; CREATE TABLE data(body BLOB)");
    const previous = (await runBackupPass(directory, revisions, { now: new Date("2026-09-19T10:00:00Z") })).get(name);
    if (previous?.state !== "taken") throw new Error("expected an initial snapshot");
    const saved = fs.readFileSync(previous.file);
    const revision = revisions.get(name);
    writer.exec("INSERT INTO data VALUES (zeroblob(40000000)); CREATE TABLE tail(value); INSERT INTO tail VALUES (1)");

    const sizes: number[] = [];
    let clock = 0;
    const waits: [number, number][] = [];
    const time = spyOn(performance, "now").mockImplementation(() => clock);
    const sleep = spyOn(Bun, "sleepSync").mockImplementation(ms => {
      waits.push([sizes.length, Number(ms)]);
      clock += Number(ms);
    });
    const sync = fs.fsyncSync;
    const flush = spyOn(fs, "fsyncSync").mockImplementation(fd => {
      const file = fs.fstatSync(fd);
      if (file.isFile() && file.size > mib) {
        sizes.push(file.size);
        if (sizes.length === 1) {
          writer.exec("UPDATE tail SET value = 2");
          if (scenario === "slow flush") clock += 420;
        }
        if (sizes.length === 4) clock += 420; // Slow publication cannot pay for earlier steps.
        if (sizes.length === 2 && scenario === "flush failure") throw new Error("step flush failed");
      }
      sync(fd);
    });
    const wal = `${fs.realpathSync(source)}-wal`;
    const stat = fs.statSync;
    const growth = spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      const info = stat(file, options);
      if (info && file === wal && scenario.endsWith("WAL growth") && sizes.length >= 2) {
        return { ...info, size: Number(info.size) + 257 * mib };
      }
      return info;
    }) as typeof fs.statSync);
    const pass = await runBackupPass(directory, revisions, { now: new Date("2026-09-19T11:00:00Z") })
      .finally(() => { growth.mockRestore(); flush.mockRestore(); sleep.mockRestore(); time.mockRestore(); });
    const outcome = pass.get(name);
    expect(sizes[0]).toBeGreaterThan(0);
    expect(sizes[1]).toBeGreaterThan(sizes[0]);
    expect(sizes[1]).toBeLessThanOrEqual(32 * mib);
    expect(fs.readFileSync(previous.file)).toEqual(saved);
    const files = fs.readdirSync(backups).sort();
    if (scenario !== "success" && scenario !== "slow flush") {
      expect(outcome).toMatchObject({ state: "failed" });
      if (outcome?.state === "failed") expect(outcome.detail).toContain(scenario.endsWith("WAL growth") ? "WAL grew" : "step flush failed");
      expect(revisions.get(name)).toBe(revision);
      expect(files).toEqual([path.basename(previous.file)]);
    } else {
      if (outcome?.state !== "taken") throw new Error("expected a completed snapshot");
      const full = 16 * mib;
      const delay = (bytes: number) => Math.ceil(bytes * 1000 / (96 * mib));
      const expected: [number, number][] = [
        [1, delay(full)],
        [2, delay(full)],
        [3, delay(outcome.bytes - 2 * full)],
      ];
      expect(waits).toEqual(scenario === "slow flush" ? expected.slice(1) : expected);
      expect(sizes.slice(2)).toEqual([outcome.bytes, outcome.bytes]);
      expect(files).toEqual([path.basename(previous.file), path.basename(outcome.file)]);
      if (process.platform !== "win32") expect(fs.statSync(outcome.file).mode & 0o777).toBe(0o600);
      const copy = new Database(outcome.file, { readonly: true });
      try {
        expect(copy.query("SELECT value FROM tail").get()).toEqual({ value: 1 });
        expect(writer.query("SELECT value FROM tail").get()).toEqual({ value: 2 });
        expect(copy.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
      } finally { copy.close(); }
    }
    expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
  } finally { writer.close(); }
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

test("outside success covers both stores until the hourly reserve, even across a worker restart", async () => {
  const directory = sandbox();
  const names = ["state.sqlite", "agent-registry.sqlite"];
  for (const name of names) {
    const db = new Database(path.join(directory, name), { create: true });
    try { db.exec("CREATE TABLE state_collections(revision); INSERT INTO state_collections VALUES(1)"); }
    finally { db.close(); }
  }
  const start = Date.parse("2026-09-19T10:00:00Z");
  const at = (minute: number) => new Date(start + minute * 60_000);
  const marker = path.join(directory, "success");
  const settings = path.join(directory, "state-backup-settings.json");
  const revisions = new Map<string, string>();
  const due = (minute: number) => backupsDue(directory, revisions, at(minute));
  fs.writeFileSync(settings, JSON.stringify({ offsiteCopyMarker: marker }));
  fs.writeFileSync(marker, "");
  fs.utimesSync(marker, at(0), at(0));
  expect(due(0)).toEqual(names);
  await runBackupPass(directory, revisions, { now: at(0) });
  expect(due(42)).toEqual([]);
  expect(due(43)).toEqual(names);
  fs.utimesSync(marker, at(60), at(60));
  expect(due(59)).toEqual(names); // Future marker.
  expect(due(60)).toEqual([]);
  const restarted = (minute: number) => {
    const child = Bun.spawnSync([process.execPath, "-e", `
      import { runBackupPass } from "./src/lib/state/durability";
      const result = await runBackupPass(process.env.LLV_STATE_DIR, new Map(), { now: new Date(${+at(minute)}) });
      console.log(JSON.stringify([...result.values()].slice(0, 2).map(row => row.state)));
    `], { env: { ...process.env, LLV_STATE_DIR: directory }, stdout: "pipe", stderr: "pipe" });
    if (child.exitCode) throw new Error(child.stderr.toString());
    return JSON.parse(child.stdout.toString());
  };
  expect(restarted(102)).toEqual(["not-due", "not-due"]);
  // A failed outside job leaves the last success untouched.
  expect(restarted(103)).toEqual(["taken", "taken"]);
  expect(due(104)).toEqual([]);
  fs.utimesSync(marker, at(462), at(462));
  expect(due(462)).toEqual([]);
  expect(due(463)).toEqual(names);
  fs.unlinkSync(marker);
  expect(due(462)).toEqual(names);
  fs.writeFileSync(settings, "{");
  expect(due(462)).toEqual(names);
  expect(due(-1)).toEqual(names);
});

test("a staggered receipts pass after restart keeps hourly coverage when outside renewal fails", async () => {
  const directory = sandbox();
  const names = ["state.sqlite", "agent-registry.sqlite"];
  const at = (minute: number) => new Date(Date.parse("2026-09-19T10:00:00Z") + minute * 60_000);
  for (const name of names) {
    const db = new Database(path.join(directory, name), { create: true });
    try { db.exec("CREATE TABLE state_collections(revision); INSERT INTO state_collections VALUES(1)"); }
    finally { db.close(); }
  }
  await runBackupPass(directory, new Map(), { now: at(-120) });
  const marker = path.join(directory, "success");
  fs.writeFileSync(path.join(directory, "state-backup-settings.json"), JSON.stringify({ offsiteCopyMarker: marker }));
  fs.writeFileSync(marker, "");
  fs.utimesSync(marker, at(0), at(0));
  const receipts = new Database(path.join(directory, "mcp-receipts.sqlite"), { create: true });
  try { receipts.exec("CREATE TABLE receipts(n)"); } finally { receipts.close(); }
  const checkCoverage = (minute: number) => {
    for (const name of names) {
      const local = listBackups(path.join(directory, "backups", "sqlite"), name)[0]!.at;
      expect(+at(minute) - Math.max(local, fs.statSync(marker).mtimeMs)).toBeLessThan(HOUR);
    }
  };
  const pass = (start: number) => {
    const worker = Bun.spawnSync([process.execPath, "-e", `
      import { runBackupPass } from "./src/lib/state/durability";
      const result = await runBackupPass(process.env.LLV_STATE_DIR, new Map(), { now: new Date(${+at(start)}) });
      for (const outcome of result.values()) if (outcome.state === "failed") throw Error(outcome.detail);
    `], { env: { ...process.env, LLV_STATE_DIR: directory }, stderr: "pipe" });
    if (worker.exitCode) throw new Error(worker.stderr.toString());
  };
  const due = (minute: number) => backupsDue(directory, new Map(), at(minute));
  expect(due(42)).toContain("mcp-receipts.sqlite");
  // The worker is occupied until 47.5. Intermediate ticks cannot dispatch.
  for (let minute = 42; minute <= 47.5; minute += 0.25) checkCoverage(minute);
  pass(42);
  const queued = due(48);
  for (let minute = 48; minute < 61; minute += 0.25) checkCoverage(minute);
  if (queued.length) pass(48);
  checkCoverage(61);
  expect(due(61)).toEqual([]);
});

function hourlyStore(name: string) {
  const directory = sandbox(), backups = backupDirectory(directory);
  const at = (minute: number) => new Date(Date.parse("2026-10-15T12:00:00Z") + minute * 60_000);
  const marker = path.join(directory, "success");
  fs.writeFileSync(path.join(directory, "state-backup-settings.json"), JSON.stringify({ offsiteCopyMarker: marker }));
  fs.writeFileSync(marker, "");
  fs.utimesSync(marker, at(-70), at(-70));
  const filename = path.join(directory, name);
  const db = new Database(filename, { create: true });
  try { db.exec("CREATE TABLE state_collections(revision); INSERT INTO state_collections VALUES(1)"); }
  finally { db.close(); }
  return { directory, backups, at, filename };
}

test.each(["state.sqlite", "agent-registry.sqlite"])("clock catch-up preserves actual backup order for %s", async name => {
  const { directory, backups, at, filename } = hourlyStore(name);
  const write = (revision: number) => {
    const db = new Database(filename);
    try { db.query("UPDATE state_collections SET revision=?").run(revision); } finally { db.close(); }
  };
  const pass = async (minute: number) => {
    expect((await runBackupPass(directory, new Map(), { now: at(minute) })).get(name)?.state).toBe("taken");
  };
  await pass(40);
  write(2);
  await pass(0);
  write(3);
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { backupsDue, listBackups, runBackupPass } from "./src/lib/state/durability";
    const directory = process.env.LLV_STATE_DIR, revisions = new Map(), refreshed = [];
    const order = listBackups(directory + "/backups/sqlite", "${name}").map(copy => copy.at);
    for (let minute = 1; minute <= 61; minute++) {
      const now = new Date(${+at(0)} + minute * 60000);
      if (!backupsDue(directory, revisions, now).length) continue;
      const outcome = (await runBackupPass(directory, revisions, { now, budgetBytes: 1 })).get("${name}");
      if (outcome.state !== "taken") throw Error(JSON.stringify(outcome));
      refreshed.push(minute);
    }
    console.log(JSON.stringify({ order, refreshed }));
  `], { stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  fs.writeFileSync(filename, Buffer.alloc(8192, 0x41));
  const incident = checkStateDatabasesAtActivation(directory, { now: at(61) })[0];
  const restored = new Database(filename, { readonly: true });
  try {
    expect({
      ...JSON.parse(child.stdout.toString()), restored: restored.query("SELECT revision FROM state_collections").get(),
      age: incident?.backupAgeMs, kept: listBackups(backups, name).map(copy => copy.at),
    }).toEqual({ order: [+at(0), +at(40)], refreshed: [43], restored: { revision: 3 },
      age: 18 * 60_000, kept: [+at(43), +at(0)] });
  } finally { restored.close(); }
});

test("successive clock corrections retain the newest revisions across both backup writers", async () => {
  const name = "state.sqlite";
  const { directory, backups, at, filename } = hourlyStore(name);
  const database = stateDatabase(directory);
  for (const [index, minute] of [360, 240, 0, 60, 120].entries()) {
    const db = new Database(filename);
    try { db.query("UPDATE state_collections SET revision=?").run(index + 1); } finally { db.close(); }
    const now = at(minute);
    const outcome = index % 2 ? backupDatabase(database, { backupDirectory: backups, now })
      : (await runBackupPass(directory, new Map(), { now })).get(name);
    expect(outcome?.state).toBe("taken");
  }
  const copies = listBackups(backups, name);
  expect(copies.map(copy => copy.at)).toEqual([120, 60, 0, 240, 360].map(minute => +at(minute)));
  // Both displaced snapshots fall in the next four-hour bucket. The byte
  // limit must evict its survivor before the third actual generation.
  pruneBackups(backups, [database], { now: at(361), budgetBytes: copies[0]!.bytes * 3 });
  expect(listBackups(backups, name).map(copy => copy.at)).toEqual([+at(120), +at(60), +at(0)]);
  fs.writeFileSync(filename, Buffer.alloc(8192, 0x41));
  expect(checkStateDatabasesAtActivation(directory, { now: at(361) })[0]?.backup).toBe(copies[0]!.name);
});

test("a lost verification record sends a valid generation for one worker check", async () => {
  const name = "agent-registry.sqlite";
  const { directory, backups, at } = hourlyStore(name);
  const pass = (minute: number) => runBackupPass(directory, new Map(), { now: at(minute) });
  expect((await pass(0)).get(name)?.state).toBe("taken");
  const original = listBackups(backups, name);
  fs.writeFileSync(`${backups}.${name}.verified.json`, "{");
  expect(backupsDue(directory, new Map(), at(1))).toEqual([name]);
  expect((await pass(1)).get(name)?.state).toBe("not-due");
  expect(backupsDue(directory, new Map(), at(2))).toEqual([]);
  expect(listBackups(backups, name)).toEqual(original);
});

for (const healthy of [true, false]) test.each(["state.sqlite", "agent-registry.sqlite"])(
  `activation refuses damaged hourly coverage for %s across restart (healthy live store ${healthy})`, async name => {
  const { directory, backups, at, filename } = hourlyStore(name);
  for (const minute of [-120, -10]) {
    expect((await runBackupPass(directory, new Map(), { now: at(minute) })).get(name)?.state).toBe("taken");
  }
  const rejected = listBackups(backups, name)[0]!;
  const damage = Buffer.alloc(rejected.bytes, 0x41);
  fs.writeFileSync(rejected.file, damage);
  if (!healthy) fs.writeFileSync(filename, damage);
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { backupsDue, checkStateDatabasesAtActivation, runBackupPass } from "./src/lib/state/durability";
    const directory = process.env.LLV_STATE_DIR, now = new Date(${+at(0)});
    const incidents = checkStateDatabasesAtActivation(directory, { now });
    const due = backupsDue(directory, new Map(), now);
    const outcome = (await runBackupPass(directory, new Map(), { now })).get("${name}");
    console.log(JSON.stringify({ due, state: outcome.state, incidents }));
  `], { stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toMatchObject({ due: [name], state: "taken",
    incidents: healthy ? [] : [{ kind: "database-restored", backupAgeMs: 2 * HOUR }] });
  expect((await runBackupPass(directory, new Map(), { now: at(1) })).get(name)?.state).toBe("not-due");
  expect(listBackups(backups, name).map(copy => copy.at)).toEqual([+at(0), +at(-120)]);
  expect(backupsDue(directory, new Map(), at(1))).toEqual([]);
  const replacement = listBackups(backups, name)[0]!;
  expect(replacement.at).toBe(+at(0));
  const checked = new Database(replacement.file, { readonly: true });
  try {
    expect(checked.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(checked.query("SELECT revision FROM state_collections").get()).toEqual({ revision: 1 });
  } finally { checked.close(); }
  const kept = fs.readdirSync(backups).find(file => file.startsWith(rejected.name));
  expect(fs.readFileSync(path.join(backups, kept!))).toEqual(damage);
});

test("activation keeps the live files in place if a rejected backup cannot be set aside", () => {
  const directory = sandbox(), database = stateDatabase(directory);
  const now = new Date("2026-10-15T12:00:00Z");
  seedTasks(directory, ["sample"]);
  const copy = backupDatabase(database, { backupDirectory: backupDirectory(directory), now });
  if (copy.state !== "taken") throw new Error("expected a backup");
  const damage = Buffer.alloc(8192, 0x41);
  for (const file of [database.filename, copy.file]) fs.writeFileSync(file, damage);
  const rename = fs.renameSync;
  const fault = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (from === copy.file) throw new Error("backup rename refused");
    rename(from, to);
  });
  try {
    expect(() => checkStateDatabasesAtActivation(directory, { now })).toThrow("backup rename refused");
    for (const file of [database.filename, copy.file]) expect(fs.readFileSync(file)).toEqual(damage);
  } finally { fault.mockRestore(); }
  expect(checkStateDatabasesAtActivation(directory, { now })[0]?.kind).toBe("database-fresh");
  expect(listBackups(backupDirectory(directory), database.name)).toEqual([]);
});

for (const damaged of [true, false]) test.each(["state.sqlite", "agent-registry.sqlite"])(
  `rollback activation restores %s after clock correction ${damaged ? "with a damaged latest copy" : "and pruning"}`, async name => {
  const { directory, backups, at, filename } = hourlyStore(name);
  const times = damaged ? [40, 0] : [40, 0, 43, 86];
  for (const [index, minute] of times.entries()) {
    const db = new Database(filename);
    try { db.query("UPDATE state_collections SET revision=?").run(index + 1); } finally { db.close(); }
    expect((await runBackupPass(directory, new Map(), { now: at(minute) })).get(name)?.state).toBe("taken");
  }
  const copies = listBackups(backups, name);
  expect(copies.map(copy => copy.at)).toEqual((damaged ? [0, 40] : [86, 43, 0]).map(minute => +at(minute)));
  if (damaged) fs.writeFileSync(copies[0]!.file, Buffer.alloc(8192, 0x41));
  // A rollback release sees only the original timestamp-only filenames.
  const legacy = path.join(directory, "rollback");
  fs.mkdirSync(legacy);
  for (const file of fs.readdirSync(backups)) {
    if (/-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.sqlite$/.test(file)) {
      fs.copyFileSync(path.join(backups, file), path.join(legacy, file));
    }
  }
  fs.writeFileSync(filename, Buffer.alloc(8192, 0x41));
  const incident = checkStateDatabasesAtActivation(directory, { now: at(damaged ? 1 : 87), backupDirectory: legacy })[0];
  expect(incident?.kind).toBe("database-restored");
  if (!damaged) expect(incident?.backupAgeMs).toBe(60_000);
  const restored = new Database(filename, { readonly: true });
  try { expect(restored.query("SELECT revision FROM state_collections").get()).toEqual({ revision: damaged ? 1 : 4 }); }
  finally { restored.close(); }
});

test("clock correction can retry a failed displacement when the timestamp already has a copy", async () => {
  const name = "state.sqlite";
  const { directory, backups, at, filename } = hourlyStore(name);
  const pass = (minute: number) => runBackupPass(directory, new Map(), { now: at(minute) });
  for (const minute of [0, 60]) expect((await pass(minute)).get(name)?.state).toBe("taken");
  const latest = listBackups(backups, name)[0]!;
  const rename = fs.renameSync;
  const fail = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (from === latest.file) throw new Error("cannot move previous snapshot");
    rename(from, to);
  });
  const result = await pass(0).finally(() => fail.mockRestore());
  expect(result.get(name)).toEqual({ state: "failed", detail: "cannot move previous snapshot" });
  expect(listBackups(backups, name).map(copy => copy.at)).toEqual([+at(60), +at(0)]);
  expect(fs.existsSync(latest.file)).toBe(true);
  const db = new Database(filename);
  try { db.exec("UPDATE state_collections SET revision=2"); } finally { db.close(); }
  expect((await pass(0)).get(name)?.state).toBe("taken");
  expect(listBackups(backups, name).map(copy => copy.at)).toEqual([+at(0), +at(60), +at(0)]);
  fs.writeFileSync(filename, Buffer.alloc(8192, 0x41));
  expect(checkStateDatabasesAtActivation(directory, { now: at(1) })[0]?.backupAgeMs).toBe(60_000);
  const restored = new Database(filename, { readonly: true });
  try { expect(restored.query("SELECT revision FROM state_collections").get()).toEqual({ revision: 2 }); }
  finally { restored.close(); }
});

test("a previous numbered clock epoch keeps its order when timestamp-only publication resumes", async () => {
  const name = "state.sqlite";
  const { directory, backups, at } = hourlyStore(name);
  const pass = (minute: number) => runBackupPass(directory, new Map(), { now: at(minute) });
  expect((await pass(40)).get(name)?.state).toBe("taken");
  const first = listBackups(backups, name)[0]!;
  fs.copyFileSync(first.file, path.join(backups, "state-2026-10-15T12-00-00-000Z.g1.sqlite"));
  expect(listBackups(backups, name).map(copy => copy.at)).toEqual([+at(0), +at(40)]);
  expect(backupsDue(directory, new Map(), at(1))).toEqual([name]);
  expect((await pass(1)).get(name)?.state).toBe("taken");
  const copies = listBackups(backups, name);
  expect(copies.map(copy => copy.at)).toEqual([+at(1), +at(0), +at(40)]);
  expect(copies[0]!.name).toBe("state-2026-10-15T12-01-00-000Z.sqlite");
});

test.each(["state.sqlite", "agent-registry.sqlite"])("first corrected %s backup survives interrupted publication", async name => {
  const { directory, backups, at, filename } = hourlyStore(name);
  expect((await runBackupPass(directory, new Map(), { now: at(40) })).get(name)?.state).toBe("taken");
  const db = new Database(filename);
  try { db.exec("UPDATE state_collections SET revision=2"); } finally { db.close(); }
  const corrected = path.join(backups, name.replace(".sqlite", "-2026-10-15T12-00-00-000Z.sqlite"));
  const damage = Buffer.alloc(8192, 0x41);
  // Exit immediately after the directory sync that commits the corrected
  // file. The worker cannot run cleanup or write its verification cache.
  const child = Bun.spawnSync([process.execPath, "-e", `
    import fs from "node:fs";
    import { runBackupPass } from "./src/lib/state/durability";
    const sync = fs.fsyncSync;
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (process.platform === "win32" && to === ${JSON.stringify(corrected)}) process.exit(73);
    };
    fs.fsyncSync = fd => {
      sync(fd);
      if (fs.existsSync(${JSON.stringify(corrected)})) process.exit(73);
    };
    await runBackupPass(process.env.LLV_STATE_DIR, new Map(), { now: new Date(${+at(0)}) });
  `], { stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).toBe(73);
  // The synchronous writer verifies the file without the scheduled
  // worker's 15-minute reserve. Then check the exact preflight boundary.
  const database = stateDatabases(directory).find(db => db.name === name)!;
  expect(backupDatabase(database, { backupDirectory: backups, now: at(41) }).state).toBe("not-due");
  expect(backupsDue(directory, new Map(), at(42))).toEqual([]);
  const due = backupsDue(directory, new Map(), at(43));
  fs.writeFileSync(filename, damage);
  const incident = checkStateDatabasesAtActivation(directory, { now: at(61) })[0];
  expect(incident).toMatchObject({ kind: "database-restored", backupAgeMs: 61 * 60_000 });
  const restored = new Database(filename, { readonly: true });
  try { expect(restored.query("SELECT revision FROM state_collections").get()).toEqual({ revision: 2 }); }
  finally { restored.close(); }
  expect(due).toEqual([name]);
});

test("a stopped correction keeps the fallback behind a second clock change", async () => {
  const name = "state.sqlite";
  const { directory, backups, at } = hourlyStore(name);
  const pass = (minute: number) => runBackupPass(directory, new Map(), { now: at(minute) });
  expect((await pass(40)).get(name)?.state).toBe("taken");
  const rename = fs.renameSync;
  const fail = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(from).endsWith(".partial")) throw new Error("publication interrupted");
    rename(from, to);
  });
  const result = await pass(0).finally(() => fail.mockRestore());
  expect(result.get(name)).toEqual({ state: "failed", detail: "publication interrupted" });
  expect(listBackups(backups, name).map(copy => copy.at)).toEqual([+at(40)]);
  expect((await pass(-20)).get(name)?.state).toBe("taken");
  const [current, previous] = listBackups(backups, name);
  expect(current!.at).toBe(+at(-20));
  expect(previous!.at).toBe(+at(40));
  expect(previous!.rollbackLink! < current!.file).toBe(true);
  expect(fs.existsSync(previous!.rollbackLink!)).toBe(true);
});
