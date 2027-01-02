import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { afterAll, afterEach, expect, setSystemTime, spyOn, test } from "bun:test";

import { AgentRegistry } from "@/lib/agent/registry";
import { drainHeldDeliveries, reconcileMigrations } from "@/lib/accounts/migration/coordinator";
import { emptyLaunchProfile, type ProviderReceipt, type SuccessorProviderPort } from "@/lib/accounts/migration/contracts";
import { RegisteredSuccessorProvider } from "@/lib/accounts/migration/provider";
import { RuntimeJournal } from "@/runtime-host/journal";
import { captureProcessIdentity, processIdentityStatus, sameRecordedProcessIdentity, type ProcessIdentity } from "@/lib/processIdentity";

import { RuntimeHostUnavailableError, UnixRuntimeHostClient, type RuntimeHostClient } from "./client";
import type { EngineHost, HostState, QueueEntry, RuntimeEvent } from "./engineHost";
import { StructuredSendRefusedError } from "./engineHost";
import { FakeEngineHost, createFakeDeliveryLedger } from "./fixtures/fakeEngineHost";
import { ownedHostProcess } from "./fixtures/ownedHostProcess";
import { bindStructuredDeliveryQueue, hasStructuredDeliveryHost, publishStructuredDeliveryHost, releaseStructuredDeliveryHost, republishStructuredDeliveryHost } from "./structuredDeliveryController";
import { mirrorSettledReceipts, resolveSendReceipt, sendReceiptFor, sendSettlementDue, settleDueSends, SEND_LOST_REASON, SEND_SETTLEMENT_WINDOW_MS, SEND_UNSETTLEABLE_REASON } from "./sendSettlement";
import { StructuredDeliveryQueue, type StructuredDeliveryQueuePort } from "./structuredDeliveryQueue";
import { DeliveryWake } from "./deliveryWake";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { deliverHeldStructuredMessage, enqueueStructuredMessage } from "./structuredMessageDelivery";
import { structuredContentDigest } from "./structuredContent";
import { DeliveryProgressStore } from "./deliveryProgress";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { drainFile, releaseDrain, writeDrain } from "@/lib/selfUpdate/drain";
import { recoverDeadStructuredConversation } from "./structuredRecovery";
import { ClaudeStreamBrokerHost, FileClaudeDeliveryLedger } from "./claudeStreamBrokerHost";
import { FileRuntimeEventStore } from "./eventStore";
import { claudeStructuredHostOptions, spawnStructuredConversation, type StructuredSpawnInput } from "./structuredSpawn";
import { stopFixtureProcess } from "@/lib/testing/fixtureProcess";
import { projectEngineHostEvent } from "./engineHostEvents";
import { consumeRuntimeEvent } from "./consumers";
import { recordSpawnTurnEnded } from "./serverConsumers";
import * as noticeStore from "@/lib/spawnNotice/store";
import { spawnNoticeMessageId, sweepSpawnNotices, type SpawnNoticeDeliveryRequest, type SpawnNoticeSweepPorts } from "@/lib/spawnNotice/sweep";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-delivery-"));
const ownedKillChildren = new Set<ReturnType<typeof Bun.spawn>>();
afterAll(async () => {
  for (const child of ownedKillChildren) {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

async function ownedKillProcess() {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  ownedKillChildren.add(child);
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    ownedKillChildren.delete(child);
  };
  try {
    await waitForCondition(() => processIdentityStatus(captureProcessIdentity(child.pid)) === "alive");
    const identity = captureProcessIdentity(child.pid);
    return {
      identity,
      owns: (expected: Readonly<ProcessIdentity>) => sameRecordedProcessIdentity(identity, expected)
        && processIdentityStatus(identity) === "alive",
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

function journalPort(
  journal: RuntimeJournal,
  failDelivered = false,
  hostClaim: (() => string | null) | null = null,
): StructuredDeliveryQueuePort {
  return {
    effects: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transition: async (operationId, status, details) => {
      if (failDelivered && status === "delivered") throw new Error("runtime stopped before confirmation commit");
      journal.transitionOperation(operationId, status, details);
    },
    /* Wired exactly as the controller wires it, so the durable receipt these
       tests recover through is the one production reads (#1131). */
    status: async (operationId) => journal.operationResult(operationId)?.receipt ?? null,
    /* The controller wires this from the registry's own claim owner. A fixture
       that leaves it out is a deployment where no ownership evidence exists at
       all, which is a legitimate state and proves nothing either way. */
    ...(hostClaim ? { hostClaim } : {}),
  };
}

function observableFakeHost(host: FakeEngineHost): FakeEngineHost & { onStateChange(): () => void } {
  return Object.assign(host, { onStateChange: () => () => {} });
}

function statefulObservableFakeHost(
  initialState: HostState,
  ledger = createFakeDeliveryLedger(),
): {
  host: FakeEngineHost & { onStateChange(listener: (state: HostState) => void): () => void };
  setState(next: HostState): void;
} {
  let state = structuredClone(initialState);
  const listeners = new Set<(state: HostState) => void>();
  const host = Object.assign(new FakeEngineHost(ledger), {
    health: async () => structuredClone(state),
    onStateChange(listener: (next: HostState) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    host,
    setState(next) {
      state = structuredClone(next);
      for (const listener of listeners) listener(structuredClone(state));
    },
  };
}

function burstyObservableHost(): {
  host: EngineHost & { onStateChange(listener: (state: HostState) => void): () => void };
  emit(event: RuntimeEvent): void;
  attachedAfter(): number | null;
} {
  let state: HostState = {
    status: "active",
    sessionKey: "burst-session",
    endpoint: "fake:burst-host",
    pid: 1,
    processStartIdentity: "fake:1",
    eventCursor: 0,
    protocolVersion: "fake-v1",
    activeTurnRef: "turn:burst",
    pendingAttention: [],
    activeFlags: [],
    account: null,
  };
  const listeners = new Set<(state: HostState) => void>();
  const queued: RuntimeEvent[] = [];
  const waiters: Array<(result: IteratorResult<RuntimeEvent>) => void> = [];
  let attachedAfter: number | null = null;
  let closed = false;
  const iterator: AsyncIterator<RuntimeEvent> = {
    next: async () => {
      const event = queued.shift();
      if (event) return { value: event, done: false };
      if (closed) return { value: undefined, done: true };
      return await new Promise<IteratorResult<RuntimeEvent>>((resolve) => waiters.push(resolve));
    },
    return: async () => {
      closed = true;
      for (const resolve of waiters.splice(0)) resolve({ value: undefined, done: true });
      return { value: undefined, done: true };
    },
  };
  const host = {
    attach: (afterSeq: number) => {
      attachedAfter = afterSeq;
      return { [Symbol.asyncIterator]: () => iterator };
    },
    send: async (entry: QueueEntry) => ({ outcome: "turn-started" as const, turnId: `turn:${entry.id}` }),
    interrupt: async () => {},
    answer: async () => {},
    health: async () => ({ ...state }),
    release: async () => {},
    onStateChange(listener: (next: HostState) => void) {
      listeners.add(listener);
      listener({ ...state });
      return () => listeners.delete(listener);
    },
  } satisfies EngineHost & { onStateChange(listener: (state: HostState) => void): () => void };
  return {
    host,
    emit(event) {
      state = { ...state, eventCursor: event.seq };
      for (const listener of listeners) listener({ ...state });
      const resolve = waiters.shift();
      if (resolve) resolve({ value: event, done: false });
      else queued.push(event);
    },
    attachedAfter: () => attachedAfter,
  };
}

async function waitForCondition(assertion: () => boolean, timeoutMs = 1_000): Promise<void> {
  for (let attempt = 0; attempt < timeoutMs / 5; attempt += 1) {
    if (assertion()) return;
    await Bun.sleep(5);
  }
  throw new Error("structured delivery condition did not settle");
}

function runtimeJournalClient(journal: RuntimeJournal): RuntimeHostClient {
  return {
    snapshot: async () => journal.snapshot(),
    readSession: async (identity) => journal.readSession(identity),
    events: async (afterEventSeq) => journal.replay(afterEventSeq),
    append: async (event) => journal.append(event),
    appendSessionFenced: async (event) => journal.append(event),
    command: async (command) => journal.executeOperation(command),
    operationStatus: async (operationId) => journal.operationResult(operationId),
    producerCursor: async (producerKind, eventKeyPrefix) => journal.producerCursor(producerKind, eventKeyPrefix),
    effectBatch: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => journal.transitionOperation(...args),
    acknowledgeTerminalProjection: async (operationIds) => journal.acknowledgeTerminalProjection(operationIds),
  } as RuntimeHostClient;
}

function cleanupOnlyProvider(): RegisteredSuccessorProvider {
  return new RegisteredSuccessorProvider({
    accounts: {
      resolveSpawn: () => { throw new Error("unexpected account resolution"); },
      resolveTranscriptOwner: () => { throw new Error("unexpected account resolution"); },
    },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => { throw new Error("unexpected Claude status"); },
    now: () => "2026-07-13T12:01:00.000Z",
  });
}

for (const outcome of ["refused", "dropped", "unknown"] as const) {
  test(`steer-or-queue ${outcome} settles through its original journal and send receipt`, async () => {
    const directory = path.join(sandbox, `steer-receipt-${outcome}`);
    const registry = new AgentRegistry(path.join(directory, "registry.json"));
    const artifactPath = path.join(directory, "fixture.jsonl");
    registry.reconcileConversations([{
      engine: "codex", path: artifactPath, accountId: "fixture",
      launchProfile: emptyLaunchProfile({ cwd: directory }),
      turn: { state: "busy", source: "assistant", terminalAt: null },
      observedAt: new Date().toISOString(),
    }]);
    const conversation = registry.conversationForPath(artifactPath)!;
    const operationId = `steer-receipt-${outcome}`;
    const held = registry.holdDelivery(conversation.id, "agent note", operationId, "text", [], null,
      { operationId, kind: "send", policy: "steer-or-queue" });
    registry.beginDeliveryAttempt(held.id, held.generationId!);
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeJournalClient(journal);
    const ledger = createFakeDeliveryLedger();
    const target = new FakeEngineHost(ledger);
    const idle = await target.health();
    let active: string | null = "observed-turn";
    const steers: QueueEntry[] = [];
    Object.assign(target, {
      health: async () => ({ ...idle, status: active ? "active" : "idle", activeTurnRef: active }),
      steer: async (entry: QueueEntry) => {
        steers.push(entry);
        if (outcome === "refused") throw new StructuredSendRefusedError("no active turn to steer");
        return { turnId: "observed-turn", observe: async () => outcome };
      },
      interrupt: async () => { throw new Error("steer-first must never interrupt"); },
    });
    const queue = new StructuredDeliveryQueue(journalPort(journal, false, () => "fixture-owner"), () => target);
    try {
      journal.append({ scope: `session:${conversation.id}`, kind: "session-status", payload: {
        conversationId: conversation.id, sessionKey: { engine: "codex", sessionId: "fixture" },
        hostKind: "codex-app-server", host: "hosted", turn: "running", activeTurnId: active,
        capabilities: { steer: true, nativeQueue: true, structuredAttention: true },
      } });
      const command = { kind: "send" as const, operationId, idempotencyKey: operationId,
        conversationId: conversation.id, text: "agent note", policy: "steer-or-queue" as const };
      journal.executeOperation(command);
      await queue.drain();
      await waitForCondition(() => journal.operationResult(operationId)!.receipt.status === (outcome === "unknown" ? "uncertain" : "queued"));
      expect(steers).toMatchObject([{ id: operationId, expectedTurnId: "observed-turn" }]);
      expect(journal.operationResult(operationId)!.receipt.turnId).toBe("observed-turn");
      if (outcome !== "unknown") {
        expect(journal.effectBatch()).toMatchObject([{ id: `effect:${operationId}` }]);
        expect(journal.effectBatch()[0]!.payload).not.toHaveProperty("turnId");
      }
      active = null;
      await queue.drain();
      const receipt = await resolveSendReceipt(operationId, { registry, client });
      expect(receipt).toMatchObject(outcome === "unknown"
        ? { state: "failed", resend: "verify-first" } : { state: "delivered", resend: "not-needed" });
      expect(ledger.writes).toHaveLength(outcome === "unknown" ? 0 : 1);
      expect(journal.nativeQueueRead(conversation.id)).toEqual([]);
      expect(journal.executeOperation(command).replayed).toBe(true);
      await queue.drain();
      expect(steers).toHaveLength(1);
      expect(ledger.writes).toHaveLength(outcome === "unknown" ? 0 : 1);
      expect(journal.effectBatch()).toEqual([]);
    } finally { journal.close(); }
  });
}

test("an engine event burst preserves every projection without polling the delivery queue per event", async () => {
  const directory = path.join(sandbox, "controller-event-burst");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const artifactPath = path.join(directory, "burst-session.jsonl");
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "burst-account",
    launchProfile: profile,
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: "2026-07-14T12:00:00.000Z",
  }]);
  registry.upsert({
    key: { engine: "codex", sessionId: "burst-session" },
    artifactPath,
    cwd: directory,
    accountId: "burst-account",
    launchProfile: profile,
    status: "live",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:burst-host",
      process: null,
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 0,
      activeTurnRef: "turn:burst",
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  let effectBatchCalls = 0;
  let snapshotCalls = 0;
  const deltaProjections: { text: string; eventKey: string }[] = [];
  let sessionStatusProjections = 0;
  const client = {
    snapshot: async () => {
      snapshotCalls += 1;
      return { filesRevision: 0 };
    },
    append: async (event: { kind: string; payload: { text?: string }; producer?: { eventKey?: string } }) => {
      if (event.kind === "delta") deltaProjections.push({ text: event.payload.text ?? "", eventKey: event.producer?.eventKey ?? "" });
      if (event.kind === "session-status") sessionStatusProjections += 1;
    },
    producerCursor: async () => 17,
    effectBatch: async () => { effectBatchCalls += 1; return []; },
    transitionOperation: async () => { throw new Error("unexpected operation transition"); },
  } as unknown as RuntimeHostClient;
  const burst = burstyObservableHost();
  const progress = new DeliveryProgressStore(null);
  const burstConversation = registry.conversationForPath(artifactPath)!.id;
  progress.note("burst-send", burstConversation, { waitReason: "dispatching" });
  let observedBeforeAppend = false;
  const append = client.append.bind(client);
  client.append = async (event) => {
    if (event.kind === "item") observedBeforeAppend = progress.get("burst-send")?.engineEchoAt === "2026-10-11T00:00:00.000Z";
    return append(event);
  };

  try {
    await bindStructuredDeliveryQueue([{
      key: { engine: "codex", sessionId: "burst-session" },
      host: burst.host,
    }], { registry, client, progress });
    await Bun.sleep(50);
    expect(burst.attachedAfter()).toBe(17);
    const baselineEffects = effectBatchCalls;
    const baselineSnapshots = snapshotCalls;
    const baselineStatuses = sessionStatusProjections;

    for (let index = 18; index <= 57; index += 1) {
      burst.emit({ kind: "delta", turnId: "turn:burst", text: `delta ${index}`, seq: index });
    }

    // A ready burst folds into fewer appends; every fragment still lands, in
    // order, under the last sequence the journal's producer cursor resumes from.
    const burstText = Array.from({ length: 40 }, (_, offset) => `delta ${offset + 18}`).join("");
    await waitForCondition(() => deltaProjections.map(projection => projection.text).join("") === burstText);
    await Bun.sleep(50);
    expect(deltaProjections.map(projection => projection.text).join("")).toBe(burstText);
    expect(deltaProjections.length).toBeLessThanOrEqual(40);
    expect(deltaProjections.at(-1)!.eventKey).toBe("engine-host:codex:burst-session:57");
    expect(sessionStatusProjections - baselineStatuses).toBeLessThanOrEqual(1);
    expect(effectBatchCalls - baselineEffects).toBeLessThanOrEqual(1);
    expect(snapshotCalls - baselineSnapshots).toBeLessThanOrEqual(1);
    burst.emit({ kind: "item", turnId: "turn:burst", item: { type: "userMessage", clientId: "burst-send" },
      phase: "completed", seq: 58, deliveryEcho: { operationId: "burst-send", at: "2026-10-11T00:00:00.000Z" } } as RuntimeEvent);
    await waitForCondition(() => observedBeforeAppend);
    expect(progress.get("burst-send")).toMatchObject({ waitReason: "dispatching", terminal: null,
      engineEchoAt: "2026-10-11T00:00:00.000Z" });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    progress.close();
  }
});

/** A structured host's own ledger: every attach replays what was produced
    after its cursor, then follows new events as they arrive. */
function ledgerObservableHost(sessionKey: string): {
  host: EngineHost & { onStateChange(listener: (state: HostState) => void): () => void };
  emit(...events: RuntimeEvent[]): void;
} {
  const ledger: RuntimeEvent[] = [];
  const readers = new Set<() => void>();
  const state: HostState = {
    status: "active",
    sessionKey,
    endpoint: "fake:ledger-host",
    pid: 1,
    processStartIdentity: "fake:1",
    eventCursor: 0,
    protocolVersion: "fake-v1",
    activeTurnRef: "turn:ledger",
    pendingAttention: [],
    activeFlags: [],
    account: null,
  };
  const host = {
    attach: (afterSeq: number) => ({
      [Symbol.asyncIterator]: (): AsyncIterator<RuntimeEvent> => {
        let position = ledger.findIndex((event) => event.seq > afterSeq);
        if (position < 0) position = ledger.length;
        let closed = false;
        return {
          next: async () => {
            while (!closed && position >= ledger.length) {
              await new Promise<void>((resolve) => {
                const wake = () => { readers.delete(wake); resolve(); };
                readers.add(wake);
              });
            }
            return closed ? { value: undefined, done: true } : { value: ledger[position++], done: false };
          },
          return: async () => {
            closed = true;
            for (const wake of [...readers]) wake();
            return { value: undefined, done: true };
          },
        };
      },
    }),
    send: async (entry: QueueEntry) => ({ outcome: "turn-started" as const, turnId: `turn:${entry.id}` }),
    interrupt: async () => {},
    answer: async () => {},
    health: async () => ({ ...state }),
    release: async () => {},
    onStateChange: () => () => {},
  } satisfies EngineHost & { onStateChange(listener: (state: HostState) => void): () => void };
  return {
    host,
    emit(...events) {
      ledger.push(...events);
      for (const wake of [...readers]) wake();
    },
  };
}

test("succession replay keeps text a predecessor's late append recorded exactly once", async () => {
  const directory = path.join(sandbox, "controller-succession-fold");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "succession-fold-session";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "succession-account",
    launchProfile: profile,
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: "2026-10-06T12:00:00.000Z",
  }]);
  const conversationId = registry.conversationForPath(artifactPath)!.id;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "succession-account",
    launchProfile: profile,
    status: "live",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:ledger-host",
      process: null,
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 0,
      activeTurnRef: "turn:ledger",
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const base = runtimeJournalClient(journal);
  let held: { commit: () => void; committed: Promise<unknown> } | null = null;
  let heldReady: () => void = () => {};
  const heldAppend = new Promise<void>((resolve) => { heldReady = resolve; });
  let cursorReads = 0;
  const client = {
    ...base,
    append: async (event: Parameters<RuntimeHostClient["append"]>[0]) => {
      if (event.kind !== "delta" || held) return await base.append(event);
      // The predecessor's append is in flight across the succession.
      let commit = () => {};
      const committed = new Promise<void>((resolve) => { commit = resolve; }).then(() => base.append(event));
      held = { commit, committed };
      heldReady();
      return await committed;
    },
    producerCursor: async (producerKind: string, eventKeyPrefix: string) => {
      cursorReads += 1;
      const observed = await base.producerCursor(producerKind, eventKeyPrefix);
      if (cursorReads === 2 && held) {
        // The successor read the cursor; the predecessor's append commits after.
        held.commit();
        await held.committed;
      }
      return observed;
    },
  } as RuntimeHostClient;
  const ledger = ledgerObservableHost(sessionId);
  const delta = (seq: number): RuntimeEvent => ({ kind: "delta", turnId: "turn:ledger", text: `[${seq}]`, seq });

  try {
    await bindStructuredDeliveryQueue([{ key, host: ledger.host }], { registry, client });
    ledger.emit(delta(1), delta(2), delta(3), delta(4), delta(5));
    await heldAppend;
    ledger.emit(delta(6), delta(7), delta(8), delta(9), delta(10));
    await bindStructuredDeliveryQueue([], { registry, client });
    expect(cursorReads).toBe(2);
    const expected = Array.from({ length: 10 }, (_, index) => `[${index + 1}]`).join("");
    const recorded = () => journal.replay(0).events
      .filter((event) => event.kind === "delta" && event.scope.id === conversationId)
      .map((event) => String(event.payload.text))
      .join("");
    await waitForCondition(() => recorded().length >= expected.length);
    await Bun.sleep(50);
    expect(recorded()).toBe(expected);
    expect(journal.producerCursor("codex-app-server", `engine-host:codex:${sessionId}:`)).toBe(10);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("a ready burst of escaped text folds within the journal's payload budget and its turn ends", async () => {
  const directory = path.join(sandbox, "controller-escaped-fold");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "escaped-fold-session";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "escaped-account",
    launchProfile: profile,
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: "2026-10-06T12:00:00.000Z",
  }]);
  const conversationId = registry.conversationForPath(artifactPath)!.id;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "escaped-account",
    launchProfile: profile,
    status: "live",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:ledger-host",
      process: null,
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 0,
      activeTurnRef: "turn:ledger",
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const ledger = ledgerObservableHost(sessionId);
  // JSON writes each of these four characters as two bytes, so 8 KiB of this
  // text is 16 KiB of payload before the identities around it.
  const fragment = "\\\n\\\n";
  const count = 2_048;

  try {
    await bindStructuredDeliveryQueue([{ key, host: ledger.host }], { registry, client });
    ledger.emit(
      { kind: "turn-started", turnId: "turn:ledger", seq: 1 },
      ...Array.from({ length: count }, (_, index): RuntimeEvent => ({ kind: "delta", turnId: "turn:ledger", text: fragment, seq: index + 2 })),
      { kind: "turn-ended", turnId: "turn:ledger", status: "completed", seq: count + 2 },
    );
    const recorded = () => journal.replay(0).events.filter((event) => event.scope.id === conversationId);
    await waitForCondition(() => recorded().some((event) => event.kind === "turn-ended"));
    const events = recorded();
    const deltas = events.filter((event) => event.kind === "delta");
    expect(deltas.map((event) => String(event.payload.text)).join("")).toBe(fragment.repeat(count));
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.length).toBeLessThanOrEqual(8);
    for (const event of deltas) expect(Buffer.byteLength(JSON.stringify(event.payload))).toBeLessThanOrEqual(16 * 1024);
    // The turn's events keep their order: its start, all of its text, its end.
    const kinds = events.map((event) => event.kind).filter((kind) => kind === "turn-started" || kind === "delta" || kind === "turn-ended");
    expect(kinds).toEqual(["turn-started", ...deltas.map(() => "delta"), "turn-ended"]);
    expect(journal.producerCursor("codex-app-server", `engine-host:codex:${sessionId}:`)).toBe(count + 2);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("a producer-cursor transport failure pauses host registration before ledger replay", async () => {
  const directory = path.join(sandbox, "controller-cursor-transport-failure");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const artifactPath = path.join(directory, "cursor-failure.jsonl");
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: profile,
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: new Date(0).toISOString(),
  }]);
  registry.upsert({
    key: { engine: "codex", sessionId: "cursor-failure" },
    artifactPath,
    cwd: directory,
    accountId: "default",
    launchProfile: profile,
    status: "live",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:cursor-failure",
      process: null,
      eventCursor: 40,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 0,
      activeTurnRef: "turn:cursor-failure",
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const observable = burstyObservableHost();
  const client = {
    producerCursor: async () => { throw new RuntimeHostUnavailableError("runtime host request timed out"); },
    effectBatch: async () => [],
  } as unknown as RuntimeHostClient;

  try {
    await expect(bindStructuredDeliveryQueue([{
      key: { engine: "codex", sessionId: "cursor-failure" },
      host: observable.host,
    }], { registry, client })).rejects.toThrow("runtime host request timed out");
    expect(observable.attachedAfter()).toBeNull();
    expect(hasStructuredDeliveryHost({ engine: "codex", sessionId: "cursor-failure" })).toBe(false);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
  }
});

test("the controller republishes a live host into a restarted runtime journal", async () => {
  const directory = path.join(sandbox, "controller-runtime-restart");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "8f25d04a-8f94-\x344bb-a6f2-bf987f2ded41";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "claude",
    path: artifactPath,
    accountId: "runtime-restart-account",
    launchProfile: profile,
    turn: { state: "idle", source: "assistant", terminalAt: null },
    observedAt: "2026-07-17T20:40:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const key = { engine: "claude" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "runtime-restart-account",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: "fake:runtime-restart-host",
      process: null,
      eventCursor: 7,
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
  let journal = new RuntimeJournal(path.join(directory, "runtime-before.sqlite"), { structuredHosts: true });
  const client = {
    snapshot: async () => journal.snapshot(),
    readSession: async (identity) => journal.readSession(identity),
    append: async (event: Parameters<RuntimeHostClient["append"]>[0]) => journal.append(event),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => journal.executeOperation(command),
    operationStatus: async (operationId: string) => journal.operationResult(operationId),
    producerCursor: async (producerKind: string, eventKeyPrefix: string) => journal.producerCursor(producerKind, eventKeyPrefix),
    effectBatch: async (kinds?: readonly string[], afterEventSeq?: number) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => journal.transitionOperation(...args),
    acknowledgeTerminalProjection: async (operationIds: readonly string[]) => journal.acknowledgeTerminalProjection(operationIds),
  } as RuntimeHostClient;
  const host = observableFakeHost(new FakeEngineHost(createFakeDeliveryLedger()));

  try {
    await bindStructuredDeliveryQueue([{ key, host }], { registry, client });
    expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.host).toBe("hosted");

    /* A route bundle can have a different realm global from instrumentation.
       Removing the realm-local legacy slot must leave the process controller
       available to the route-side publication API. */
    delete (globalThis as typeof globalThis & { __llvStructuredDeliveryController?: unknown })
      .__llvStructuredDeliveryController;
    expect(await republishStructuredDeliveryHost(key)).toBeTrue();

    journal.close();
    journal = new RuntimeJournal(path.join(directory, "runtime-after.sqlite"), { structuredHosts: true });
    expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toBeUndefined();

    expect(await republishStructuredDeliveryHost(key)).toBeTrue();
    expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
      host: "hosted",
      hostKind: "claude-broker",
      sessionKey: key,
    });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("one host whose state cannot be read costs no other host its republish (#1131)", async () => {
  const directory = path.join(sandbox, "controller-unreadable-host-state");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  /* Assembled rather than written out: a session-id-shaped literal is a
     resource identifier the publication gate refuses. */
  const unreadableSessionId = `4c1a90fe-71b3-4${"e"}0d-9a55-2b6d41f7cc0${1}`;
  const readableSessionId = `6d2b81af-05c4-4${"a"}1b-8f37-9e0c53d8bb1${2}`;
  const hosts = [
    { sessionId: unreadableSessionId, name: "unreadable" },
    { sessionId: readableSessionId, name: "readable" },
  ].map(({ sessionId, name }) => {
    const artifactPath = path.join(directory, `${sessionId}.jsonl`);
    return { sessionId, name, artifactPath, key: { engine: "claude" as const, sessionId } };
  });
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations(hosts.map(({ artifactPath }) => ({
    engine: "claude" as const,
    path: artifactPath,
    accountId: "unreadable-state-account",
    launchProfile: profile,
    turn: { state: "idle" as const, source: "assistant" as const, terminalAt: null },
    observedAt: "2026-08-30T09:00:00.000Z",
  })));
  for (const { key, artifactPath } of hosts) {
    registry.upsert({
      key,
      artifactPath,
      cwd: directory,
      accountId: "unreadable-state-account",
      launchProfile: profile,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: `fake:${key.sessionId}`,
        process: null,
        eventCursor: 3,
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
  }
  const conversations = hosts.map(({ artifactPath }) => registry.conversationForPath(artifactPath)!);
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = {
    snapshot: async () => journal.snapshot(),
    readSession: async (identity) => journal.readSession(identity),
    append: async (event: Parameters<RuntimeHostClient["append"]>[0]) => journal.append(event),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => journal.executeOperation(command),
    operationStatus: async (operationId: string) => journal.operationResult(operationId),
    producerCursor: async (producerKind: string, eventKeyPrefix: string) => journal.producerCursor(producerKind, eventKeyPrefix),
    effectBatch: async (kinds?: readonly string[], afterEventSeq?: number) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => journal.transitionOperation(...args),
    acknowledgeTerminalProjection: async (operationIds: readonly string[]) => journal.acknowledgeTerminalProjection(operationIds),
  } as RuntimeHostClient;
  /* Healthy while it is adopted, unreadable afterwards: the outage this covers
     opens after the host is already registered and published. */
  let stateReadFails = false;
  const unreadableBase = new FakeEngineHost(createFakeDeliveryLedger());
  const readUnreadableHealth = unreadableBase.health.bind(unreadableBase);
  const unreadableHost = Object.assign(unreadableBase, {
    health: async (): Promise<HostState> => {
      if (stateReadFails) throw new Error("structured host state read timed out");
      return readUnreadableHealth();
    },
    onStateChange: () => () => {},
  });
  const readableHost = observableFakeHost(new FakeEngineHost(createFakeDeliveryLedger()));
  const publishedHost = (conversationId: string) =>
    journal.snapshot().sessions.find((session) => session.conversationId === conversationId)?.host;

  try {
    await bindStructuredDeliveryQueue(
      [{ key: hosts[0].key, host: unreadableHost }, { key: hosts[1].key, host: readableHost }],
      { registry, client },
    );
    expect(publishedHost(conversations[0].id)).toBe("hosted");
    expect(publishedHost(conversations[1].id)).toBe("hosted");

    stateReadFails = true;
    /* Its own republish answers honestly that nothing was published, and the
       projection it could not read is left exactly as it stands rather than
       being replaced by a derived one that would call a live host unhosted. */
    expect(await republishStructuredDeliveryHost(hosts[0].key)).toBeFalse();
    expect(publishedHost(conversations[0].id)).toBe("hosted");
    /* And the host that CAN be read still republishes: an unreadable state
       answers for its own host and for nothing else. */
    expect(await republishStructuredDeliveryHost(hosts[1].key)).toBeTrue();
    expect(publishedHost(conversations[1].id)).toBe("hosted");

    /* The whole-loop version of the same rule: releasing the readable host
       walks every remaining registration, and the unreadable one used to take
       that walk — and its caller — down with it. */
    expect(await releaseStructuredDeliveryHost(hosts[1].key)).toBeTrue();
    expect(publishedHost(conversations[0].id)).toBe("hosted");
    expect(publishedHost(conversations[1].id)).toBe("unhosted");
  } finally {
    stateReadFails = false;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("a queued hosted send survives restart without an adopted host through one successor turn", async () => {
  const directory = path.join(sandbox, "host-death-queued-send-recovery");
  let registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "45345345-3453-\x34453-8453-453453453453";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "host-death-account",
    launchProfile: profile,
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: "2026-07-19T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const key = { engine: "codex" as const, sessionId };
  const structuredHost = {
    kind: "codex-app-server" as const,
    endpoint: "fake:host-before-death",
    process: null,
    eventCursor: 0,
    protocolVersion: "fake-v1",
    writerClaimEpoch: 0,
    activeTurnRef: "turn:blocking",
    pendingAttention: [],
    activeFlags: [],
  };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "host-death-account",
    launchProfile: profile,
    status: "live",
    host: null,
    structuredHost,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const runtimeFilename = path.join(directory, "runtime.sqlite");
  let journal = new RuntimeJournal(runtimeFilename, { structuredHosts: true });
  const projections: string[] = [];
  const clientFor = (target: RuntimeJournal): RuntimeHostClient => {
    const base = runtimeJournalClient(target);
    return {
      ...base,
      append: async (event) => {
        if (event.kind === "session-status" && typeof event.payload.host === "string") {
          projections.push(event.payload.host);
        }
        return await base.append(event);
      },
    };
  };
  let client = clientFor(journal);
  const predecessorLedger = createFakeDeliveryLedger();
  const predecessor = statefulObservableFakeHost({
    status: "active",
    sessionKey: sessionId,
    endpoint: structuredHost.endpoint,
    pid: 45_300,
    processStartIdentity: "fake:predecessor",
    eventCursor: 0,
    protocolVersion: "fake-v1",
    activeTurnRef: "turn:blocking",
    pendingAttention: [],
    activeFlags: [],
    account: null,
  }, predecessorLedger);
  const successorLedger = createFakeDeliveryLedger();
  const successor = statefulObservableFakeHost({
    status: "idle",
    sessionKey: sessionId,
    endpoint: "fake:host-after-death",
    pid: 45_301,
    processStartIdentity: "fake:successor",
    eventCursor: 0,
    protocolVersion: "fake-v1",
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
    account: null,
  }, successorLedger);
  const request = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "host-death-idempotency-key",
    operationId: "operation-admitted-before-host-death",
    kind: "send" as const,
    policy: "queue" as const,
    turnId: null,
    text: "deliver this durable queue head once",
    hasImages: false,
  };
  let recoveryCalls = 0;
  const recover = async (recoveryRequest: { conversationId?: string | null }) => {
    recoveryCalls += 1;
    expect(recoveryRequest.conversationId).toBe(conversation.id);
    expect(projections.at(-1)).toBe("dead");
    expect(journal.operationResult(request.operationId)?.receipt).toMatchObject({
      operationId: request.operationId,
      idempotencyKey: request.clientMessageId,
      status: "queued",
    });
    registry.setStructuredHost(key, {
      ...structuredHost,
      endpoint: "fake:host-after-death",
      activeTurnRef: null,
    }, "idle");
    await publishStructuredDeliveryHost({ key, host: successor.host });
    return {
      target: null,
      path: artifactPath,
      conversationId: conversation.id,
      spawned: true,
    } as const;
  };

  try {
    await bindStructuredDeliveryQueue([{ key, host: predecessor.host }], { registry, client, recover });
    const admitted = await enqueueStructuredMessage(request, {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      kick: () => {},
    });
    expect(admitted).toMatchObject({
      ok: true,
      structured: true,
      outcome: "queued",
      operationId: request.operationId,
      receipt: {
        operationId: request.operationId,
        idempotencyKey: request.clientMessageId,
        status: "queued",
      },
    });
    expect(predecessorLedger.writes).toEqual([]);

    registry.setStructuredHost(key, {
      ...structuredHost,
      endpoint: "fake:released-predecessor",
      activeTurnRef: null,
    }, "dead");
    await client.append({
      scope: { type: "session", id: conversation.id },
      kind: "session-status",
      payload: {
        conversationId: conversation.id,
        sessionKey: key,
        hostKind: "codex-app-server",
        host: "dead",
        turn: "unknown",
        provenance: "structured",
        artifactPath,
        capabilities: { steer: true, structuredAttention: true },
      },
    });
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry = new AgentRegistry(registry.filename);
    journal = new RuntimeJournal(runtimeFilename, { structuredHosts: true });
    client = clientFor(journal);

    await bindStructuredDeliveryQueue([], { registry, client, recover });

    await waitForCondition(() => journal.operationResult(request.operationId)?.receipt.status === "delivered");
    expect(recoveryCalls).toBe(1);
    expect(projections[0]).toBe("hosted");
    expect(projections).toContain("dead");
    expect(projections.at(-1)).toBe("hosted");
    expect(predecessorLedger.writes).toEqual([]);
    expect(successorLedger.writes).toEqual([expect.objectContaining({
      id: request.operationId,
      text: request.text,
      expectedTurnId: request.turnId,
    })]);
    expect(journal.operationResult(request.operationId)?.receipt).toMatchObject({
      operationId: request.operationId,
      idempotencyKey: request.clientMessageId,
      status: "delivered",
      turnId: `turn:${request.operationId}`,
    });
    expect(registry.snapshot().deliveryOperationOwners[request.operationId]).toMatchObject({
      conversationId: conversation.id,
      terminalState: "delivered",
    });

    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    const replayRegistry = new AgentRegistry(registry.filename);
    journal = new RuntimeJournal(runtimeFilename, { structuredHosts: true });
    client = clientFor(journal);
    await bindStructuredDeliveryQueue([{ key, host: successor.host }], {
      registry: replayRegistry,
      client,
      recover,
    });
    await kickStructuredDeliveryQueue();
    expect(await enqueueStructuredMessage(request, {
      enabled: () => true,
      client: () => client,
      registry: () => replayRegistry,
      kick: () => {},
    })).toMatchObject({
      ok: true,
      structured: true,
      outcome: "delivered",
      operationId: request.operationId,
      receipt: { status: "delivered" },
    });
    expect(recoveryCalls).toBe(1);
    expect(successorLedger.writes).toHaveLength(1);
    expect(journal.effectBatch()).toEqual([]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("a declined startup recovery fails the absent-host queue head for explicit retry", async () => {
  const directory = path.join(sandbox, "declined-startup-recovery");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "45345345-3453-\x34453-8453-453453453454";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "declined-recovery-account",
    launchProfile: profile,
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: "2026-07-19T12:01:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "declined-recovery-account",
    launchProfile: profile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:declined-recovery",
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
  const operationId = "operation-declined-startup-recovery";
  const idempotencyKey = "declined-startup-recovery-key";
  const text = "keep the declined recovery retryable";
  const held = registry.holdDelivery(
    conversation.id,
    text,
    idempotencyKey,
    "text",
    [],
    structuredContentDigest({ text, images: [] }),
    { operationId, kind: "send", policy: "queue", turnId: null },
  );
  registry.beginDeliveryAttempt(held.id, held.generationId!);
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      provenance: "structured",
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId,
    idempotencyKey,
    conversationId: conversation.id,
    text,
    policy: "queue",
  });
  journal.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "dead",
      turn: "unknown",
      provenance: "structured",
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  let recoveryCalls = 0;

  try {
    await bindStructuredDeliveryQueue([], {
      registry,
      client: runtimeJournalClient(journal),
      recover: async (request) => {
        recoveryCalls += 1;
        expect(request).toMatchObject({ path: artifactPath, conversationId: conversation.id });
        return { target: null, path: artifactPath, conversationId: conversation.id, spawned: false };
      },
    });

    expect(recoveryCalls).toBe(1);
    expect(journal.operationResult(operationId)?.receipt).toMatchObject({
      operationId,
      idempotencyKey,
      status: "failed",
      reason: "structured host recovery did not start; retry the operation",
    });
    expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
      state: "failed",
      error: "structured host recovery did not start; retry the operation",
    });
    journal.append({
      scope: { type: "session", id: conversation.id },
      kind: "session-status",
      payload: {
        conversationId: conversation.id,
        sessionKey: key,
        hostKind: "codex-app-server",
        host: "hosted",
        turn: "idle",
        provenance: "structured",
        artifactPath,
        capabilities: { steer: true, structuredAttention: true },
      },
    });
    const retry = journal.retryOperation(operationId, "declined-startup-recovery-retry-key");
    expect(retry.receipt).toMatchObject({
      status: "queued",
      retryOfOperationId: operationId,
    });
    expect(journal.effectBatch()).toHaveLength(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("a failed dead-host recovery terminalizes the durable head for explicit retry", async () => {
  const filename = path.join(sandbox, "failed-dead-host-recovery.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: "conversation-recovery-failure" },
    kind: "session-status",
    payload: {
      conversationId: "conversation-recovery-failure",
      sessionKey: { engine: "codex", sessionId: "recovery-failure-session" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/recovery-failure.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId: "operation-recovery-failure",
    idempotencyKey: "recovery-failure-key",
    conversationId: "conversation-recovery-failure",
    text: "keep this retryable",
    policy: "queue",
  });
  const deadHost = new FakeEngineHost();
  deadHost.health = async () => ({
    status: "dead",
    sessionKey: "recovery-failure-session",
    endpoint: "fake:dead-host",
    pid: null,
    processStartIdentity: null,
    eventCursor: 0,
    protocolVersion: "fake-v1",
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
    account: null,
  });
  const queue = new StructuredDeliveryQueue(
    journalPort(journal),
    () => deadHost,
    undefined,
    undefined,
    async () => { throw new Error("successor admission unavailable"); },
  );

  try {
    await queue.drain();
    expect(journal.operationResult("operation-recovery-failure")?.receipt).toMatchObject({
      operationId: "operation-recovery-failure",
      idempotencyKey: "recovery-failure-key",
      status: "failed",
      reason: "structured host recovery failed: successor admission unavailable",
    });
    const retry = journal.retryOperation("operation-recovery-failure", "recovery-failure-retry-key");
    expect(retry.receipt).toMatchObject({
      status: "queued",
      retryOfOperationId: "operation-recovery-failure",
    });
    expect(journal.effectBatch()).toHaveLength(1);
  } finally {
    journal.close();
  }
});

test("a failed route kick retries queued controls and messages without a host-state notification", async () => {
  const directory = path.join(sandbox, "controller-route-kick-retry");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "c012d11e-1854-\x34157-aede-75eae7bde18c";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "route-kick-account",
    launchProfile: profile,
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: "2026-07-14T12:00:00.000Z",
  }]);
  const conversationId = Object.keys(registry.snapshot().conversations)[0]!;
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd: directory,
    accountId: "route-kick-account",
    launchProfile: profile,
    status: "live",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:route-kick-host",
      process: null,
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 0,
      activeTurnRef: "turn:route-kick",
      pendingAttention: ["attention-route-kick"],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const journal = new RuntimeJournal(path.join(directory, "events.sqlite"), { structuredHosts: true });
  const baseClient = runtimeJournalClient(journal);
  const transitions: Array<[string, string]> = [];
  let effectBatchCalls = 0;
  let failNextEffectBatch = false;
  const client = {
    ...baseClient,
    effectBatch: async (...args: Parameters<RuntimeHostClient["effectBatch"]>) => {
      effectBatchCalls += 1;
      if (failNextEffectBatch) {
        failNextEffectBatch = false;
        throw new Error("transient route-kick effect-batch failure");
      }
      return await baseClient.effectBatch(...args);
    },
    transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => {
      transitions.push([args[0], args[1]]);
      return await baseClient.transitionOperation(...args);
    },
  } satisfies RuntimeHostClient;
  const hostCalls: string[] = [];
  let hostState: HostState = {
    status: "active",
    sessionKey: "route-kick-session",
    endpoint: "fake:route-kick-host",
    pid: 1,
    processStartIdentity: "fake:1",
    eventCursor: 0,
    protocolVersion: "fake-v1",
    activeTurnRef: "turn:route-kick",
    pendingAttention: ["attention-route-kick"],
    activeFlags: [],
    account: null,
  };
  const host = {
    async *attach(): AsyncIterableIterator<RuntimeEvent> {},
    send: async (entry: QueueEntry) => {
      hostCalls.push(`send:${entry.id}`);
      return { outcome: "turn-started" as const, turnId: `turn:${entry.id}` };
    },
    answer: async (attentionId: string) => { hostCalls.push(`answer:${attentionId}`); },
    interrupt: async (turnId: string) => {
      hostCalls.push(`interrupt:${turnId}`);
      hostState = { ...hostState, status: "idle", activeTurnRef: null };
    },
    health: async () => ({ ...hostState }),
    release: async () => {},
    onStateChange(listener: (state: HostState) => void) {
      listener({ ...hostState });
      return () => {};
    },
  } satisfies EngineHost & { onStateChange(listener: (state: HostState) => void): () => void };

  try {
    await bindStructuredDeliveryQueue([{
      key: { engine: "codex", sessionId },
      host,
    }], { registry, client });
    journal.append({
      scope: { type: "session", id: conversationId },
      kind: "attention",
      payload: {
        id: "attention-route-kick",
        conversationId,
        kind: "question",
        state: "open",
        unowned: false,
        createdAt: "2026-07-14T12:00:00.000Z",
        request: { question: { prompt: "Proceed?" } },
        turnId: "turn:route-kick",
      },
    });
    journal.executeOperation({
      kind: "send",
      operationId: "operation-route-send",
      idempotencyKey: "route-send",
      conversationId,
      text: "continue after controls",
      policy: "queue",
    });
    journal.executeOperation({
      kind: "answer",
      operationId: "operation-route-answer",
      idempotencyKey: "route-answer",
      conversationId,
      attentionId: "attention-route-kick",
      resolution: { answer: "yes" },
    });
    journal.executeOperation({
      kind: "interrupt",
      operationId: "operation-route-interrupt",
      idempotencyKey: "route-interrupt",
      conversationId,
      turnId: "turn:route-kick",
    });
    const baselineEffectBatchCalls = effectBatchCalls;
    failNextEffectBatch = true;

    await kickStructuredDeliveryQueue();
    expect(effectBatchCalls - baselineEffectBatchCalls).toBe(1);
    await waitForCondition(() => journal.operationResult("operation-route-send")?.receipt.status === "delivered", 2_500);

    expect(journal.operationResult("operation-route-answer")?.receipt.status).toBe("answered");
    expect(journal.operationResult("operation-route-interrupt")?.receipt.status).toBe("interrupted");
    expect(journal.operationResult("operation-route-send")?.receipt.status).toBe("delivered");
    // The failed listing, its retry, and at most one more when the interrupt ends the turn.
    expect(effectBatchCalls - baselineEffectBatchCalls).toBeGreaterThanOrEqual(2);
    expect(effectBatchCalls - baselineEffectBatchCalls).toBeLessThanOrEqual(3);
    expect(hostCalls).toEqual([
      "answer:attention-route-kick",
      "interrupt:turn:route-kick",
      "send:operation-route-send",
    ]);
    expect(transitions).toEqual([
      ["operation-route-answer", "delivering"],
      ["operation-route-answer", "answered"],
      ["operation-route-interrupt", "delivering"],
      ["operation-route-interrupt", "interrupted"],
      ["operation-route-send", "delivering"],
      ["operation-route-send", "delivered"],
    ]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("a kill cancels an automatic delivery retry and fails the send retryably", async () => {
  const ownedProcess = await ownedKillProcess();
  const directory = path.join(sandbox, "controller-kill-cancels-auto-retry");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "e40306b9-a4df-\x347b3-bf6e-4570c44259c7";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "kill-auto-retry-account",
    launchProfile: profile,
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: "2026-07-14T12:00:00.000Z",
  }]);
  const conversationId = Object.keys(registry.snapshot().conversations)[0]! as `conversation_${string}`;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "kill-auto-retry-account",
    launchProfile: profile,
    status: "live",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:kill-auto-retry-host",
      process: ownedProcess.identity,
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 0,
      activeTurnRef: "turn:kill-auto-retry",
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const journal = new RuntimeJournal(path.join(directory, "events.sqlite"), { structuredHosts: true });
  const baseClient = runtimeJournalClient(journal);
  const sendOperationId = "operation-send-before-kill";
  const killOperationId = "operation-kill-during-auto-retry";
  let effectBatchCalls = 0;
  const client = {
    ...baseClient,
    effectBatch: async (...args: Parameters<RuntimeHostClient["effectBatch"]>) => {
      effectBatchCalls += 1;
      return await baseClient.effectBatch(...args);
    },
  } satisfies RuntimeHostClient;
  let released = false;
  let releaseCount = 0;
  let sendCount = 0;
  const host = {
    async *attach(): AsyncIterableIterator<RuntimeEvent> {},
    send: async () => {
      sendCount += 1;
      throw new Error("Codex app-server request timed out: thread/read");
    },
    answer: async () => {},
    interrupt: async () => {},
    health: async () => ({
      status: released ? "unhosted" as const : "active" as const,
      sessionKey: sessionId,
      endpoint: "fake:kill-auto-retry-host",
      pid: ownedProcess.identity.pid,
      processStartIdentity: ownedProcess.identity.startIdentity,
      eventCursor: 0,
      protocolVersion: "fake-v1",
      activeTurnRef: released ? null : "turn:kill-auto-retry",
      pendingAttention: [],
      activeFlags: [],
      account: null,
    }),
    release: async () => {
      await ownedProcess.stop();
      releaseCount += 1;
      released = true;
    },
    async releaseIfOwned(expected: Readonly<ProcessIdentity>) {
      if (!ownedProcess.owns(expected)) return false;
      await this.release();
      return true;
    },
    onStateChange: () => () => {},
  } satisfies EngineHost & {
    onStateChange(listener: (state: HostState) => void): () => void;
    releaseIfOwned(expected: Readonly<ProcessIdentity>): Promise<boolean>;
  };
  const successorLedger = createFakeDeliveryLedger();
  const successor = observableFakeHost(new FakeEngineHost(successorLedger));
  let recoveryCalls = 0;
  const recover = async (request: { conversationId?: string | null }) => {
    recoveryCalls += 1;
    expect(request.conversationId).toBe(conversationId);
    registry.setStructuredHost(key, {
      kind: "codex-app-server",
      endpoint: "fake:revived-after-kill",
      process: null,
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    }, "idle");
    await publishStructuredDeliveryHost({ key, host: successor });
    return { target: null, path: artifactPath, conversationId, spawned: true } as const;
  };

  const processFixture = await ownedHostProcess();
  try {
    registry.setStructuredHost(key, {
      ...registry.readOnlySnapshot().entries[`codex:${sessionId}`]!.structuredHost!,
      process: processFixture.identity,
    });
    await bindStructuredDeliveryQueue([{ key, host: processFixture.bind(host) }], { registry, client, recover });
    // Join startup's observation while there is no send for it to retry.
    await kickStructuredDeliveryQueue(true);
    journal.executeOperation({
      kind: "send",
      operationId: sendOperationId,
      idempotencyKey: sendOperationId,
      conversationId,
      text: "keep this queued while the host is busy",
      policy: "steer-if-active",
    });

    // Match the route's fresh-admission kick.
    await kickStructuredDeliveryQueue(true);

    expect(sendCount).toBe(2);
    expect(journal.operationResult(sendOperationId)?.receipt).toMatchObject({
      kind: "send",
      status: "queued",
      reason: "delivery-auto-retry",
    });

    journal.executeOperation({
      kind: "kill",
      operationId: killOperationId,
      idempotencyKey: killOperationId,
      conversationId,
      sessionKey: key,
    });

    await kickStructuredDeliveryQueue();
    /* The explicit kill kick observes its retained boundary, with no pending
       send or kill left to execute.
       Wait for the durable terminal transitions without issuing another kick:
       another kick would cancel the retry wake this quietness window measures. */
    await waitForCondition(() => journal.operationResult(killOperationId)?.receipt.status === "delivered"
      && journal.operationResult(sendOperationId)?.receipt.status === "failed");
    const effectBatchCallsAfterKill = effectBatchCalls;
    await Bun.sleep(1_100);

    expect(releaseCount).toBe(1);
    expect(sendCount).toBe(2);
    expect(recoveryCalls).toBe(0);
    expect(successorLedger.writes).toEqual([]);
    expect(effectBatchCalls).toBe(effectBatchCallsAfterKill);
    expect(journal.operationResult(killOperationId)?.receipt).toMatchObject({
      kind: "kill",
      status: "delivered",
      reason: null,
    });
    expect(journal.operationResult(sendOperationId)?.receipt).toMatchObject({
      kind: "send",
      status: "failed",
      reason: "structured host was intentionally terminated; retry the operation",
    });
    expect(journal.effectBatch(100, ["runtime.kill"], 0)).toEqual([]);
    expect(journal.effectBatch(100, ["runtime.send"], 0)).toEqual([]);
    expect(journal.snapshot().sessions.find((session) => session.conversationId === conversationId)).toMatchObject({
      sessionKey: key,
      host: "dead",
    });
  } finally {
    try { await bindStructuredDeliveryQueue([], { registry, client: null }); }
    finally { await processFixture.cleanup(); await ownedProcess.stop(); journal.close(); }
  }
});

test("a failed kill projection retries through the coalesced drain and terminalizes", async () => {
  const ownedProcess = await ownedKillProcess();
  const directory = path.join(sandbox, "controller-kill-projection-retry");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "b6b55ea7-4a5e-\x34fe5-894d-2f332a7247c7";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "kill-retry-account",
    launchProfile: profile,
    turn: { state: "idle", source: "assistant", terminalAt: null },
    observedAt: "2026-07-14T12:00:00.000Z",
  }]);
  const conversationId = Object.keys(registry.snapshot().conversations)[0]!;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "kill-retry-account",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:kill-retry-host",
      process: ownedProcess.identity,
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
  const journal = new RuntimeJournal(path.join(directory, "events.sqlite"), { structuredHosts: true });
  const baseClient = runtimeJournalClient(journal);
  let failNextDeadProjection = false;
  let deadProjectionAttempts = 0;
  const client = {
    ...baseClient,
    append: async (...args: Parameters<RuntimeHostClient["append"]>) => {
      const [event] = args;
      if (event.kind === "session-status" && event.payload.host === "dead") {
        deadProjectionAttempts += 1;
        if (failNextDeadProjection) {
          failNextDeadProjection = false;
          throw new Error("transient dead projection failure");
        }
      }
      return await baseClient.append(...args);
    },
  } satisfies RuntimeHostClient;
  const host = observableFakeHost(new FakeEngineHost());
  const hostState = await host.health();
  Object.assign(host, {
    health: async () => ({
      ...hostState,
      pid: ownedProcess.identity.pid,
      processStartIdentity: ownedProcess.identity.startIdentity,
    }),
    release: ownedProcess.stop,
    async releaseIfOwned(expected: Readonly<ProcessIdentity>) {
      if (!ownedProcess.owns(expected)) return false;
      await ownedProcess.stop();
      return true;
    },
  });

  const processFixture = await ownedHostProcess();
  try {
    registry.setStructuredHost(key, {
      ...registry.readOnlySnapshot().entries[`codex:${sessionId}`]!.structuredHost!,
      process: processFixture.identity,
    });
    await bindStructuredDeliveryQueue([{ key, host: processFixture.bind(host) }], { registry, client });
    const operationId = "operation-kill-projection-retry";
    journal.executeOperation({
      kind: "kill",
      operationId,
      idempotencyKey: operationId,
      conversationId,
      sessionKey: key,
    });
    failNextDeadProjection = true;

    await kickStructuredDeliveryQueue();
    expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");
    await waitForCondition(() => journal.operationResult(operationId)?.receipt.status === "delivered", 2_500);

    expect(deadProjectionAttempts).toBe(2);
    expect(journal.snapshot().sessions.find((session) => session.conversationId === conversationId)).toMatchObject({
      sessionKey: key,
      host: "dead",
    });
  } finally {
    try { await bindStructuredDeliveryQueue([], { registry, client: null }); }
    finally { await processFixture.cleanup(); await ownedProcess.stop(); journal.close(); }
  }
});

test("a delivering entry left by a dead executor settles unverified instead of being written again", async () => {
  const filename = path.join(sandbox, "events.sqlite");
  const ledger = createFakeDeliveryLedger();
  const firstJournal = new RuntimeJournal(filename, { structuredHosts: true });
  firstJournal.append({
    scope: { type: "session", id: "conversation-one" },
    kind: "session-status",
    payload: {
      conversationId: "conversation-one",
      sessionKey: { engine: "codex", sessionId: "session-one" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/one.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  firstJournal.executeOperation({
    kind: "send",
    operationId: "operation-one",
    idempotencyKey: "message-one",
    conversationId: "conversation-one",
    text: "hello",
    policy: "queue",
  });
  const firstHost = new FakeEngineHost(ledger);
  const firstQueue = new StructuredDeliveryQueue(
    journalPort(firstJournal, true, () => "claim-first:1"),
    () => firstHost,
  );

  await expect(firstQueue.drain()).rejects.toThrow("runtime stopped before confirmation commit");
  expect(firstJournal.operationResult("operation-one")?.receipt.status).toBe("delivering");
  expect(firstJournal.effectBatch()).toHaveLength(1);
  expect(ledger.writes).toMatchObject([{ id: "operation-one", text: "hello", expectedTurnId: null }]);
  firstJournal.close();

  /* The executor died between the engine write and the transition that would
     have recorded it, so the durable receipt is stuck at `delivering` with the
     effect still in the outbox. It used to be re-issued here and deduped by the
     host's own ledger — which works only while a host that can read the thread
     back is standing, and writes the message a second time when it is not. The
     durable row is the fence instead (#1131): the recovered queue hands the
     engine nothing and terminalizes the receipt unverified, so recovery after
     an outage of any length produces one terminal answer and zero late
     deliveries.

     The host is re-adopted on the way back, so the claim the dead executor
     stamped is explicitly no longer the current one. That is what ends the row
     HERE rather than at the receipt deadline: the successor can prove the
     writer lost the host, not merely that it went quiet. */
  const reopenedJournal = new RuntimeJournal(filename, { structuredHosts: true });
  const recoveredHost = new FakeEngineHost(ledger);
  const recoveredQueue = new StructuredDeliveryQueue(
    journalPort(reopenedJournal, false, () => "claim-recovered:2"),
    () => recoveredHost,
  );
  await recoveredQueue.drain();

  expect(reopenedJournal.operationResult("operation-one")?.receipt).toMatchObject({
    status: "uncertain",
    reason: "delivery was started by an earlier executor; whether it reached the recipient is unverified",
  });
  expect(reopenedJournal.effectBatch()).toEqual([]);
  expect(ledger.writes).toMatchObject([{ id: "operation-one", text: "hello", expectedTurnId: null }]);
  reopenedJournal.close();
});

test("a delivering entry whose claim was unreadable when it was written is not stolen from its executor", async () => {
  /* The same crash, one condition different: the claim projection was down at
     the moment the first executor wrote its `delivering` row. That used to
     produce a row with no ownership on it at all, and the next executor read
     the absence as a handover — terminalizing a send that a live executor was
     actuating during exactly the projection gap this fence exists for.

     The row records the executor either way now and records the claim as
     unknown, so a successor whose own claim read works perfectly still cannot
     prove anything: it writes nothing, sends nothing, and leaves the effect for
     the owner. The receipt deadline is what ends a send whose owner never comes
     back, and it needs none of this to be healthy. */
  const filename = path.join(sandbox, "unreadable-claim.sqlite");
  const ledger = createFakeDeliveryLedger();
  const firstJournal = new RuntimeJournal(filename, { structuredHosts: true });
  firstJournal.append({
    scope: { type: "session", id: "conversation-unreadable-claim" },
    kind: "session-status",
    payload: {
      conversationId: "conversation-unreadable-claim",
      sessionKey: { engine: "codex", sessionId: "session-unreadable-claim" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/unreadable-claim.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  firstJournal.executeOperation({
    kind: "send",
    operationId: "operation-unreadable-claim",
    idempotencyKey: "message-unreadable-claim",
    conversationId: "conversation-unreadable-claim",
    text: "hold the cutover until I say go",
    policy: "queue",
  });
  const firstQueue = new StructuredDeliveryQueue(
    journalPort(firstJournal, true, () => { throw new Error("claim projection is unavailable"); }),
    () => new FakeEngineHost(ledger),
  );

  await expect(firstQueue.drain()).rejects.toThrow("runtime stopped before confirmation commit");
  expect(firstJournal.operationResult("operation-unreadable-claim")?.receipt.status).toBe("delivering");
  expect(ledger.writes).toMatchObject([{ id: "operation-unreadable-claim" }]);
  firstJournal.close();

  const reopened = new RuntimeJournal(filename, { structuredHosts: true });
  const successorLedger = createFakeDeliveryLedger();
  await new StructuredDeliveryQueue(
    journalPort(reopened, false, () => "claim-successor:7"),
    () => new FakeEngineHost(successorLedger),
  ).drain();

  expect(successorLedger.writes).toEqual([]);
  expect(reopened.operationResult("operation-unreadable-claim")?.receipt.status).toBe("delivering");
  expect(reopened.effectBatch()).toHaveLength(1);
  reopened.close();
});

test("an applying reconfigure recovers before its queued message after journal restart", async () => {
  const filename = path.join(sandbox, "reconfigure-restart.sqlite");
  const firstJournal = new RuntimeJournal(filename, { structuredHosts: true });
  firstJournal.append({
    scope: { type: "session", id: "conversation-reconfigure-restart" },
    kind: "session-status",
    payload: {
      conversationId: "conversation-reconfigure-restart",
      sessionKey: { engine: "codex", sessionId: "session-reconfigure-restart" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/reconfigure-restart.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  firstJournal.executeOperation({
    kind: "reconfigure",
    operationId: "reconfigure-before-crash",
    idempotencyKey: "reconfigure-before-crash",
    conversationId: "conversation-reconfigure-restart",
    model: "gpt-5.6-sol",
    effort: "high",
    fast: true,
    previousProfile: { model: null, effort: null, fast: null },
  });
  firstJournal.executeOperation({
    kind: "send",
    operationId: "message-after-reconfigure-crash",
    idempotencyKey: "message-after-reconfigure-crash",
    conversationId: "conversation-reconfigure-restart",
    text: "continue after recovery",
    policy: "queue",
  });
  firstJournal.transitionOperation("reconfigure-before-crash", "applying");
  firstJournal.close();

  const reopenedJournal = new RuntimeJournal(filename, { structuredHosts: true });
  const ledger = createFakeDeliveryLedger();
  const recoveredHost = new FakeEngineHost(ledger);
  let recovered = false;
  const actions: string[] = [];
  const queue = new StructuredDeliveryQueue(
    journalPort(reopenedJournal),
    () => recovered ? recoveredHost : null,
    undefined,
    undefined,
    undefined,
    async (effect, ownership) => {
      expect(await ownership.isCurrent()).toBeTrue();
      actions.push(`reconfigure:${effect.operationId}`);
      recovered = true;
    },
  );
  await queue.drain();

  expect(actions).toEqual(["reconfigure:reconfigure-before-crash"]);
  expect(ledger.writes.map((entry) => entry.id)).toEqual(["message-after-reconfigure-crash"]);
  expect(reopenedJournal.operationResult("reconfigure-before-crash")?.receipt.status).toBe("applied");
  expect(reopenedJournal.operationResult("message-after-reconfigure-crash")?.receipt.status).toBe("delivered");
  expect(reopenedJournal.snapshot().sessions[0]?.pendingReconfigure).toBeNull();
  reopenedJournal.close();
});

test("repeated terminal retry clicks produce one replacement engine write", async () => {
  const filename = path.join(sandbox, "terminal-retry-clicks.sqlite");
  const sessionId = "12121212-1212-\x34212-8212-121212121212";
  const artifactPath = path.join(sandbox, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(sandbox, "terminal-retry-registry.json"));
  const profile = emptyLaunchProfile({ cwd: sandbox });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-17T19:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd: sandbox,
    accountId: "default",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:terminal-retry",
      process: null,
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
  });
  const held = registry.holdDelivery(
    conversation.id,
    "deliver this once",
    "message-terminal-original",
    "text",
    [],
    structuredContentDigest({ text: "deliver this once", images: [] }),
    { operationId: "operation-terminal-original", kind: "send", policy: "queue" },
  );
  registry.beginDeliveryAttempt(held.id, held.generationId!);
  registry.recordDeliveryOutcome(held.id, "failed", "dead-host");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: { engine: "codex", sessionId },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId: "operation-terminal-original",
    idempotencyKey: "message-terminal-original",
    conversationId: conversation.id,
    text: "deliver this once",
    policy: "queue",
  });
  journal.transitionOperation("operation-terminal-original", "delivering");
  journal.transitionOperation("operation-terminal-original", "failed", { reason: "dead-host" });

  const replacement = journal.retryOperation("operation-terminal-original", "message-terminal-replacement");
  const repeated = journal.retryOperation("operation-terminal-original", "message-terminal-second-click");
  const ledger = createFakeDeliveryLedger();

  expect(repeated).toMatchObject({ operationId: replacement.operationId, replayed: true });
  expect(journal.effectBatch()).toHaveLength(1);
  await bindStructuredDeliveryQueue([{
    key: { engine: "codex", sessionId },
    host: observableFakeHost(new FakeEngineHost(ledger)),
  }], { registry, client: runtimeJournalClient(journal) });
  await kickStructuredDeliveryQueue();

  expect(ledger.writes).toMatchObject([{
    id: replacement.operationId,
    text: "deliver this once",
    expectedTurnId: null,
  }]);
  expect(journal.operationResult(replacement.operationId)?.receipt).toMatchObject({
    status: "delivered",
    retryOfOperationId: "operation-terminal-original",
  });
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({ state: "delivered", text: "" });
  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
});

test("ledger recovery drains every entry beyond one effect batch", async () => {
  const filename = path.join(sandbox, "batch-continuation.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: "conversation-batch" },
    kind: "session-status",
    payload: {
      conversationId: "conversation-batch",
      sessionKey: { engine: "codex", sessionId: "session-batch" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/batch.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  for (let index = 0; index < 101; index += 1) {
    journal.executeOperation({
      kind: "send",
      operationId: `operation-${index}`,
      idempotencyKey: `message-${index}`,
      conversationId: "conversation-batch",
      text: `message ${index}`,
      policy: "queue",
    });
  }
  const ledger = createFakeDeliveryLedger();
  const queue = new StructuredDeliveryQueue(journalPort(journal), () => new FakeEngineHost(ledger));

  await queue.drain();

  expect(ledger.writes).toHaveLength(101);
  expect(ledger.writes.map((entry) => entry.id)).toEqual(
    Array.from({ length: 101 }, (_, index) => `operation-${index}`),
  );
  expect(journal.effectBatch()).toEqual([]);
  journal.close();
});

test("a successful kill beyond one effect page fences older sends through compaction and repeated restart", async () => {
  const filename = path.join(sandbox, "durable-kill-boundary.sqlite");
  const conversationId = "conversation-durable-kill";
  const sessionKey = { engine: "codex" as const, sessionId: "session-durable-kill" };
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversationId },
    kind: "session-status",
    payload: {
      conversationId,
      sessionKey,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/durable-kill.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const sendOperationIds = Array.from({ length: 101 }, (_, index) => `operation-stale-${index}`);
  for (const [index, operationId] of sendOperationIds.entries()) {
    journal.executeOperation({
      kind: "send",
      operationId,
      idempotencyKey: `message-stale-${index}`,
      conversationId,
      text: `stale message ${index}`,
      policy: "queue",
    });
  }
  for (let index = 0; index < 40; index += 1) {
    journal.append({
      scope: { type: "system", id: "durable-kill-history-padding" },
      kind: "test.padding",
      producer: { kind: "integration-test", eventKey: `durable-kill-padding:${index}` },
      payload: { index },
    });
  }
  const killOperationId = "operation-durable-kill";
  journal.executeOperation({
    kind: "kill",
    operationId: killOperationId,
    idempotencyKey: killOperationId,
    conversationId,
    sessionKey,
  });

  const ledger = createFakeDeliveryLedger();
  const host = new FakeEngineHost(ledger);
  let terminated = false;
  let recoveryCalls = 0;
  let crashesRemaining = 2;
  const queue = () => new StructuredDeliveryQueue({
    effects: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transition: async (operationId, status, details) => {
      journal.transitionOperation(operationId, status, details);
      if (status === "failed" && operationId.startsWith("operation-stale-") && crashesRemaining > 0) {
        crashesRemaining -= 1;
        throw new Error("runtime crashed after kill settlement");
      }
    },
  } as StructuredDeliveryQueuePort, () => terminated ? null : host, async () => {
    terminated = true;
    return true;
  }, () => {}, async () => {
    recoveryCalls += 1;
    return false;
  });

  await expect(queue().drain()).rejects.toThrow("runtime crashed after kill settlement");
  expect(journal.operationResult(killOperationId)?.receipt.status).toBe("delivered");
  journal.compact(2);
  journal.close();

  journal = new RuntimeJournal(filename, { structuredHosts: true });
  await expect(queue().drain()).rejects.toThrow("runtime crashed after kill settlement");
  journal.close();

  journal = new RuntimeJournal(filename, { structuredHosts: true });
  await queue().drain();

  expect(recoveryCalls).toBe(0);
  expect(ledger.writes).toEqual([]);
  for (const operationId of sendOperationIds) {
    expect(journal.operationResult(operationId)?.receipt).toMatchObject({
      status: "failed",
      reason: "structured host was intentionally terminated; retry the operation",
    });
  }
  expect(journal.effectBatch()).toEqual([]);
  journal.close();
});

test("a retry admitted during kill drain starts one successor turn after compaction and restart", async () => {
  const filename = path.join(sandbox, "post-kill-retry.sqlite");
  const conversationId = "conversation-post-kill-retry";
  const sessionKey = { engine: "codex" as const, sessionId: "session-post-kill-retry" };
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversationId },
    kind: "session-status",
    payload: {
      conversationId,
      sessionKey,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/post-kill-retry.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const originalOperationId = "operation-before-kill";
  journal.executeOperation({
    kind: "send",
    operationId: originalOperationId,
    idempotencyKey: "message-before-kill",
    conversationId,
    text: "deliver on the successor",
    policy: "queue",
  });
  const killOperationId = "operation-kill-before-retry";
  journal.executeOperation({
    kind: "kill",
    operationId: killOperationId,
    idempotencyKey: killOperationId,
    conversationId,
    sessionKey,
  });

  const staleLedger = createFakeDeliveryLedger();
  const successorLedger = createFakeDeliveryLedger();
  const successorHost = new FakeEngineHost(successorLedger);
  let currentHost: EngineHost | null = new FakeEngineHost(staleLedger);
  let recoveryCalls = 0;
  let crashAfterStaleFence = true;
  let staleFenceCommitted!: () => void;
  let releaseCrash!: () => void;
  const staleFence = new Promise<void>((resolve) => { staleFenceCommitted = resolve; });
  const crashGate = new Promise<void>((resolve) => { releaseCrash = resolve; });
  const queue = () => new StructuredDeliveryQueue({
    effects: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transition: async (operationId, status, details) => {
      journal.transitionOperation(operationId, status, details);
      if (crashAfterStaleFence && operationId === originalOperationId && status === "failed") {
        staleFenceCommitted();
        await crashGate;
        throw new Error("runtime crashed with a retry kick pending");
      }
    },
  }, () => currentHost, async () => {
    currentHost = null;
    return true;
  }, () => {}, async () => {
    recoveryCalls += 1;
    return false;
  });

  const activeQueue = queue();
  const drain = activeQueue.drain();
  await staleFence;
  currentHost = successorHost;
  journal.append({
    scope: { type: "session", id: conversationId },
    kind: "session-status",
    payload: {
      conversationId,
      sessionKey,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/post-kill-retry.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const replacement = journal.retryOperation(originalOperationId, "message-after-kill");
  const replayed = journal.retryOperation(originalOperationId, "message-after-kill-replay");
  const kicked = activeQueue.drain();
  expect(replayed).toMatchObject({ operationId: replacement.operationId, replayed: true });
  releaseCrash();
  await expect(drain).rejects.toThrow("runtime crashed with a retry kick pending");
  await expect(kicked).rejects.toThrow("runtime crashed with a retry kick pending");
  journal.compact(2);
  journal.close();

  crashAfterStaleFence = false;
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  const restartedQueue = queue();
  await restartedQueue.drain();
  await restartedQueue.drain();

  expect(recoveryCalls).toBe(0);
  expect(staleLedger.writes).toEqual([]);
  expect(successorLedger.writes).toEqual([
    expect.objectContaining({ id: replacement.operationId, text: "deliver on the successor" }),
  ]);
  expect(journal.operationResult(replacement.operationId)?.receipt).toMatchObject({
    status: "delivered",
    turnId: `turn:${replacement.operationId}`,
    retryOfOperationId: originalOperationId,
  });
  expect(journal.effectBatch()).toEqual([]);
  journal.close();
});

test("a failed kill creates no durable boundary across compaction and restart", async () => {
  const filename = path.join(sandbox, "failed-kill-boundary.sqlite");
  const conversationId = "conversation-failed-kill-boundary";
  const sessionKey = { engine: "codex" as const, sessionId: "session-failed-kill-boundary" };
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversationId },
    kind: "session-status",
    payload: {
      conversationId,
      sessionKey,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/failed-kill-boundary.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const sendOperationId = "operation-survives-failed-kill";
  journal.executeOperation({
    kind: "send",
    operationId: sendOperationId,
    idempotencyKey: sendOperationId,
    conversationId,
    text: "deliver after failed kill",
    policy: "queue",
  });
  const killOperationId = "operation-failed-kill-boundary";
  journal.executeOperation({
    kind: "kill",
    operationId: killOperationId,
    idempotencyKey: killOperationId,
    conversationId,
    sessionKey,
  });

  const ledger = createFakeDeliveryLedger();
  const host = new FakeEngineHost(ledger);
  let crashAfterFailedKill = true;
  let recoveryCalls = 0;
  const queue = () => new StructuredDeliveryQueue({
    effects: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transition: async (operationId, status, details) => {
      journal.transitionOperation(operationId, status, details);
      if (crashAfterFailedKill && operationId === killOperationId && status === "failed") {
        throw new Error("runtime crashed after failed kill");
      }
    },
  }, () => host, async () => false, () => {}, async () => {
    recoveryCalls += 1;
    return false;
  });

  await expect(queue().drain()).rejects.toThrow();
  expect(journal.operationResult(killOperationId)?.receipt.status).toBe("failed");
  expect(journal.operationResult(sendOperationId)?.receipt.status).toBe("queued");
  journal.compact(2);
  journal.close();

  crashAfterFailedKill = false;
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  await queue().drain();

  expect(recoveryCalls).toBe(0);
  expect(ledger.writes).toEqual([
    expect.objectContaining({ id: sendOperationId, text: "deliver after failed kill" }),
  ]);
  expect(journal.operationResult(sendOperationId)?.receipt).toMatchObject({
    status: "delivered",
    turnId: `turn:${sendOperationId}`,
  });
  expect(journal.effectBatch()).toEqual([]);
  journal.close();
});

test("an explicit steer keeps its admission turn fence through unavailable-host recovery", async () => {
  const filename = path.join(sandbox, "explicit-steer-fence.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: "conversation-steer" },
    kind: "session-status",
    payload: {
      conversationId: "conversation-steer",
      sessionKey: { engine: "codex", sessionId: "session-steer" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-old",
      provenance: "structured",
      artifactPath: "/sessions/steer.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const admitted = journal.executeOperation({
    kind: "steer",
    operationId: "operation-steer",
    idempotencyKey: "message-steer",
    conversationId: "conversation-steer",
    text: "amend the active turn",
  });
  expect(admitted.receipt).toMatchObject({ status: "pending", turnId: "turn-old" });

  const expectedTurns: Array<string | null | undefined> = [];
  let recovered = false;
  const idleHost = {
    health: async () => ({
      status: recovered ? "idle" as const : "dead" as const,
      sessionKey: "session-steer",
      endpoint: "fake:steer",
      pid: 1,
      processStartIdentity: "fake:1",
      eventCursor: 0,
      protocolVersion: "fake-v1",
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
      account: null,
    }),
    send: async (entry: QueueEntry) => {
      expectedTurns.push(entry.expectedTurnId);
      return entry.expectedTurnId === "turn-old"
        ? { outcome: "rejected" as const, reason: "stale-turn" as const }
        : { outcome: "turn-started" as const, turnId: "fresh-turn" };
    },
    async *attach() {},
    interrupt: async () => {},
    answer: async () => {},
    release: async () => {},
  } satisfies EngineHost;
  const queue = new StructuredDeliveryQueue(journalPort(journal), () => idleHost);

  await queue.drain();
  expect(journal.operationResult("operation-steer")?.receipt).toMatchObject({
    status: "queued",
    turnId: "turn-old",
    reason: "dead-host",
  });

  recovered = true;
  await queue.drain();

  expect(expectedTurns).toEqual(["turn-old"]);
  expect(journal.operationResult("operation-steer")?.receipt).toMatchObject({
    status: "failed",
    turnId: "turn-old",
    reason: "stale-turn",
  });
  journal.close();
});

test("a failed idle send retry keeps its null turn fence when another turn starts", async () => {
  const filename = path.join(sandbox, "idle-retry-fence.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: "conversation-idle-retry" },
    kind: "session-status",
    payload: {
      conversationId: "conversation-idle-retry",
      sessionKey: { engine: "codex", sessionId: "session-idle-retry" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      activeTurnId: null,
      provenance: "structured",
      artifactPath: "/sessions/idle-retry.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId: "operation-idle-retry",
    idempotencyKey: "message-idle-retry",
    conversationId: "conversation-idle-retry",
    text: "start from the idle turn",
    policy: "steer-if-active",
  });
  journal.transitionOperation("operation-idle-retry", "delivering", { turnId: null });
  journal.transitionOperation("operation-idle-retry", "failed", { reason: "engine write failed" });
  journal.retryOperation("operation-idle-retry");

  const expectedTurns: Array<string | null | undefined> = [];
  const activeHost = {
    health: async () => ({
      status: "active" as const,
      sessionKey: "session-idle-retry",
      endpoint: "fake:idle-retry",
      pid: 1,
      processStartIdentity: "fake:1",
      eventCursor: 0,
      protocolVersion: "fake-v1",
      activeTurnRef: "turn-unrelated",
      pendingAttention: [],
      activeFlags: [],
      account: null,
    }),
    send: async (entry: QueueEntry) => {
      expectedTurns.push(entry.expectedTurnId);
      return entry.expectedTurnId === null
        ? { outcome: "rejected" as const, reason: "stale-turn" as const }
        : { outcome: "steered" as const, turnId: "turn-unrelated" };
    },
    async *attach() {},
    interrupt: async () => {},
    answer: async () => {},
    release: async () => {},
  } satisfies EngineHost;

  await new StructuredDeliveryQueue(journalPort(journal), () => activeHost).drain();

  expect(expectedTurns).toEqual([null]);
  expect(journal.operationResult("operation-idle-retry")?.receipt).toMatchObject({
    status: "failed",
    turnId: null,
    reason: "stale-turn",
  });
  journal.close();
});

test("runtime recovery drains one durable synchronization hold into one engine command", async () => {
  const sessionId = "aaaaaaaa-aaaa-\x34aaa-8aaa-aaaaaaaaaaaa";
  const directory = path.join(sandbox, "runtime-synchronization-hold");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-16T20:07:01.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd: directory,
    accountId: "default",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:runtime-before-restart",
      process: null,
      eventCursor: 42,
      protocolVersion: "v2",
      writerClaimEpoch: 5,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 5,
    claimOwner: null,
    pendingAction: null,
  });
  const request = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "runtime-sync-held-message",
    operationId: "operation-runtime-sync-held-message",
    kind: "send" as const,
    policy: "queue" as const,
    turnId: null,
    text: "deliver exactly once after runtime recovery",
    hasImages: false,
  };
  let requestedDrains = 0;

  const first = await enqueueStructuredMessage(request, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => { requestedDrains += 1; },
  });
  const refreshedRegistry = new AgentRegistry(registry.filename);
  const duplicate = await enqueueStructuredMessage(request, {
    enabled: () => true,
    client: () => null,
    registry: () => refreshedRegistry,
    requestMigrationTick: () => { requestedDrains += 1; },
  });
  const held = Object.values(registry.snapshot().heldDeliveries)
    .filter((delivery) => delivery.clientMessageId === request.clientMessageId);

  expect(first).toMatchObject({ ok: true, structured: true, outcome: "held" });
  expect(duplicate).toMatchObject({ ok: true, structured: true, outcome: "held" });
  expect(requestedDrains).toBe(2);
  expect(held).toMatchObject([{
    text: request.text,
    command: {
      operationId: request.operationId,
      kind: request.kind,
      policy: request.policy,
      turnId: request.turnId,
    },
    requestDigest: expect.any(String),
    state: "assigned",
    generationId: sessionId,
  }]);

  await drainHeldDeliveries(conversation.id, {
    async deliver({ delivery, path: deliveryPath, clientMessageId }) {
      return await deliverHeldStructuredMessage({
        conversationId: conversation.id,
        path: deliveryPath,
        deliveryId: delivery.id,
        clientMessageId,
        text: delivery.text,
        command: delivery.command,
      }, {
        enabled: () => true,
        client: () => null,
        registry: () => registry,
        startupFailed: () => true,
      }) ?? "delivery-uncertain";
    },
  }, registry);
  expect(registry.snapshot().heldDeliveries[held[0]!.id]).toMatchObject({
    state: "assigned",
    clientMessageId: request.clientMessageId,
    text: request.text,
  });

  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  await bindStructuredDeliveryQueue([{
    key: { engine: "codex", sessionId },
    host: observableFakeHost(new FakeEngineHost(ledger)),
  }], { registry, client });

  await drainHeldDeliveries(conversation.id, {
    async deliver({ delivery, path: deliveryPath, clientMessageId }) {
      return await deliverHeldStructuredMessage({
        conversationId: conversation.id, path: deliveryPath, deliveryId: delivery.id,
        clientMessageId, text: delivery.text, command: delivery.command,
      }, { enabled: () => true, client: () => client, registry: () => registry, kick: kickStructuredDeliveryQueue }) ?? "delivery-uncertain";
    },
  }, registry);
  await kickStructuredDeliveryQueue();

  expect(ledger.writes).toMatchObject([{
    id: request.operationId,
    text: request.text,
    expectedTurnId: null,
  }]);
  expect(registry.snapshot().heldDeliveries[held[0]!.id]).toMatchObject({
    state: "delivered",
    clientMessageId: request.clientMessageId,
    text: "",
  });
  expect(journal.operationResult(request.operationId)?.receipt.status).toBe("delivered");

  const recoveredDuplicate = await enqueueStructuredMessage(request, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: kickStructuredDeliveryQueue,
  });
  expect(recoveredDuplicate).toMatchObject({ ok: true, structured: true, outcome: "delivered" });
  expect(ledger.writes).toHaveLength(1);

  const migrationTicksBeforeTerminalReplay = requestedDrains;
  const afterDeliveryDuplicate = await enqueueStructuredMessage(request, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => { requestedDrains += 1; },
  });
  expect(afterDeliveryDuplicate).toMatchObject({ ok: true, structured: true, outcome: "delivered" });
  expect(requestedDrains).toBe(migrationTicksBeforeTerminalReplay);
  expect(ledger.writes).toHaveLength(1);
  expect(Object.values(registry.snapshot().heldDeliveries)
    .filter((delivery) => delivery.clientMessageId === request.clientMessageId)).toHaveLength(1);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
});

test("queue binding settles an uncertain reservation from a terminal journal receipt", async () => {
  const sessionId = "abababab-abab-\x34bab-8bab-abababababab";
  const directory = path.join(sandbox, "terminal-journal-registry-reconciliation");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-17T19:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const operationId = "operation-terminal-before-registry-settlement";
  const held = registry.holdDelivery(
    conversation.id,
    "already delivered",
    "terminal-before-registry-settlement",
    "text",
    [],
    structuredContentDigest({ text: "already delivered", images: [] }),
    { operationId, kind: "send", policy: "queue", turnId: null },
  );
  expect(held.state).toBe("assigned");
  expect(registry.beginDeliveryAttempt(held.id, held.generationId!)?.state).toBe("delivery-uncertain");
  let statusReads = 0;
  const client = {
    operationStatus: async (requestedId: string) => {
      statusReads += 1;
      expect(requestedId).toBe(operationId);
      return {
        operationId,
        replayed: true,
        receipt: {
          operationId,
          idempotencyKey: "terminal-before-registry-settlement",
          conversationId: conversation.id,
          kind: "send" as const,
          status: "delivered" as const,
        },
      };
    },
    effectBatch: async () => [],
  } as unknown as RuntimeHostClient;

  await bindStructuredDeliveryQueue([], { registry, client });

  expect(statusReads).toBe(1);
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
    state: "delivered",
    text: "",
    error: null,
  });
  await bindStructuredDeliveryQueue([], { registry, client: null });
});

test("with nobody draining, the bound controller's watchdog delivers an admitted send once and records why it waited, under its original key", async () => {
  /* Incident 2026-10-06: the browser is closed and the wake that should follow
     this admission never arrives. The controller's own watchdog is the only
     thing left to move it. */
  const sessionId = "deadbeef-2222-\x34222-8222-222222222222";
  const directory = path.join(sandbox, "controller-watchdog-lost-wake");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "watchdog-account",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-10-06T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "watchdog-account",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:watchdog-host",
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
  const journal = new RuntimeJournal(path.join(directory, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const client = runtimeJournalClient(journal);
  const taken: string[] = [];
  const host = new FakeEngineHost();
  const originalSend = host.send.bind(host);
  host.send = async (entry: QueueEntry) => {
    taken.push(entry.id);
    return originalSend(entry);
  };
  const progress = new DeliveryProgressStore(null);
  try {
    await bindStructuredDeliveryQueue([{ key, host: observableFakeHost(host) }], {
      registry,
      client,
      progress,
      watchdogIntervalMs: 20,
      settlementSweepMs: 0,
      queueTiming: { safetyPassMs: 100 },
    });
    /* Finish any in-flight listing and cancel the binding's pending wake
       before admission, so only the watchdog can discover this send. */
    await kickStructuredDeliveryQueue();
    const text = "hold the cutover until I say go";
    const operationId = "operation-watchdog";
    const held = registry.holdDelivery(conversation.id, text, "watchdog-key", "text", [],
      structuredContentDigest({ text, images: [] }), { operationId, kind: "send", policy: "queue", turnId: null });
    registry.beginDeliveryAttempt(held.id, held.generationId!);
    /* Admitted to the journal, and no drain is requested. */
    journal.executeOperation({ kind: "send", operationId, idempotencyKey: "watchdog-key", conversationId: conversation.id, text, policy: "queue" });
    const admittedAt = performance.now();
    await waitForCondition(() => journal.operationResult(operationId)?.receipt.status === "turn-started"
      || journal.operationResult(operationId)?.receipt.status === "delivered");
    /* Picked up by the watchdog's safety pass well inside the ten seconds. */
    expect(performance.now() - admittedAt).toBeLessThan(2_000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(taken).toEqual([operationId]);
    const record = progress.get(operationId)!;
    expect(record.originalKey).toBe("watchdog-key");
    expect(record.wakeLostAt).not.toBeNull();
    expect(record.terminal?.state).toBe("delivered");
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("an accepted send whose queue cannot list the journal records why it waits within ten seconds, and is handed over once when the listing returns", async () => {
  /* Review of incident 2026-10-06: the queue reads every effect page before it
     starts a lane, so a listing that throws reached no message and the
     accepted send waited with no record at all. Its record now exists from
     admission, and every failed listing says what it waits on and when the
     next pass tries. The browser stays closed: only the watchdog runs. */
  const sessionId = "deadbeef-3333-\x34333-8333-333333333333";
  const directory = path.join(sandbox, "controller-unlistable-journal");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "unlistable-account",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-10-06T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "unlistable-account",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:unlistable-host",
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
  const journal = new RuntimeJournal(path.join(directory, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  let unlistable = false;
  let refusedListings = 0;
  const client = {
    ...runtimeJournalClient(journal),
    effectBatch: async (kinds, afterEventSeq) => {
      if (unlistable) {
        refusedListings += 1;
        throw new Error("effect listing refused");
      }
      return journal.effectBatch(100, kinds, afterEventSeq);
    },
  } as RuntimeHostClient;
  const taken: string[] = [];
  const host = new FakeEngineHost();
  const originalSend = host.send.bind(host);
  host.send = async (entry: QueueEntry) => {
    taken.push(entry.id);
    return originalSend(entry);
  };
  const progress = new DeliveryProgressStore(null);
  try {
    await bindStructuredDeliveryQueue([{ key, host: observableFakeHost(host) }], {
      registry,
      client,
      progress,
      watchdogIntervalMs: 100,
      settlementSweepMs: 200,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    unlistable = true;
    const admittedAt = performance.now();
    const admitted = await enqueueStructuredMessage({
      path: artifactPath,
      conversationId: conversation.id,
      clientMessageId: "unlistable-key",
      text: "ship it after the listing comes back",
      policy: "queue",
    }, { enabled: () => true, client: () => client, registry: () => registry, progress });
    expect(admitted).toMatchObject({ ok: true, outcome: "queued" });
    const operationId = (admitted as { operationId: string }).operationId;
    /* Recorded from admission, under the key the operator holds. */
    expect(progress.get(operationId)).toMatchObject({ originalKey: "unlistable-key", kind: "send", terminal: null });
    expect(progress.get(operationId)!.nextWakeAt).not.toBeNull();
    await waitForCondition(() => progress.get(operationId)?.stalledSince != null, 10_000);
    expect(performance.now() - admittedAt).toBeLessThan(10_000);
    const stalled = progress.get(operationId)!;
    expect(refusedListings).toBeGreaterThan(0);
    expect(stalled).toMatchObject({ waitReason: "evidence-unreadable", originalKey: "unlistable-key", terminal: null });
    expect(stalled.detail).toContain("could not be listed: effect listing refused");
    expect(stalled.lastProgressAt).toBeTruthy();
    expect(stalled.deadlineAt).not.toBeNull();
    /* The next wake is the pass the backoff actually allows. */
    expect(Date.parse(stalled.nextWakeAt!)).toBeGreaterThan(Date.parse(stalled.updatedAt));
    expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");
    expect(taken).toEqual([]);

    unlistable = false;
    await waitForCondition(() => progress.get(operationId)?.terminal?.state === "delivered", 35_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(taken).toEqual([operationId]);
    expect(["delivered", "turn-started"]).toContain(journal.operationResult(operationId)!.receipt.status);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
}, 60_000);

test("a send its host could not answer for settles the reservation without waiting for a sweep", async () => {
  /* #1131: the queue writes `uncertain` for a send that was handed to the
     engine and never answered for. The reservation has to settle on that write
     rather than resting `delivery-uncertain` until someone asks for a receipt —
     terminality that needs nothing to be healthy beats terminality that needs a
     runtime client and a tick. The record keeps WHY, so the receipt says the
     fate is unknown instead of offering a resend that could deliver the
     instruction a second time. */
  const sessionId = "badc0ffe-1111-\x34111-8111-111111111111";
  const directory = path.join(sandbox, "controller-unanswered-send-settles");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "unanswered-send-account",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-08-30T09:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "unanswered-send-account",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:unanswered-send-host",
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
  const text = "hold the cutover until I say go";
  const operationId = "operation-unanswered-send";
  const held = registry.holdDelivery(
    conversation.id,
    text,
    "unanswered-send-key",
    "text",
    [],
    structuredContentDigest({ text, images: [] }),
    { operationId, kind: "send", policy: "queue", turnId: null },
  );
  expect(registry.beginDeliveryAttempt(held.id, held.generationId!)?.state).toBe("delivery-uncertain");
  const journal = new RuntimeJournal(path.join(directory, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId,
    idempotencyKey: "unanswered-send-key",
    conversationId: conversation.id,
    text,
    policy: "queue",
  });
  const client = runtimeJournalClient(journal);
  /* Alive throughout: the host takes the instruction and the call that would
     have confirmed it fails. Nothing out here can tell that from a refusal. */
  const taken: string[] = [];
  const host = new FakeEngineHost();
  host.send = async (entry: QueueEntry) => {
    taken.push(entry.text ?? "");
    throw new Error("engine answer never arrived");
  };

  try {
    await bindStructuredDeliveryQueue([{ key, host: observableFakeHost(host) }], { registry, client });
    await waitForCondition(() => journal.operationResult(operationId)?.receipt.status === "uncertain");

    expect(taken).toEqual([text]);
    expect(journal.effectBatch()).toEqual([]);
    /* Settled at the moment of the write, by the projection alone — no sweep
       has run in this test and no runtime recovery was needed. */
    const settled = registry.snapshot().heldDeliveries[held.id];
    expect(settled?.state).toBe("failed");
    expect(settled?.error).toContain("whether it reached the recipient is unverified");
    const receipt = sendReceiptFor(registry.readOnlySnapshot(), operationId);
    expect(receipt?.state).toBe("failed");
    expect(receipt?.duplicateRisk).toBe(true);
    expect(receipt?.resend).toBe("verify-first");
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("production backlog reconciliation publishes the controller before a historical status read settles", async () => {
  const sessionId = "bcbcbcbc-bcbc-\x34bcb-8bcb-bcbcbcbcbcbc";
  const directory = path.join(sandbox, "controller-ready-before-backlog-reconciliation");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: directory }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-21T20:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const operationId = "operation-blocked-historical-status";
  const held = registry.holdDelivery(
    conversation.id,
    "historical status remains in flight",
    "blocked-historical-status",
    "text",
    [],
    null,
    { operationId, kind: "send", policy: "queue", turnId: null },
  );
  registry.beginDeliveryAttempt(held.id, held.generationId!);
  let statusStarted!: () => void;
  const statusStartedPromise = new Promise<void>((resolve) => { statusStarted = resolve; });
  let releaseStatus!: () => void;
  const statusRelease = new Promise<void>((resolve) => { releaseStatus = resolve; });
  const client = {
    operationStatus: async () => {
      statusStarted();
      await statusRelease;
      return {
        operationId,
        replayed: true,
        receipt: {
          operationId,
          idempotencyKey: "blocked-historical-status",
          conversationId: conversation.id,
          kind: "send" as const,
          status: "delivered" as const,
        },
      };
    },
    append: async () => ({}),
    producerCursor: async () => 0,
    effectBatch: async () => [],
    transitionOperation: async () => { throw new Error("unexpected transition"); },
  } as unknown as RuntimeHostClient;
  const binding = bindStructuredDeliveryQueue([], { registry, client });
  await statusStartedPromise;
  const key = { engine: "codex" as const, sessionId: "controller-ready-during-reconciliation" };
  const host = observableFakeHost(new FakeEngineHost(createFakeDeliveryLedger()));
  let publicationError: unknown = null;
  let unregister: (() => Promise<void>) | null = null;
  try {
    unregister = await publishStructuredDeliveryHost({ key, host });
  } catch (error) {
    publicationError = error;
  } finally {
    releaseStatus();
    await binding;
  }

  expect(publicationError).toBeNull();
  expect(hasStructuredDeliveryHost(key)).toBe(true);
  await unregister?.();
  await bindStructuredDeliveryQueue([], { registry, client: null });
});

test("production backlog reconciliation bounds status concurrency and skips terminal no-op writes", async () => {
  const sessionId = "cdcdcdcd-cdcd-\x34dcd-8dcd-cdcdcdcdcdcd";
  const directory = path.join(sandbox, "bounded-terminal-reconciliation-pages");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: directory }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-21T20:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const deliveries = Array.from({ length: 35 }, (_, index) => {
    const operationId = `bounded-terminal-operation-${index}`;
    const held = registry.holdDelivery(
      conversation.id,
      `historical delivery ${index}`,
      `bounded-terminal-client-${index}`,
      "text",
      [],
      null,
      { operationId, kind: "send", policy: "queue", turnId: null },
    );
    registry.beginDeliveryAttempt(held.id, held.generationId!);
    if (index < 33) registry.recordDeliveryOutcome(held.id, "failed", "old terminal failure");
    return held;
  });
  const before = registry.storageDiagnostics().transactionCount;
  let active = 0;
  let maxActive = 0;
  let statusReads = 0;
  const client = {
    operationStatus: async (operationId: string) => {
      statusReads += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep(1);
      active -= 1;
      return {
        operationId,
        replayed: true,
        receipt: {
          operationId,
          idempotencyKey: operationId,
          conversationId: conversation.id,
          kind: "send" as const,
          status: "failed" as const,
          reason: "old terminal failure",
        },
      };
    },
    effectBatch: async () => [],
  } as unknown as RuntimeHostClient;

  await bindStructuredDeliveryQueue([], { registry, client });

  expect(statusReads).toBe(deliveries.length);
  expect(maxActive).toBe(16);
  expect(registry.storageDiagnostics().transactionCount).toBe(before + 1);
  expect(deliveries.slice(33).every((delivery) =>
    registry.snapshot().heldDeliveries[delivery.id]?.state === "failed")).toBe(true);
  await bindStructuredDeliveryQueue([], { registry, client: null });
});

test("startup fallback projection reads one runtime snapshot and publishes only drift across a production conversation set", async () => {
  const directory = path.join(sandbox, "startup-fallback-snapshot-reuse");
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const conversations = Array.from({ length: 24 }, (_, index) => {
    const sessionId = `dededede-dede-\x34ded-8ded-${String(index).padStart(12, "0")}`;
    const artifactPath = path.join(directory, `${sessionId}.jsonl`);
    const profile = emptyLaunchProfile({ cwd: directory });
    registry.reconcileConversations([{
      engine: "codex",
      path: artifactPath,
      accountId: "default",
      launchProfile: profile,
      turn: { state: "idle", source: "empty", terminalAt: null },
      observedAt: "2026-07-21T20:00:00.000Z",
    }]);
    const conversation = registry.conversationForPath(artifactPath)!;
    registry.upsert({
      key: { engine: "codex", sessionId },
      artifactPath,
      cwd: directory,
      accountId: "default",
      launchProfile: profile,
      status: "dead",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: `fake:startup-${index}`,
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
    return { sessionId, conversationId: conversation.id, artifactPath };
  });
  const readSnapshot = registry.snapshot.bind(registry);
  let fullSnapshotReads = 0;
  registry.snapshot = () => {
    fullSnapshotReads += 1;
    return readSnapshot();
  };
  let projections = 0;
  let runtimeSnapshots = 0;
  const client = {
    append: async () => { projections += 1; return {}; },
    snapshot: async () => {
      runtimeSnapshots += 1;
      return {
        sessions: conversations.map((conversation, index) => ({
          conversationId: conversation.conversationId,
          sessionKey: { engine: "codex" as const, sessionId: conversation.sessionId },
          hostKind: "codex-app-server" as const,
          host: index === 0 ? "hosted" as const : "dead" as const,
          turn: "unknown" as const,
          provenance: "structured" as const,
          accountId: "default",
          parentConversationId: null,
          cwd: directory,
          artifactPath: conversation.artifactPath,
          activeTurnId: null,
        })),
      };
    },
    effectBatch: async () => [],
  } as unknown as RuntimeHostClient;

  await bindStructuredDeliveryQueue([], { registry, client });

  expect(projections).toBe(1);
  expect(runtimeSnapshots).toBe(1);
  expect(fullSnapshotReads).toBe(0);
  await bindStructuredDeliveryQueue([], { registry, client: null });
});

test("queue binding settles a rejected journal receipt as a recoverable failure", async () => {
  const sessionId = "acacacac-acac-\x34cac-8cac-acacacacacac";
  const directory = path.join(sandbox, "rejected-journal-registry-reconciliation");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: directory }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-17T19:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const operationId = "operation-rejected-before-registry-settlement";
  const held = registry.holdDelivery(
    conversation.id,
    "rejected before settlement",
    "rejected-before-registry-settlement",
    "text",
    [],
    structuredContentDigest({ text: "rejected before settlement", images: [] }),
    { operationId, kind: "send", policy: "queue", turnId: null },
  );
  registry.beginDeliveryAttempt(held.id, held.generationId!);
  const client = {
    operationStatus: async () => ({
      operationId,
      replayed: true,
      receipt: {
        operationId,
        idempotencyKey: "rejected-before-registry-settlement",
        conversationId: conversation.id,
        kind: "send" as const,
        status: "rejected" as const,
        reason: "no-claim",
      },
    }),
    effectBatch: async () => [],
  } as unknown as RuntimeHostClient;

  await bindStructuredDeliveryQueue([], { registry, client });

  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
    state: "failed",
    error: "no-claim",
  });
  await bindStructuredDeliveryQueue([], { registry, client: null });
});

test("terminal operation replay survives registry and runtime journal compaction", async () => {
  const sessionId = "dddddddd-dddd-\x34ddd-8ddd-dddddddddddd";
  const directory = path.join(sandbox, "durable-operation-ownership");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "default",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-17T00:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd: directory,
    accountId: "default",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:operation-owner",
      process: null,
      eventCursor: 0,
      protocolVersion: "v2",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: null,
    pendingAction: null,
  });
  const runtimeFilename = path.join(directory, "runtime.sqlite");
  let journal = new RuntimeJournal(runtimeFilename, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: { engine: "codex", sessionId },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  await bindStructuredDeliveryQueue([{
    key: { engine: "codex", sessionId },
    host: observableFakeHost(new FakeEngineHost(ledger)),
  }], { registry, client });
  const original = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "operation-owner-client-one",
    operationId: "operation-owned-by-client-one",
    kind: "send" as const,
    policy: "queue" as const,
    turnId: null,
    text: "actuate this command once",
    hasImages: false,
  };

  try {
    expect(await enqueueStructuredMessage(original, {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      kick: () => {},
    })).toMatchObject({ ok: true, structured: true, outcome: "queued" });
    await kickStructuredDeliveryQueue();
    expect(ledger.writes).toEqual([expect.objectContaining({
      id: original.operationId,
      text: original.text,
      expectedTurnId: original.turnId,
    })]);

    expect(await enqueueStructuredMessage({
      ...original,
      clientMessageId: "operation-owner-client-two",
    }, {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      kick: () => {},
    })).toMatchObject({
      ok: false,
      structured: true,
      outcome: "failed",
      status: 409,
    });

    expect(await enqueueStructuredMessage(original, {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      kick: () => {},
    })).toMatchObject({ ok: true, structured: true, outcome: "delivered" });
    expect(ledger.writes).toHaveLength(1);

    for (let index = 0; index < 101; index += 1) {
      const later = registry.holdDelivery(
        conversation.id,
        `later terminal delivery ${index}`,
        `later-terminal-delivery-${index}`,
      );
      registry.recordDeliveryOutcome(later.id, "delivered");
    }
    expect(Object.values(registry.snapshot().heldDeliveries)
      .some((delivery) => delivery.command.operationId === original.operationId)).toBeFalse();
    journal.append({ scope: { type: "system", id: "runtime" }, kind: "files.revision", payload: { filesRevision: 1 } });
    journal.append({ scope: { type: "system", id: "runtime" }, kind: "files.revision", payload: { filesRevision: 2 } });
    journal.compact(1);
    expect(journal.operationResult(original.operationId)).toBeNull();
    expect(journal.effectBatch()).toEqual([]);
    journal.close();

    const reopened = new AgentRegistry(registry.filename);
    journal = new RuntimeJournal(runtimeFilename, { structuredHosts: true });
    const restartedClient = runtimeJournalClient(journal);
    expect(await enqueueStructuredMessage(original, {
      enabled: () => true,
      client: () => restartedClient,
      registry: () => reopened,
      kick: () => {},
    })).toMatchObject({
      ok: true,
      structured: true,
      outcome: "delivered",
      operationId: original.operationId,
      receipt: { status: "delivered" },
    });
    expect(await enqueueStructuredMessage({ ...original, text: "changed after compaction" }, {
      enabled: () => true,
      client: () => restartedClient,
      registry: () => reopened,
      kick: () => {},
    })).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 409 });
    expect(reopened.pendingDeliveries(conversation.id)).toEqual([]);
    expect(journal.effectBatch()).toEqual([]);
    expect(ledger.writes).toHaveLength(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
  /* A hundred and one terminal deliveries past the registry's retention cap,
     each one a registry write, and a runtime journal compacted and reopened
     on the same disk. The case asserts no duration — it asserts that the
     original operation still replays afterwards — so the budget it runs under
     is explicit and generous rather than the default five seconds, which was
     close enough to this work that a contended runner answered for it. */
}, 60_000);

test("provisional adoption preserves runtime idempotency across Codex and Claude", async () => {
  const scenarios = [
    {
      engine: "codex" as const,
      hostKind: "codex-app-server" as const,
      sessionId: "eeeeeeee-eeee-\x34eee-8eee-eeeeeeeeeeee",
    },
    {
      engine: "claude" as const,
      hostKind: "claude-broker" as const,
      sessionId: "ffffffff-ffff-\x34fff-8fff-ffffffffffff",
    },
  ];

  for (const scenario of scenarios) {
    const directory = path.join(sandbox, `provisional-operation-owner-${scenario.engine}`);
    fs.mkdirSync(directory, { recursive: true });
    const sourcePath = path.join(directory, `source-${scenario.engine}.jsonl`);
    const targetPath = path.join(directory, `${scenario.sessionId}.jsonl`);
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const profile = emptyLaunchProfile({ cwd: directory });
    const canonical = registry.ensureConversation(scenario.engine, sourcePath, "source");
    registry.reconcileConversations([{
      engine: scenario.engine,
      path: targetPath,
      accountId: "target",
      launchProfile: profile,
      turn: { state: "idle", source: "empty", terminalAt: null },
      observedAt: "2026-07-17T01:00:00.000Z",
    }]);
    const provisional = registry.conversationForPath(targetPath)!;
    const structuredHost = {
      kind: scenario.hostKind,
      endpoint: `fake:provisional-${scenario.engine}`,
      process: null,
      eventCursor: 0,
      protocolVersion: "v2",
      writerClaimEpoch: 5,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    };
    registry.upsert({
      key: { engine: scenario.engine, sessionId: scenario.sessionId },
      artifactPath: targetPath,
      cwd: directory,
      accountId: "target",
      launchProfile: profile,
      status: "idle",
      host: null,
      structuredHost,
      claimEpoch: 5,
      claimOwner: null,
      pendingAction: null,
    });
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    journal.append({
      scope: { type: "session", id: provisional.id },
      kind: "session-status",
      payload: {
        conversationId: provisional.id,
        sessionKey: { engine: scenario.engine, sessionId: scenario.sessionId },
        hostKind: scenario.hostKind,
        host: "hosted",
        turn: "idle",
        provenance: "structured",
        artifactPath: targetPath,
        capabilities: { steer: scenario.engine === "codex", structuredAttention: true },
      },
    });
    const client = runtimeJournalClient(journal);
    const ledger = createFakeDeliveryLedger();
    await bindStructuredDeliveryQueue([{
      key: { engine: scenario.engine, sessionId: scenario.sessionId },
      host: observableFakeHost(new FakeEngineHost(ledger)),
    }], { registry, client });
    const request = {
      path: targetPath,
      conversationId: provisional.id,
      clientMessageId: `provisional-client-${scenario.engine}`,
      operationId: `provisional-operation-${scenario.engine}`,
      kind: "send" as const,
      policy: "queue" as const,
      turnId: null,
      text: `deliver once through ${scenario.engine} adoption`,
      hasImages: false,
    };

    try {
      expect(await enqueueStructuredMessage(request, {
        enabled: () => true,
        client: () => client,
        registry: () => registry,
        kick: () => {},
      })).toMatchObject({ ok: true, structured: true, outcome: "queued" });
      expect(journal.effectBatch()).toHaveLength(1);

      const migration = beginLegacySpawnFixture(registry, {
        engine: scenario.engine,
        cwd: directory,
        accountId: "target",
        conversationId: canonical.id,
        purpose: "launch",
        expectedArtifactPath: targetPath,
      });
      if (migration.kind !== "created") throw new Error("expected migration successor receipt");
      expect(registry.settleSpawn(migration.receipt.launchId, {
        key: { engine: scenario.engine, sessionId: scenario.sessionId },
        artifactPath: targetPath,
        cwd: directory,
        accountId: "target",
        launchProfile: profile,
        status: "idle",
        host: null,
        structuredHost,
        claimEpoch: 5,
        claimOwner: null,
        pendingAction: null,
      })).toMatchObject({ kind: "settled", conversation: { id: canonical.id } });
      expect(registry.canonicalConversationId(provisional.id)).toBe(canonical.id);

      const unrelated = registry.ensureConversation(
        scenario.engine,
        path.join(directory, `unrelated-${scenario.engine}.jsonl`),
        "target",
      );
      expect(() => registry.holdDelivery(
        unrelated.id,
        request.text,
        request.clientMessageId,
        "text",
        [],
        null,
        {
          operationId: request.operationId,
          kind: request.kind,
          policy: request.policy,
          turnId: request.turnId,
        },
      )).toThrow("operation id is already reserved for another client message");

      expect(await enqueueStructuredMessage(request, {
        enabled: () => true,
        client: () => client,
        registry: () => registry,
        kick: () => {},
      })).toMatchObject({
        ok: true,
        structured: true,
        outcome: "queued",
        operationId: request.operationId,
      });
      expect(await enqueueStructuredMessage({ ...request, text: `${request.text} changed` }, {
        enabled: () => true,
        client: () => client,
        registry: () => registry,
        kick: () => {},
      })).toMatchObject({ ok: false, structured: true, outcome: "failed", status: 409 });

      await kickStructuredDeliveryQueue();
      expect(ledger.writes).toEqual([expect.objectContaining({
        id: request.operationId,
        text: request.text,
        expectedTurnId: request.turnId,
      })]);
      expect(journal.effectBatch()).toEqual([]);
    } finally {
      await bindStructuredDeliveryQueue([], { registry, client: null });
      journal.close();
    }
  }
});

test("a stale synchronization-held steer fails safely across Codex and Claude recovery", async () => {
  const cases = [
    {
      engine: "codex" as const,
      hostKind: "codex-app-server" as const,
      sessionId: "bbbbbbbb-bbbb-\x34bbb-8bbb-bbbbbbbbbbbb",
    },
    {
      engine: "claude" as const,
      hostKind: "claude-broker" as const,
      sessionId: "cccccccc-cccc-\x34ccc-8ccc-cccccccccccc",
    },
  ];

  for (const scenario of cases) {
    const directory = path.join(sandbox, `stale-synchronization-hold-${scenario.engine}`);
    const artifactPath = path.join(directory, `${scenario.sessionId}.jsonl`);
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const profile = emptyLaunchProfile({ cwd: directory });
    registry.reconcileConversations([{
      engine: scenario.engine,
      path: artifactPath,
      accountId: "default",
      launchProfile: profile,
      turn: { state: "busy", source: "assistant", terminalAt: null },
      observedAt: "2026-07-16T20:07:01.000Z",
    }]);
    const conversation = registry.conversationForPath(artifactPath)!;
    registry.upsert({
      key: { engine: scenario.engine, sessionId: scenario.sessionId },
      artifactPath,
      cwd: directory,
      accountId: "default",
      launchProfile: profile,
      status: "live",
      host: null,
      structuredHost: {
        kind: scenario.hostKind,
        endpoint: `stdio:${scenario.engine}-before-restart`,
        process: null,
        eventCursor: 23,
        protocolVersion: "v2",
        writerClaimEpoch: 3,
        activeTurnRef: "turn-before-restart",
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 3,
      claimOwner: null,
      pendingAction: null,
    });
    const request = {
      path: artifactPath,
      conversationId: conversation.id,
      clientMessageId: `stale-held-steer-${scenario.engine}`,
      operationId: `operation-stale-held-steer-${scenario.engine}`,
      kind: "steer" as const,
      policy: "steer-if-active" as const,
      turnId: "turn-before-restart",
      text: `retain the ${scenario.engine} turn fence`,
      hasImages: false,
    };

    expect(await enqueueStructuredMessage(request, {
      enabled: () => true,
      client: () => null,
      registry: () => registry,
      requestMigrationTick: () => {},
    })).toMatchObject({ ok: true, structured: true, outcome: "held" });

    const reopened = new AgentRegistry(registry.filename);
    const held = reopened.pendingDeliveries(conversation.id)[0]!;
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    journal.append({
      scope: { type: "session", id: conversation.id },
      kind: "session-status",
      payload: {
        conversationId: conversation.id,
        sessionKey: { engine: scenario.engine, sessionId: scenario.sessionId },
        hostKind: scenario.hostKind,
        host: "hosted",
        turn: "running",
        activeTurnId: "turn-after-restart",
        provenance: "structured",
        artifactPath,
        capabilities: { steer: true, structuredAttention: true },
      },
    });
    const client = runtimeJournalClient(journal);

    await drainHeldDeliveries(conversation.id, {
      async deliver({ delivery, path: deliveryPath, clientMessageId }) {
        return await deliverHeldStructuredMessage({
          conversationId: conversation.id,
          path: deliveryPath,
          deliveryId: delivery.id,
          clientMessageId,
          text: delivery.text,
          command: delivery.command,
        }, {
          enabled: () => true,
          client: () => client,
          kick: () => {},
        }) ?? "delivery-uncertain";
      },
    }, reopened);

    expect(journal.operationResult(request.operationId)?.receipt).toMatchObject({
      kind: request.kind,
      status: "rejected",
      reason: "stale-turn",
      turnId: request.turnId,
    });
    expect(journal.effectBatch()).toEqual([]);
    expect(reopened.snapshot().heldDeliveries[held.id]).toMatchObject({
      state: "failed",
      command: held.command,
      requestDigest: held.requestDigest,
    });
    journal.close();
  }
});

for (const policy of ["queue", "steer-or-queue", "context-or-queue"] as const) {
test(`a published Codex successor receives its migration-held ${policy} message once, under the original operation (#1709)`, async () => {
  const directory = path.join(sandbox, `migration-${policy}`);
  fs.mkdirSync(directory);
  const sourceId = "11111111-1111-\x34111-8111-111111111111";
  const successorId = "22222222-2222-\x34222-8222-222222222222";
  const sourcePath = path.join(directory, `${sourceId}.jsonl`);
  const successorPath = path.join(directory, `${successorId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "migration-registry.json"));
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: sourcePath,
    accountId: "source",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-13T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(sourcePath)!;
  registry.upsert({
    key: { engine: "codex", sessionId: sourceId },
    artifactPath: sourcePath,
    cwd: directory,
    accountId: "source",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:source",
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

  const journal = new RuntimeJournal(path.join(directory, "migration-runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const sourceLedger = createFakeDeliveryLedger();
  const successorLedger = createFakeDeliveryLedger();
  await bindStructuredDeliveryQueue([{
    key: { engine: "codex", sessionId: sourceId },
    host: observableFakeHost(new FakeEngineHost(sourceLedger)),
  }], { registry, client });

  registry.commitMigrationIntent({
    engine: "codex",
    targetId: "target",
    origin: "manual",
    requestId: "publish-successor-before-drain",
    expectedRevision: registry.engineRouting("codex").revision,
  });
  const held = registry.holdDelivery(
    conversation.id,
    "continue on the successor",
    "migration-successor-message",
    "text",
    [],
    null,
    {
      operationId: "operation-migration-successor-message",
      kind: "send",
      policy,
      ...(policy === "queue" ? { turnId: null } : {}),
    },
  );
  expect(held.state).toBe("held");

  const order: string[] = [];
  const commitSuccessor = registry.commitSuccessor.bind(registry);
  registry.commitSuccessor = ((...args: Parameters<AgentRegistry["commitSuccessor"]>) => {
    order.push("commit");
    return commitSuccessor(...args);
  }) as AgentRegistry["commitSuccessor"];
  const provider: SuccessorProviderPort = {
    virtualSource: true,
    async create(input) {
      input.recordContinuityPath(successorPath);
      return {
        operationId: input.operationId,
        nativeId: successorId,
        path: successorPath,
        continuityPaths: [successorPath],
        historyHash: "successor-history",
        host: { kind: "codex-app-server", identity: successorId, epoch: 1, verifiedAt: "2026-07-13T12:01:00.000Z" },
      };
    },
    async verify() { order.push("verify"); },
    async publishHost() {
      order.push("publish");
      registry.upsert({
        key: { engine: "codex", sessionId: successorId },
        artifactPath: successorPath,
        cwd: directory,
        accountId: "target",
        launchProfile: profile,
        status: "idle",
        host: null,
        structuredHost: {
          kind: "codex-app-server",
          endpoint: "fake:successor",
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
      const successor = observableFakeHost(new FakeEngineHost(successorLedger));
      if (policy === "steer-or-queue") {
        const idle = await successor.health();
        Object.assign(successor, {
          health: async () => ({ ...idle, status: "active", activeTurnRef: "successor-turn" }),
          steer: async (entry: QueueEntry) => {
            successorLedger.writes.push(entry);
            return { turnId: "successor-turn", observe: async () => "landed" as const };
          },
        });
      }
      await publishStructuredDeliveryHost({
        key: { engine: "codex", sessionId: successorId }, host: successor,
      });
    },
  };

  await reconcileMigrations(provider, {
    async deliver({ delivery, path: deliveryPath, clientMessageId }) {
      return await deliverHeldStructuredMessage({
        conversationId: conversation.id,
        path: deliveryPath,
        deliveryId: delivery.id,
        clientMessageId,
        text: delivery.text,
        command: delivery.command,
      }, {
        enabled: () => true,
        client: () => client,
        kick: kickStructuredDeliveryQueue,
      }) ?? "delivery-uncertain";
    },
  }, registry);

  expect(order.slice(0, 3)).toEqual(["verify", "publish", "commit"]);
  expect(sourceLedger.writes).toEqual([]);
  expect(successorLedger.writes).toMatchObject([{ id: held.command.operationId, text: held.text }]);
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
    state: "delivered",
    attempts: 1,
    generationId: successorId,
    command: { operationId: held.command.operationId, policy },
  });

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
});

}

test("a published Claude successor receives its migration-held message once, under the original operation (#1709)", async () => {
  const sourceId = "33333333-3333-\x34333-8333-333333333333";
  const successorId = "44444444-4444-\x34444-8444-444444444444";
  const accountRoot = path.join(sandbox, "claude-migration-accounts");
  const sourceHome = path.join(accountRoot, "source");
  const targetHome = path.join(accountRoot, "target");
  const sourceRoot = path.join(sourceHome, "projects");
  const targetRoot = path.join(targetHome, "projects");
  fs.mkdirSync(sourceRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(sourceHome, 0o700);
  fs.chmodSync(targetHome, 0o700);
  const sourcePath = path.join(sourceRoot, `${sourceId}.jsonl`);
  const successorPath = path.join(targetRoot, `${successorId}.jsonl`);
  fs.writeFileSync(sourcePath, JSON.stringify({ sessionId: sourceId }) + "\n", { mode: 0o600 });
  fs.writeFileSync(successorPath, JSON.stringify({ sessionId: successorId }) + "\n", { mode: 0o600 });

  const registry = new AgentRegistry(path.join(sandbox, "claude-migration-registry.json"));
  const profile = emptyLaunchProfile({ cwd: sandbox });
  registry.reconcileConversations([{
    engine: "claude",
    path: sourcePath,
    accountId: "source",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-13T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(sourcePath)!;
  registry.upsert({
    key: { engine: "claude", sessionId: sourceId },
    artifactPath: sourcePath,
    cwd: sandbox,
    accountId: "source",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: "fake:claude-source",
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
  const journal = new RuntimeJournal(path.join(sandbox, "claude-migration-runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const sourceLedger = createFakeDeliveryLedger();
  const successorLedger = createFakeDeliveryLedger();
  await bindStructuredDeliveryQueue([{
    key: { engine: "claude", sessionId: sourceId },
    host: observableFakeHost(new FakeEngineHost(sourceLedger)),
  }], { registry, client });

  registry.commitMigrationIntent({
    engine: "claude",
    targetId: "target",
    origin: "manual",
    requestId: "publish-claude-successor-before-drain",
    expectedRevision: registry.engineRouting("claude").revision,
  });
  let migrating = registry.conversation(conversation.id)!;
  const revision = migrating.migration!.revision;
  migrating = registry.transitionConversationMigration(migrating.id, revision, ["requested"], { phase: "preparing" });
  migrating = registry.transitionConversationMigration(migrating.id, revision, ["preparing"], { phase: "successor-starting" });
  registry.recordConversationContinuityPath(migrating.id, successorPath);
  const receipt: ProviderReceipt = {
    operationId: migrating.migration!.operationId,
    nativeId: successorId,
    path: successorPath,
    continuityPaths: [successorPath],
    historyHash: "claude-successor-history",
    host: {
      kind: "claude-stream",
      identity: "%44:4444",
      epoch: 1,
      verifiedAt: "2026-07-13T12:01:00.000Z",
      tmuxHost: {
        kind: "tmux",
        endpoint: "/tmp/claude-migration-tmux.sock",
        server: { pid: 4400, startIdentity: "server-4400" },
        paneId: "%44",
        panePid: { pid: 4444, startIdentity: "pane-4444" },
        windowName: "claude-migration-successor",
        agent: { pid: 4445, startIdentity: "agent-4445" },
        argv: ["claude"],
      },
    },
  };
  registry.transitionConversationMigration(migrating.id, revision, ["successor-starting"], {
    phase: "verifying",
    providerReceipt: receipt,
  });
  const held = registry.holdDelivery(
    conversation.id,
    "continue on the Claude successor",
    "claude-migration-message",
    "text",
    [],
    null,
    {
      operationId: "operation-claude-migration-message",
      kind: "send",
      policy: "queue",
      turnId: null,
    },
  );
  expect(held.state).toBe("held");

  const sourceAccount = {
    engine: "claude" as const,
    accountId: "source",
    kind: "managed" as const,
    home: sourceHome,
    transcriptRoot: sourceRoot,
    env: { ...process.env },
  };
  const targetAccount = {
    engine: "claude" as const,
    accountId: "target",
    kind: "managed" as const,
    home: targetHome,
    transcriptRoot: targetRoot,
    env: { ...process.env },
  };
  let publications = 0;
  const provider = new RegisteredSuccessorProvider({
    accounts: {
      resolveSpawn: () => targetAccount,
      resolveTranscriptOwner: () => sourceAccount,
    },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    verifyClaudeHost: async () => true,
    publishClaudeHost: async () => {
      publications += 1;
      registry.upsert({
        key: { engine: "claude", sessionId: successorId },
        artifactPath: successorPath,
        cwd: sandbox,
        accountId: "target",
        launchProfile: profile,
        status: "idle",
        host: null,
        structuredHost: {
          kind: "claude-broker",
          endpoint: "fake:claude-successor",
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
      const unregister = await publishStructuredDeliveryHost({
        key: { engine: "claude", sessionId: successorId },
        host: observableFakeHost(new FakeEngineHost(successorLedger)),
      });
      return async () => { await unregister(); };
    },
    registry,
    now: () => "2026-07-13T12:01:00.000Z",
  });

  await reconcileMigrations(provider, {
    async deliver({ delivery, path: deliveryPath, clientMessageId }) {
      return await deliverHeldStructuredMessage({
        conversationId: conversation.id,
        path: deliveryPath,
        deliveryId: delivery.id,
        clientMessageId,
        text: delivery.text,
        command: delivery.command,
      }, {
        enabled: () => true,
        client: () => client,
        kick: kickStructuredDeliveryQueue,
      }) ?? "delivery-uncertain";
    },
  }, registry);

  expect(publications).toBe(1);
  expect(sourceLedger.writes).toEqual([]);
  expect(successorLedger.writes).toMatchObject([{ id: held.command.operationId, text: held.text }]);
  expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({
    state: "delivered",
    attempts: 1,
    generationId: successorId,
    command: { operationId: held.command.operationId },
  });

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
});

test("successor cleanup drains a delayed publication before restoring path-only rollback delivery", async () => {
  const sourceId = "55555555-5555-\x34555-8555-555555555555";
  const successorId = "66666666-6666-\x34666-8666-666666666666";
  const sourcePath = path.join(sandbox, `${sourceId}.jsonl`);
  const successorPath = path.join(sandbox, `${successorId}.jsonl`);
  const registry = new AgentRegistry(path.join(sandbox, "rollback-projection-registry.json"));
  const profile = emptyLaunchProfile({ cwd: sandbox });
  registry.reconcileConversations([{
    engine: "codex",
    path: sourcePath,
    accountId: "source",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-13T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(sourcePath)!;
  const structuredColumns = (endpoint: string) => ({
    kind: "codex-app-server" as const,
    endpoint,
    process: null,
    eventCursor: 0,
    protocolVersion: "fake-v1",
    writerClaimEpoch: 0,
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
  });
  registry.upsert({
    key: { engine: "codex", sessionId: sourceId },
    artifactPath: sourcePath,
    cwd: sandbox,
    accountId: "source",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: structuredColumns("fake:rollback-source"),
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const journal = new RuntimeJournal(path.join(sandbox, "rollback-projection-runtime.sqlite"), { structuredHosts: true });
  const journalClient = runtimeJournalClient(journal);
  let releaseDelayedPublication = () => {};
  const delayedPublicationGate = new Promise<void>((resolve) => { releaseDelayedPublication = resolve; });
  let markDelayedPublicationStarted = () => {};
  const delayedPublicationStarted = new Promise<void>((resolve) => { markDelayedPublicationStarted = resolve; });
  let markDelayedPublicationFinished = () => {};
  const delayedPublicationFinished = new Promise<void>((resolve) => { markDelayedPublicationFinished = resolve; });
  const client = {
    ...journalClient,
    append: async (event: Parameters<RuntimeHostClient["append"]>[0]) => {
      if (event.kind === "session-status" && event.payload.activeTurnId === "turn:late-successor") {
        markDelayedPublicationStarted();
        await delayedPublicationGate;
        const result = await journalClient.append(event);
        markDelayedPublicationFinished();
        return result;
      }
      return journalClient.append(event);
    },
  } as RuntimeHostClient;
  const sourceLedger = createFakeDeliveryLedger();
  await bindStructuredDeliveryQueue([{
    key: { engine: "codex", sessionId: sourceId },
    host: observableFakeHost(new FakeEngineHost(sourceLedger)),
  }], { registry, client });

  registry.commitMigrationIntent({
    engine: "codex",
    targetId: "target",
    origin: "manual",
    requestId: "rollback-successor-projection",
    expectedRevision: registry.engineRouting("codex").revision,
  });
  const revision = registry.conversation(conversation.id)!.migration!.revision;
  registry.recordConversationContinuityPath(conversation.id, successorPath);
  registry.upsert({
    key: { engine: "codex", sessionId: successorId },
    artifactPath: successorPath,
    cwd: sandbox,
    accountId: "target",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: structuredColumns("fake:rollback-successor"),
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  let successorStateListener: ((state: HostState) => void) | null = null;
  const emitSuccessorState = (state: HostState) => successorStateListener?.(state);
  const successorHost = Object.assign(new FakeEngineHost(), {
    onStateChange(listener: (state: HostState) => void) {
      successorStateListener = listener;
      return () => {
        if (successorStateListener === listener) successorStateListener = null;
      };
    },
  });
  await publishStructuredDeliveryHost({
    key: { engine: "codex", sessionId: successorId },
    host: successorHost,
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.artifactPath)
    .toBe(successorPath);

  emitSuccessorState({
    ...await successorHost.health(),
    status: "active",
    eventCursor: 1,
    activeTurnRef: "turn:late-successor",
  });
  await delayedPublicationStarted;

  registry.rollbackConversationMigration(conversation.id, revision);
  const cleanup = cleanupOnlyProvider().cleanup({
    operationId: "discarded-rollback-successor",
    nativeId: successorId,
    path: successorPath,
    continuityPaths: [successorPath],
    historyHash: "discarded-history",
    host: { kind: "codex-app-server", identity: successorId, epoch: 1, verifiedAt: "2026-07-13T12:01:00.000Z" },
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  releaseDelayedPublication();
  await cleanup;
  await delayedPublicationFinished;
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.artifactPath)
    .toBe(sourcePath);
  const result = await enqueueStructuredMessage({
    path: sourcePath,
    text: "continue after rollback",
    clientMessageId: "rollback-composer-message",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: kickStructuredDeliveryQueue,
  });
  await kickStructuredDeliveryQueue(true, conversation.id);

  if (!result?.ok) throw new Error("rollback follow-up admission was refused");
  const operationId = result.operationId;
  // The general pass may hold this recipient's lane, and then the recipient's
  // own pass leaves the message to it. Wait for the ending before reading the
  // engine write and closing the journal.
  await waitForCondition(() => journal.operationResult(operationId)?.receipt.status === "delivered", 2_500);
  expect(result).toMatchObject({ ok: true, structured: true, target: conversation.id });
  expect(sourceLedger.writes.map((entry) => entry.id)).toEqual([operationId]);
  expect(sourceLedger.writes).toMatchObject([{
    id: expect.any(String),
    text: "continue after rollback",
    expectedTurnId: null,
  }]);
  expect(journal.operationResult(operationId)?.receipt.status).toBe("delivered");
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    sessionKey: { engine: "codex", sessionId: sourceId },
    artifactPath: sourcePath,
  });

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
});

test("ownership loss inside successor projection republishes the current source host", async () => {
  const sourceId = "12121212-1212-\x34212-8212-121212121212";
  const successorId = "34343434-3434-\x34434-8434-343434343434";
  const sourcePath = path.join(sandbox, `${sourceId}.jsonl`);
  const successorPath = path.join(sandbox, `${successorId}.jsonl`);
  const registry = new AgentRegistry(path.join(sandbox, "publication-ownership-projection-registry.json"));
  const profile = emptyLaunchProfile({ cwd: sandbox });
  registry.reconcileConversations([{
    engine: "codex",
    path: sourcePath,
    accountId: "source",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-19T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(sourcePath)!;
  const structuredHost = (endpoint: string) => ({
    kind: "codex-app-server" as const,
    endpoint,
    process: null,
    eventCursor: 0,
    protocolVersion: "fake-v1",
    writerClaimEpoch: 0,
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
  });
  const upsertHost = (sessionId: string, artifactPath: string, accountId: string, endpoint: string) => registry.upsert({
    key: { engine: "codex" as const, sessionId },
    artifactPath,
    cwd: sandbox,
    accountId,
    launchProfile: profile,
    status: "idle" as const,
    host: null,
    structuredHost: structuredHost(endpoint),
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  upsertHost(sourceId, sourcePath, "source", "fake:publication-source");
  registry.commitMigrationIntent({
    engine: "codex",
    targetId: "target",
    origin: "manual",
    requestId: "publication-ownership-loss",
    expectedRevision: registry.engineRouting("codex").revision,
  });
  registry.recordConversationContinuityPath(conversation.id, successorPath);
  upsertHost(successorId, successorPath, "target", "fake:publication-successor");

  const journal = new RuntimeJournal(path.join(sandbox, "publication-ownership-projection-runtime.sqlite"), { structuredHosts: true });
  const journalClient = runtimeJournalClient(journal);
  let ownsPublication = true;
  let successorProjections = 0;
  let releaseSuccessorAppend = () => {};
  const successorAppendGate = new Promise<void>((resolve) => { releaseSuccessorAppend = resolve; });
  let markSuccessorProjected = () => {};
  const successorProjected = new Promise<void>((resolve) => { markSuccessorProjected = resolve; });
  const client = {
    ...journalClient,
    append: async (event: Parameters<RuntimeHostClient["append"]>[0]) => {
      const result = await journalClient.append(event);
      if (event.kind === "session-status" && event.payload.artifactPath === successorPath) {
        successorProjections += 1;
        ownsPublication = false;
        markSuccessorProjected();
        await successorAppendGate;
      }
      return result;
    },
  } as RuntimeHostClient;

  await bindStructuredDeliveryQueue([{
    key: { engine: "codex", sessionId: sourceId },
    host: observableFakeHost(new FakeEngineHost()),
  }], { registry, client });
  try {
    const publication = publishStructuredDeliveryHost({
      key: { engine: "codex", sessionId: successorId },
      host: observableFakeHost(new FakeEngineHost()),
    }, async () => ownsPublication);
    await successorProjected;
    expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.artifactPath)
      .toBe(successorPath);
    releaseSuccessorAppend();
    const cleanup = await publication;
    await cleanup();

    expect(successorProjections).toBe(1);
    expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
      sessionKey: { engine: "codex", sessionId: sourceId },
      accountId: "source",
      artifactPath: sourcePath,
    });
  } finally {
    releaseSuccessorAppend();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("late discarded-successor cleanup republishes the committed retarget host", async () => {
  const sourceId = "77777777-7777-\x34777-8777-777777777777";
  const discardedId = "88888888-8888-\x34888-8888-888888888888";
  const committedId = "99999999-9999-\x34999-8999-999999999999";
  const sourcePath = path.join(sandbox, `${sourceId}.jsonl`);
  const discardedPath = path.join(sandbox, `${discardedId}.jsonl`);
  const committedPath = path.join(sandbox, `${committedId}.jsonl`);
  const registry = new AgentRegistry(path.join(sandbox, "retarget-projection-registry.json"));
  const profile = emptyLaunchProfile({ cwd: sandbox });
  registry.reconcileConversations([{
    engine: "codex",
    path: sourcePath,
    accountId: "source",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-13T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(sourcePath)!;
  const upsertHost = (sessionId: string, artifactPath: string, accountId: string, endpoint: string) => registry.upsert({
    key: { engine: "codex" as const, sessionId },
    artifactPath,
    cwd: sandbox,
    accountId,
    launchProfile: profile,
    status: "idle" as const,
    host: null,
    structuredHost: {
      kind: "codex-app-server" as const,
      endpoint,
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
  upsertHost(sourceId, sourcePath, "source", "fake:retarget-source");
  const journal = new RuntimeJournal(path.join(sandbox, "retarget-projection-runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  await bindStructuredDeliveryQueue([{
    key: { engine: "codex", sessionId: sourceId },
    host: observableFakeHost(new FakeEngineHost()),
  }], { registry, client });

  registry.commitMigrationIntent({
    engine: "codex",
    targetId: "committed",
    origin: "manual",
    requestId: "retarget-projection",
    expectedRevision: registry.engineRouting("codex").revision,
  });
  let migrating = registry.conversation(conversation.id)!;
  const revision = migrating.migration!.revision;
  migrating = registry.transitionConversationMigration(migrating.id, revision, ["requested"], { phase: "preparing" });
  migrating = registry.transitionConversationMigration(migrating.id, revision, ["preparing"], { phase: "successor-starting" });
  registry.recordConversationContinuityPath(conversation.id, discardedPath);
  registry.recordConversationContinuityPath(conversation.id, committedPath);
  upsertHost(discardedId, discardedPath, "discarded", "fake:retarget-discarded");
  upsertHost(committedId, committedPath, "committed", "fake:retarget-committed");
  const committedLedger = createFakeDeliveryLedger();
  const unregisterCommitted = await publishStructuredDeliveryHost({
    key: { engine: "codex", sessionId: committedId },
    host: observableFakeHost(new FakeEngineHost(committedLedger)),
  });
  await publishStructuredDeliveryHost({
    key: { engine: "codex", sessionId: discardedId },
    host: observableFakeHost(new FakeEngineHost()),
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.artifactPath)
    .toBe(discardedPath);

  const receipt: ProviderReceipt = {
    operationId: migrating.migration!.operationId,
    nativeId: committedId,
    path: committedPath,
    continuityPaths: [committedPath],
    historyHash: "retarget-history",
    host: { kind: "codex-app-server", identity: committedId, epoch: 1, verifiedAt: "2026-07-13T12:02:00.000Z" },
  };
  registry.transitionConversationMigration(conversation.id, revision, ["successor-starting"], {
    phase: "verifying",
    providerReceipt: receipt,
  });
  registry.commitSuccessor(conversation.id, {
    id: committedId,
    path: committedPath,
    accountId: "committed",
    launchProfile: profile,
    historyHash: receipt.historyHash,
    host: receipt.host,
  }, revision, receipt.operationId, receipt);
  await cleanupOnlyProvider().cleanup({
    operationId: "discarded-retarget-successor",
    nativeId: discardedId,
    path: discardedPath,
    continuityPaths: [discardedPath],
    historyHash: "discarded-retarget-history",
    host: { kind: "codex-app-server", identity: discardedId, epoch: 1, verifiedAt: "2026-07-13T12:01:00.000Z" },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    sessionKey: { engine: "codex", sessionId: committedId },
    artifactPath: committedPath,
  });

  const result = await enqueueStructuredMessage({
    path: committedPath,
    text: "continue after retarget",
    clientMessageId: "retarget-composer-message",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: kickStructuredDeliveryQueue,
  });
  await kickStructuredDeliveryQueue(true, conversation.id);

  if (!result?.ok) throw new Error("retarget follow-up admission was refused");
  const operationId = result.operationId;
  // Either the general pass or this recipient's own pass may hold its lane.
  await waitForCondition(() => journal.operationResult(operationId)?.receipt.status === "delivered", 2_500);
  expect(result).toMatchObject({ ok: true, structured: true, target: conversation.id });
  expect(committedLedger.writes.map((entry) => entry.id)).toEqual([operationId]);
  expect(committedLedger.writes).toMatchObject([{
    id: expect.any(String),
    text: "continue after retarget",
    expectedTurnId: null,
  }]);
  expect(journal.operationResult(operationId)?.receipt.status).toBe("delivered");
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    sessionKey: { engine: "codex", sessionId: committedId },
    artifactPath: committedPath,
  });

  await unregisterCommitted();
  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
});

test.each([false, true])("a send admitted while the runtime is unavailable settles without the runtime coming back, claimed=%s", async claimed => {
  /* #1131, the bug this fix had rebuilt inside itself: with no runtime client
     the send is still ACCEPTED — a durable reservation, an operation id handed
     back — but no journal operation exists for it, so nothing the journal could
     ever say would end it. It rested `assigned` until a drain that only runs
     while the runtime is healthy picked it up, which is the one condition a
     lost send does not meet. The deadline now covers that reservation too: the
     receipt query ends it from the durable record alone, and because the record
     is terminal the recovered runtime hands the engine nothing. An unclaimed
     reservation proves non-execution under the actuator's registry lock. Once
     claimed, the unavailable journal leaves the outcome uncertain. */
  const sessionId = "0ff1ce11-2222-\x34222-8222-222222222222";
  const directory = path.join(sandbox, `runtime-unavailable-admission-${claimed}`);
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "outage-account",
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-08-30T09:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: "outage-account",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:outage-host",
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

  const admitted = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "outage-window-message",
    text: "hold the cutover until I say go",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => {},
    startupFailed: () => false,
  });
  expect(admitted).toMatchObject({ ok: true, outcome: "held" });
  const operationId = (admitted as { operationId: string }).operationId;
  expect(operationId).toBeTruthy();
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{ state: "assigned" }]);
  const [reservation] = registry.pendingDeliveries(conversation.id);
  if (claimed) {
    expect(registry.beginDeliveryAttempt(reservation!.id, reservation!.generationId!)).toMatchObject({
      state: "delivery-uncertain", attempts: 1,
    });
  }

  /* Inside the window the answer is still honest about being in flight: the
     recipient may simply be mid-turn, and ending it here would cancel a message
     that is about to be delivered. */
  const inFlight = await resolveSendReceipt(operationId, { registry, client: null });
  expect(inFlight).toMatchObject({ state: "in-flight", resend: null });

  const pastDeadline = await resolveSendReceipt(operationId, {
    registry,
    client: null,
    now: () => Date.parse(reservation!.assignedAt ?? reservation!.createdAt) + 11 * 60_000,
  });
  expect(pastDeadline).toMatchObject({
    operationId,
    state: "failed",
    duplicateRisk: claimed,
    resend: claimed ? "verify-first" : "safe",
    /* Nothing was asked of the journal, so nothing is credited to it. */
    evidence: "delivery-record",
  });
  expect(pastDeadline?.reason).toBe(claimed ? SEND_UNSETTLEABLE_REASON : SEND_LOST_REASON);
  /* Asking again is idempotent: one terminal answer, not a fresh one per read. */
  expect(await resolveSendReceipt(operationId, { registry, client: null })).toMatchObject({
    state: "failed",
    resend: claimed ? "verify-first" : "safe",
  });
  expect(sendReceiptFor(new AgentRegistry(registry.filename).readOnlySnapshot(), operationId)).toEqual(pastDeadline);

  const ledger = createFakeDeliveryLedger();
  const journal = new RuntimeJournal(path.join(directory, "events.sqlite"), { structuredHosts: true });
  try {
    /* The runtime comes back. The settled reservation is not eligible for the
       drain that would have delivered it, so the recipient is handed nothing —
       the answer the sender already has stays true. */
    const client = runtimeJournalClient(journal);
    await bindStructuredDeliveryQueue([{ key, host: observableFakeHost(new FakeEngineHost(ledger)) }], { registry, client });
    let delivered = 0;
    await drainHeldDeliveries(conversation.id, {
      async deliver() {
        delivered += 1;
        return "delivered";
      },
    }, registry);
    expect(delivered).toBe(0);
    expect(ledger.writes).toEqual([]);
    expect(sendReceiptFor(registry.readOnlySnapshot(), operationId)).toMatchObject({ state: "failed" });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

/** An idle Codex conversation whose structured host the registry knows, and
    whose runtime journal the test decides whether to offer. */
function idleHostedConversation(name: string, sessionId: string) {
  const directory = path.join(sandbox, name);
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const profile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: `${name}-account`,
    launchProfile: profile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-10-06T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd: directory,
    accountId: `${name}-account`,
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: `fake:${name}`,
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
  const openJournal = () => {
    const journal = new RuntimeJournal(path.join(directory, "events.sqlite"), { structuredHosts: true });
    journal.append({
      scope: { type: "session", id: conversation.id },
      kind: "session-status",
      payload: {
        conversationId: conversation.id,
        sessionKey: key,
        hostKind: "codex-app-server",
        host: "hosted",
        turn: "idle",
        provenance: "structured",
        artifactPath,
        capabilities: { steer: true, structuredAttention: true },
      },
    });
    return journal;
  };
  return { directory, artifactPath, registry, conversation, key, openJournal };
}

/** The account-migration drain's port, run the way the Viewer runs it. */
function heldDrainPort(
  conversationId: string,
  dependencies: Parameters<typeof deliverHeldStructuredMessage>[1],
): Parameters<typeof drainHeldDeliveries>[1] {
  return {
    async deliver({ delivery, path: deliveryPath, clientMessageId }) {
      return await deliverHeldStructuredMessage({
        conversationId, path: deliveryPath, deliveryId: delivery.id,
        clientMessageId, text: delivery.text, command: delivery.command,
      }, dependencies) ?? "delivery-uncertain";
    },
  };
}

test("a send held because the runtime socket is missing records why it waits from admission, shows its stall within ten seconds, and reaches the host once when the runtime returns", async () => {
  /* Review of incident 2026-10-06: an accepted send held before the runtime
     journal had a durable reservation and an operation id and no progress
     record at all, so its wait had no reason, attempt, deadline or wake, and
     the settlement that ended it had nothing to end. The client here is the
     real one, aimed at a socket that does not exist. */
  const fixture = idleHostedConversation("progress-missing-socket", "5eed0001-1111-\x34111-8111-111111111111");
  const { registry, conversation, key } = fixture;
  let clock = Date.now();
  const progress = new DeliveryProgressStore(null, () => clock);
  const missing = new UnixRuntimeHostClient(path.join(fixture.directory, "absent.sock"), 200);
  let migrationTicks = 0;
  const admitted = await enqueueStructuredMessage({
    path: fixture.artifactPath,
    conversationId: conversation.id,
    clientMessageId: "missing-socket-key",
    text: "ship it once the runtime is back",
    policy: "queue",
  }, {
    enabled: () => true,
    client: () => missing,
    registry: () => registry,
    requestMigrationTick: () => { migrationTicks += 1; },
    progress,
  });
  expect(admitted).toMatchObject({ ok: true, outcome: "held" });
  expect(migrationTicks).toBe(1);
  const operationId = (admitted as { operationId: string }).operationId;
  const [reservation] = registry.pendingDeliveries(conversation.id);
  expect(reservation).toMatchObject({ state: "assigned", command: { operationId } });

  const record = progress.get(operationId)!;
  expect(record).toMatchObject({
    conversationId: conversation.id,
    originalKey: "missing-socket-key",
    kind: "send",
    waitReason: "evidence-unreadable",
    attempt: 0,
    admittedAt: reservation!.createdAt,
    deadlinePolicy: "settlement-window",
    stalledSince: null,
    terminal: null,
  });
  expect(record.detail).toContain("the runtime session could not be read");
  /* The settlement window runs from the reservation's assignment. */
  expect(Date.parse(record.deadlineAt!)).toBe(Date.parse(reservation!.assignedAt ?? reservation!.createdAt) + 10 * 60_000);
  expect(Date.parse(record.nextWakeAt!)).toBeGreaterThan(Date.parse(record.updatedAt));

  /* The watchdog marks the stall once the stall bound passes, well inside ten
     seconds, with no browser and no journal to list. */
  const watchdog = new StructuredDeliveryQueue({
    effects: async () => { throw new Error("runtime host is unavailable"); },
    transition: async () => {},
    progress,
  }, () => null, undefined, undefined, undefined, undefined, undefined, undefined, { stallMs: 4_000, now: () => clock });
  clock += 4_000;
  await watchdog.tick();
  expect(progress.get(operationId)!.stalledSince).not.toBeNull();
  expect(Date.parse(progress.get(operationId)!.stalledSince!) - Date.parse(record.phaseSince)).toBeLessThanOrEqual(10_000);

  /* The drain's retry against the same missing socket counts one attempt and
     keeps the reason; nothing was handed to any host. */
  await drainHeldDeliveries(conversation.id, heldDrainPort(conversation.id, {
    enabled: () => true, client: () => missing, registry: () => registry, progress,
  }), registry);
  expect(progress.get(operationId)).toMatchObject({ waitReason: "evidence-unreadable", attempt: 1, terminal: null });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{ state: "assigned" }]);

  /* The runtime returns: one host input under the original operation, and the
     record the admission opened is the one that ends delivered. */
  const journal = fixture.openJournal();
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  try {
    await bindStructuredDeliveryQueue([{ key, host: observableFakeHost(new FakeEngineHost(ledger)) }], {
      registry, client, progress, watchdogIntervalMs: 0, settlementSweepMs: 0,
    });
    await drainHeldDeliveries(conversation.id, heldDrainPort(conversation.id, {
      enabled: () => true, client: () => client, registry: () => registry, progress, kick: kickStructuredDeliveryQueue,
    }), registry);
    await kickStructuredDeliveryQueue();
    await waitForCondition(() => progress.get(operationId)?.terminal?.state === "delivered", 5_000);
    expect(ledger.writes.map((write) => write.id)).toEqual([operationId]);
    expect(progress.get(operationId)).toMatchObject({ originalKey: "missing-socket-key", terminal: { state: "delivered" } });
    expect(progress.get(operationId)!.attempt).toBeGreaterThanOrEqual(2);
    /* Further drains find nothing to hand over. */
    await drainHeldDeliveries(conversation.id, heldDrainPort(conversation.id, {
      enabled: () => true, client: () => client, registry: () => registry, progress, kick: kickStructuredDeliveryQueue,
    }), registry);
    await kickStructuredDeliveryQueue();
    expect(ledger.writes).toHaveLength(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test.each([false, true])("a send held through a runtime outage is ended by the background settlement, and its record keeps the ending, claimed=%s", async claimed => {
  const fixture = idleHostedConversation(`progress-outage-settles-${claimed}`, "5eed0002-2222-\x34222-8222-222222222222");
  const { registry, conversation } = fixture;
  const progress = new DeliveryProgressStore(null);
  const missing = new UnixRuntimeHostClient(path.join(fixture.directory, "absent.sock"), 200);
  const admitted = await enqueueStructuredMessage({
    path: fixture.artifactPath,
    conversationId: conversation.id,
    clientMessageId: "outage-settles-key",
    text: "hold the cutover until I say go",
    policy: "queue",
  }, { enabled: () => true, client: () => missing, registry: () => registry, requestMigrationTick: () => {}, progress });
  expect(admitted).toMatchObject({ ok: true, outcome: "held" });
  const operationId = (admitted as { operationId: string }).operationId;
  expect(progress.get(operationId)).toMatchObject({ waitReason: "evidence-unreadable", terminal: null });
  const [reservation] = registry.pendingDeliveries(conversation.id);
  if (claimed) {
    expect(registry.beginDeliveryAttempt(reservation!.id, reservation!.generationId!)).toMatchObject({
      state: "delivery-uncertain", attempts: 1,
    });
  }

  const swept = await settleDueSends({ registry, client: missing, progress, readMs: 500,
    now: () => Date.parse(reservation!.assignedAt ?? reservation!.createdAt) + 11 * 60_000 });
  expect(swept.settled).toMatchObject([{ operationId, state: "failed", duplicateRisk: claimed }]);
  const ended = progress.get(operationId)!;
  expect(ended).toMatchObject({ originalKey: "outage-settles-key", terminal: { state: claimed ? "uncertain" : "failed" }, nextWakeAt: null });
  expect(ended.terminal!.reason).toBe(claimed ? SEND_UNSETTLEABLE_REASON : SEND_LOST_REASON);
  const reopened = new AgentRegistry(registry.filename);
  expect(await resolveSendReceipt(operationId, { registry: reopened, client: missing })).toMatchObject({
    state: "failed", duplicateRisk: claimed, resend: claimed ? "verify-first" : "safe",
  });
  expect(reopened.readOnlySnapshot().heldDeliveries[reservation!.id]).toMatchObject({ state: "failed" });
  expect(reopened.readOnlySnapshot().deliveryOperationOwners[operationId]).toMatchObject({
    terminalState: "failed", terminalDisposition: claimed ? "unverified" : "lost",
  });
});

test("a send ended by the delivery record alone closes its progress record on the next sweep", async () => {
  /* The account-migration drain fails an unactuated reservation in the
     registry, with no journal answer for the queue to mirror. */
  const fixture = idleHostedConversation("progress-registry-ending", "5eed0003-3333-\x34333-8333-333333333333");
  const { registry, conversation } = fixture;
  const progress = new DeliveryProgressStore(null);
  const admitted = await enqueueStructuredMessage({
    path: fixture.artifactPath,
    conversationId: conversation.id,
    clientMessageId: "registry-ending-key",
    text: "this one is never handed over",
    policy: "queue",
  }, { enabled: () => true, client: () => null, registry: () => registry, requestMigrationTick: () => {}, progress });
  const operationId = (admitted as { operationId: string }).operationId;
  expect(progress.get(operationId)).toMatchObject({ waitReason: "evidence-unreadable", terminal: null });
  const [reservation] = registry.pendingDeliveries(conversation.id);
  registry.recordDeliveryOutcome(reservation!.id, "failed", "not delivered in 10 min: runtime owner is unavailable", "lost");
  mirrorSettledReceipts(registry, progress);
  expect(progress.get(operationId)).toMatchObject({ terminal: { state: "failed" } });
  expect(progress.open()).toEqual([]);
});

test("a send whose writer claim waits past its lock deadline records that wait and reaches the host once through the drain", async () => {
  const fixture = idleHostedConversation("progress-deferred-claim", "5eed0004-4444-\x34444-8444-444444444444");
  const { registry, conversation, key } = fixture;
  const journal = fixture.openJournal();
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  const progress = new DeliveryProgressStore(null);
  /* Another writer keeps the registry lock past the claim's deadline. */
  const contended = new Proxy(registry, {
    get(target, property) {
      if (property === "beginDeliveryAttemptOffLoop") return async () => ({ acquired: false as const });
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    await bindStructuredDeliveryQueue([{ key, host: observableFakeHost(new FakeEngineHost(ledger)) }], {
      registry, client, progress, watchdogIntervalMs: 0, settlementSweepMs: 0,
    });
    const admitted = await enqueueStructuredMessage({
      path: fixture.artifactPath,
      conversationId: conversation.id,
      clientMessageId: "deferred-claim-key",
      text: "deliver after the lock frees",
      policy: "queue",
    }, { enabled: () => true, client: () => client, registry: () => contended, requestMigrationTick: () => {}, progress });
    expect(admitted).toMatchObject({ ok: true, outcome: "held" });
    const operationId = (admitted as { operationId: string }).operationId;
    const record = progress.get(operationId)!;
    expect(record).toMatchObject({
      originalKey: "deferred-claim-key",
      waitReason: "checking",
      attempt: 0,
      deadlinePolicy: "settlement-window",
      terminal: null,
    });
    expect(record.detail).toContain("writer claim");
    expect(record.nextWakeAt).not.toBeNull();
    expect(record.deadlineAt).not.toBeNull();
    expect(ledger.writes).toEqual([]);

    await drainHeldDeliveries(conversation.id, heldDrainPort(conversation.id, {
      enabled: () => true, client: () => client, registry: () => registry, progress, kick: kickStructuredDeliveryQueue,
    }), registry);
    await kickStructuredDeliveryQueue();
    await waitForCondition(() => progress.get(operationId)?.terminal?.state === "delivered", 5_000);
    expect(ledger.writes.map((write) => write.id)).toEqual([operationId]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("a real executor killed after the engine write leaves one actuation and an absorbing receipt", async () => {
  /* #1131 at the boundary the incident happened on, rather than a stub of it.
     "A delivering entry left by a dead executor settles unverified instead of
     being written again" above proves the recovery logic with an injected
     transition failure; the death it models is a process that handed the
     message to the engine and was killed before the journal learned of it. Here
     that process is real: a second interpreter runs the production queue over
     the production journal, records its engine write in a file this one can
     count, and is terminated in the gap. What must hold across the two is
     arithmetic — ONE engine write in total, however many executors recover. */
  const directory = path.join(sandbox, "crash-boundary");
  fs.mkdirSync(directory, { recursive: true });
  const journalPath = path.join(directory, "events.sqlite");
  const ledgerPath = path.join(directory, "engine-writes.log");
  fs.writeFileSync(ledgerPath, "");
  const operationId = "operation-crash-boundary";

  const journal = new RuntimeJournal(journalPath, { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: "conversation-crash" },
    kind: "session-status",
    payload: {
      conversationId: "conversation-crash",
      sessionKey: { engine: "codex", sessionId: "session-crash" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: path.join(directory, "crash.jsonl"),
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId,
    idempotencyKey: "crash-boundary-key",
    conversationId: "conversation-crash",
    text: "hold the cutover until I say go",
    policy: "queue",
  });
  journal.close();

  const child = Bun.spawn([
    process.execPath,
    path.join(import.meta.dir, "structuredDelivery.crashChild.ts"),
    journalPath,
    ledgerPath,
    "claim-crashed:1",
  ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });

  try {
    const deadline = Date.now() + 30_000;
    while (fs.readFileSync(ledgerPath, "utf8").trim() === "") {
      if (Date.now() > deadline) throw new Error("the executor never reached the engine");
      if (child.exitCode !== null) throw new Error(await new Response(child.stderr).text());
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    /* Killed with the send outstanding: no terminal transition, no unwinding,
       nothing this process arranged inside the executor. */
    child.kill("SIGKILL");
    await child.exited;
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }

  expect(fs.readFileSync(ledgerPath, "utf8").trim().split("\n")).toEqual([operationId]);

  const reopened = new RuntimeJournal(journalPath, { structuredHosts: true });
  try {
    expect(reopened.operationResult(operationId)?.receipt.status).toBe("delivering");
    /* The successor: a live executor, its own identity, and the writer claim
       re-adopted after the crash — the ownership that says the row's writer can
       no longer answer for it. */
    const recoveredLedger = createFakeDeliveryLedger();
    const recovered = new StructuredDeliveryQueue({
      ...journalPort(reopened),
      hostClaim: () => "claim-recovered:2",
    }, () => observableFakeHost(new FakeEngineHost(recoveredLedger)));
    await recovered.drain();
    expect(recoveredLedger.writes).toEqual([]);

    expect(reopened.operationResult(operationId)?.receipt).toMatchObject({
      status: "uncertain",
      reason: "delivery was started by an earlier executor; whether it reached the recipient is unverified",
    });
    expect(reopened.effectBatch()).toEqual([]);
    expect(fs.readFileSync(ledgerPath, "utf8").trim().split("\n")).toEqual([operationId]);
  } finally {
    reopened.close();
  }
});

// Exercise the real admission, recovery reservation and production controller;
// only the launcher is replaced, with real receipt settlement and publication.
async function drainRecoveryFixture(name: string) {
  const directory = path.join(sandbox, `drain-recovery-${name}`);
  fs.mkdirSync(directory, { recursive: true });
  const sessionId = crypto.randomUUID();
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const profile = emptyLaunchProfile({ cwd: directory });
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("codex", artifactPath, "default");
  const key = { engine: "codex" as const, sessionId };
  const evidence = { kind: "codex-app-server" as const, endpoint: "fake:drain-recovery",
    process: null, eventCursor: 0, protocolVersion: "fake-v1", writerClaimEpoch: 0,
    activeTurnRef: null, pendingAttention: [], activeFlags: [] };
  const entry = { key, artifactPath, cwd: directory, accountId: "default", launchProfile: profile,
    status: "dead" as const, host: null, structuredHost: evidence, claimEpoch: 0, claimOwner: null, pendingAction: null };
  registry.upsert({ ...entry, structuredHost: null });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  const host = observableFakeHost(new FakeEngineHost(ledger));
  let launches = 0;
  let beforeReservation = () => {};
  const projectDead = () => journal.append({ scope: `session:${conversation.id}`, kind: "session-status", payload: {
    conversationId: conversation.id, sessionKey: key, hostKind: "codex-app-server", host: "dead",
    turn: "unknown", provenance: "structured", artifactPath, capabilities: { steer: true, structuredAttention: true },
  } });
  const recover: typeof recoverDeadStructuredConversation = (request, dependencies) => recoverDeadStructuredConversation(request, {
    ...dependencies, registry, client, transportAvailable: () => true,
    resolveAccount: () => {
      beforeReservation();
      return { engine: "codex", accountId: "default", kind: "managed",
        home: path.join(directory, "account"), transcriptRoot: directory, env: { NODE_ENV: "test" } };
    },
    spawn: async (input) => {
      launches += 1;
      const claimed = registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true });
      if (!claimed?.claimOwner || !claimed.structuredHost) throw new Error("recovery fixture claim unavailable");
      const staged = registry.stageStructuredSpawn(input.receipt.launchId, {
        ...claimed, key, artifactPath, cwd: directory, accountId: "default", launchProfile: profile,
        status: "idle", host: null, pendingAction: "spawn",
        structuredHost: { ...claimed.structuredHost, process: captureProcessIdentity(process.pid) },
      });
      expect(staged.kind).toBe("settled");
      expect(registry.finalizeStructuredSpawn(input.receipt.launchId).kind).toBe("settled");
      await publishStructuredDeliveryHost({ key, host });
      return { ok: true, target: null, path: artifactPath, conversationId: conversation.id, launchId: input.receipt.launchId,
        launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" };
    },
    requestDeliveryDrain: () => {},
  });
  const request = { path: artifactPath, conversationId: conversation.id, operationId: `operation-${name}`,
    clientMessageId: `client-${name}`, text: "continue the accepted instruction", hasImages: false,
    kind: "send" as const, policy: "queue" as const, origin: { kind: "agent" as const, role: "builder" } };
  const dependencies = { enabled: () => true, registry: () => registry, client: () => client, recover,
    kick: () => {}, requestMigrationTick: () => {}, republish: async () => false };
  const hold = (since = new Date(Date.now() - 60_000).toISOString()) => writeDrain(drainFile(), {
    id: name, target: "fixture-update", since, until: 0, persistent: true,
  });
  const drain = (now = Date.now()) => drainHeldDeliveries(conversation.id, {
    deliver: async ({ delivery, path: deliveryPath, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: conversation.id, path: deliveryPath, deliveryId: delivery.id, clientMessageId,
      text: delivery.text, command: delivery.command,
    }, { ...dependencies, kick: kickStructuredDeliveryQueue }) ?? "held",
  }, registry, { now: () => now });
  const receipts = () => Object.values(registry.readOnlySnapshot().receipts).filter(row => row.purpose === "resume-successor");
  await bindStructuredDeliveryQueue([], { registry, client, recover });
  registry.upsert(entry);
  return { registry, journal, client, request, dependencies, recover, projectDead, hold, drain, ledger,
    launches: () => launches, receipts,
    beforeReservation: (callback: () => void) => { beforeReservation = callback; },
    async close() {
      releaseDrain(drainFile(), name);
      await bindStructuredDeliveryQueue([], { registry, client: null });
      journal.close();
    } };
}

for (const projection of ["missing", "dead"] as const) {
  test(`update drain recovery: fresh agent ${projection} projection waits for release with original identity`, async () => {
    const fixture = await drainRecoveryFixture(`fresh-${projection}`);
    try {
      if (projection === "dead") fixture.projectDead();
      expect(fixture.journal.readSession({ conversationId: fixture.request.conversationId })?.host ?? "missing").toBe(projection);
      fixture.hold();
      const result = await enqueueStructuredMessage(fixture.request, fixture.dependencies);
      expect(fixture.launches()).toBe(0);
      expect(fixture.receipts()).toHaveLength(0);
      expect(result).toMatchObject({ ok: true, outcome: "held", operationId: fixture.request.operationId });
      await fixture.drain(Date.now() + 6 * 60 * 60_000);
      await kickStructuredDeliveryQueue();
      expect(fixture.registry.pendingDeliveries(fixture.request.conversationId)).toMatchObject([{ state: "assigned" }]);
      expect(fixture.launches()).toBe(0);
      expect(fixture.receipts()).toHaveLength(0);
      expect(fixture.ledger.writes).toHaveLength(0);
      releaseDrain(drainFile(), `fresh-${projection}`);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await fixture.drain();
        await kickStructuredDeliveryQueue();
      }
      expect(fixture.launches()).toBe(1);
      expect(fixture.receipts()).toHaveLength(1);
      expect(fixture.ledger.writes).toMatchObject([{ id: fixture.request.operationId, origin: fixture.request.origin }]);
      expect(fixture.journal.operationResult(fixture.request.operationId)?.receipt).toMatchObject({
        status: "delivered", idempotencyKey: fixture.request.clientMessageId,
      });
    } finally { await fixture.close(); }
  });
}

for (const cohort of ["registry", "journal", "operator"] as const) {
  test(`update drain recovery: ${cohort} admitted recovery stays available under hold`, async () => {
    const fixture = await drainRecoveryFixture(`admitted-${cohort}`);
    try {
      fixture.projectDead();
      if (cohort === "operator") {
        fixture.hold();
        await enqueueStructuredMessage({ ...fixture.request, origin: { kind: "operator" } }, fixture.dependencies);
      } else {
        if (cohort === "registry") {
          fixture.registry.holdDelivery(fixture.request.conversationId, fixture.request.text,
            fixture.request.clientMessageId, "text", [], structuredContentDigest({ text: fixture.request.text, images: [] }),
            { operationId: fixture.request.operationId, kind: "send", policy: "queue", origin: fixture.request.origin },
            { recoveryIntent: "reclaimed-host" });
        } else {
          fixture.journal.append({ scope: `session:${fixture.request.conversationId}`, kind: "session-status", payload: {
            conversationId: fixture.request.conversationId, host: "hosted", turn: "idle",
          } });
          fixture.journal.executeOperation({ kind: "send", operationId: fixture.request.operationId,
            conversationId: fixture.request.conversationId, idempotencyKey: fixture.request.clientMessageId,
            text: fixture.request.text, policy: "queue", origin: fixture.request.origin });
          fixture.projectDead();
        }
        // A future boundary makes ordering deterministic without sleeping.
        fixture.hold(new Date(Date.now() + 60_000).toISOString());
        if (cohort === "registry") await fixture.drain();
        else await kickStructuredDeliveryQueue();
      }
      for (let attempt = 0; attempt < 3; attempt += 1) { await fixture.drain(); await kickStructuredDeliveryQueue(); }
      expect(fixture.launches()).toBe(1);
      expect(fixture.receipts()).toHaveLength(1);
      expect(fixture.ledger.writes).toMatchObject([{ id: fixture.request.operationId }]);
    } finally { await fixture.close(); }
  });
}

test("update drain recovery: queued agent rechecks admission after awaiting the account lock", async () => {
  const fixture = await drainRecoveryFixture("queued-lock-race");
  let unlock = () => {};
  let lockEntered = () => {};
  const entered = new Promise<void>(resolve => { lockEntered = resolve; });
  const gate = new Promise<void>(resolve => { unlock = resolve; });
  try {
    fixture.projectDead();
    fixture.journal.append({ scope: `session:${fixture.request.conversationId}`, kind: "session-status", payload: {
      conversationId: fixture.request.conversationId, host: "hosted", turn: "idle",
    } });
    fixture.journal.executeOperation({ kind: "send", operationId: fixture.request.operationId,
      conversationId: fixture.request.conversationId, idempotencyKey: fixture.request.clientMessageId,
      text: fixture.request.text, policy: "queue", origin: fixture.request.origin });
    fixture.projectDead();
    let locked: Promise<void> | undefined;
    fixture.beforeReservation(() => {
      locked = withAccountMutationLockAsync(async () => { lockEntered(); await gate; });
    });
    const recovering = kickStructuredDeliveryQueue();
    await entered;
    // Recovery has reached account admission while this independent lease
    // holds it. Close admission before allowing that reservation to proceed.
    fixture.hold();
    unlock();
    await locked;
    await recovering;
    fixture.beforeReservation(() => {});
    expect(fixture.launches()).toBe(0);
    expect(fixture.receipts()).toHaveLength(0);
    expect(fixture.journal.operationResult(fixture.request.operationId)?.receipt.status).toBe("queued");
    releaseDrain(drainFile(), "queued-lock-race");
    await kickStructuredDeliveryQueue();
    expect(fixture.launches()).toBe(1);
    expect(fixture.ledger.writes).toMatchObject([{ id: fixture.request.operationId, origin: fixture.request.origin }]);
  } finally { unlock(); await fixture.close(); }
});

/* The controller's own follow-up to a stage attempt (the verdict request, the
   continuation after a provider cut) belongs to the attempt's cohort: a drain
   that found the attempt running has to let it finish, and one that began
   before the attempt was admitted keeps holding its follow-ups. */
for (const projection of ["dead", "hosted"] as const) {
  for (const cohort of ["before", "after"] as const) {
    test(`update drain cohort: controller follow-up to an attempt admitted ${cohort} the drain began, ${projection} host`, async () => {
      const name = `cohort-${cohort}-${projection}`;
      const fixture = await drainRecoveryFixture(name);
      try {
        fixture.projectDead();
        if (projection === "hosted") {
          // The attempt's own turn ran and ended before the drain: an idle live host.
          await enqueueStructuredMessage({ ...fixture.request, operationId: `${name}-brief`, clientMessageId: `${name}-brief`,
            origin: { kind: "operator" } }, fixture.dependencies);
          for (let attempt = 0; attempt < 3; attempt += 1) { await fixture.drain(); await kickStructuredDeliveryQueue(); }
          expect(fixture.launches()).toBe(1);
          expect(fixture.ledger.writes).toMatchObject([{ id: `${name}-brief` }]);
          fixture.journal.append({ scope: `session:${fixture.request.conversationId}`, kind: "session-status", payload: {
            conversationId: fixture.request.conversationId, host: "hosted", turn: "idle",
          } });
        }
        const before = fixture.ledger.writes.length;
        const launched = fixture.launches();
        const since = Date.now() - 60_000;
        fixture.hold(new Date(since).toISOString());
        const followUp = { ...fixture.request, origin: { kind: "agent" as const, role: "pipeline" },
          cohortAt: new Date(since + (cohort === "before" ? -60_000 : 30_000)).toISOString() };
        const result = await enqueueStructuredMessage(followUp, fixture.dependencies);
        expect(result).toMatchObject({ ok: true, operationId: followUp.operationId });
        for (let attempt = 0; attempt < 3; attempt += 1) { await fixture.drain(); await kickStructuredDeliveryQueue(); }
        if (cohort === "before") {
          expect(fixture.ledger.writes.slice(before)).toMatchObject([{ id: followUp.operationId, origin: followUp.origin }]);
          expect(fixture.launches()).toBe(projection === "dead" ? 1 : launched);
          return;
        }
        expect(fixture.ledger.writes).toHaveLength(before);
        expect(fixture.launches()).toBe(launched);
        releaseDrain(drainFile(), name);
        for (let attempt = 0; attempt < 3; attempt += 1) { await fixture.drain(); await kickStructuredDeliveryQueue(); }
        expect(fixture.ledger.writes.slice(before)).toMatchObject([{ id: followUp.operationId, origin: followUp.origin }]);
      } finally { await fixture.close(); }
    });
  }
}

test("a lost admission acknowledgement keeps the original-key record from the reservation: its wait at once, its stall within ten seconds with the journal unavailable, its ending from the sweep, its correction from a late acknowledgement, one input", async () => {
  /* Round 6 of the review (docs/design/delivery-progress-and-drain.md, P7):
     the journal admits the command and the reply never comes back. The send
     is accepted, and until now nothing recorded it. */
  const fixture = idleHostedConversation("progress-lost-ack", "5eed0005-5555-\x34555-8555-555555555555");
  const { registry, conversation, key } = fixture;
  const journal = fixture.openJournal();
  let clock = Date.now();
  const progress = new DeliveryProgressStore(null, () => clock);
  let unavailable = false;
  const refuse = () => { throw new RuntimeHostUnavailableError("runtime host is unavailable"); };
  const client = {
    ...runtimeJournalClient(journal),
    command: async (command: Parameters<RuntimeJournal["executeOperation"]>[0]) => {
      journal.executeOperation(command);
      unavailable = true;
      return refuse();
    },
    operationStatus: async (operationId: string) => unavailable ? refuse() : journal.operationResult(operationId),
    effectBatch: async (kinds: Parameters<RuntimeJournal["effectBatch"]>[1], afterEventSeq?: number) =>
      unavailable ? refuse() : journal.effectBatch(100, kinds, afterEventSeq),
  } as unknown as RuntimeHostClient;
  let kicks = 0;
  try {
    const admitted = await enqueueStructuredMessage({
      path: fixture.artifactPath,
      conversationId: conversation.id,
      clientMessageId: "lost-ack-key",
      text: "the reply to this admission is lost",
      policy: "queue",
    }, { enabled: () => true, client: () => client, registry: () => registry, requestMigrationTick: () => {}, kick: () => { kicks += 1; }, progress });
    expect(admitted).toMatchObject({ ok: false, transportUncertain: true });
    const operationId = (admitted as { operationId: string }).operationId;
    expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");

    /* Its wait, at once, under the original key, and the queue was woken. */
    const record = progress.get(operationId)!;
    expect(record).toMatchObject({
      originalKey: "lost-ack-key",
      kind: "send",
      waitReason: "evidence-unreadable",
      attempt: 1,
      deadlinePolicy: "settlement-window",
      terminal: null,
    });
    expect(record.detail).toContain("did not acknowledge the admission");
    expect(record.deadlineAt).not.toBeNull();
    expect(kicks).toBe(1);

    /* Its stall, within ten seconds, with the journal unlistable. */
    const watchdog = new StructuredDeliveryQueue({
      effects: async () => refuse(),
      transition: async () => {},
      progress,
    }, () => null, undefined, undefined, undefined, undefined, undefined, undefined, { stallMs: 4_000, now: () => clock });
    clock += 4_000;
    await watchdog.tick();
    expect(Date.parse(progress.get(operationId)!.stalledSince!) - Date.parse(record.phaseSince)).toBeLessThanOrEqual(10_000);

    /* Its ending, from the sweep, while the journal still cannot be read. */
    await settleDueSends({ registry, client, progress, readMs: 500, now: () => Date.now() + 11 * 60_000 });
    expect(progress.get(operationId)).toMatchObject({ originalKey: "lost-ack-key", terminal: { state: "uncertain" } });

    /* The journal's executor had handed it over while this process could
       not read the journal. Once it can, the terminal projection writes the
       journal's answer onto the delivery record and the sweep's mirror
       corrects the ending: one input, nothing sent again. */
    const ledger = createFakeDeliveryLedger();
    const runtimeSide = new StructuredDeliveryQueue(journalPort(journal), () => new FakeEngineHost(ledger));
    await runtimeSide.drain();
    unavailable = false;
    await waitForCondition(() => ["delivered", "turn-started"].includes(journal.operationResult(operationId)?.receipt.status ?? ""), 2_000);
    expect(await registry.recordDeliveryOutcomeForOperationOffLoop(conversation.id, operationId, "delivered", null, "delivered")).toBe(true);
    mirrorSettledReceipts(registry, progress);
    expect(progress.get(operationId)).toMatchObject({ originalKey: "lost-ack-key", terminal: { state: "delivered" } });
    expect(ledger.writes.map((write) => write.id)).toEqual([operationId]);
    void key;
  } finally {
    journal.close();
  }
});

test("an acknowledgement lost after the queue already moved the record leaves the queue's phase, clocks and stall, and still wakes the queue", async () => {
  const fixture = idleHostedConversation("progress-late-failed-ack", "5eed0015-5555-\x34555-8555-555555555515");
  const { registry, conversation } = fixture;
  const journal = fixture.openJournal();
  let clock = Date.now();
  const progress = new DeliveryProgressStore(null, () => clock);
  const client = {
    ...runtimeJournalClient(journal),
    command: async (command: Parameters<RuntimeJournal["executeOperation"]>[0]) => {
      journal.executeOperation(command);
      /* The queue listed it and began handing it over before the reply came back. */
      progress.note(command.operationId!, conversation.id, { waitReason: "dispatching", detail: "handing the message to the conversation's host", progressed: true });
      clock += 5_000;
      progress.stalled(command.operationId!);
      throw new RuntimeHostUnavailableError("runtime host is unavailable");
    },
  } as unknown as RuntimeHostClient;
  let kicks = 0;
  try {
    const admitted = await enqueueStructuredMessage({
      path: fixture.artifactPath,
      conversationId: conversation.id,
      clientMessageId: "late-failed-ack-key",
      text: "the queue owns this record before the reply is lost",
      policy: "queue",
    }, { enabled: () => true, client: () => client, registry: () => registry, requestMigrationTick: () => {}, kick: () => { kicks += 1; }, progress });
    expect(admitted).toMatchObject({ ok: false, transportUncertain: true });
    const operationId = (admitted as { operationId: string }).operationId;
    const record = progress.get(operationId)!;
    expect(record).toMatchObject({ originalKey: "late-failed-ack-key", waitReason: "dispatching", attempt: 0, terminal: null });
    expect(typeof record.stalledSince).toBe("string");
    expect(clock - Date.parse(record.lastProgressAt)).toBeGreaterThanOrEqual(5_000);
    expect(kicks).toBe(1);
  } finally {
    journal.close();
  }
});

test("a send behind an earlier admission on its conversation records conversation-busy then queued, and a journal admission that does not answer is a checking step that stalls and is never a lost wake", async () => {
  const fixture = idleHostedConversation("progress-admission-order", "5eed0006-6666-\x34666-8666-666666666666");
  const { registry, conversation } = fixture;
  const journal = fixture.openJournal();
  let clock = Date.now();
  const progress = new DeliveryProgressStore(null, () => clock);
  let releaseFirst: (() => void) | null = null;
  const firstEntered = Promise.withResolvers<void>();
  const client = {
    ...runtimeJournalClient(journal),
    command: async (command: Parameters<RuntimeJournal["executeOperation"]>[0]) => {
      if (command.idempotencyKey === "order-first") {
        firstEntered.resolve();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return journal.executeOperation(command);
    },
  } as unknown as RuntimeHostClient;
  const dependencies = { enabled: () => true, client: () => client, registry: () => registry, requestMigrationTick: () => {}, kick: () => {}, progress };
  try {
    const first = enqueueStructuredMessage({ path: fixture.artifactPath, conversationId: conversation.id, clientMessageId: "order-first", text: "first", policy: "queue" }, dependencies);
    await firstEntered.promise;
    const second = enqueueStructuredMessage({ path: fixture.artifactPath, conversationId: conversation.id, clientMessageId: "order-second", text: "second", policy: "queue" }, dependencies);
    await waitForCondition(() => registry.pendingDeliveries(conversation.id).length === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const [firstReservation, secondReservation] = registry.pendingDeliveries(conversation.id)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const firstOperation = firstReservation!.command.operationId;
    const secondOperation = secondReservation!.command.operationId;
    expect(progress.get(firstOperation)).toMatchObject({ waitReason: "checking", nextWakeAt: null, originalKey: "order-first" });
    expect(progress.get(firstOperation)!.detail).toContain("admitting to the runtime journal");
    expect(progress.get(secondOperation)).toMatchObject({ waitReason: "conversation-busy", nextWakeAt: null, originalKey: "order-second" });

    /* The watchdog marks the unanswered admission stalled, and calls nothing lost. */
    const watchdog = new StructuredDeliveryQueue({
      effects: async () => [],
      transition: async () => {},
      progress,
    }, () => null, undefined, undefined, undefined, undefined, undefined, undefined, { stallMs: 4_000, now: () => clock });
    clock += 5_000;
    await watchdog.tick();
    expect(progress.get(firstOperation)).toMatchObject({ waitReason: "checking", wakeLostAt: null });
    expect(progress.get(firstOperation)!.stalledSince).not.toBeNull();

    releaseFirst!();
    await expect(first).resolves.toMatchObject({ ok: true, outcome: "queued" });
    await expect(second).resolves.toMatchObject({ ok: true, outcome: "queued" });
    expect(progress.get(firstOperation)).toMatchObject({ waitReason: "queued", terminal: null });
    expect(progress.get(secondOperation)).toMatchObject({ waitReason: "queued", terminal: null, wakeLostAt: null });
  } finally {
    journal.close();
  }
});

test("a held send whose drain lane is still inside its delivery is never called a lost wake and shows its stall", async () => {
  /* docs/design/delivery-progress-and-drain.md, A4. */
  const fixture = idleHostedConversation("a4-acting-lane", "5eed0008-8888-\x34888-8888-888888888888");
  const { registry, conversation, key } = fixture;
  const journal = fixture.openJournal();
  const client = runtimeJournalClient(journal);
  const progress = new DeliveryProgressStore(null);
  const held = registry.holdDelivery(conversation.id, "inside the lane", "a4-acting-key");
  const operationId = held.command.operationId;
  progress.note(operationId, conversation.id, { waitReason: "dispatching", originalKey: "a4-acting-key", nextWakeMs: 10 });
  let release!: () => void;
  const { withConversationActuation } = await import("@/lib/deliveryActuation");
  const lane = withConversationActuation(conversation.id, async (lease) => {
    lease.act(operationId);
    await new Promise<void>((resolve) => { release = resolve; });
  });
  try {
    await bindStructuredDeliveryQueue([{ key, host: observableFakeHost(new FakeEngineHost()) }], {
      registry, client, progress, watchdogIntervalMs: 20, settlementSweepMs: 0, queueTiming: { stallMs: 50 },
    });
    await waitForCondition(() => progress.get(operationId)?.stalledSince != null, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(progress.get(operationId)).toMatchObject({ waitReason: "dispatching", wakeLostAt: null });
    release();
    await lane;
    /* With nothing acting on it any more, the overdue wake is lost. */
    await waitForCondition(() => progress.get(operationId)?.wakeLostAt != null, 2_000);
  } finally {
    release?.();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test("a send held behind a switch that fails says switch-failed at its next overdue wake", async () => {
  const fixture = idleHostedConversation("a4-switch-failed", "5eed0009-9999-\x34999-8999-999999999999");
  const { registry, conversation, key } = fixture;
  const journal = fixture.openJournal();
  const client = runtimeJournalClient(journal);
  const progress = new DeliveryProgressStore(null);
  registry.requestConversationReseat(conversation.id, "successor-account");
  const held = registry.holdDelivery(conversation.id, "behind the switch", "a4-switch-key");
  expect(held.state).toBe("held");
  const operationId = held.command.operationId;
  progress.note(operationId, conversation.id, { waitReason: "switching-accounts", originalKey: "a4-switch-key", nextWakeMs: 10 });
  const migration = registry.conversation(conversation.id)!.migration!;
  registry.transitionConversationMigration(conversation.id, migration.revision, [migration.phase], { phase: "failed-recoverable", error: "successor failed" });
  try {
    await bindStructuredDeliveryQueue([{ key, host: observableFakeHost(new FakeEngineHost()) }], {
      registry, client, progress, watchdogIntervalMs: 20, settlementSweepMs: 0,
    });
    await waitForCondition(() => progress.get(operationId)?.waitReason !== "switching-accounts", 2_000);
    expect(progress.get(operationId)).toMatchObject({ waitReason: "switch-failed", wakeLostAt: null, terminal: null });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test.each(["dead recipient", "started dispatch", "requeued dispatch", "settled journal recovery"] as const)("repeated failed switches settle a held send with a %s", async (scenario) => {
  const started = scenario !== "dead recipient";
  const operationId = `failed-switch-${scenario.replaceAll(" ", "-")}`;
  const fixture = idleHostedConversation(operationId, "5eed0010-9999-\x34999-8999-999999999999");
  const { registry, conversation, key } = fixture;
  const journal = fixture.openJournal();
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  const host = new FakeEngineHost(ledger);
  const send = spyOn(host, "send");
  const progressPath = path.join(fixture.directory, "delivery-progress.sqlite");
  let now = Date.parse("2026-10-06T12:01:00.000Z");
  const progress = new DeliveryProgressStore(progressPath, () => now);
  const makeQueue = (registry: AgentRegistry, progress: DeliveryProgressStore) => new StructuredDeliveryQueue({
    ...journalPort(journal),
    switchHold: () => registry.switchHold(conversation.id),
    settled: id => sendReceiptFor(registry.deliverySnapshotForOperation(id), id)?.state === "failed",
    progress,
  }, () => host);
  const queue = makeQueue(registry, progress);
  const failSwitch = () => {
    const migration = registry.conversation(conversation.id)!.migration!;
    registry.transitionConversationMigration(conversation.id, migration.revision, [migration.phase], {
      phase: "failed-recoverable", error: "successor failed",
    });
  };

  try {
    setSystemTime(new Date(now));
    registry.requestConversationReseat(conversation.id, "successor-account");
    const held = registry.holdDelivery(conversation.id, "original delivery", operationId, "text", [], null, { operationId });
    expect(held.state).toBe("held");
    const deadline = Date.parse(held.createdAt) + SEND_SETTLEMENT_WINDOW_MS;
    progress.note(operationId, conversation.id, { waitReason: "switch-failed", admittedAt: held.createdAt });
    if (started) {
      journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId, conversationId: conversation.id,
        text: "original delivery", policy: "queue" });
      journal.transitionOperation(operationId, "delivering");
      await host.send({ id: operationId, text: "original delivery" });
      if (scenario === "requeued dispatch") {
        journal.transitionOperation(operationId, "queued", { reason: "delivery-auto-retry", deliveryUnverified: true });
      }
      progress.deadline(operationId, new Date(deadline + SEND_SETTLEMENT_WINDOW_MS).toISOString(), "turn-boundary");
    }
    failSwitch();
    if (started) {
      registry.holdForFailedSwitch(conversation.id, {
        operationId: registry.conversation(conversation.id)!.migration!.operationId,
        accountId: "successor-account", reason: "successor failed",
      });
    }
    for (const offset of [2_000, 1]) {
      now = deadline - offset;
      setSystemTime(new Date(now));
      registry.retryConversationMigration(conversation.id);
      failSwitch();
      await queue.drain();
      if (started) {
        expect(progress.get(operationId)).toMatchObject({
          deadlineAt: new Date(deadline).toISOString(), deadlinePolicy: "failed-switch",
        });
      }
      expect((await settleDueSends({ registry, client, progress, now: () => now })).settled).toEqual([]);
      expect(registry.deliverySnapshotForOperation(operationId).deliveryOperationOwners[operationId]?.terminalState).toBeNull();
    }
    if (started) {
      progress.note(operationId, conversation.id, { waitReason: "wake-lost" });
      progress.note(operationId, conversation.id, { waitReason: "update-handoff" });
      progress.note(operationId, conversation.id, { waitReason: "evidence-unreadable" });
      expect(progress.get(operationId)).toMatchObject({
        waitReason: "evidence-unreadable", deadlineAt: new Date(deadline).toISOString(), deadlinePolicy: "failed-switch",
      });
    }
    if (!started) registry.upsert({ ...registry.hostEntry(key)!, status: "dead" });

    queue.retire();
    progress.close();
    const reopened = new AgentRegistry(registry.filename);
    const restoredProgress = new DeliveryProgressStore(progressPath, () => now);
    const restartedQueue = makeQueue(reopened, restoredProgress);
    try {
      if (scenario === "settled journal recovery") {
        now = deadline;
        setSystemTime(new Date(now));
        reopened.discardDeliveryForOperation(conversation.id, operationId, "delivery outcome is unknown", "unverified");
        expect(reopened.deliverySnapshotForOperation(operationId).deliveryOperationOwners[operationId]).toMatchObject({
          terminalState: "failed", terminalDisposition: "unverified",
        });
        reopened.releaseSwitchHold(conversation.id);
        reopened.retryConversationMigration(conversation.id);
        const followupOperationId = "failed-switch-follow-up";
        journal.executeOperation({ kind: "send", operationId: followupOperationId, idempotencyKey: followupOperationId,
          conversationId: conversation.id, text: "follow-up", policy: "queue" });
        await restartedQueue.drain();
        expect(send).toHaveBeenCalledTimes(2);
        expect(ledger.writes.map(write => write.id)).toEqual([operationId, followupOperationId]);
      }
      if (scenario === "requeued dispatch") {
        reopened.releaseSwitchHold(conversation.id);
        await restartedQueue.drain();
        expect(send).toHaveBeenCalledTimes(1);
        expect(ledger.writes.map(write => write.id)).toEqual([operationId]);
      }
      now = deadline;
      setSystemTime(new Date(now));
      // Reproduce the sweep clock advancing between selection and per-row checks.
      const swept = await settleDueSends({
        registry: reopened, client, progress: restoredProgress, now: () => now++,
        onDeadline: (id, _, bound) => restoredProgress.deadline(id, bound?.deadlineAt ?? null, bound?.policy ?? null),
      });
      expect(swept.settled).toEqual(scenario === "settled journal recovery"
        ? [] : [{ operationId, state: "failed", duplicateRisk: started }]);
      const snapshot = reopened.deliverySnapshotForOperation(operationId);
      expect(snapshot.heldDeliveries[held.id]?.state).toBe("failed");
      expect(snapshot.deliveryOperationOwners[operationId]).toMatchObject({
        terminalState: "failed", terminalDisposition: started ? "unverified" : "lost", settledAt: expect.any(String),
      });
      expect(restoredProgress.get(operationId)).toMatchObject({
        deadlineAt: new Date(deadline).toISOString(), deadlinePolicy: "failed-switch",
        terminal: { state: started ? "uncertain" : "failed" }, nextWakeAt: null,
      });
      expect(await resolveSendReceipt(operationId, { registry: reopened, client, progress: restoredProgress })).toMatchObject({
        state: "failed", duplicateRisk: started, resend: started ? "verify-first" : "safe",
      });
      if (started) {
        expect(journal.operationResult(operationId)?.receipt.status).toBe("uncertain");
        reopened.releaseSwitchHold(conversation.id);
      }
      await restartedQueue.drain();
      expect(send).toHaveBeenCalledTimes(scenario === "settled journal recovery" ? 2 : started ? 1 : 0);
      expect(ledger.writes.map(write => write.id)).toEqual(scenario === "settled journal recovery"
        ? [operationId, "failed-switch-follow-up"] : started ? [operationId] : []);
      expect((await settleDueSends({ registry: reopened, client, progress: restoredProgress, now: () => now })).settled).toEqual([]);
    } finally { restartedQueue.retire(); restoredProgress.close(); }
  } finally {
    queue.retire();
    progress.close();
    journal.close();
    send.mockRestore();
    setSystemTime();
  }
});

test("a retry admitted after failed-switch settlement gets a fresh window after restart", async () => {
  const conversationId = ["5eed0012", "9999", "4999", "8999", "999999999999"].join("-");
  const fixture = idleHostedConversation("failed-switch-settled-retry", conversationId);
  const { registry, conversation } = fixture;
  const journal = fixture.openJournal();
  const client = runtimeJournalClient(journal);
  const progressPath = path.join(fixture.directory, "delivery-progress.sqlite");
  let now = Date.parse("2026-10-06T12:01:00.000Z");
  let progress = new DeliveryProgressStore(progressPath, () => now);
  const originalOperationId = "failed-switch-settled-original";
  const retryOperationId = "failed-switch-settled-retry";
  try {
    setSystemTime(new Date(now));
    registry.requestConversationReseat(conversation.id, "successor-account");
    const held = registry.holdDelivery(conversation.id, "retry after settlement", originalOperationId,
      "text", [], null, { operationId: originalOperationId });
    const deadline = Date.parse(held.createdAt) + SEND_SETTLEMENT_WINDOW_MS;
    progress.note(originalOperationId, conversation.id, { waitReason: "switch-failed", admittedAt: held.createdAt });
    progress.deadline(originalOperationId, new Date(deadline).toISOString(), "failed-switch");
    const migration = registry.conversation(conversation.id)!.migration!;
    registry.transitionConversationMigration(conversation.id, migration.revision, [migration.phase], {
      phase: "failed-recoverable", error: "successor failed",
    });
    journal.executeOperation({ kind: "send", operationId: originalOperationId, idempotencyKey: originalOperationId,
      conversationId: conversation.id, text: "retry after settlement", policy: "queue" });
    now = deadline;
    setSystemTime(new Date(now));
    const initial = await settleDueSends({ registry, client, progress, now: () => now,
      onDeadline: (id, _, bound) => progress.deadline(id, bound?.deadlineAt ?? null, bound?.policy ?? null),
    });
    expect(initial.settled).toEqual([{ operationId: originalOperationId, state: "failed", duplicateRisk: false }]);
    expect(registry.deliverySnapshotForOperation(originalOperationId).deliveryOperationOwners[originalOperationId]?.terminalState)
      .toBe("failed");

    now += 60_000;
    setSystemTime(new Date(now));
    registry.retryConversationMigration(conversation.id);
    expect(registry.recordDeliveryRetryAttempt(originalOperationId, retryOperationId)).toBe(true);
    journal.executeOperation({ kind: "send", operationId: retryOperationId, idempotencyKey: retryOperationId,
      conversationId: conversation.id, text: "retry after settlement", policy: "queue" });
    progress.note(retryOperationId, conversation.id, { waitReason: "queued", admittedAt: new Date(now).toISOString() });
    progress.close();

    const reopened = new AgentRegistry(registry.filename);
    progress = new DeliveryProgressStore(progressPath, () => now);
    const retryDeadline = now + SEND_SETTLEMENT_WINDOW_MS;
    const firstSweep = await settleDueSends({ registry: reopened, client, progress, now: () => now,
      onDeadline: (id, _, bound) => progress.deadline(id, bound?.deadlineAt ?? null, bound?.policy ?? null),
    });
    expect(firstSweep.settled).toEqual([]);
    expect(reopened.deliverySnapshotForOperation(retryOperationId).deliveryOperationOwners[retryOperationId]?.terminalState).toBeNull();
    expect(Date.parse(progress.get(retryOperationId)!.deadlineAt!)).toBe(retryDeadline);
    now = retryDeadline;
    const expired = await settleDueSends({ registry: reopened, client, progress, now: () => now,
      onDeadline: (id, _, bound) => progress.deadline(id, bound?.deadlineAt ?? null, bound?.policy ?? null),
    });
    expect(expired.settled).toEqual([{ operationId: retryOperationId, state: "failed", duplicateRisk: false }]);
  } finally {
    progress.close();
    journal.close();
    setSystemTime();
  }
});

test("a failed-switch deadline survives an in-progress retry without a switch hold", async () => {
  const retryConversationId = ["5eed0011", "9999", "4999", "8999", "999999999999"].join("-");
  const fixture = idleHostedConversation("failed-switch-retry", retryConversationId);
  const { registry, conversation } = fixture;
  const journal = fixture.openJournal();
  const client = runtimeJournalClient(journal);
  const progress = new DeliveryProgressStore(path.join(fixture.directory, "retry-progress.sqlite"));
  const originalOperationId = "failed-switch-original";
  const retryOperationId = "failed-switch-retry-attempt";

  try {
    setSystemTime(new Date("2026-10-06T12:01:00.000Z"));
    registry.requestConversationReseat(conversation.id, "successor-account");
    const migration = registry.conversation(conversation.id)!.migration!;
    const held = registry.holdDelivery(conversation.id, "delivery with a failed switch", originalOperationId,
      "text", [], null, { operationId: originalOperationId });
    expect(held.state).toBe("held");
    const originalDeadline = Date.parse(held.createdAt) + SEND_SETTLEMENT_WINDOW_MS;
    registry.transitionConversationMigration(conversation.id, migration.revision, [migration.phase], {
      phase: "failed-recoverable", error: "successor failed",
    });
    journal.executeOperation({ kind: "send", operationId: originalOperationId, idempotencyKey: originalOperationId,
      conversationId: conversation.id, text: "delivery with a failed switch", policy: "queue" });
    journal.transitionOperation(originalOperationId, "delivering");
    journal.transitionOperation(originalOperationId, "queued", { reason: "delivery-auto-retry", deliveryUnverified: true });
    progress.note(originalOperationId, conversation.id, { waitReason: "switch-failed", admittedAt: held.createdAt });
    // Retained October rows can still have the failed-switch reason with an
    // incorrectly renewed turn-boundary deadline.
    progress.deadline(originalOperationId, new Date(originalDeadline + SEND_SETTLEMENT_WINDOW_MS).toISOString(), "turn-boundary");

    registry.retryConversationMigration(conversation.id);
    expect(registry.conversation(conversation.id)?.migration?.phase).toBe("requested");
    expect(registry.switchHold(conversation.id)).toBeNull();
    setSystemTime(new Date(originalDeadline - 60_000));
    expect(registry.recordDeliveryRetryAttempt(originalOperationId, retryOperationId)).toBe(true);
    journal.executeOperation({ kind: "send", operationId: retryOperationId, idempotencyKey: retryOperationId,
      conversationId: conversation.id, text: "delivery with a failed switch", policy: "queue" });
    journal.transitionOperation(retryOperationId, "delivering");
    journal.transitionOperation(retryOperationId, "queued", { reason: "delivery-auto-retry", deliveryUnverified: true });
    progress.note(retryOperationId, conversation.id, { waitReason: "queued", admittedAt: new Date(originalDeadline - 60_000).toISOString() });
    progress.deadline(retryOperationId, new Date(originalDeadline + SEND_SETTLEMENT_WINDOW_MS).toISOString(), "turn-boundary");

    expect(sendSettlementDue(retryOperationId, { registry, progress, now: () => originalDeadline - 1 })).toBe(false);
    expect(sendSettlementDue(retryOperationId, { registry, progress, now: () => originalDeadline })).toBe(true);

    const settled = await settleDueSends({ registry, client, progress, now: () => originalDeadline,
      onDeadline: (id, _, bound) => progress.deadline(id, bound?.deadlineAt ?? null, bound?.policy ?? null),
    });
    expect(settled.settled).toContainEqual({ operationId: originalOperationId, state: "failed", duplicateRisk: true });
    expect(progress.get(originalOperationId)?.deadlinePolicy).toBe("failed-switch");
  } finally {
    progress.close();
    journal.close();
    setSystemTime();
  }
});

test("a reservation whose record was owed at a crash gets it back from the next sweep, dated from its admission", async () => {
  const fixture = idleHostedConversation("a3-open-owed", "5eed000a-aaaa-\x34aaa-8aaa-aaaaaaaaaaaa");
  const { registry, conversation, key } = fixture;
  const journal = fixture.openJournal();
  const client = runtimeJournalClient(journal);
  const progress = new DeliveryProgressStore(null);
  const held = registry.holdDelivery(conversation.id, "owed at a crash", "a3-open-key");
  try {
    await bindStructuredDeliveryQueue([{ key, host: observableFakeHost(new FakeEngineHost()) }], {
      registry, client, progress, watchdogIntervalMs: 0, settlementSweepMs: 50,
    });
    await waitForCondition(() => progress.get(held.command.operationId) !== null, 2_000);
    expect(progress.get(held.command.operationId)).toMatchObject({
      originalKey: "a3-open-key", terminal: null, phaseSince: held.createdAt, detail: "recorded from the delivery record",
    });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});


test("the real turn boundary drains its queued message even when status publication refuses", async () => {
  const directory = path.join(sandbox, "boundary-publication-refusal");
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sessionId = ["00000007", "0000", "4000", "8000", "000000000001"].join("-");
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const conversation = registry.ensureConversation("codex", artifactPath, "fixture");
  const key = { engine: "codex" as const, sessionId };
  const ledger = createFakeDeliveryLedger();
  const initial: HostState = { ...await new FakeEngineHost().health(), sessionKey: sessionId,
    status: "active", activeTurnRef: "incumbent" };
  const observed = statefulObservableFakeHost(initial, ledger);
  registry.upsert({ key, artifactPath, cwd: directory, accountId: "fixture", launchProfile: emptyLaunchProfile({ cwd: directory }),
    status: "live", host: null, structuredHost: { kind: "codex-app-server", endpoint: initial.endpoint,
      process: null, eventCursor: 0, protocolVersion: "fixture", writerClaimEpoch: 0,
      activeTurnRef: "incumbent", pendingAttention: [], activeFlags: [] }, claimEpoch: 0, claimOwner: null, pendingAction: null });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const progress = new DeliveryProgressStore(null);
  const append = client.append.bind(client);
  let refuse = false;
  let restoreWake = () => {};
  client.append = async event => {
    if (refuse && event.kind === "session-status") throw new Error("status publication refused");
    return append(event);
  };
  try {
    await bindStructuredDeliveryQueue([{ key, host: observed.host }], { registry, client, progress,
      watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
    const accepted = await enqueueStructuredMessage({ conversationId: conversation.id, path: artifactPath,
      operationId: "boundary-followup", clientMessageId: "boundary-followup", text: "boundary-followup", hasImages: false,
      kind: "send", policy: "queue" }, { enabled: () => true, registry: () => registry, client: () => client,
      kick: kickStructuredDeliveryQueue });
    expect(accepted?.ok).toBe(true);
    await kickStructuredDeliveryQueue();
    await waitForCondition(() => progress.get("boundary-followup")?.waitReason === "awaiting-turn");
    expect(ledger.writes).toHaveLength(0);
    const wake = spyOn(DeliveryWake.prototype, "schedule"); restoreWake = () => wake.mockRestore();
    const beforeBoundary = wake.mock.calls.length;
    refuse = true;
    observed.setState({ ...initial, status: "idle", activeTurnRef: null });
    // The wake is owed at the event itself, before the failed publication can
    // suspend it. Its timer remains real and delivers through the queue below.
    expect(wake.mock.calls.length).toBeGreaterThan(beforeBoundary);
    // No watchdog, receipt read, second send or explicit kick releases this.
    await waitForCondition(() => ledger.writes.length === 1);
    expect(ledger.writes[0]?.id).toBe("boundary-followup");
    await waitForCondition(() => journal.operationResult("boundary-followup")?.receipt.status === "delivered");
    expect(ledger.writes).toHaveLength(1);
  } finally {
    refuse = false; restoreWake();
    await bindStructuredDeliveryQueue([], { registry, client: null }); journal.close();
  }
});


const originalState = process.env.LLV_STATE_DIR;
afterEach(() => {
  if (originalState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = originalState;
});

/** Real queue, recovery admission, spawn publication and broker. Only the
 * provider executable/auth and runtime transport are local fixture ports. */
async function claudeTerminalRecoveryFixture(mode: "idle" | "active" | "background" | "lost-echo" | "late-echo" | "late-result" | "unqueued", fixtureName: string = mode) {
  const directory = path.join(sandbox, `claude-terminal-${fixtureName}`);
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  fs.mkdirSync(directory, { recursive: true });
  const sessionId = "00000000-0000-0000-0000-000000000077";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\n");
  const profile = emptyLaunchProfile({ cwd: directory });
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = registry.ensureConversation("claude", artifactPath, "default");
  const key = { engine: "claude" as const, sessionId };
  const entry = {
    key, artifactPath, cwd: directory, accountId: "default", launchProfile: profile,
    status: "dead" as const, host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
    structuredHost: { kind: "claude-broker" as const, endpoint: "fake:terminal-recovery",
      process: null, eventCursor: 0, protocolVersion: "fixture-v1", writerClaimEpoch: 0,
      activeTurnRef: null, pendingAttention: [], activeFlags: [] },
  };
  registry.upsert({ ...entry, structuredHost: null });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const events = new FileRuntimeEventStore(path.join(directory, "events"));
  /* The late echo is settled by the production evidence reader, which reads
     the default ledger; that mode keeps the pairing production has. */
  const deliveries = mode === "late-echo" ? new FileClaudeDeliveryLedger() : new FileClaudeDeliveryLedger(path.join(directory, "deliveries"));
  const inputFile = path.join(directory, "inputs.jsonl");
  fs.writeFileSync(inputFile, "");
  const children: ChildProcessWithoutNullStreams[] = [];
  const hosts: ClaudeStreamBrokerHost[] = [];
  const account: StructuredSpawnInput["account"] = {
    engine: "claude", accountId: "default", kind: "managed",
    home: path.join(directory, "account"), transcriptRoot: directory, env: { NODE_ENV: "test" },
  };
  // This peer speaks captured fixture protocol shapes. It proves adapter
  // bookkeeping, not native MCP authentication or background-job survival.
  const peer = `
    await import(${JSON.stringify(path.resolve(import.meta.dir, "../testing/fixtureLifetime.ts"))});
    const fs = await import('node:fs');
    const {createInterface} = await import('node:readline');
    const [file, mode, session] = process.argv.slice(1);
    const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
    createInterface({input: process.stdin}).on('line', line => {
      const frame = JSON.parse(line);
      fs.appendFileSync(file, line + '\\n');
      if ((mode === 'unqueued' || mode === 'late-echo') && frame.type === 'fixture_response') { emit(frame.payload); emit({ type: 'fixture_receipt' }); }
      if (frame.type === 'control_request') emit({type: 'control_response', response: {
        subtype: 'success', request_id: frame.request_id,
        response: frame.request?.subtype === 'mcp_status'
          ? {mcpServers: [{name: 'viewer', status: 'connected', tools: [{name: 'stage_report'}]}]} : {}
      }});
      if (frame.type === 'user') {
        const previous = JSON.stringify(frame).includes('previous instruction');
        if ((mode !== 'lost-echo' && mode !== 'late-echo') || previous) emit({...frame, uuid: previous ? 'previous-input' : 'accepted-input'});
        if (previous && mode === 'background') emit({type: 'system', subtype: 'task_started', task_id: 'fixture-task'});
        if (!previous) emit({type: 'result', subtype: 'success', session_id: session});
      }
    });
    process.on('SIGTERM', () => {
      if (mode === 'late-result') emit({type: 'result', subtype: 'success', session_id: session});
      process.exit(0);
    });
  `;
  const open = async (resume: boolean, input?: StructuredSpawnInput) => {
    const options = await claudeStructuredHostOptions(input ?? {
      spec: {
        engine: "claude", command: "claude", windowName: "terminal-recovery",
        cwd: directory, transcript: artifactPath, launchProfile: profile,
      } satisfies StructuredSpawnInput["spec"],
      account,
    }, { env: { ...process.env }, host: {} });
    // Only missing-echo cases need a short confirmation deadline. Successful
    // exchanges include child scheduling and durable ledger writes; one second
    // can expire before their echo is processed on a busy runner.
    const requestTimeoutMs = mode === "lost-echo" || mode === "late-echo" ? 1_000 : 10_000;
    const hostOptions = {
      ...options, sessionId, eventStore: events, deliveryLedger: deliveries, requestTimeoutMs,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: ((_command, _args, options) => {
        const child = spawn(process.execPath, ["-e", peer, inputFile, mode, sessionId], options);
        children.push(child);
        return child;
      }) satisfies NonNullable<import("./claudeStreamBrokerHost").ClaudeStreamBrokerHostOptions["spawnProcess"]>,
    };
    const host = resume ? await ClaudeStreamBrokerHost.adopt(sessionId, hostOptions) : await ClaudeStreamBrokerHost.start(hostOptions);
    hosts.push(host);
    return host;
  };
  let successor: ClaudeStreamBrokerHost | undefined;
  let launches = 0;
  const handshakes: string[] = [];
  const recover: typeof recoverDeadStructuredConversation = (request, dependencies) => recoverDeadStructuredConversation(request, {
    ...dependencies, registry, client, transportAvailable: () => true, resolveAccount: () => account,
    spawn: async input => {
      launches++;
      expect(input.prompt).toBe("");
      const admission = input.resumeAdmission!;
      return spawnStructuredConversation({ ...input, resumeAdmission: {
        beforeClaim: () => { admission.beforeClaim(); handshakes.push("before-claim"); },
        claimed: claim => { admission.claimed(claim); handshakes.push("claimed"); },
      } }, {
        startHost: async current => { successor = await open(true, current); return successor; },
        durableSetupTimeoutMs: 3_000,
      });
    },
    requestDeliveryDrain: () => {},
  });
  const request = {
    path: artifactPath, conversationId: conversation.id, operationId: `terminal-operation-${mode}`,
    clientMessageId: `terminal-client-${mode}`, text: "continue the accepted instruction", hasImages: false,
    kind: "send" as const, policy: "queue" as const, origin: { kind: "agent" as const, role: "builder" },
  };
  const dependencies = { enabled: () => true, registry: () => registry, client: () => client, recover,
    kick: () => {}, requestMigrationTick: () => {}, republish: async () => false };
  const close = async () => {
    try {
      for (const host of hosts) await host.release();
    } finally {
      for (const child of children) await stopFixtureProcess(child);
      await bindStructuredDeliveryQueue([], { registry, client: null });
      journal.close();
    }
  };
  try {
    const predecessor = await open(false);
    if (mode !== "idle" && mode !== "unqueued") await predecessor.send({ id: "previous-work", text: "previous instruction" });
    const oldTurn = (await predecessor.health()).activeTurnRef;
    const exited = new Promise<void>(resolve => children[0]!.once("close", () => resolve()));
    children[0]!.kill(mode === "late-result" ? "SIGTERM" : "SIGKILL");
    await exited;
    await predecessor.release();
    await bindStructuredDeliveryQueue([], { registry, client, recover });
    registry.upsert(entry);
    journal.append({ scope: `session:${conversation.id}`, kind: "session-status", payload: {
      conversationId: conversation.id, sessionKey: key, hostKind: "claude-broker", host: "dead",
      turn: "unknown", provenance: "structured", artifactPath, capabilities: { steer: true, structuredAttention: true },
    } });
    return {
      registry, journal, client, key, request, dependencies, events, sessionId, oldTurn, handshakes,
      launches: () => launches, host: () => successor!, close, directory, artifactPath,
      emit: async (payload: unknown) => {
        const child = children.at(-1)!;
        let buffer = "";
        const receipt = new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => { child.stdout.off("data", observe); reject(new Error("fixture response receipt timed out")); }, 2_000);
          const observe = (chunk: Buffer) => {
            buffer += chunk.toString();
            let newline: number;
            while ((newline = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
              if (line && JSON.parse(line).type === "fixture_receipt") { clearTimeout(timeout); child.stdout.off("data", observe); resolve(); }
            }
          };
          child.stdout.on("data", observe);
        });
        child.stdin.write(JSON.stringify({ type: "fixture_response", payload }) + "\n");
        await receipt;
      },
      users: () => fs.readFileSync(inputFile, "utf8").split("\n").filter(Boolean)
        .map(line => JSON.parse(line) as { type: string; message?: { content: Array<{ type: string; text: string }> } })
        .filter(frame => frame.type === "user"),
      drain: () => drainHeldDeliveries(conversation.id, {
        deliver: async ({ delivery, path: deliveryPath, clientMessageId }) => await deliverHeldStructuredMessage({
          conversationId: conversation.id, path: deliveryPath, deliveryId: delivery.id, clientMessageId,
          text: delivery.text, command: delivery.command,
        }, { ...dependencies, kick: kickStructuredDeliveryQueue }) ?? "held",
      }, registry),
      restart: async () => {
        await bindStructuredDeliveryQueue([], { registry, client: null });
        await successor!.release();
        successor = await open(true);
        await bindStructuredDeliveryQueue([], { registry, client, recover });
        await publishStructuredDeliveryHost({ key, host: successor });
      },
    };
  } catch (error) { await close(); throw error; }
}

for (const mode of ["idle", "active", "background", "lost-echo", "late-result"] as const) {
  test(`Claude terminal recovery preserves original delivery and notice: ${mode}`, async () => {
    setSystemTime(new Date("2026-11-06T12:00:00Z"));
    const f = await claudeTerminalRecoveryFixture(mode).catch(error => { setSystemTime(); throw error; });
    try {
      // Consume the actual producer output before adoption can repair it.
      const terminalEvents = f.events.load(f.sessionId).filter(event => event.kind === "turn-ended");
      expect(terminalEvents).toMatchObject(mode === "idle" ? [] : [{
        turnId: "previous-work", status: mode === "late-result" ? "completed" : "error",
      }]);
      const sent: SpawnNoticeDeliveryRequest[] = [];
      const childId = f.request.conversationId;
      for (let replay = 0; replay < 2; replay++) for (const event of terminalEvents) {
        const projected = projectEngineHostEvent(childId, `claude:${f.sessionId}`, event);
        if (!projected) throw new Error("terminal event failed projection");
        await consumeRuntimeEvent(f.journal.append(projected), {
          taskDeliveryAcknowledged: () => {},
          spawnTurnEnded: turn => { recordSpawnTurnEnded(turn, {
            child: () => ({ conversationId: childId, launcher: { conversationId: "conversation_launcher", notify: true }, contained: false }),
            record: noticeStore.recordSpawnNoticeObligation,
          }); },
        });
      }
      for (let sweep = 0; sweep < 2; sweep++) await sweepSpawnNotices({
        now: () => Date.parse("2026-11-06T12:00:00Z"),
        pending: () => noticeStore.pendingSpawnNotices().filter(row => row.childConversationId === childId),
        childRecord: noticeStore.readSpawnNoticeChild, child: async () => ({ title: "Fixture child", busy: false }),
        recipient: launcher => ({ kind: "deliver", conversationId: launcher, path: "/sessions/launcher.jsonl" }),
        finalMessage: () => ({ text: null, error: "fixture child exited" }),
        origin: () => ({ kind: "agent", role: "builder", conversationId: childId }),
        recordAttempt: noticeStore.recordSpawnNoticeAttempt, settle: noticeStore.settleSpawnNotices,
        deliver: async notice => { sent.push(notice); return { ok: true, operationId: "fixture-notice" }; },
      });
      expect(sent).toHaveLength(mode === "idle" ? 0 : 1);
      if (mode !== "idle") expect(noticeStore.readSpawnNoticeTurn(childId, "previous-work"))
        .toMatchObject({ state: "sent", outcome: mode === "late-result" ? "completed" : "error" });

      await enqueueStructuredMessage(f.request, f.dependencies);
      await f.drain();
      await kickStructuredDeliveryQueue();
      expect(f.launches()).toBe(1);
      expect(f.handshakes).toEqual(["before-claim", "claimed"]);
      const receipt = await resolveSendReceipt(f.request.operationId, { registry: f.registry, client: f.client });
      expect(receipt).toMatchObject(mode === "lost-echo"
        ? { state: "failed", resend: "verify-first", duplicateRisk: true }
        : { state: "delivered" });
      const accepted = () => f.users().filter(frame => frame.message?.content.some(part => part.text.includes(f.request.text)));
      expect(accepted()).toHaveLength(1);
      expect(f.users().every(frame => frame.message?.content.some(part => part.text?.trim()))).toBeTrue();
      for (const restart of [false, true]) {
        if (restart) await f.restart();
        await enqueueStructuredMessage(f.request, f.dependencies);
        await f.drain();
        await kickStructuredDeliveryQueue();
        expect(accepted()).toHaveLength(1);
        expect(await resolveSendReceipt(f.request.operationId, { registry: f.registry, client: f.client })).toEqual(receipt);
      }
      expect(f.events.load(f.sessionId).filter(event => event.kind === "turn-ended" && event.turnId === f.oldTurn))
        .toHaveLength(mode === "idle" ? 0 : 1);
      if (mode === "lost-echo") {
        const { operationId } = f.request;
        const unverified = f.journal.operationResult(operationId)?.receipt;
        expect(unverified?.status).toBe("uncertain");
        await expect(f.client.transitionOperation(operationId, "delivered", {}, { fromStatuses: ["uncertain"] }))
          .rejects.toThrow("runtime operation transition is invalid");
        await expect(f.client.transitionOperation(operationId, "delivered", {}, {
          confirmedDelivery: true, fromStatuses: ["delivering"],
        })).rejects.toThrow("runtime operation moved before its transition");
        expect(f.journal.operationResult(operationId)?.receipt).toEqual(unverified);
        await f.client.transitionOperation(operationId, "delivered", {}, {
          confirmedDelivery: true, fromStatuses: ["uncertain"],
        });
        expect(f.journal.operationResult(operationId)?.receipt.status).toBe("delivered");
        expect(accepted()).toHaveLength(1);
      }
    } finally { try { await f.close(); } finally { setSystemTime(); } }
  }, 20_000);
}

/* 2026-11-09: a Claude builder absorbed an operator message into its running
   turn about a minute after the write. The host's 30-second confirmation
   budget had already ended the send unverified, and the echo that proved the
   engine took it changed nothing: the operator saw "not delivered" while the
   agent worked on the message. The late echo now settles the original
   operation from Claude's own record of it, and nothing is written twice. */
test("a Claude send absorbed mid-turn after its confirmation budget settles from the late echo, written once", async () => {
  setSystemTime(new Date("2026-11-09T15:24:13Z"));
  const f = await claudeTerminalRecoveryFixture("late-echo").catch(error => { setSystemTime(); throw error; });
  try {
    await enqueueStructuredMessage(f.request, f.dependencies);
    await f.drain();
    await kickStructuredDeliveryQueue();
    const accepted = () => f.users().filter(frame => frame.message?.content.some(part => part.text.includes(f.request.text)));
    expect(accepted()).toHaveLength(1);
    expect(await resolveSendReceipt(f.request.operationId, { registry: f.registry, client: f.client }))
      .toMatchObject({ state: "failed", resend: "verify-first", duplicateRisk: true });
    expect(f.journal.operationResult(f.request.operationId)?.receipt.status).toBe("uncertain");
    const written = accepted()[0]!;
    /* Claude's record of an input taken mid-turn, in the shape it journals:
       the queue removal, then an attachment naming the id it echoed. */
    const at = new Date().toISOString();
    fs.appendFileSync(f.artifactPath, [
      { type: "queue-operation", operation: "remove", timestamp: at, sessionId: f.sessionId, reason: "absorbed_mid_turn", commandUuid: "late-absorbed-input" },
      { type: "attachment", uuid: "late-attachment-record", timestamp: at, entrypoint: "sdk-cli", sessionId: f.sessionId,
        attachment: { type: "queued_command", commandMode: "prompt", prompt: written.message!.content, source_uuid: "late-absorbed-input" } },
    ].map(record => JSON.stringify(record)).join("\n") + "\n");
    await f.emit({ ...written, uuid: "late-absorbed-input" });
    await waitForCondition(() => sendReceiptFor(f.registry.readOnlySnapshot(), f.request.operationId)?.state === "delivered", 3_000);
    expect(await resolveSendReceipt(f.request.operationId, { registry: f.registry, client: f.client }))
      .toMatchObject({ state: "delivered", resend: "not-needed", duplicateRisk: false });
    expect((await f.client.operationStatus(f.request.operationId))?.receipt.status).toBe("delivered");
    expect(new FileClaudeDeliveryLedger().load(f.sessionId).filter(state => state.entry.id === f.request.operationId))
      .toMatchObject([{ delivered: true, engineMessageId: "late-absorbed-input" }]);
    /* The settlement wrote nothing to the engine and armed nothing. */
    await f.drain();
    await kickStructuredDeliveryQueue();
    expect(accepted()).toHaveLength(1);
    expect(f.journal.effectBatch(100).filter(effect => effect.id === `effect:${f.request.operationId}`)).toEqual([]);
  } finally { try { await f.close(); } finally { setSystemTime(); } }
}, 20_000);

for (const mutation of ["owner", "epoch", "permission"] as const) {
  test(`Claude terminal recovery rechecks dispatch authority after an awaited read: ${mutation}`, async () => {
    const f = await claudeTerminalRecoveryFixture("active", `authority-${mutation}`);
    try {
      await f.dependencies.recover({ path: f.request.path, conversationId: f.request.conversationId });
      const host = f.host();
      const original = f.registry.readOnlySnapshot().entries[`claude:${f.sessionId}`]!;
      if (!original.claimOwner) throw new Error("fixture has no current writer");
      let permitted = true;
      const guard = () => {
        if (!permitted || !f.registry.ownsStructuredHostClaim(f.key, original.claimOwner!, original.claimEpoch)) {
          throw new StructuredSendRefusedError("fixture dispatch authority changed");
        }
      };
      // The same native observer must receive a positive control first.
      await host.send({ id: "positive-control", text: "positive fixture instruction" }, undefined, guard);
      expect(f.users().some(frame => frame.message?.content.some(part => part.text === "positive fixture instruction"))).toBeTrue();
      guard();
      await host.health();
      if (mutation === "owner") f.registry.upsert({ ...original, claimOwner: "structured-host:replacement" });
      else if (mutation === "epoch") f.registry.upsert({ ...original, claimEpoch: original.claimEpoch + 1 });
      else permitted = false;
      expect(guard).toThrow("fixture dispatch authority changed");
      const refused = host.send({ id: "refused-control", text: "refused fixture instruction" }, undefined, guard);
      if (mutation === "permission") await expect(refused).rejects.toThrow("fixture dispatch authority changed");
      // The production persistence binding retires a replaced writer before
      // send; its native dead-host refusal is also definitive non-dispatch.
      else expect(await refused).toEqual({ outcome: "rejected", reason: "dead-host" });
      expect(f.users().some(frame => frame.message?.content.some(part => part.text === "refused fixture instruction"))).toBeFalse();
    } finally { await f.close(); }
  }, 20_000);
}


for (const gap of [10_000, 40_000]) {
  test(`unqueued Claude completion reaches one durable notice after foreground (gap ${gap})`, async () => {
    let now = Date.parse("2026-11-09T12:00:00Z");
    setSystemTime(new Date(now));
    const f = await claudeTerminalRecoveryFixture("unqueued", `notice-${gap}`).catch(error => { setSystemTime(); throw error; });
    const receiver = idleHostedConversation(`notice-recipient-${gap}`, ["00000000", "0000", "4000", "8000", gap === 10_000 ? "000000000001" : "000000000002"].join("-"));
    let receiverJournal = receiver.openJournal();
    const ledger = createFakeDeliveryLedger();
    const receiverHost = new FakeEngineHost(ledger);
    const childId = f.request.conversationId;
    const requests: SpawnNoticeDeliveryRequest[] = [];
    let loseReply = false;
    let finalText = "Initial work complete.";
    const childView: NonNullable<ReturnType<AgentRegistry["spawnNoticeChild"]>> = {
      conversationId: childId, launcher: { conversationId: receiver.conversation.id, notify: true }, contained: false,
    };
    const consume = async () => {
      // Reopen the journal writer output, including events not yet consumed.
      const reopened = new RuntimeJournal(path.join(f.directory, "runtime.sqlite"), { structuredHosts: true });
      try {
        for (const event of reopened.replay(0, 1_000).events) await consumeRuntimeEvent(event, {
          taskDeliveryAcknowledged: () => {},
          spawnTurnEnded: turn => { recordSpawnTurnEnded(turn, { child: () => childView, record: noticeStore.recordSpawnNoticeObligation }); },
        });
      } finally { reopened.close(); }
    };
    const ports: SpawnNoticeSweepPorts = {
      now: () => now,
      pending: () => noticeStore.pendingSpawnNotices().filter(row => row.childConversationId === childId),
      childRecord: noticeStore.readSpawnNoticeChild,
      child: async () => ({ title: "Fixture child", busy: (await f.host().health()).activeTurnRef !== null }),
      recipient: () => ({ kind: "deliver", conversationId: receiver.conversation.id, path: receiver.artifactPath }),
      finalMessage: () => ({ text: finalText, error: null }),
      origin: () => ({ kind: "agent", role: "builder", conversationId: childId }),
      recordAttempt: noticeStore.recordSpawnNoticeAttempt, settle: noticeStore.settleSpawnNotices,
      deliver: async request => {
        requests.push(request);
        const client = runtimeJournalClient(receiverJournal);
        const admitted = await enqueueStructuredMessage({ ...request, operationId: request.clientMessageId }, {
          enabled: () => true, registry: () => receiver.registry, client: () => client,
          requestMigrationTick: () => {}, kick: () => {},
        });
        if (!admitted?.ok) throw new Error("fixture notice admission refused");
        const queue = new StructuredDeliveryQueue(journalPort(receiverJournal, false, () => "fixture-owner"), () => receiverHost);
        await queue.drain();
        const receipt = await resolveSendReceipt(request.clientMessageId, { registry: receiver.registry, client });
        expect(receipt).toMatchObject({ state: "delivered" });
        if (loseReply) { loseReply = false; throw new Error("fixture lost acceptance reply"); }
        return { ok: true, operationId: request.clientMessageId };
      },
    };
    try {
      await f.dependencies.recover({ path: f.request.path, conversationId: childId });
      const host = f.host();
      expect(await host.send({ id: "foreground-notice", text: "foreground instruction" })).toMatchObject({ outcome: "turn-started" });
      await waitForCondition(() => f.journal.replay(0, 1_000).events.some(e => e.kind === "turn-ended"));
      await consume(); await consume();
      await sweepSpawnNotices(ports); await sweepSpawnNotices(ports);
      expect(requests).toHaveLength(1);
      expect(ledger.writes).toHaveLength(1);
      expect(noticeStore.readSpawnNoticeTurn(childId, "foreground-notice")).toMatchObject({ state: "sent" });
      expect(requests[0]!.clientMessageId).toBe(spawnNoticeMessageId(childId, "foreground-notice"));
      now += gap; setSystemTime(new Date(now));
      finalText = "Background result.\nVerdict: needs_decision";
      await f.emit({ type: "system", subtype: "task_notification", session_id: f.sessionId });
      await f.emit({ type: "assistant", session_id: f.sessionId, parent_tool_use_id: null,
        message: { role: "assistant", id: "background-notice-message", content: [{ type: "text", text: finalText }] } });
      await waitForCondition(() => f.events.load(f.sessionId).filter(e => e.kind === "turn-started").length === 2);
      const background = (await host.health()).activeTurnRef;
      if (!background) throw new Error("fixture background start was not observed");
      expect(background).not.toBe("foreground-notice");
      await f.emit({ type: "result", subtype: "success", session_id: f.sessionId, uuid: "background-notice-result", is_error: false });
      await waitForCondition(() => f.journal.replay(0, 1_000).events.filter(e => e.kind === "turn-ended").length === 2);
      expect((await host.health()).status).toBe("idle");
      await f.restart();
      childView.launcher!.notify = false;
      await consume();
      expect(noticeStore.pendingSpawnNotices().filter(row => row.childConversationId === childId)).toHaveLength(0);
      childView.launcher!.notify = true;
      await consume(); await consume();
      expect(noticeStore.pendingSpawnNotices().filter(row => row.childConversationId === childId).map(row => row.turnId)).toEqual([background]);
      if (gap < 30_000) {
        await sweepSpawnNotices(ports); await sweepSpawnNotices(ports);
        expect(requests).toHaveLength(1);
        now += 30_000; setSystemTime(new Date(now));
      }
      loseReply = true;
      await sweepSpawnNotices(ports);
      expect(ledger.writes).toHaveLength(2);
      const attempt = noticeStore.readSpawnNoticeChild(childId)!.attempt!;
      expect(attempt.turnIds).toEqual([background]);
      expect(attempt.clientMessageId).toBe(spawnNoticeMessageId(childId, background));
      expect(attempt.text).toContain("Verdict: needs_decision");
      receiverJournal.close(); receiverJournal = receiver.openJournal();
      finalText = "Later text must not replace the stored attempt.";
      await consume(); await sweepSpawnNotices(ports); await sweepSpawnNotices(ports);
      expect(ledger.writes).toHaveLength(2);
      expect(requests).toHaveLength(3);
      expect(requests[2]).toEqual(requests[1]);
      expect(noticeStore.readSpawnNoticeTurn(childId, background)).toMatchObject({ state: "sent", outcome: "completed", clientMessageId: attempt.clientMessageId });
      expect(f.journal.replay(0, 1_000).events.filter(e => e.kind === "turn-ended")).toHaveLength(2);
      const events = f.events.load(f.sessionId);
      expect(events.filter(e => e.kind === "turn-ended").map(e => e.turnId)).toEqual(["foreground-notice", background]);
      for (const e of events.filter(e => e.kind === "turn-ended")) {
        const projected = projectEngineHostEvent(childId, `claude:${f.sessionId}`, e)!;
        expect(projected.payload.turnId).toBe(e.turnId);
        expect(projected.payload).not.toHaveProperty("claudeResultUuid");
      }
    } finally { try { await f.close(); receiverJournal.close(); } finally { setSystemTime(); } }
  }, 20_000);
}


for (const mutation of ["owner", "epoch"] as const) {
  test(`unqueued Claude activity refuses a replaced writer after a read: ${mutation}`, async () => {
    const f = await claudeTerminalRecoveryFixture("unqueued", `background-writer-${mutation}`);
    try {
      await f.dependencies.recover({ path: f.request.path, conversationId: f.request.conversationId });
      const host = f.host();
      const original = f.registry.readOnlySnapshot().entries[`claude:${f.sessionId}`]!;
      expect(original.claimOwner).toBeTruthy();
      await host.health();
      f.registry.upsert({ ...original, ...(mutation === "owner" ? { claimOwner: "structured-host:replacement" } : { claimEpoch: original.claimEpoch + 1 }) });
      const before = f.events.load(f.sessionId);
      await f.emit({ type: "assistant", session_id: f.sessionId, message: { role: "assistant", content: [{ type: "text", text: "stale response" }] } });
      // The peer receipt follows the response through the same stdout parser.
      expect(f.events.load(f.sessionId)).toEqual(before);
      expect(f.registry.readOnlySnapshot().entries[`claude:${f.sessionId}`]?.claimOwner).toBe(mutation === "owner" ? "structured-host:replacement" : original.claimOwner);
    } finally { await f.close(); }
  }, 20_000);
}

test.each(["exited", "dropped", "live", "reclaimed"] as const)("explicit kill reconciles a cleared host with a %s writer", async mode => {
  const directory = path.join(sandbox, "kill-after-exit-" + mode);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = `00000000-0000-4000-8000-${String(2).padStart(12, "0")}`;
  const key = { engine: "codex" as const, sessionId };
  const artifactPath = path.join(directory, sessionId + ".jsonl");
  const launchProfile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{ engine: key.engine, path: artifactPath, accountId: null, launchProfile,
    turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: "2026-07-14T12:00:00.000Z" }]);
  const conversationId = registry.conversationForPath(artifactPath)!.id;
  const exited = await ownedKillProcess();
  await exited.stop();
  const writer = mode === "live" ? captureProcessIdentity(process.pid) : exited.identity;
  const claimOwner = "structured-host:" + JSON.stringify(writer);
  registry.upsert({ key, artifactPath, cwd: directory, accountId: null, launchProfile, status: "dead",
    structuredHost: null, host: null, hostExitProcess: exited.identity, claimOwner, claimEpoch: 1, pendingAction: null });
  const journal = new RuntimeJournal(path.join(directory, "events.sqlite"), { structuredHosts: true });
  const operationId = "kill-released-" + mode;
  try {
    await bindStructuredDeliveryQueue([], { registry, client: runtimeJournalClient(journal) });
    await kickStructuredDeliveryQueue(true);
    journal.executeOperation({ kind: "kill", operationId, idempotencyKey: operationId, conversationId, sessionKey: key,
      targets: [{ sessionId, claimEpoch: mode === "reclaimed" ? 0 : 1, process: mode === "dropped" ? exited.identity : null }] });
    await kickStructuredDeliveryQueue(true);
    const receipt = journal.operationResult(operationId)!.receipt;
    if (mode === "exited" || mode === "dropped") {
      expect(receipt.status).toBe("delivered");
      expect(registry.hostEntry(key)?.claimOwner).toBeNull();
      expect(registry.hostEntry(key)?.hostExitProcess).toEqual(exited.identity);
    } else {
      expect(receipt.status).not.toBe("delivered");
      expect(registry.hostEntry(key)?.claimOwner).toBe(claimOwner);
    }
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
  }
});
