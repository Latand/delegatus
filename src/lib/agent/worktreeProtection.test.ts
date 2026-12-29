import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { normalizeRegistry } from "./registry";
import { buildWorktreeProtectionLookupQuery, SqliteAgentRegistryStore } from "./sqliteRegistryStore";
import { worktreeProtection } from "./worktreeProtection";
import { installDirectory, prepareDirectoryBatch } from "./registryDirectory";
import { buildRegistryPerformanceDataset, scaledRegistryPerformanceShape } from "./registryPerformanceDataset";
import { conversationCwdStatus } from "../pipelines/worktreeSweep";

const roots: string[] = [];
const stores: SqliteAgentRegistryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("retention reads compact current evidence without hydrating terminal deliveries or unrelated collections", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-protection-")); roots.push(root);
  const dataset = buildRegistryPerformanceDataset(root, scaledRegistryPerformanceShape(0.02));
  const counts: Record<string, number> = {};
  const store = new SqliteAgentRegistryStore(dataset.filename, {
    initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
    onRowPayloadRead: (kind, count) => { counts[kind] = (counts[kind] ?? 0) + count; },
  }); stores.push(store);
  const expected = worktreeProtection(store.readOnlySnapshot().file);
  for (const key of Object.keys(counts)) delete counts[key];
  const actual = store.worktreeProtectionSnapshot();
  expect(actual).toEqual(expected);
  expect(Object.keys(counts).sort()).toEqual(["conversations", "entries", "heldDeliveries"]);
  expect(counts.heldDeliveries).toBe(Object.keys(expected.heldDeliveries).length);
  expect(JSON.stringify(actual)).not.toContain("mcpServers");
  const at = Date.parse("2026-11-01T00:00:00Z");
  expect(conversationCwdStatus(actual, at, () => false)).toEqual(conversationCwdStatus(expected, at, () => false));
  const peer = new Database(dataset.filename);
  try {
    const first = Object.keys(expected.entries)[0]!;
    peer.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.cwd',?) WHERE collection='entries' AND row_key=?")
      .run("/changed-retention-cwd", first);
    expect(store.worktreeProtectionSnapshot()).toEqual(worktreeProtection(store.readOnlySnapshot().file));
  } finally { peer.close(); }
});

test("a view scoped to a directory holds everything the whole view holds at or below it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-protection-scoped-")); roots.push(root);
  const dataset = buildRegistryPerformanceDataset(root, scaledRegistryPerformanceShape(0.02));
  const store = new SqliteAgentRegistryStore(dataset.filename, {
    initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
  }); stores.push(store);
  const whole = store.worktreeProtectionSnapshot();
  const entries = Object.keys(whole.entries), conversations = Object.keys(whole.conversations)
    .filter(key => whole.conversations[key]!.generations?.length);
  const scope = "/scoped/namespace", sibling = `${scope}-sibling`;
  const placed = [scope, `${scope}/root`, `${scope}/root/nested`, sibling, "/scoped"];
  const peer = new Database(dataset.filename);
  const stamp = store.worktreeProtectionStamp();
  expect(store.worktreeProtectionStamp()).toBe(stamp);
  try {
    placed.forEach((cwd, index) => {
      peer.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.cwd',?) WHERE collection='entries' AND row_key=?")
        .run(cwd, entries[index]!);
      peer.query(`UPDATE registry_rows SET value_json=json_set(value_json,'$.generations[#-1].launchProfile.cwd',?,'$.migration',json(?))
        WHERE collection='conversations' AND row_key=?`).run(cwd, JSON.stringify({ intentId: "scoped", phase: "preparing", targetId: "target",
          revision: 1, error: null, updatedAt: "2026-11-01T00:00:00Z" }), conversations[index]!);
    });
  } finally { peer.close(); }
  // A peer's commit changes the stamp a cached view was taken under.
  expect(store.worktreeProtectionStamp()).not.toBe(stamp);
  const scoped = store.worktreeProtectionSnapshot([scope]);
  expect(Object.keys(scoped.entries).sort()).toEqual(entries.slice(0, 3).sort());
  expect(Object.keys(scoped.conversations).sort()).toEqual(conversations.slice(0, 3).sort());
  const at = Date.parse("2026-11-01T00:00:00Z");
  const inside = (file: ReturnType<typeof store.worktreeProtectionSnapshot>) => {
    const { held, deferred } = conversationCwdStatus(file, at, () => false, undefined, false);
    return [...held, ...deferred].filter(cwd => cwd === scope || cwd.startsWith(`${scope}/`)).sort();
  };
  expect(inside(scoped)).toEqual(inside(store.worktreeProtectionSnapshot()));
  expect(inside(scoped)).toEqual(placed.slice(0, 3));
  expect(store.worktreeProtectionSnapshot([scope])).toEqual(scoped);
  scoped.entries[entries[0]!]!.cwd = sibling;
  expect(store.worktreeProtectionSnapshot([scope]).entries[entries[0]!]!.cwd).toBe(scope);
  const writer = new Database(dataset.filename);
  try {
    writer.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.cwd',?) WHERE collection='entries' AND row_key=?",
      [sibling, entries[0]!]);
    expect(Object.keys(store.worktreeProtectionSnapshot([scope]).entries)).toEqual(entries.slice(1, 3));
    expect(Object.keys(store.worktreeProtectionSnapshot([sibling]).entries)).toEqual([entries[0]!, entries[3]!]);
  } finally { writer.close(); }
  expect(store.worktreeProtectionSnapshot([])).toMatchObject({ entries: {}, conversations: {} });
});

