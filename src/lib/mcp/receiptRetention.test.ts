import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MCP_SETTLED_RECEIPT_RETENTION_MS,
  MCP_TOOL_NAMES,
  SqliteMcpReceiptStore,
  createMcpToolService,
  type McpRequestBinding,
  type McpToolBindings,
  type McpToolName,
  type McpToolResult,
} from "./server";
import {
  runMcpReceiptRetention,
  runMcpReceiptRetentionOnce,
  startMcpReceiptRetention,
  stopMcpReceiptRetention,
  MCP_RECEIPT_RETENTION_INTERVAL_MS,
} from "./receiptRetention";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1);
const scratch: string[] = [];
afterAll(() => { for (const directory of scratch) fs.rmSync(directory, { recursive: true, force: true }); });
afterEach(() => stopMcpReceiptRetention());

function receiptsFile(label: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-mcp-retention-${label}-`));
  scratch.push(directory);
  return path.join(directory, "mcp-receipts.sqlite");
}

function rows(filename: string) {
  const db = new Database(filename, { readonly: true, strict: true });
  try {
    return db.query<{ receipt_key: string; retention: string; stage: string | null; settled: number }, []>(
      "SELECT receipt_key, retention, stage, result_json IS NOT NULL AS settled FROM mcp_receipts ORDER BY sequence").all();
  } finally { db.close(); }
}

function binding(toolName: McpRequestBinding["toolName"], clientRequestId: string): McpRequestBinding {
  return {
    version: 1, toolName, clientRequestId,
    caller: { kind: "worker", conversationId: "conversation_fixture", project: "fixture" },
    target: { identity: null, project: "fixture" }, downstreamKey: `downstream-${clientRequestId}`,
    owner: { pid: process.pid, startIdentity: "fixture-owner" }, claimedAt: new Date(T0).toISOString(),
  };
}

function counting() {
  const calls: Record<string, number> = {};
  const bindings = Object.fromEntries(MCP_TOOL_NAMES.map(name => [name, async () => {
    calls[name] = (calls[name] ?? 0) + 1;
    return { call: calls[name] };
  }])) as unknown as McpToolBindings;
  return { bindings, calls };
}

const digest = "a".repeat(64);
const answer = (toolName: McpToolName, clientRequestId: string, extra: Record<string, unknown> = {}): McpToolResult =>
  ({ ...extra, ok: true, toolName, clientRequestId, replayed: false });

test("a settled durable receipt expires after its window and every unsettled claim stays", async () => {
  const filename = receiptsFile("window");
  let clock = T0;
  const { bindings, calls } = counting();
  const store = new SqliteMcpReceiptStore(filename, { now: () => clock });
  const service = createMcpToolService(bindings, store);

  // Written at T0 through the real paths.
  expect((await service.callTool("agent_activity", { clientRequestId: "old-settled" })).replayed).toBe(false);
  expect((await service.callTool("list_tasks", { clientRequestId: "old-read" })).replayed).toBe(false);
  expect(store.claim("send_message:old-legacy-pending", digest, "durable")).toEqual({ kind: "fresh" });
  const dispatching = "send_message_to_orchestrator:old-dispatching";
  expect(store.claim(dispatching, digest, "durable", binding("send_message_to_orchestrator", "old-dispatching"))).toEqual({ kind: "fresh" });
  expect(store.markDispatching(dispatching, digest)).toBe(true);
  const fenced = "send_message_to_orchestrator:old-fenced";
  expect(store.claim(fenced, digest, "durable", binding("send_message_to_orchestrator", "old-fenced"))).toEqual({ kind: "fresh" });
  expect(store.fenceUndispatched(fenced, digest, answer("send_message_to_orchestrator", "old-fenced"))).toBe(true);
  const late = "send_message_to_orchestrator:late-settled";
  expect(store.claim(late, digest, "durable", binding("send_message_to_orchestrator", "late-settled"))).toEqual({ kind: "fresh" });
  expect(store.markDispatching(late, digest)).toBe(true);

  // Settled a day before the window ends, long after its claim.
  clock = T0 + MCP_SETTLED_RECEIPT_RETENTION_MS - DAY;
  store.settle(late, digest, answer("send_message_to_orchestrator", "late-settled"));
  clock = T0 + MCP_SETTLED_RECEIPT_RETENTION_MS + 1;
  expect((await service.callTool("agent_activity", { clientRequestId: "recent-settled" })).replayed).toBe(false);
  store.close();

  const keyOf = (fragment: string) => rows(filename).find(row => row.receipt_key.includes(fragment))!.receipt_key;
  const before = rows(filename).map(row => row.receipt_key);
  expect(before).toHaveLength(7);
  const expired = [keyOf("old-settled"), fenced];

  const report = await runMcpReceiptRetention(filename, { maxBatches: 10, batchSize: 2, now: () => clock });
  expect(report).toMatchObject({ deleted: 2, complete: true, compaction: "skipped" });
  expect(report.batches).toBeGreaterThan(1);
  expect(rows(filename).map(row => row.receipt_key)).toEqual(before.filter(key => !expired.includes(key)));

  const reopened = new SqliteMcpReceiptStore(filename, { now: () => clock });
  const again = createMcpToolService(bindings, reopened);
  // The expired key runs again; the one inside its window replays.
  expect((await again.callTool("agent_activity", { clientRequestId: "old-settled" })).replayed).toBe(false);
  expect((await again.callTool("agent_activity", { clientRequestId: "recent-settled" })).replayed).toBe(true);
  expect(calls.agent_activity).toBe(3);
  expect(reopened.claim("send_message:old-legacy-pending", digest, "durable")).toMatchObject({ kind: "pending" });
  expect(reopened.lookup(dispatching)).toMatchObject({ stage: "dispatching", result: null });
  expect(reopened.lookup(late)?.result).toMatchObject({ ok: true, clientRequestId: "late-settled" });
  reopened.close();

  // Nothing left to expire: a second pass deletes nothing.
  expect(await runMcpReceiptRetention(filename, { maxBatches: 10, batchSize: 2, now: () => clock }))
    .toMatchObject({ deleted: 0, complete: true });
});

test("a pass stops at its batch cap and the next pass resumes", async () => {
  const filename = receiptsFile("resume");
  let clock = T0;
  const store = new SqliteMcpReceiptStore(filename, { now: () => clock });
  for (let index = 0; index < 23; index += 1) {
    const key = `update_task:bulk-${index}`;
    expect(store.claim(key, digest, "durable")).toEqual({ kind: "fresh" });
    store.complete(key, digest, answer("update_task", `bulk-${index}`), "durable");
    clock += 1_000;
  }
  store.close();
  clock = T0 + MCP_SETTLED_RECEIPT_RETENTION_MS + 60_000;
  const pauses: number[] = [];
  const first = await runMcpReceiptRetention(filename, { maxBatches: 2, batchSize: 5, now: () => clock,
    pause: async () => { pauses.push(rows(filename).length); } });
  expect(first).toMatchObject({ batches: 2, deleted: 10, complete: false });
  // Each batch committed before the pass yielded.
  expect(pauses).toEqual([18, 13]);
  expect(rows(filename)).toHaveLength(13);
  const second = await runMcpReceiptRetention(filename, { maxBatches: 10, batchSize: 5, now: () => clock, pause: async () => {} });
  expect(second).toMatchObject({ deleted: 13, complete: true });
  expect(rows(filename)).toHaveLength(0);
});

test("the bound search stays conservative around a row settled long after its claim", async () => {
  const filename = receiptsFile("bound");
  let clock = T0;
  const store = new SqliteMcpReceiptStore(filename, { now: () => clock });
  const late = "send_message_to_orchestrator:late";
  // The late row sits in the middle of the sequence range, where the first probe lands.
  for (let index = 0; index < 9; index += 1) {
    if (index === 4) {
      expect(store.claim(late, digest, "durable", binding("send_message_to_orchestrator", "late"))).toEqual({ kind: "fresh" });
      expect(store.markDispatching(late, digest)).toBe(true);
      continue;
    }
    const key = `update_task:row-${index}`;
    store.claim(key, digest, "durable");
    store.complete(key, digest, answer("update_task", `row-${index}`), "durable");
  }
  clock = T0 + MCP_SETTLED_RECEIPT_RETENTION_MS + 1;
  store.settle(late, digest, answer("send_message_to_orchestrator", "late"));
  expect(store.settledRetentionBound(T0 + 1)).toBe(5);
  store.close();
  // Rows above the bound wait for a later pass; nothing recent is touched.
  const report = await runMcpReceiptRetention(filename, { maxBatches: 10, now: () => clock });
  expect(report.deleted).toBe(4);
  expect(rows(filename).map(row => row.receipt_key)).toEqual([late, ...[5, 6, 7, 8].map(index => `update_task:row-${index}`)]);
});

function legacyFile(label: string) {
  // A file whose tables predate incremental auto-vacuum, as the live store does.
  const filename = receiptsFile(label);
  const db = new Database(filename, { create: true });
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE legacy_marker (x INTEGER)");
  db.close();
  return filename;
}

function fill(filename: string, count: number, at: number, prefix: string) {
  let clock = at;
  const store = new SqliteMcpReceiptStore(filename, { now: () => clock });
  for (let index = 0; index < count; index += 1) {
    const key = `seat_tick_settings:${prefix}-${index}`;
    store.claim(key, digest, "durable");
    store.complete(key, digest, answer("seat_tick_settings", `${prefix}-${index}`, { payload: "x".repeat(16_000) }), "durable");
    clock += 1;
  }
  const report = store.storageReport();
  store.close();
  return report;
}

test("compaction runs once the backlog is gone and moves an older file to incremental vacuum", async () => {
  const filename = legacyFile("compact");
  const full = fill(filename, 120, T0, "old");
  expect(full.incremental).toBe(false);
  const now = () => T0 + MCP_SETTLED_RECEIPT_RETENTION_MS + 1_000;
  const room = { freeBytes: () => Number.MAX_SAFE_INTEGER };

  // An unfinished backlog never compacts.
  expect(await runMcpReceiptRetention(filename, { maxBatches: 1, batchSize: 50, compact: true, compaction: room, now }))
    .toMatchObject({ complete: false, compaction: "skipped" });
  // Refusals leave the file in its mode.
  expect(await runMcpReceiptRetention(filename, { maxBatches: 10, batchSize: 50, compact: true, compaction: { ...room, maxBytes: 1 }, now }))
    .toMatchObject({ complete: true, compaction: "too-large" });
  expect(await runMcpReceiptRetention(filename, { maxBatches: 10, compact: true, compaction: { freeBytes: () => 0 }, now }))
    .toMatchObject({ compaction: "low-disk" });
  const before = fs.statSync(filename).size;

  const compacted = await runMcpReceiptRetention(filename, { maxBatches: 10, compact: true, compaction: room, now });
  expect(compacted.compaction).toBe("compacted");
  const store = new SqliteMcpReceiptStore(filename);
  const after = store.storageReport();
  store.close();
  expect(after).toMatchObject({ incremental: true, freePages: 0 });
  expect(after.pages).toBeLessThan(full.pages / 4);
  expect(fs.statSync(filename).size).toBeLessThan(before / 4);
  expect(fs.existsSync(`${filename}-wal`) ? fs.statSync(`${filename}-wal`).size : 0).toBe(0);
  expect(await runMcpReceiptRetention(filename, { maxBatches: 10, compact: true, compaction: room, now }))
    .toMatchObject({ compaction: "not-needed" });
});

test("on an incremental file each pass returns at most its page budget to the filesystem", async () => {
  const filename = receiptsFile("reclaim");
  const full = fill(filename, 60, T0, "old");
  expect(full.incremental).toBe(true);
  const now = () => T0 + MCP_SETTLED_RECEIPT_RETENTION_MS + 1_000;
  const first = await runMcpReceiptRetention(filename, { maxBatches: 10, reclaimPages: 16, now });
  expect(first).toMatchObject({ deleted: 60, reclaimedPages: 16 });
  const middle = new SqliteMcpReceiptStore(filename);
  const between = middle.storageReport();
  middle.close();
  expect(between.pages).toBe(full.pages - 16);
  expect(between.freePages).toBeGreaterThan(0);
  const rest = await runMcpReceiptRetention(filename, { maxBatches: 10, reclaimPages: 1_000_000, now });
  expect(rest).toMatchObject({ deleted: 0, reclaimedPages: between.freePages });
  const done = new SqliteMcpReceiptStore(filename);
  expect(done.storageReport().freePages).toBe(0);
  done.close();
});

test("a store opened without the preparing role refuses retention", () => {
  const filename = receiptsFile("consumer");
  new SqliteMcpReceiptStore(filename).close();
  const store = new SqliteMcpReceiptStore(filename);
  (store as unknown as { prepared: boolean }).prepared = false;
  try {
    expect(() => store.expireSettledReceipts(T0, 0, 10)).toThrow(/belongs to the process that prepares/);
    expect(() => store.settledRetentionBound(T0)).toThrow(/belongs to the process that prepares/);
    expect(() => store.compactOnce()).toThrow(/belongs to the process that prepares/);
    expect(() => store.reclaimFreePages(1)).toThrow(/belongs to the process that prepares/);
  } finally { store.close(); }
});

test("the periodic pass runs only in the release that owns traffic and re-arms after a failure", async () => {
  const filename = receiptsFile("periodic");
  fill(filename, 3, Date.now() - MCP_SETTLED_RECEIPT_RETENTION_MS - DAY, "old");
  expect(await runMcpReceiptRetentionOnce({ ownsTraffic: () => false, filename })).toBeNull();
  expect(rows(filename)).toHaveLength(3);
  expect(await runMcpReceiptRetentionOnce({ ownsTraffic: () => true, filename })).toMatchObject({ deleted: 3, complete: true });

  const scheduled: { callback: () => void; delayMs: number }[] = [];
  let sweeps = 0;
  startMcpReceiptRetention({
    schedule: (callback, delayMs) => { scheduled.push({ callback, delayMs }); return setTimeout(() => {}, 0); },
    sweep: async () => { sweeps += 1; throw new Error("fixture failure"); },
  });
  startMcpReceiptRetention({ schedule: () => { throw new Error("a second start must not arm"); } });
  expect(scheduled).toHaveLength(1);
  scheduled[0]!.callback();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(sweeps).toBe(1);
  expect(scheduled).toHaveLength(2);
  expect(scheduled[1]!.delayMs).toBe(MCP_RECEIPT_RETENTION_INTERVAL_MS);
});
