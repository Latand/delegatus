import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { AgentRegistry } from "@/lib/agent/registry";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { RuntimeJournal } from "@/runtime-host/journal";
import { RuntimeHost } from "@/runtime-host/host";
import { serveRuntimeHost } from "@/runtime-host/socket";
import { testEndpoint } from "@/runtime-host/fixtures/testEndpoint";
import { UnixRuntimeHostClient } from "./client";
import { DeliveryProgressStore } from "./deliveryProgress";
import { FakeEngineHost } from "./fixtures/fakeEngineHost";
import { bindStructuredDeliveryQueue } from "./structuredDeliveryController";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { enqueueStructuredMessage } from "./structuredMessageDelivery";
import { settleDueSends } from "./sendSettlement";
import { STRUCTURED_DELIVERY_TIMING, type StructuredDeliveryQueue } from "./structuredDeliveryQueue";
import type { EngineHost, HostState } from "./engineHost";
import { NativeCodexQueue, type NativeQueuedSubmission } from "./nativeCodexQueue";
import { NativeQueueExecutor } from "./nativeQueueExecutor";
import { NATIVE_QUEUE_CAPABILITY } from "./codexCapabilityFlags";
import { runtimeSteerCapability } from "./contracts";

afterEach(() => setSystemTime());

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function bounded<T>(work: Promise<T> | void, timeoutMs = 1500): Promise<T | void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve(work), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("fresh pass did not finish while the general pass was held")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/** Build through the production controller, using its actual port wiring,
    the socket client, runtime handler, SQLite journal and registry. Only the
    engine transport and the general-listing barrier are synthetic. */
