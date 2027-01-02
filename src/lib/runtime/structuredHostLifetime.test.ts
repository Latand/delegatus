import { test, expect } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { migrationDeliveryFixture } from "@/test-helpers/migrationDelivery";
import { AntigravityAcpHost } from "./antigravityAcpHost";
import { ClaudeStreamBrokerHost } from "./claudeStreamBrokerHost";
import { CodexAppServerHost } from "./codexAppServerHost";
import { FakeAppServer, installCodexHostFixture, MemoryEventStore } from "./codexAppServerHost.fixture";
import { runtimeHostKindForEngine, type RuntimeEngine } from "./contracts";
import { CopilotAcpHost } from "./copilotAcpHost";
import type { HostState, RuntimeEvent } from "./engineHost";
import { createEngineHostLedgerProjection, projectEngineHostEvent } from "./engineHostEvents";
import { FileRuntimeEventStore, type RuntimeEventStore } from "./eventStore";
import { FakeEngineHost } from "./fixtures/fakeEngineHost";
import { HostEventSync } from "./hostEventWindow";
import { PermissionRequestGuard } from "./permissionGuard";
import {
  bindAntigravityHostPersistence, bindClaudeHostPersistence, bindCodexHostPersistence, bindCopilotHostPersistence,
  reconcileDeadStructuredRegistryHosts, type AdoptedCodexHost, type AdoptedClaudeHost,
} from "./registry";
import { adoptStructuredHostsAtStartup, structuredStartupHosts } from "./startup";
import { runtimeJournalClient } from "./startupRecipient.fixture";
import {
  bindStructuredDeliveryQueue, hasStructuredDeliveryHost, publishStructuredDeliveryHost, releaseStructuredDeliveryHost,
  republishStructuredDeliveryHost, retainUnpublishedStructuredLaunchHost, settleHostlessSessionProjections, structuredDeliveryHeapCounts, terminateStructuredDeliveryHost,
} from "./structuredDeliveryController";
import { recoverStagedStructuredLaunch, spawnStructuredConversation } from "./structuredSpawn";

installCodexHostFixture(() => {});
type Fixture = ReturnType<typeof migrationDeliveryFixture>;
const sessionId = (n: number) => ["10000000", "0000", "4000", "8000", String(n).padStart(12, "0")].join("-");
const keyFor = (engine: RuntimeEngine, n = 1) => ({ engine, sessionId: sessionId(n) });
const at = "2026-01-01T00:00:00.000Z";

class ProtocolChild extends EventEmitter {
  declare readonly pid: number;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  constructor(sessionId: string) {
    super();
    this.stdin.on("data", chunk => {
      const request = JSON.parse(String(chunk));
      const reply = request.method
        ? { jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1, sessionId } }
        : { type: "control_response", response: { subtype: "success", request_id: request.request_id, response: { mcpServers: [] } } };
      this.stdout.write(JSON.stringify(reply) + "\n");
    });
  }

  kill(signal: NodeJS.Signals) {
    queueMicrotask(() => this.emit("close", null, signal));
    return true;
  }
}

async function setup() {
  const f = migrationDeliveryFixture();
  const guard = new PermissionRequestGuard({ attendance: () => "attended", record() {}, now: () => Date.parse(at) });
  const client = { ...f.client, ...runtimeJournalClient(f.journal), appendSessionFenced: f.client.append };
  client.producerCursor = async (kind, prefix) => f.journal.producerCursor(kind, prefix);
  const bind = () => bindStructuredDeliveryQueue([], { registry: f.registry, client, permissionGuard: guard, deferStartupWork: true,
    watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
  await bind();
  return { ...f, guard, client, bind };
}

function seed(f: Fixture, key: ReturnType<typeof keyFor>) {
  const { engine, sessionId } = key;
  const artifactPath = engine === "copilot" || engine === "antigravity"
    ? path.join(f.root, sessionId, "events.jsonl") : path.join(f.root, sessionId + ".jsonl");
  fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const template = f.registry.hostEntry(f.key)!;
  f.registry.reconcileConversations([{ engine, path: artifactPath, accountId: template.accountId,
    launchProfile: template.launchProfile!, observedAt: at, turn: { state: "busy", source: "lifecycle", terminalAt: null } }]);
  f.registry.upsert({ ...template, key, artifactPath, structuredHost: { ...template.structuredHost!, kind: runtimeHostKindForEngine(engine) } });
}

async function open(f: Fixture, key: ReturnType<typeof keyFor>, resume = false, store: RuntimeEventStore = new MemoryEventStore()) {
  const { engine, sessionId } = key;
  const child = engine === "codex" ? new FakeAppServer(sessionId) : new ProtocolChild(sessionId);
  // Outside the kernel PID range. Route group signals only to this fake.
  let closed = false;
  child.once("close", () => { closed = true; });
  Object.defineProperty(child, "pid", { value: 4_195_150 });
  if (child instanceof FakeAppServer) child.threadPath = path.join(f.root, sessionId + ".jsonl");
  const options = { cwd: f.root, copilotHome: f.root, antigravityHome: f.root, mcpServers: [],
    eventStore: store, initialEventCursor: f.registry.hostEntry(key)?.structuredHost?.eventCursor,
    spawnProcess: () => child as unknown as ChildProcessWithoutNullStreams,
    shutdownGraceMs: 10, signalProcess: (_pid: number, signal: NodeJS.Signals) => {
      if (!closed) { closed = true; child.kill(signal); }
    },
    processIdentity: () => null, sessionId, readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }) };
  const adapter = { codex: CodexAppServerHost, claude: ClaudeStreamBrokerHost, copilot: CopilotAcpHost, antigravity: AntigravityAcpHost }[engine];
  const host = resume ? await adapter.adopt(sessionId, options) : await adapter.start(options);
  return { child, host, store };
}

async function bound(f: Fixture, key: ReturnType<typeof keyFor>, resume = false, store?: RuntimeEventStore) {
  const { host, child } = await open(f, key, resume, store);
  const entry = f.registry.hostEntry(key)!;
  const args = [entry.claimOwner!, entry.claimEpoch] as const;
  const binding = await (host instanceof CodexAppServerHost ? bindCodexHostPersistence(f.registry, key, host, ...args)
    : host instanceof ClaudeStreamBrokerHost ? bindClaudeHostPersistence(f.registry, key, host, ...args)
    : host instanceof CopilotAcpHost ? bindCopilotHostPersistence(f.registry, key, host, ...args)
    : bindAntigravityHostPersistence(f.registry, key, host, ...args));
  return { key, host, child, binding };
}

