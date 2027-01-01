import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspectMemoryCopy, LEGACY_BLOCK_BYTES } from "./role-memory-preflight";
import { SHADOW_BLOCK_MAX_BYTES } from "../src/lib/memory/roleSelect";

function fixture(check: (file: string, db: Database) => void) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "memory-inventory-"));
  const file = path.join(temp, "state.sqlite");
  const db = new Database(file, { create: true });
  try {
    db.exec(`CREATE TABLE state_collections(collection TEXT PRIMARY KEY,schema_version INTEGER);
      INSERT INTO state_collections VALUES ('role_memory',1),('role_memory_selection',1);
      CREATE TABLE state_rows(collection TEXT, row_key TEXT, value_json TEXT, PRIMARY KEY(collection,row_key));`);
    check(file, db);
  } finally { db.close(); fs.rmSync(temp, { recursive: true, force: true }); }
}

test("inventory finds every oversized attempt by bytes without emitting rule text or writing to the copy", () => {
  fixture((file, db) => {
    expect(LEGACY_BLOCK_BYTES).toBe(SHADOW_BLOCK_MAX_BYTES);
    expect(inspectMemoryCopy(file)).toMatchObject({ active: 0, selections: 0, needsReview: false });
    const put = (kind: string, key: string, row: unknown) =>
      db.query("INSERT INTO state_rows VALUES(?,?,?)").run(kind, key, JSON.stringify(row));
    put("role_memory", "r:a", { kind: "rule", state: "active", rule: "private-example" });
    const select = (attempt: number, block: string) => put("role_memory_selection", JSON.stringify(["sample", "build", attempt]),
      { pipelineId: "sample", stageId: "build", attempt, block });
    select(1, "ї".repeat(12_000));
    select(2, "ї".repeat(12_000) + "!");
    select(3, "private-example".repeat(2_000));
    put("pipelines", "sample", { state: "paused", runs: [{ stageId: "build", attempts: [{ n: 2, state: "running" }] }] });
    const before = fs.readFileSync(file);
    const report = inspectMemoryCopy(file);
    expect(report).toMatchObject({
      legacyBytes: 24_000, active: 1, selections: 3, needsReview: true,
      oversized: [{ attempt: 2, bytes: 24001, pipeline: "paused", stage: "running" }, { attempt: 3, stage: "unknown" }],
    });
    expect(report.oversized).toHaveLength(2);
    expect(JSON.stringify(report)).not.toContain("private-example");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});

test("incomplete or malformed data cannot produce an empty inventory", () => {
  fixture((file, db) => {
    const absent = file + ".absent";
    expect(() => inspectMemoryCopy(absent)).toThrow();
    expect(fs.existsSync(absent)).toBe(false);
    db.exec("INSERT INTO state_rows VALUES('role_memory_selection','bad','{}')");
    expect(() => inspectMemoryCopy(file)).toThrow();
    db.exec("DELETE FROM state_rows; DELETE FROM state_collections WHERE collection='role_memory'");
    expect(() => inspectMemoryCopy(file)).toThrow();
  });
});

test("a checkpointed WAL backup keeps exactly its original directory contents", () => {
  fixture((file, db) => {
    db.exec("PRAGMA journal_mode=WAL");
    db.query("INSERT INTO state_rows VALUES(?,?,?)").run("role_memory_selection", JSON.stringify(["lane", "run", 1]),
      JSON.stringify({ pipelineId: "lane", stageId: "run", attempt: 1, block: "ї".repeat(12_001) }));
    expect(() => inspectMemoryCopy(file)).toThrow("standalone backup");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const destination = fs.mkdtempSync(path.join(path.dirname(file), "backup #"));
    const copy = path.join(destination, "state.sqlite");
    fs.copyFileSync(file, copy);
    const before = fs.readFileSync(copy);
    expect(inspectMemoryCopy(copy).oversized).toMatchObject([{ bytes: 24_002 }]);
    expect(fs.readdirSync(destination)).toEqual(["state.sqlite"]);
    expect(fs.readFileSync(copy)).toEqual(before);
  });
});
