import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { lookupOriginalSend } from "@/lib/runtime/sendSettlement";
import { AgentRegistry, normalizeRegistry } from "./registry";
import { deliveryVersionSql } from "./registryDeliveryVersions";
import { hotRegistryRows, registryRowKeys, SqliteAgentRegistryStore } from "./sqliteRegistryStore";

let root: string, scratch: string;
beforeEach(() => {
  scratch = root = fs.mkdtempSync(path.join(os.tmpdir(), "registry-history-"));
  setSystemTime(new Date("2025-01-01T00:00:00Z"));
});
afterEach(() => {
  setSystemTime();
  fs.rmSync(scratch, { recursive: true, force: true });
});

function open() {
  return new AgentRegistry(path.join(root, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
}

function restart(code: string, env: Record<string, string> = {}) {
  const temp = fs.mkdtempSync(path.join(root, "reader-"));
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { AgentRegistry } from "./src/lib/agent/registry";
    import { cacheSizes } from "./src/lib/cacheTelemetry";
    import { lookupOriginalSend } from "./src/lib/runtime/sendSettlement";
    const reads = {};
    const registry = new AgentRegistry(process.env.FILE, undefined, undefined, {
      sqliteMode: "sqlite",
      onSqliteRowPayloadRead(c,n) { reads[c] = (reads[c] ?? 0) + n; }
    });
    try {
      const file = await registry.prepareReadOnlySnapshot();
      ${code}
    } finally { registry.close(); }
  `], { env: { ...process.env, HOME: temp, TMPDIR: temp, LLV_STATE_DIR: path.join(temp, "state"),
    XDG_CONFIG_HOME: path.join(temp, "config"), XDG_CACHE_HOME: path.join(temp, "cache"),
    XDG_STATE_HOME: path.join(temp, "xdg"), XDG_DATA_HOME: path.join(temp, "data"),
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", FILE: path.join(root, "agent-registry.json"), ...env } });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!);
}

test("same-key admission permits a single dispatch while open and after a year of settlement", async () => {
  const registry = open();
  try {
    const conversation = registry.ensureConversation("codex", "/sessions/target.jsonl", null);
    const send = () => registry.holdDelivery(conversation.id, "message", "same-key", "text", [], null, { operationId: "original" });
    const first = send();
    expect(send().id).toBe(first.id);
    expect(registry.beginDeliveryAttempt(first.id, first.generationId!)?.attempts).toBe(1);
    expect(registry.beginDeliveryAttempt(send().id, first.generationId!)).toBeNull();
    registry.recordDeliveryOutcome(first.id, "delivered");
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const view = await registry.prepareReadOnlySnapshot();
    expect(send()).toMatchObject({ id: first.id, state: "delivered" });
    expect(registry.beginDeliveryAttempt(first.id, first.generationId!)).toBeNull();
    expect(() => registry.holdDelivery(conversation.id, "changed", "same-key")).toThrow();
    expect(registryRowKeys(registry.readOnlySnapshot().heldDeliveries)).toEqual([first.id]);
    expect(lookupOriginalSend(view, { conversationId: conversation.id, clientMessageId: "same-key" }))
      .toMatchObject({ kind: "found", operationId: "original", receipt: { state: "delivered" } });
    expect(hotRegistryRows(view, "heldDeliveries")).toHaveLength(0);
  } finally { registry.close(); }
});

test("a fresh process finds the uncertain send by original key and resumes the complete open queue", () => {
  const registry = open();
  const conversation = registry.ensureConversation("codex", "/sessions/restart.jsonl", null);
  const keys = ["uncertain", "next", "last"];
  try {
    for (const key of keys) {
      const held = registry.holdDelivery(conversation.id, key, key, "text", [], null, { operationId: key });
      if (key === "uncertain") expect(registry.beginDeliveryAttempt(held.id, held.generationId!)?.state).toBe("delivery-uncertain");
    }
  } finally { registry.close(); }
  expect(restart(`
    const conversationId = process.env.RECIPIENT;
    const queue = registry.openDeliveries(conversationId);
    const recovered = lookupOriginalSend(file, { conversationId, clientMessageId: "uncertain" });
    const attempts = [];
    for (const delivery of queue) {
      const claim = registry.beginDeliveryAttempt(delivery.id, delivery.generationId);
      attempts.push(claim?.attempts ?? null);
      registry.recordDeliveryOutcome(delivery.id, "delivered");
    }
    console.log(JSON.stringify({ recovered, ids: queue.map(d => d.command.operationId), attempts,
      remaining: registry.openDeliveries(conversationId).length }));
  `, { RECIPIENT: conversation.id })).toMatchObject({
    ids: keys, attempts: [null, 1, 1], remaining: 0,
    recovered: { kind: "found", operationId: "uncertain", receipt: { state: "in-flight" } },
  });
});

function history(count: number) {
  const seed = new AgentRegistry(path.join(root, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = seed.ensureConversation("codex", "/sessions/history.jsonl", null);
  const receipt = seed.beginSpawn("codex", "/repo", { title: "fixture" });
  const pending = seed.holdDelivery(conversation.id, "open", "open", "text", [], null, { operationId: "open" });
  const file = seed.snapshot();
  seed.close();
  const owner = file.deliveryOperationOwners.open!;
  const at = new Date().toISOString();
  for (let i = 0; i < count; ++i) {
    const id = "history-" + i;
    const command = { ...pending.command, operationId: id };
    file.heldDeliveries[id] = { ...pending, command, id, clientMessageId: id, state: "delivered", deliveredAt: at };
    file.deliveryOperationOwners[id] = { ...owner, command, deliveryId: id, clientMessageId: id,
      terminalState: "delivered", terminalDisposition: "delivered", settledAt: at };
    file.receipts[id] = { ...receipt, launchId: id, clientAttemptId: id, state: "failed", error: "old failure" };
  }
  const filename = path.join(root, "agent-registry.sqlite");
  const create = () => new SqliteAgentRegistryStore(filename, { initialSnapshot: file, normalize: normalizeRegistry });
  create().close();
  return { filename, create };
}

const sample = `
  const before = { ...reads };
  const id = "history-3";
  const owner = file.deliveryOperationOwners[id];
  const receipt = file.receipts[id];
  const replay = registry.spawnReceiptForClientAttempt(id);
  const holders = cacheSizes().caches.filter(c => ["hot", "archive", "frozen.receipts", "frozen.deliveryOperationOwners",
    "frozen.heldDeliveries"].includes(c.name)).map(c => [c.name, c.count, c.bytes]).sort();
  console.log(JSON.stringify({ before, reads, owner, receipt, replay, holders,
    totals: [file.heldDeliveries, file.deliveryOperationOwners, file.receipts].map(rows => Object.keys(rows).length) }));
`;

test("old receipts and owners match eager answers with one indexed lookup per payload", () => {
  const { filename } = history(200);
  const result = restart(sample);
  const eager = restart(sample, { LLV_REGISTRY_EAGER_DELIVERIES: "1" });
  expect(result.owner).toMatchObject({ clientMessageId: "history-3", terminalState: "delivered" });
  expect(result.receipt).toMatchObject({ error: "old failure" });
  for (const field of ["owner", "receipt", "replay", "totals"]) expect(result[field]).toEqual(eager[field]);
  expect(result.replay.launchId).toBe("history-3");
  for (const kind of ["heldDeliveries", "deliveryOperationOwners", "receipts"]) {
    expect(result.before[kind]).toBeLessThanOrEqual(2);
    expect(result.reads[kind] - result.before[kind]).toBeWithin(1, 3);
    expect(eager.before[kind]).toBeGreaterThanOrEqual(200);
  }
  const db = new Database(filename, { readonly: true });
  try {
    const plan = db.query<{ detail: string }, [string, string, number]>("EXPLAIN QUERY PLAN " + deliveryVersionSql)
      .all("receipts", "history-3", 1).map(row => row.detail).join("\n");
    expect(plan).toContain("SEARCH registry_delivery_before");
    expect(plan).toContain("SEARCH registry_rows");
    expect(plan).not.toContain("SCAN registry_");
  } finally { db.close(); }
});

test("ten times the settled history retains the same open payloads and exposes every row", () => {
  const results = [100, 1000].map(count => {
    root = fs.mkdtempSync(path.join(scratch, "scale-"));
    history(count);
    const result = restart(sample);
    expect(result.totals).toEqual([count + 1, count + 1, count + 1]);
    return result.holders;
  });
  expect(results[0].map(([name, count]: [string, number]) => [name, count])).toEqual([
    ["archive", 0], ["frozen.deliveryOperationOwners", 1], ["frozen.heldDeliveries", 1], ["frozen.receipts", 1], ["hot", 0],
  ]);
  expect(results[1]).toEqual(results[0]);
  console.log("Delivery history retained at 100 and 1000 settled rows", JSON.stringify(results));
});

test("unread settled rows remain pinned through peer edits, replacement and deletion", async () => {
  const { create } = history(8);
  const reader = create(), writer = create();
  try {
    const old = (await reader.prepareReadOnlySnapshot()).file;
    const key = "history-3";
    writer.mutate(file => {
      file.receipts[key]!.error = "updated";
      file.deliveryOperationOwners[key]!.terminalReason = "changed";
      delete file.heldDeliveries[key];
    }, false);
    const changed = reader.readOnlySnapshot().file;
    writer.mutate(file => { delete file.receipts[key]; }, false);
    expect(reader.readOnlySnapshot().file.receipts[key]).toBeUndefined();
    expect(changed.receipts[key]?.error).toBe("updated");
    expect(changed.heldDeliveries[key]).toBeUndefined();
    expect(changed.deliveryOperationOwners[key]?.terminalReason).toBe("changed");
    expect(old.receipts[key]?.error).toBe("old failure");
    expect(old.heldDeliveries[key]?.id).toBe(key);
    expect(old.deliveryOperationOwners[key]?.terminalReason).toBeNull();
  } finally { reader.close(); writer.close(); }
});

test("replacement pins the prior value until journal expiry and a new view still sees every key", () => {
  const { filename, create } = history(8);
  const reader = create();
  const db = new Database(filename);
  try {
    const held = reader.readOnlySnapshot().file;
    const replacement = db.prepare(`INSERT OR REPLACE INTO registry_rows
      SELECT collection,row_key,json_set(value_json,'$.error',?),row_order
      FROM registry_rows WHERE collection='receipts' AND row_key=?`);
    replacement.run("first rewrite", "history-1");
    replacement.run("second rewrite", "history-2");
    expect(held.receipts["history-1"]?.error).toBe("old failure");
    db.run("DELETE FROM registry_changes WHERE seq < (SELECT MAX(seq) FROM registry_changes)");
    expect(() => held.receipts["history-2"]).toThrow("fresh snapshot");
    const fresh = reader.readOnlySnapshot().file;
    expect(registryRowKeys(fresh.receipts)).toHaveLength(9);
    expect(fresh.receipts["history-1"]?.error).toBe("first rewrite");
    expect(fresh.receipts["history-2"]?.error).toBe("second rewrite");
    expect(db.query("SELECT COUNT(*) AS n FROM registry_delivery_before").get()).toEqual({ n: 1 });
  } finally { db.close(); reader.close(); }
});
