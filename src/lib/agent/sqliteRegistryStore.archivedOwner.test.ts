import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { cacheSizes } from "../cacheTelemetry";
import { buildRegistryPerformanceDataset, scaledRegistryPerformanceShape } from "./registryPerformanceDataset";
import { normalizeRegistry, type RegistryFile } from "./registry";
import { registryHotKeysMatching, registryStartupSelectionUnchanged, SqliteAgentRegistryStore } from "./sqliteRegistryStore";

const directories: string[] = [];
const stores: SqliteAgentRegistryStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function directory() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "registry-archived-owner-refresh-"));
  directories.push(root);
  return root;
}

function archivedVersion(filename: string, collection: string, key: string): number | null {
  const db = new Database(filename, { readonly: true });
  try {
    return db.query<{ archive_id: number }, [string, string]>(
      "SELECT archive_id FROM registry_cold WHERE collection=? AND row_key=?",
    ).get(collection, key)?.archive_id ?? null;
  } finally { db.close(); }
}

async function checkRearchivedDeliveryOwner(prepared: boolean) {
  const dataset = buildRegistryPerformanceDataset(directory(), scaledRegistryPerformanceShape(0.02));
  const open = () => {
    const store = new SqliteAgentRegistryStore(dataset.filename, {
      initialSnapshot: () => { throw new Error("fixture already imported"); }, normalize: normalizeRegistry,
    });
    stores.push(store);
    return store;
  };
  const reader = open();
  const peer = open();
  const operationId = dataset.coldOperationIds[0]!;
  const initialOwner = peer.snapshot().file.deliveryOperationOwners[operationId]!;
  const deliveryId = initialOwner.deliveryId;
  const previousDigest = initialOwner.contentDigest;
  const initialDeliveryVersion = archivedVersion(dataset.filename, "heldDeliveries", deliveryId);
  expect(previousDigest).toBeString();
  expect(typeof initialDeliveryVersion).toBe("number");

  peer.mutate(file => { file.deliveryOperationOwners[operationId]!.contentDigest = null; }, false);
  expect(archivedVersion(dataset.filename, "deliveryOperationOwners", operationId)).toBeNull();
  expect(peer.archiveInactive(10_000)).toBeGreaterThan(0);
  expect(typeof archivedVersion(dataset.filename, "deliveryOperationOwners", operationId)).toBe("number");
  if (prepared) await reader.prepareReadOnlySnapshot();

  const held = reader.snapshot();
  expect(held.file.deliveryOperationOwners[operationId]!.contentDigest).toBe(previousDigest);
  const heldCached = reader.snapshot();
  expect(heldCached.file.deliveryOperationOwners[operationId]!.contentDigest).toBe(previousDigest);

  peer.mutate(file => { file.heldDeliveries[deliveryId]!.contentDigest = "rearchived-delivery-digest"; }, false);
  expect(archivedVersion(dataset.filename, "heldDeliveries", deliveryId)).toBeNull();
  const promoted = reader.snapshot();
  expect(promoted.file.deliveryOperationOwners[operationId]!.contentDigest).toBe("rearchived-delivery-digest");
  expect(held.file.deliveryOperationOwners[operationId]!.contentDigest).toBe(previousDigest);
  expect(peer.archiveInactive(10_000)).toBeGreaterThan(0);
  const currentDeliveryVersion = archivedVersion(dataset.filename, "heldDeliveries", deliveryId);
  expect(typeof currentDeliveryVersion).toBe("number");
  expect(currentDeliveryVersion).not.toBe(initialDeliveryVersion);

  const current = reader.snapshot();
  const eager = (reader as unknown as { loadSnapshot(cache: boolean): { file: unknown } }).loadSnapshot(false).file;
  expect((eager as RegistryFile).deliveryOperationOwners[operationId]!.contentDigest).toBe("rearchived-delivery-digest");
  expect(current.file.deliveryOperationOwners[operationId]!.contentDigest).toBe("rearchived-delivery-digest");
  expect(JSON.stringify(current.file)).toBe(JSON.stringify(eager));
  expect(held.file.deliveryOperationOwners[operationId]!.contentDigest).toBe(previousDigest);
  expect(heldCached.file.deliveryOperationOwners[operationId]!.contentDigest).toBe(previousDigest);
  expect(held.file.heldDeliveries[deliveryId]!.contentDigest).toBe(previousDigest);
}

