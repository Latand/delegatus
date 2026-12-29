import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry, normalizeRegistry, RegistryParityError, type DeliveryOperationOwner, type SeatChildrenAnchor } from "./registry";
import { buildWorktreeProtectionLookupQuery, RegistryMutationRetryLimitError, SqliteAgentRegistryStore } from "./sqliteRegistryStore";

const CHILD = path.join(import.meta.dir, "registry.sqliteChild.ts");

test("a single alias decision sees one generation across a peer commit and the next decision sees the new chain", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-alias-"));
  const filename = path.join(directory, "registry.json");
  const reader = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  const writer = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    writer.agentStateWrite(file => { file.conversationAliases.conversation_old = "conversation_current"; });
    reader.withConversationAliases(resolve => {
      expect(resolve("conversation_old")).toBe("conversation_current");
      writer.agentStateWrite(file => { file.conversationAliases.conversation_current = "conversation_next"; });
      expect(resolve("conversation_old")).toBe("conversation_current");
      expect(resolve("conversation_current")).toBe("conversation_current");
    });
    expect(reader.withConversationAliases(resolve => resolve("conversation_old"))).toBe("conversation_next");
  } finally {
    writer.close();
    reader.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("compaction preserves unverified delivery evidence and blocks exact-key replay after reopen", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-owner-compaction-"));
  const filename = path.join(directory, "registry.json");
  let registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const conversation = registry.ensureConversation("codex", "/sessions/owner-compaction.jsonl", "default");
    const original = registry.holdDelivery(conversation.id, "retain uncertain input", "uncertain-input");
    registry.recordDeliveryOutcome(original.id, "failed", "unconfirmed result", "unverified");
    const owner = registry.snapshot().deliveryOperationOwners[original.command.operationId]!;
    expect(owner.terminalDisposition).toBe("unverified");
    expect(owner.settledAt).toEqual(expect.any(String));
    registry.compactDeliveryReservations();
    expect(registry.snapshot().deliveryOperationOwners[original.command.operationId]).toEqual(owner);
    registry.close();
    registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
    expect(registry.snapshot().deliveryOperationOwners[original.command.operationId]).toEqual(owner);
    const before = registry.snapshot().heldDeliveries;
    const replay = registry.holdDelivery(conversation.id, original.text, original.clientMessageId,
      "text", [], null, original.command);
    expect(replay).toMatchObject({ id: original.id, state: "failed", command: original.command });
    expect(registry.beginDeliveryAttempt(replay.id, original.generationId!)).toBeNull();
    expect(registry.snapshot().heldDeliveries).toEqual(before);
  } finally {
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("native caller snapshot marks a completed host lookup over the candidate cap as hard evidence incomplete", async () => {
  if (process.platform !== "linux") return;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-native-host-cap-"));
  const artifact = path.join(directory, `${crypto.randomUUID()}.jsonl`);
  fs.writeFileSync(artifact, "{}");
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const conversation = registry.ensureConversation("claude", artifact, "default");
    const sessionId = conversation.generations[0]!.id;
    const host = {
      kind: "codex-app-server" as const, endpoint: "stdio:native-cap",
      process: { pid: 71, startIdentity: "native-cap-process" }, eventCursor: 0,
      protocolVersion: "v2", writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [],
    };
    for (let index = 0; index < 257; index++) {
      registry.upsert({
        key: { engine: "codex", sessionId: `native-cap-${index}` }, artifactPath: artifact, cwd: directory,
        accountId: "default", launchProfile: emptyLaunchProfile({ cwd: directory }), status: "unhosted",
        host: null, structuredHost: host, claimEpoch: 0, claimOwner: null, pendingAction: null,
      });
    }
    await registry.prepareNativeCallerArtifacts();
    const snapshot = registry.mcpNativeCallerSnapshot(sessionId, null);
    const rows = snapshot?.snapshot;
    if (!rows || !("nativeHostsLookupLimitExceeded" in rows)) {
      throw new Error("expected the SQLite native caller snapshot shape");
    }
    expect(rows.nativeHostsLookupLimitExceeded).toBeTrue();
    expect(rows.nativeHostsIncomplete).toBeUndefined();
  } finally {
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

test("lazy owner enumeration retains loaded, modified, inserted and deleted transaction rows", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-owner-enumeration-"));
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = seed.ensureConversation("codex", "/sessions/owner-enumeration.jsonl", "default");
  const deliveries = ["loaded", "modified", "deleted", "unloaded"].map(key => {
    const delivery = seed.holdDelivery(conversation.id, key, key);
    seed.recordDeliveryOutcome(delivery.id, "failed", "unconfirmed result", "unverified");
    return delivery;
  });
  const initial = seed.snapshot();
  seed.close();
  const store = new SqliteAgentRegistryStore(path.join(directory, "registry.sqlite"), {
    initialSnapshot: initial, normalize: normalizeRegistry,
  });
  const [loaded, modified, deleted, unloaded] = deliveries.map(delivery => delivery.command.operationId);
  try {
    store.mutate(file => {
      const loadedOwner = file.deliveryOperationOwners[loaded!]!;
      const modifiedOwner = file.deliveryOperationOwners[modified!]!;
      modifiedOwner.terminalReason = "updated during transaction";
      modifiedOwner.settledAt = "2026-09-20T12:00:00.000Z";
      delete file.deliveryOperationOwners[deleted!];
      file.deliveryOperationOwners["inserted-owner"] = { ...loadedOwner,
        command: { ...loadedOwner.command, operationId: "inserted-owner" } };
      const keys = Object.keys(file.deliveryOperationOwners);
      expect(keys).not.toContain(deleted!);
      expect(keys).toContain("inserted-owner");
      expect(file.deliveryOperationOwners[deleted!]).toBeUndefined();
      expect(file.deliveryOperationOwners[loaded!]).toBe(loadedOwner);
      expect(file.deliveryOperationOwners[modified!]).toBe(modifiedOwner);
      expect(file.deliveryOperationOwners[modified!]!.terminalReason).toBe("updated during transaction");
      expect(file.deliveryOperationOwners[unloaded!]).toEqual(initial.deliveryOperationOwners[unloaded!]);
      // Remove the associated reservation too, so reopening cannot synthesize it again.
      delete file.heldDeliveries[deliveries[2]!.id];
    }, false);
    expect(store.snapshot().file.deliveryOperationOwners[modified!]).toMatchObject({
      terminalReason: "updated during transaction", settledAt: "2026-09-20T12:00:00.000Z",
      terminalDisposition: "unverified",
    });
    expect(store.snapshot().file.deliveryOperationOwners[deleted!]).toBeUndefined();
  } finally {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function beginTestSpawn(registry: AgentRegistry, cwd: string) {
  return registry.beginSpawn("codex", cwd, { title: `Exercise registry storage ${path.basename(cwd)}` });
}

function waitFor(pathname: string): void {
  while (!fs.existsSync(pathname)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
}

function percentile(values: number[], quantile: number): number {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * quantile) - 1)]!;
}

test("a keyed SQLite mutation reads only the targeted row payload", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-keyed-row-"));
  const filename = path.join(directory, "agent-registry.json");
  const seed = new AgentRegistry(filename);
  const template = beginTestSpawn(seed, "/row-read-seed");
  const initial = seed.snapshot();
  for (let index = 0; index < 2_000; index += 1) {
    const launchId = `row-read-${String(index).padStart(4, "0")}`;
    initial.receipts[launchId] = { ...structuredClone(template), launchId };
  }
  let receiptPayloadReads = 0;
  const store = new SqliteAgentRegistryStore(path.join(directory, "agent-registry.sqlite"), {
    initialSnapshot: initial,
    normalize: normalizeRegistry,
    onRowPayloadRead: (collection, count) => {
      if (collection === "receipts") receiptPayloadReads += count;
    },
  });
  receiptPayloadReads = 0;

  store.mutate((file) => {
    file.receipts["row-read-1000"]!.error = "updated";
  }, false);

  expect(receiptPayloadReads).toBe(1);
  expect(store.snapshot().file.receipts["row-read-1000"]?.error).toBe("updated");
});

test("cwd protection lookup uses its index and reads only matching rows as unrelated registry rows grow", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-cwd-index-"));
  const filename = path.join(directory, "agent-registry.json"), sqliteFilename = path.join(directory, "agent-registry.sqlite");
  const seed = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite", sqliteFilename });
  for (let index = 0; index < 400; index++) {
    seed.upsert({ key: { engine: "codex", sessionId: `cwd-unrelated-${String(index).padStart(4, "0")}` },
      artifactPath: path.join(directory, `conversation-${index}.jsonl`), cwd: `/unrelated/${index}`, accountId: null,
      status: "live", host: null, claimEpoch: 1, claimOwner: null, pendingAction: null, structuredHost: null });
  }
  seed.upsert({ key: { engine: "codex", sessionId: "cwd-index-target" }, artifactPath: path.join(directory, "target.jsonl"),
    cwd: "/worktree/target/child", accountId: null, status: "live", host: null, claimEpoch: 1, claimOwner: null, pendingAction: null, structuredHost: null });
  const initialSnapshot = seed.snapshot();
  seed.close();
  const reads = new Map<string, number>();
  const queries = new Map<string, { sql: string; bindings: readonly (string | null)[] }>();
  const onWorktreeProtectionQuery = (collection: "entries" | "conversations", sql: string, bindings: readonly (string | null)[]) => {
    if (bindings.length) queries.set(collection, { sql, bindings });
  };
  let store = new SqliteAgentRegistryStore(sqliteFilename, { initialSnapshot, normalize: normalizeRegistry,
    onRowPayloadRead: (collection, count) => reads.set(collection, (reads.get(collection) ?? 0) + count), onWorktreeProtectionQuery });
  const scratchNamespaces = ["/worktree/target", "/stage-config/target"];
  try {
    reads.clear();
    const snapshot = store.worktreeProtectionSnapshot(scratchNamespaces);
    expect(Object.values(snapshot.entries)).toHaveLength(1);
    expect(reads.get("entries")).toBeLessThanOrEqual(1);
    expect(reads.get("conversations") ?? 0).toBe(0);
    await store.prepareWorktreeProtectionIndexes();
    reads.clear();
    expect(Object.values(store.worktreeProtectionSnapshot([]).entries)).toHaveLength(0);
    expect(reads.get("entries") ?? 0).toBe(0);
    store.close();
    const existingDb = new Database(sqliteFilename, { readwrite: true });
    existingDb.exec("DROP INDEX registry_entries_cwd; DROP INDEX registry_conversations_launch_cwd; "
      + "DROP INDEX registry_archive_entries_cwd; DROP INDEX registry_archive_conversations_launch_cwd");
    existingDb.close();
    store = new SqliteAgentRegistryStore(sqliteFilename, { initialSnapshot, normalize: normalizeRegistry,
      onRowPayloadRead: (collection, count) => reads.set(collection, (reads.get(collection) ?? 0) + count), onWorktreeProtectionQuery });
    reads.clear();
    expect(Object.values(store.worktreeProtectionSnapshot(scratchNamespaces).entries)).toHaveLength(1);
    expect(reads.get("entries")).toBeLessThanOrEqual(1);
    await store.prepareWorktreeProtectionIndexes();

    const db = new Database(sqliteFilename, { readonly: true });
    try {
      for (const { sql, bindings } of queries.values()) {
        const seeks = db.query<{ detail: string }, (string | null)[]>(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings)
          .filter(row => row.detail.includes("registry_directory_facts"));
        expect(seeks).toHaveLength(4);
        expect(seeks.every(row => row.detail.includes("collection=? AND cwd")), JSON.stringify(seeks)).toBeTrue();
      }
      expect(queries.size).toBe(2);
      // The streaming path is still used during an interrupted backfill.
      const entryLookup = buildWorktreeProtectionLookupQuery("registry_records", "entries", scratchNamespaces);
      const plan = db.query<{ detail: string }, (string | null)[]>(`EXPLAIN QUERY PLAN ${entryLookup.sql}`).all(...entryLookup.bindings);
      expect(plan.some(row => row.detail.includes("registry_entries_cwd") && row.detail.includes("<expr>")), JSON.stringify(plan)).toBeTrue();
      const conversationLookup = buildWorktreeProtectionLookupQuery("registry_records", "conversations", scratchNamespaces);
      const conversationPlan = db.query<{ detail: string }, (string | null)[]>(`EXPLAIN QUERY PLAN ${conversationLookup.sql}`).all(...conversationLookup.bindings);
      expect(conversationPlan.some(row => row.detail.includes("registry_conversations_launch_cwd") && row.detail.includes("<expr>")), JSON.stringify(conversationPlan)).toBeTrue();
      expect(conversationPlan.some(row => row.detail.includes("registry_archive_conversations_launch_cwd") && row.detail.includes("<expr>")), JSON.stringify(conversationPlan)).toBeTrue();
      expect(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index' AND name='registry_entries_cwd'").get()).toBeTruthy();
    } finally { db.close(); }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a compact spawn lookup reads only requested receipts and their alias chain", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-spawn-lookup-"));
  const filename = path.join(directory, "agent-registry.json");
  const seed = new AgentRegistry(filename);
  const begun = beginTestSpawn(seed, "/spawn-lookup-seed");
  const artifactPath = "/sessions/spawn-lookup.jsonl";
  const settled = seed.settleSpawn(begun.launchId, {
    key: { engine: "codex", sessionId: "spawn-lookup" },
    artifactPath,
    cwd: "/spawn-lookup-seed",
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: "/spawn-lookup-seed" }),
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  if (settled.kind !== "settled") throw new Error("expected settled seed spawn");
  const initial = seed.snapshot();
  const canonicalId = settled.conversation.id;
  const aliasA = "conversation_00000000-0000-4000-8000-000000000001" as typeof canonicalId;
  const aliasB = "conversation_00000000-0000-4000-8000-000000000002" as typeof canonicalId;
  initial.receipts[begun.launchId]!.conversationId = aliasA;
  initial.conversationAliases[aliasA] = aliasB;
  initial.conversationAliases[aliasB] = canonicalId;
  for (let index = 0; index < 2_000; index += 1) {
    const launchId = `unrelated-${String(index).padStart(4, "0")}`;
    initial.receipts[launchId] = { ...structuredClone(begun), launchId };
  }
  const reads = new Map<string, number>();
  let snapshotLoads = 0;
  const store = new SqliteAgentRegistryStore(path.join(directory, "agent-registry.sqlite"), {
    initialSnapshot: initial,
    normalize: normalizeRegistry,
    onSnapshotLoad: () => { snapshotLoads += 1; },
    onRowPayloadRead: (collection, count) => {
      reads.set(collection, (reads.get(collection) ?? 0) + count);
    },
  });
  reads.clear();
  snapshotLoads = 0;

  const projection = store.snapshotSpawns([begun.launchId, "unknown-launch"]);

  expect(projection[begun.launchId]).toMatchObject({
    launchId: begun.launchId,
    state: "completed",
    materializedPath: artifactPath,
  });
  expect(projection["unknown-launch"]).toBeUndefined();
  expect(reads).toEqual(new Map([
    ["receipts", 1],
    ["conversationAliases", 2],
    ["conversations", 1],
  ]));
  expect(snapshotLoads).toBe(0);
});

test("a compact spawn lookup withholds a transport-null structured failure after host cleanup (#1329)", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-failed-materialization-"));
  const filename = path.join(directory, "agent-registry.json");
  try {
    const seed = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
    const cwd = "/failed-materialization";
    const launchProfile = emptyLaunchProfile({ cwd, title: "Verify failed materialization projection" });
    const begun = seed.beginSpawnRequest({
      engine: "codex",
      cwd,
      transport: "structured",
      accountId: null,
      launchProfile,
    });
    if (begun.kind !== "created") throw new Error("expected structured spawn creation");
    const sessionId = "failed-materialization-session";
    const artifactPath = "/sessions/failed-materialization.jsonl";
    const staged = seed.stageStructuredSpawn(begun.receipt.launchId, {
      key: { engine: "codex", sessionId },
      artifactPath,
      cwd,
      accountId: null,
      launchProfile,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:failed-materialization",
        process: { pid: process.pid, startIdentity: "failed-materialization-process" },
        eventCursor: 0,
        protocolVersion: "fixture-v1",
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: "structured-host:failed-materialization",
      pendingAction: "spawn",
    });
    if (staged.kind !== "settled") throw new Error("expected staged structured spawn");

    const persisted = JSON.parse(fs.readFileSync(filename, "utf8")) as {
      receipts: Record<string, { transport: string | null }>;
    };
    persisted.receipts[begun.receipt.launchId]!.transport = null;
    fs.writeFileSync(filename, JSON.stringify(persisted));
    const cleanupRegistry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
    cleanupRegistry.failStructuredSpawn(begun.receipt.launchId, "transcript did not materialize");
    const initial = cleanupRegistry.snapshot();
    expect(initial.entries[`codex:${sessionId}`]).toMatchObject({
      structuredHost: null,
      structuredHostOperationId: begun.receipt.launchId,
    });

    const store = new SqliteAgentRegistryStore(path.join(directory, "agent-registry.sqlite"), {
      initialSnapshot: initial,
      normalize: normalizeRegistry,
    });
    expect(store.snapshotSpawns([begun.receipt.launchId])[begun.receipt.launchId]).toMatchObject({
      state: "failed",
      materializedPath: null,
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("snapshot title lookup reads only named alias chains and conversations", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-title-lookup-"));
  const filename = path.join(directory, "agent-registry.json");
  const seed = new AgentRegistry(filename);
  const begun = beginTestSpawn(seed, "/title-lookup-seed");
  const artifactPath = "/sessions/title-lookup.jsonl";
  const settled = seed.settleSpawn(begun.launchId, {
    key: { engine: "codex", sessionId: "title-lookup" },
    artifactPath,
    cwd: "/title-lookup-seed",
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: "/title-lookup-seed" }),
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  if (settled.kind !== "settled") throw new Error("expected settled title seed");
  const initial = seed.snapshot();
  const canonicalId = settled.conversation.id;
  const aliasA = "conversation_00000000-0000-4000-8000-000000000011" as typeof canonicalId;
  const aliasB = "conversation_00000000-0000-4000-8000-000000000012" as typeof canonicalId;
  const cycleA = "conversation_00000000-0000-4000-8000-000000000013" as typeof canonicalId;
  const cycleB = "conversation_00000000-0000-4000-8000-000000000014" as typeof canonicalId;
  const unknown = "conversation_00000000-0000-4000-8000-000000000015" as typeof canonicalId;
  initial.conversationAliases[aliasA] = aliasB;
  initial.conversationAliases[aliasB] = canonicalId;
  initial.conversationAliases[cycleA] = cycleB;
  initial.conversationAliases[cycleB] = cycleA;
  initial.conversations[canonicalId]!.continuityPaths.push("/sessions/title-lookup-predecessor.jsonl");
  for (let index = 0; index < 2_000; index += 1) {
    const conversationId = `conversation_10000000-0000-4000-8000-${String(index).padStart(12, "0")}` as typeof canonicalId;
    initial.conversations[conversationId] = {
      ...structuredClone(settled.conversation),
      id: conversationId,
      generations: [{
        ...structuredClone(settled.conversation.generations[0]!),
        id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        path: `/sessions/unrelated-title-${index}.jsonl`,
      }],
      continuityPaths: [],
    };
  }
  const reads = new Map<string, number>();
  let snapshotLoads = 0;
  const store = new SqliteAgentRegistryStore(path.join(directory, "agent-registry.sqlite"), {
    initialSnapshot: initial,
    normalize: normalizeRegistry,
    onSnapshotLoad: () => { snapshotLoads += 1; },
    onRowPayloadRead: (collection, count) => {
      reads.set(collection, (reads.get(collection) ?? 0) + count);
    },
  });
  reads.clear();
  snapshotLoads = 0;

  const projection = store.snapshotTitleConversations([aliasA, cycleA, unknown]);

  expect(projection).toEqual([{
    conversationId: canonicalId,
    aliases: [aliasA, aliasB],
    ownedPaths: [artifactPath, "/sessions/title-lookup-predecessor.jsonl"],
  }]);
  expect(reads).toEqual(new Map([
    ["conversationAliases", 4],
    ["conversations", 1],
  ]));
  expect(snapshotLoads).toBe(0);
});

test("a committed SQLite mutation patches the read-only snapshot and parsed-row cache", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-row-cache-"));
  const filename = path.join(directory, "agent-registry.json");
  const seed = new AgentRegistry(filename);
  const template = beginTestSpawn(seed, "/row-cache-seed");
  const initial = seed.snapshot();
  for (let index = 0; index < 2_000; index += 1) {
    const launchId = `row-cache-${String(index).padStart(4, "0")}`;
    initial.receipts[launchId] = { ...structuredClone(template), launchId };
  }
  const targetLaunchId = "row-cache-1000";
  let receiptPayloadReads = 0;
  let receiptPayloadParses = 0;
  let snapshotLoads = 0;
  const store = new SqliteAgentRegistryStore(path.join(directory, "agent-registry.sqlite"), {
    initialSnapshot: initial,
    normalize: normalizeRegistry,
    onSnapshotLoad: () => { snapshotLoads += 1; },
    onRowPayloadRead: (collection, count) => {
      if (collection === "receipts") receiptPayloadReads += count;
    },
    onRowPayloadParse: (collection, count) => {
      if (collection === "receipts") receiptPayloadParses += count;
    },
  });
  const first = store.readOnlySnapshot();
  expect(first.file.receipts[targetLaunchId]?.error).toBeNull();
  expect(receiptPayloadParses).toBe(2_001);
  receiptPayloadReads = 0;
  receiptPayloadParses = 0;
  snapshotLoads = 0;

  store.mutate((file) => {
    file.receipts[targetLaunchId]!.error = "updated";
  }, false);
  const second = store.readOnlySnapshot();

  /* The parse cache keeps recent rows only, so the first write to an older row
     parses that one row again. The other 2,000 stay as the view holds them. */
  expect(receiptPayloadReads).toBe(1);
  expect(receiptPayloadParses).toBe(1);
  expect(snapshotLoads).toBe(0);
  expect(second.revision).toBe(first.revision + 1);
  expect(second.file.receipts[targetLaunchId]?.error).toBe("updated");
  expect(second.file.receipts["row-cache-0999"]).toBe(first.file.receipts["row-cache-0999"]!);
  expect(first.file.receipts[targetLaunchId]?.error).toBeNull();

  /* The commit left the row's new parse in the cache: the next write to it
     reads the committed value and parses nothing. */
  receiptPayloadReads = 0;
  receiptPayloadParses = 0;
  store.mutate((file) => {
    expect(file.receipts[targetLaunchId]!.error).toBe("updated");
    file.receipts[targetLaunchId]!.error = "updated again";
  }, false);
  expect(store.readOnlySnapshot().file.receipts[targetLaunchId]?.error).toBe("updated again");
  expect(receiptPayloadReads).toBe(1);
  expect(receiptPayloadParses).toBe(0);
  expect(snapshotLoads).toBe(0);
  expect(second.file.receipts[targetLaunchId]?.error).toBe("updated");

  /* Another connection's commit makes the cached parse stale. Neither the next
     read nor the next write may return it. */
  const external = new SqliteAgentRegistryStore(path.join(directory, "agent-registry.sqlite"), {
    initialSnapshot: initial,
    normalize: normalizeRegistry,
  });
  external.mutate((file) => {
    file.receipts[targetLaunchId]!.error = "external";
  }, false);
  expect(store.readOnlySnapshot().file.receipts[targetLaunchId]?.error).toBe("external");
  external.mutate((file) => {
    file.receipts[targetLaunchId]!.error = "external again";
  }, false);
  store.mutate((file) => {
    expect(file.receipts[targetLaunchId]!.error).toBe("external again");
    file.receipts[targetLaunchId]!.error = "updated";
  }, false);
  expect(store.readOnlySnapshot().file.receipts[targetLaunchId]?.error).toBe("updated");
  expect(snapshotLoads).toBe(0);

  receiptPayloadParses = 0;
  expect(() => store.mutate((file) => {
    expect(file.receipts[targetLaunchId]!.error).toBe("updated");
    file.receipts[targetLaunchId]!.error = "rolled back";
    throw new Error("rollback");
  }, false)).toThrow("rollback");
  expect(receiptPayloadParses).toBe(0);
  expect(store.readOnlySnapshot().file.receipts[targetLaunchId]?.error).toBe("updated");
});

test("SQLite read-only snapshots query the durable revision only after a storage change", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-revision-cache-"));
  const filename = path.join(directory, "agent-registry.json");
  const seed = new AgentRegistry(filename);
  const receipt = beginTestSpawn(seed, "/revision-cache-seed");
  const sqliteFilename = path.join(directory, "agent-registry.sqlite");
  let revisionQueries = 0;
  const first = new SqliteAgentRegistryStore(sqliteFilename, {
    initialSnapshot: seed.snapshot(),
    normalize: normalizeRegistry,
    onRevisionQuery: () => { revisionQueries += 1; },
  });
  const external = new SqliteAgentRegistryStore(sqliteFilename, {
    initialSnapshot: seed.snapshot(),
    normalize: normalizeRegistry,
  });

  first.readOnlySnapshot();
  for (let index = 0; index < 100; index += 1) first.readOnlySnapshot();
  expect(revisionQueries).toBe(1);

  first.mutate((file) => {
    file.receipts[receipt.launchId]!.error = "local";
  }, false);
  for (let index = 0; index < 100; index += 1) first.readOnlySnapshot();
  expect(revisionQueries).toBe(1);

  external.mutate((file) => {
    file.receipts[receipt.launchId]!.error = "external";
  }, false);
  expect(first.readOnlySnapshot().file.receipts[receipt.launchId]?.error).toBe("external");
  for (let index = 0; index < 100; index += 1) first.readOnlySnapshot();
  expect(revisionQueries).toBe(2);
});

test("SQLite first boot imports JSON and preserves membership and capability digest paths", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-import-"));
  const filename = path.join(directory, "agent-registry.json");
  const digest = "a".repeat(64);
  const legacy = new AgentRegistry(filename);
  const begun = legacy.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    spawnCapabilityDigest: digest,
    launchProfile: { title: "Import SQLite membership fixture" },
    memberships: [{
      kind: "flow",
      containerId: "flow-187",
      role: "builder",
      slot: "builder:0",
      stageId: null,
      stageOrder: null,
      round: null,
      parentConversationId: null,
    }],
  });
  if (begun.kind !== "created") throw new Error("expected a new receipt");
  const expected = legacy.snapshot();

  const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read", mirrorCheckpointMs: 0 });

  expect(fs.existsSync(path.join(directory, "agent-registry.sqlite"))).toBeTrue();
  expect(sqlite.snapshot()).toEqual(expected);
  expect(sqlite.conversationIdForSpawnCapabilityDigest(digest)).toBe(begun.receipt.conversationId);
  expect(sqlite.snapshot().memberships[begun.receipt.conversationId]).toEqual([
    expect.objectContaining({ containerId: "flow-187", slot: "builder:0" }),
  ]);

  sqlite.rememberMembership(begun.receipt.conversationId, {
    kind: "pipeline",
    containerId: "pipeline-187",
    role: "builder",
    slot: "stage:build",
    stageId: "build",
    stageOrder: 1,
    round: null,
    parentConversationId: null,
  });
  sqlite.checkpointRollbackMirror();

  expect(new AgentRegistry(filename).snapshot()).toEqual(sqlite.snapshot());
});