async function fixture(native = false, passBudgetMs = STRUCTURED_DELIVERY_TIMING.passBudgetMs) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-"));
  let now = Date.parse("2026-10-30T12:00:00Z");
  setSystemTime(now);
  const registry = new AgentRegistry(path.join(directory, "registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const progress = new DeliveryProgressStore(path.join(directory, "progress.sqlite"), () => now);
  const runtime = new RuntimeHost(journal);
  let generalBarrier: ReturnType<typeof barrier> | null = null;
  let generalEntered = barrier();
  let generalObserved = barrier();
  let generalReads = 0, keyedReads = 0;
  let keyedUnavailable = false;
  let generalUnavailable = false;
  let legacyReader = false;
  const admittedAt = new Map<string, number>();
  const delivered = barrier();
  const settle = progress.settle.bind(progress);
  progress.settle = (...args: Parameters<DeliveryProgressStore["settle"]>) => {
    const result = settle(...args);
    if (args[1] === "delivered") delivered.release();
    return result;
  };
  const endpoint = testEndpoint(directory, "runtime");
  const server = serveRuntimeHost(endpoint, { handle: async (request, options) => {
    if (request.method === "effect-batch") {
      if (request.params?.conversationId) {
        keyedReads++;
        if (keyedUnavailable) return { id: request.id, ok: false, error: "synthetic keyed journal outage" };
      }
      else {
        generalReads++;
        generalObserved.release();
        if (generalBarrier) { generalEntered.release(); await generalBarrier.promise; }
        if (generalUnavailable) return { id: request.id, ok: false, error: "runtime host request timed out" };
      }
    }
    const response = await runtime.handle(legacyReader && request.method === "effect-batch"
      ? { ...request, params: { ...request.params, conversationId: undefined } } : request, options);
    if (request.method === "command" && response.ok) {
      const command = request.params?.command as { operationId?: string } | undefined;
      if (command?.operationId) admittedAt.set(command.operationId, performance.now());
    }
    return response;
  } });
  const client = new UnixRuntimeHostClient(endpoint);
  const pendingNativeReads = new Set<ReturnType<UnixRuntimeHostClient["nativeQueueRead"]>>();
  const readNative = client.nativeQueueRead.bind(client);
  client.nativeQueueRead = (...args: Parameters<UnixRuntimeHostClient["nativeQueueRead"]>) => {
    const read = readNative(...args);
    pendingNativeReads.add(read);
    void read.then(() => pendingNativeReads.delete(read), () => pendingNativeReads.delete(read));
    return read;
  };
  const sessionId = ["00000005", "0000", "4000", "8000", "000000000001"].join("-");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const key = { engine: "codex" as const, sessionId };
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{ engine: "codex", path: artifactPath, accountId: null,
    launchProfile: profile, turn: { state: "idle", source: "assistant", terminalAt: null }, observedAt: new Date(now).toISOString() }]);
  const conversationId = registry.conversationForPath(artifactPath)!.id;
  registry.upsert({ key, artifactPath, cwd: directory, accountId: null, launchProfile: profile, status: "live", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: "fake:fresh", process: null, eventCursor: 0,
      protocolVersion: "fake-v1", writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 0, claimOwner: null, pendingAction: null });
  const fake = new FakeEngineHost();
  let state: HostState = { ...await fake.health(), sessionKey: key.sessionId,
    activeFlags: native ? [NATIVE_QUEUE_CAPABILITY] : [] };
  const sends: string[] = [];
  const sent = barrier();
  const nativeObserved = barrier();
  let sendBarrier: ReturnType<typeof barrier> | null = null;
  let onDispatch = () => {};
  let onState: (next: HostState) => void = () => {};
  const host = Object.assign(fake, {
    health: async () => ({ ...state }),
    onStateChange: (listener: (next: HostState) => void) => { onState = listener; return () => {}; },
    send: async (entry: Parameters<FakeEngineHost["send"]>[0]) => {
      sends.push(entry.id); onDispatch(); sent.release();
      if (sendBarrier) await sendBarrier.promise;
      // Count every actuation before the fake's deduplication can hide one.
      return FakeEngineHost.prototype.send.call(fake, entry);
    },
  });
  let nativeReads = 0;
  if (native) {
    const items: NativeQueuedSubmission[] = [];
    const nativeQueue: NonNullable<EngineHost["nativeQueue"]> = {
      queue: new NativeCodexQueue({ rpc: async (method, params) => {
        if (method === "thread/queue/list") { nativeReads++; return { data: items, nextCursor: null }; }
        if (method !== "thread/queue/add") throw new Error(`unexpected native mutation: ${method}`);
        const item = { id: `native-${items.length}`, clientUserMessageId: params.clientUserMessageId as string,
          input: params.input as NativeQueuedSubmission["input"] };
        items.push(item); sends.push(item.clientUserMessageId); onDispatch(); sent.release();
        if (sendBarrier) await sendBarrier.promise;
        return { queuedSubmission: item };
      } }, key.sessionId),
      prepare: async (_entry, version) => [{ type: "text", text: version.text }],
      evidence: async () => { nativeReads++; nativeObserved.release(); return null; },
      sendWithdrawn: async () => { throw new Error("unexpected guarded native start"); },
    };
    Object.assign(host, { nativeQueue });
  }
  const cleanup = async () => {
    generalBarrier?.release(); generalBarrier = null;
    sendBarrier?.release(); sendBarrier = null;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    progress.close(); journal.close(); registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
    setSystemTime();
  };
  try {
    await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
    await bindStructuredDeliveryQueue([{ key, host }], { registry, client, progress,
      watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0,
      queueTiming: { ...STRUCTURED_DELIVERY_TIMING, passBudgetMs, now: () => now } });
    await kickStructuredDeliveryQueue(true);
    await Promise.all([...pendingNativeReads]);
    expect(registry.conversation(conversationId)!.generations.at(-1)!.id).toBe(key.sessionId);
    const queue = (process as typeof process & { __llvStructuredDeliveryController: { activeQueue: StructuredDeliveryQueue } })
      .__llvStructuredDeliveryController.activeQueue;
    return { registry, journal, client, progress, queue, host, sends, sent, nativeObserved, delivered, admittedAt, conversationId, endpoint, key, cleanup,
      reads: () => ({ general: generalReads, keyed: keyedReads }),
      nativeReads: () => nativeReads,
      unavailable(value: boolean) { keyedUnavailable = value; },
      unavailableGeneral(value: boolean) { generalUnavailable = value; },
      legacy() { legacyReader = true; },
      observeGeneral() { generalObserved = barrier(); return generalObserved.promise; },
      busy(value: boolean) { state = { ...state, status: value ? "active" : "idle", activeTurnRef: value ? "busy-turn" : null }; },
      report(next: Partial<HostState>) { state = { ...state, ...next }; onState({ ...state }); },
      advance(ms: number) { now += ms; },
      holdSend() { sendBarrier = barrier(); return sendBarrier; },
      onDispatch(callback: () => void) { onDispatch = callback; },
      seedForeign(prefix: string) {
        const foreignConversation = "conversation_foreign";
        journal.append({ scope: { type: "session", id: foreignConversation }, kind: "session-status", payload: {
          conversationId: foreignConversation, sessionKey: { ...key, sessionId: key.sessionId.replace(/1$/, "2") },
          hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null, provenance: "structured",
          capabilities: { ...runtimeSteerCapability("codex"), structuredAttention: true, nativeQueue: false },
        } });
        const ids: string[] = [];
        for (let index = 0; index < 110; index++) {
          const id = `${prefix}-${index}`;
          const admitted = journal.executeOperation({ kind: "send", operationId: id, conversationId: foreignConversation,
            idempotencyKey: id, text: "unrelated", policy: "queue" });
          expect(admitted.receipt.status).toBe("queued");
          ids.push(id);
        }
        expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(100);
        return ids;
      },
      async holdGeneral() {
        generalBarrier = barrier(); generalEntered = barrier();
        const run = kickStructuredDeliveryQueue();
        await generalEntered.promise;
        return { run, release: () => { generalBarrier?.release(); generalBarrier = null; } };
      },
      admit: (id: string, kick = true, join = false) => enqueueStructuredMessage({ path: artifactPath, conversationId,
        kind: "send", policy: join ? "steer-or-queue" : "queue", turnId: join ? undefined : null, operationId: id, clientMessageId: id,
        text: `instruction ${id}`, hasImages: false }, { enabled: () => true, client: () => client,
        registry: () => registry, progress, kick: kick ? kickStructuredDeliveryQueue : () => {} }),
    };
  } catch (error) { await cleanup(); throw error; }
}