async function checkHeldColdSnapshotAfterDatabaseReplacement(prepared: boolean) {
  const dataset = buildRegistryPerformanceDataset(directory(), scaledRegistryPerformanceShape(0.02));
  const store = new SqliteAgentRegistryStore(dataset.filename, {
    initialSnapshot: () => { throw new Error("fixture already imported"); }, normalize: normalizeRegistry,
  });
  stores.push(store);
  if (prepared) await store.prepareReadOnlySnapshot();

  const operationId = dataset.coldOperationIds[0]!;
  const heldFirst = store.snapshot();
  const heldCached = store.snapshot();
  const replacement = `${dataset.filename}.replacement`;
  fs.copyFileSync(dataset.filename, replacement);
  setFixtureOwner(replacement, operationId, "$.terminalReason", "replacement");
  fs.renameSync(replacement, dataset.filename);

  // The snapshot has not read its archived owner yet. Reopening the current
  // store must leave this already-issued mutable view readable and closeable.
  expect(store.snapshot().file.deliveryOperationOwners[operationId]!.terminalReason).toBe("replacement");
  expect(() => store.close()).not.toThrow();
  expect(heldFirst.file.deliveryOperationOwners[operationId]!.terminalReason).not.toBe("replacement");
  expect(heldCached.file.deliveryOperationOwners[operationId]).toBeDefined();
}

// Edit an offline synthetic fixture, preserving the real immutable-update trigger.
function setFixtureOwner(filename: string, key: string, field: string, value: string | null) {
  const id = archivedVersion(filename, "deliveryOperationOwners", key)!;
  const db = new Database(filename);
  try {
    return db.transaction(() => {
      const trigger = db.query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE name='registry_archive_immutable_update'",
      ).get()!;
      db.exec("DROP TRIGGER registry_archive_immutable_update");
      db.run("UPDATE registry_archive SET value_json=json_set(value_json, ?, ?) WHERE id=?", [field, value, id]);
      db.exec(trigger.sql);
      return db.query<{ value_json: string }, [number]>("SELECT value_json FROM registry_archive WHERE id=?")
        .get(id)!.value_json.length * 2;
    })();
  } finally { db.close(); }
}

test("stable cache charges UTF-16, evicts before admission and skips oversized owners across prepared generations", async () => {
  const shape = { ...scaledRegistryPerformanceShape(0.02), hotTerminalRows: 0 };
  const data = buildRegistryPerformanceDataset(directory(), shape);
  const keys = [0, 1, 2].map(n => `performance-operation-${shape.heldDeliveries + n}`);
  const reasons = ["подія".repeat(300), "відповідь".repeat(200), "🚲".repeat(9000)];
  const costs = keys.map((k, i) => setFixtureOwner(data.filename, k, "$.terminalReason", reasons[i]!));
  const store = new SqliteAgentRegistryStore(data.filename, {
    initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
  });
  stores.push(store);
  const cache = (store as unknown as { coldStable: { bytes: number; limit: number;
    rows: Map<unknown, { bytes: number; owner?: { deliveryId: string } }> } }).coldStable;
  expect(cache.limit).toBe(48 * 1024 * 1024);
  cache.limit = Math.max(costs[0]!, costs[1]!);
  const writer = new SqliteAgentRegistryStore(data.filename, {
    initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
  });
  stores.push(writer);
  const internal = store as unknown as { preparedReader: { coldStable: typeof cache } };
  const old = (await store.prepareReadOnlySnapshot()).file;
  const firstReader = internal.preparedReader;
  const conversation = Object.keys(old.conversations).at(-1)!;
  writer.mutate(file => {
    file.conversations[conversation]!.generations.at(-1)!.launchProfile.title = "force a new reader";
  }, false);
  /* The published reader replays what its journal still names; a journal
     that no longer reaches its view takes a new reader. */
  const journal = new Database(data.filename);
  try {
    const last = journal.query<{ seq: number }, []>("SELECT MAX(seq) AS seq FROM registry_changes").get()!.seq;
    journal.query("DELETE FROM registry_changes WHERE seq < ?").run(last);
  } finally { journal.close(); }
  const next = (await store.prepareReadOnlySnapshot()).file;
  const secondReader = internal.preparedReader;
  expect(firstReader).not.toBe(secondReader);
  expect(firstReader.coldStable).toBe(cache);
  expect(secondReader.coldStable).toBe(cache);
  const telemetry = () => cacheSizes().caches.find(row =>
    row.name === "cold-stable" && row.owner === "agent/sqliteRegistryStore")!.bytes;
  const baseline = telemetry() - cache.bytes;
  const read = (file: RegistryFile, index: number, retained: number) => {
    expect(file.deliveryOperationOwners[keys[index]!]!.terminalReason).toBe(reasons[index]!);
    const total = [...cache.rows.values()].reduce((sum, item) => sum + item.bytes, 0);
    expect(cache.bytes).toBe(total);
    expect(total).toBe(costs[retained]!);
    expect(total).toBeLessThanOrEqual(cache.limit);
    expect(telemetry() - baseline).toBe(total);
  };
  expect(costs[2]!).toBeGreaterThan(cache.limit);
  read(old, 0, 0);
  read(next, 1, 1);
  read(old, 2, 1);
  read(next, 2, 1);
  read(next, 0, 0);
  read(old, 1, 1);
});