test("a scoped read keeps the previous order across tied live and archived entries and notices a peer mid-read", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-protection-order-")); roots.push(root);
  const filename = path.join(root, "registry.sqlite");
  let during: (() => void) | undefined;
  let previous: string[] = [];
  const store = new SqliteAgentRegistryStore(filename, {
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry,
    onWorktreeProtectionQuery: kind => {
      const { sql, bindings } = buildWorktreeProtectionLookupQuery("registry_records", "entries", ["/root"]);
      if (kind === "entries") previous = peer.query<{ row_key: string }, string[]>(
        sql + " ORDER BY row_order").all(...bindings).map(row => row.row_key);
    },
    onRowPayloadRead: (kind, count) => {
      if (kind === "entries" && count && during) { const commit = during; during = undefined; commit(); }
    },
  }); stores.push(store);
  const peer = new Database(filename);
  try {
    for (let i = 0; i < 40; i++) {
      const key = "entry-" + i;
      peer.run("INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES ('entries',?,?,?)",
        [key, JSON.stringify({ cwd: "/root/" + (i % 3), status: "live", claimOwner: i === 0 ? "held" : null }), i % 2]);
    }
    peer.run("INSERT INTO registry_archive(collection,row_key,value_json,row_order) SELECT collection,row_key,value_json,row_order FROM registry_rows WHERE collection='entries' AND rowid%3=0");
    peer.run("INSERT INTO registry_cold SELECT collection,row_key,id FROM registry_archive WHERE collection='entries'");
    during = () => peer.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.cwd','/away')
      WHERE collection='entries' AND row_key NOT IN (SELECT row_key FROM registry_cold WHERE collection='entries')`);
    const first = store.worktreeProtectionSnapshot(["/root"]);
    expect(Object.keys(first.entries)).toEqual(previous);
    expect(previous).toHaveLength(40);
    const second = store.worktreeProtectionSnapshot(["/root"]);
    expect(Object.keys(second.entries)).toEqual(previous);
    expect(previous.length).toBeLessThan(40);
    expect(previous.length).toBeGreaterThan(0);
  } finally { peer.close(); }
});

test("one protection view pins all collections while a peer changes owners, and the next read sees the commit", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-protection-peer-")); roots.push(root);
  const dataset = buildRegistryPerformanceDataset(root, scaledRegistryPerformanceShape(0.02));
  const peer = new Database(dataset.filename);
  let change: (() => void) | null = null;
  const store = new SqliteAgentRegistryStore(dataset.filename, {
    initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
    onRowPayloadRead: (kind, count) => { if (kind === "entries" && count && change) { const run = change; change = null; run(); } },
  }); stores.push(store);
  try {
    const before = worktreeProtection(store.readOnlySnapshot().file);
    const entry = Object.keys(before.entries)[0]!;
    const conversation = Object.keys(before.conversations)[0]!;
    change = () => peer.transaction(() => {
      peer.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.cwd',?) WHERE collection='entries' AND row_key=?")
        .run("/fresh-owner", entry);
      peer.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.turn.state','busy') WHERE collection='conversations' AND row_key=?")
        .run(conversation);
    })();
    expect(store.worktreeProtectionSnapshot()).toEqual(before);
    expect(change).toBeNull();
    expect(store.worktreeProtectionSnapshot()).toEqual(worktreeProtection(store.readOnlySnapshot().file));
  } finally { peer.close(); }
});

test("legacy missing delivery state and corrupt image reservations keep the established normalization", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-protection-legacy-")); roots.push(root);
  const filename = path.join(root, "registry.sqlite");
  const store = new SqliteAgentRegistryStore(filename, {
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry,
  }); stores.push(store);
  const peer = new Database(filename);
  try {
    for (const [index, state] of [undefined, null, "held", "assigned", "delivery-uncertain", "delivered", "failed"].entries()) {
      const key = `legacy-${index}`;
      peer.query("INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES ('heldDeliveries',?,?,?)")
        .run(key, JSON.stringify({ id: key, conversationId: "conversation_legacy", state, text: "Continue" }), index);
    }
    peer.query("INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES ('heldDeliveries',?,?,?)")
      .run("corrupt", JSON.stringify({ id: "corrupt", conversationId: "conversation_legacy", state: "assigned", payloadKind: "runtime-images", runtimeImages: [] }), 8);
    const expected = worktreeProtection(store.readOnlySnapshot().file);
    expect(store.worktreeProtectionSnapshot()).toEqual(expected);
    expect(Object.keys(expected.heldDeliveries)).toEqual(["legacy-0", "legacy-1", "legacy-2", "legacy-3", "legacy-4"]);
    expect(expected.heldDeliveries.corrupt).toBeUndefined();
  } finally { peer.close(); }
});

test("a repaired malformed row can be read again through the same protection store", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-protection-repair-")); roots.push(root);
  const dataset = buildRegistryPerformanceDataset(root, scaledRegistryPerformanceShape(0.002));
  const store = new SqliteAgentRegistryStore(dataset.filename, {
    initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
  }); stores.push(store);
  const peer = new Database(dataset.filename);
  try {
    const original = peer.query<{ row_key: string; value_json: string }, []>(
      "SELECT row_key,value_json FROM registry_rows WHERE collection='entries' ORDER BY row_order LIMIT 1").get()!;
    peer.query("UPDATE registry_rows SET value_json='null' WHERE collection='entries' AND row_key=?").run(original.row_key);
    expect(() => store.worktreeProtectionSnapshot()).toThrow();
    peer.query("UPDATE registry_rows SET value_json=? WHERE collection='entries' AND row_key=?").run(original.value_json, original.row_key);
    expect(store.worktreeProtectionSnapshot()).toEqual(worktreeProtection(store.readOnlySnapshot().file));
    expect(store.worktreeProtectionSnapshot().entries[original.row_key]).toBeDefined();
  } finally { peer.close(); }
});

test("cold and peer-invalidated directory reads skip ordinary row bodies and still see new owners", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "directory-facts-")); roots.push(root);
  const filename = path.join(root, "registry.sqlite");
  let reads = 0;
  const open = () => new SqliteAgentRegistryStore(filename, {
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry,
    onRowPayloadRead: (kind, count) => { if (kind === "entries" || kind === "conversations") reads += count; },
  });
  const seed = open();
  seed.close();
  const peer = new Database(filename);
  try {
    const put = peer.prepare("INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES(?,?,?,?)");
    for (let i = 0; i < 12; i++) {
      const cwd = "/fixture/" + i;
      put.run("entries", "entry-" + i, JSON.stringify({ cwd, status: "dead", pad: "x".repeat(2000) }), i);
      put.run("conversations", "conversation-" + i, JSON.stringify({ engine: "codex", turn: { state: "idle" },
        generations: [{ id: "generation-" + i, path: cwd + ".jsonl", launchProfile: { cwd, title: "x".repeat(2000) } }] }), i);
    }
    peer.exec("INSERT INTO registry_archive(collection,row_key,value_json,row_order) SELECT collection,row_key,value_json,row_order FROM registry_rows WHERE row_order<8; INSERT INTO registry_cold SELECT collection,row_key,id FROM registry_archive");
    put.run("receipts", "receipt", "{}", 0);
    const reader = open(); stores.push(reader);
    const expected = reader.worktreeProtectionSnapshot();
    const read = () => {
      reads = 0;
      const snapshot = reader.worktreeProtectionSnapshot(["/fixture", "/absent"]);
      expect(reads).toBe(0);
      return snapshot;
    };
    expect(read()).toEqual(expected);
    peer.run("UPDATE registry_rows SET value_json=? WHERE collection='receipts'", [JSON.stringify({ state: "completed" })]);
    expect(read()).toEqual(expected);
    peer.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.cwd','/away') WHERE collection='entries' AND row_key='entry-1'");
    expect(read().entries["entry-1"]).toBeUndefined();
    peer.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.turn.state','busy') WHERE collection='conversations' AND row_key='conversation-2'");
    expect(read().conversations["conversation-2"]?.turn?.state).toBe("busy");
    // A structured owner needs the full validator. Corrupt evidence must
    // still stop cleanup, and a later repair must take effect immediately.
    const survivors = (value: unknown) => peer.run(`UPDATE registry_rows
      SET value_json=json_set(value_json,'$.structuredTerminationSurvivors',json(?))
      WHERE collection='entries' AND row_key='entry-2'`, [JSON.stringify(value)]);
    survivors([{ pid: -1 }]);
    expect(() => reader.worktreeProtectionSnapshot(["/fixture"])).toThrow("survivor identity");
    survivors([{ pid: 42, startIdentity: "fixture" }]);
    reads = 0;
    const repaired = reader.worktreeProtectionSnapshot(["/fixture"]);
    expect(reads).toBe(1);
    expect(repaired.entries["entry-2"]).toEqual(reader.worktreeProtectionSnapshot().entries["entry-2"]);
  } finally { peer.close(); }
});

test("directory backfill follows peer changes on either side of its cursor and never publishes a failed range", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "directory-backfill-")); roots.push(root);
  const filename = path.join(root, "registry.sqlite");
  const options = { initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }), normalize: normalizeRegistry };
  new SqliteAgentRegistryStore(filename, options).close();
  const db = new Database(filename);
  const writer = new SqliteAgentRegistryStore(filename, { ...options, existingWriter: true });
  const reader = new SqliteAgentRegistryStore(filename, { ...options, readOnly: true });
  try {
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<520)
      INSERT INTO registry_rows SELECT 'entries',printf('%04d',i),json_object('cwd','/root/'||i,'status','dead'),i FROM n`);
    db.transaction(() => {
      installDirectory(db);
      expect(prepareDirectoryBatch(db)).toBeFalse();
    }).immediate();
    const checkpoint = () => db.query("SELECT last_key FROM registry_directory_progress").get();
    expect(checkpoint()).toEqual({ last_key: "0255" });
    db.exec(`UPDATE registry_rows SET row_key='0000a' WHERE row_key='0519';
      UPDATE registry_rows SET value_json=json_set(value_json,'$.cwd','/outside') WHERE row_key='0000';
      DELETE FROM registry_rows WHERE row_key IN ('0001','0500');
      INSERT INTO registry_archive(collection,row_key,value_json,row_order)
        SELECT collection,row_key,json_set(value_json,'$.cwd','/root/archive'),row_order FROM registry_rows WHERE row_key='0020';
      INSERT INTO registry_cold SELECT collection,row_key,id FROM registry_archive;
      CREATE TRIGGER reject_batch BEFORE INSERT ON registry_directory_facts WHEN NEW.row_key='0400'
        BEGIN SELECT RAISE(ABORT,'fixture interrupted range'); END`);
    const read = () => reader.worktreeProtectionSnapshot(["/root"]).entries;
    const before = read();
    expect(before["0020"]?.cwd).toBe("/root/archive");
    expect(before["0000a"]?.cwd).toBe("/root/519");
    expect(before["0000"]).toBeUndefined();
    await expect(writer.prepareWorktreeProtectionIndexes()).rejects.toThrow("fixture interrupted range");
    expect(checkpoint()).toEqual({ last_key: "0255" });
    expect(db.query("SELECT 1 FROM registry_directory_facts WHERE row_key='0399'").get()).toBeNull();
    expect(read()).toEqual(before);
    db.exec("DROP TRIGGER reject_batch");
    await writer.prepareWorktreeProtectionIndexes();
    expect(checkpoint()).toBeNull();
    expect(read()).toEqual(before);
    db.exec("DELETE FROM registry_cold WHERE row_key='0020'");
    expect(read()["0020"]?.cwd).toBe("/root/20");
    db.exec("DROP TRIGGER registry_directory_registry_rows_delete; DELETE FROM registry_rows WHERE row_key='0020'");
    expect(read()["0020"]).toBeUndefined();
    await writer.prepareWorktreeProtectionIndexes();
    expect(read()["0020"]).toBeUndefined();
  } finally { reader.close(); writer.close(); db.close(); }
});
