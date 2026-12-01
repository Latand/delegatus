import fs from "node:fs";
import crypto from "node:crypto";
import { Database } from "bun:sqlite";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";

/* Isolated state only: this suite drives the process-scoped delivery controller
   and a startup adoption pass, neither of which may touch the operator's live
   registry, runtime journal, or config directory. */
const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "llv-delivery-rebind-"));
const isolatedEnvironment = {
  HOME: path.join(isolated, "home"),
  XDG_CONFIG_HOME: path.join(isolated, "config"),
  LLV_STATE_DIR: path.join(isolated, "state"),
  TMPDIR: path.join(isolated, "tmp"),
};
/* Restored in afterAll: a bun run that carries several test files shares one
   process, so an isolated TMPDIR this file then deletes would strand every
   later file's mkdtemp. */
const ambientEnvironment = Object.fromEntries(
  Object.keys(isolatedEnvironment).map((name) => [name, process.env[name]]),
);
for (const [name, directory] of Object.entries(isolatedEnvironment)) {
  fs.mkdirSync(directory, { recursive: true });
  process.env[name] = directory;
}

const { AgentRegistry } = await import("@/lib/agent/registry");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { RuntimeJournal } = await import("@/runtime-host/journal");
const { createFakeDeliveryLedger, FakeEngineHost } = await import("./fixtures/fakeEngineHost");
const { RuntimeHostUnavailableError } = await import("./client");
const { deliveryDedupToken } = await import("./deliveryDedup");
const { encodeCodexStructuredUserText } = await import("./codexStructuredUserText.server");
const {
  bindStructuredDeliveryQueue,
  completeStructuredDeliveryQueueStartup,
  hasStructuredDeliveryHost,
  publishStructuredDeliveryHost,
  releaseStructuredDeliveryHost,
  structuredDeliveryPublicationState,
} = await import("./structuredDeliveryController");
const { kickStructuredDeliveryQueue } = await import("./structuredDeliverySignal");
const { adoptStructuredHostsAtStartup } = await import("./startup");
type AgentRegistry = InstanceType<typeof AgentRegistry>;
type RuntimeHostClient = import("./client").RuntimeHostClient;
type SessionKey = import("@/lib/agent/sessionKey").SessionKey;

afterAll(() => {
  for (const [name, value] of Object.entries(ambientEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(isolated, { recursive: true, force: true });
});

function runtimeClient(journal: InstanceType<typeof RuntimeJournal>): RuntimeHostClient {
  return {
    snapshot: async () => journal.snapshot(),
    events: async (after: number) => journal.replay(after),
    waitEvents: async (after: number) => journal.replay(after),
    append: async (event) => journal.append(event),
    appendSessionFenced: async (event) => journal.append(event),
    operation: async (event) => journal.append(event),
    command: async (command) => journal.executeOperation(command),
    operationStatus: async (operationId: string) => journal.operationResult(operationId),
    producerCursor: async (producerKind: string, eventKeyPrefix: string) =>
      journal.producerCursor(producerKind, eventKeyPrefix),
    effectBatch: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (operationId, status, details, options) => journal.transitionOperation(operationId, status, details, options),
  } as RuntimeHostClient;
}

function structuredHost() {
  return Object.assign(new FakeEngineHost(createFakeDeliveryLedger()), { onStateChange: () => () => {} });
}

/** Seeds the conversation and structured-host entry a delivery needs to resolve
    a published host, and answers the conversation id with the session key the
    delivery queue will look the host up under. */
function seedConversation(
  registry: AgentRegistry,
  directory: string,
  name: string,
  engine: "claude" | "codex" = "codex",
): { conversationId: string; key: SessionKey } {
  const artifactPath = path.join(directory, `${name}.jsonl`);
  const launchProfile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine,
    path: artifactPath,
    accountId: "rebind-fixture-account",
    launchProfile,
    turn: { state: "idle", source: "assistant", terminalAt: null },
    observedAt: "2026-08-26T10:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) throw new Error("seeded conversation is missing");
  const key: SessionKey = { engine, sessionId: generation.id };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "rebind-fixture-account",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: engine === "codex" ? "codex-app-server" : "claude-broker",
      endpoint: "fake:rebind-fixture-host",
      process: null,
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 0,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  return { conversationId: conversation.id, key };
}

/** Holds the first `producerCursor` call of a bind open. That parks the
    registration of a carried-over host between its seat and its commit, which
    is the window every lifecycle assertion below is about (#1191). */
function producerCursorGate(client: RuntimeHostClient, journal: InstanceType<typeof RuntimeJournal>) {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let gated = true;
  return {
    started,
    open: () => open(),
    client: {
      ...client,
      producerCursor: async (producerKind: string, eventKeyPrefix: string) => {
        if (gated) {
          gated = false;
          entered();
          await gate;
        }
        return journal.producerCursor(producerKind, eventKeyPrefix);
      },
    } as RuntimeHostClient,
  };
}

/** A structured host that counts the releases it receives, so "exactly once"
    is an assertion instead of an inference. */
function releaseCountingHost() {
  const releases = { count: 0 };
  return {
    releases,
    host: Object.assign(structuredHost(), { release: async () => { releases.count += 1; } }),
  };
}

async function settles(assertion: () => boolean, what = "rebind condition"): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (assertion()) return;
    await Bun.sleep(5);
  }
  throw new Error(`${what} did not settle`);
}