for (const version of [1, 2]) {
  test(`dual-write migration normalizes a legacy v${version} registry deterministically across processes`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-registry-sqlite-legacy-v${version}-`));
    const filename = path.join(directory, "agent-registry.json");
    fs.writeFileSync(filename, JSON.stringify({ version, entries: {}, receipts: {} }));

    const first = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });
    expect(first.snapshot().autoBalance.claude.restartedAt).toBe(first.snapshot().autoBalance.codex.restartedAt);
    expect((JSON.parse(fs.readFileSync(filename, "utf8")) as { _sqliteRevision?: number })._sqliteRevision)
      .toBe(first.storageDiagnostics().revision!);

    const ready = path.join(directory, "restart.ready");
    const release = path.join(directory, "restart.release");
    const restarted = Bun.spawn([
      process.execPath,
      CHILD,
      "dual-writer",
      filename,
      ready,
      release,
      `legacy-v${version}-restart`,
    ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
    waitFor(ready);
    fs.writeFileSync(release, "start");
    expect(await restarted.exited).toBe(0);
    expect(await new Response(restarted.stderr).text()).toBe("");
  });
}

test("dual-write startup recreates a missing JSON mirror with the authoritative revision", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-dual-missing-mirror-"));
  const filename = path.join(directory, "agent-registry.json");
  const first = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });
  const receipt = beginTestSpawn(first, "/dual-missing-mirror");
  const expected = first.snapshot();
  fs.renameSync(filename, `${filename}.legacy-missing`);

  const recovered = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });
  const mirror = JSON.parse(fs.readFileSync(filename, "utf8")) as { _sqliteRevision?: number };

  expect(recovered.snapshot()).toEqual(expected);
  expect(recovered.snapshot().receipts[receipt.launchId]).toBeDefined();
  expect(mirror._sqliteRevision).toBe(recovered.storageDiagnostics().revision!);
  expect(recovered.storageDiagnostics().mirrorRevision).toBe(mirror._sqliteRevision!);
});

test("supersedence edges round-trip JSON ↔ SQLite with parity intact", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-supersede-"));
  const filename = path.join(directory, "agent-registry.json");
  const store = new AgentRegistry(filename);
  const predecessor = store.ensureConversation("codex", "/rounds/predecessor.jsonl", "a");
  const successor = store.ensureConversation("codex", "/rounds/successor.jsonl", "a");
  store.recordSupersedence(predecessor.id, successor.id, "recovery-spawn");
  const expected = store.snapshot();

  const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read", mirrorCheckpointMs: 0 });
  expect(sqlite.snapshot()).toEqual(expected);
  expect(sqlite.conversation(predecessor.id)?.supersededBy).toMatchObject({
    conversationId: successor.id,
    reason: "recovery-spawn",
  });

  sqlite.clearSupersedence(predecessor.id);
  expect(sqlite.conversation(predecessor.id)?.supersededBy).toBeNull();
  sqlite.checkpointRollbackMirror();
  expect(new AgentRegistry(filename).conversation(predecessor.id)?.supersededBy).toBeNull();
});

test("a staged pending supersedence edge round-trips JSON ↔ SQLite with parity intact (#383 repair)", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-pending-"));
  const filename = path.join(directory, "agent-registry.json");
  const store = new AgentRegistry(filename);
  const predecessorSessionId = ["819f4906", "3f67", "7b72", "9fbc", "9ec3b5ad1326"].join("-");
  const successorSessionId = ["919f4906", "3f67", "7b72", "9fbc", "9ec3b5ad1326"].join("-");
  const predecessorPath = `/repo/${predecessorSessionId}.jsonl`;
  const predecessor = store.ensureConversation("codex", predecessorPath, "a");
  store.upsert({
    key: { engine: "codex", sessionId: predecessorSessionId },
    artifactPath: predecessorPath,
    cwd: "/repo",
    accountId: "a",
    status: "live",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const begun = store.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    accountId: "a",
    supersedes: predecessor.id,
    supersedesReason: "stage-retry",
    launchProfile: { title: "Round-trip pending supersedence" },
  });
  if (begun.kind !== "created") throw new Error("expected create");
  store.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: successorSessionId },
    artifactPath: `/sessions/${successorSessionId}.jsonl`,
    cwd: "/repo",
    accountId: "a",
    status: "live",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  expect(Object.keys(store.snapshot().pendingSupersedence)).toHaveLength(1);

  const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" });
  expect(sqlite.snapshot()).toEqual(store.snapshot());
  expect(Object.values(sqlite.snapshot().pendingSupersedence)).toMatchObject([{
    predecessorConversationId: predecessor.id,
    successorConversationId: begun.receipt.conversationId,
    reason: "stage-retry",
  }]);
});

test("dual-write keeps JSON authoritative and SQLite reads require parity", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-parity-"));
  const filename = path.join(directory, "agent-registry.json");
  const sqliteFilename = path.join(directory, "agent-registry.sqlite");
  const dual = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });
  const receipt = beginTestSpawn(dual, "/parity");
  const mirror = JSON.parse(fs.readFileSync(filename, "utf8")) as { _sqliteRevision?: number };

  expect(mirror._sqliteRevision).toBe(dual.storageDiagnostics().revision!);
  expect(dual.storageDiagnostics().mirrorRevision).toBe(mirror._sqliteRevision!);

  expect(new AgentRegistry(filename).snapshot().receipts[receipt.launchId]).toEqual(
    new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" }).snapshot().receipts[receipt.launchId],
  );

  const db = new Database(sqliteFilename);
  const stored = db.query<{ value_json: string }, [string, string]>(
    "SELECT value_json FROM registry_rows WHERE collection = ? AND row_key = ?",
  ).get("receipts", receipt.launchId);
  if (!stored) throw new Error("expected SQLite receipt");
  const changed = JSON.parse(stored.value_json) as { cwd: string };
  changed.cwd = "/drifted";
  db.query("UPDATE registry_rows SET value_json = ? WHERE collection = ? AND row_key = ?")
    .run(JSON.stringify(changed), "receipts", receipt.launchId);
  db.close();

  expect(() => new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" })).toThrow(RegistryParityError);
});

test.each(["same-revision torn", "unstamped", "malformed", "lower", "ahead"] as const)(
  "authoritative SQLite startup keeps a %s mirror renamed without reading it (#1870)",
  (scenario) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-retire-"));
    const filename = path.join(directory, "agent-registry.json");
    const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
    const receipt = beginTestSpawn(registry, `/sqlite-${scenario.replace(/\W/g, "-")}-mirror`);
    const expected = registry.snapshot();
    const revision = registry.storageDiagnostics().revision!;
    expect(fs.existsSync(filename)).toBeFalse();

    /* What an older release's start or demotion may have written. */
    const mirror: Record<string, unknown> & ReturnType<AgentRegistry["snapshot"]> = { ...structuredClone(expected) };
    if (scenario !== "unstamped") {
      mirror._sqliteRevision = scenario === "malformed" ? "broken"
        : scenario === "lower" ? revision - 1
        : scenario === "ahead" ? revision + 1
        : revision;
    }
    if (scenario === "same-revision torn") mirror.receipts[receipt.launchId]!.cwd = "/torn-mirror";
    else delete mirror.receipts[receipt.launchId];
    const bytes = JSON.stringify(mirror);
    fs.writeFileSync(filename, bytes);

    const reads = spyOn(fs, "readFileSync");
    let recovered: AgentRegistry;
    try {
      recovered = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
      expect(reads.mock.calls.some(([target]) => target === filename)).toBeFalse();
    } finally {
      reads.mockRestore();
    }
    expect(recovered.snapshot()).toEqual(expected);
    expect(recovered.storageDiagnostics().revision).toBe(revision);
    expect(fs.existsSync(filename)).toBeFalse();
    const kept = fs.readdirSync(directory).filter((entry) => entry.startsWith("agent-registry.json.imported-"));
    expect(kept.map((entry) => fs.readFileSync(path.join(directory, entry), "utf8"))).toContain(bytes);
  },
);

test("SQLite restart normalizes legacy held-delivery rows before parity", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-held-upgrade-"));
  const filename = path.join(directory, "agent-registry.json");
  const sqliteFilename = path.join(directory, "agent-registry.sqlite");
  const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  const conversation = sqlite.ensureConversation("codex", "/sessions/legacy-held.jsonl", "default");
  const reserved = sqlite.holdDelivery(conversation.id, "continue after SQLite upgrade", "legacy-sqlite-held");

  const db = new Database(sqliteFilename);
  const stored = db.query<{ value_json: string }, [string, string]>(
    "SELECT value_json FROM registry_rows WHERE collection = ? AND row_key = ?",
  ).get("heldDeliveries", reserved.id);
  if (!stored) throw new Error("expected the held-delivery SQLite row");
  const legacy = JSON.parse(stored.value_json) as Partial<typeof reserved>;
  delete legacy.command;
  delete legacy.requestDigest;
  db.query("UPDATE registry_rows SET value_json = ? WHERE collection = ? AND row_key = ?")
    .run(JSON.stringify(legacy), "heldDeliveries", reserved.id);
  db.close();

  const restarted = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  expect(restarted.pendingDeliveries(conversation.id)[0]).toMatchObject({
    id: reserved.id,
    command: {
      operationId: reserved.id,
      kind: "send",
      policy: "interrupt-active",
    },
    requestDigest: expect.any(String),
  });
});

test("SQLite restart derives and persists explicit operation ownership before tombstone compaction", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-operation-owner-"));
  const filename = path.join(directory, "agent-registry.json");
  const sqliteFilename = path.join(directory, "agent-registry.sqlite");
  const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  const conversation = sqlite.ensureConversation("codex", "/sessions/sqlite-operation-owner.jsonl", "default");
  const command = { operationId: "sqlite-operation-owner", kind: "send" as const, policy: "queue" as const };
  const original = sqlite.holdDelivery(
    conversation.id,
    "retain SQLite operation ownership",
    "sqlite-operation-owner-client",
    "text",
    [],
    null,
    command,
  );
  const claimed = sqlite.beginDeliveryAttempt(original.id, original.generationId!);
  expect(claimed).not.toBeNull();
  sqlite.recordDeliveryOutcome(original.id, "delivered");

  const legacyDb = new Database(sqliteFilename);
  legacyDb.query("DELETE FROM registry_rows WHERE collection = ?").run("deliveryOperationOwners");
  legacyDb.close();

  const restarted = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  expect(restarted.snapshot().deliveryOperationOwners[command.operationId]).toMatchObject({
    clientMessageId: "sqlite-operation-owner-client",
    deliveryId: original.id,
    command,
  });
  for (let index = 0; index < 101; index += 1) {
    const delivery = restarted.holdDelivery(
      conversation.id,
      `later SQLite delivery ${index}`,
      `later-sqlite-delivery-${index}`,
    );
    restarted.recordDeliveryOutcome(delivery.id, "delivered");
  }
  expect(restarted.snapshot().heldDeliveries[original.id]).toBeUndefined();

  const persistedDb = new Database(sqliteFilename, { readonly: true });
  expect(persistedDb.query<{ count: number }, [string, string]>(
    "SELECT COUNT(*) AS count FROM registry_rows WHERE collection = ? AND row_key = ?",
  ).get("deliveryOperationOwners", command.operationId)?.count).toBe(1);
  persistedDb.close();
  const reopened = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  expect(reopened.snapshot().deliveryOperationOwners[command.operationId]).toMatchObject({
    terminalState: "delivered",
    requestDigest: original.requestDigest,
  });
  expect(reopened.snapshot().deliveryOperationOwners[command.operationId]).not.toHaveProperty("settledDelivery");
  expect(() => reopened.holdDelivery(
    conversation.id,
    "retain SQLite operation ownership",
    "second-sqlite-operation-owner-client",
    "text",
    [],
    null,
    command,
  )).toThrow("operation id is already reserved for another client message");
  expect(reopened.holdDelivery(
    conversation.id,
    "retain SQLite operation ownership",
    "sqlite-operation-owner-client",
    "text",
    [],
    null,
    command,
  )).toMatchObject({ id: original.id, state: "delivered", command });
});

test.each(["off", "sqlite"] as const)("retention keeps the receipts an open alarm refers to (%s store)", async (sqliteMode) => {
  const { recordSendFailureNotice, cancelSendFailureNotice } = await import("@/lib/runtime/sendFailureNotice");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-alarm-retention-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR);
  let clock = Date.parse("2026-12-05T09:00:00.000Z");
  setSystemTime(clock);
  const filename = path.join(directory, "agent-registry.json");
  let store = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
  try {
    const recipient = store.ensureConversation("codex", "/sessions/alarm-recipient.jsonl", "default");
    const sender = store.ensureConversation("codex", "/sessions/alarm-sender.jsonl", "default");
    const settle = (operationId: string, disposition: "unverified" | "lost" | undefined, fromAgent = false) => {
      clock += 1_000; setSystemTime(clock);
      const held = store.holdDelivery(recipient.id, operationId, operationId, "text", [], null, { operationId,
        ...(fromAgent ? { origin: { kind: "agent" as const, role: "reviewer", conversationId: sender.id } } : {}) });
      store.recordDeliveryOutcome(held.id, "failed", "fixture failure", disposition);
    };
    settle("counted-without-disposition", undefined);
    settle("warned", "lost", true);
    settle("warning-closed", "lost", true);
    settle("plain", "lost");
    recordSendFailureNotice(store, "warned", "failed", "fixture failure");
    recordSendFailureNotice(store, "warning-closed", "failed", "fixture failure");
    cancelSendFailureNotice("warning-closed");
    /* 205 newer failures, copied from the plain one in a single write. */
    store.close();
    const file = JSON.parse(fs.readFileSync(filename, "utf8")) as { heldDeliveries: object; deliveryOperationOwners: Record<string, DeliveryOperationOwner> };
    file.heldDeliveries = {};
    for (let index = 0; index < 205; index += 1) {
      clock += 1_000;
      const at = new Date(clock).toISOString();
      const owner = structuredClone(file.deliveryOperationOwners.plain!);
      file.deliveryOperationOwners[`newer-${index}`] = { ...owner, clientMessageId: `newer-${index}`, deliveryId: `newer-delivery-${index}`,
        command: { ...owner.command, operationId: `newer-${index}` }, createdAt: at, settledAt: at };
    }
    fs.writeFileSync(filename, JSON.stringify(file));
    store = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
    store.compactDeliveryReservations();
    const owners = () => Object.keys(store.snapshot().deliveryOperationOwners);
    expect(owners()).toHaveLength(200);
    expect(owners()).toContain("counted-without-disposition");
    expect(owners()).toContain("warned");
    expect(owners()).not.toContain("warning-closed");
    expect(owners()).not.toContain("plain");
    /* The count and the receipts behind it agree. */
    expect(store.incomingDeliveryHealth(recipient.id)?.uncertain).toBe(1);
    expect(store.unconfirmedDeliveryOwners(recipient.id).map(owner => owner.command.operationId)).toEqual(["counted-without-disposition"]);

    /* Once the alarm closes, its receipt ages out like any other. */
    cancelSendFailureNotice("warned");
    settle("last", "lost");
    store.compactDeliveryReservations();
    expect(owners()).toHaveLength(200);
    expect(owners()).not.toContain("warned");
  } finally {
    store.close(); setSystemTime();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("terminal operation ownership stays bounded with recipient evidence in JSON and SQLite", () => {
  for (const backend of ["json", "sqlite"] as const) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-registry-bounded-owners-${backend}-`));
    const filename = path.join(directory, "agent-registry.json");
    const sqliteFilename = path.join(directory, "agent-registry.sqlite");
    const storage = { sqliteMode: backend === "sqlite" ? "sqlite" as const : "off" as const };
    let store = new AgentRegistry(filename, undefined, undefined, storage);
    const conversation = store.ensureConversation("codex", `/sessions/bounded-owners-${backend}.jsonl`, "default");
    const writeFailures = (start: number, end: number) => {
      for (let index = start; index < end; index += 1) {
        const suffix = String(index).padStart(3, "0");
        const delivery = store.holdDelivery(
          conversation.id,
          `sensitive failed payload ${backend} ${suffix}`,
          `bounded-owner-client-${backend}-${suffix}`,
          "text",
          [],
          null,
          {
            operationId: `bounded-owner-operation-${backend}-${suffix}`,
            kind: "send",
            policy: "queue",
          },
        );
        if (!store.beginDeliveryAttempt(delivery.id, delivery.generationId!)) {
          throw new Error("expected explicit operation delivery attempt");
        }
        store.recordDeliveryOutcome(delivery.id, "failed", "host unavailable");
      }
    };
    const sqliteOwnerStats = () => {
      const db = new Database(sqliteFilename, { readonly: true });
      const stats = db.query<{ count: number; bytes: number }, [string]>(
        "SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(value_json)), 0) AS bytes FROM registry_rows WHERE collection = ?",
      ).get("deliveryOperationOwners")!;
      const payload = db.query<{ value_json: string }, [string]>(
        "SELECT value_json FROM registry_rows WHERE collection = ? ORDER BY row_order",
      ).all("deliveryOperationOwners").map((row) => row.value_json).join("\n");
      db.close();
      return { ...stats, payload };
    };

    writeFailures(0, 220);
    const firstJsonBytes = backend === "json" ? fs.statSync(filename).size : 0;
    const firstSqliteStats = backend === "sqlite" ? sqliteOwnerStats() : null;
    writeFailures(220, 440);
    store.compactDeliveryReservations();

    const snapshot = store.snapshot();
    expect(Object.keys(snapshot.deliveryOperationOwners)).toHaveLength(200);
    expect(Object.values(snapshot.deliveryOperationOwners).every((owner) =>
      owner.terminalState === "failed" && !("settledDelivery" in owner))).toBeTrue();
    const retainedIndex = "250";
    const retainedOperationId = `bounded-owner-operation-${backend}-${retainedIndex}`;
    const retainedText = `sensitive failed payload ${backend} ${retainedIndex}`;
    const retainedClientId = `bounded-owner-client-${backend}-${retainedIndex}`;
    expect(snapshot.deliveryOperationOwners[retainedOperationId]).toMatchObject({
      terminalState: "failed",
      requestDigest: expect.any(String),
      evidenceText: retainedText,
    });
    expect(Object.values(snapshot.heldDeliveries)
      .some((delivery) => delivery.command.operationId === retainedOperationId)).toBeFalse();
    if (backend === "json") {
      // Recipient acknowledgements need the bounded owner evidence after compaction.
      expect(JSON.parse(fs.readFileSync(filename, "utf8")).deliveryOperationOwners[retainedOperationId].evidenceText).toBe(retainedText);
      expect(fs.statSync(filename).size).toBeLessThanOrEqual(firstJsonBytes + 16_384);
    } else {
      /* SQLite is the only store: no JSON is written at all (#1870). */
      expect(fs.existsSync(filename)).toBeFalse();
      const secondSqliteStats = sqliteOwnerStats();
      expect(secondSqliteStats.count).toBe(200);
      expect(secondSqliteStats.bytes).toBeLessThanOrEqual(firstSqliteStats!.bytes + 4_096);
      expect(secondSqliteStats.payload).toContain(retainedText);
    }

    store = new AgentRegistry(filename, undefined, undefined, storage);
    expect(store.holdDelivery(
      conversation.id,
      retainedText,
      retainedClientId,
      "text",
      [],
      null,
      { operationId: retainedOperationId, kind: "send", policy: "queue" },
    )).toMatchObject({ state: "failed", text: retainedText });
    expect(Object.values(store.snapshot().heldDeliveries)
      .some((delivery) => delivery.command.operationId === retainedOperationId)).toBeFalse();
    expect(() => store.holdDelivery(
      conversation.id,
      `${retainedText} changed`,
      retainedClientId,
      "text",
      [],
      null,
      { operationId: retainedOperationId, kind: "send", policy: "queue" },
    )).toThrow("operation id is already reserved for another client message");
    const unrelated = store.ensureConversation("codex", `/sessions/unrelated-${backend}.jsonl`, "default");
    expect(() => store.holdDelivery(
      unrelated.id,
      retainedText,
      retainedClientId,
      "text",
      [],
      null,
      { operationId: retainedOperationId, kind: "send", policy: "queue" },
    )).toThrow("operation id is already reserved for another client message");
  }
}, 60_000);