test("malformed archived owner falls back to the matching delivery without stable admission", () => {
  const data = buildRegistryPerformanceDataset(directory(), scaledRegistryPerformanceShape(0.02));
  const key = data.coldOperationIds[0]!;
  setFixtureOwner(data.filename, key, "$.deliveryId", null);
  const store = new SqliteAgentRegistryStore(data.filename, {
    initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
  });
  stores.push(store);
  const snapshot = store.snapshot().file;
  const owner = snapshot.deliveryOperationOwners[key]!;
  expect(snapshot.heldDeliveries[owner.deliveryId]!.command.operationId).toBe(key);
  const cache = (store as unknown as { coldStable: { rows: Map<unknown, { owner?: { deliveryId: string } }> } }).coldStable;
  expect([...cache.rows.values()].some(entry => entry.owner?.deliveryId === owner.deliveryId)).toBe(false);
});

test("an absent delivery appearing and changing refreshes a settled owner without changing earlier snapshots", () => {
  const shape = { ...scaledRegistryPerformanceShape(0.02), hotTerminalRows: 0 };
  const data = buildRegistryPerformanceDataset(directory(), shape);
  const key = `performance-operation-${shape.heldDeliveries}`;
  setFixtureOwner(data.filename, key, "$.contentDigest", null);
  const open = () => {
    const store = new SqliteAgentRegistryStore(data.filename, {
      initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
    });
    stores.push(store);
    return store;
  };
  const reader = open(), writer = open();
  const first = reader.snapshot().file.deliveryOperationOwners[key]!;
  const id = first.deliveryId;
  expect(reader.snapshot().file.heldDeliveries[id]).toBeUndefined();
  const prior = first.contentDigest;
  writer.mutate(file => {
    const seed = file.heldDeliveries[file.deliveryOperationOwners[data.coldOperationIds[0]!]!.deliveryId]!;
    file.heldDeliveries[id] = { ...seed, id, command: { ...seed.command, operationId: key },
      requestDigest: first.requestDigest, contentDigest: "first" };
  }, false);
  const second = reader.snapshot().file.deliveryOperationOwners[key]!;
  expect(second.contentDigest).toBe("first");
  writer.mutate(file => { file.heldDeliveries[id]!.contentDigest = "second"; }, false);
  expect(reader.snapshot().file.deliveryOperationOwners[key]!.contentDigest).toBe("second");
  expect(first.contentDigest).toBe(prior);
  expect(second.contentDigest).toBe("first");
});

