import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { MIGRATION_INTENT_PROGRESS_TIMEOUT_MS } from "@/lib/accounts/migration/intentLiveness";
import { AgentRegistry } from "@/lib/agent/registry";
import { approveFixture, preservation, RETIREMENT_NOW } from "@/lib/agent/registryArchiveRetirement.fixture";
import { RETIREMENT_GRACE_MS, retirementDiagnostics, retirementSampleSequence } from "@/lib/agent/registryArchiveRetirement";
import { buildMigrationStopFixture } from "@/lib/agent/registry.migrationStop.fixture";
import { buildRegistryPerformanceDataset, scaledRegistryPerformanceShape } from "@/lib/agent/registryPerformanceDataset";
import type { FileEntry } from "@/lib/types";

import { runReaperCycle, terminalizeStaleUndeliverableHeldDeliveries } from "./reaperRuntime";
import { readReaperStateDocument } from "@/lib/reaperState";

const originalStateDir = process.env.LLV_STATE_DIR;
const originalEnabled = process.env.LLV_REAPER_ENABLED;

afterEach(() => {
  if (originalStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = originalStateDir;
  if (originalEnabled === undefined) delete process.env.LLV_REAPER_ENABLED;
  else process.env.LLV_REAPER_ENABLED = originalEnabled;
});

function runtimeFile(pathname: string, mtime: number): FileEntry {
  return {
    path: pathname,
    root: "codex-sessions",
    name: path.basename(pathname),
    project: "repo",
    title: "worker",
    engine: "codex",
    kind: "conversation",
    fmt: "codex",
    parent: null,
    mtime,
    size: 1,
    activity: "idle",
    proc: "running",
    pid: null,
    model: null,
    pendingQuestion: null,
    waitingInput: null,
  } as FileEntry;
}

test("a sticky owner-authored verdict prevents later full transcript rescans (issue #493)", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-reaper-sticky-authorship-"));
  const pathname = path.join(directory, "rollout-019f4906-3f67-0b72-0fbc-9ec3b5ad13ac.jsonl");
  const now = Date.parse("2026-07-20T18:00:00.000Z");
  process.env.LLV_STATE_DIR = directory;
  delete process.env.LLV_REAPER_ENABLED;
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const profile = emptyLaunchProfile({ cwd: "/repo", role: "worker", title: "sticky authorship" });
  registry.reconcileConversations([{
    engine: "codex",
    path: pathname,
    accountId: "default",
    launchProfile: profile,
    turn: { state: "idle", source: "assistant", terminalAt: new Date(now - 60_000).toISOString() },
    observedAt: new Date(now - 60_000).toISOString(),
  }]);

  try {
    fs.writeFileSync(pathname, JSON.stringify({
      type: "event_msg",
      timestamp: new Date(now - 60_000).toISOString(),
      payload: { type: "user_message", message: "keep this conversation visible" },
    }) + "\n");
    await runReaperCycle({
      registry,
      files: [runtimeFile(pathname, fs.statSync(pathname).mtimeMs / 1000)],
      now,
    });

    fs.writeFileSync(pathname, JSON.stringify({
      type: "event_msg",
      timestamp: new Date(now).toISOString(),
      payload: { type: "agent_message", message: "x".repeat(128 * 1024) },
    }) + "\n");
    await runReaperCycle({
      registry,
      files: [runtimeFile(pathname, fs.statSync(pathname).mtimeMs / 1000)],
      now: now + 1_000,
    });

    const state = readReaperStateDocument();
    expect(state.userAuthoredPaths?.[pathname]).toBe(true);
    expect(state.scannedAt?.[pathname]).toBeUndefined();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("approved reaper cycles observe and retire receipt history with intervening peer writes", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),"reaper-approved-"));
  process.env.LLV_STATE_DIR = directory;
  delete process.env.LLV_REAPER_ENABLED;
  let now = RETIREMENT_NOW;
  const seed = () => {
    const clock = spyOn(Date,"now").mockReturnValue(RETIREMENT_NOW);
    try {
      return buildRegistryPerformanceDataset(directory,{
        ...scaledRegistryPerformanceShape(0.1),receipts:2500,activeEntries:0,workers:0,
        outstandingReceipts:0,uncertainDeliveries:0,hotTerminalRows:0,
      });
    } finally { clock.mockRestore(); }
  };
  const { filename } = seed();
  const registry = new AgentRegistry(path.join(directory,"agent-registry.json"),undefined,undefined,{
    sqliteMode:"sqlite",sqliteFilename:filename,now:() => now,
  });
  const peer = new Database(filename);
  const original = registry.deliveryWrite.bind(registry);
  let peerCommits = 0;
  const admission = spyOn(registry,"deliveryWrite").mockImplementation(async (label,write,correlate) => {
    const result = await original(label,write,correlate);
    if (label.label==="registry.retire" && result.acquired) {
      peer.transaction(() => {
        const row = peer.query("SELECT value_json FROM registry_records WHERE collection='receipts' AND row_key=?").get(`performance-launch-${peerCommits}`);
        if (!row) throw new Error("peer lost a reachable receipt");
        peer.run("INSERT OR REPLACE INTO registry_archive_retirement_state VALUES ('peer',?)",[++peerCommits]);
      }).immediate();
    }
    return result;
  });
  try {
    peer.run(`INSERT INTO registry_archive(collection,row_key,value_json,row_order)
      SELECT collection,row_key,json_set(value_json,'$.older',1),row_order FROM registry_rows
      WHERE collection='receipts' ORDER BY row_order LIMIT 1200`);
    const before = preservation(peer);
    const replay = () => registry.spawnReceiptForClientAttempt("performance-attempt-12");
    const receipt = replay();
    expect(receipt).toBeTruthy();
    approveFixture(filename);
    for (const [phase,expected] of [["observe",0],["due",1000],["tail",200],["exhausted",0]] as const) {
      const prior = retirementSampleSequence();
      const started = performance.now();
      await runReaperCycle({ registry,files:[],now,actuation:{
        runtimeClient:() => null,terminalizeStaleSpawns:async () => ({examined:0,terminalized:[],recovered:[]}),
      } });
      const ms = performance.now()-started;
      const samples = retirementDiagnostics(prior);
      console.log(JSON.stringify({ probe:"approved-reaper",phase,ms,peerCommits,samples }));
      expect(samples.dropped).toBe(0);
      expect(samples.records.every(row => !row.failed)).toBe(true);
      expect(samples.records.reduce((n,row) => n+row.retired,0)).toBe(expected);
      if (phase==="observe") expect(samples.records[0]?.observed).toBe(1200);
      if (phase==="exhausted") expect(samples.records).toHaveLength(0);
      now += RETIREMENT_GRACE_MS;
    }
    expect(peerCommits).toBe(6);
    expect(preservation(peer)).toEqual(before);
    expect(replay()).toEqual(receipt);
  } finally {
    admission.mockRestore();
    peer.close();
    registry.close();
    fs.rmSync(directory,{recursive:true,force:true});
  }
},120_000);