test("dual-write leaves both backends unchanged after a no-op mutation", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-noop-"));
  const filename = path.join(directory, "agent-registry.json");
  const sqliteFilename = path.join(directory, "agent-registry.sqlite");
  let replaceCalls = 0;
  const dual = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "dual-write",
    beforeDualWriteMutationReplace: () => { replaceCalls += 1; },
  });
  dual.setEngineRouting("codex", "work");
  expect(replaceCalls).toBe(1);
  const before = fs.statSync(filename);
  const db = new Database(sqliteFilename);
  const revision = () => Number(db.query<{ value: string }, [string]>(
    "SELECT value FROM registry_meta WHERE key = ?",
  ).get("revision")?.value ?? -1);
  const beforeRevision = revision();

  expect(dual.releaseStructuredHostClaim(
    { engine: "codex", sessionId: "missing-session" },
    "missing-owner",
    99,
  )).toBeFalse();

  const after = fs.statSync(filename);
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(revision()).toBe(beforeRevision);
  expect(replaceCalls).toBe(1);
  db.close();
});

test("dual-write rollback restores a stamped current mirror after a replacement failure", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-dual-rollback-stamp-"));
  const filename = path.join(directory, "agent-registry.json");
  const dual = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "dual-write",
    beforeDualWriteMutationReplace: () => { throw new Error("injected SQLite replacement failure"); },
  });
  const legacy = JSON.parse(fs.readFileSync(filename, "utf8")) as { _sqliteRevision?: number };
  delete legacy._sqliteRevision;
  fs.writeFileSync(filename, JSON.stringify(legacy));

  expect(() => beginTestSpawn(dual, "/dual-rollback-stamp")).toThrow("injected SQLite replacement failure");

  const mirror = JSON.parse(fs.readFileSync(filename, "utf8")) as { _sqliteRevision?: number };
  expect(mirror._sqliteRevision).toBe(dual.storageDiagnostics().revision!);
  expect(dual.storageDiagnostics().mirrorRevision).toBe(mirror._sqliteRevision!);
  expect(dual.snapshot().receipts).toEqual({});
});