function fixture(name: string) {
  const directory = fs.mkdtempSync(path.join(isolated, `${name}-`));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  return {
    directory,
    registry,
    journal,
    client: runtimeClient(journal),
    close: async () => {
      await bindStructuredDeliveryQueue([], { registry, client: null });
      journal.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

// Recreate a journal written by a host that admitted idle effects despite
// outstanding native claims. Keep the very same witness at the effect boundary.
function restoreNativeClaims(filename: string, journal: InstanceType<typeof RuntimeJournal>, conversationId: string) {
  const session = journal.readSession({ conversationId })!;
  const claims = ["native-first", "native-second"].map(turnId => ({
    sessionKey: session.sessionKey, writerClaim: session.writerClaim, revision: session.revision, turnId,
  }));
  const db = new Database(filename);
  try {
    db.query("UPDATE entities SET state_json = json_set(state_json, '$.nativeTurnClaims', json(?)) WHERE kind = 'session' AND id = ?")
      .run(JSON.stringify(claims), conversationId);
  } finally { db.close(); }
  expect(journal.readSession({ conversationId })).toMatchObject({ revision: session.revision, nativeTurnClaims: claims });
}

async function observeFixtureTurn(registry: AgentRegistry, key: SessionKey, conflict = false) {
  const { AgentStateService } = await import("@/lib/agentState/service");
  const { FIXTURE_NOW, currentClaudeRecords, fixtureRecords } = await import("@/lib/agentState/testFixture");
  const entry = registry.hostEntry(key)!;
  const conversationId = registry.conversationForPath(entry.artifactPath)!.id;
  registry.agentStateWrite(file => {
    file.conversations[conversationId]!.turn = { state: "idle", source: "assistant", terminalAt: null,
      observedAt: new Date(FIXTURE_NOW).toISOString() };
  });
  const records = key.engine === "claude" ? currentClaudeRecords() : fixtureRecords("codex");
  const append = (rows: readonly unknown[]) => {
    fs.appendFileSync(entry.artifactPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    fs.utimesSync(entry.artifactPath, new Date(FIXTURE_NOW), new Date(FIXTURE_NOW));
  };
  append(records.open);
  if (!conflict) append(records.close);
  const service = new AgentStateService({ registry, now: () => FIXTURE_NOW + 2000, owns: () => true, process: () => "alive",
    memory: () => ({ activeTurnRef: null, pendingAttention: [], eventCursor: entry.structuredHost!.eventCursor }),
    publish: async () => false, release: "fixture" });
  const project = () => service.reconcile(registry.hostEntry(key)!);
  const closed = { determined: true, value: { state: "closed" } };
  expect((await project())?.facts.turn).toMatchObject(conflict
    ? { determined: false, why: "host-memory-idle-conflicts-with-native-open-turn" } : closed);
  return async () => {
    append(records.close);
    expect((await project())?.facts.turn).toMatchObject(closed);
  };
}

function startBackgroundTask(transcript: string) {
  fs.appendFileSync(transcript, JSON.stringify({ type: "user", timestamp: "2026-10-10T12:00:00Z", message: { role: "user", content: [{ type: "tool_result" }] },
    toolUseResult: { backgroundTaskId: "background-work" } }) + "\n");
  return () => fs.appendFileSync(transcript, JSON.stringify({ type: "user", timestamp: "2026-10-10T12:00:00Z", message: { role: "user",
    content: "<task-notification><task-id>background-work</task-id><status>completed</status></task-notification>" } }) + "\n");
}

test.each(["same-status", "native-claims", "late-delta", "intervening-turn", "operator-stop", "background-work", "background-at-write", "turn-conflict", "lost-refusal-reply"] as const)(
  "the bound controller checks the admitted continuation at the native write (%s)", async change => {
    const { runtimeIdleFence } = await import("./contracts");
    const { hostControlFactsFromHealth } = await import("@/lib/agentState/control");
    const { captureProcessIdentity } = await import("@/lib/processIdentity");
    const { registry, client, directory, journal, close } = fixture("native-write");
    const previous = process.env.LLV_RUNTIME_JOURNAL;
    process.env.LLV_RUNTIME_JOURNAL = path.join(directory, "runtime.sqlite");
    try {
      const background = change === "background-work" || change === "background-at-write";
      const { conversationId, key } = seedConversation(registry, directory, "guarded", background || change === "turn-conflict" ? "claude" : "codex");
      const owner = captureProcessIdentity(2_000_000_123, undefined, "fixture-process");
      const entry = registry.hostEntry(key)!;
      registry.upsert({ ...entry, claimOwner: `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`, structuredHost: { ...entry.structuredHost!, process: owner } });
      const finishTurn = await observeFixtureTurn(registry, key, change === "turn-conflict");
      let complete: (() => void) | null = change === "background-work" ? startBackgroundTask(entry.artifactPath) : null;
      const scope = { type: "session" as const, id: conversationId };
      const health = { ...await structuredHost().health(), sessionKey: key.sessionId, endpoint: entry.structuredHost!.endpoint,
        pid: owner.pid, processStartIdentity: owner.startIdentity };
      const host = structuredHost();
      const write = host.send.bind(host);
      let attempts = 0;
      const adapter = Object.assign(host, { health: async () => health, agentControlState: () => hostControlFactsFromHealth(health),
        send: async (row: import("./engineHost").QueueEntry, _first: unknown, authorize?: () => void) => {
          attempts++;
          await Promise.resolve();
          if (change === "background-at-write" && attempts === 1) complete = startBackgroundTask(entry.artifactPath);
          if (change === "native-claims") restoreNativeClaims(path.join(directory, "runtime.sqlite"), journal, conversationId);
          if (change === "late-delta") journal.append({ scope, kind: "delta", payload: { turnId: "previous", text: "tail" } });
          if (change === "intervening-turn") {
            journal.append({ scope, kind: "turn-started", payload: { turnId: "intervening" } });
            journal.append({ scope, kind: "turn-ended", payload: { turnId: "intervening" } });
          }
          if (change === "operator-stop") journal.executeOperation({ kind: "kill", conversationId, sessionKey: key,
            operationId: "operator-stop", idempotencyKey: "operator-stop", origin: { kind: "operator" } });
          if (change === "same-status") {
            const original = journal.readSession({ conversationId })!;
            journal.append({ scope, kind: "session-status", payload: { conversationId, sessionKey: key, host: original.host,
              turn: original.turn, writerClaim: original.writerClaim, idleBoundary: original.idleBoundary, idleSubject: original.idleSubject } });
          }
          authorize?.();
          const receipt = await write(row);
          if (change === "lost-refusal-reply") throw new Error("thread/read timed out");
          return receipt;
        } });
      client.readSession = async request => journal.readSession(request);
      await bindStructuredDeliveryQueue([{ key, host: adapter }], { registry, client, recover: async () => null,
        watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
      const original = journal.readSession({ conversationId })!;
      const onlyIfIdle = runtimeIdleFence(original, original.writerClaim!);
      expect(onlyIfIdle.witness).toBeDefined();
      const id = "conditional-send";
      let lostReply = false;
      if (change === "lost-refusal-reply") {
        const held = registry.holdDelivery(conversationId as `conversation_${string}`, "continue", id, "text", [], null,
          { operationId: id, kind: "send", policy: "queue", turnId: null, onlyIfIdle });
        registry.beginDeliveryAttempt(held.id, held.generationId!);
        const transition = client.transitionOperation.bind(client);
        client.transitionOperation = async (...args) => {
          const result = await transition(...args);
          if (result.receipt.status === "queued" && result.receipt.deliveryUnverified) {
            Object.assign(health, { status: "active", activeTurnRef: "active-turn" });
          }
          if (args[0] === id && ["uncertain", "failed"].includes(result.receipt.status) && !lostReply) {
            lostReply = true;
            throw new Error("lost terminal reply");
          }
          return result;
        };
      }
      expect(journal.executeOperation({ kind: "send", conversationId, operationId: id, idempotencyKey: id,
        text: "continue", turnId: null, policy: "queue", onlyIfIdle }).receipt.status).toBe("queued");
      await kickStructuredDeliveryQueue(true, conversationId);
      if (change === "lost-refusal-reply") {
        await kickStructuredDeliveryQueue(true, conversationId);
        const { settleEchoedSend, sendReceiptFor } = await import("./sendSettlement");
        await settles(() => sendReceiptFor(registry.deliverySnapshotForOperation(id), id)?.state === "failed");
        expect(lostReply).toBe(true);
        expect(sendReceiptFor(registry.deliverySnapshotForOperation(id), id)?.duplicateRisk).toBe(true);
        expect(journal.operationResult(id)?.receipt.status).toBe("uncertain");
        const wire = await encodeCodexStructuredUserText("continue", undefined, null, { kind: "operator" }, deliveryDedupToken(id));
        fs.writeFileSync(entry.artifactPath, JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: wire } }) + "\n");
        expect(await settleEchoedSend(id, { registry, client, delaysMs: [0] })).toMatchObject({ operationId: id, state: "delivered" });
        expect(journal.operationResult(id)?.receipt.status).toBe("delivered");
        expect(host.ledger.writes.map(row => row.id)).toEqual([id]);
        return;
      }
      if (change === "turn-conflict") {
        expect(attempts).toBe(0);
        expect(host.ledger.writes).toEqual([]);
        expect(journal.operationResult(id)?.receipt.status).toBe("queued");
        await finishTurn();
        await kickStructuredDeliveryQueue(true, conversationId);
        expect(host.ledger.writes.map(row => row.id)).toEqual([id]);
        return;
      }
      if (complete) {
        expect(attempts).toBe(change === "background-at-write" ? 1 : 0);
        expect(host.ledger.writes).toEqual([]);
        complete();
        expect(journal.operationResult(id)?.receipt.status).toBe("queued");
        await kickStructuredDeliveryQueue(true, conversationId);
        expect(host.ledger.writes.map(row => row.id)).toEqual([id]);
        return;
      }
      expect(attempts).toBe(1);
      if (change === "native-claims") {
        expect(journal.operationResult(id)?.receipt).toMatchObject({ status: "failed", reason: "idle-continuation-cancelled" });
      }
      expect(host.ledger.writes.map(row => row.id)).toEqual(change === "same-status" ? [id] : []);
    } finally {
      await close();
      if (previous === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
      else process.env.LLV_RUNTIME_JOURNAL = previous;
    }
  });

test("a delayed publication's replay keeps the attached writer's current turn", async () => {
  const { registry, client, directory, journal, close } = fixture("reattach-running");
  try {
    const { conversationId, key } = seedConversation(registry, directory, "replayed");
    const entry = registry.hostEntry(key)!;
    registry.upsert({ ...entry, claimOwner: "fixture-owner" });
    const health = { ...await structuredHost().health(), status: "active" as const, sessionKey: key.sessionId,
      activeTurnRef: "current", eventCursor: 3 };
    const host = Object.assign(structuredHost(), { health: async () => health,
      async *attach() {
        yield { kind: "turn-started", seq: 1, turnId: "earlier" } as const;
        yield { kind: "turn-ended", seq: 2, turnId: "earlier", status: "completed" } as const;
        yield { kind: "turn-started", seq: 3, turnId: "current" } as const;
      } });
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status",
      producer: { kind: "codex-app-server", eventKey: `structured-host:codex:${key.sessionId}:0:3:active:current:` },
      payload: { sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "running", activeTurnId: "current", writerClaim: "fixture-owner:0" } });
    const observations: unknown[] = [];
    const append = client.append.bind(client);
    client.append = async event => {
      const result = await append(event);
      if (event.kind === "turn-started" || event.kind === "turn-ended") {
        const session = journal.readSession({ conversationId })!;
        const operationId = `idle-stop-${observations.length}`;
        const stop = journal.executeOperation({ kind: "kill", conversationId, sessionKey: key, operationId, idempotencyKey: operationId,
          onlyIfIdle: { revision: session.revision, writerClaim: session.writerClaim! } });
        observations.push([event.payload.turnId, session.activeTurnId, session.turn, stop.receipt.status]);
      }
      return result;
    };
    await bindStructuredDeliveryQueue([{ key, host }], { registry, client, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    await settles(() => observations.length === 3);
    expect(observations).toEqual([
      ["earlier", "current", "running", "rejected"], ["earlier", "current", "running", "rejected"],
      ["current", "current", "running", "rejected"],
    ]);
  } finally { await close(); }
});

test("a delayed publication cannot replace the current generation's running turn", async () => {
  const { registry, client, directory, journal, close } = fixture("late-generation");
  const { key, conversationId } = seedConversation(registry, directory, "original");
  const first = structuredHost();
  const idle = await first.health();
  let publish: ((state: typeof idle) => void) | undefined;
  const successor = ["00000000", "0000", "4000", "8000", "000000000002"].join("-");
  let move = false;
  let moved!: () => void;
  const reading = new Promise<void>(resolve => { moved = resolve; });
  try {
    client.readSession = async request => {
      if (move) {
        move = false;
        registry.agentStateWrite(file => {
          const row = file.conversations[conversationId]!;
          const previous = row.generations.at(-1)!;
          row.generations.push({ ...previous, id: successor, path: path.join(directory, "successor.jsonl") });
        });
        journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
          conversationId, sessionKey: { engine: key.engine, sessionId: successor }, host: "hosted", turn: "running",
          activeTurnId: "successor-turn", writerClaim: "successor:2" } });
        moved();
      }
      return journal.readSession(request);
    };
    const host = Object.assign(first, { onStateChange: (listener: (state: typeof idle) => void) => { publish = listener; return () => {}; } });
    await bindStructuredDeliveryQueue([{ key, host }], { registry, client, recover: async () => null });
    move = true;
    publish!({ ...idle, eventCursor: 2, status: "active", activeTurnRef: "old-turn" });
    await reading;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(journal.readSession({ conversationId })).toMatchObject({ sessionKey: { sessionId: successor },
      activeTurnId: "successor-turn", writerClaim: "successor:2" });
  } finally { await close(); }
});

test("a process that never bound the delivery queue reports an unbound publication (#1191)", () => {
  /* Read from a fresh process: the publication lives on `process`, so any bind
     this suite (or a sibling file sharing the run) already performed would
     answer for it here. */
  const probe = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      "const controller = await import(\"./src/lib/runtime/structuredDeliveryController.ts\");"
        + " console.log(controller.structuredDeliveryPublicationState());",
    ],
    cwd: repoRoot,
    env: { ...process.env, ...isolatedEnvironment },
  });

  expect(probe.stdout.toString().trim()).toBe("unbound");
});