test("sharing an archive id never substitutes a different operation key in either read order", () => {
  const shape = { ...scaledRegistryPerformanceShape(0.02), hotTerminalRows: 0 };
  const data = buildRegistryPerformanceDataset(directory(), shape);
  const a = data.coldOperationIds[0]!, b = data.coldOperationIds[1]!;
  const seed = new SqliteAgentRegistryStore(data.filename, {
    initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
  });
  const deliveryId = seed.snapshot().file.deliveryOperationOwners[a]!.deliveryId;
  seed.mutate(file => { file.heldDeliveries[deliveryId]!.contentDigest = "hot-linked"; }, false);
  seed.close();
  expect(archivedVersion(data.filename, "heldDeliveries", deliveryId)).toBeNull();
  const version = archivedVersion(data.filename, "deliveryOperationOwners", a)!;
  const db = new Database(data.filename);
  try {
    expect(version).toBeNumber();
    db.run("UPDATE registry_cold SET archive_id=? WHERE collection='deliveryOperationOwners' AND row_key=?", [version,b]);
    expect(archivedVersion(data.filename, "deliveryOperationOwners", b)).toBe(version);
    const observer = () => db.query("PRAGMA data_version").get();
    for (const order of [[a,b,a],[b,a,b]]) {
      const reader = new SqliteAgentRegistryStore(data.filename, {
        initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
      });
      stores.push(reader);
      const file = reader.snapshot().file;
      expect(file.heldDeliveries[deliveryId]!.contentDigest).toBe("hot-linked");
      const stamped = (reader as unknown as { coldReaderRows: Map<unknown, { stamp: string; row: { command?: { operationId?: string } } }> }).coldReaderRows;
      const initial = observer();
      let stamp: string | undefined;
      for (const key of order) {
        const owner = reader.snapshot().file.deliveryOperationOwners[key]!;
        expect(owner.command.operationId).toBe(key);
        expect(owner.deliveryId).toBe(deliveryId);
        const cached = [...stamped.values()].find(item => item.row.command?.operationId === key);
        expect(cached).toBeDefined();
        stamp ??= cached!.stamp;
        expect(cached!.stamp).toBe(stamp);
      }
      expect(file.deliveryOperationOwners[a]!.command.operationId).toBe(a);
      expect(observer()).toEqual(initial);
    }
  } finally { db.close(); }
});

test("stable owners sharing an archive id without a delivery preserve both operation keys", () => {
  const shape = { ...scaledRegistryPerformanceShape(0.02), hotTerminalRows: 0 };
  const { filename } = buildRegistryPerformanceDataset(directory(), shape);
  const a = `performance-operation-${shape.heldDeliveries}`;
  const b = `performance-operation-${shape.heldDeliveries + 1}`;
  const deliveryId = `performance-delivery-${shape.heldDeliveries}`;
  const version = archivedVersion(filename, "deliveryOperationOwners", a)!;
  expect(version).toBeNumber();
  expect(archivedVersion(filename, "deliveryOperationOwners", b)).toBeNumber();
  const db = new Database(filename);
  try {
    db.run("UPDATE registry_cold SET archive_id=? WHERE collection='deliveryOperationOwners' AND row_key=?", [version, b]);
    expect(archivedVersion(filename, "deliveryOperationOwners", b)).toBe(version);
    const observer = () => db.query("PRAGMA data_version").get();
    for (const order of [[a, b, a], [b, a, b]]) {
      const reader = new SqliteAgentRegistryStore(filename, {
        initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
      });
      stores.push(reader);
      const file = reader.snapshot().file;
      expect(file.heldDeliveries[deliveryId]).toBeUndefined();
      expect(file.heldDeliveries[`performance-delivery-${shape.heldDeliveries + 1}`]).toBeUndefined();
      const initial = observer();
      const stable = (reader as unknown as {
        coldStable: { rows: Map<unknown, { row: { command?: { operationId?: string } }; owner?: { deliveryId: string } }> };
      }).coldStable.rows;
      for (const key of order) {
        const owner = reader.snapshot().file.deliveryOperationOwners[key]!;
        expect(owner.command.operationId).toBe(key);
        expect(owner.deliveryId).toBe(deliveryId);
        expect(owner.terminalState).toBe("delivered");
        expect([...stable.values()].some(entry => entry.owner?.deliveryId === deliveryId && entry.row.command?.operationId === key)).toBe(true);
        expect(observer()).toEqual(initial);
      }
    }
  } finally { db.close(); }
});