// Let queued projections, stream finalizers and weak references cross turns.
// Never carry a dereferenced target or a detach callback into the next GC.
function reachable(ref: WeakRef<object>): Promise<number> {
  return new Promise(resolve => {
    let turns = 0;
    function collect() {
      Bun.gc(true);
      // Checking a weak reference keeps its target alive for this job.
      // Run several independent turns before looking again.
      if (++turns % 4 === 0 && !ref.deref()) resolve(0);
      else if (turns === 32) resolve(1);
      else setTimeout(collect, 5);
    }
    setImmediate(collect);
  });
}

const endings = ["exit", "release", "direct", "stop", "kill", "crash", "lost", "detach", "unpublished"] as const;
async function finish(f: Fixture, engine: RuntimeEngine, ending: typeof endings[number]) {
  const key = keyFor(engine);
  seed(f, key);
  const { host, child, binding } = await bound(f, key);
  const detach = ending === "unpublished"
    ? retainUnpublishedStructuredLaunchHost({ key, host, registry: f.registry, release: () => host.release() })
    : await publishStructuredDeliveryHost({ key, host });
  expect(hasStructuredDeliveryHost(key)).toBe(ending !== "unpublished");
  const reader = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
  const next = reader.next();
  if (ending === "release") expect(await releaseStructuredDeliveryHost(key)).toBe(true);
  else if (ending === "stop") expect(await terminateStructuredDeliveryHost(key)).toBe(true);
  else if (ending === "direct" || ending === "detach") {
    if (ending === "detach") await detach();
    await host.release();
  } else {
    if (ending === "lost") f.registry.releaseStructuredHostClaim(key, binding.custody.claimOwner!, binding.custody.claimEpoch);
    const signal = ending === "kill" ? "SIGKILL" : null;
    const code = signal ? null : ending === "crash" ? 1 : 0;
    child.emit("exit", code, signal);
    if (ending === "exit" && child instanceof FakeAppServer) {
      expect(hasStructuredDeliveryHost(key)).toBe(true);
      child.notify("account/rateLimits/updated", { remaining: 7 });
    }
    child.emit("close", code, signal);
  }
  const events: RuntimeEvent[] = [];
  for (let result = await next; !result.done; result = await reader.next()) events.push(result.value);
  if (ending === "exit" && engine === "codex") expect(events.some(event => event.kind === "limits")).toBe(true);
  await binding.flush();
  const entry = f.registry.hostEntry(key)!;
  expect(entry.claimOwner).toBeNull();
  if (ending !== "lost") {
    expect(["unhosted", "dead"]).toContain(entry.status);
    expect(entry.structuredHost?.eventCursor).toBeGreaterThanOrEqual(events.at(-1)!.seq);
  }
  return new WeakRef(host);
}

for (const engine of ["codex", "claude", "copilot", "antigravity"] as const) {
  for (const ending of endings) test(`${engine} lets go after ${ending}`, async () => {
    const f = await setup();
    try {
      const ref = await finish(f, engine, ending);
      const count = await reachable(ref);
      console.log(engine, ending, count);
      expect(count).toBe(0);
      expect(structuredDeliveryHeapCounts().hosts).toBe(0);
    } finally { await f.cleanup(); }
  }, 15_000);
}

// The fixture adopter hands off its whole list once. A live peer must not
// retain that list through a callback from the startup pass.
async function adoptPair(f: Fixture, engine: "codex" | "claude", crash: boolean) {
  const keys = [keyFor(engine), keyFor(engine, 2)];
  for (const key of keys) seed(f, key);
  const items = await Promise.all(keys.map(key => bound(f, key, true)));
  const codex: AdoptedCodexHost[] = [], claude: AdoptedClaudeHost[] = [];
  for (const { key, host, binding } of items) {
    const custody = binding.custody;
    if (host instanceof CodexAppServerHost) codex.push({ key, host, custody });
    else if (host instanceof ClaudeStreamBrokerHost) claude.push({ key, host, custody });
  }
  const adopted = await adoptStructuredHostsAtStartup({
    registry: f.registry, client: f.client, orchestratorSeats: () => [], refreshTranscriptState: async () => {},
    adopt: async () => codex.splice(0), adoptClaude: async () => claude.splice(0),
  });
  expect(adopted).toHaveLength(2);
  const [first, peer] = items;
  if (crash) {
    first.child.emit("exit", 1, null);
    first.child.emit("close", 1, null);
    await first.binding.flush();
  } else expect(await releaseStructuredDeliveryHost(first.key)).toBe(true);
  return { ended: new WeakRef(first.host), running: new WeakRef(peer.host) };
}

for (const engine of ["codex", "claude"] as const) {
  for (const crash of [true, false]) test(`${engine} startup drops only the ended host, crash=${crash}`, async () => {
    const f = await setup();
    try {
      const { ended, running } = await adoptPair(f, engine, crash);
      const count = await reachable(ended);
      const peer = keyFor(engine, 2);
      // The active map proves the peer is still strongly held. Dereferencing
      // it here would pin it on this test's stack through the second GC.
      const live = hasStructuredDeliveryHost(peer);
      console.log(engine, "startup", crash, count + Number(live));
      expect(count).toBe(0);
      expect(live).toBe(true);
      expect(structuredDeliveryHeapCounts().hosts).toBe(1);
      expect(await releaseStructuredDeliveryHost(peer)).toBe(true);
      expect(structuredStartupHosts()).toHaveLength(0);
      // After two collections in one test, JSC can conservatively mark the
      // second host as a VM root. Walk a fresh snapshot and collect on a
      // new turn before treating a surviving weak reference as a leak.
      if (await reachable(running)) {
        Bun.generateHeapSnapshot();
        expect(await reachable(running)).toBe(0);
      }
    } finally { await f.cleanup(); }
  }, 15_000);
}

async function releaseWithPermission(f: Awaited<ReturnType<typeof setup>>) {
  const key = keyFor("claude");
  seed(f, key);
  const { host } = await bound(f, key);
  const initial = await host.health();
  const request = {};
  Object.assign(host, {
    agentAttentionRequest: () => request,
    health: async () => ({ ...initial, pendingPermissions: [
      { id: "request", since: at, tool: "Read", command: null, reason: null, reasonType: null },
    ] }),
  });
  await publishStructuredDeliveryHost({ key, host });
  expect(f.guard.pendingTimers()).toBe(1);
  expect(await releaseStructuredDeliveryHost(key)).toBe(true);
  return new WeakRef(host);
}

test("an attended permission timer lets go on controller release", async () => {
  const f = await setup();
  try {
    expect(await reachable(await releaseWithPermission(f))).toBe(0);
    expect(f.guard.pendingTimers()).toBe(0);
  } finally { await f.cleanup(); }
});