test("startup drains registered hosts while retaining original sends for unregistered hosts", async () => {
  const { registry, journal, directory, client, close } = fixture("startup-partial-registration");
  const first = seedConversation(registry, directory, "first-startup-host");
  const second = seedConversation(registry, directory, "second-startup-host");
  const firstHost = structuredHost();
  const secondHost = structuredHost();
  try {
    await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });
    await publishStructuredDeliveryHost({ key: first.key, host: firstHost });
    for (const [index, target] of [first, second].entries()) {
      if (index === 1) journal.append({
        scope: { type: "session", id: target.conversationId }, kind: "session-status",
        payload: { conversationId: target.conversationId, sessionKey: target.key,
          hostKind: "codex-app-server", host: "hosted", turn: "idle" },
      });
      journal.executeOperation({
        kind: "send", operationId: `startup-original-${index}`,
        idempotencyKey: `startup-original-key-${index}`, conversationId: target.conversationId,
        text: `original payload ${index}`, policy: "queue",
      });
    }
    const pending = journal.operationResult("startup-original-1");
    expect(pending?.receipt.status).toBe("queued");
    await kickStructuredDeliveryQueue();
    await settles(() => journal.operationResult("startup-original-0")?.receipt.status === "delivered");
    expect(journal.operationResult("startup-original-1")).toEqual(pending);
    expect(secondHost.ledger.writes).toEqual([]);
    await publishStructuredDeliveryHost({ key: second.key, host: secondHost });
    await kickStructuredDeliveryQueue();
    await settles(() => journal.operationResult("startup-original-1")?.receipt.status === "delivered");
    await completeStructuredDeliveryQueueStartup([]);
    expect(firstHost.ledger.writes).toMatchObject([{ id: "startup-original-0", text: "original payload 0" }]);
    expect(secondHost.ledger.writes).toMatchObject([{ id: "startup-original-1", text: "original payload 1" }]);
    expect(firstHost.ledger.writes).toHaveLength(1);
    expect(secondHost.ledger.writes).toHaveLength(1);
  } finally {
    await close();
  }
});

test("distinct compiled controller bundles retain one host and drain once across a process restart", async () => {
  const { registry, journal, directory, close } = fixture("bundle-realms");
  const { key, conversationId } = seedConversation(registry, directory, "bundle-realm-session");
  const bundles: string[] = [];
  try {
    fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(directory, "node_modules"), "junction");
    for (const name of ["instrumentation", "route"]) {
      const built = await Bun.build({ entrypoints: [path.join(import.meta.dir, "structuredDeliveryController.ts")],
        target: "bun", format: "esm", packages: "external" });
      expect(built.success).toBe(true);
      const filename = path.join(directory, `${name}.mjs`);
      await Bun.write(filename, built.outputs[0]!);
      bundles.push(filename);
    }
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
    } });
    journal.executeOperation({ kind: "send", operationId: "bundled-original", idempotencyKey: "bundled-original-key",
      conversationId, text: "drain the original once", policy: "queue" });
    for (let generation = 0; generation < 2; generation++) {
      const home = path.join(process.env.TMPDIR!, `bundle-home-${generation}`);
      const config = path.join(process.env.TMPDIR!, `bundle-config-${generation}`);
      fs.mkdirSync(home);
      fs.mkdirSync(config);
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/bundledDeliveryController.ts"),
        directory, JSON.stringify(key), ...bundles], {
        env: { ...process.env, HOME: home, XDG_CONFIG_HOME: config }, stdout: "pipe", stderr: "pipe",
      });
      const output = new Response(child.stdout).text();
      const errors = new Response(child.stderr).text();
      try {
        expect(await child.exited).toBe(0);
        expect(await errors).toBe("");
        expect(JSON.parse(await output)).toEqual({ distinct: true, retained: true, releases: 1, writes: generation === 0 ? 1 : 0 });
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    }
  } finally {
    await close();
  }
}, 60_000);

test("startup projects a committed discard before a late canonical acknowledgement", async () => {
  const { registry, journal, directory, client, close } = fixture("startup-discard-ack");
  const { key, conversationId } = seedConversation(registry, directory, "startup-discard");
  const operationId = "startup-discard-operation";
  const text = "settle the retained instruction";
  const held = registry.holdDelivery(conversationId as `conversation_${string}`, text, "startup-discard-key", "text", [], null,
    { operationId, kind: "send", policy: "queue" });
  registry.beginDeliveryAttempt(held.id, held.generationId!);
  journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
    conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
  } });
  journal.executeOperation({ kind: "send", operationId, idempotencyKey: "startup-discard-key", conversationId, text, policy: "queue" });
  journal.transitionOperation(operationId, "delivering");
  journal.transitionOperation(operationId, "uncertain");
  registry.recordDeliveryOutcome(held.id, "failed", "delivery observation unknown", "unverified");
  journal.claimDeliveryAction(operationId, "discard");
  const wire = await encodeCodexStructuredUserText(text, undefined, null, { kind: "operator" }, deliveryDedupToken(operationId));
  fs.writeFileSync(path.join(directory, "startup-discard.jsonl"), JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: wire } }) + "\n");
  try {
    const { confirmedSend } = await import("./confirmedSend");
    expect(await confirmedSend(registry.readOnlySnapshot(), operationId)).toBe(true);
    await bindStructuredDeliveryQueue([], { registry, client, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    expect(registry.readOnlySnapshot().heldDeliveries[held.id]).toMatchObject({ state: "failed", error: "delivery-discarded" });
    expect(journal.operationResult(operationId)?.receipt).toMatchObject({ status: "failed", reason: "delivery-discarded" });
    expect(journal.effectBatch()).toEqual([]);
  } finally { await close(); }
});

test("a spawn issued while the queue rebinds is published once the bind completes (#1191)", async () => {
  const { registry, journal, client, close } = fixture("rebind-window");
  await bindStructuredDeliveryQueue([], { registry, client });
  expect(structuredDeliveryPublicationState()).toBe("ready");

  let releaseSnapshot!: () => void;
  const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
  let snapshotEntered!: () => void;
  const snapshotStarted = new Promise<void>((resolve) => { snapshotEntered = resolve; });
  const slowClient = {
    ...client,
    snapshot: async () => {
      snapshotEntered();
      await snapshotGate;
      return journal.snapshot();
    },
  } as RuntimeHostClient;

  const rebind = bindStructuredDeliveryQueue([], { registry, client: slowClient });
  await snapshotStarted;

  /* The spawn lands in the middle of the rebinding pass: the replacement is
     published, the predecessor is retired, and no caller ever sees a gap. */
  const key = { engine: "codex" as const, sessionId: "rebind-window-session" };
  const unregister = await publishStructuredDeliveryHost({ key, host: structuredHost() });
  expect(hasStructuredDeliveryHost(key)).toBe(true);

  releaseSnapshot();
  await rebind;

  await unregister();
  await close();
});