test("settled owners beyond the stamped cache survive unrelated commits without archive reads", () => {
  const shape = { ...scaledRegistryPerformanceShape(0.02), hotTerminalRows: 0 };
  const data = buildRegistryPerformanceDataset(directory(), shape);
  let reads = 0, parses = 0;
  const store = new SqliteAgentRegistryStore(data.filename, {
    initialSnapshot: () => { throw new Error("fixture already imported"); }, normalize: normalizeRegistry,
    onRowPayloadRead: (collection, n) => { if (collection === "deliveryOperationOwners") reads += n; },
    onRowPayloadParse: (collection, n) => { if (collection === "deliveryOperationOwners") parses += n; },
  });
  stores.push(store);
  const peer = new SqliteAgentRegistryStore(data.filename, {
    initialSnapshot: () => { throw new Error("fixture already imported"); }, normalize: normalizeRegistry,
  });
  stores.push(peer);
  const keys = [data.coldOperationIds[0]!, ...Array.from({ length: 160 },
    (_, i) => `performance-operation-${shape.heldDeliveries + i}`)];
  const held = store.snapshot().file;
  reads = parses = 0;
  const expected = keys.map(key => held.deliveryOperationOwners[key]!.settledAt);
  expect(reads).toBe(keys.length);
  expect(parses).toBe(keys.length);
  const changed = data.pendingDeliveryIds[0]!;
  peer.mutate(file => { file.heldDeliveries[changed]!.text = "unrelated change"; }, false);
  const next = store.snapshot().file;
  expect(next.heldDeliveries[changed]!.text).toBe("unrelated change");
  reads = parses = 0;
  expect(keys.map(key => next.deliveryOperationOwners[key]!.settledAt)).toEqual(expected);
  expect([reads, parses]).toEqual([0, 0]);
});

test("writer snapshots refresh archived owner defaults after delivery re-archive", async () => {
  await checkRearchivedDeliveryOwner(false);
});

test("prepared reader snapshots refresh archived owner defaults after delivery re-archive", async () => {
  await checkRearchivedDeliveryOwner(true);
});

test("writer snapshots preserve unread archived rows across database replacement", async () => {
  await checkHeldColdSnapshotAfterDatabaseReplacement(false);
});

test("prepared reader snapshots preserve unread archived rows across database replacement", async () => {
  await checkHeldColdSnapshotAfterDatabaseReplacement(true);
});

test("the writer cache retains hot rows and reads archived owners through the merged reader", () => {
  const dataset = buildRegistryPerformanceDataset(directory(), scaledRegistryPerformanceShape(0.02));
  const reads = new Map<string, number>();
  const store = new SqliteAgentRegistryStore(dataset.filename, {
    initialSnapshot: () => { throw new Error("fixture already imported"); },
    normalize: normalizeRegistry,
    onRowPayloadRead: (collection, count) => reads.set(collection, (reads.get(collection) ?? 0) + count),
  });
  stores.push(store);
  const operationId = dataset.coldOperationIds[0]!;
  store.snapshot();
  store.snapshot();
  const cache = (store as unknown as { writerSnapshotCache: { rowCount: number } | null }).writerSnapshotCache;
  expect(cache?.rowCount).toBeGreaterThan(0);
  expect(cache?.rowCount).toBeLessThan(dataset.rows);
  const ownerReads = reads.get("deliveryOperationOwners") ?? 0;
  const deliveryReads = reads.get("heldDeliveries") ?? 0;
  const owner = store.snapshot().file.deliveryOperationOwners[operationId];
  expect(owner).toBeDefined();
  expect(reads.get("deliveryOperationOwners")! - ownerReads).toBe(1);
  expect(reads.get("heldDeliveries")! - deliveryReads).toBeLessThanOrEqual(1);
});