for (const sqliteMode of ["read", "sqlite"] as const) {
  test(`${sqliteMode} mode leaves the durable revision unchanged after a missing claim release`, () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-registry-${sqliteMode}-noop-`));
    const filename = path.join(directory, "agent-registry.json");
    beginTestSpawn(new AgentRegistry(filename), "/seed");
    const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
    const before = registry.storageDiagnostics().revision;

    expect(registry.releaseStructuredHostClaim({ engine: "codex", sessionId: "missing" }, "owner", 1)).toBeFalse();

    expect(registry.storageDiagnostics().revision).toBe(before);
    expect(registry.storageDiagnostics().mirrorDirty).toBeFalse();
  });
}

test("dual-write fails closed when SQLite is ahead of its JSON mirror", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-transition-"));
  const filename = path.join(directory, "agent-registry.json");
  /* `read` keeps a rollback mirror; its checkpoint never runs here, so the
     mirror stays behind the SQLite commit. */
  const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read", scheduleMirrorCheckpoint: () => ({}) });
  const conversation = sqlite.ensureConversation("codex", "/sessions/sqlite-only.jsonl", "sqlite-only");
  const staleMirror = fs.readFileSync(filename, "utf8");

  expect(() => new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" })).toThrow(RegistryParityError);
  expect(fs.readFileSync(filename, "utf8")).toBe(staleMirror);

  const recovered = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" });
  expect(recovered.snapshot().conversations[conversation.id]).toBeDefined();
  expect(new AgentRegistry(filename).snapshot().conversations[conversation.id]).toBeDefined();
});

test("dual-write startup serializes SQLite replacement with a concurrent writer", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-dual-startup-"));
  const filename = path.join(directory, "agent-registry.json");
  new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });
  const startupReady = path.join(directory, "startup.ready");
  const releaseStartup = path.join(directory, "startup.release");
  const startup = Bun.spawn([process.execPath, CHILD, "dual-startup", filename, startupReady, releaseStartup], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  waitFor(startupReady);

  const writerReady = path.join(directory, "writer.ready");
  const startWriter = path.join(directory, "writer.start");
  const attempted = path.join(directory, "writer.attempted");
  const writer = Bun.spawn([
    process.execPath,
    CHILD,
    "dual-writer",
    filename,
    writerReady,
    startWriter,
    "concurrent-dual-writer",
    "0",
    attempted,
  ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  waitFor(writerReady);
  fs.writeFileSync(startWriter, "start");
  waitFor(attempted);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  expect(fs.existsSync(`${attempted}.done`)).toBeFalse();

  fs.writeFileSync(releaseStartup, "release");
  expect(await Promise.all([startup.exited, writer.exited])).toEqual([0, 0]);
  expect(await Promise.all([
    new Response(startup.stderr).text(),
    new Response(writer.stderr).text(),
  ])).toEqual(["", ""]);

  const dual = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });
  expect(Object.values(dual.snapshot().conversations).some((conversation) =>
    conversation.generations.some((generation) => generation.path === "/sessions/concurrent-dual-writer.jsonl"))).toBeTrue();
  expect((JSON.parse(fs.readFileSync(filename, "utf8")) as { _sqliteRevision?: number })._sqliteRevision)
    .toBe(dual.storageDiagnostics().revision!);
});

for (const mode of ["read", "sqlite"] as const) {
  test(`dual-write startup fails closed across a concurrent ${mode} writer`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-registry-${mode}-transition-`));
    const filename = path.join(directory, "agent-registry.json");
    new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });
    const startupReady = path.join(directory, "startup.ready");
    const releaseStartup = path.join(directory, "startup.release");
    const startup = Bun.spawn([process.execPath, CHILD, "dual-startup", filename, startupReady, releaseStartup], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    waitFor(startupReady);

    const writerReady = path.join(directory, "writer.ready");
    const startWriter = path.join(directory, "writer.start");
    const writerDone = path.join(directory, "writer.done");
    const writer = Bun.spawn([
      process.execPath,
      CHILD,
      "transition-writer",
      filename,
      writerReady,
      startWriter,
      mode,
      "0",
      writerDone,
    ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
    waitFor(writerReady);
    fs.writeFileSync(startWriter, "start");
    expect(await writer.exited).toBe(0);
    expect(await new Response(writer.stderr).text()).toBe("");

    fs.writeFileSync(releaseStartup, "release");
    expect(await startup.exited).not.toBe(0);
    expect(await new Response(startup.stderr).text()).toContain("RegistryParityError");

    const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
    expect(Object.values(sqlite.snapshot().conversations).some((conversation) =>
      conversation.generations.some((generation) => generation.path === `/sessions/${mode}.jsonl`))).toBeTrue();
    /* The SQLite open kept the JSON renamed and wrote no mirror (#1870). */
    expect(fs.existsSync(filename)).toBeFalse();
    expect(new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" })
      .conversationForPath(`/sessions/${mode}.jsonl`)).toBeDefined();
  });
}

test("dual-write mutation fails closed across a concurrent SQLite writer", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-dual-mutation-transition-"));
  const filename = path.join(directory, "agent-registry.json");
  new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });
  const writerReady = path.join(directory, "writer.ready");
  const startWriter = path.join(directory, "writer.start");
  const writerDone = path.join(directory, "writer.done");
  const writer = Bun.spawn([
    process.execPath,
    CHILD,
    "transition-writer",
    filename,
    writerReady,
    startWriter,
    "sqlite",
    "0",
    writerDone,
  ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  waitFor(writerReady);
  const dual = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "dual-write",
    beforeDualWriteMutationReplace: () => {
      fs.writeFileSync(startWriter, "start");
      waitFor(`${writerDone}.done`);
    },
  });

  expect(() => dual.ensureConversation("codex", "/sessions/dual.jsonl", "dual")).toThrow(RegistryParityError);
  expect(await writer.exited).toBe(0);
  expect(await new Response(writer.stderr).text()).toBe("");

  const recovered = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" });
  expect(recovered.conversationForPath("/sessions/sqlite.jsonl")).toBeDefined();
  expect(recovered.conversationForPath("/sessions/dual.jsonl")).toBeNull();
  expect((JSON.parse(fs.readFileSync(filename, "utf8")) as { _sqliteRevision?: number })._sqliteRevision)
    .toBe(recovered.storageDiagnostics().revision!);
  expect(new AgentRegistry(filename).snapshot()).toEqual(recovered.snapshot());
});