test("a startup pass with no runtime client leaves the live publication in place (#1191)", async () => {
  const { registry, client, close } = fixture("clientless-startup");
  await bindStructuredDeliveryQueue([], { registry, client });
  const key = { engine: "claude" as const, sessionId: "clientless-startup-session" };
  const unregister = await publishStructuredDeliveryHost({ key, host: structuredHost() });
  expect(hasStructuredDeliveryHost(key)).toBe(true);

  await adoptStructuredHostsAtStartup({
    registry,
    client: null,
    refreshTranscriptState: async () => {},
    adopt: async () => [],
    adoptClaude: async () => [],
  });

  expect(hasStructuredDeliveryHost(key)).toBe(true);
  expect(structuredDeliveryPublicationState()).toBe("ready");
  const second = { engine: "claude" as const, sessionId: "clientless-startup-successor" };
  const unregisterSecond = await publishStructuredDeliveryHost({ key: second, host: structuredHost() });

  await unregisterSecond();
  await unregister();
  await close();
});

test("retiring the publication leaves the controller rebinding, not unbound (#1191)", async () => {
  const { registry, client, close } = fixture("publication-state");
  await bindStructuredDeliveryQueue([], { registry, client });
  expect(structuredDeliveryPublicationState()).toBe("ready");

  await bindStructuredDeliveryQueue([], { registry, client: null });
  expect(structuredDeliveryPublicationState()).toBe("rebinding");

  await close();
});

test("a publication paused inside the predecessor lands on the controller that replaced it (#1191)", async () => {
  const { registry, journal, directory, client, close } = fixture("in-flight-swap");
  await bindStructuredDeliveryQueue([], { registry, client });

  const { conversationId, key } = seedConversation(registry, directory, "in-flight-swap-session");
  let releaseOwnership!: () => void;
  const ownershipGate = new Promise<void>((resolve) => { releaseOwnership = resolve; });
  let ownershipEntered!: () => void;
  const ownershipStarted = new Promise<void>((resolve) => { ownershipEntered = resolve; });
  let gated = true;
  const ownsOperation = async () => {
    if (!gated) return true;
    gated = false;
    ownershipEntered();
    await ownershipGate;
    return true;
  };

  const host = structuredHost();
  const publication = publishStructuredDeliveryHost({ key, host }, ownsOperation);
  await ownershipStarted;

  /* The whole rebind lands while that publication is parked inside the
     predecessor's registration: the successor is installed and the predecessor
     retired, so a continuation that committed into its captured maps would
     report a host the live controller does not have. */
  await bindStructuredDeliveryQueue([], { registry, client });
  releaseOwnership();
  const unregister = await publication;

  expect(hasStructuredDeliveryHost(key)).toBe(true);
  journal.executeOperation({
    kind: "send",
    operationId: "operation-in-flight-swap",
    idempotencyKey: "in-flight-swap",
    conversationId,
    text: "the first delivery after the swap",
    policy: "queue",
  });
  await kickStructuredDeliveryQueue();
  await settles(() => journal.operationResult("operation-in-flight-swap")?.receipt.status === "delivered");
  expect(host.ledger.writes.map((entry) => entry.id)).toEqual(["operation-in-flight-swap"]);

  await unregister();
  expect(hasStructuredDeliveryHost(key)).toBe(false);
  await close();
});

test("a startup completion chained behind a retired generation registers through its successor (#1282)", async () => {
  const { registry, directory, journal, client, close } = fixture("startup-completion-handover");
  const gate = producerCursorGate(client, journal);
  await bindStructuredDeliveryQueue([], { registry, client: gate.client, deferStartupWork: true });
  const first = seedConversation(registry, directory, "completion-handover-first");
  const second = seedConversation(registry, directory, "completion-handover-second");
  const parked = structuredHost();
  const behind = structuredHost();

  /* Two startup completions, the second chained behind the first, with the
     first parked mid-registration. The rebind lands in between, so the chained
     one resumes inside a generation that no longer owns the publication. */
  const firstCompletion = completeStructuredDeliveryQueueStartup([{ key: first.key, host: parked }]);
  await gate.started;
  const secondCompletion = completeStructuredDeliveryQueueStartup([{ key: second.key, host: behind }]);
  await bindStructuredDeliveryQueue([], { registry, client });
  gate.open();
  await firstCompletion;
  await secondCompletion;

  /* Answering "done" while registering nothing is what leaves a launched host
     with no owner able to write a turn into it. */
  expect(hasStructuredDeliveryHost(first.key)).toBe(true);
  expect(hasStructuredDeliveryHost(second.key)).toBe(true);

  await close();
});

test("a rebind keeps serving the hosts the predecessor already had (#1191)", async () => {
  const { registry, journal, directory, client, close } = fixture("handover-carry");
  await bindStructuredDeliveryQueue([], { registry, client });
  const { conversationId, key } = seedConversation(registry, directory, "handover-carry-session");
  const host = structuredHost();
  await publishStructuredDeliveryHost({ key, host });
  expect(hasStructuredDeliveryHost(key)).toBe(true);

  /* Startup binds with an empty adoption set and completes it later, so a
     successor that starts hostless serves nothing until that completion lands.
     The predecessor's hosts are handed over instead. */
  await bindStructuredDeliveryQueue([], { registry, client });

  expect(hasStructuredDeliveryHost(key)).toBe(true);
  journal.executeOperation({
    kind: "send",
    operationId: "operation-handover-carry",
    idempotencyKey: "handover-carry",
    conversationId,
    text: "the first delivery after the hand-over",
    policy: "queue",
  });
  await kickStructuredDeliveryQueue();
  await settles(() => journal.operationResult("operation-handover-carry")?.receipt.status === "delivered");
  expect(host.ledger.writes.map((entry) => entry.id)).toEqual(["operation-handover-carry"]);

  await close();
});

test("a delivery admitted while the successor is still registering lands exactly once (#1191)", async () => {
  const { registry, journal, directory, client, close } = fixture("handover-window");
  await bindStructuredDeliveryQueue([], { registry, client });
  const { conversationId, key } = seedConversation(registry, directory, "handover-window-session");
  const host = structuredHost();
  await publishStructuredDeliveryHost({ key, host });

  let releaseCursor!: () => void;
  const cursorGate = new Promise<void>((resolve) => { releaseCursor = resolve; });
  let cursorEntered!: () => void;
  const cursorStarted = new Promise<void>((resolve) => { cursorEntered = resolve; });
  let gated = true;
  const gatedClient = {
    ...client,
    producerCursor: async (producerKind: string, eventKeyPrefix: string) => {
      if (gated) {
        gated = false;
        cursorEntered();
        await cursorGate;
      }
      return journal.producerCursor(producerKind, eventKeyPrefix);
    },
  } as RuntimeHostClient;

  const rebind = bindStructuredDeliveryQueue([], { registry, client: gatedClient });
  /* Racing the rebind keeps this deterministic either way: a build that never
     re-registers the carried-over host finishes the bind instead of entering
     the gate, and fails the assertion below rather than hanging. */
  await Promise.race([cursorStarted, rebind]);

  /* The successor owns the publication and its registration of this host is
     still in flight. The host must already resolve, or the delivery admitted
     here settles `failed` with "structured host recovery did not start". */
  expect(hasStructuredDeliveryHost(key)).toBe(true);
  journal.executeOperation({
    kind: "send",
    operationId: "operation-handover-window",
    idempotencyKey: "handover-window",
    conversationId,
    text: "admitted mid-registration",
    policy: "queue",
  });
  await kickStructuredDeliveryQueue();
  await settles(() => journal.operationResult("operation-handover-window")?.receipt.status === "delivered");

  releaseCursor();
  await rebind;

  /* Completing the registration neither loses the host nor re-delivers. */
  expect(hasStructuredDeliveryHost(key)).toBe(true);
  expect(host.ledger.writes.map((entry) => entry.id)).toEqual(["operation-handover-window"]);

  await close();
});

test("startup cleanup for a prior adapter leaves its successor registered", async () => {
  const { registry, directory, client, close } = fixture("retained-successor");
  await bindStructuredDeliveryQueue([], { registry, client });
  const { key } = seedConversation(registry, directory, "retained-successor-session");
  const prior = releaseCountingHost();
  const successor = releaseCountingHost();
  try {
    await publishStructuredDeliveryHost({ key, host: prior.host });
    await publishStructuredDeliveryHost({ key, host: successor.host });
    expect(await releaseStructuredDeliveryHost(key, prior.host)).toBe(false);
    expect(successor.releases.count).toBe(0);
    expect(hasStructuredDeliveryHost(key)).toBe(true);
    expect(await releaseStructuredDeliveryHost(key, successor.host)).toBe(true);
    expect(successor.releases.count).toBe(1);
    expect(hasStructuredDeliveryHost(key)).toBe(false);
  } finally { await close(); }
});