test("a hygiene pass converges a stale migration in a production-shaped SQLite registry", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-reaper-migration-scale-"));
  try {
    const fixture = buildMigrationStopFixture(directory, {
      sourceConversations: 2_500,
      targetConversations: 20,
      otherEngineConversations: 10,
      deliveredDeliveries: 2_500,
    });
    const registry = new AgentRegistry(fixture.filename, undefined, undefined, { sqliteMode: "sqlite" });
    try {
      const staleAt = Date.parse(fixture.intentUpdatedAt) + MIGRATION_INTENT_PROGRESS_TIMEOUT_MS;
      const startedAt = performance.now();
      await terminalizeStaleUndeliverableHeldDeliveries(registry, staleAt);
      console.log(JSON.stringify({ probe: "stale-migration-convergence-2500", ms: Math.round(performance.now() - startedAt) }));

      const settled = registry.readOnlySnapshot();
      expect(settled.migrationIntents[fixture.intentId]?.state).toBe("stopped");
      expect(settled.migrationIntents[fixture.intentId]?.stopSweep).toBeUndefined();
      for (const { heldDeliveryId } of fixture.requested) {
        expect(settled.heldDeliveries[heldDeliveryId]).toMatchObject({ state: "failed", attempts: 0 });
      }
    } finally {
      registry.close();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);

test("a hygiene pass with nothing to converge reads no archived history again, whatever the intent count", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-reaper-idle-hygiene-"));
  const deliveries = 640;
  const intents = 12;
  const dataset = buildRegistryPerformanceDataset(directory, {
    ...scaledRegistryPerformanceShape(0.02),
    heldDeliveries: deliveries, deliveryOperationOwners: deliveries, migrationIntents: intents, hotTerminalRows: 0,
  });
  /* The archive a long-lived installation carries is larger than the store's
     row cache, so a pass that enumerates it reads it from disk every time.
     Settled deliveries are rewritten with a large body and archived again. */
  const peer = new Database(dataset.filename);
  peer.query(`UPDATE registry_rows SET value_json=json_set(value_json,'$.text',?)
    WHERE collection='heldDeliveries' AND json_extract(value_json,'$.state')='delivered'`).run("retained delivery body ".repeat(4_500));
  peer.close();
  const reads = new Map<string, number>();
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, {
    sqliteMode: "sqlite", sqliteFilename: dataset.filename,
    onSqliteRowPayloadRead: (collection, count) => reads.set(collection, (reads.get(collection) ?? 0) + count),
  });
  try {
    while (registry.archiveInactiveRows(10_000) > 0) { /* until the rewritten rows are cold again */ }
    const census = new Database(dataset.filename, { readonly: true });
    const archived = census.query<{ rows: number; bytes: number }, []>(`SELECT COUNT(*) AS rows, SUM(LENGTH(a.value_json)) AS bytes
      FROM registry_cold c JOIN registry_archive a ON a.id=c.archive_id WHERE c.collection='heldDeliveries'`).get()!;
    census.close();
    expect(archived.rows).toBeGreaterThan(deliveries - 40);
    expect(archived.bytes).toBeGreaterThan(56 * 1024 * 1024);
    await registry.prepareReadOnlySnapshot();
    const pass = async () => {
      reads.clear();
      const terminalized = await terminalizeStaleUndeliverableHeldDeliveries(registry, Date.now(), {});
      const candidates = registry.failedSpawnDeliveryCandidates();
      return { terminalized, candidates, deliveries: reads.get("heldDeliveries") ?? 0, conversations: reads.get("conversations") ?? 0 };
    };

    const first = await pass();
    const second = await pass();

    console.log(JSON.stringify({ probe: "idle-hygiene-archive-reads", first, second }));
    expect(first.terminalized).toEqual([]);
    expect(first.candidates).toBe(false);
    expect(first.deliveries).toBeLessThan(intents * archived.rows);
    expect(second).toEqual({ terminalized: [], candidates: false, deliveries: 0, conversations: 0 });
  } finally {
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);

test("the failed-launch check reads no receipt for a first message that settled", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-reaper-spawn-messages-"));
  const dataset = buildRegistryPerformanceDataset(directory, {
    ...scaledRegistryPerformanceShape(0.02), heldDeliveries: 240, deliveryOperationOwners: 240, spawnMessages: 180,
  });
  const reads = new Map<string, number>();
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, {
    sqliteMode: "sqlite", sqliteFilename: dataset.filename,
    onSqliteRowPayloadRead: (collection, count) => reads.set(collection, (reads.get(collection) ?? 0) + count),
  });
  try {
    await registry.prepareReadOnlySnapshot();
    const joined = Object.values(registry.snapshot().heldDeliveries)
      .filter((delivery) => delivery.clientMessageId?.startsWith("spawn_") && delivery.state === "delivered").length;
    expect(joined).toBeGreaterThan(150);
    reads.clear();

    expect(registry.failedSpawnDeliveryCandidates()).toBe(false);

    console.log(JSON.stringify({ probe: "failed-launch-check-receipt-reads", joined, receipts: reads.get("receipts") ?? 0 }));
    expect(reads.get("receipts") ?? 0).toBe(0);
  } finally {
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