test("a pinned hot selection keeps its archive cut while promotions invalidate startup", async () => {
  const root = directory();
  const filename = path.join(root, "registry.sqlite");
  const host = { kind: "codex-app-server", endpoint: "stdio:released", process: null, eventCursor: 0, activeFlags: [] };
  const entry = (sessionId: string, status: string) => ({
    key: { engine: "codex", sessionId }, artifactPath: `/sessions/${sessionId}.jsonl`, cwd: "/repo",
    accountId: null, status, host: null, structuredHost: host, claimEpoch: 0, claimOwner: null, pendingAction: null,
    updatedAt: "2026-10-01T00:00:00.000Z",
  });
  const plain = normalizeRegistry({ version: 2, receipts: {}, entries: {
    "codex:cold": entry("cold", "dead"), "codex:hot": entry("hot", "dead"), "codex:idle": entry("idle", "idle"),
  } });
  const select = (file: RegistryFile) => registryHotKeysMatching(file, "entries", "structuredHost.kind", ["codex-app-server"]);
  expect(select(plain)).toEqual(["codex:cold", "codex:hot", "codex:idle"]);
  const store = new SqliteAgentRegistryStore(filename, { initialSnapshot: plain, normalize: normalizeRegistry });
  stores.push(store);
  expect(store.archiveInactive(1)).toBe(1);
  const held = (await store.prepareReadOnlySnapshot()).file;
  expect(select(held)).toEqual(["codex:hot", "codex:idle"]);
  expect(store.archiveInactive(1)).toBe(1);
  expect(registryStartupSelectionUnchanged(held)).toBe(true);
  expect(select(held)).toEqual(["codex:hot", "codex:idle"]);
  store.mutate(file => { file.entries["codex:cold"]!.updatedAt = "2026-10-02T00:00:00.000Z"; }, false);
  expect(registryStartupSelectionUnchanged(held)).toBe(false);
  expect(select(held)).toEqual(["codex:hot", "codex:idle"]);
  const current = (await store.prepareReadOnlySnapshot()).file;
  expect(select(current)).toEqual(["codex:cold", "codex:idle"]);
  expect(current.entries["codex:hot"]?.artifactPath).toBe("/sessions/hot.jsonl");
});

test("the archive sweep advances after confirmation and opens a new range after journal replacement", async () => {
  const data = buildRegistryPerformanceDataset(directory(), {
    ...scaledRegistryPerformanceShape(0.01),
    conversations: 12, entries: 12, receipts: 0, heldDeliveries: 0, deliveryOperationOwners: 0,
    lineageEdges: 0, memberships: 0, migrationIntents: 0, activeEntries: 0, workers: 0,
    startupCensus: { archived: 10, failedDead: 0, failedUnhosted: 0, closedStaged: 0, live: 0, idle: 2, unhosted: 0 },
  });
  const store = new SqliteAgentRegistryStore(data.filename, {
    initialSnapshot: () => { throw new Error("fixture already imported"); }, normalize: normalizeRegistry,
  });
  stores.push(store);
  const first = store.startupFallbackSweep("journal-a")!;
  expect(first.keys).toHaveLength(10);
  const newer = first.keys[0]!;
  store.mutate(file => { file.entries[newer]!.updatedAt = "2026-10-02T00:00:00.000Z"; }, false);
  expect(store.archiveInactive(1)).toBe(1);
  expect(await store.withWriter(() => store.finishStartupFallbackSweep(first))).toEqual({ acquired: true, value: true });
  const second = store.startupFallbackSweep("journal-a")!;
  expect(second.keys).toEqual([newer]);
  expect(await store.withWriter(() => store.finishStartupFallbackSweep(first))).toEqual({ acquired: true, value: false });
  expect(await store.withWriter(() => store.finishStartupFallbackSweep(second))).toEqual({ acquired: true, value: true });
  expect(store.startupFallbackSweep("journal-a")!.keys).toEqual([]);
  expect(store.startupFallbackSweep("journal-b")!.keys).toHaveLength(10);
});

test("pending delivery indexes keep the prepared view across a peer settlement and include legacy reservations", async () => {
  const data = buildRegistryPerformanceDataset(directory(), scaledRegistryPerformanceShape(0.01));
  const db = new Database(data.filename);
  const id = data.pendingDeliveryIds[0]!;
  try {
    db.query("UPDATE registry_rows SET value_json=json_remove(value_json,'$.state') WHERE collection='heldDeliveries' AND row_key=?").run(id);
    const store = new SqliteAgentRegistryStore(data.filename, {
      initialSnapshot: () => { throw new Error("already imported"); }, normalize: normalizeRegistry,
    });
    stores.push(store);
    const before = (await store.prepareReadOnlySnapshot()).file;
    const operationId = before.heldDeliveries[id]!.command.operationId;
    const reservations = (file: RegistryFile) => registryHotKeysMatching(file, "heldDeliveries", "state", ["assigned", "held", "delivery-uncertain"]);
    const owners = (file: RegistryFile) => registryHotKeysMatching(file, "deliveryOperationOwners", "custodyState", "pending");
    expect(reservations(before)).toContain(id);
    expect(owners(before)).toContain(operationId);
    db.transaction(() => {
      db.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.state','delivered') WHERE collection='heldDeliveries' AND row_key=?").run(id);
      db.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.terminalState','delivered') WHERE collection='deliveryOperationOwners' AND row_key=?").run(operationId);
    })();
    expect(reservations(before)).toContain(id);
    expect(owners(before)).toContain(operationId);
    const after = (await store.prepareReadOnlySnapshot()).file;
    expect(reservations(after)).not.toContain(id);
    expect(owners(after)).not.toContain(operationId);
    expect(reservations(after)).toContain(data.uncertainDeliveryIds[0]!);
  } finally { db.close(); }
});

