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

test("read-only inventory distinguishes bytes, active overrides and unresolved instructions without printing rule text", () => {
  fixture((file, db) => {
    expect(LEGACY_BLOCK_BYTES).toBe(SHADOW_BLOCK_MAX_BYTES);
    expect(inspectMemoryCopy(file)).toMatchObject({ active: 0, selections: 0, needsReview: false });
    const settings = file + ".settings";
    fs.writeFileSync(settings, "invalid");
    expect(inspectMemoryCopy(file, Date.now(), settings)).toMatchObject({ needsReview: true,
      rollout: { source: "invalid", blockTemporary: true, legacySelection: true } });
    fs.writeFileSync(settings, JSON.stringify({ version: 1, blockTemporary: true, legacySelection: false }));
    expect(inspectMemoryCopy(file, Date.now(), settings)).toMatchObject({ needsReview: false,
      rollout: { source: "configured", blockTemporary: true, legacySelection: false } });
    const put = (kind: string, key: string, row: unknown) =>
      db.query("INSERT INTO state_rows VALUES(?,?,?)").run(kind, key, JSON.stringify(row));
    const rule = (id: string, more: object) => put("role_memory", "r:" + id,
      { kind: "rule", state: "active", rule: "private-example", id, ...more });
    const ended = "2025-12-01T00:00:00.000Z", future = "2027-02-01T00:00:00.000Z";
    rule("a", { holdsOver: ["b"], conflictsWith: ["b"] });
    rule("b", { expiresAt: future, covers: ["a"] });
    rule("c", { expiresAt: ended });
    rule("d", { state: "archived", expiresAt: future });
    const select = (attempt: number, block: string) => put("role_memory_selection", JSON.stringify(["sample", "build", attempt]),
      { pipelineId: "sample", stageId: "build", attempt, block });
    select(1, "ї".repeat(12_000));
    select(2, "ї".repeat(12_000) + "!");
    select(3, "private-example".repeat(2_000));
    put("pipelines", "sample", { state: "paused", runs: [{ stageId: "build", attempts: [{ n: 2, state: "running" }] }] });
    const before = fs.readFileSync(file);
    const report = inspectMemoryCopy(file, Date.parse("2026-02-01T00:00:00.000Z"));
    expect(report).toMatchObject({
      legacyBytes: 24000, active: 3, selections: 3, needsReview: true,
      overrides: [{ id: "b", until: future, expired: false, covers: ["a"] }, { id: "c", until: ended, expired: true, covers: [] }],
      conflicts: [{ id: "a", holdsOver: ["b"], conflictsWith: ["b"] }],
      oversized: [{ attempt: 2, bytes: 24001, pipeline: "paused", stage: "running" }, { attempt: 3, stage: "unknown" }],
    });
    expect(report.oversized).toHaveLength(2);
    expect(JSON.stringify(report)).not.toContain("private-example");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});

test("a lasting operator amendment alone needs review before an older writer can change its text", () => {
  fixture((file, db) => {
    const at = "2025-04-12T15:00:00.000Z";
    const add = (id: string, state: string, operatorWord: unknown) => db.query("INSERT INTO state_rows VALUES('role_memory',?,?)")
      .run("r:" + id, JSON.stringify({ kind: "rule", rule: "private wording", id, state, operatorWord, ...(state === "merged" ? { mergedInto: "closed" } : {}) }));
    add("a", "archived", { at });
    add("b", "merged", { at });
    expect(inspectMemoryCopy(file)).toMatchObject({ operatorWords: [], needsReview: false });
    add("c", "active", { at, quote: { at, text: "private quote", messageRef: "private reference", conversationId: "private conversation" } });
    add("d", "active", { at });
    const before = fs.readFileSync(file);
    const report = inspectMemoryCopy(file);
    expect(report).toMatchObject({ operatorWords: ["c", "d"], overrides: [], conflicts: [], oversized: [], needsReview: true });
    expect(JSON.stringify(report)).not.toContain("private");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    add("e", "active", { at: "bad date" });
    expect(() => inspectMemoryCopy(file)).toThrow();
  });
});

test("downgrade inventory detects unedited message instructions, including a merged survivor", () => {
  fixture((file, db) => {
    const put = (id: string, extra: object = {}) => db.query("INSERT INTO state_rows VALUES('role_memory',?,?)")
      .run("r:" + id, JSON.stringify({ kind: "rule", rule: "private wording", id, state: "active", ...extra }));
    const source = { origin: "decision", messageRef: "private message", author: "typed" };
    put("a", { source, revisedBy: { by: "agent" } });
    put("b", { source, revisedBy: { by: "operator" }, wordingRevision: { by: "agent" } });
    put("c", { source: { origin: "decision", reviewId: "private form" } });
    expect(inspectMemoryCopy(file)).toMatchObject({ operatorWords: [], needsReview: false });
    put("d", { source, wordAt: "2025-04-12T15:00:00.000Z" });
    expect(inspectMemoryCopy(file)).toMatchObject({ operatorWords: ["d"], needsReview: true });
    put("e", { source, state: "merged", mergedInto: "f" });
    put("f", { state: "merged", mergedInto: "g", mergedFrom: ["e"] });
    put("g", { mergedFrom: ["f"] });
    put("h", { source, state: "merged", mergedInto: "i", revisedBy: { by: "agent" } });
    put("i", { mergedFrom: ["h"] });
    const report = inspectMemoryCopy(file);
    expect(report.operatorWords).toEqual(["d", "g"]);
    expect(JSON.stringify(report)).not.toContain("private");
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
