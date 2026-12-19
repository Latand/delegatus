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