test("each replayed owner and delivery change leaves the view a whole load gives", () => {
  const dataset = buildRegistryPerformanceDataset(directory(), scaledRegistryPerformanceShape(0.02));
  const open = () => {
    const store = new SqliteAgentRegistryStore(dataset.filename, {
      initialSnapshot: () => { throw new Error("fixture already imported"); }, normalize: normalizeRegistry,
    });
    stores.push(store);
    return store;
  };
  const reader = open(), peer = open();
  const initial = reader.snapshot().file;
  const [early, late] = [dataset.coldOperationIds[1]!, dataset.coldOperationIds[5]!];
  const owners = { early: structuredClone(initial.deliveryOperationOwners[early]!), late: structuredClone(initial.deliveryOperationOwners[late]!) };
  const total = Object.keys(initial.deliveryOperationOwners).length;
  const steps: Array<[string, () => void, number]> = [
    ["the later archived delivery loses its stored owner", () => peer.mutate(file => { delete file.deliveryOperationOwners[late]; }, false), 0],
    ["an earlier one loses its own, which the archive places first", () => peer.mutate(file => { delete file.deliveryOperationOwners[early]; }, false), 0],
    ["an unrelated owner settles", () => peer.mutate(file => { file.deliveryOperationOwners[dataset.coldOperationIds[7]!]!.terminalReason = "settled again"; }, false), 0],
    ["the later owner is stored again", () => peer.mutate(file => { file.deliveryOperationOwners[late] = owners.late; }, false), 0],
    ["the ownerless delivery returns to the hot rows", () => peer.mutate(file => { file.heldDeliveries[owners.early.deliveryId]!.contentDigest = "changed-digest"; }, false), 0],
    ["and is archived again", () => { expect(peer.archiveInactive(10_000)).toBeGreaterThan(0); }, 0],
    ["a send is accepted", () => peer.mutate(file => {
      const command = { ...owners.late.command, operationId: "accepted-operation" };
      file.heldDeliveries["accepted-delivery"] = { ...structuredClone(initial.heldDeliveries[owners.late.deliveryId]!), id: "accepted-delivery", command };
      file.deliveryOperationOwners["accepted-operation"] = { ...owners.late, deliveryId: "accepted-delivery", command };
    }, false), 1],
    ["its owner and an archived one leave together", () => peer.mutate(file => {
      delete file.heldDeliveries["accepted-delivery"];
      delete file.deliveryOperationOwners["accepted-operation"];
      delete file.deliveryOperationOwners[late];
    }, false), 0],
    ["both owners are stored again", () => peer.mutate(file => {
      file.deliveryOperationOwners[early] = owners.early;
      file.deliveryOperationOwners[late] = owners.late;
    }, false), 0],
  ];
  for (const [step, change, added] of steps) {
    change();
    const view = reader.snapshot().file;
    const whole = (reader as unknown as { loadSnapshot(cache: boolean): { file: RegistryFile } }).loadSnapshot(false).file;
    expect(`${step}: ${JSON.stringify(view)}`).toBe(`${step}: ${JSON.stringify(whole)}`);
    expect(Object.keys(view.deliveryOperationOwners)).toHaveLength(total + added);
    expect(view.deliveryOperationOwners[early]?.deliveryId).toBe(owners.early.deliveryId);
    expect(view.deliveryOperationOwners[late]?.deliveryId).toBe(owners.late.deliveryId);
  }
});