async function heldLaunch(f: Fixture, busy: boolean) {
  const { registry, root: cwd, client } = f;
  const key = keyFor("codex");
  const file = path.join(cwd, key.sessionId + ".jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: key.sessionId } }) + "\n");
  const { host } = await open(f, key);
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "account-a" });
  if (begun.kind !== "created") throw new Error("expected a fresh launch");
  const write = registry.deliveryWrite.bind(registry);
  const release = registry.releaseStructuredSpawnAdmissionOwner.bind(registry);
  // Refuse the early handoff and interrupt the final retry while it awaits admission.
  if (busy) registry.releaseStructuredSpawnAdmissionOwner = id => ({ released: false, receipt: registry.spawnReceipt(id)! });
  let interrupted = false;
  if (busy) registry.deliveryWrite = async (tag, action, correlate) => {
    if (tag.label !== "spawn.admission.release") return write(tag, action, correlate);
    interrupted = await releaseStructuredDeliveryHost(key);
    return { acquired: false };
  };
  const result = await spawnStructuredConversation({
    engine: "codex", receipt: begun.receipt, spec: { command: "codex", cwd, windowName: "held", engine: "codex", transcript: file },
    account: { engine: "codex", accountId: "account-a", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    registry, client, prompt: "held",
  }, { startHost: async () => host, deliverFirst: async () => "held" as const });
  registry.deliveryWrite = write;
  registry.releaseStructuredSpawnAdmissionOwner = release;
  expect(result.state).toBe("path-pending");
  if (busy) expect(interrupted).toBe(true);
  else expect(await releaseStructuredDeliveryHost(key)).toBe(true);
  const { launchId } = begun.receipt;
  expect(registry.spawnReceipt(launchId)?.state).toBe("path-pending");
  return { ref: new WeakRef(host), launchId };
}

for (const busy of [false, true]) test(`held launch releases the host and preserves admission recovery, busy=${busy}`, async () => {
  const f = await setup();
  try {
    const { ref, launchId } = await heldLaunch(f, busy);
    expect(await reachable(ref)).toBe(0);
    if (busy) {
      const owner = f.registry.spawnReceipt(launchId)!.admissionOwner!;
      expect(owner).toBeTruthy();
      const retry = () => recoverStagedStructuredLaunch(launchId, f.registry, f.client, { eligible: () => false });
      await retry();
      expect(f.registry.spawnReceipt(launchId)?.admissionOwner).toEqual(owner);
      expect(f.registry.confirmStructuredHostSetupCleanup(launchId, owner)).toBe(true);
      await retry();
      expect(f.registry.spawnReceipt(launchId)?.admissionOwner).toBeNull();
    }
  } finally { await f.cleanup(); }
});

for (const race of ["resume", "rebind", "reclaim", "republish", "republish and rebind", "republish refused"]) test(`a resumed writer follows the delayed terminal projection, ${race}`, async () => {
  const f = await setup();
  const retry = race.startsWith("republish");
  const key = keyFor(retry ? "claude" : "codex");
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const append = f.client.append;
  const order: unknown[] = [];
  f.client.append = async event => {
    if (event.kind === "session-status" && event.producer?.eventKey?.startsWith("structured-host:")) {
      if (event.payload.host === "dead" && (!retry || event.producer.eventKey.includes("projection:"))) {
        started.resolve();
        await unblock.promise;
        if (race === "republish refused") throw new Error("projection refused");
      }
      order.push(event.payload.host);
    }
    return append(event);
  };
  try {
    seed(f, key);
    const conversationId = f.registry.conversationForPath(f.registry.hostEntry(key)!.artifactPath!)!.id;
    const store = new MemoryEventStore();
    const first = await bound(f, key, false, store);
    await publishStructuredDeliveryHost(first);
    let republish: Promise<boolean> | undefined;
    if (retry) {
      first.child.kill = () => true;
      first.child.emit("error", new Error("child fault"));
      await first.binding.flush();
      expect(await first.host.health()).toMatchObject({ status: "dead", pid: first.child.pid });
      republish = republishStructuredDeliveryHost(key);
      await started.promise;
    } else first.child.emit("exit", 0, null);
    first.child.emit("close", retry ? 1 : 0, null);
    await first.binding.flush();
    await started.promise;
    expect(hasStructuredDeliveryHost(key)).toBe(false);
    if (race.endsWith("rebind")) await f.bind();
    const claim = f.registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true });
    expect(claim?.claimEpoch).toBe(2);
    const next = await bound(f, key, true, store);
    const publish = publishStructuredDeliveryHost(next);
    await new Promise(resolve => setImmediate(resolve));
    if (race === "reclaim") {
      // The waiting writer can itself finish before its predecessor commits.
      await next.host.release();
      await next.binding.flush();
      expect(f.registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true })?.claimEpoch).toBe(3);
      unblock.resolve();
      await publish;
      expect(order).toEqual(["hosted", "dead"]);
      expect(hasStructuredDeliveryHost(key)).toBe(false);
      return;
    }
    unblock.resolve();
    await publish;
    if (race === "republish refused") await expect(republish!).rejects.toThrow("projection refused");
    else if (republish) expect(await republish).toBe(true);
    expect(order).toEqual(retry && race !== "republish refused" ? ["hosted", "dead", "dead", "hosted"] : ["hosted", "dead", "hosted"]);
    expect(structuredDeliveryHeapCounts().pendingPublishChains).toBe(0);
    expect(f.journal.readSession({ conversationId })).toMatchObject({ host: "hosted", writerClaim: `${claim!.claimOwner}:2` });
    expect(await releaseStructuredDeliveryHost(key, first.host)).toBe(false);
    const send = () => f.journal.executeOperation({ kind: "send", operationId: "resume", idempotencyKey: "resume",
      conversationId, text: "continue", policy: "queue" });
    expect(send().receipt.status).toBe("queued");
    expect(send().receipt.status).toBe("queued");
    expect(f.journal.effectBatch(100, ["runtime.send"])).toHaveLength(1);
    if (!retry) expect(await next.host.send({ id: "resume", text: "continue" })).toMatchObject({ outcome: "turn-started" });
    expect(await releaseStructuredDeliveryHost(key, next.host)).toBe(true);
  } finally { unblock.resolve(); await f.cleanup(); }
});