test("SQLite restart preserves first-owner insertion order for shared paths", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-order-"));
  const filename = path.join(directory, "agent-registry.json");
  const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  /* Conversation ids are random, and the later conversation has to sort
     before the first one. A descending sequence gives that on the first
     attempt; drawing until it happened failed about once in a hundred runs. */
  let issued = 0;
  const ids = spyOn(crypto, "randomUUID").mockImplementation(() => (
    `${(0xffff_ffff - issued++).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`
  ));
  let first: ReturnType<AgentRegistry["ensureConversation"]>;
  let later: ReturnType<AgentRegistry["ensureConversation"]>;
  try {
    first = sqlite.ensureConversation("codex", "/sessions/first-owner.jsonl", "first");
    later = sqlite.ensureConversation("codex", "/sessions/later-owner.jsonl", "later");
  } finally {
    ids.mockRestore();
  }
  expect(later.id < first.id).toBeTrue();
  const db = new Database(path.join(directory, "agent-registry.sqlite"));
  const stored = db.query<{ value_json: string }, [string, string]>(
    "SELECT value_json FROM registry_rows WHERE collection = ? AND row_key = ?",
  ).get("conversations", later.id);
  if (!stored) throw new Error("expected the later SQLite conversation");
  const duplicateOwner = JSON.parse(stored.value_json) as { continuityPaths: string[] };
  duplicateOwner.continuityPaths.push("/sessions/first-owner.jsonl");
  db.query("UPDATE registry_rows SET value_json = ? WHERE collection = ? AND row_key = ?")
    .run(JSON.stringify(duplicateOwner), "conversations", later.id);
  db.close();

  const restarted = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });

  expect(restarted.conversationForPath("/sessions/first-owner.jsonl")?.id).toBe(first.id);
});

test("rollback rebaseline imports off-mode writes into a fresh SQLite database", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-rollback-rebaseline-"));
  const filename = path.join(directory, "agent-registry.json");
  const dualReady = path.join(directory, "dual.ready");
  const startDual = path.join(directory, "dual.start");
  const dual = Bun.spawn([
    process.execPath,
    CHILD,
    "dual-writer",
    filename,
    dualReady,
    startDual,
    "before-rollback",
  ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  waitFor(dualReady);
  fs.writeFileSync(startDual, "start");
  expect(await dual.exited).toBe(0);

  const offReady = path.join(directory, "off.ready");
  const startOff = path.join(directory, "off.start");
  const off = Bun.spawn([
    process.execPath,
    CHILD,
    "writer-json",
    filename,
    offReady,
    startOff,
    "after-rollback",
    "1",
  ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  waitFor(offReady);
  fs.writeFileSync(startOff, "start");
  expect(await off.exited).toBe(0);

  const sqliteFilename = path.join(directory, "agent-registry.sqlite");
  for (const suffix of ["", "-wal", "-shm"]) {
    const active = `${sqliteFilename}${suffix}`;
    if (fs.existsSync(active)) fs.renameSync(active, `${active}.rollback-evidence`);
  }

  const resumed = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });
  expect(resumed.conversationForPath("/sessions/after-rollback-000.jsonl")).toBeDefined();
  expect(new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" })
    .conversationForPath("/sessions/after-rollback-000.jsonl")).toBeDefined();
});

test("two SQLite registry processes preserve every concurrent write without registry locks", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-writers-"));
  const filename = path.join(directory, "agent-registry.json");
  const seed = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" });
  seed.ensureConversation("codex", "/sessions/seed.jsonl", "seed");
  const start = path.join(directory, "start");
  const count = 40;
  const children = ["alpha", "beta"].map((label) => {
    const ready = path.join(directory, `${label}.ready`);
    const child = Bun.spawn([process.execPath, CHILD, "writer", filename, ready, start, label, String(count)], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { child, ready };
  });
  for (const { ready } of children) waitFor(ready);
  fs.writeFileSync(start, "start");

  const exits = await Promise.all(children.map(({ child }) => child.exited));
  const errors = await Promise.all(children.map(({ child }) => new Response(child.stderr).text()));
  expect(exits).toEqual([0, 0]);
  expect(errors).toEqual(["", ""]);

  const snapshot = seed.snapshot();
  const written = Object.values(snapshot.conversations).filter((conversation) =>
    conversation.generations.some((generation) => /\/(?:alpha|beta)-\d+\.jsonl$/.test(generation.path)));
  expect(written).toHaveLength(count * 2);
  expect(new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" }).snapshot()).toEqual(snapshot);
  expect(fs.existsSync(`${filename}.write-lock`)).toBeFalse();
});

test("WAL readers stay available during a writer transaction", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-reader-"));
  const filename = path.join(directory, "agent-registry.json");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" });
  const existing = registry.ensureConversation("codex", "/sessions/reader-seed.jsonl", "seed");
  const ready = path.join(directory, "ready");
  const release = path.join(directory, "release");
  const child = Bun.spawn([process.execPath, CHILD, "hold", filename, ready, release], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  waitFor(ready);

  expect(registry.snapshot().conversations[existing.id]).toBeDefined();
  expect(registry.snapshot().conversations.conversation_crash_mid_write).toBeUndefined();

  fs.writeFileSync(release, "release");
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stderr).text()).toBe("");
  expect(registry.snapshot().conversations.conversation_crash_mid_write).toBeDefined();
});

test("a process exit inside a SQLite transaction rolls the registry back", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-crash-"));
  const filename = path.join(directory, "agent-registry.json");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" });
  const existing = registry.ensureConversation("codex", "/sessions/crash-seed.jsonl", "seed");
  const ready = path.join(directory, "ready");
  const unusedRelease = path.join(directory, "unused-release");
  const child = Bun.spawn([process.execPath, CHILD, "crash", filename, ready, unusedRelease], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  waitFor(ready);

  expect(await child.exited).toBe(73);
  expect(await new Response(child.stderr).text()).toBe("");
  const recovered = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" }).snapshot();
  expect(recovered.conversations[existing.id]).toBeDefined();
  expect(recovered.conversations.conversation_crash_mid_write).toBeUndefined();
});

test("restart refreshes the JSON rollback mirror after a post-commit process exit", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-post-commit-"));
  const filename = path.join(directory, "agent-registry.json");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" });
  registry.ensureConversation("codex", "/sessions/post-commit-seed.jsonl", "seed");
  const ready = path.join(directory, "ready");
  const unusedRelease = path.join(directory, "unused-release");
  const child = Bun.spawn([process.execPath, CHILD, "commit-crash", filename, ready, unusedRelease], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  waitFor(ready);

  expect(await child.exited).toBe(74);
  expect(await new Response(child.stderr).text()).toBe("");
  const recovered = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" }).snapshot();
  expect(recovered.conversations.conversation_crash_mid_write).toBeDefined();
  expect(new AgentRegistry(filename).snapshot()).toEqual(recovered);
});

test("SQLite-only operations write no JSON and keep no rollback mirror (#1870)", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-only-"));
  const filename = path.join(directory, "agent-registry.json");
  let mirrorWrites = 0;
  const sqlite = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "sqlite",
    afterMirrorWrite: () => { mirrorWrites += 1; },
  });

  const conversation = sqlite.ensureConversation("codex", "/sessions/sqlite-only.jsonl", "work");
  sqlite.checkpointRollbackMirror();

  expect(sqlite.snapshot().conversations[conversation.id]).toBeDefined();
  expect(mirrorWrites).toBe(0);
  expect(fs.existsSync(filename)).toBeFalse();
  expect(sqlite.storageDiagnostics()).toMatchObject({ mirrorRevision: null, mirrorDirty: false, mirrorCheckpointAtMs: null });

  const restarted = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  expect(fs.existsSync(filename)).toBeFalse();
  expect(restarted.snapshot()).toEqual(sqlite.snapshot());
});

test("dual-write release demotion leaves the authoritative JSON handoff untouched", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-dual-write-handoff-"));
  const filename = path.join(directory, "agent-registry.json");
  beginTestSpawn(new AgentRegistry(filename), "/seed");
  let rollbackWrites = 0;
  const retiring = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "dual-write",
    afterMirrorWrite: () => { rollbackWrites += 1; },
  });
  const successor = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "dual-write" });

  retiring.checkpointRollbackMirror();
  beginTestSpawn(successor, "/successor");

  expect(rollbackWrites).toBe(0);
  expect((JSON.parse(fs.readFileSync(filename, "utf8")) as { _sqliteRevision?: number })._sqliteRevision)
    .toBe(successor.storageDiagnostics().revision!);
  expect(new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" }).snapshot())
    .toEqual(successor.snapshot());
});

test("read mode bounds rollback mirror writes and exposes checkpoint diagnostics", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-mirror-cadence-"));
  const filename = path.join(directory, "agent-registry.json");
  let now = 1_000;
  const checkpoints: Array<() => void> = [];
  beginTestSpawn(new AgentRegistry(filename), "/seed");
  const registry = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "read",
    mirrorCheckpointMs: 5_000,
    now: () => now,
    scheduleMirrorCheckpoint: (callback) => {
      checkpoints.push(callback);
      return { unref() {} };
    },
  });
  const initialRevision = JSON.parse(fs.readFileSync(filename, "utf8"))._sqliteRevision;

  beginTestSpawn(registry, "/cursor-1");
  beginTestSpawn(registry, "/cursor-2");
  expect(JSON.parse(fs.readFileSync(filename, "utf8"))._sqliteRevision).toBe(initialRevision);
  expect(registry.storageDiagnostics()).toMatchObject({
    backendMode: "read",
    mirrorDirty: true,
    mirrorAgeMs: 0,
  });

  now += 5_001;
  expect(checkpoints).toHaveLength(1);
  checkpoints.shift()!();
  expect(JSON.parse(fs.readFileSync(filename, "utf8"))._sqliteRevision).toBeGreaterThan(initialRevision);
  expect(registry.storageDiagnostics()).toMatchObject({ mirrorDirty: false, mirrorAgeMs: 0 });
});

test("read mode schedules only the remaining rollback checkpoint interval", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-mirror-boundary-"));
  const filename = path.join(directory, "agent-registry.json");
  let now = 1_000;
  const delays: number[] = [];
  beginTestSpawn(new AgentRegistry(filename), "/seed");
  const registry = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "read",
    mirrorCheckpointMs: 5_000,
    now: () => now,
    scheduleMirrorCheckpoint: (_callback, delayMs) => {
      delays.push(delayMs);
      return { unref() {} };
    },
  });

  now += 4_999;
  beginTestSpawn(registry, "/boundary");

  expect(registry.storageDiagnostics().mirrorAgeMs).toBe(4_999);
  expect(delays).toEqual([1]);
});

test("one rollback checkpoint publishes one coherent snapshot under sustained writers", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-bounded-checkpoint-"));
  const filename = path.join(directory, "agent-registry.json");
  beginTestSpawn(new AgentRegistry(filename), "/seed");
  const writer = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "read" });
  const scheduled: Array<() => void> = [];
  let concurrentWrites = false;
  let mirrorWrites = 0;
  const checkpoint = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "read",
    mirrorCheckpointMs: 60_000,
    scheduleMirrorCheckpoint: (callback) => { scheduled.push(callback); return { unref() {} }; },
    afterMirrorWrite: () => {
      mirrorWrites += 1;
      if (concurrentWrites) beginTestSpawn(writer, `/concurrent-${mirrorWrites}`);
    },
  });
  beginTestSpawn(checkpoint, "/dirty");
  concurrentWrites = true;
  checkpoint.checkpointRollbackMirror();

  /* Startup plus this checkpoint: a writer behind every mirror write never
     turns the checkpoint into a chase, it writes once and reschedules. */
  expect(mirrorWrites).toBe(2);
  expect(checkpoint.storageDiagnostics().mirrorDirty).toBeTrue();
  expect(scheduled).toHaveLength(1);
  const mirror = JSON.parse(fs.readFileSync(filename, "utf8")) as { _sqliteRevision: number };
  expect(mirror._sqliteRevision).toBeLessThan(writer.storageDiagnostics().revision!);
});

test("failed rollback checkpoints retry with bounded backoff until the mirror converges", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-checkpoint-retry-"));
  const filename = path.join(directory, "agent-registry.json");
  beginTestSpawn(new AgentRegistry(filename), "/seed");
  const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
  let failCheckpoint = false;
  const registry = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "read",
    mirrorCheckpointMs: 5_000,
    now: () => 1_000,
    scheduleMirrorCheckpoint: (callback, delayMs) => {
      scheduled.push({ callback, delayMs });
      return { unref() {} };
    },
    afterMirrorWrite: () => {
      if (failCheckpoint) throw new Error("injected checkpoint failure");
    },
  });
  beginTestSpawn(registry, "/dirty");
  expect(scheduled.map(({ delayMs }) => delayMs)).toEqual([5_000]);

  failCheckpoint = true;
  scheduled.shift()!.callback();
  expect(registry.storageDiagnostics().mirrorDirty).toBeTrue();
  expect(scheduled.map(({ delayMs }) => delayMs)).toEqual([1_000]);

  failCheckpoint = false;
  scheduled.shift()!.callback();
  expect(registry.storageDiagnostics().mirrorDirty).toBeFalse();
  expect(scheduled).toHaveLength(0);
});