test("an unpublished predecessor cannot redirect current adapter cleanup", async () => {
  const { registry, directory, client, close } = fixture("unpublished-predecessor");
  await bindStructuredDeliveryQueue([], { registry, client });
  const { key } = seedConversation(registry, directory, "unpublished-predecessor-session");
  const prior = releaseCountingHost();
  const successor = releaseCountingHost();
  const { retainUnpublishedStructuredLaunchHost } = await import("./structuredDeliveryController");
  const forget = retainUnpublishedStructuredLaunchHost({ key, host: prior.host, registry, release: () => prior.host.release() });
  try {
    await publishStructuredDeliveryHost({ key, host: successor.host });
    expect(await releaseStructuredDeliveryHost(key, successor.host)).toBe(true);
    expect(successor.releases.count).toBe(1);
    expect(prior.releases.count).toBe(0);
    expect(hasStructuredDeliveryHost(key)).toBe(false);
    expect(await releaseStructuredDeliveryHost(key, prior.host)).toBe(true);
    expect(prior.releases.count).toBe(1);
  } finally { forget(); await close(); }
});

test("a carried-over host released mid-registration is released once and stays gone (#1191)", async () => {
  const { registry, journal, directory, client, close } = fixture("handover-release");
  await bindStructuredDeliveryQueue([], { registry, client });
  const { key } = seedConversation(registry, directory, "handover-release-session");
  const { host, releases } = releaseCountingHost();
  await publishStructuredDeliveryHost({ key, host });

  const gate = producerCursorGate(client, journal);
  const rebind = bindStructuredDeliveryQueue([], { registry, client: gate.client });
  /* Racing the rebind keeps this deterministic either way: a build that never
     re-registers the carried-over host finishes the bind instead of entering
     the gate, and fails the assertions below rather than hanging. */
  await Promise.race([gate.started, rebind]);

  /* The successor owns the publication and this host's registration is parked
     inside it. One lifecycle means the release lands on the host itself here,
     not on a seat the registration behind it can undo. */
  expect(hasStructuredDeliveryHost(key)).toBe(true);
  expect(await releaseStructuredDeliveryHost(key)).toBe(true);
  expect(hasStructuredDeliveryHost(key)).toBe(false);
  expect(releases.count).toBe(1);

  gate.open();
  await rebind;

  /* The registration that resumed cannot bring the host back, and nothing
     releases it a second time. */
  expect(hasStructuredDeliveryHost(key)).toBe(false);
  expect(releases.count).toBe(1);
  expect(await releaseStructuredDeliveryHost(key)).toBe(false);
  expect(releases.count).toBe(1);

  await close();
});

test("releasing one conversation's host reads and republishes no other conversation's host", async () => {
  /* 2026-10-07 on production: every release republished all 13 to 17
     registered hosts one after another, which added 10.7 to 19.1 s to each
     account switch and made a kill take 16 to 32 s. */
  const { registry, journal, directory, client, close } = fixture("release-scope");
  await bindStructuredDeliveryQueue([], { registry, client });
  const released = seedConversation(registry, directory, "release-scope-released");
  const releasedHost = structuredHost();
  await publishStructuredDeliveryHost({ key: released.key, host: releasedHost });
  const reads = { count: 0 };
  for (const name of ["release-scope-other-one", "release-scope-other-two"]) {
    const { key } = seedConversation(registry, directory, name);
    const host = structuredHost();
    const health = host.health.bind(host);
    await publishStructuredDeliveryHost({ key, host: Object.assign(host, {
      health: async () => { reads.count += 1; return health(); },
    }) });
  }
  const before = reads.count;
  const sessionRevision = () => journal.snapshot().sessions
    .find((session) => session.conversationId === released.conversationId)?.revision ?? 0;
  const revisionBefore = sessionRevision();

  expect(await releaseStructuredDeliveryHost(released.key)).toBe(true);

  expect(reads.count).toBe(before);
  /* The released conversation's own projection is still rewritten. */
  expect(sessionRevision()).toBeGreaterThan(revisionBefore);

  await close();
});

test("a settled operator message moves the files revision, so the board drops its stale delivery state", async () => {
  /* 2026-10-07 on production: the card kept "message not delivered" for 7 to
     15 s after the agent had answered, until the next poll. */
  const { registry, journal, directory, client, close } = fixture("settled-delivery-revision");
  await bindStructuredDeliveryQueue([], { registry, client });
  const { conversationId, key } = seedConversation(registry, directory, "settled-delivery-revision-session");
  await publishStructuredDeliveryHost({ key, host: structuredHost() });
  const reservation = registry.holdDelivery(conversationId as `conversation_${string}`, "Reply with the single word OK",
    "settled-delivery", "text", [], null, { operationId: "operation-settled-delivery" });
  expect(registry.beginDeliveryAttempt(reservation.id, key.sessionId)).toMatchObject({ state: "delivery-uncertain" });
  const revisionBefore = journal.snapshot().filesRevision;

  journal.executeOperation({
    kind: "send",
    operationId: "operation-settled-delivery",
    idempotencyKey: "settled-delivery",
    conversationId,
    text: "Reply with the single word OK",
    policy: "queue",
  });
  await kickStructuredDeliveryQueue();
  await settles(() => registry.readOnlySnapshot().heldDeliveries[reservation.id]?.state !== "delivery-uncertain", "delivery record");
  await settles(() => journal.snapshot().filesRevision > revisionBefore, "files revision");

  await close();
});

test("an inactive carried-over host retired mid-registration is detached and stays gone (#1191)", async () => {
  const { registry, journal, directory, client, close } = fixture("handover-terminate");
  let gate: ReturnType<typeof producerCursorGate> | undefined;
  let rebind: Promise<void> | undefined;
  try {
    await bindStructuredDeliveryQueue([], { registry, client });
    const { conversationId, key } = seedConversation(registry, directory, "handover-terminate-session");
    const { host, releases } = releaseCountingHost();
    await publishStructuredDeliveryHost({ key, host });

    gate = producerCursorGate(client, journal);
    rebind = bindStructuredDeliveryQueue([], { registry, client: gate.client });
    await Promise.race([gate.started, rebind]);
    expect(hasStructuredDeliveryHost(key)).toBe(true);

    /* A kill effect drains through the controller's termination path while the
       registration is still parked. */
    // This fake host has no process. Publish that fact so the registry's
    // inactive-row termination fence can authorize its teardown.
    registry.upsert({ ...registry.readOnlySnapshot().entries[`codex:${key.sessionId}`]!, status: "unhosted" });
    journal.executeOperation({
      kind: "kill",
      operationId: "operation-handover-terminate",
      idempotencyKey: "handover-terminate",
      conversationId,
      sessionKey: key,
    });
    await kickStructuredDeliveryQueue();
    await settles(() => {
      const status = journal.operationResult("operation-handover-terminate")?.receipt.status;
      return status === "delivered" || status === "failed" || status === "rejected";
    }, "the kill receipt");
    expect(journal.operationResult("operation-handover-terminate")?.receipt.status).toBe("delivered");
    // Inactive-row retirement detaches the transport. Without process identity
    // it cannot authorize the transport's release callback to signal anything.
    expect(releases.count).toBe(0);
    expect(hasStructuredDeliveryHost(key)).toBe(false);

    gate.open();
    await rebind;

    expect(hasStructuredDeliveryHost(key)).toBe(false);
    expect(releases.count).toBe(0);
  } finally {
    gate?.open();
    try { await rebind; }
    finally { await close(); }
  }
});