for (const mode of ["guarded", "unguarded", "rebind", "refused"]) test(`initial publication cannot displace a resumed writer, ${mode}`, async () => {
  const f = await setup();
  const key = keyFor("codex");
  const started = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const append = f.client.append;
  const writers: unknown[] = [];
  let firstAppend = true;
  f.client.append = async event => {
    if (event.kind === "session-status" && event.payload.host === "hosted"
      && event.producer?.eventKey?.startsWith("structured-host:")) {
      if (firstAppend) {
        firstAppend = false;
        started.resolve();
        await commit.promise;
        if (mode === "refused") throw new Error("first publication refused");
      }
      writers.push(event.payload.writerClaim);
    }
    return append(event);
  };
  const publish = (item: Awaited<ReturnType<typeof bound>>) => {
    const { claimOwner, claimEpoch } = item.binding.custody;
    return publishStructuredDeliveryHost(item, mode === "guarded"
      ? async () => f.registry.ownsStructuredHostClaim(key, claimOwner!, claimEpoch) : undefined);
  };
  let next: Awaited<ReturnType<typeof bound>> | undefined;
  try {
    seed(f, key);
    const conversationId = f.registry.conversationForPath(f.registry.hostEntry(key)!.artifactPath!)!.id;
    const store = new MemoryEventStore();
    const first = await bound(f, key, false, store);
    const pending = publish(first);
    await started.promise;
    first.child.emit("exit", 0, null);
    first.child.emit("close", 0, null);
    await first.binding.flush();
    if (mode === "rebind") await f.bind();
    const claim = f.registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true });
    expect(claim?.claimEpoch).toBe(2);
    next = await bound(f, key, true, store);
    const resumed = publish(next);
    await new Promise(resolve => setImmediate(resolve));
    const beforeCommit = writers.slice();
    commit.resolve();
    if (mode === "refused") await expect(pending).rejects.toThrow("first publication refused");
    else await pending;
    await resumed;
    expect(beforeCommit).toEqual([]);
    const writerClaim = `${claim!.claimOwner}:2`;
    expect(writers).toEqual(mode === "refused" ? [writerClaim] : [`${first.binding.custody.claimOwner}:1`, writerClaim]);
    expect(hasStructuredDeliveryHost(key)).toBe(true);
    expect(await releaseStructuredDeliveryHost(key, first.host)).toBe(false);
    const session = f.journal.readSession({ conversationId })!;
    expect(session).toMatchObject({ host: "hosted", writerClaim });
    const send = () => f.journal.executeOperation({ kind: "send", operationId: "continuation", idempotencyKey: "continuation",
      conversationId, text: "continue", policy: "queue", turnId: null, onlyIfIdle: { writerClaim, revision: session.revision } });
    expect(send().receipt.status).toBe("queued");
    expect(send().receipt.status).toBe("queued");
    expect(f.journal.effectBatch(100, ["runtime.send"])).toHaveLength(1);
    expect(await releaseStructuredDeliveryHost(key, next.host)).toBe(true);
    next = undefined;
  } finally {
    commit.resolve();
    if (next && !await releaseStructuredDeliveryHost(key, next.host)) await next.host.release();
    await f.cleanup();
  }
});

async function closeDuringRegistration(f: Awaited<ReturnType<typeof setup>>) {
  const key = keyFor("codex");
  seed(f, key);
  const { host, child, binding } = await bound(f, key);
  const cursor = f.client.producerCursor;
  f.client.producerCursor = async (...args) => {
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    await binding.flush();
    return cursor(...args);
  };
  try { await publishStructuredDeliveryHost({ key, host }); }
  finally { f.client.producerCursor = cursor; }
  expect(hasStructuredDeliveryHost(key)).toBe(false);
  const replay: number[] = [];
  for await (const event of host.attach(0)) replay.push(event.seq);
  expect(replay.at(-1)).toBe((await host.health()).eventCursor);
  return new WeakRef(host);
}

test("a host that closes during publication drains the replay and retires", async () => {
  const f = await setup();
  try { expect(await reachable(await closeDuringRegistration(f))).toBe(0); }
  finally { await f.cleanup(); }
});

for (const ended of [true, false]) test(`unpublished release retries only while running, ended=${ended}`, async () => {
  const f = await setup();
  const key = keyFor("codex");
  try {
    seed(f, key);
    const { host } = await bound(f, key);
    let attempts = 0;
    retainUnpublishedStructuredLaunchHost({ key, host, registry: f.registry, release: async () => {
      attempts++;
      if (ended || attempts > 1) await host.release();
      if (attempts === 1) throw new Error("release interrupted");
    } });
    await expect(releaseStructuredDeliveryHost(key)).rejects.toThrow("release interrupted");
    expect(await releaseStructuredDeliveryHost(key, host)).toBe(!ended);
    expect(attempts).toBe(ended ? 1 : 2);
  } finally { await f.cleanup(); }
});

test("a late launch observer learns of reaping even after a ledger failure", async () => {
  const batch = Promise.withResolvers<void>();
  const sync = new HostEventSync(() => batch.promise, () => {});
  const state: HostState = { ...await new FakeEngineHost().health(), status: "dead", pid: null, eventCursor: 1 };
  const cursors: number[] = [];
  const listeners = new Set([(s: HostState) => { cursors.push(s.eventCursor); }]);
  sync.appended(1);
  sync.publishState(listeners, state);
  batch.reject(new Error("ledger refused"));
  await batch.promise.catch(() => {});
  expect(cursors).toEqual([0]);
  const late = (s: HostState) => { cursors.push(s.eventCursor); };
  listeners.add(late);
  sync.publishState(listeners, state, late);
  expect(cursors).toEqual([0, 0]);
});

async function faultDuringPublication(f: Awaited<ReturnType<typeof setup>>, engine: RuntimeEngine) {
  const key = keyFor(engine);
  seed(f, key);
  const store = new MemoryEventStore();
  const { host, child, binding } = await bound(f, key, false, store);
  child.kill = () => true; // Keep close under the test's control.
  const cursor = f.client.producerCursor;
  f.client.producerCursor = async (...args) => {
    child.emit("error", new Error("child fault"));
    return cursor(...args);
  };
  try { await publishStructuredDeliveryHost({ key, host }); }
  finally { f.client.producerCursor = cursor; }
  const state = await host.health();
  expect(state).toMatchObject({ status: "dead", pid: child.pid });
  await binding.flush();
  expect(f.registry.hostEntry(key)?.claimOwner).toBe(binding.custody.claimOwner);
  expect(hasStructuredDeliveryHost(key)).toBe(true);
  const reader = host.attach(state.eventCursor)[Symbol.asyncIterator]();
  const eof = reader.next().then(result => result.done);
  const replay = host.attach(0);
  child.emit("close", 1, null);
  await binding.flush();
  try {
    expect(await Promise.race([eof, new Promise(resolve => setImmediate(resolve))])).toBe(true);
    const seqs: number[] = [];
    for await (const event of replay) seqs.push(event.seq);
    expect(seqs).toEqual(store.load(key.sessionId).map(event => event.seq));
    expect(seqs.at(-1)).toBe(state.eventCursor);
  } finally { await reader.return?.(); }
  expect(f.registry.hostEntry(key)?.claimOwner).toBeNull();
  expect(hasStructuredDeliveryHost(key)).toBe(false);
  return new WeakRef(host);
}

for (const engine of ["claude", "copilot", "antigravity"] as const) {
  test(`${engine} readers between fault and reap drain to EOF`, async () => {
    const f = await setup();
    try { expect(await reachable(await faultDuringPublication(f, engine))).toBe(0); }
    finally { await f.cleanup(); }
  });
}