test("fresh admission reaches an idle bound recipient while the general pass is held", async () => {
  const f = await fixture();
  let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
  try {
    general = await f.holdGeneral();
    const before = f.reads();
    expect(await f.admit("fresh-idle")).toMatchObject({ ok: true, operationId: "fresh-idle" });
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    expect(f.sends, JSON.stringify(f.journal.operationResult("fresh-idle"))).toEqual(["fresh-idle"]);
    expect(f.reads().general).toBe(before.general);
    expect(f.reads().keyed).toBeGreaterThan(before.keyed);
    expect(f.journal.operationResult("fresh-idle")?.receipt.status).toBe("delivered");
  } finally {
    general?.release(); await general?.run;
    if (!f.sends.length) console.error("fresh fixture refusal", JSON.stringify(f.journal.operationResult("fresh-idle")));
    await f.cleanup();
  }
}, 5000);

test.each([["plain", false], ["with a compaction inside it", true]] as const)(
  "a turn that ends while the general pass is held wakes its recipient (%s)", async (_name, compacted) => {
    const f = await fixture();
    let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
    try {
      f.report({ status: "active", activeTurnRef: "turn-running" });
      await f.admit("waits-for-turn");
      await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
      expect(f.sends).toEqual([]);
      general = await f.holdGeneral();
      // Every earlier pass has judged the turn still running.
      await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
      expect(f.sends).toEqual([]);
      if (compacted) {
        f.report({ activeFlags: ["compacting"] });
        f.report({ activeFlags: [] });
      }
      f.report({ status: "idle", activeTurnRef: null });
      await bounded(f.sent.promise);
      expect(f.sends).toEqual(["waits-for-turn"]);
    } finally { general?.release(); await general?.run; await f.cleanup(); }
  }, 5000);

