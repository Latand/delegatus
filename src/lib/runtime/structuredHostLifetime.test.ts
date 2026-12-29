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
import { FakeEngineHost } from "./fixtures/fakeEngineHost";
import { HostEventSync } from "./hostEventWindow";
import { PermissionRequestGuard } from "./permissionGuard";
import {
  bindAntigravityHostPersistence, bindClaudeHostPersistence, bindCodexHostPersistence, bindCopilotHostPersistence,
  type AdoptedCodexHost, type AdoptedClaudeHost,
} from "./registry";
import { adoptStructuredHostsAtStartup, structuredStartupHosts } from "./startup";
import { runtimeJournalClient } from "./startupRecipient.fixture";
import {
  bindStructuredDeliveryQueue, hasStructuredDeliveryHost, publishStructuredDeliveryHost, releaseStructuredDeliveryHost,
  retainUnpublishedStructuredLaunchHost, structuredDeliveryHeapCounts, terminateStructuredDeliveryHost,
} from "./structuredDeliveryController";
import { recoverStagedStructuredLaunch, spawnStructuredConversation } from "./structuredSpawn";

installCodexHostFixture(() => {});
type Fixture = ReturnType<typeof migrationDeliveryFixture>;
const sessionId = (n: number) => ["10000000", "0000", "4000", "8000", String(n).padStart(12, "0")].join("-");
const keyFor = (engine: RuntimeEngine, n = 1) => ({ engine, sessionId: sessionId(n) });
const at = "2026-01-01T00:00:00.000Z";

class ProtocolChild extends EventEmitter {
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
  await bindStructuredDeliveryQueue([], { registry: f.registry, client, permissionGuard: guard, deferStartupWork: true,
    watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
  return { ...f, guard, client };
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

async function open(f: Fixture, key: ReturnType<typeof keyFor>, resume = false, store = new MemoryEventStore()) {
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

async function bound(f: Fixture, key: ReturnType<typeof keyFor>, resume = false, store?: MemoryEventStore) {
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

test("a conversation resumes on the same key with the next writer after its child exits", async () => {
  const f = await setup();
  const key = keyFor("codex");
  try {
    seed(f, key);
    const store = new MemoryEventStore();
    const first = await bound(f, key, false, store);
    await publishStructuredDeliveryHost(first);
    first.child.emit("exit", 0, null);
    first.child.emit("close", 0, null);
    await first.binding.flush();
    expect(hasStructuredDeliveryHost(key)).toBe(false);
    const claim = f.registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true });
    expect(claim?.claimEpoch).toBe(first.binding.custody.claimEpoch + 1);
    const next = await bound(f, key, true, store);
    await publishStructuredDeliveryHost(next);
    expect(await releaseStructuredDeliveryHost(key, first.host)).toBe(false);
    expect(await next.host.send({ id: "resume", text: "continue" })).toMatchObject({ outcome: "turn-started" });
    expect(await releaseStructuredDeliveryHost(key, next.host)).toBe(true);
  } finally { await f.cleanup(); }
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