async function refuseFinalAppend(f: Fixture, key: ReturnType<typeof keyFor>) {
  seed(f, key);
  const store = new MemoryEventStore();
  const { host, binding } = await bound(f, key, false, store);
  await publishStructuredDeliveryHost({ key, host });
  const append = store.append.bind(store);
  let refused = 0;
  store.append = (id, event) => {
    if (event.kind === "session-status" && event.status === "unhosted") {
      refused++;
      throw new Error("terminal append refused");
    }
    append(id, event);
  };
  await host.release();
  await binding.flush();
  expect(refused).toBe(1);
  const eventCursor = store.load(key.sessionId).at(-1)!.seq;
  expect(await host.health()).toMatchObject({ status: "unhosted", pid: null, eventCursor });
  expect(f.registry.hostEntry(key)).toMatchObject({ status: "unhosted", claimOwner: null,
    structuredHost: { eventCursor, process: null } });
  expect(hasStructuredDeliveryHost(key)).toBe(false);
  return new WeakRef(host);
}

for (const engine of ["copilot", "antigravity"] as const) {
  test(`${engine} releases at the durable cursor when the final append throws`, async () => {
    const f = await setup();
    const key = keyFor(engine);
    try {
      const ref = await refuseFinalAppend(f, key);
      expect(f.registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true })?.claimEpoch).toBe(2);
      expect(await reachable(ref)).toBe(0);
    } finally { await f.cleanup(); }
  });
}

async function closeDuringAppend(f: Fixture, store: RuntimeEventStore, started: Promise<void>) {
  const key = keyFor("codex");
  seed(f, key);
  const { host, child, binding } = await bound(f, key, false, store);
  await publishStructuredDeliveryHost({ key, host });
  if (!(child instanceof FakeAppServer)) throw new Error("expected Codex child");
  child.notify("account/rateLimits/updated", { remaining: 5 });
  await started;
  child.emit("exit", 0, null);
  child.notify("item/agentMessage/delta", { threadId: key.sessionId, turnId: "turn-1", itemId: "part", delta: "last words" });
  child.emit("close", 0, null);
  await binding.flush();
  expect(hasStructuredDeliveryHost(key)).toBe(false);
  return new WeakRef(host);
}

for (const mode of ["retry", "rebind", "shutdown"]) test(`a draining pump preserves a refused event, ${mode}`, async () => {
  const shutdown = mode === "shutdown";
  const f = await setup();
  const key = keyFor("codex");
  const store = new MemoryEventStore();
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const append = f.client.append;
  let attempts = 0;
  let offline = true;
  let deltas = 0;
  f.client.append = async event => {
    if (event.kind === "delta") {
      deltas++;
      const result = await append(event);
      delivered.resolve();
      return result;
    }
    if (event.kind !== "limits") return append(event);
    attempts++;
    started.resolve();
    await gate.promise;
    if (offline) {
      if (!shutdown) offline = false;
      throw new Error("journal offline");
    }
    return append(event);
  };
  try {
    const ref = await closeDuringAppend(f, store, started.promise);
    expect(store.load(key.sessionId).filter(event => event.kind === "delta")).toMatchObject([{ text: "last words" }]);
    if (mode !== "retry") await f.bind();
    if (shutdown) await bindStructuredDeliveryQueue([], { client: null });
    gate.resolve();
    if (shutdown) {
      expect(await reachable(ref)).toBe(0);
      expect(attempts).toBe(1);
      offline = false;
      await f.bind();
      expect(f.registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true })?.claimEpoch).toBe(2);
      await publishStructuredDeliveryHost(await bound(f, key, true, store));
    }
    await delivered.promise;
    expect(attempts).toBe(2);
    if (shutdown) await releaseStructuredDeliveryHost(key);
    else expect(await reachable(ref)).toBe(0);
    expect(deltas).toBe(1);
    expect(f.journal.replay(0).events.filter(event => event.kind === "limits" || event.kind === "delta"))
      .toMatchObject([{ kind: "limits" }, { kind: "delta", payload: { text: "last words" } }]);
  } finally { offline = false; gate.resolve(); await f.cleanup(); }
});