test("answering a permission wakes the same running turn while the general listing is blocked", async () => {
  const f = await fixture();
  let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
  try {
    Object.assign(f.host, { supportsSteer: false, supportsQueuedSend: true, acceptsInputDuringTurn: true,
      sendWaitsForRunningTurn: true, coalescesQueuedInput: true });
    f.report({ status: "attention", activeTurnRef: "running", pendingAttention: ["permission"] });
    general = await f.holdGeneral();
    expect(await f.admit("after-answer", false, true)).toMatchObject({ ok: true });
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    expect(f.sends).toEqual([]);
    f.report({ status: "active", pendingAttention: [] });
    await bounded(f.delivered.promise);
    expect(f.sends).toEqual(["after-answer"]);
  } finally { general?.release(); await general?.run; await f.cleanup(); }
}, 5000);

test("an idle fresh native send dispatches without starting a general native reconciliation", async () => {
  const f = await fixture(true);
  const reconcile = spyOn(NativeQueueExecutor.prototype, "reconcile");
  const reconcilesAtDispatch: number[] = [];
  try {
    f.onDispatch(() => { reconcilesAtDispatch.push(reconcile.mock.calls.length); });
    await f.admit("native-fresh");
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    expect(f.sends).toEqual(["native-fresh"]);
    expect(reconcilesAtDispatch).toEqual([0]);
  } finally { reconcile.mockRestore(); await f.cleanup(); }
}, 5000);

test("a fresh native handoff schedules canonical reconciliation without another kick or native event", async () => {
  const f = await fixture(true);
  try {
    await f.admit("native-maintenance");
    await bounded(f.sent.promise);
    await bounded(f.nativeObserved.promise);
    expect(f.sends).toEqual(["native-maintenance"]);
    expect(f.journal.nativeQueueRead(f.conversationId)[0]?.state).toBe("queued");
  } finally { await f.cleanup(); }
}, 5000);

test("fresh busy send stays queued, and an idle retry preserves recipient order", async () => {
  const f = await fixture();
  let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
  try {
    general = await f.holdGeneral(); f.busy(true);
    await f.admit("busy-first");
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    expect(f.reads().keyed).toBeGreaterThan(0);
    expect(f.sends).toEqual([]);
    expect(f.journal.operationResult("busy-first")?.receipt.status).toBe("queued");
    f.busy(false);
    await f.admit("idle-second");
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    expect(f.sends).toEqual(["busy-first", "idle-second"]);
  } finally { general?.release(); await general?.run; await f.cleanup(); }
}, 5000);

test("a concurrent general pass and repeated fresh kicks actuate each journal send once", async () => {
  const f = await fixture();
  let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
  const sending = f.holdSend();
  try {
    general = await f.holdGeneral();
    await f.admit("racing-send");
    const fresh = kickStructuredDeliveryQueue(true, f.conversationId);
    await bounded(f.sent.promise);
    expect(f.sends).toEqual(["racing-send"]);
    general.release();
    await bounded(general.run);
    sending.release();
    await Promise.all([fresh, kickStructuredDeliveryQueue(true, f.conversationId), kickStructuredDeliveryQueue()]);
    expect(f.sends).toEqual(["racing-send"]);
    expect(f.journal.replay(0).events.filter(event => event.kind === "receipt"
      && event.payload.operationId === "racing-send" && event.payload.status === "delivering")).toHaveLength(1);
  } finally { sending.release(); general?.release(); await general?.run; await f.cleanup(); }
}, 5000);

