/** Run on the test runner with bun scripts/benchmark-host-heap.ts.
 * --snapshot traces one host on a smaller registry to bound graph memory.
 * Use the same script on both revisions, in a fresh process each time. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { heapSize, heapStats } from "bun:jsc";
import type { HostState } from "../src/lib/runtime/engineHost";
import { readHeapSnapshot, readHeapSnapshotStrings } from "./heap-snapshot-top";

const trace = process.argv.includes("--snapshot");
const root = fs.mkdtempSync(path.join(tmpdir(), "host-heap-"));
for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "TMPDIR", "LLV_STATE_DIR"]) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  process.env[name] = dir;
}
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";

const { migrationDeliveryFixture } = await import("../src/test-helpers/migrationDelivery");
const { defaultRegistrySqliteFilename } = await import("../src/lib/agent/registryBackendIdentity");
const { FakeEngineHost } = await import("../src/lib/runtime/fixtures/fakeEngineHost");
const { HostEventWindow, attachRuntimeEvents } = await import("../src/lib/runtime/hostEventWindow");
const { bindStructuredDeliveryQueue, publishStructuredDeliveryHost, releaseStructuredDeliveryHost, structuredDeliveryHeapCounts } =
  await import("../src/lib/runtime/structuredDeliveryController");

const f = migrationDeliveryFixture();
const { registry, client, journal } = f;
const key = (i: number) => ({ engine: "codex" as const, sessionId: `session-${i}` });
const at = "2026-01-01T00:00:00.000Z";
const burst = 512;

function seed() {
  const db = new Database(defaultRegistrySqliteFilename(registry.filename));
  try {
    // Keep the synthetic bulk insert's index pages hot. This connection
    // closes before the controller starts and before any measurements.
    db.exec("PRAGMA cache_size = -262144");
    const insert = db.prepare("INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES (?,?,?,?)");
    const put = (collection: string, id: string, row: object, i: number) => insert.run(collection, id, JSON.stringify(row), i + 1);
    const original = registry.hostEntry(f.key)!;
    const scale = trace ? 0.01 : 1;
    const conversations = 39_000 * scale;
    db.transaction(() => {
      for (let i = 0; i < conversations; i++) {
        const artifactPath = path.join(f.root, i + ".jsonl");
        const id = "conversation_" + i;
        put("conversations", id, { id, engine: "codex", updatedAt: at, turn: f.conversation.turn,
          generations: [{ id: key(i).sessionId, path: artifactPath, createdAt: at }] }, i);
        if (i <= 60) put("entries", "codex:" + key(i).sessionId, { ...original, key: key(i), artifactPath }, i);
      }
      for (let i = 0; i < 86_000 * scale; i++) {
        const conversationId = "conversation_" + (i % conversations);
        const command = { kind: "send", operationId: "op" + i, policy: "queue", turnId: null };
        const deliveryId = "d" + i;
        const common = { conversationId, command, clientMessageId: null, requestDigest: "digest" + i };
        if (i < 42_000 * scale) put("receipts", "r" + i, { launchId: "r" + i, conversationId,
          engine: "codex", state: "completed", createdAt: at, updatedAt: at }, i);
        if (i < 76_000 * scale) put("heldDeliveries", deliveryId, { ...common, id: deliveryId,
          state: "delivered", deliveredAt: at, createdAt: at }, i);
        put("deliveryOperationOwners", command.operationId, { ...common, deliveryId, terminalState: "delivered", settledAt: at }, i);
      }
    })();
  } finally { db.close(); }
}

// A distinct class lets the snapshot distinguish these observations from
// journal copies. Walk incoming edges only. Bun omits some Map/Set edges.
class CursorState {
  constructor(readonly eventCursor: number) {}
}

function traceObservers() {
  const file = path.join(root, "cursor.heapsnapshot");
  fs.writeFileSync(file, new Uint8Array(Bun.generateHeapSnapshot("v8", "arraybuffer")));
  const g = readHeapSnapshot(file);
  const names = readHeapSnapshotStrings(file, new Set(g.name));
  const label = (i: number) => names.get(g.name[i]);
  let nodes = new Set<number>();
  for (let i = 0; i < g.nodeCount; i++) {
    if (g.nodeTypes[g.type[i]] === "object" && label(i) === "CursorState") nodes.add(i);
  }
  console.log({ cursorStates: nodes.size });
  for (let depth = 0; depth < 5 && nodes.size; depth++) {
    const parents = new Set<number>();
    const counts = new Map<string, number>();
    for (let i = 0, e = 0; i < g.nodeCount; i++) {
      for (let j = 0; j < g.edgeCounts[i]; j++, e++) {
        if (!nodes.has(g.edgeTo[e]) || g.edgeTypes[g.edgeType[e]] === "weak") continue;
        parents.add(i);
        const edge = `${label(i)} -> ${label(g.edgeTo[e])}`;
        counts.set(edge, (counts.get(edge) ?? 0) + 1);
      }
    }
    console.log(depth, [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3));
    nodes = parents;
  }
}

const hold = Promise.withResolvers<void>();
const registered: number[] = [];
const hosts: WeakRef<object>[] = [];
let waiting = 0, completed = 0, windowBytes = 0, snapshots = 0;
const read = registry.readOnlySnapshot.bind(registry);
registry.readOnlySnapshot = () => { snapshots++; return read(); };
client.filesRevision = async () => journal.filesRevision();
client.producerCursor = async () => burst;
client.append = async event => {
  if (event.kind === "session-status" && event.payload.activeTurnId === "turn") {
    waiting++;
    await hold.promise;
    const result = journal.append(event);
    completed++;
    return result;
  }
  return journal.append(event);
};

async function register(i: number) {
  const entry = registry.hostEntry(key(i))!;
  assert(registry.setStructuredHostClaimed(key(i), { ...entry.structuredHost!, eventCursor: burst },
    "idle", entry.claimOwner!, entry.claimEpoch));
  const window = new HostEventWindow();
  for (let seq = 1; seq <= burst; seq++) {
    window.append({ kind: "delta", seq, turnId: "turn", text: Buffer.alloc(2048, 65 + seq % 26).toString() });
  }
  windowBytes += window.heapAttribution().windowBytes;
  const listeners = new Set<(state: HostState) => void>();
  const host = Object.assign(new FakeEngineHost(), {
    onStateChange(listener: (state: HostState) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    attach: (after: number) => attachRuntimeEvents(after, { window: () => window.events, ledger: () => [], subscribers: new Set() }),
  });
  await publishStructuredDeliveryHost({ key: key(i), host });
  registered.push(i);
  if (!i) return;
  hosts.push(new WeakRef(host));
  const initial = await host.health();
  for (let eventCursor = 1; eventCursor <= burst; eventCursor++) {
    // Model the fresh protocol diagnostics a Codex host emits on each
    // notification while the first changed projection awaits its append.
    const state = Object.assign(new CursorState(eventCursor), initial, {
      status: "active" as const, activeTurnRef: "turn", eventCursor, pendingAttention: [], activeFlags: [],
      diagnostics: { executable: "codex", version: "0.162.1", nativeQueue: true, queueCapability: "supported",
        injectCapability: "supported", authRecovery: "unknown", protocol: { schemaVersion: "0.162.1",
          schemaDigest: "a".repeat(64), experimentalApi: true, provider: null, anomalies: 0,
          models: Array.from({ length: 10 }, (_, n) => ({ id: "model-" + n, inputModalities: ["text", "image"] })) } },
    } satisfies Partial<HostState>);
    for (const listener of listeners) listener(state);
    if (eventCursor === 1) {
      await Bun.sleep(0);
      assert.equal(waiting, i);
    }
  }
}

// Keep only ids in the harness. Even one saved detach closure owns its host.
async function closeAll() {
  while (registered.length) assert(await releaseStructuredDeliveryHost(key(registered.pop()!)));
  windowBytes = 0;
}

// Registry setup can leave the warm heap larger than the first live sample.
// Compare waiting populations with each other and release steps in sequence.
let warmHeap: number;
let firstWaiting: { heap: number; hosts: number } | undefined;
let previousHeap: number;
async function sample(phase: "warm" | "waiting" | "drained" | "closed") {
  const usedBeforeGC = process.memoryUsage().heapUsed;
  for (let i = 0; i < 3; i++) { await Bun.sleep(0); Bun.gc(true); }
  const heap = heapSize();
  const { objectTypeCounts: counts } = heapStats();
  const live = structuredDeliveryHeapCounts();
  assert.equal(live.attachments, registered.length);
  assert.equal(live.hosts, registered.length);
  if (phase === "warm") warmHeap = heap;
  if (phase === "waiting") firstWaiting ??= { heap, hosts: live.hosts };
  const waitingBytesPerHost = phase === "waiting" && firstWaiting && live.hosts > firstWaiting.hosts
    ? Math.round((heap - firstWaiting.heap) / (live.hosts - firstWaiting.hosts)) : null;
  const freedBytes = phase === "drained" || phase === "closed" ? previousHeap - heap : null;
  previousHeap = heap;
  const reachableHosts = live.hosts ? undefined : hosts.filter(ref => ref.deref()).length;
  console.log(JSON.stringify({ phase, ...live, windowBytes, usedBeforeGC, heap, warmDeltaBytes: heap - warmHeap, reachableHosts,
    waitingBytesPerHost, freedBytes, freedBytesPerHost: freedBytes === null ? null : Math.round(freedBytes / hosts.length),
    strings: counts.string, objects: counts.Object, promises: counts.Promise, snapshots, elapsedMs: Math.round(performance.now()) }));
  if (!live.hosts) assert.equal(reachableHosts, 0);
}

try {
  console.log({ bun: Bun.version, utc: new Date().toISOString(), burst, trace });
  seed();
  await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true,
    watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
  await register(0);
  await closeAll();
  snapshots = 0;
  await sample("warm");
  const limit = trace ? 1 : 60;
  for (let i = 1; i <= limit; i++) {
    await register(i);
    if ([1, 20, 60].includes(i)) await sample("waiting");
  }
  if (trace) traceObservers();
  hold.resolve();
  await sample("drained");
  assert.equal(completed, limit);
  await closeAll();
  await sample("closed");
} finally {
  hold.resolve();
  await f.cleanup();
  fs.rmSync(root, { recursive: true, force: true });
}