test("a busy carried-over host delivers its queued message exactly once after registration recovery (#1197)", async () => {
  const { registry, journal, directory, client, close } = fixture("handover-retry");
  const timing = { hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 };
  await bindStructuredDeliveryQueue([], { registry, client, ...timing });
  const { conversationId, key } = seedConversation(registry, directory, "handover-retry-session");
  let subscriptions = 0;
  let busy = true;
  const listeners = new Set<(state: import("./engineHost").HostState) => void>();
  const engine = new FakeEngineHost(createFakeDeliveryLedger());
  const health = engine.health.bind(engine);
  const host = Object.assign(engine, {
    health: async (): Promise<import("./engineHost").HostState> => ({ ...await health(), status: busy ? "active" : "idle", activeTurnRef: busy ? "busy-turn" : null }),
    onStateChange: (listener: (state: import("./engineHost").HostState) => void) => {
      subscriptions += 1;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  await publishStructuredDeliveryHost({ key, host });
  expect(subscriptions).toBe(1);

  let cursorFailures = 0;
  let recovered = false;
  const failingClient = {
    ...client,
    producerCursor: async (producerKind: string, eventKeyPrefix: string) => {
      if (!recovered) {
        cursorFailures += 1;
        throw new RuntimeHostUnavailableError("runtime host request timed out");
      }
      return journal.producerCursor(producerKind, eventKeyPrefix);
    },
  } as RuntimeHostClient;

  try {
    await bindStructuredDeliveryQueue([], { registry, client: failingClient, ...timing });
    expect(cursorFailures).toBeGreaterThanOrEqual(1);
    expect(listeners.size).toBe(0);

    /* Without the recovered subscription, nothing wakes this busy delivery
       when the host becomes idle. */
    expect(hasStructuredDeliveryHost(key)).toBe(true);
    journal.executeOperation({
      kind: "send",
      operationId: "operation-handover-retry",
      idempotencyKey: "handover-retry",
      conversationId,
      text: "admitted while the registration was failing",
      policy: "queue",
    });
    await kickStructuredDeliveryQueue();
    expect(journal.operationResult("operation-handover-retry")?.receipt.status).toBe("queued");
    expect(host.ledger.writes).toHaveLength(0);

    recovered = true;
    await settles(() => subscriptions === 2, "the retried registration");
    // Consume the registration wake while still busy. Only the recovered state
    // subscription can wake the message after the following idle transition.
    await kickStructuredDeliveryQueue();
    expect(host.ledger.writes).toHaveLength(0);
    expect(journal.operationResult("operation-handover-retry")?.receipt.status).toBe("queued");
    busy = false;
    const idle = await host.health();
    for (const listener of listeners) listener(idle);
    await settles(
      () => journal.operationResult("operation-handover-retry")?.receipt.status === "delivered",
      "the recovered subscription's idle wake",
    );
    expect(hasStructuredDeliveryHost(key)).toBe(true);
    expect(host.ledger.writes.map((entry) => entry.id)).toEqual(["operation-handover-retry"]);
    for (const listener of listeners) listener(idle);
    await kickStructuredDeliveryQueue();
    expect(host.ledger.writes).toHaveLength(1);
  } finally { await close(); }
});

test.each(["health-failure", "deadline", "durable-read-loss", "claim-read-failure", "release-write-failure"])("retirement keeps its barrier across controller generations: %s", async (scenario) => {
  const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
  const { setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const { captureProcessIdentity } = await import("@/lib/processIdentity");
  const { procBackend } = await import("@/lib/proc");
  const { RuntimeHost } = await import("@/runtime-host/host");
  const { serveRuntimeHost } = await import("@/runtime-host/socket");
  const { runtimeHostClient } = await import("./client");
  type HostState = import("./engineHost").HostState;
  type Queue = import("./structuredDeliveryQueue").StructuredDeliveryQueue;
  const root = fs.mkdtempSync(path.join(isolated, "retirement-overlap-"));
  const ready = path.join(root, "ready");
  const child = Bun.spawn([process.execPath, "-e",
    `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(ready)}, "ready"); setInterval(() => {}, 1000);`],
    { env: { NODE_ENV: "test", LLV_STATE_DIR: root }, stdout: "ignore", stderr: "ignore" });
  const recordedPid = child.pid;
  const originalKill = process.kill;
  const oldJournal = process.env.LLV_RUNTIME_JOURNAL;
  process.env.LLV_RUNTIME_JOURNAL = path.join(root, "journal.sqlite");
  const oldSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
  const oldStructured = process.env.LLV_STRUCTURED_HOSTS;
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
  const runtime = new RuntimeHost(journal, undefined, undefined, true);
  const socket = path.join(root, "runtime.sock");
  const server = serveRuntimeHost(socket, { handle: (request, options) => runtime.handle(request, options) });
  let replacement: Promise<void> | null = null;
  let oldDrain: Promise<void> | null = null;
  const signals: { signal: NodeJS.Signals | number; status: string | undefined }[] = [];
  let rebindComplete = false;
  let readLost = false;
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    await settles(() => fs.existsSync(ready), "TERM-resistant fixture startup");
    const key: SessionKey = { engine: "codex", sessionId: crypto.randomUUID() };
    const transcript = path.join(root, key.sessionId + ".jsonl");
    fs.writeFileSync(transcript, "");
    const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: root, transport: "structured", accountId: "account-a" });
    if (begun.kind !== "created") throw new Error("fixture launch refused");
    const conversationId = begun.receipt.conversationId;
    const identity = captureProcessIdentity(recordedPid);
    const claimOwner = `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`;
    expect(registry.settleSpawn(begun.receipt.launchId, {
      key, artifactPath: transcript, cwd: root, accountId: "account-a", status: "idle", host: null,
      structuredHost: { kind: "codex-app-server", endpoint: "stdio", process: identity,
        eventCursor: 1, protocolVersion: "v2", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
      claimEpoch: 1, claimOwner, pendingAction: null,
    }).kind).toBe("settled");
    setAgentRegistryForTests(registry);
    process.env.LLV_RUNTIME_HOST_SOCKET = socket;
    process.env.LLV_STRUCTURED_HOSTS = "1";
    const client = runtimeHostClient()!;
    const firstClient = Object.create(client) as RuntimeHostClient;
    await observeFixtureTurn(registry, key);
    firstClient.operationStatus = async (operationId: string) => {
      if (scenario === "claim-read-failure" && journal.operationResult(operationId)?.receipt.status === "delivering") readLost = true;
      return readLost ? null : client.operationStatus(operationId);
    };
    firstClient.transitionOperation = async (operationId, status, details, options) => {
      if (scenario === "release-write-failure" && operationId === "overlap-retire" && status !== "delivering") {
        throw new RuntimeHostUnavailableError("fixture lost retirement release write");
      }
      return client.transitionOperation(operationId, status, details, options);
    };
    await bindStructuredDeliveryQueue([], { registry, client: firstClient, recover: async () => null });
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
      attentionIds: [], provenance: "structured", artifactPath: transcript, writerClaim: `${claimOwner}:1`,
      capabilities: { steer: true, structuredAttention: true },
    } });
    const session = journal.readSession({ conversationId })!;
    await client.command({ kind: "kill", operationId: "overlap-retire", idempotencyKey: "overlap-retire",
      conversationId, sessionKey: key, onlyIfIdle: { revision: session.revision, writerClaim: session.writerClaim! } });
    const oldQueue = (process as typeof process & { __llvStructuredDeliveryController: { activeQueue: Queue } }).__llvStructuredDeliveryController.activeQueue;
    const health: HostState = { sessionKey: key.sessionId, status: "idle", endpoint: "stdio", pid: recordedPid,
      processStartIdentity: identity.startIdentity, protocolVersion: "v2", eventCursor: 1,
      activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null };
    let healthReads = 0;
    const successorHost = Object.assign(structuredHost(), {
      health: async () => {
        if (++healthReads > 1) throw new Error("successor health unavailable");
        return health;
      },
    });
    const successorClient = Object.create(client) as RuntimeHostClient;
    successorClient.operationStatus = async (operationId: string) => {
      const result = await client.operationStatus(operationId);
      return result && scenario === "deadline" ? { ...result, receipt: {
        ...result.receipt, admittedAt: new Date(Date.now() - 180_000).toISOString(),
      } } : result;
    };
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal !== 0 && signal !== undefined) {
        if (pid !== recordedPid) throw new Error("fixture refused an unrecorded signal");
        signals.push({ signal, status: journal.operationResult("overlap-retire")?.receipt.status });
        expect(rebindComplete).toBe(false);
        if (signal === "SIGTERM" && signals.length === 1) {
          readLost = scenario === "durable-read-loss";
          replacement = (async () => {
            await bindStructuredDeliveryQueue([{ key, host: successorHost }], { registry, client: successorClient, recover: async () => null });
            rebindComplete = true;
            // Force another successor pass while the predecessor is in grace.
            await kickStructuredDeliveryQueue();
            expect(journal.operationResult("overlap-retire")?.receipt.status).toBe("delivering");
            await expect(client.transitionOperation("overlap-retire", "failed", { reason: "competing health failure" })).rejects.toThrow("another executor");
            await expect(client.transitionOperation("overlap-retire", "uncertain", { reason: "competing deadline" })).rejects.toThrow("another executor");
            const racing = await client.command({ kind: "send", operationId: "overlap-racing-work", idempotencyKey: "overlap-racing-work",
              conversationId, policy: "queue", text: "work during teardown" });
            expect(racing.receipt).toMatchObject({ status: "rejected", reason: "idle-retirement-in-progress" });
          })();
        }
      }
      return originalKill.call(process, pid, signal);
    }) as typeof process.kill;
    oldDrain = oldQueue.drain();
    if (scenario === "claim-read-failure") {
      await oldDrain;
      expect(signals).toEqual([]);
      expect(journal.operationResult("overlap-retire")?.receipt.status).toBe("delivering");
      const racing = await client.command({ kind: "send", operationId: "overlap-claim-racing-work", idempotencyKey: "overlap-claim-racing-work",
        conversationId, policy: "queue", text: "work before claim recovery" });
      expect(racing.receipt.reason).toBe("idle-retirement-in-progress");
      await bindStructuredDeliveryQueue([{ key, host: successorHost }], { registry, client: successorClient, recover: async () => null });
      rebindComplete = true;
      await kickStructuredDeliveryQueue();
    } else {
      await settles(() => replacement !== null, "first retirement TERM");
      await replacement;
      await expect(oldDrain).rejects.toThrow(scenario === "release-write-failure"
        ? "fixture lost retirement release write" : "idle-retirement-authority-lost");
      if (scenario === "release-write-failure") {
        expect(journal.operationResult("overlap-retire")?.receipt.status).toBe("delivering");
        // The predecessor has returned without releasing its claim. A live
        // Viewer PID can now be recovered using local executor completion.
        await kickStructuredDeliveryQueue();
        await kickStructuredDeliveryQueue();
      }
    }
    expect(journal.operationResult("overlap-retire")?.receipt.status).not.toBe("delivering");
    const next = await client.command({ kind: "send", operationId: "overlap-new-work", idempotencyKey: "overlap-new-work",
      conversationId, policy: "queue", text: "work after the signal ladder stopped" });
    expect(next.receipt.status).toBe("queued");
    await Bun.sleep(650);
    expect(signals).toEqual(scenario === "claim-read-failure" ? [] : [{ signal: "SIGTERM", status: "delivering" }]);
    expect(procBackend.pidAlive(recordedPid)).toBe(true);
  } finally {
    await oldDrain?.catch(() => {});
    await (replacement as Promise<void> | null)?.catch(() => {});
    process.kill = originalKill;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    setAgentRegistryForTests(null);
    if (oldJournal === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
    else process.env.LLV_RUNTIME_JOURNAL = oldJournal;
    if (oldSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = oldSocket;
    if (oldStructured === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
    else process.env.LLV_STRUCTURED_HOSTS = oldStructured;
    await new Promise<void>(resolve => server.close(() => resolve()));
    journal.close();
    if (child.exitCode === null) child.kill(9);
    await child.exited;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

/* Lane 376bce9c, 2026-10-20: an idle-host retirement captured the host's
   tree onto its row, then lost its durable authority before the first signal.
   It sent nothing, as it must, and left the capture behind: the live idle
   host read as "processes captured from its stopped host may still be
   running", and the next stage of its lane waited on them for an hour. A
   retirement refused before its first effect takes its capture back.
   Only its own: when another stop captured the same tree in between and
   began signalling it, that stop owns the identities, and withdrawing the
   refused capture must leave them on the row while the process may run. */
test.each(["lost-read", "competing-capture", "assigned-recipient", "reserved-recipient", "keyless-launch", "background-work", "native-claims", "turn-conflict"] as const)(
  "an idle retirement rechecks its capture and delivery reservations before signalling (%s)", async scenario => {
  const laterStop = scenario === "competing-capture";
  const reservation = scenario !== "lost-read" && !laterStop;
  const { terminateStructuredHostTree } = await import("./structuredHostControl");
  const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
  const { setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const { captureProcessIdentity, processIdentityStatus } = await import("@/lib/processIdentity");
  const { RuntimeHost } = await import("@/runtime-host/host");
  const { serveRuntimeHost } = await import("@/runtime-host/socket");
  const { runtimeHostClient } = await import("./client");
  type Queue = import("./structuredDeliveryQueue").StructuredDeliveryQueue;
  const root = fs.mkdtempSync(path.join(isolated, "retirement-withdraw-"));
  const child = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const recordedPid = child.pid;
  const originalKill = process.kill;
  const oldJournal = process.env.LLV_RUNTIME_JOURNAL;
  process.env.LLV_RUNTIME_JOURNAL = path.join(root, "journal.sqlite");
  const oldSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
  const oldStructured = process.env.LLV_STRUCTURED_HOSTS;
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
  const runtime = new RuntimeHost(journal, undefined, undefined, true);
  const socket = path.join(root, "runtime.sock");
  const server = serveRuntimeHost(socket, { handle: (request, options) => runtime.handle(request, options) });
  const signals: Array<[number, NodeJS.Signals | number]> = [];
  let drain: Promise<void> | null = null;
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    const engine = scenario === "background-work" || scenario === "turn-conflict" ? "claude" : "codex";
    const kind = engine === "claude" ? "claude-broker" : "codex-app-server";
    const key: SessionKey = { engine, sessionId: "10000000-0000-0000-0000-000000000001" };
    const transcript = path.join(root, key.sessionId + ".jsonl");
    fs.writeFileSync(transcript, "");
    const begun = beginLegacySpawnFixture(registry, { engine, cwd: root, transport: "structured", accountId: "account-a" });
    if (begun.kind !== "created") throw new Error("fixture launch refused");
    const conversationId = begun.receipt.conversationId;
    const identity = captureProcessIdentity(recordedPid);
    const claimOwner = `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`;
    expect(registry.settleSpawn(begun.receipt.launchId, {
      key, artifactPath: transcript, cwd: root, accountId: "account-a", status: "idle", host: null,
      structuredHost: { kind, endpoint: "stdio", process: identity,
        eventCursor: 1, protocolVersion: "v2", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
      claimEpoch: 1, claimOwner, pendingAction: null,
    }).kind).toBe("settled");
    setAgentRegistryForTests(registry);
    process.env.LLV_RUNTIME_HOST_SOCKET = socket;
    process.env.LLV_STRUCTURED_HOSTS = "1";
    const client = runtimeHostClient()!;
    /* Once the tree is captured, every read of the claimed operation is
       lost: the durable authority the ladder asks again after the capture and
       before its first signal. */
    const finishTurn = await observeFixtureTurn(registry, key, scenario === "turn-conflict");
    let lostReads = 0;
    let settleReservation: (() => void) | undefined;
    let laterOutcome: Awaited<ReturnType<typeof terminateStructuredHostTree>> | null = null;
    const lossy = Object.create(client) as RuntimeHostClient;
    lossy.operationStatus = async (operationId: string) => {
      const result = await client.operationStatus(operationId);
      const captured = (registry.readOnlySnapshot().entries[`${key.engine}:${key.sessionId}`]?.structuredTerminationSurvivors?.length ?? 0) > 0;
      if (operationId === "withdraw-retire" && result?.receipt.status === "delivering" && captured && scenario !== "turn-conflict") {
        if (reservation) {
          if (!settleReservation && scenario === "native-claims") {
            restoreNativeClaims(path.join(root, "journal.sqlite"), journal, conversationId);
            settleReservation = () => {
              for (const [index, turnId] of ["native-first", "native-second"].entries()) {
                journal.append({ scope: { type: "session", id: conversationId }, kind: "turn-ended", payload: { turnId },
                  producer: { kind, eventKey: `engine-host:${engine}:${key.sessionId}:${index + 1}` } });
              }
              expect(journal.readSession({ conversationId })!.nativeTurnClaims).toEqual([]);
            };
          } else if (!settleReservation && scenario === "background-work") {
            settleReservation = startBackgroundTask(transcript);
          } else if (!settleReservation && scenario === "keyless-launch") {
            registry.agentStateWrite(file => { file.receipts["new-launch"] = { ...begun.receipt,
              launchId: "new-launch", conversationId, key: null, state: "starting" }; });
            settleReservation = () => registry.agentStateWrite(file => { file.receipts["new-launch"]!.state = "completed"; });
          } else if (!settleReservation && scenario === "assigned-recipient") {
            const delivery = registry.holdDelivery(conversationId!, "queued work", "before-signal");
            registry.agentStateWrite(file => {
              Object.assign(file.heldDeliveries[delivery.id]!, { state: "assigned", conversationId: "conversation_origin",
                runtimeConversationId: conversationId, generationId: key.sessionId });
            });
            settleReservation = () => { registry.recordDeliveryOutcome(delivery.id, "failed", "settled", "lost"); };
          } else if (!settleReservation) {
            const owner = registry.recordDirectAdmission({ handOff: { conversationId: conversationId!, text: "pending",
              command: { kind: "send", policy: "queue" }, clientMessageId: "pre-journal", contentDigest: null,
              evidenceText: "pending", evidenceImageCount: 0 } })!;
            registry.agentStateWrite(file => { file.deliveryOperationOwners[owner.command.operationId]!.conversationId = "conversation_origin"; });
            settleReservation = () => { registry.settleDirectAdmission(owner.command.operationId, "failed", "settled", "lost"); };
          }
          return result;
        }
        if (laterStop && !laterOutcome) {
          /* A second stop of the same recorded tree captures it again and
             signals it; every signal is refused, so the process survives
             and that stop keeps it captured as a partial kill. */
          laterOutcome = await terminateStructuredHostTree({
            kind: "structured", pid: identity.pid, startIdentity: identity.startIdentity!, bootEpoch: identity.bootEpoch!,
            engine: key.engine, sessionId: key.sessionId, conversationId: null, seat: null, turnBusy: null, owned: false, lastActiveAt: null,
          }, {
            retainedSurvivors: [identity],
            authorize: () => null,
            terminateOwnedHost: async () => false,
            persistCapturedTree: identities => registry.captureStructuredTerminationSurvivors(key, identity, identities, "later-stop") !== null,
            signal: () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); },
            sleep: async () => {},
            graceMs: 0,
            deadlineMs: 20,
          });
          if (!laterOutcome.ok && laterOutcome.terminationStarted && laterOutcome.survivors.length > 0) {
            registry.recordStructuredTerminationSurvivors(key, identity, laterOutcome.survivors);
          }
        }
        lostReads += 1;
        return null;
      }
      return result;
    };
    await bindStructuredDeliveryQueue([], { registry, client: lossy, recover: async () => null });
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: key, hostKind: kind, host: "hosted", turn: "idle", activeTurnId: null,
      attentionIds: [], provenance: "structured", artifactPath: transcript, writerClaim: `${claimOwner}:1`,
      capabilities: { steer: true, structuredAttention: true },
    } });
    const session = journal.readSession({ conversationId })!;
    await client.command({ kind: "kill", operationId: "withdraw-retire", idempotencyKey: "withdraw-retire",
      conversationId, sessionKey: key, onlyIfIdle: { revision: session.revision, writerClaim: session.writerClaim! } });
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal !== 0 && signal !== undefined) signals.push([pid, signal]);
      return originalKill.call(process, pid, signal);
    }) as typeof process.kill;
    const queue = (process as typeof process & { __llvStructuredDeliveryController: { activeQueue: Queue } }).__llvStructuredDeliveryController.activeQueue;
    drain = queue.drain();
    await drain.catch(() => {});
    if (scenario === "turn-conflict") {
      expect(signals).toEqual([]);
      expect(processIdentityStatus(identity)).toBe("alive");
      expect(journal.operationResult("withdraw-retire")?.receipt).toMatchObject({ status: "failed", reason: "idle-retirement-deferred" });
      await finishTurn();
      const latest = journal.readSession({ conversationId })!;
      const id = "stop-after-native-terminal";
      await client.command({ kind: "kill", operationId: id, idempotencyKey: id, conversationId, sessionKey: key,
        onlyIfIdle: { revision: latest.revision, writerClaim: latest.writerClaim! } });
      await queue.drain();
      expect(signals.length).toBeGreaterThan(0);
      expect(journal.operationResult(id)?.receipt.status).toBe("delivered");
      return;
    }
    if (reservation) expect(settleReservation).toBeDefined();
    else expect(lostReads).toBeGreaterThan(0);
    expect(signals).toEqual([]);
    expect(processIdentityStatus(identity)).toBe("alive");
    const row = registry.readOnlySnapshot().entries[`${key.engine}:${key.sessionId}`]!;
    expect(row).toMatchObject({ status: "idle", claimOwner, structuredHost: { process: identity } });
    const journalLines = fs.readFileSync(path.join(root, "host-termination-journal.ndjson"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { event: string; key: string; source: string });
    const events = journalLines.filter(line => line.key === `${key.engine}:${key.sessionId}`).map(line => [line.event, line.source]);
    if (laterStop) {
      expect(laterOutcome).toMatchObject({ ok: false, terminationStarted: true, survivors: [identity] });
      expect(row.structuredTerminationSurvivors).toEqual([identity]);
      expect(events).toEqual([["captured", "controller-stop"], ["captured", "later-stop"], ["captured", "unspecified"],
        ["withdrawal-superseded", "controller-stop"]]);
    } else {
      expect(row.structuredTerminationSurvivors ?? []).toEqual([]);
      expect(row.structuredTerminationCaptureId).toBeUndefined();
      expect(events).toEqual([["captured", "controller-stop"], ["withdrawn", "controller-stop"]]);
    }
    if (reservation) {
      expect(journal.operationResult("withdraw-retire")?.receipt).toMatchObject({ status: "failed", reason: "idle-retirement-deferred" });
      settleReservation!();
      const latest = journal.readSession({ conversationId })!;
      const id = "retire-after-reservation";
      await client.command({ kind: "kill", operationId: id, idempotencyKey: id, conversationId, sessionKey: key,
        onlyIfIdle: { revision: latest.revision, writerClaim: latest.writerClaim! } });
      await queue.drain();
      expect(signals.length).toBeGreaterThan(0);
      expect(journal.operationResult(id)?.receipt.status).toBe("delivered");
    }
  } finally {
    await drain?.catch(() => {});
    process.kill = originalKill;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    setAgentRegistryForTests(null);
    if (oldJournal === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
    else process.env.LLV_RUNTIME_JOURNAL = oldJournal;
    if (oldSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = oldSocket;
    if (oldStructured === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
    else process.env.LLV_STRUCTURED_HOSTS = oldStructured;
    await new Promise<void>(resolve => server.close(() => resolve()));
    journal.close();
    child.kill(9);
    await child.exited;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test("the watchdog runs while startup is still seating hosts: a registered conversation's unreadable send stalls and recovers once, and an unregistered host's send waits for startup", async () => {
  /* docs/design/delivery-progress-and-drain.md, A7. */
  const { registry, journal, directory, client, close } = fixture("startup-watchdog");
  const { DeliveryProgressStore } = await import("./deliveryProgress");
  const progress = new DeliveryProgressStore(null);
  const first = seedConversation(registry, directory, "watchdog-registered");
  const second = seedConversation(registry, directory, "watchdog-unregistered");
  const firstHost = structuredHost();
  const secondHost = structuredHost();
  let unreadable = true;
  const reading = {
    ...client,
    operationStatus: async (operationId: string) => {
      if (unreadable && operationId === "watchdog-original-0") throw new RuntimeHostUnavailableError("runtime host is unavailable");
      return journal.operationResult(operationId);
    },
  } as RuntimeHostClient;
  try {
    await bindStructuredDeliveryQueue([], { registry, client: reading, deferStartupWork: true, progress,
      watchdogIntervalMs: 5, settlementSweepMs: 0, queueTiming: { stallMs: 20, safetyPassMs: 40 } });
    await publishStructuredDeliveryHost({ key: first.key, host: firstHost });
    for (const [index, target] of [first, second].entries()) {
      journal.append({ scope: { type: "session", id: target.conversationId }, kind: "session-status",
        payload: { conversationId: target.conversationId, sessionKey: target.key, hostKind: "codex-app-server", host: "hosted", turn: "idle" } });
      journal.executeOperation({ kind: "send", operationId: `watchdog-original-${index}`, idempotencyKey: `watchdog-key-${index}`,
        conversationId: target.conversationId, text: `watchdog payload ${index}`, policy: "queue" });
    }
    /* No manual kick: only the watchdog moves anything. */
    await settles(() => progress.get("watchdog-original-0")?.stalledSince != null, "stall during startup");
    expect(progress.get("watchdog-original-1")?.waitReason).toBe("startup");
    unreadable = false;
    await settles(() => firstHost.ledger.writes.length === 1, "registered host delivery during startup");
    expect(secondHost.ledger.writes).toEqual([]);
    await publishStructuredDeliveryHost({ key: second.key, host: secondHost });
    await completeStructuredDeliveryQueueStartup([]);
    await kickStructuredDeliveryQueue();
    await settles(() => secondHost.ledger.writes.length === 1, "unregistered host delivery after startup");
    expect(firstHost.ledger.writes).toHaveLength(1);
  } finally {
    await close();
  }
});

test("startup projection waits for the lock off the loop and leaves refused outcomes owed to the journal", async () => {
  /* docs/design/delivery-progress-and-drain.md, C3. */
  const { sqliteRegistryFixture, registryLockHolder, whileRegistryWriterHeld } = await import("@/lib/agent/registryLockHolderFixture");
  const made = sqliteRegistryFixture("llv-startup-projection", { sqliteWriterDeadlineMs: 150 });
  const holder = registryLockHolder(made.sqliteFilename);
  const registry = made.registry;
  const journal = new RuntimeJournal(path.join(made.root, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  try {
    const target = seedConversation(registry, made.root, "projection-owed");
    const held = registry.holdDelivery(target.conversationId as `conversation_${string}`, "projected at startup", "projection-key", "text", [], null,
      { operationId: "projection-operation", kind: "send", policy: "queue" });
    registry.beginDeliveryAttempt(held.id, held.generationId!);
    journal.append({ scope: { type: "session", id: target.conversationId }, kind: "session-status",
      payload: { conversationId: target.conversationId, sessionKey: target.key, hostKind: "codex-app-server", host: "hosted", turn: "idle" } });
    journal.executeOperation({ kind: "send", operationId: "projection-operation", idempotencyKey: "projection-key",
      conversationId: target.conversationId, text: "projected at startup", policy: "queue" });
    journal.transitionOperation("projection-operation", "delivering");
    journal.transitionOperation("projection-operation", "delivered");

    await holder.hold();
    await whileRegistryWriterHeld(holder, () => bindStructuredDeliveryQueue([], { registry, client, watchdogIntervalMs: 0, settlementSweepMs: 0 }), { release: false });
    expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({ state: "delivery-uncertain" });
    await holder.release();
    await bindStructuredDeliveryQueue([], { registry, client, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    expect(registry.snapshot().deliveryOperationOwners["projection-operation"]).toMatchObject({ terminalState: "delivered" });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    await holder.close();
    registry.close();
    made.cleanup();
  }
});