test("production-sized read burn-in checkpoints the current cached snapshot without reloading history", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-read-no-snapshot-"));
  const filename = path.join(directory, "agent-registry.json");
  const seed = new AgentRegistry(filename);
  const template = beginTestSpawn(seed, "/read-seed");
  const production = seed.snapshot();
  for (let index = 1; index < 18_000; index += 1) {
    const launchId = `read-seed-${String(index).padStart(5, "0")}`;
    production.receipts[launchId] = { ...structuredClone(template), launchId };
  }
  const payload = JSON.stringify(production);
  expect(Buffer.byteLength(payload)).toBeGreaterThanOrEqual(14_660_822);
  fs.writeFileSync(filename, payload);
  let snapshotLoads = 0;
  let now = 1_000;
  const checkpoints: Array<() => void> = [];
  const registry = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "read",
    mirrorCheckpointMs: 60_000,
    now: () => now,
    scheduleMirrorCheckpoint: (callback) => {
      checkpoints.push(callback);
      return { unref() {} };
    },
    onSqliteSnapshotLoad: () => { snapshotLoads += 1; },
  });
  const startupLoads = snapshotLoads;
  const durations: number[] = [];
  for (let index = 0; index < 12; index += 1) {
    const startedAt = performance.now();
    registry.ensureConversation("codex", `/sessions/read-${index}.jsonl`, "read-burn-in");
    durations.push(performance.now() - startedAt);
  }

  /* Deferred is what the load count says: not one full snapshot load across
     twelve mutations. Their times are reported, never asserted (#1761). */
  expect(snapshotLoads).toBe(startupLoads);
  expect(registry.storageDiagnostics().mirrorDirty).toBeTrue();

  now += 60_000;
  const dueStartedAt = performance.now();
  registry.ensureConversation("codex", "/sessions/read-due.jsonl", "read-burn-in");
  const dueMutationMs = performance.now() - dueStartedAt;
  console.log(JSON.stringify({ probe: "registry-read-burn-in", p95Ms: Math.round(percentile(durations, 0.95)), dueMutationMs: Math.round(dueMutationMs) }));
  expect(snapshotLoads).toBe(startupLoads);

  checkpoints.shift()!();
  expect(snapshotLoads).toBe(startupLoads);
  const mirrored = JSON.parse(fs.readFileSync(filename, "utf8"));
  expect(Object.keys(mirrored.receipts)).toHaveLength(18_000);
  expect(mirrored._sqliteRevision).toBe(registry.storageDiagnostics().revision);
  expect(registry.storageDiagnostics().mirrorDirty).toBeFalse();
});

test("SQLite snapshot cache follows external revisions and reports writer metrics", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-snapshot-cache-"));
  const filename = path.join(directory, "agent-registry.json");
  beginTestSpawn(new AgentRegistry(filename), "/seed");
  const waits: number[] = [];
  const first = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "sqlite",
    onSqliteWriterWait: (duration) => waits.push(duration),
  });
  const second = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });

  first.readOnlySnapshot();
  beginTestSpawn(second, "/external-writer");
  expect(first.readOnlySnapshot().receipts).toEqual(expect.objectContaining(
    Object.fromEntries(Object.entries(second.snapshot().receipts)),
  ));
  beginTestSpawn(first, "/metric-writer");
  expect(waits.length).toBeGreaterThan(0);
  expect(first.storageDiagnostics()).toMatchObject({
    backendMode: "sqlite",
    revision: expect.any(Number),
    transactionCount: expect.any(Number),
    writerRatePerSecond: expect.any(Number),
    writerWaitP95Ms: expect.any(Number),
    transactionP95Ms: expect.any(Number),
  });
});

test("unchanged structured-host checkpoints avoid collection materialization", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-host-noop-"));
  const filename = path.join(directory, "agent-registry.json");
  const reads = new Map<string, number>();
  const registry = new AgentRegistry(filename, () => false, undefined, {
    sqliteMode: "sqlite",
    onSqliteRowPayloadRead: (collection, count) => {
      reads.set(collection, (reads.get(collection) ?? 0) + count);
    },
  });
  const key = { engine: "codex" as const, sessionId: "host-noop" };
  const host = {
    kind: "codex-app-server" as const,
    endpoint: "stdio:host-noop",
    process: { pid: 41, startIdentity: "host-noop-process" },
    eventCursor: 17,
    protocolVersion: "v2",
    writerClaimEpoch: 0,
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
  };
  registry.upsert({
    key,
    artifactPath: "/sessions/host-noop.jsonl",
    cwd: "/repo",
    accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: "/repo" }),
    status: "unhosted",
    host: null,
    structuredHost: host,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const claimed = registry.claimStructuredHost(key, host.process, { allowUnhosted: true });
  if (!claimed?.claimOwner) throw new Error("expected a structured-host claim");
  const claimedHost = { ...host, writerClaimEpoch: claimed.claimEpoch };
  registry.setStructuredHostClaimed(key, claimedHost, "idle", claimed.claimOwner, claimed.claimEpoch);
  reads.clear();
  const revision = registry.storageDiagnostics().revision;

  expect(registry.setStructuredHostClaimed(
    key,
    claimedHost,
    "idle",
    claimed.claimOwner,
    claimed.claimEpoch,
  )).toMatchObject({ status: "idle", structuredHost: { eventCursor: 17 } });

  expect(registry.storageDiagnostics().revision).toBe(revision);
  expect(reads.get("entries")).toBe(1);
  expect(reads.get("conversations") ?? 0).toBe(0);
  fs.rmSync(directory, { recursive: true, force: true });
});