// Each invocation opens the same two databases in a new Viewer process.
// The second crash is after a journal commit and before its acknowledgement.
// "refuse" keeps the journal refusing text for the whole process. "legacy" is
// a runtime host that answers with its bare producer cursor.
type RestartMode = "interrupt" | "retry" | "normal" | "refuse" | "legacy";
async function restartViewer(root: string, sessionId: string, mode: RestartMode, engine: RuntimeEngine = "codex") {
  const script = `
    import path from "node:path";
    import { AgentRegistry } from "./src/lib/agent/registry";
    import { RuntimeJournal } from "./src/runtime-host/journal";
    import { adoptStructuredHostsAtStartup } from "./src/lib/runtime/startup";
    import { bindStructuredDeliveryQueue, settleHostlessSessionProjections } from "./src/lib/runtime/structuredDeliveryController";
    const [root, sessionId, mode, engine] = process.argv.slice(-4);
    const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
    let refused = false;
    const client = {
      readSession: async query => journal.readSession(query),
      snapshot: async () => journal.snapshot(),
      append: async event => {
        if (event.kind === "delta" && (mode === "refuse" || mode === "retry" && !refused)) {
          refused = true;
          throw new Error("journal briefly unavailable");
        }
        const result = journal.append(event);
        if (mode === "interrupt" && event.kind === "limits") process.exit(42);
        return result;
      },
      appendSessionFenced: async ({ expectedSessionRevision, ...event }) => journal.append(event),
      effectBatch: async (kinds, after) => journal.effectBatch(100, kinds, after),
      operationStatus: async id => journal.operationResult(id),
      transitionOperation: async (...args) => journal.transitionOperation(...args),
      producerCursor: async (...args) => mode === "legacy" ? 0 : journal.producerCursor(...args),
      ...(mode === "legacy" ? {} : { producerCoverage: async (...args) => ({ cursor: journal.producerCoverage(...args), attested: true }) }),
      filesRevision: async () => journal.filesRevision()
    };
    try {
      const adopted = await adoptStructuredHostsAtStartup({ registry, client, orchestratorSeats: () => [], refreshTranscriptState: async () => {} });
      const entry = registry.hostEntry({ engine, sessionId });
      if (adopted.length || entry.claimOwner) throw new Error("native host reopened");
      if (mode === "retry") {
        if (!refused || journal.replay(0).events.some(row => row.kind === "delta")) throw new Error("expected deferred tail");
        await settleHostlessSessionProjections(registry.conversationForPath(entry.artifactPath).id);
      }
    } finally {
      await bindStructuredDeliveryQueue([], { client: null });
      journal.close();
      registry.close();
    }
  `;
  const child = Bun.spawn([process.execPath, "-e", script, root, sessionId, mode, engine], {
    env: { ...process.env, LLV_STATE_DIR: root, LLV_RUNTIME_JOURNAL: path.join(root, "journal.sqlite") },
    stdout: "ignore", stderr: "pipe",
  });
  try {
    const [errors, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (status !== (mode === "interrupt" ? 42 : 0)) throw new Error(`Viewer exited ${status}: ${errors}`);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

for (const interrupted of [false, true]) test(`fresh Viewers finish the durable journal tail once without reopening the conversation, interrupted=${interrupted}`, async () => {
  const f = await setup();
  const key = keyFor("codex");
  const store = new FileRuntimeEventStore(path.join(f.root, "structured-host-events"));
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const append = f.client.append;
  f.client.append = async event => {
    if (event.kind !== "limits") return append(event);
    started.resolve();
    await gate.promise;
    throw new Error("predecessor stopped");
  };
  try {
    await closeDuringAppend(f, store, started.promise);
    await bindStructuredDeliveryQueue([], { client: null });
    gate.resolve();
    const entry = f.registry.hostEntry(key)!;
    expect(entry.claimOwner).toBeNull();
    const ledger = store.load(key.sessionId);
    expect(entry.structuredHost?.eventCursor).toBe(ledger.at(-1)!.seq);
    const prefix = `engine-host:codex:${key.sessionId}:`;
    const cursor = () => f.journal.producerCursor("codex-app-server", prefix);
    const observed = () => f.journal.replay(0).events.filter(row => row.kind === "limits" || row.kind === "delta");
    expect(observed()).toEqual([]);
    if (interrupted) {
      await restartViewer(f.root, key.sessionId, "interrupt");
      expect(cursor()).toBe(ledger.find(event => event.kind === "limits")!.seq);
      expect(observed()).toMatchObject([{ kind: "limits" }]);
    }
    for (let boot = 0; boot < 2; boot++) {
      await restartViewer(f.root, key.sessionId, interrupted && boot === 0 ? "retry" : "normal");
      expect(cursor()).toBe(ledger.find(event => event.kind === "delta")!.seq);
      expect(observed()).toMatchObject([{ kind: "limits" }, { kind: "delta", payload: { text: "last words" } }]);
    }
  } finally { gate.resolve(); await f.cleanup(); }
}, 30_000);

async function startupClaude(f: Fixture, store: MemoryEventStore) {
  const key = keyFor("claude");
  seed(f, key);
  const item = await bound(f, key, true, store);
  if (!(item.host instanceof ClaudeStreamBrokerHost)) throw new Error("expected Claude host");
  const items = [{ key, host: item.host, custody: item.binding.custody }];
  await adoptStructuredHostsAtStartup({
    registry: f.registry, client: f.client, orchestratorSeats: () => [], refreshTranscriptState: async () => {},
    adopt: async () => [], adoptClaude: async () => items.splice(0),
  });
  expect(structuredStartupHosts()).toHaveLength(1);
  return { ...item, host: item.host };
}

async function rejectFinalSync(f: Awaited<ReturnType<typeof setup>>, startup: boolean) {
  const store = new MemoryEventStore();
  const item = startup ? await startupClaude(f, store) : await boundCopilot();
  async function boundCopilot() {
    const key = keyFor("copilot");
    seed(f, key);
    const first = await bound(f, key, false, store);
    await publishStructuredDeliveryHost(first);
    return first;
  }
  const { host, key, binding } = item;
  const entered = Promise.withResolvers<void>();
  const batch = Promise.withResolvers<void>();
  const append = store.append.bind(store);
  store.append = (id, event) => {
    if (event.kind === "session-status" && event.status === "unhosted") {
      Object.assign(store, { pendingSync: () => batch.promise });
      entered.resolve();
    } else append(id, event);
  };
  const outcome = (startup ? releaseStructuredDeliveryHost(key) : host.release()).catch(error => error.message);
  await entered.promise;
  const swap = startup ? undefined : f.bind();
  batch.reject(new Error("ledger refused"));
  await swap;
  expect(await outcome).toBe("ledger refused");
  await expect(binding.flush()).rejects.toThrow("ledger refused");
  await expect(host.health()).rejects.toThrow("ledger refused");
  expect(f.registry.hostEntry(key)).toMatchObject({ status: "unhosted", claimOwner: null,
    structuredHost: { eventCursor: store.load(key.sessionId).at(-1)!.seq, process: null } });
  return new WeakRef(host);
}

for (const startup of [true, false]) test(`final sync failure releases the ${startup ? "startup" : "inherited"} host`, async () => {
  const f = await setup();
  try {
    const count = await reachable(await rejectFinalSync(f, startup));
    expect(structuredDeliveryHeapCounts()).toMatchObject({ hosts: 0, registrations: 0, attachments: 0 });
    expect(structuredStartupHosts()).toHaveLength(0);
    expect(count).toBe(0);
  } finally { await f.cleanup(); }
});

test("startup keeps custody after an unconfirmed release until the child closes", async () => {
  const f = await setup();
  try {
    const { host, key, binding, child } = await startupClaude(f, new MemoryEventStore());
    host.release = async () => { throw new Error("stop unconfirmed"); };
    await expect(releaseStructuredDeliveryHost(key)).rejects.toThrow("stop unconfirmed");
    expect(structuredStartupHosts()[0]?.host).toBe(host);
    expect(f.registry.hostEntry(key)?.claimOwner).toBe(binding.custody.claimOwner);
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    await binding.flush();
    expect(structuredStartupHosts()).toHaveLength(0);
    expect(f.registry.hostEntry(key)?.claimOwner).toBeNull();
  } finally { await f.cleanup(); }
});

type Setup = Awaited<ReturnType<typeof setup>>;

/** Journals events the way the live pump does, with its privacy projection. */
function deliverLive(f: Setup, conversationId: string, hostKey: string, events: RuntimeEvent[]) {
  const project = createEngineHostLedgerProjection();
  const append = (event: RuntimeEvent, tail = "") => {
    const write = projectEngineHostEvent(conversationId, hostKey, event);
    if (write) f.journal.append(tail ? { ...write, producer: { ...write.producer!, eventKey: tail } } : write);
  };
  for (const event of events) {
    const safe = project(event);
    if (event.kind === "turn-ended") for (const [index, tail] of project.flushPendingEvents(event.turnId).entries()) {
      append(tail, `engine-host:${hostKey}:${event.seq}:tail:${index}`);
    }
    append(safe);
  }
}

/** A finished host: its whole ledger on disk, the first events journalled. */
async function finishedHost(f: Setup, engine: RuntimeEngine, texts: string[], delivered: number, published = true) {
  const events: RuntimeEvent[] = [{ kind: "turn-started", turnId: "turn", seq: 1 },
    ...texts.map((text, index): RuntimeEvent => ({ kind: "delta", turnId: "turn", text, seq: index + 2 })),
    { kind: "turn-ended", turnId: "turn", status: "completed", seq: texts.length + 2 },
    { kind: "session-status", status: "dead", seq: texts.length + 3 } as RuntimeEvent];
  const key = keyFor(engine);
  const hostKey = `${engine}:${key.sessionId}`;
  seed(f, key);
  const entry = f.registry.hostEntry(key)!;
  const conversationId = f.registry.conversationForPath(entry.artifactPath!)!.id;
  f.registry.upsert({ ...entry, status: "dead", host: null, claimOwner: null, pendingAction: null,
    structuredHost: { ...entry.structuredHost!, process: null, eventCursor: events.at(-1)!.seq } });
  const ledger = new FileRuntimeEventStore(path.join(f.root, "structured-host-events"));
  for (const event of events) ledger.append(key.sessionId, event);
  await ledger.syncExisting(key.sessionId);
  if (published) f.journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status",
    producer: { kind: runtimeHostKindForEngine(engine), eventKey: `structured-host:${hostKey}:1:0:active` },
    payload: { conversationId, sessionKey: key, hostKind: runtimeHostKindForEngine(engine), host: "hosted", turn: "idle",
      activeTurnId: null, writerClaim: "fixture:1" } });
  deliverLive(f, conversationId, hostKey, events.slice(0, delivered));
  await bindStructuredDeliveryQueue([], { client: null });
  const rows = () => f.journal.replay(0).events.filter(row => row.scope.id === conversationId
    && ["turn-started", "delta", "turn-ended"].includes(row.kind));
  const text = (from = rows()) => from.filter(row => row.kind === "delta").map(row => row.payload.text).join("");
  return { key, conversationId, rows, text };
}

/** Compacts past everything journalled so far and expires its receipts. */
function expireReceipts(f: Setup, round: number) {
  for (let index = 0; index < 2; index++) f.journal.append({ scope: { type: "session", id: f.conversation.id }, kind: "turn-started",
    payload: { conversationId: f.conversation.id, turnId: `later-${round}-${index}` }, producer: { kind: "viewer", eventKey: `later-${round}-${index}` } });
  f.journal.compact(1);
  f.journal.maintainProducerReceipts();
}

const ENGINES = ["copilot", "antigravity", "codex", "claude"] as const;
for (const engine of ENGINES) for (const delivered of [4, 2]) test(`expired receipts neither repeat nor drop ${engine} output, delivered=${delivered} of 4`, async () => {
  const f = await setup();
  try {
    const host = await finishedHost(f, engine, ["first answer. ", "second answer."], delivered);
    expireReceipts(f, 0);
    const since = f.journal.snapshot().snapshotSeq;
    const later = () => f.journal.replay(since).events.filter(row => row.scope.id === host.conversationId
      && ["turn-started", "delta", "turn-ended"].includes(row.kind)).map(row => row.payload.text ?? row.kind);
    const owed = delivered === 4 ? [] : ["second answer.", "turn-ended"];
    await restartViewer(f.root, host.key.sessionId, "normal", engine);
    expect(later()).toEqual(owed);
    await restartViewer(f.root, host.key.sessionId, "normal", engine);
    expect(later()).toEqual(owed);
    expireReceipts(f, 1);
    const again = f.journal.snapshot().snapshotSeq;
    await restartViewer(f.root, host.key.sessionId, "normal", engine);
    expect(f.journal.replay(again).events.filter(row => row.scope.id === host.conversationId && row.kind !== "session-status")).toEqual([]);
  } finally { await f.cleanup(); }
}, 60_000);

for (const engine of ["copilot", "antigravity"] as const) test(`${engine} output waits for a runtime host that can state its coverage`, async () => {
  const f = await setup();
  try {
    const host = await finishedHost(f, engine, ["first answer. ", "second answer."], 0);
    await restartViewer(f.root, host.key.sessionId, "legacy", engine);
    expect(host.rows()).toEqual([]);
    await restartViewer(f.root, host.key.sessionId, "normal", engine);
    expect(host.rows().map(row => row.kind)).toEqual(["turn-started", "delta", "delta", "turn-ended"]);
  } finally { await f.cleanup(); }
}, 30_000);

for (const engine of ENGINES) test(`a journal this ${engine} host never published to is not filled from its ledger`, async () => {
  const f = await setup();
  try {
    const host = await finishedHost(f, engine, ["first answer. ", "second answer."], 0, false);
    for (let boot = 0; boot < 2; boot++) {
      await restartViewer(f.root, host.key.sessionId, "normal", engine);
      expect(host.rows()).toEqual([]);
    }
  } finally { await f.cleanup(); }
}, 30_000);

const marker = `media_${"a1b2".repeat(8)}`;
for (const engine of ["copilot", "antigravity"] as const) for (const [name, parts, expected] of [
  ["nothing held", ["hello world ", "and the rest."], "hello world and the rest."],
  ["a letter", ["already committed", " tail."], "already committed tail."],
  ["an open brace", ["run({ alpha: 1, beta: 2,", " gamma: 3 }); done."], "run({ alpha: 1, beta: 2, gamma: 3 }); done."],
  ["a private marker", [`see ${marker.slice(0, 20)}`, `${marker.slice(20)} now.`], "see [private media] now."],
  ["text up to the end", ["open [ bracket", " never closed"], "open [ bracket never closed"],
] as const) test(`${engine} replay continues the privacy projection across the cursor, ${name}`, async () => {
  const f = await setup();
  try {
    const host = await finishedHost(f, engine, [...parts], 2);
    for (const mode of ["refuse", "normal", "normal"] as const) await restartViewer(f.root, host.key.sessionId, mode, engine);
    expect(host.text()).toBe(expected);
    expect(JSON.stringify(f.journal.replay(0).events)).not.toContain(marker.slice(6, 20));
    expect(host.rows().at(-1)?.kind).toBe("turn-ended");
  } finally { await f.cleanup(); }
}, 30_000);

test("held text journalled before its turn's end survives receipt expiry once", async () => {
  const f = await setup();
  try {
    const host = await finishedHost(f, "copilot", ["already committed"], 2);
    f.journal.append({ scope: { type: "session", id: host.conversationId }, kind: "delta",
      payload: { conversationId: host.conversationId, turnId: "turn", text: "d" },
      producer: { kind: "copilot-acp", eventKey: `engine-host:copilot:${host.key.sessionId}:3:tail:0` } });
    expireReceipts(f, 0);
    const since = f.journal.snapshot().snapshotSeq;
    await restartViewer(f.root, host.key.sessionId, "normal", "copilot");
    expect(f.journal.replay(since).events.filter(row => row.scope.id === host.conversationId && row.kind !== "session-status").map(row => row.kind))
      .toEqual(["turn-ended"]);
    // The end covers it, so the receipt may now expire like any other.
    expireReceipts(f, 1);
    expect(f.journal.producerCoverage("copilot-acp", `engine-host:copilot:${host.key.sessionId}:`, host.conversationId)).toBe(3);
  } finally { await f.cleanup(); }
}, 30_000);

/** A Viewer that held the writer claim and died before it could record the
    end: four synced ledger events, two of them journalled. */
async function killWritingViewer(f: Setup, key: ReturnType<typeof keyFor>, checkpoint: number) {
  seed(f, key);
  const entry = f.registry.hostEntry(key)!;
  const conversation = f.registry.conversationForPath(entry.artifactPath!)!;
  f.registry.reconcileConversations([{ engine: key.engine, path: entry.artifactPath!, accountId: entry.accountId,
    launchProfile: entry.launchProfile!, observedAt: "2026-01-01T00:01:00.000Z",
    turn: { state: "terminal", source: "lifecycle", terminalAt: "2026-01-01T00:01:00.000Z" } }]);
  f.registry.upsert({ ...entry, status: "unhosted", claimOwner: null, pendingAction: null });
  await bindStructuredDeliveryQueue([], { client: null });
  const script = `
    import path from "node:path";
    import { AgentRegistry } from "./src/lib/agent/registry";
    import { captureProcessIdentity } from "./src/lib/processIdentity";
    import { RuntimeJournal } from "./src/runtime-host/journal";
    import { FileRuntimeEventStore } from "./src/lib/runtime/eventStore";
    import { projectEngineHostEvent } from "./src/lib/runtime/engineHostEvents";
    const [root, engine, sessionId, conversationId, checkpoint] = process.argv.slice(-5);
    const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    const identity = captureProcessIdentity(process.pid);
    const claimed = registry.claimStructuredHost({ engine, sessionId }, identity, { allowUnhosted: true });
    if (!claimed?.claimOwner) throw new Error("writer claim refused");
    registry.upsert({ ...claimed, status: "active", pendingAction: null,
      structuredHost: { ...claimed.structuredHost, process: identity, eventCursor: Number(checkpoint) } });
    const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
    const ledger = new FileRuntimeEventStore(path.join(root, "structured-host-events"));
    const events = [
      { kind: "turn-started", turnId: "turn", seq: 1 },
      { kind: "delta", turnId: "turn", text: "committed prefix", seq: 2 },
      { kind: "delta", turnId: "turn", text: " durable suffix", seq: 3 },
      { kind: "turn-ended", turnId: "turn", status: "completed", seq: 4 },
    ];
    for (const event of events) ledger.append(sessionId, event);
    await ledger.syncExisting(sessionId);
    for (const event of events.slice(0, 2)) journal.append(projectEngineHostEvent(conversationId, engine + ":" + sessionId, event));
    process.exit(42);
  `;
  const writer = Bun.spawn([process.execPath, "-e", script, f.root, key.engine, key.sessionId, conversation.id, String(checkpoint)], {
    env: { ...process.env, LLV_STATE_DIR: f.root, LLV_RUNTIME_JOURNAL: path.join(f.root, "journal.sqlite") }, stdout: "ignore", stderr: "pipe",
  });
  const [errors, status] = await Promise.all([new Response(writer.stderr).text(), writer.exited]);
  if (status !== 42) throw new Error(`writer exited ${status}: ${errors}`);
  expect(f.registry.hostEntry(key)).toMatchObject({ status: "active", structuredHost: { eventCursor: checkpoint } });
  return () => f.journal.replay(0).events.filter(row => row.scope.id === conversation.id
    && ["turn-started", "delta", "turn-ended"].includes(row.kind)).map(row => row.payload.text ?? row.kind);
}

for (const engine of ENGINES) for (const checkpoint of engine === "codex" ? [0, 2, 4] : [2]) {
  test(`a Viewer killed while ${engine} writes loses no output, registry cursor ${checkpoint}`, async () => {
    const f = await setup();
    const key = keyFor(engine);
    try {
      const observed = await killWritingViewer(f, key, checkpoint);
      // The reap commits while the journal refuses the text. The debt is the
      // row's own, so a stop of the ended conversation leaves it in place.
      await restartViewer(f.root, key.sessionId, "refuse", engine);
      expect(observed()).toEqual(["turn-started", "committed prefix"]);
      const reaped = f.registry.hostEntry(key)!;
      expect(reaped).toMatchObject({ status: "dead", claimOwner: null, structuredHost: { process: null, endpoint: "stdio:released", replayOwed: true } });
      f.registry.terminateInactiveStructuredHost(f.registry.conversationForPath(reaped.artifactPath!)!.id, key);
      expect(f.registry.hostEntry(key)?.structuredHost?.replayOwed).toBe(true);
      for (let boot = 0; boot < 2; boot++) {
        await restartViewer(f.root, key.sessionId, "normal", engine);
        expect(observed()).toEqual(["turn-started", "committed prefix", " durable suffix", "turn-ended"]);
        // Paid: the row reads like any other reaped conversation again.
        expect(f.registry.hostEntry(key)).toMatchObject({ status: "dead", structuredHost: null });
      }
    } finally { await f.cleanup(); }
  }, 60_000);
}

test("output of a host reaped between startups arrives with the next sweep", async () => {
  const f = await setup();
  const key = keyFor("codex");
  const stateDirectory = process.env.LLV_STATE_DIR;
  try {
    const observed = await killWritingViewer(f, key, 2);
    process.env.LLV_STATE_DIR = f.root;
    await f.bind();
    reconcileDeadStructuredRegistryHosts(f.registry, () => false);
    expect(f.registry.hostEntry(key)?.structuredHost?.replayOwed).toBe(true);
    for (let sweep = 0; sweep < 2; sweep++) {
      await settleHostlessSessionProjections();
      expect(observed()).toEqual(["turn-started", "committed prefix", " durable suffix", "turn-ended"]);
    }
    expect(f.registry.hostEntry(key)).toMatchObject({ status: "dead", structuredHost: null });
  } finally {
    if (stateDirectory === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = stateDirectory;
    await f.cleanup();
  }
}, 30_000);

test("an unanswered append in one registry does not hold another registry's host", async () => {
  const key = keyFor("codex");
  const first = await setup();
  let answer = () => {};
  let second: Setup | undefined;
  let publishing: Promise<unknown> | undefined;
  try {
    seed(first, key);
    const append = first.client.append;
    const asked = new Promise<void>(resolve => {
      first.client.append = async event => {
        resolve();
        await new Promise<void>(release => { answer = release; });
        return append(event);
      };
    });
    publishing = publishStructuredDeliveryHost({ key, host: (await bound(first, key)).host }).catch(() => {});
    await asked;
    second = await setup();
    seed(second, key);
    await publishStructuredDeliveryHost({ key, host: (await bound(second, key)).host });
    expect(hasStructuredDeliveryHost(key)).toBe(true);
  } finally {
    first.client.append = async () => { throw new Error("fixture closed"); };
    answer();
    await publishing;
    await second?.cleanup();
    await first.cleanup();
  }
}, 10_000);