test("the scoped socket reader pages only the recipient and retains its ordered controls", async () => {
  const f = await fixture();
  try {
    f.seedForeign("foreign");
    await f.admit("scoped-earlier", false);
    f.journal.executeOperation({ kind: "kill", operationId: "scoped-control", conversationId: f.conversationId,
      idempotencyKey: "scoped-control", sessionKey: f.key });
    const page = await f.client.effectBatch(undefined, 0, { conversationId: f.conversationId });
    expect(page.map(effect => effect.id)).toEqual(["effect:scoped-earlier", "effect:scoped-control"]);
    expect(await f.client.effectBatch(undefined, page[0]!.eventSeq, { conversationId: f.conversationId }))
      .toEqual([page[1]!]);
    await expect(f.client.effectBatch(undefined, 0, { conversationId: "" })).rejects.toThrow("conversation is invalid");
    f.journal.transitionOperation("scoped-control", "delivered");
    const retained = await f.client.effectBatch(["runtime.kill-boundary"], 0, { conversationId: f.conversationId });
    expect(retained).toHaveLength(1);
    expect(retained[0]!.payload.operationId).toBe("scoped-control");
  } finally { await f.cleanup(); }
}, 5000);

test("a failed keyed read holds delivery and a due watchdog retry recovers the same operation", async () => {
  const f = await fixture();
  let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
  try {
    general = await f.holdGeneral(); f.unavailable(true);
    await f.admit("keyed-outage", false);
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    expect(f.sends).toEqual([]);
    expect(f.progress.get("keyed-outage")?.waitReason).toBe("evidence-unreadable");
    expect(f.journal.operationResult("keyed-outage")?.receipt.status).toBe("queued");
    f.unavailable(false); f.advance(10_000);
    await bounded(f.queue.tick());
    expect(f.sends).toEqual(["keyed-outage"]);
  } finally { general?.release(); await general?.run; await f.cleanup(); }
}, 5000);

test("a legacy listener cannot make foreign pages hide a fresh recipient or actuate another recipient", async () => {
  const f = await fixture();
  let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
  const foreign: string[] = [];
  try {
    general = await f.holdGeneral(); f.legacy();
    foreign.push(...f.seedForeign("legacy-foreign"));
    await f.admit("legacy-fresh");
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    expect(f.sends).toEqual(["legacy-fresh"]);
    expect(f.journal.operationResult("legacy-foreign-0")?.receipt.reason).toBeNull();
    expect(f.reads().keyed).toBeGreaterThanOrEqual(2);
  } finally {
    for (const id of foreign) {
      if (["queued", "pending", "delivering", "applying"].includes(f.journal.operationResult(id)?.receipt.status ?? ""))
        f.journal.transitionOperation(id, "failed", { reason: "fixture cleanup" });
    }
    general?.release(); await general?.run; await f.cleanup();
  }
}, 5000);

test("a successful keyed kick preserves the general retry already scheduled by a failed read", async () => {
  const f = await fixture();
  try {
    f.unavailable(true);
    await f.admit("retry-owner", false);
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    const general = f.observeGeneral();
    f.unavailable(false);
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    await bounded(general);
    expect(f.sends).toEqual(["retry-owner"]);
  } finally { await f.cleanup(); }
}, 5000);

test("a cached empty general listing cannot abandon an in-flight fresh dispatch", async () => {
  const f = await fixture(false, 5);
  const sending = f.holdSend();
  let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
  try {
    general = await f.holdGeneral();
    await f.admit("cached-absence", false);
    const fresh = kickStructuredDeliveryQueue(true, f.conversationId);
    await bounded(f.sent.promise);
    // Exhaust the pass budget while its target lane still owns send().
    await bounded(fresh);
    f.advance(10_000); f.unavailableGeneral(true);
    general.release(); await bounded(general.run);
    // A later general pass also sees only the old cached empty body.
    await bounded(kickStructuredDeliveryQueue(true));
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    expect(f.journal.operationResult("cached-absence")?.receipt.status).toBe("delivering");
    expect(f.sends).toEqual(["cached-absence"]);
    f.unavailableGeneral(false); sending.release();
    await bounded(f.delivered.promise);
    expect(f.journal.operationResult("cached-absence")?.receipt.status).toBe("delivered");
  } finally { sending.release(); general?.release(); await general?.run; await f.cleanup(); }
}, 5000);