test("SQLite ordered collection reads use the collection-order index", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-order-index-"));
  const filename = path.join(directory, "agent-registry.json");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  for (let index = 0; index < 20; index += 1) {
    registry.ensureConversation("codex", `/sessions/order-index-${index}.jsonl`, "default");
  }

  const db = new Database(path.join(directory, "agent-registry.sqlite"), { readonly: true });
  const plan = db.query<{ detail: string }, [string]>(
    "EXPLAIN QUERY PLAN SELECT collection, row_key, value_json, row_order FROM registry_rows WHERE collection = ? ORDER BY row_order",
  ).all("conversations");
  db.close();

  expect(plan.some((row) => row.detail.includes("registry_rows_collection_order"))).toBeTrue();
  expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBeFalse();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("SQLite replacement writes only changed positions while preserving replacement order", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-replacement-order-"));
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const receipt = beginTestSpawn(seed, "/replacement-order");
  const initial = seed.snapshot();
  initial.receipts = Object.fromEntries(Array.from({ length: 650 }, (_, index) => {
    const launchId = `replacement-${index}`;
    return [launchId, { ...receipt, launchId }];
  }));
  const filename = path.join(directory, "registry.sqlite");
  const store = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
  const observer = new Database(filename);
  observer.exec(`
    CREATE TABLE position_writes (row_key TEXT);
    CREATE TRIGGER observe_position_write AFTER UPDATE OF row_order ON registry_rows
    BEGIN INSERT INTO position_writes VALUES (NEW.row_key); END;
  `);
  const next = store.snapshot();
  next.file.receipts.appended = { ...receipt, launchId: "appended" };
  expect(store.replace(next.file, next.revision).replaced).toBe(true);
  expect(observer.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM position_writes").get()!.count).toBe(0);
  expect(Object.keys(store.snapshot().file.receipts).at(-1)).toBe("appended");

  const reordered = store.snapshot();
  const rows = Object.entries(reordered.file.receipts);
  reordered.file.receipts = Object.fromEntries([rows.at(-1)!, ...rows.slice(1, -1)]);
  expect(store.replace(reordered.file, reordered.revision).replaced).toBe(true);
  expect(Object.keys(store.snapshot().file.receipts)).toEqual(Object.keys(reordered.file.receipts));
  expect(observer.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM position_writes").get()!.count).toBe(1);
  observer.close();
});

test("SQLite writers acquire a released lock without the long busy-handler sleep", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-writer-wakeup-"));
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const receipt = beginTestSpawn(seed, "/writer-wakeup");
  const filename = path.join(directory, "registry.sqlite");
  let acquiredAt = 0;
  /* The deadline clock is read after every busy attempt, which makes it the
     place to watch the wait from: it lets the holder go on the first busy
     attempt, and reads the busy handler that attempt actually ran under. */
  let onBusyAttempt: () => void = () => {};
  const store: SqliteAgentRegistryStore = new SqliteAgentRegistryStore(filename, {
    initialSnapshot: seed.snapshot(), normalize: normalizeRegistry,
    onWriterWait: () => { acquiredAt = Date.now(); },
    writerClock: () => { onBusyAttempt(); return performance.now(); },
  });
  const connection = (store as unknown as { db: Database }).db;
  const delays: number[] = [];
  for (let pulse = 0; pulse < 4; pulse++) {
    const ready = path.join(directory, `ready-${pulse}`);
    const release = path.join(directory, `release-${pulse}`);
    const released = path.join(directory, `released-${pulse}`);
    const holder = Bun.spawn([process.execPath, "-e", `
      const fs = require("node:fs");
      const { Database } = require("bun:sqlite");
      const [filename, ready, release, released] = process.argv.slice(1);
      const db = new Database(filename);
      db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
      fs.writeFileSync(ready, "ready");
      while (!fs.existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      db.exec("COMMIT");
      fs.writeFileSync(released, String(Date.now()));
      db.close();
    `, filename, ready, release, released], { stdout: "pipe", stderr: "pipe" });
    const deadline = performance.now() + 2_000;
    while (!fs.existsSync(ready) && performance.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
    expect(fs.existsSync(ready)).toBe(true);
    const busyTimeouts: number[] = [];
    let clockReads = 0;
    onBusyAttempt = () => {
      clockReads += 1;
      if (clockReads === 1) return; // the read that starts the deadline
      busyTimeouts.push(connection.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!.timeout);
      if (!fs.existsSync(release)) fs.writeFileSync(release, "release");
    };
    store.mutate((file) => { file.receipts[receipt.launchId]!.error = `pulse-${pulse}`; }, false);
    onBusyAttempt = () => {};
    expect(await holder.exited).toBe(0);
    expect(await new Response(holder.stderr).text()).toBe("");
    /* The writer met the held lock and retried under the 5 ms handler, never
       SQLite's default one that grows its sleep to 100 ms. */
    expect(busyTimeouts.length).toBeGreaterThan(0);
    expect(busyTimeouts.every((timeout) => timeout === 5)).toBe(true);
    expect(store.snapshot().file.receipts[receipt.launchId]!.error).toBe(`pulse-${pulse}`);
    delays.push(Math.max(0, acquiredAt - Number(fs.readFileSync(released, "utf8"))));
  }
  expect(connection.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!.timeout).toBe(5_000);
  // Reported, not asserted: how soon this runner woke is not the property (#1761).
  console.info(`[agent registry writer wakeup] release-to-acquire delays: ${delays.join(", ")}ms`);
});

test("SQLite mutation acquisition retains the five-second deadline and leaves a held writer untouched", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-writer-deadline-"));
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const receipt = beginTestSpawn(seed, "/writer-deadline");
  const filename = path.join(directory, "registry.sqlite");
  const clock = { now: 0, step: 0, reads: 0 };
  const store = new SqliteAgentRegistryStore(filename, {
    initialSnapshot: seed.snapshot(), normalize: normalizeRegistry,
    writerClock: () => { clock.reads += 1; const at = clock.now; clock.now += clock.step; return at; },
  });
  const before = store.snapshot();
  const holder = new Database(filename);
  holder.exec("BEGIN IMMEDIATE");
  try {
    /* The deadline is read on a clock this test steps a second per busy
       attempt: the wait gives up on the fifth, when five seconds have passed on
       it, and not one attempt sooner or later. */
    clock.reads = 0;
    clock.step = 1_000;
    expect(() => store.mutate((file) => { file.receipts[receipt.launchId]!.error = "must not land"; }, false))
      .toThrow("database is locked");
    expect(clock.reads).toBe(1 + 5);
    expect(holder.inTransaction).toBe(true);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
  const after = store.snapshot();
  expect(after.revision).toBe(before.revision);
  expect(after.file).toEqual(before.file);
  store.mutate((file) => { file.receipts[receipt.launchId]!.error = "after release"; }, false);
  expect(store.snapshot().file.receipts[receipt.launchId]!.error).toBe("after release");
});

test.each([2, 1])("SQLite mutation converges against a 20ms foreign writer with a %i-attempt ceiling", async (ceiling) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-foreign-writer-"));
  const filename = path.join(directory, "registry.sqlite");
  const ready = path.join(directory, "writer-ready");
  const store = new SqliteAgentRegistryStore(filename, {
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
    normalize: normalizeRegistry,
    maxMutationAttempts: ceiling,
  });
  const writer = Bun.spawn([process.execPath, "-e", `
    const fs = require("node:fs");
    const { Database } = require("bun:sqlite");
    const db = new Database(process.argv[1]);
    db.exec("PRAGMA busy_timeout = 5000");
    fs.writeFileSync(process.argv[2], "ready");
    for (let i = 0; i < 30; i++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      db.query("UPDATE registry_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'revision'").run();
    }
    db.close();
  `, filename, ready], { stdout: "pipe", stderr: "pipe" });
  try {
    const deadline = performance.now() + 2_000;
    while (!fs.existsSync(ready) && performance.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    expect(fs.existsSync(ready)).toBe(true);
    let attempts = 0;
    const mutate = () => store.mutate((file) => {
      attempts += 1;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 110);
      file.conversationRevision.codex += 1;
    }, false, { operationName: "contended-regression" });
    if (ceiling === 1) {
      expect(mutate).toThrow(RegistryMutationRetryLimitError);
      expect(attempts).toBe(1);
    } else {
      mutate();
      expect(attempts).toBe(2);
    }
    expect(await writer.exited).toBe(0);
    expect(await new Response(writer.stderr).text()).toBe("");
  } finally {
    if (writer.exitCode === null) writer.kill();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 3_000);

test.each(["off", "dual-write", "read", "sqlite"] as const)(
  "%s diagnostics keep cumulative counts and a rolling rate beyond the percentile sample cap",
  (sqliteMode) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-registry-metrics-${sqliteMode}-`));
    const filename = path.join(directory, "agent-registry.json");
    let clock = 0;
    const registry = new AgentRegistry(filename, undefined, undefined, {
      sqliteMode,
      now: () => clock,
      mirrorCheckpointMs: 60_000,
    });
    /* The subject is the registry's own accounting, read on the injected
       clock. Left alone, each transaction asks the device for about six
       flushes (3 932 fsync calls for these 650 in dual-write), so the test ran
       for as long as the disk took to flush, a latency it shares with every
       process syncing beside it: at 8 ms a flush the loop takes 28 s. The
       transactions still run the whole storage path; what they survive is
       asserted by the crash and rollback tests above. */
    const flushes = spyOn(fs, "fsyncSync").mockImplementation(() => {});
    (registry as unknown as { sqliteStore?: { db: Database } }).sqliteStore?.db.exec("PRAGMA synchronous = OFF");
    try {
      for (let index = 0; index < 650; index += 1) {
        // Exercise real writes without growing the registry on each sample.
        registry.setEngineRouting("codex", "metrics-account");
        clock += 100;
      }
    } finally {
      flushes.mockRestore();
    }

    expect(registry.storageDiagnostics()).toMatchObject({
      backendMode: sqliteMode,
      transactionCount: 650,
      writerRatePerSecond: expect.closeTo(9.83, 1),
      transactionP95Ms: expect.any(Number),
    });
  },
  30_000,
);

test("SQLite adoption keeps structured-host writer epochs fenced across restarts", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-adoption-"));
  const filename = path.join(directory, "agent-registry.json");
  const key = { engine: "codex" as const, sessionId: "sqlite-adoption" };
  const structuredHost = {
    kind: "codex-app-server" as const,
    endpoint: "stdio:released",
    process: null,
    eventCursor: 4,
    protocolVersion: "1",
    writerClaimEpoch: 0,
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
  };
  const first = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "read" });
  first.upsert({
    key,
    artifactPath: "/sessions/sqlite-adoption.jsonl",
    cwd: "/repo",
    accountId: "work",
    status: "unhosted",
    host: null,
    structuredHost,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const firstClaim = first.claimStructuredHost(key, { pid: 41, startIdentity: "41:first" }, { allowUnhosted: true });
  if (!firstClaim?.claimOwner) throw new Error("expected the first writer claim");

  const restarted = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "read" });
  const replacement = restarted.claimStructuredHost(key, { pid: 42, startIdentity: "42:replacement" }, { allowUnhosted: true });
  if (!replacement?.claimOwner) throw new Error("expected the replacement writer claim");

  expect(replacement.claimEpoch).toBe(firstClaim.claimEpoch + 1);
  expect(first.setStructuredHostClaimed(key, structuredHost, "idle", firstClaim.claimOwner, firstClaim.claimEpoch)).toBeNull();
  expect(restarted.setStructuredHostClaimed(
    key,
    { ...structuredHost, writerClaimEpoch: replacement.claimEpoch, eventCursor: 5 },
    "idle",
    replacement.claimOwner,
    replacement.claimEpoch,
    true,
  )).toMatchObject({ status: "idle", claimOwner: null, structuredHost: { eventCursor: 5 } });
});

test("SQLite preserves the release hand-off epoch across Viewer processes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-release-handoff-"));
  const filename = path.join(directory, "agent-registry.json");
  const key = { engine: "codex" as const, sessionId: "sqlite-release-handoff" };
  const engine = { pid: 52, startIdentity: "engine:52" };
  const first = new AgentRegistry(filename, () => true, undefined, { sqliteMode: "sqlite" });
  first.upsert({
    key,
    artifactPath: "/sessions/sqlite-release-handoff.jsonl",
    cwd: "/repo",
    accountId: "work",
    status: "unhosted",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 0,
      protocolVersion: "1",
      writerClaimEpoch: 0,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const claim = first.claimStructuredHost(key, { pid: 51, startIdentity: "viewer:51" }, { allowUnhosted: true });
  if (!claim?.structuredHost || !claim.claimOwner) throw new Error("expected the incumbent writer claim");
  first.setStructuredHostClaimed(key, {
    ...claim.structuredHost,
    endpoint: "stdio:engine",
    process: engine,
  }, "live", claim.claimOwner, claim.claimEpoch);
  expect(first.markStructuredHostHandoff(key, engine)).toBe(true);

  const restarted = new AgentRegistry(filename, () => true, undefined, { sqliteMode: "sqlite" });
  expect(restarted.readOnlySnapshot().entries["codex:sqlite-release-handoff"]).toMatchObject({
    pendingAction: "handoff",
    structuredHost: { process: engine, releaseHandoffClaimEpoch: claim.claimEpoch },
  });
  fs.rmSync(directory, { recursive: true, force: true });
});

test("production-sized SQLite registry admits every ten-lane write beside a concurrent reader, with no JSON rewrite", async () => {
  const PRODUCTION_BYTES = 14_660_822;
  async function measure(): Promise<{
    operationP95: number;
    writerWaitP95: number;
    readerP95: number;
  }> {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-production-ten-lane-"));
    const filename = path.join(directory, "agent-registry.json");
    const seed = new AgentRegistry(filename);
    const template = beginTestSpawn(seed, "/benchmark-seed");
    const productionShape = seed.snapshot();
    for (let index = 1; index < 18_000; index += 1) {
      const launchId = `benchmark-seed-${String(index).padStart(5, "0")}`;
      productionShape.receipts[launchId] = { ...structuredClone(template), launchId };
    }
    const payload = JSON.stringify(productionShape);
    expect(Buffer.byteLength(payload)).toBeGreaterThanOrEqual(PRODUCTION_BYTES);
    fs.writeFileSync(filename, payload);
    new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
    const revisionBefore = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" })
      .storageDiagnostics().revision!;
    const start = path.join(directory, "start");
    const children = Array.from({ length: 10 }, (_, lane) => {
      const label = `sqlite-lane-${lane}`;
      const ready = path.join(directory, `${label}.ready`);
      const result = path.join(directory, `${label}.json`);
      const child = Bun.spawn([
        process.execPath,
        CHILD,
        "writer-mixed",
        filename,
        ready,
        start,
        label,
        "12",
        result,
      ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
      return { child, ready, result };
    });
    const readerReady = path.join(directory, "reader.ready");
    const readerResult = path.join(directory, "reader.json");
    const reader = Bun.spawn([
      process.execPath, CHILD, "reader-sqlite", filename, readerReady, start, "reader", "40", readerResult,
    ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
    for (const { ready } of children) waitFor(ready);
    waitFor(readerReady);
    /* The first open imported the 14 MB JSON and kept it renamed (#1870). */
    expect(fs.existsSync(filename)).toBeFalse();
    fs.writeFileSync(start, "start");
    const outcomes = await Promise.all([...children.map(({ child }) => child), reader]
      .map(child => Promise.all([child.exited, new Response(child.stderr).text()])));
    let diagnosticCount = 0;
    for (const [code, output] of outcomes) {
      assertStateChildSuccess(code, output);
      diagnosticCount += output.split("\n").filter(line => line.startsWith("[blocking-wait] ")).length;
    }
    console.info(`[agent registry benchmark] timed wait diagnostics: ${diagnosticCount}`);
    const measurements = children.map(({ result }) => JSON.parse(fs.readFileSync(result, "utf8")) as {
      durations: number[];
      writerWaits: number[];
    });
    const durations = measurements.flatMap((measurement) => measurement.durations);
    expect(durations).toHaveLength(120);
    const writerWaits = measurements.flatMap((measurement) => measurement.writerWaits);
    expect(writerWaits.length).toBeGreaterThanOrEqual(durations.length);
    const readerDurations = (JSON.parse(fs.readFileSync(readerResult, "utf8")) as { durations: number[] }).durations;
    expect(fs.existsSync(filename)).toBeFalse();
    const finalRegistry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
    expect(finalRegistry.storageDiagnostics().revision! - revisionBefore).toBe(140);
    return {
      operationP95: percentile(durations, 0.95),
      writerWaitP95: percentile(writerWaits, 0.95),
      readerP95: percentile(readerDurations, 0.95),
    };
  }

  const sqlite = await measure();
  console.info(
    `[agent registry benchmark] production ten-lane p95: operation=${sqlite.operationP95.toFixed(1)}ms `
    + `writer wait=${sqlite.writerWaitP95.toFixed(1)}ms; reader=${sqlite.readerP95.toFixed(1)}ms`,
  );
  /* A benchmark: the p95s above are the evidence and are not asserted, because
     they measure the runner as much as the store (#1761). What must hold on any
     machine is asserted inside measure(): every lane exits cleanly and the
     revision advances by exactly the 140 admitted writes. The limit allows for
     eleven processes sharing two busy cores. */
}, 180_000);

test("seat child discovery uses its parent index and bounded payload reads across a large unrelated registry", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-seat-page-"));
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const parent = seed.ensureConversation("codex", "/sessions/seat.jsonl", null);
  const child = seed.beginSpawnRequest({ engine: "codex", cwd: "/seat-project", launchProfile: { title: "bounded child" }, parentConversationId: parent.id, parentSource: "explicit" });
  const initial = seed.snapshot();
  const edge = initial.lineageEdges[child.receipt.conversationId]!;
  for (let n = 0; n < 3000; n++) {
    const id = ["conversation", String(n).padStart(8, "0")].join("_") as typeof parent.id;
    initial.lineageEdges[id] = { ...edge, childConversationId: id,
      parentConversationId: n < 205 ? parent.id : ["conversation", "unrelated"].join("_") as typeof parent.id,
      evidence: { ...edge.evidence, launchId: null } };
  }
  const reads = new Map<string, number>();
  let snapshots = 0;
  const filename = path.join(directory, "registry.sqlite");
  const store = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry,
    onSnapshotLoad: () => snapshots++, onRowPayloadRead: (name, count) => reads.set(name, (reads.get(name) ?? 0) + count) });
  const seen = new Set<string>();
  let after: SeatChildrenAnchor | null = null;
  let pages = 0;
  for (let tick = 0; tick < 20; tick++) {
    reads.clear();
    const page = store.pageSeatChildren(parent.id, after, 20);
    pages++;
    expect(reads.get("lineageEdges")).toBeLessThanOrEqual(20);
    expect(page.keys.length).toBeLessThanOrEqual(20);
    page.keys.forEach((id) => seen.add(id));
    after = page.after;
    if (page.complete) break;
  }
  expect(seen.size).toBe(206);
  expect(pages).toBe(11);
  expect(snapshots).toBe(0);
  const db = new Database(filename, { readonly: true });
  const plan = db.query<{ detail: string }, [string, number, number]>(`EXPLAIN QUERY PLAN
    SELECT row_key,value_json,row_order FROM registry_rows WHERE collection='lineageEdges'
    AND json_extract(value_json,'$.source')='viewer-spawn'
    AND json_extract(value_json,'$.parentConversationId')=? AND row_order>?
    ORDER BY row_order LIMIT ?`).all(parent.id, -1, 20);
  expect(plan.some((entry) => entry.detail.includes("registry_seat_children_order"))).toBe(true);
  expect(plan.some((entry) => entry.detail.includes("TEMP B-TREE"))).toBe(false);
  db.close();
});

/* Discovery pages in insertion order past a durable anchor (#1465): a child
   spawned after the sweep completed is the very next page whatever its key
   sorts like, and the anchor is re-resolved by key so a renumbered collection
   is followed at its current order rather than skipped past. */
test("a child spawned after a completed sweep is the next page, and a renumbered collection does not lose it", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-seat-anchor-"));
  const filename = path.join(directory, "registry.sqlite");
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "sqlite", sqliteFilename: filename });
  const parent = registry.ensureConversation("codex", "/sessions/anchor-seat.jsonl", null);
  const spawn = (title: string) => registry.beginSpawnRequest({ engine: "codex", cwd: "/seat-project",
    launchProfile: { title }, parentConversationId: parent.id, parentSource: "explicit" }).receipt.conversationId;
  const initial = Array.from({ length: 25 }, (_, n) => spawn(`worker ${n}`));
  const first = registry.pageSeatChildren(parent.id, null, 20)!;
  expect(first.keys).toEqual(initial.slice(0, 20));
  expect(first.complete).toBe(false);
  const second = registry.pageSeatChildren(parent.id, first.after, 20)!;
  expect(second.keys).toEqual(initial.slice(20));
  expect(second.complete).toBe(true);
  /* Nothing new: an empty page, the anchor where it was. */
  const idle = registry.pageSeatChildren(parent.id, second.after, 20)!;
  expect(idle).toMatchObject({ keys: [], complete: true, after: second.after });
  /* A child spawned now is the next page, however its key compares. */
  const late = spawn("late worker");
  expect(registry.pageSeatChildren(parent.id, idle.after, 20)!.keys).toEqual([late]);
  /* The whole collection renumbered underneath the anchor — every order
     shifted down — and the anchor is followed by key to its current order,
     so the child spawned after it is still the next page. */
  const db = new Database(filename, { readwrite: true, create: false });
  db.query("UPDATE registry_rows SET row_order = row_order - 1000 WHERE collection='lineageEdges'").run();
  db.close();
  const renumbered = spawn("after renumbering");
  const followed = registry.pageSeatChildren(parent.id, idle.after, 20)!;
  expect(followed.keys).toEqual([late, renumbered]);
  /* An anchor whose edge is gone restarts the sweep from the beginning. */
  const restarted = registry.pageSeatChildren(parent.id, { key: ["conversation", "gone"].join("_"), order: 7 }, 20)!;
  expect(restarted.keys).toEqual(initial.slice(0, 20));
});


test("a cyclic child alias leaves other children in the same indexed page readable", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-seat-alias-"));
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const parent = seed.ensureConversation("codex", "/sessions/seat.jsonl", null);
  const spawn = (title: string) => seed.beginSpawnRequest({ engine: "codex", cwd: "/seat-project",
    launchProfile: { title }, parentConversationId: parent.id, parentSource: "explicit" }).receipt;
  const bad = spawn("ambiguous");
  const good = spawn("readable");
  const initial = seed.snapshot();
  initial.conversationAliases[bad.conversationId] = bad.conversationId;
  const store = new SqliteAgentRegistryStore(path.join(directory, "registry.sqlite"), { initialSnapshot: initial, normalize: normalizeRegistry });
  const page = store.pageSeatChildren(parent.id, null, 20);
  expect(page.evidenceGap).toBe(true);
  expect(page.file.lineageEdges[bad.conversationId]).toBeUndefined();
  expect(page.file.lineageEdges[good.conversationId]?.parentConversationId).toBe(parent.id);
  expect(page.file.receipts[good.launchId]?.conversationId).toBe(good.conversationId);
});


/* The monitor's seat read under a JSON-mode registry (#1465): the seat's turn
   is answered from the ordinary snapshot, and the children projection a JSON
   backend cannot bound says so with null rather than failing the read. */
test("a JSON-mode registry answers the seat tick's conversation read and declines to page children", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-seat-json-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const seat = registry.ensureConversation("codex", "/sessions/json-seat.jsonl", null);
  registry.reconcileConversations([{
    engine: "codex",
    path: "/sessions/json-seat.jsonl",
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: "/seat-project", title: "seat" }),
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: "2026-09-05T12:00:00.000Z",
  }]);
  expect(registry.seatTickConversation(seat.id)).toMatchObject({ id: seat.id, turn: { state: "busy" } });
  expect(registry.seatTickConversation(["conversation", "0000000000000000"].join("_"))).toBeNull();
  expect(registry.pageSeatChildren(seat.id, null, 20)).toBeNull();
});

test("the seat MCP heartbeat resolves its current digest through a keyed SQLite receipt read", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-seat-mcp-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const begun = registry.beginSpawnRequest({
      engine: "codex", cwd: "/seat-project", spawnCapabilityDigest: "a".repeat(64),
      launchProfile: { title: "Seat MCP liveness" },
    });
    if (begun.kind !== "created") throw new Error("expected a new receipt");
    expect(registry.seatMcpReceipt(begun.receipt.conversationId)).toEqual({
      spawnCapabilityDigest: "a".repeat(64), createdAt: begun.receipt.createdAt, viewerMcpTransport: null,
    });
    registry.setReceiptViewerMcpTransport(begun.receipt.launchId, "http");
    expect(registry.seatMcpReceipt(begun.receipt.conversationId)?.viewerMcpTransport).toBe("http");
    expect(registry.seatMcpReceipt("conversation_missing")).toBeNull();
    registry.rotateSpawnCapabilityForReceipt(begun.receipt.launchId);
    expect(registry.seatMcpReceipt(begun.receipt.conversationId)?.spawnCapabilityDigest).not.toBe("a".repeat(64));
  } finally {
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * THE NOTE THAT SAYS A HISTORY IS INCOMPLETE IS A PERSISTED ROW.
 *
 * `deliveryAdmissionForKey` answers `not-executed` — the one answer that
 * authorizes a resend — only for a conversation that never dropped a keyed
 * delivery record. That fact is written down when the drop happens, and it is
 * worth exactly as much as its persistence: a note the SQLite store does not
 * carry would come back as `not-executed` on the next Viewer restart, and the
 * operator's delivered message would be sent a second time by the browser.
 */
test("SQLite carries the dropped-evidence note across a restart, so a compacted key stays unknown", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-evidence-note-"));
  const filename = path.join(directory, "agent-registry.json");
  const seed = new AgentRegistry(filename);
  const conversation = seed.ensureConversation("codex", "/sessions/sqlite-evidence-note.jsonl", "default");
  const original = seed.holdDelivery(conversation.id, "the message that was delivered", "sqlite-compacted-key");
  seed.recordDeliveryOutcome(original.id, "delivered", null, "delivered");

  /* Build the 205-row history in small JSON partitions, below each partition's
     retention bounds. Move those durable rows into one SQLite conversation so
     its first real delivery mutation performs the compaction under test. */
  const partitions = Array.from({ length: 3 }, (_, index) => seed.ensureConversation(
    "codex", `/sessions/sqlite-evidence-note-partition-${index}.jsonl`, "default",
  ));
  const laterIds: string[] = [];
  const unverifiedPartition = partitions[0]!;
  const unverified = seed.holdDelivery(unverifiedPartition.id, "the message whose fate is unknown", "sqlite-unverified-key");
  seed.recordDeliveryOutcome(unverified.id, "failed", "no receipt arrived", "unverified");
  laterIds.push(unverified.id);
  for (let index = 0; index < 205; index += 1) {
    const partition = partitions[index % partitions.length]!;
    const later = seed.holdDelivery(partition.id, `later SQLite message ${index}`, `sqlite-later-${index}`);
    seed.recordDeliveryOutcome(later.id, "delivered", null, "delivered");
    laterIds.push(later.id);
  }

  const fixture = seed.snapshot();
  const partitionIds = new Set(partitions.map((partition) => partition.id));
  const oldestAt = new Date(Date.UTC(2025, 0, 1)).toISOString();
  fixture.heldDeliveries[original.id]!.createdAt = oldestAt;
  fixture.heldDeliveries[original.id]!.deliveredAt = oldestAt;
  fixture.deliveryOperationOwners[original.command.operationId]!.createdAt = oldestAt;
  for (const id of laterIds) {
    const delivery = fixture.heldDeliveries[id]!;
    delivery.conversationId = conversation.id;
    delivery.runtimeConversationId = conversation.id;
  }
  fixture.heldDeliveries[unverified.id]!.admissionSeq = 2;
  fixture.deliveryOperationOwners[unverified.command.operationId]!.conversationId = conversation.id;
  fixture.deliveryOperationOwners[unverified.command.operationId]!.runtimeConversationId = conversation.id;
  const moved = new Set(laterIds);
  const orderedLater = laterIds
    .map((id) => fixture.heldDeliveries[id]!)
    .filter((delivery) => delivery.id !== unverified.id)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  orderedLater.forEach((delivery, index) => {
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index + 1)).toISOString();
    delivery.admissionSeq = index + 3;
    delivery.createdAt = createdAt;
    delivery.deliveredAt = createdAt;
    const owner = fixture.deliveryOperationOwners[delivery.command.operationId]!;
    owner.createdAt = createdAt;
    owner.settledAt = createdAt;
  });
  for (const owner of Object.values(fixture.deliveryOperationOwners)) {
    if (!moved.has(owner.deliveryId)) continue;
    owner.conversationId = conversation.id;
    owner.runtimeConversationId = conversation.id;
  }
  for (const id of partitionIds) delete fixture.conversations[id];
  fs.writeFileSync(filename, JSON.stringify(fixture, null, 2));

  const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    expect(sqlite.deliveryAdmissionForKey(conversation.id, "sqlite-compacted-key")).toMatchObject({ outcome: "admitted" });

    /* One SQLite delivery mutation compacts the imported history. Retrying the
       unverified operation then re-arms it under the bound, leaving only the
       persisted evidence note to say that the old key was dropped. */
    const trigger = sqlite.holdDelivery(conversation.id, "SQLite compaction trigger", "sqlite-compaction-trigger");
    sqlite.recordDeliveryOutcome(trigger.id, "delivered", null, "delivered");
    expect(sqlite.retryUncertainDeliveryForOperation(unverified.command.operationId)).toBeTruthy();
    expect(sqlite.deliveryAdmissionForKey(conversation.id, "sqlite-compacted-key")).toMatchObject({ outcome: "unknown" });
  } finally {
    sqlite.close();
  }

  const restarted = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    expect(restarted.deliveryAdmissionForKey(conversation.id, "sqlite-compacted-key")).toMatchObject({ outcome: "unknown" });
    /* The retained end of the same history still answers from its own row. */
    expect(restarted.deliveryAdmissionForKey(conversation.id, "sqlite-later-204")).toMatchObject({ outcome: "admitted" });
  } finally {
    restarted.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * AND THE SAME HISTORY, CARRIED INTO SQLITE BY THE UPGRADE ITSELF.
 *
 * The note only exists from the build that writes it. A registry the previous
 * build left behind carries none, and its retention still ran — so the
 * completeness that answers `not-executed` cannot be recovered from what is
 * left in the file, in either store. The JSON here is what that build's own
 * writer produced: this build's additions are removed from it before SQLite
 * ever reads it.
 */
test("a pre-note history imported into SQLite keeps its compacted key unknown", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-sqlite-pre-note-"));
  const filename = path.join(directory, "agent-registry.json");
  const json = new AgentRegistry(filename);
  const conversation = json.ensureConversation("codex", "/sessions/sqlite-pre-note.jsonl", "default");
  const original = json.holdDelivery(conversation.id, "the message that was delivered", "sqlite-pre-note-key");
  json.recordDeliveryOutcome(original.id, "delivered", null, "delivered");
  const unverified = json.holdDelivery(conversation.id, "the message whose fate is unknown", "sqlite-pre-note-unverified");
  json.recordDeliveryOutcome(unverified.id, "failed", "no receipt arrived", "unverified");
  for (let index = 0; index < 205; index += 1) {
    const later = json.holdDelivery(conversation.id, `later SQLite message ${index}`, `sqlite-pre-note-later-${index}`);
    json.recordDeliveryOutcome(later.id, "delivered", null, "delivered");
  }
  /* The retry the previous build performed, before any of this existed. */
  expect(json.retryUncertainDeliveryForOperation(unverified.command.operationId)).toBeTruthy();

  const payload = JSON.parse(fs.readFileSync(filename, "utf8")) as {
    conversations: Record<string, Record<string, unknown>>;
    deliveryEvidenceCompactions?: unknown;
  };
  delete payload.deliveryEvidenceCompactions;
  for (const row of Object.values(payload.conversations)) delete row.deliveryEvidenceTracked;
  const stripped = JSON.stringify(payload, null, 2);
  expect(stripped).not.toContain("deliveryEvidence");
  fs.writeFileSync(filename, stripped);

  const sqlite = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  expect(sqlite.deliveryAdmissionForKey(conversation.id, "sqlite-pre-note-key")).toMatchObject({ outcome: "unknown" });
  /* The retained end of the same history still answers from its own row. */
  expect(sqlite.deliveryAdmissionForKey(conversation.id, "sqlite-pre-note-later-204")).toMatchObject({ outcome: "admitted" });

  const restarted = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  expect(restarted.deliveryAdmissionForKey(conversation.id, "sqlite-pre-note-key")).toMatchObject({ outcome: "unknown" });
  /* A conversation this build creates in the migrated store proves its own
     history, so the affirmative answer survives where it is safe. */
  const born = restarted.ensureConversation("codex", "/sessions/sqlite-born-after.jsonl", "default");
  expect(restarted.deliveryAdmissionForKey(born.id, "never-used-key")).toMatchObject({ outcome: "not-executed" });
});

/* #1974 part 1: under Bun 1.4.0 a multi-statement `exec` swallows a runtime
   fault, so a migration block committed its first statements and set its
   marker anyway. Each block is now one statement per run, so a fault throws
   and rolls the whole block back. */
test("a runtime fault inside a startup migration rolls the whole block back and throws", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-migration-atomic-"));
  const filename = path.join(directory, "registry.sqlite");
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  seed.ensureConversation("codex", "/sessions/migration-atomic.jsonl", null);
  const initial = seed.snapshot();
  try {
    new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry }).close();
    const raw = new Database(filename);
    const triggers = () => raw.query<{ name: string; sql: string }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'registry_paths_%' ORDER BY name").all();
    const meta = (key: string) => raw.query<{ value: string }, [string]>("SELECT value FROM registry_meta WHERE key = ?").get(key)?.value ?? null;
    const paths = () => raw.query("SELECT path, conversation_id FROM registry_conversation_paths ORDER BY path").all();

    // The trigger migration: its marker write faults after the triggers were replaced.
    raw.run("DROP TRIGGER registry_paths_delete");
    raw.run(`CREATE TRIGGER registry_paths_delete AFTER DELETE ON registry_rows WHEN OLD.collection = 'conversations' BEGIN
      DELETE FROM registry_conversation_paths WHERE conversation_id = OLD.row_key AND 'legacy' = 'legacy';
    END`);
    raw.run("UPDATE registry_meta SET value = '1' WHERE key = 'conversation_paths_trigger_version'");
    raw.run(`CREATE TRIGGER fault_trigger_marker BEFORE UPDATE ON registry_meta WHEN NEW.key = 'conversation_paths_trigger_version' BEGIN
      SELECT RAISE(ABORT, 'injected marker fault');
    END`);
    const triggersBefore = triggers();
    expect(() => new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry }))
      .toThrow("injected marker fault");
    expect(triggers()).toEqual(triggersBefore);
    expect(meta("conversation_paths_trigger_version")).toBe("1");
    raw.run("DROP TRIGGER fault_trigger_marker");
    raw.run("UPDATE registry_meta SET value = '2' WHERE key = 'conversation_paths_trigger_version'");

    // The path backfill: an intermediate statement faults before the marker.
    raw.run("DELETE FROM registry_conversation_paths");
    raw.run("DELETE FROM registry_meta WHERE key = 'conversation_paths_ready'");
    raw.run(`CREATE TRIGGER fault_path_backfill BEFORE INSERT ON registry_conversation_paths BEGIN
      SELECT RAISE(ABORT, 'injected backfill fault');
    END`);
    expect(() => new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry }))
      .toThrow("injected backfill fault");
    expect(meta("conversation_paths_ready")).toBeNull();
    expect(paths()).toEqual([]);
    raw.run("DROP TRIGGER fault_path_backfill");

    const reopened = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry });
    reopened.close();
    expect(meta("conversation_paths_ready")).toBe("1");
    expect(paths()).not.toEqual([]);
    raw.close();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a delivery commit keeps the shared reader view warm and current", () => {
  /* 2026-10-07: each delivery commit dropped the cached view, so the next
     whole-registry reader reloaded it, 0.28 to 0.40 s on a copy of the
     production registry, many times over as an account switch started. */
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-delivery-view-"));
  const filename = path.join(directory, "agent-registry.json");
  let snapshotLoads = 0;
  const registry = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "sqlite",
    onSqliteSnapshotLoad: () => { snapshotLoads += 1; },
  });
  const conversation = registry.ensureConversation("claude", "/sessions/delivery-view.jsonl", "account-a");
  registry.readOnlySnapshot();
  const loadsBefore = snapshotLoads;

  const held = registry.holdDelivery(conversation.id, "Reply with the single word OK", "delivery-view", "text", [], null,
    { operationId: "delivery-view" });
  const view = registry.readOnlySnapshot();

  expect(snapshotLoads).toBe(loadsBefore);
  expect(view.heldDeliveries[held.id]).toMatchObject({ clientMessageId: "delivery-view", state: held.state });
  registry.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
