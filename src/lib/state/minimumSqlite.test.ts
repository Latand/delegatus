/** The minimum-library substitution belongs only to this owned child.
 * Other collected files keep their native module, hook and version cache. */
import { expect, test } from "bun:test";
import path from "node:path";
import { Database } from "bun:sqlite";
import { sqliteRuntimeVersion } from "./schemaCompatibility";

test("minimum SQLite regressions run in an isolated process without changing the collecting process", async () => {
  const builtin = process.getBuiltinModule;
  const native = new Database(":memory:");
  const version = sqliteRuntimeVersion();
  try {
    const child = Bun.spawn([process.execPath, "test", "--preload", path.join(import.meta.dir, "minimumSqlite.preload.ts"),
      path.join(import.meta.dir, "minimumSqliteCases.fixture.ts"), "--timeout", "60000"], {
      stdout: "inherit", stderr: "inherit",
    });
    expect(await child.exited).toBe(0);
    expect(process.getBuiltinModule).toBe(builtin);
    expect(sqliteRuntimeVersion()).toBe(version);
    expect(native.query("SELECT sqlite_version() AS version").get()).toEqual({ version });
  } finally { native.close(); }
}, 300_000);

test("standalone Bun children use the minimum SQLite through all three loaders", () => {
  const child = Bun.spawnSync([process.execPath, "--preload", path.join(import.meta.dir, "minimumSqlite.preload.ts"), "-e", `
    import { Database } from "bun:sqlite";
    const versions = [Database, require("bun:sqlite").Database, process.getBuiltinModule("bun:sqlite").Database].map(Open => {
      const db = new Open(":memory:");
      try { return db.query("SELECT sqlite_version() AS version").get().version; }
      finally { db.close(); }
    });
    console.log(JSON.stringify(versions));
  `]);
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual(["3.39.4", "3.39.4", "3.39.4"]);
}, 300_000);

test("a worker that shares locks runs the minimum SQLite and sees one the main thread holds", () => {
  const child = Bun.spawnSync([process.execPath, "--preload", path.join(import.meta.dir, "minimumSqlite.preload.ts"), "-e", `
    import { Database } from "bun:sqlite";
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import { Worker } from "node:worker_threads";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "minimum-worker-"));
    const filename = path.join(root, "locked.sqlite");
    const db = new Database(filename);
    const ask = () => new Promise((resolve, reject) => {
      const worker = new Worker(\`
        const { parentPort, workerData } = require("node:worker_threads");
        const { Database } = require("bun:sqlite");
        const db = new Database(workerData);
        const version = db.query("SELECT sqlite_version() AS version").get().version;
        let read;
        try { read = db.query("SELECT count(*) AS n FROM held").get().n; } catch (error) { read = error.code; }
        db.close();
        parentPort.postMessage([version, read]);
      \`, { eval: true, name: "claude-delivery", workerData: filename });
      worker.once("error", reject);
      worker.once("message", reply => { resolve(reply); void worker.terminate(); });
    });
    try {
      db.exec("CREATE TABLE held(id INTEGER)");
      db.exec("BEGIN EXCLUSIVE");
      const held = await ask();
      db.exec("ROLLBACK");
      console.log(JSON.stringify([held, await ask()]));
    } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
  `]);
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual([["3.39.4", "SQLITE_BUSY"], ["3.39.4", 0]]);
}, 300_000);