test("a failed cached general listing cannot postpone a lost fresh wake to the migration clock", async () => {
  const f = await fixture();
  try {
    f.advance(1000);
    await f.admit("cached-lost-wake", false);
    f.advance(1000); f.unavailableGeneral(true);
    await bounded(kickStructuredDeliveryQueue(true));
    expect(f.journal.operationResult("cached-lost-wake")?.receipt.status).toBe("queued");
    f.advance(10_000);
    await bounded(f.queue.tick());
    expect(f.sends).toEqual(["cached-lost-wake"]);
    expect(f.journal.operationResult("cached-lost-wake")?.receipt.status).toBe("delivered");
  } finally { f.unavailableGeneral(false); await f.cleanup(); }
}, 5000);

test("a fresh executor in another process cannot dispatch a completed journal send again", async () => {
  const f = await fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await f.admit("restart-send");
    await bounded(kickStructuredDeliveryQueue(true, f.conversationId));
    expect(f.sends).toEqual(["restart-send"]);
    const script = `
      import { AgentRegistry } from ${JSON.stringify(import.meta.resolve("../agent/registry.ts"))};
      import { UnixRuntimeHostClient } from ${JSON.stringify(import.meta.resolve("./client.ts"))};
      import { FakeEngineHost } from ${JSON.stringify(import.meta.resolve("./fixtures/fakeEngineHost.ts"))};
      import { bindStructuredDeliveryQueue } from ${JSON.stringify(import.meta.resolve("./structuredDeliveryController.ts"))};
      import { kickStructuredDeliveryQueue } from ${JSON.stringify(import.meta.resolve("./structuredDeliverySignal.ts"))};
      const [filename, endpoint, conversationId, keyJson] = process.argv.slice(1);
      const key = JSON.parse(keyJson);
      const registry = new AgentRegistry(filename);
      const client = new UnixRuntimeHostClient(endpoint);
      const fake = new FakeEngineHost();
      const initial = await fake.health();
      const host = Object.assign(fake, { health: async () => ({ ...initial, sessionKey: key.sessionId }), onStateChange: () => () => {} });
      try {
        await bindStructuredDeliveryQueue([{ key, host }],
          { registry, client, watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
        await kickStructuredDeliveryQueue(true, conversationId);
        console.log(JSON.stringify({ writes: fake.ledger.writes.map(entry => entry.id) }));
      } finally { await bindStructuredDeliveryQueue([], { registry, client: null }); registry.close(); }
    `;
    const spawned = Bun.spawn([process.execPath, "-e", script, f.registry.filename, f.endpoint, f.conversationId, JSON.stringify(f.key)], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    child = spawned;
    const output = new Response(spawned.stdout).text();
    const errors = new Response(spawned.stderr).text();
    await bounded(spawned.exited, 10_000);
    expect(await spawned.exited, await errors).toBe(0);
    expect(JSON.parse((await output).trim())).toEqual({ writes: [] });
    expect(f.sends).toEqual(["restart-send"]);
  } finally {
    if (child?.exitCode === null) child.kill();
    await child?.exited;
    await f.cleanup();
  }
}, 15_000);

test.skipIf(process.env.LLV_FRESH_ADMISSION_MEASURE !== "1")("synthetic admission to dispatch measurement", async () => {
  const samples: number[] = [];
  const load = { logicalCpus: os.cpus().length, loadAverage: os.loadavg() };
  for (let run = 0; run < 20; run++) {
    const f = await fixture();
    let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      general = await f.holdGeneral();
      await f.admit("measured-send", false);
      const admitted = f.admittedAt.get("measured-send");
      if (admitted === undefined) throw new Error("runtime admission timestamp was not observed");
      const dispatched = f.sent.promise.then(() => performance.now() - admitted);
      // Identical synthetic general-pass occupancy on both revisions. This
      // timer is workload, never a correctness threshold or a production model.
      timer = setTimeout(general.release, 50);
      await kickStructuredDeliveryQueue(true, f.conversationId);
      const sample = await dispatched;
      if (!Number.isFinite(sample) || sample < 0) throw new Error("admission to dispatch sample is invalid");
      samples.push(sample);
      await general.run;
    } finally { clearTimeout(timer); general?.release(); await general?.run; await f.cleanup(); }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  console.log(JSON.stringify({ measurement: "fresh-admission", n: samples.length, syntheticGeneralPassMs: 50,
    load, endLoadAverage: os.loadavg(), samplesMs: samples,
    p50: sorted[9], p95: sorted[18], max: sorted[19] }));
}, 60000);

test("the watchdog reschedules a lost fresh wake without waiting for the general pass", async () => {
  const f = await fixture();
  let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
  try {
    general = await f.holdGeneral();
    f.advance(1000);
    await f.admit("lost-wake", false);
    f.progress.note("lost-wake", f.conversationId, { kind: "send", waitReason: "queued", nextWakeMs: 0 });
    f.advance(10_000);
    await bounded(f.queue.tick());
    expect(f.sends).toEqual(["lost-wake"]);
    expect(f.journal.operationResult("lost-wake")?.receipt.status).toBe("delivered");
  } finally { general?.release(); await general?.run; await f.cleanup(); }
}, 5000);

test("native reconciliation and a fresh native add retain exactly one dispatch claim", async () => {
  const f = await fixture(true);
  const sending = f.holdSend();
  let general: Awaited<ReturnType<typeof f.holdGeneral>> | undefined;
  try {
    general = await f.holdGeneral();
    await f.admit("native-race");
    const fresh = kickStructuredDeliveryQueue(true, f.conversationId);
    await bounded(f.sent.promise);
    general.release();
    await bounded(general.run);
    // Start another real native reconcile while queue/add's ACK is held.
    await bounded(kickStructuredDeliveryQueue());
    sending.release();
    await bounded(fresh);
    await kickStructuredDeliveryQueue(true, f.conversationId);
    expect(f.nativeReads()).toBeGreaterThan(0);
    expect(f.sends).toEqual(["native-race"]);
    expect(f.journal.nativeQueueRead(f.conversationId)[0]?.state).toBe("queued");
    expect(f.journal.replay(0).events.filter(event => event.kind === "receipt"
      && event.payload.operationId === "native-race" && event.payload.status === "delivering")).toHaveLength(1);
  } finally { sending.release(); general?.release(); await general?.run; await f.cleanup(); }
}, 5000);

test.each([12, 60])("a turn of %i minutes never expires the messages that wait for it, and each is sent once when it ends", async turnMinutes => {
  const f = await fixture();
  const start = Date.parse("2026-10-30T12:00:00Z");
  let minute = 0;
  /** What the registry shows of the turn: it can lag the host both ways. */
  const publish = (turn: string | null) => {
    const entry = f.registry.hostEntry(f.key)!;
    f.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, activeTurnRef: turn } });
  };
  const pass = async () => {
    minute += 1;
    f.advance(60_000);
    setSystemTime(start + minute * 60_000);
    await bounded(f.queue.drainFreshAdmission(f.conversationId));
  };
  const sweep = () => settleDueSends({ registry: f.registry, client: f.client, progress: f.progress,
    now: () => start + minute * 60_000,
    onDeadline: (id, _conversation, deadline) => f.progress.deadline(id, deadline?.deadlineAt ?? null, deadline?.policy ?? null) });
  try {
    f.report({ status: "active", activeTurnRef: "long-turn" });
    publish("long-turn");
    await f.admit("long-first");
    await f.admit("long-second");
    while (minute < turnMinutes) {
      await pass();
      publish(minute % 7 === 0 ? null : "long-turn");
      await sweep();
      for (const id of ["long-first", "long-second"]) {
        expect({ minute, id, status: f.journal.operationResult(id)?.receipt.status }).toEqual({ minute, id, status: "queued" });
      }
    }
    expect(f.sends).toEqual([]);
    // The turn ends, and the sweep looks before the queue does.
    f.busy(false);
    publish(null);
    await sweep();
    await bounded(f.queue.drainFreshAdmission(f.conversationId));
    await bounded(f.queue.drainFreshAdmission(f.conversationId));
    expect(f.sends).toEqual(["long-first", "long-second"]);
    for (const id of f.sends) expect(f.journal.operationResult(id)?.receipt.status).toBe("delivered");
  } finally { await f.cleanup(); }
}, 30_000);
