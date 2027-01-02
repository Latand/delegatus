import { deputyDeliveryOrigin } from "@/lib/orchestrator/deputyCommand";
import { admitOrchestratorRelay } from "@/lib/orchestrator/relay";
import { spawnMessageOrigin } from "./structuredSpawn";
import { grantQueueWorkspace } from "@/test-helpers/queueWorkspace";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { migrationDeliveryFixture } from "@/test-helpers/migrationDelivery";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { emptyLaunchProfile, type ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { recordFullAccount } from "@/lib/accounts/fullAccount.fixture";
import { HeldDeliveryDrain } from "@/lib/accounts/migration/heldDeliveryDrain";
import { createMigrationDeliveryPort } from "@/lib/accounts/migration/deliveryPort";
import { advanceConversationMigration } from "@/lib/accounts/migration/coordinator";
import { UnixRuntimeHostClient, type RuntimeHostClient } from "./client";
import { bindStructuredDeliveryQueue, publishStructuredDeliveryHost } from "./structuredDeliveryController";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { NativeCodexQueue } from "./nativeCodexQueue";
import { DeliveryProgressStore } from "./deliveryProgress";
import { FakeEngineHost } from "./fixtures/fakeEngineHost";
import type { EngineHost } from "./engineHost";
import { handOffRequestText, type NativeQueueProof } from "./nativeQueueContracts";
import { reconcileAccountMigrationCycle } from "@/lib/accounts/migration/controller";
import { drainHeldDeliveries } from "@/lib/accounts/migration/coordinator";
import { selectProjectAccount } from "@/lib/accounts/projectSelection";
import { interruptionObligationDirectory, interruptionObligationStore } from "./interruptionObligations";
import { accountManager } from "@/lib/accounts/manager";
import { personMessageOrigin } from "@/lib/team/authorship";
import { reconcileMemberRevocations } from "@/lib/team/memberRevocation";
import { revokeMember, restoreMember } from "@/lib/team/members";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { TEAMMATE_EDIT_HELD, TELEGRAM_HELD_FOR_OWNER } from "./structuredDeliveryQueue";
import { admitAgentInput, telegramWithheld } from "./telegramAuthority";
import { AUTHOR_ACCESS_LOST, AUTHOR_NOT_FOUND, parseMessageOrigin, type MessageOrigin } from "./messageOrigin";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { NextRequest } from "next/server";
import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { setConversationHostDependenciesForTests } from "@/app/api/conversation-host/dependencies";
import { applyConversationAction } from "@/lib/conversation/actions";
import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { dispatchStructuredControl } from "./structuredControls";
import { projectHostedRestart, runtimeJournalClient } from "./startupRecipient.fixture";
import { deliverHeldStructuredMessage, enqueueStructuredMessage } from "./structuredMessageDelivery";
import { handleRuntimeCommand } from "./http";

const roots: string[] = [];
afterEach(async () => {
  await bindStructuredDeliveryQueue([], { client: null });
  setSystemTime();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture<Engine extends "codex" | "claude" = "codex">(engine: Engine = "codex" as Engine) {
  const f = migrationDeliveryFixture(engine);
  roots.push(f.root);
  return f;
}

test.each((["send", "native"] as const).flatMap(mode => (["accepted", "before dispatch", "during journal transition"] as const).map(phase => [mode, phase] as const)))("proactive %s queue authority is checked at actuation: %s", async (mode, phase) => {
  const f = fixture();
  const { admitProactiveTask, decideProactiveTask, proactiveDecisionToken } = await import("@/lib/tasks/proactive");
  const { candidate, context, authority, NOW } = await import("@/lib/tasks/proactive.fixture");
  const project = `queue-authority-${mode}-${phase}`;
  const { task } = await admitProactiveTask({ ...candidate(`queued-${phase}`), project }, { ...context(), project }, undefined, authority());
  await decideProactiveTask(task.id, "adopt", "operator", proactiveDecisionToken(task), undefined, () => new Date(NOW).toISOString());
  f.registry.beginSpawnRequest({ engine: "codex", cwd: f.root, transport: "structured", conversationId: f.conversation.id,
    origin: { kind: "operator" }, clientAttemptId: `queued-${phase}`, taskIds: [task.id], launchProfile: emptyLaunchProfile({ cwd: f.root, title: "Continue retained proactive work" }) });
  const reject = () => decideProactiveTask(task.id, "reject", "operator", proactiveDecisionToken(task));
  let nativeCalls = 0;
  const binding = { threadId: f.key.sessionId, accountId: "account-a" };
  const input = [{ type: "text" as const, text: "Continue retained work" }];
  if (mode === "native") {
    const health = f.host.health.bind(f.host);
    f.host.health = async () => ({ ...await health(), activeFlags: ["native-queue"] });
    Object.assign(f.host, { nativeQueue: {
      queue: new NativeCodexQueue({ rpc: async (method, params) => {
        if (method === "thread/queue/list") return { data: [], nextCursor: null };
        nativeCalls++;
        return { queuedSubmission: { id: "native-proactive", clientUserMessageId: params.clientUserMessageId, input } };
      } }, binding.threadId),
      prepare: async () => input, evidence: async () => null,
      sendWithdrawn: async () => { throw new Error("unexpected withdrawn send"); },
    } });
    f.client.nativeQueueRead = async id => f.journal.nativeQueueRead(id);
    f.client.nativeQueueTransition = async (id, change) => {
      if (phase === "during journal transition" && id === "proactive-queued" && change.phase === "prepared") await reject();
      return f.journal.nativeQueueTransition(id, change);
    };
  }
  const transition = f.client.transitionOperation.bind(f.client);
  f.client.transitionOperation = async (...args) => {
    if (phase === "during journal transition" && args[0] === "proactive-queued" && args[1] === "delivering") await reject();
    return transition(...args);
  };
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client,
      hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    f.journal.executeOperation({ ...(mode === "send" ? { kind: "send", policy: "queue" } as const : { kind: "native-queue", action: "add", binding } as const),
      operationId: "proactive-queued", idempotencyKey: "proactive-queued", conversationId: f.conversation.id, text: input[0].text });
    if (phase === "before dispatch") await reject();
    await kickStructuredDeliveryQueue();
    expect(mode === "send" ? f.host.ledger.writes.length : nativeCalls).toBe(phase === "accepted" ? 1 : 0);
    if (mode === "native" && phase === "accepted") expect(f.journal.operationResult("proactive-queued")?.receipt.status).toBe("applied");
    if (phase !== "accepted") expect(f.journal.operationResult("proactive-queued")?.receipt)
      .toMatchObject({ status: "failed", reason: expect.stringContaining("rejected by the operator") });
  } finally { await f.cleanup(); }
});

test.each(["conversation", "orchestrator", "review implementer", "reviewer", "recovered source", "newer message"])("a fresh credit crossing stops an active %s and preserves recovery custody", async kind => {
  const f = fixture();
  let active = true, releases = 0, creates = 0, spare = false;
  const health = f.host.health.bind(f.host);
  f.host.health = async () => ({ ...await health(), status: active ? "active" : "dead", activeTurnRef: active ? "turn-a" : null });
  f.host.release = async () => { active = false; releases++; };
  if (["orchestrator", "review implementer", "reviewer"].includes(kind)) f.registry.rememberMembership(f.conversation.id, {
    kind: kind === "orchestrator" ? "orchestrator" : "flow", containerId: "fixture-owner", role: kind === "orchestrator" ? "orchestrator" : kind === "reviewer" ? "reviewer" : "implementer", slot: "review:1",
    stageId: null, stageOrder: null, round: 1, parentConversationId: null });
  const observe = (usedPercent: number) => f.registry.recordQuotaObservation({ engine: "codex", accountId: "account-a",
    authenticated: true, authCheckedAt: new Date().toISOString(), observedAt: new Date().toISOString(), bootId: "fixture",
    provenance: { source: "live", reason: null, staleSince: null }, limits: { session: null,
      weekly: { usedPercent, resetsAt: Math.floor(Date.now() / 1000) + 86400 }, plan: "pro", capturedAt: Date.now() / 1000,
      credits: { hasCredits: true, balance: "10", unlimited: false } } });
  observe(98);
  const successor = path.join(f.root, "successor.jsonl");
  const provider: import("@/lib/accounts/migration/contracts").SuccessorProviderPort = {
    virtualSource: true,
    create: async input => {
      expect(active).toBe(false); creates++;
      expect(input.targetAccountId).toBe("account-b");
      fs.copyFileSync(f.conversation.generations[0]!.path, successor);
      return { operationId: input.operationId, nativeId: "native-b", path: successor, continuityPaths: [successor], historyHash: "fixture",
        host: { kind: "codex-app-server", identity: "native-b", epoch: 1, verifiedAt: new Date().toISOString() } };
    }, verify: async () => {},
  };
  const store = interruptionObligationStore(interruptionObligationDirectory(f.registry.filename));
  const resumedHost = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {} });
  const originalEntry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
  let recoveries = 0;
  f.client.command = async command => f.journal.executeOperation(command);
  f.client.readSession = async identity => identity.conversationId === f.conversation.id
    ? f.journal.snapshot().sessions.find(session => session.conversationId === f.conversation.id) ?? null : null;
  const selection = spyOn(accountManager, "resolveProjectSpawn").mockImplementation((engine, request) => {
    const selected = selectProjectAccount({ ...request, engine, accounts: [{ id: "account-a", authPresent: true }, { id: "account-b", authPresent: true }],
      observations: f.registry.quotaObservations("codex"), bindings: [], now: Date.now() });
    return selected.kind === "available" && (spare || selected.accountId === "account-a") ? { kind: "available", account: { engine, accountId: selected.accountId!, kind: "managed",
      home: f.root, transcriptRoot: f.root, env: { NODE_ENV: "test" } } } : { kind: "exhausted", resetsAt: null, allowedAccountIds: ["account-a", "account-b"] };
  });
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client,
      hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0,
      recover: async () => {
        recoveries++;
        f.registry.upsert({ ...originalEntry, status: "idle", claimOwner: "fixture-resume" });
        await publishStructuredDeliveryHost({ key: f.key, host: resumedHost });
        return { target: null, path: originalEntry.artifactPath!, conversationId: f.conversation.id, spawned: true };
      } });
    expect(active).toBe(true);
    if (kind === "orchestrator") {
      const { recordLiveObservation } = await import("@/lib/accounts/liveLimits");
      const previous = f.registry.quotaObservations("codex")[0]!;
      recordLiveObservation({ ...previous, authCheckedAt: Date.now(), observedAt: Date.now(),
        limits: { ...previous.limits!, weekly: { usedPercent: 99, resetsAt: null } } }, "managed", { registry: f.registry });
      await kickStructuredDeliveryQueue();
    } else {
      await reconcileAccountMigrationCycle(f.registry, { tick: async engine => { if (engine === "codex") observe(99); } }, provider, { deliver: async () => "held" });
    }
    expect(active).toBe(false);
    expect(releases).toBe(1);
    expect(creates).toBe(0);
    expect(store.list()).toMatchObject([{ reason: "account-guard", state: kind === "reviewer" ? "discharged" : "owed", turnRef: "turn-a" }]);
    expect(fs.existsSync(f.conversation.generations[0]!.path)).toBe(true);
    if (kind === "recovered source") {
      observe(1);
      await kickStructuredDeliveryQueue();
      expect(recoveries).toBe(1);
      const { createMigrationDeliveryPort } = await import("@/lib/accounts/migration/deliveryPort");
      const { deliverHeldStructuredMessage } = await import("./structuredMessageDelivery");
      const delivery = createMigrationDeliveryPort({ structuredDelivery: request => deliverHeldStructuredMessage(request,
        { enabled: () => true, registry: () => f.registry, client: () => f.client, kick: () => {} }) });
      await reconcileAccountMigrationCycle(f.registry, { tick: async () => {} }, provider, delivery);
      await kickStructuredDeliveryQueue();
      expect(resumedHost.ledger.writes).toHaveLength(1);
      expect(resumedHost.ledger.writes[0]!.id).toBe(store.list()[0]!.id);
      expect(creates).toBe(0);
      return;
    }
    if (kind === "newer message") {
      setSystemTime(Date.now() + 1000);
      f.registry.holdDelivery(f.conversation.id, "newer operator work", "operator-followup", "text", [], null,
        { operationId: "operator-followup", kind: "send", policy: "queue", turnId: null });
    }
    const writes: string[] = [];
    const delivery = { deliver: async (input: { path: string; clientMessageId: string }) => {
      expect(input.path).toBe(successor); writes.push(input.clientMessageId); return "delivered" as const;
    } };
    spare = true;
    await kickStructuredDeliveryQueue();
    if (kind === "reviewer") {
      expect(creates).toBe(0);
      expect(store.list()[0]!.resolution).toContain("flow relaunches");
      expect(f.registry.conversationMemberships(f.conversation.id)).toMatchObject([{ containerId: "fixture-owner", role: "reviewer", round: 1 }]);
      return;
    }
    expect(creates).toBe(0);
    await reconcileAccountMigrationCycle(f.registry, { tick: async () => {} }, provider, delivery);
    expect(creates).toBe(1);
    expect(f.registry.conversation(f.conversation.id)?.generations.at(-1)).toMatchObject({ accountId: "account-b", path: successor });
    await drainHeldDeliveries(f.conversation.id, delivery, f.registry);
    await kickStructuredDeliveryQueue();
    await drainHeldDeliveries(f.conversation.id, delivery, f.registry);
    expect(writes).toEqual([kind === "newer message" ? "operator-followup" : store.list()[0]!.id]);
    expect(creates).toBe(1);
    expect(store.list()[0]!.state).toBe(kind === "newer message" ? "discharged" : "delivered");
  } finally { selection.mockRestore(); await f.cleanup(); }
});

test("a persisted guard migration rechecks capacity before creating its successor", async () => {
  const f = fixture();
  f.registry.requestConversationReseat(f.conversation.id, "account-b", undefined, undefined, true);
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const reopened = new AgentRegistry(f.registry.filename, undefined, undefined, { sqliteMode: "sqlite" });
  const selection = spyOn(accountManager, "resolveProjectSpawn").mockReturnValue({ kind: "exhausted", resetsAt: null, allowedAccountIds: ["account-b"] });
  let creates = 0;
  try {
    expect(reopened.conversation(f.conversation.id)?.migration?.creditGuard).toBe(true);
    await advanceConversationMigration(f.conversation.id, reopened, { virtualSource: true,
      create: async () => { creates++; throw Error("inadmissible target must not launch"); }, verify: async () => {} }, { deferBoardRepair: true });
    expect(creates).toBe(0);
    expect(reopened.conversation(f.conversation.id)?.generations).toHaveLength(1);
    expect(reopened.conversation(f.conversation.id)?.migration?.phase).toBe("failed-recoverable");
  } finally { selection.mockRestore(); reopened.close(); await f.cleanup(); }
});

test("a new active turn replaces an older owed cut before its host is stopped", async () => {
  const f = fixture();
  const store = interruptionObligationStore(interruptionObligationDirectory(f.registry.filename));
  store.record({ conversationId: f.conversation.id, engine: "codex", hostKey: `codex:${f.key.sessionId}`,
    path: f.conversation.generations[0]!.path, owner: { pid: 1, startIdentity: "fake:1" }, claimEpoch: 1,
    turnRef: "older-turn", boundary: "paid-credit-guard", reason: "account-guard", checkpoint: { lastEventKind: null, lastEventAt: Date.now() }, seat: null });
  f.registry.recordQuotaObservation({ engine: "codex", accountId: "account-a", authenticated: true, authCheckedAt: new Date().toISOString(),
    observedAt: new Date().toISOString(), bootId: "fixture", provenance: { source: "live", reason: null, staleSince: null },
    limits: { session: null, weekly: { usedPercent: 99, resetsAt: null }, plan: "pro", capturedAt: Date.now() / 1000,
      credits: { hasCredits: true, balance: "10", unlimited: false } } });
  let active = true;
  const health = f.host.health.bind(f.host);
  f.host.health = async () => ({ ...await health(), status: active ? "active" : "dead", activeTurnRef: active ? "current-turn" : null });
  f.host.release = async () => { active = false; };
  const selection = spyOn(accountManager, "resolveProjectSpawn").mockReturnValue({ kind: "exhausted", resetsAt: null, allowedAccountIds: ["account-a"] });
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client,
      hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    await kickStructuredDeliveryQueue();
    expect(active).toBe(false);
    expect(store.list().find(cut => cut.turnRef === "older-turn")?.state).toBe("discharged");
    expect(store.list().filter(cut => cut.state === "owed")).toMatchObject([{ turnRef: "current-turn" }]);
  } finally { selection.mockRestore(); await f.cleanup(); }
});

test.each(["before dispatch", "during journal transition"])("paid-credit guard refuses a queued Codex turn %s", async phase => {
  const f = fixture();
  const observe = (usedPercent: number) => f.registry.recordQuotaObservation({ engine: "codex", accountId: "account-a",
    authenticated: true, authCheckedAt: new Date().toISOString(), observedAt: new Date().toISOString(), bootId: "fixture",
    provenance: { source: "live", reason: null, staleSince: null }, limits: { session: null,
      weekly: { usedPercent, resetsAt: Math.floor(Date.now() / 1000) + 86400 }, plan: "pro", capturedAt: Date.now() / 1000,
      credits: { hasCredits: true, balance: "10", unlimited: false } } });
  observe(phase === "before dispatch" ? 99 : 98);
  const transition = f.client.transitionOperation.bind(f.client);
  f.client.transitionOperation = async (...args) => {
    if (phase === "during journal transition" && args[0] === "guarded-send" && args[1] === "delivering") observe(99);
    return transition(...args);
  };
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client,
      hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    f.journal.executeOperation({ kind: "send", operationId: "guarded-send", idempotencyKey: "guarded-send",
      conversationId: f.conversation.id, text: "continue", policy: "queue" });
    await kickStructuredDeliveryQueue();
    expect(f.host.ledger.writes).toHaveLength(0);
    expect(f.journal.operationResult("guarded-send")?.receipt).toMatchObject({ status: "failed", reason: expect.stringContaining("paid-credit guard") });
    observe(1);
    f.journal.executeOperation({ kind: "send", operationId: "after-reset", idempotencyKey: "after-reset",
      conversationId: f.conversation.id, text: "continue", policy: "queue" });
    await kickStructuredDeliveryQueue();
    expect(f.host.ledger.writes).toHaveLength(1);
  } finally { await f.cleanup(); }
});

test("a production drain settles a native entry solely through canonical reconciliation (#1674)", async () => {
  const f = fixture();
  const binding = { threadId: f.key.sessionId, accountId: "account-a" };
  const input = [{ type: "text" as const, text: "queued native message" }];
  let proof: NativeQueueProof | null = null;
  let evidenceReads = 0;
  let actuations = 0;
  const nativeHost = Object.assign(f.host, { nativeQueue: {
    queue: new NativeCodexQueue({ rpc: async () => { actuations++; throw new Error("reconciliation must not actuate Codex"); } }, binding.threadId),
    prepare: async () => input,
    evidence: async () => { evidenceReads++; return proof; },
    sendWithdrawn: async () => { actuations++; throw new Error("reconciliation must not send"); },
  } });
  const health = nativeHost.health.bind(nativeHost);
  nativeHost.health = async () => ({ ...await health(), activeFlags: ["native-queue"] });
  f.client.nativeQueueRead = async id => f.journal.nativeQueueRead(id);
  f.client.nativeQueueTransition = async (id, change) => f.journal.nativeQueueTransition(id, change);
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: nativeHost }], {
      registry: f.registry, client: f.client,
      hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0,
    });
    expect(f.journal.executeOperation({ kind: "native-queue", operationId: "native-convergence", idempotencyKey: "native-convergence",
      conversationId: f.conversation.id, action: "add", binding, text: input[0].text }).receipt.status).toBe("queued");
    f.journal.nativeQueueTransition("native-convergence", { phase: "prepared", input });
    f.journal.nativeQueueTransition("native-convergence", { phase: "acknowledged", nativeSubmissionId: "native-submission" });
    await kickStructuredDeliveryQueue();
    for (let attempt = 0; attempt < 100 && evidenceReads === 0; attempt++) await Bun.sleep(5);
    const entry = f.journal.nativeQueueRead(f.conversation.id)[0]!;
    expect(entry.state).toBe("queued");
    expect(entry.proof).toBeNull();
    expect(evidenceReads).toBeGreaterThan(0);
    proof = { threadId: binding.threadId, clientUserMessageId: entry.clientUserMessageId, revision: entry.revision,
      turnId: "canonical-turn", itemId: "canonical-item", input };
    for (let attempt = 0; attempt < 100 && f.journal.nativeQueueRead(f.conversation.id)[0]?.state !== "delivered"; attempt++) {
      await kickStructuredDeliveryQueue();
      await Bun.sleep(5);
    }
    expect(f.journal.nativeQueueRead(f.conversation.id)[0]).toMatchObject({ state: "delivered", proof });
    expect(f.journal.operationResult("native-convergence")?.receipt.status).toBe("delivered");
    expect(f.host.ledger.writes).toHaveLength(0);
    expect(actuations).toBe(0);
  } finally { await f.cleanup(); }
});

for (const phase of ["before dispatch", "during delivering journal write"] as const)
test(`production journal queue refuses a revoked owner's first prompt without a cancellation registry write (${phase})`, async () => {
  const f = fixture();
  const begun = beginLegacySpawnFixture(f.registry, { engine: "codex", cwd: f.root, clientAttemptId: "relay-owner-revoked-journal", transport: "structured" });
  if (begun.kind !== "created") throw Error("owner receipt fixture unavailable");
  const operationId = `spawn_message_${begun.receipt.launchId}`;
  const conversationId = begun.receipt.conversationId;
  const key = { engine: "codex" as const, sessionId: crypto.randomUUID() };
  const profile = emptyLaunchProfile({ cwd: f.root, title: "Owner cutoff fixture" });
  const staged = f.registry.stageStructuredSpawn(begun.receipt.launchId, {
    key, artifactPath: path.join(f.root, `${key.sessionId}.jsonl`), cwd: f.root, accountId: "account-a", launchProfile: profile,
    status: "idle", host: null, structuredHost: { kind: "codex-app-server", endpoint: "fake:owner", process: null,
      eventCursor: 0, protocolVersion: "fake", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 1, claimOwner: "fixture", pendingAction: "spawn", structuredHostOperationId: begun.receipt.launchId,
  });
  if (staged.kind !== "settled") throw Error("owner host fixture unavailable");
  const delivery = f.registry.holdDelivery(conversationId, "Revoked owner instruction", `spawn_${begun.receipt.launchId}`, "text", [], null, { operationId });
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(f.root, "relay-state");
  const { reserveRun, updateRelayStore } = await import("@/lib/externalRelay/store");
  const { procBackend } = await import("@/lib/proc");
  const transition = f.client.transitionOperation.bind(f.client);
  const writer = spyOn(f.client, "transitionOperation").mockImplementation(async (...args) => {
    const result = await transition(...args);
    if (phase === "during delivering journal write" && args[1] === "delivering") {
      updateRelayStore(s => ({ ...s, relays: s.relays.map(relay => ({ ...relay,
        targets: relay.targets.map(target => ({ ...target, ownerTier: false })) })) }));
    }
    return result;
  });
  if (phase === "during delivering journal write") {
    updateRelayStore(s => ({ ...s, relays: [{ id: "relay_fixture", paused: false,
      pairedAt: "2026-01-01T00:00:00.000Z", owner: { namespace: "telegram", id: "1" },
      credential: crypto.randomUUID(), targets: [{ id: "target_fixture", project: null, enabled: true, ownerTier: true }] } as typeof s.relays[number]] }));
    reserveRun({ requestId: "revoked-journal", leaseId: "lease_fixture", relayId: "relay_fixture", targetId: "target_fixture",
      conversationId, ownerTurn: { clientAttemptId: begun.receipt.clientAttemptId! }, ownerPid: process.pid,
      ownerIdentity: procBackend.processIdentity(process.pid), childPid: null, childIdentity: null, runDir: "", startedAt: new Date().toISOString() }, 1);
  }
  const send = spyOn(f.host, "send");
  fs.writeFileSync(staged.entry.artifactPath, "{}\n");
  f.registry.completeSpawn(begun.receipt.launchId, { ...staged.entry, pendingAction: null });
  try {
    await bindStructuredDeliveryQueue([{ key, host: f.host }], { registry: f.registry, client: f.client });
    const admitted = f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId, conversationId, text: delivery.text, policy: "queue" });
    expect(admitted.receipt.status).toBe("queued");
    await kickStructuredDeliveryQueue();
    expect(send).not.toHaveBeenCalled();
    if (phase === "during delivering journal write") expect(writer.mock.calls.some(call => call[1] === "delivering")).toBe(true);
    expect(f.journal.operationResult(operationId)?.receipt.status).toBe("failed");
  } finally {
    writer.mockRestore(); send.mockRestore(); await f.cleanup();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  }
});

test("production journal dispatch refuses a queued owner continuation after its authority is revoked", async () => {
  const f = fixture();
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(f.root, "owner-continuation-state");
  const { reserveRun, updateRelayStore, dropRun } = await import("@/lib/externalRelay/store");
  const { procBackend } = await import("@/lib/proc");
  const requestId = "queued-continuation-revocation";
  const operationId = `relay-owner-${requestId}`;
  updateRelayStore(store => ({ ...store, relays: [{ id: "relay_fixture", paused: false,
      pairedAt: "2026-01-01T00:00:00.000Z", owner: { namespace: "telegram", id: "1" },
    credential: crypto.randomUUID(), targets: [{ id: "target_fixture", project: null, enabled: true, ownerTier: true }] } as typeof store.relays[number]] }));
  reserveRun({ requestId, leaseId: "lease_fixture", relayId: "relay_fixture", targetId: "target_fixture",
    conversationId: f.conversation.id, ownerTurn: { clientAttemptId: operationId, continuation: { operationId } },
    ownerPid: process.pid, ownerIdentity: procBackend.processIdentity(process.pid), childPid: null, childIdentity: null,
    runDir: "", startedAt: new Date().toISOString() }, 1);
  f.registry.holdDelivery(f.conversation.id, "continued owner request", operationId, "text", [], null,
    { operationId, kind: "send", policy: "queue", turnId: null });
  const send = spyOn(f.host, "send");
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client });
    const admitted = f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
      conversationId: f.conversation.id, text: "continued owner request", policy: "queue" });
    expect(admitted.receipt.status).toBe("queued");
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay,
      targets: relay.targets.map(target => ({ ...target, ownerTier: false })) })) }));
    await kickStructuredDeliveryQueue();
    expect(send).not.toHaveBeenCalled();
    expect(f.journal.operationResult(operationId)?.receipt.status).not.toBe("delivered");
  } finally {
    send.mockRestore(); dropRun(requestId); await f.cleanup();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  }
});

test("background owner first-prompt journal failures scrub logs outside the original spawn scope", async () => {
  const f = fixture();
  const previousState = process.env.LLV_STATE_DIR, previousToken = process.env.LLV_TOKEN;
  process.env.LLV_STATE_DIR = path.join(f.root, "relay-state");
  const { reserveRun, updateRelayStore } = await import("@/lib/externalRelay/store");
  const { procBackend } = await import("@/lib/proc");
  const { rotateOperatorSpawnCapability } = await import("@/lib/agent/operatorCapability");
  const relayCredential = crypto.randomUUID(), installCredential = crypto.randomUUID();
  process.env.LLV_TOKEN = installCredential;
  const spawnCredential = rotateOperatorSpawnCapability();
  const keyMaterial = "-----BEGIN PRIVATE KEY-----\nfixture-private-material\n-----END PRIVATE KEY-----";
  const leak = `${relayCredential} ${installCredential} ${spawnCredential} ${f.root} ${keyMaterial}`;
  const failure = Object.assign(new Error(leak), { details: { credential: relayCredential, transcript: f.root }, cause: new Error(leak) });
  failure.stack = `Error: ${leak}\n at ${f.root}/transcript.jsonl:12:1`;
  const emitted: unknown[][] = [];
  const logger = spyOn(console, "error").mockImplementation((...args) => { emitted.push(args); });
  let writer: ReturnType<typeof spyOn> | null = null;
  const send = spyOn(f.host, "send");
  try {
    // Recover a durable owner receipt in startup context, with no spawn async scope.
    const begun = beginLegacySpawnFixture(f.registry, { engine: "codex", cwd: f.root, clientAttemptId: "relay-owner-background-diagnostic", transport: "structured" });
    if (begun.kind !== "created") throw Error("owner receipt fixture unavailable");
    const conversationId = begun.receipt.conversationId, operationId = `spawn_message_${begun.receipt.launchId}`;
    const key = { engine: "codex" as const, sessionId: crypto.randomUUID() };
    const staged = f.registry.stageStructuredSpawn(begun.receipt.launchId, {
      key, artifactPath: path.join(f.root, `${key.sessionId}.jsonl`), cwd: f.root, accountId: "account-a", launchProfile: emptyLaunchProfile({ cwd: f.root }),
      status: "idle", host: null, structuredHost: { kind: "codex-app-server", endpoint: "fake:owner", process: null,
        eventCursor: 0, protocolVersion: "fake", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
      claimEpoch: 1, claimOwner: "fixture", pendingAction: "spawn", structuredHostOperationId: begun.receipt.launchId,
    });
    if (staged.kind !== "settled") throw Error("owner host fixture unavailable");
    fs.writeFileSync(staged.entry.artifactPath, "{}\n");
    f.registry.completeSpawn(begun.receipt.launchId, { ...staged.entry, pendingAction: null });
    await bindStructuredDeliveryQueue([{ key, host: f.host }], { registry: f.registry, client: f.client });
    updateRelayStore(store => ({ ...store, relays: [{ id: "relay_fixture", paused: false,
      pairedAt: "2026-01-01T00:00:00.000Z", owner: { namespace: "telegram", id: "1" },
      credential: relayCredential, targets: [{ id: "target_fixture", project: null, enabled: true, ownerTier: true }] } as typeof store.relays[number]] }));
    reserveRun({ requestId: "background-diagnostic", leaseId: "lease_fixture", relayId: "relay_fixture", targetId: "target_fixture",
      conversationId, ownerTurn: { clientAttemptId: begun.receipt.clientAttemptId! }, ownerPid: process.pid,
      ownerIdentity: procBackend.processIdentity(process.pid), childPid: null, childIdentity: null, runDir: "", startedAt: new Date().toISOString() }, 1);
    const delivery = f.registry.holdDelivery(conversationId, "Owner instruction", `spawn_${begun.receipt.launchId}`, "text", [], null, { operationId });
    const transition = f.client.transitionOperation.bind(f.client);
    writer = spyOn(f.client, "transitionOperation").mockImplementation(async (...args) => {
      if (args[1] === "delivering") throw failure;
      return transition(...args);
    });
    expect(f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId, conversationId, text: delivery.text, policy: "queue" }).receipt.status).toBe("queued");
    const { ownerRelaySpawnAuthorized } = await import("@/lib/externalRelay/ownerAuthority");
    expect(ownerRelaySpawnAuthorized(begun.receipt.clientAttemptId)).toBe(true);
    await kickStructuredDeliveryQueue();
    expect(f.journal.operationResult(operationId)?.receipt).toMatchObject({ status: "queued" });
    expect(writer).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    const logs = JSON.stringify(emitted, (_key, value) => value instanceof Error
      ? Object.fromEntries(Object.getOwnPropertyNames(value).map(key => [key, (value as unknown as Record<string, unknown>)[key]])) : value);
    expect(logs).toContain("conversation drain failed");
    expect(logs).toContain("queue drain failed");
    expect(logs).toContain(conversationId);
    for (const secret of [relayCredential, installCredential, spawnCredential, f.root, "fixture-private-material", "BEGIN PRIVATE KEY"])
      expect(logs).not.toContain(secret);
  } finally {
    writer?.mockRestore(); send.mockRestore(); await f.cleanup(); logger.mockRestore();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
    if (previousToken === undefined) delete process.env.LLV_TOKEN; else process.env.LLV_TOKEN = previousToken;
  }
});

// The test account owns only the synthetic transcript in this fixture.
// Keep the real queue, migration and authentication error transitions.
function fixturePreflight(f: ReturnType<typeof fixture>) {
  return async (source: { path: string; accountId: string | null }) => {
    if (source.path !== f.conversation.generations.at(-1)!.path || source.accountId !== "account-a") {
      throw new Error("unexpected switch source");
    }
  };
}

test("production controller applies a pick after usage_limit_exceeded without another message or turn end", async () => {
  const f = fixture();
  let creates = 0;
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client,
      reconfigure: {
        preflightSource: fixturePreflight(f),
        validateAccount: async () => {}, resolveAccount: () => ({}) as never, releaseHost: async () => true,
        migrate: (id, _target, registry, ownsOperation, reconfigureOperationId) => advanceConversationMigration(id, registry, {
          create: async input => { creates++; return { operationId: input.operationId, nativeId: "successor", path: path.join(f.root, "successor.jsonl"),
            continuityPaths: [], historyHash: "fixture", host: { kind: "codex-app-server", identity: "fixture-successor", epoch: 1, verifiedAt: new Date().toISOString() } }; },
          verify: async () => {},
        }, { ownsOperation, reconfigureOperationId }),
      },
    });
    f.journal.executeOperation({ kind: "reconfigure", operationId: "switch", idempotencyKey: "switch",
      conversationId: f.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-b" });
    await kickStructuredDeliveryQueue();
    expect(f.journal.operationResult("switch")?.receipt.status).toBe("applied");
    expect(f.registry.conversation(f.conversation.id)?.migration?.phase).toBe("committed");
    expect(f.registry.conversation(f.conversation.id)?.generations.at(-1)?.accountId).toBe("account-b");
    expect(creates).toBe(1);
  } finally { await bindStructuredDeliveryQueue([], { client: null }); f.journal.close(); f.registry.close(); }
});

test("production native-queue reconciliation bounds retries despite sixty seconds of admission wakes", async () => {
  const f = fixture();
  const nativeHost = Object.assign(f.host, { nativeQueue: {} as NonNullable<EngineHost["nativeQueue"]> });
  let reads = 0;
  f.client.nativeQueueRead = async () => { reads++; throw new Error("runtime host request timed out"); };
  f.client.nativeQueueTransition = async () => { throw new Error("unexpected transition"); };
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: nativeHost }], { registry: f.registry, client: f.client });
    let snapshots = 0;
    const snapshot = f.registry.readOnlySnapshot.bind(f.registry);
    f.registry.readOnlySnapshot = () => { snapshots++; return snapshot(); };
    const start = Date.now();
    for (let elapsed = 0; elapsed < 60_000; elapsed += 100) {
      setSystemTime(start + elapsed);
      await kickStructuredDeliveryQueue();
    }
    expect(reads).toBeGreaterThan(1);
    expect(reads).toBeLessThanOrEqual(7);
    expect(snapshots).toBeLessThanOrEqual(40);
  } finally { await bindStructuredDeliveryQueue([], { client: null }); f.journal.close(); f.registry.close(); }
});

async function silentRuntime(root: string) {
  const sockets = new Set<net.Socket>();
  let requests = 0;
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", () => requests++);
  });
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\llv-silent-${crypto.randomUUID()}` : path.join(root, "host.sock");
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  return { client: new UnixRuntimeHostClient(socketPath, 10, 10, 10), requests: () => requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function addTarget(f: ReturnType<typeof fixture>, name: string) {
  const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
  const pathname = path.join(f.root, `${name}.jsonl`);
  fs.writeFileSync(pathname, "");
  f.registry.reconcileConversations([{ engine: "codex", path: pathname, accountId: "account-a",
    launchProfile: entry.launchProfile!, turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: new Date().toISOString() }]);
  const conversation = f.registry.conversationForPath(pathname)!;
  const key = { engine: "codex" as const, sessionId: conversation.generations.at(-1)!.id };
  f.registry.upsert({ ...entry, key, artifactPath: pathname });
  const host = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {} });
  return { key, host, conversation };
}

test.each(["native-read", "receipt-read"] as const)("production controller bounds total native execution and reconciliation reads with parked and successful targets (%s)", async fault => {
  const f = fixture();
  const silent = await silentRuntime(f.root);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const parked = addTarget(f, "parked");
  const healthy = addTarget(f, "healthy");
  const native = new NativeCodexQueue({ rpc: async () => { throw new Error("must not actuate an unreadable queue"); } }, f.key.sessionId);
  const nativeHost = Object.assign(f.host, { nativeQueue: { queue: native,
    prepare: async () => [], evidence: async () => null, sendWithdrawn: async () => { throw new Error("unexpected send"); },
  } });
  let interrupts = 0;
  nativeHost.interrupt = async () => { interrupts++; };
  const health = nativeHost.health.bind(nativeHost);
  nativeHost.health = async () => ({ ...await health(), status: "active", activeTurnRef: "native-turn", activeFlags: ["native-queue"] });
  f.client.nativeQueueRead = id => silent.client.nativeQueueRead!(id);
  f.client.nativeQueueTransition = async (id, change) => f.journal.nativeQueueTransition(id, change);
  if (fault === "receipt-read") {
    const operationStatus = f.client.operationStatus.bind(f.client);
    f.client.operationStatus = (id, options) => id === "native-send"
      ? silent.client.operationStatus(id, options) : operationStatus(id, options);
  }
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: nativeHost }, parked, healthy], { registry: f.registry, client: f.client });
    f.journal.executeOperation({ kind: "native-queue", operationId: "native-send", idempotencyKey: "native-send",
      conversationId: f.conversation.id, action: "add", text: "preserve original payload", binding: { threadId: f.key.sessionId, accountId: "account-a" } });
    f.journal.executeOperation({ kind: "reconfigure", operationId: "parked-pick", idempotencyKey: "parked-pick",
      conversationId: parked.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-b" });
    const original = f.journal.nativeQueueRead(f.conversation.id)[0]!;
    const start = Date.now();
    for (let elapsed = 0; elapsed < 60_000; elapsed += 100) {
      setSystemTime(start + elapsed);
      if (elapsed % 10_000 === 0) f.journal.executeOperation({ kind: "send", operationId: `healthy-${elapsed}`, idempotencyKey: `healthy-${elapsed}`,
        conversationId: healthy.conversation.id, text: "continue", policy: "queue" });
      if (elapsed === 50_000) f.journal.executeOperation({ kind: "interrupt", operationId: "native-interrupt", idempotencyKey: "native-interrupt",
        conversationId: f.conversation.id });
      await kickStructuredDeliveryQueue();
    }
    expect(interrupts).toBe(1);
    expect(f.journal.operationResult("native-interrupt")?.receipt.status).toBe("interrupted");
    expect(healthy.host.ledger.writes).toHaveLength(6);
    expect(f.journal.operationResult("parked-pick")?.receipt.status).toBe("queued");
    expect(f.journal.operationResult("native-send")?.receipt.status).toBe("queued");
    expect(f.journal.nativeQueueRead(f.conversation.id)[0]).toEqual(original);
    expect(silent.requests()).toBeGreaterThan(1);
    expect(silent.requests()).toBeLessThanOrEqual(14);
  } finally { await f.cleanup(); await silent.close(); errors.mockRestore(); }
}, 20_000);

test("production controller bounds effect reads when the runtime socket never answers", async () => {
  const f = fixture();
  const silent = await silentRuntime(f.root);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client });
    f.client.effectBatch = (kinds, after) => silent.client.effectBatch(kinds, after);
    const start = Date.now();
    for (let elapsed = 0; elapsed < 60_000; elapsed += 100) {
      setSystemTime(start + elapsed);
      await kickStructuredDeliveryQueue();
    }
    expect(silent.requests()).toBeGreaterThan(1);
    /* A listing that never answers is asked for once every two seconds, so a
       message waits no longer than that after the journal is back. */
    expect(silent.requests()).toBeLessThanOrEqual(31);
  } finally { await f.cleanup(); await silent.close(); errors.mockRestore(); }
}, 20_000);

test.each(["queued", "applying"] as const)("production switch bounds unanswered applying transitions with a parked peer (durable: %s)", async durable => {
  const f = fixture();
  const parked = addTarget(f, "parked");
  const healthy = addTarget(f, "healthy");
  const silent = await silentRuntime(f.root);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  let validations = 0;
  let controlTurn: string | null = null;
  let interrupts = 0;
  const health = f.host.health.bind(f.host);
  f.host.health = async () => ({ ...await health(), ...(controlTurn ? { status: "active" as const, activeTurnRef: controlTurn } : {}) });
  f.host.interrupt = async () => { interrupts++; controlTurn = null; };
  const transition = f.client.transitionOperation.bind(f.client);
  f.client.transitionOperation = async (id, status, details, options) => {
    if (id === "switch" && status === "applying") {
      if (durable === "applying") await transition(id, status, details, options);
      return silent.client.transitionOperation(id, status, details, options);
    }
    return transition(id, status, details, options);
  };
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }, parked, healthy], { registry: f.registry, client: f.client,
      reconfigure: { preflightSource: fixturePreflight(f), validateAccount: async () => { validations++; throw new Error("replacement account requires authentication"); } },
    });
    f.journal.executeOperation({ kind: "reconfigure", operationId: "switch", idempotencyKey: "switch",
      conversationId: f.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-b" });
    f.journal.executeOperation({ kind: "reconfigure", operationId: "parked-pick", idempotencyKey: "parked-pick",
      conversationId: parked.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-b" });
    const delivery = f.registry.holdDelivery(f.conversation.id, "preserve original payload", "held-send", "text", [], null,
      { operationId: "held-send", kind: "send", policy: "queue", turnId: null });
    f.journal.executeOperation({ kind: "send", operationId: "held-send", idempotencyKey: "held-send",
      conversationId: f.conversation.id, text: "preserve original payload", policy: "queue" });
    const original = f.registry.readOnlySnapshot().heldDeliveries[delivery.id];
    const start = Date.now();
    for (let elapsed = 0; elapsed < 60_000; elapsed += 100) {
      setSystemTime(start + elapsed);
      if (elapsed % 10_000 === 0) f.journal.executeOperation({ kind: "send", operationId: `healthy-${elapsed}`, idempotencyKey: `healthy-${elapsed}`,
        conversationId: healthy.conversation.id, text: "continue", policy: "queue" });
      if (elapsed === 50_000) {
        controlTurn = "control-turn";
        f.journal.append({ scope: { type: "session", id: f.conversation.id }, kind: "session-status",
          payload: { conversationId: f.conversation.id, host: "hosted", turn: "running", activeTurnId: controlTurn } });
        f.journal.executeOperation({ kind: "interrupt", operationId: "switch-interrupt", idempotencyKey: "switch-interrupt",
          conversationId: f.conversation.id });
      }
      await kickStructuredDeliveryQueue();
    }
    expect(f.journal.operationResult("switch-interrupt")?.receipt.status).toBe("interrupted");
    expect(interrupts).toBe(1);
    expect(healthy.host.ledger.writes).toHaveLength(6);
    expect(f.journal.operationResult("switch")?.receipt.status).toBe(durable);
    expect(f.journal.operationResult("parked-pick")?.receipt.status).toBe("queued");
    expect(f.journal.operationResult("held-send")?.receipt.status).toBe("queued");
    expect(f.registry.readOnlySnapshot().heldDeliveries[delivery.id]).toEqual(original);
    expect(f.host.ledger.writes).toHaveLength(0);
    expect(validations).toBe(0);
    expect(silent.requests()).toBeGreaterThan(1);
    expect(silent.requests()).toBeLessThanOrEqual(7);
    // A fresh choice must not inherit the unanswered operation's deadline.
    f.journal.executeOperation({ kind: "reconfigure", operationId: "replacement", idempotencyKey: "replacement",
      conversationId: f.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-c" });
    await kickStructuredDeliveryQueue();
    expect(f.journal.operationResult("switch")?.receipt.reason).toBe("superseded");
    expect(f.journal.operationResult("replacement")?.receipt.reason).toBe("replacement account requires authentication");
    expect(validations).toBe(1);
  } finally { await f.cleanup(); await silent.close(); errors.mockRestore(); }
}, 20_000);

test.each(["queued", "applied", "failed", "cancelled", "superseded"] as const)("production switch bounds unanswered %s settlement with a parked peer", async fault => {
  const f = fixture();
  const parked = addTarget(f, "parked");
  const healthy = addTarget(f, "healthy");
  const silent = await silentRuntime(f.root);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  let creates = 0;
  let controlTurn: string | null = null;
  let interrupts = 0;
  const health = f.host.health.bind(f.host);
  f.host.health = async () => ({ ...await health(), ...(controlTurn ? { status: "active" as const, activeTurnRef: controlTurn } : {}) });
  f.host.interrupt = async () => { interrupts++; controlTurn = null; };
  const transition = f.client.transitionOperation.bind(f.client);
  const faultStatus = fault === "cancelled" || fault === "superseded" ? "failed" : fault;
  f.client.transitionOperation = (id, status, details, options) => id === "switch" && status === faultStatus
    ? silent.client.transitionOperation(id, status, details, options) : transition(id, status, details, options);
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }, parked, healthy], { registry: f.registry, client: f.client,
      reconfigure: {
        preflightSource: fixturePreflight(f),
        validateAccount: async () => { if (fault === "failed") throw new Error("target account requires authentication"); },
        resolveAccount: () => ({}) as never, releaseHost: async () => true,
        migrate: (id, _target, registry, ownsOperation, reconfigureOperationId) => fault === "queued"
          ? Promise.resolve(registry.conversation(id)!)
          : advanceConversationMigration(id, registry, {
            create: async input => { creates++; return { operationId: input.operationId, nativeId: "successor", path: path.join(f.root, "successor.jsonl"),
              continuityPaths: [], historyHash: "fixture", host: { kind: "codex-app-server", identity: "fixture-successor", epoch: 1, verifiedAt: new Date().toISOString() } }; },
            verify: async () => {},
          }, { ownsOperation, reconfigureOperationId }),
      },
    });
    f.journal.executeOperation({ kind: "reconfigure", operationId: "switch", idempotencyKey: "switch",
      conversationId: f.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-b" });
    f.journal.executeOperation({ kind: "reconfigure", operationId: "parked-pick", idempotencyKey: "parked-pick",
      conversationId: parked.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-b" });
    if (fault === "cancelled") f.registry.withdrawConversationReconfigure(f.conversation.id, "switch");
    if (fault === "queued" || fault === "applied" || fault === "failed") f.journal.transitionOperation("switch", "applying");
    if (fault === "superseded") f.journal.executeOperation({ kind: "reconfigure", operationId: "replacement", idempotencyKey: "replacement",
      conversationId: f.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-c" });
    const start = Date.now();
    for (let elapsed = 0; elapsed < 60_000; elapsed += 100) {
      setSystemTime(start + elapsed);
      if (elapsed % 10_000 === 0) f.journal.executeOperation({ kind: "send", operationId: `healthy-${elapsed}`, idempotencyKey: `healthy-${elapsed}`,
        conversationId: healthy.conversation.id, text: "continue", policy: "queue" });
      // Repeated controls cannot bypass the switch's deadline, even during
      // cancellation or cleanup of the previous choice.
      if (fault !== "applied" && elapsed % 10_000 === 0) {
        controlTurn = `control-${elapsed}`;
        f.journal.append({ scope: { type: "session", id: f.conversation.id }, kind: "session-status",
          payload: { conversationId: f.conversation.id, host: "hosted", turn: "running", activeTurnId: controlTurn } });
        f.journal.executeOperation({ kind: "interrupt", operationId: `interrupt-${elapsed}`, idempotencyKey: `interrupt-${elapsed}`,
          conversationId: f.conversation.id });
      }
      await kickStructuredDeliveryQueue();
    }
    expect(healthy.host.ledger.writes).toHaveLength(6);
    expect(interrupts).toBe(fault === "applied" ? 0 : 6);
    if (fault !== "applied") for (let elapsed = 0; elapsed < 60_000; elapsed += 10_000) {
      expect(f.journal.operationResult(`interrupt-${elapsed}`)?.receipt).toMatchObject({ status: "interrupted" });
    }
    expect(f.journal.operationResult("parked-pick")?.receipt.status).toBe("queued");
    expect(f.journal.operationResult("switch")?.receipt.status).toBe(fault === "cancelled" || fault === "superseded" ? "queued" : "applying");
    /* A failed switch writes its hold before its failure reaches the journal
       (docs/design/delivery-progress-and-drain.md, C3), so the hold already
       stands while that transition is unanswered. */
    if (fault === "failed") expect(f.registry.switchHold(f.conversation.id)?.reason).toBe("target account requires authentication");
    else expect(f.registry.switchHold(f.conversation.id)).toBeNull();
    expect(creates).toBe(fault === "applied" ? 1 : 0);
    expect(silent.requests()).toBeGreaterThan(1);
    expect(silent.requests()).toBeLessThanOrEqual(7);
    // Restore the transport and let the same receipt reconcile to its outcome.
    f.client.transitionOperation = transition;
    setSystemTime(start + 90_000);
    await kickStructuredDeliveryQueue();
    expect(f.journal.operationResult("switch")?.receipt.status).toBe(fault === "queued" ? "queued" : fault === "applied" ? "applied" : "failed");
    expect(creates).toBe(fault === "applied" || fault === "superseded" ? 1 : 0);
    if (fault === "failed") expect(f.registry.switchHold(f.conversation.id)?.reason).toBe("target account requires authentication");
  } finally { await f.cleanup(); await silent.close(); errors.mockRestore(); }
}, 20_000);

test("production applying switch bounds unreadable host checks while other sends and a replacement pick progress", async () => {
  const f = fixture();
  const other = addTarget(f, "other");
  const silent = await silentRuntime(f.root);
  let unavailable = false;
  const health = f.host.health.bind(f.host);
  f.host.health = async () => { if (unavailable) await silent.client.snapshot(); return health(); };
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }, other], { registry: f.registry, client: f.client,
      reconfigure: { preflightSource: fixturePreflight(f), validateAccount: async () => { throw new Error("replacement account requires authentication"); } },
    });
    unavailable = true;
    f.journal.executeOperation({ kind: "reconfigure", operationId: "applying", idempotencyKey: "applying",
      conversationId: f.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-b" });
    f.journal.transitionOperation("applying", "applying");
    f.registry.claimConversationReconfigure(f.conversation.id, { operationId: "applying", revision: 1,
      profile: { model: "gpt-5.6-sol", effort: "high", fast: false }, accountId: "account-b" });
    f.journal.executeOperation({ kind: "send", operationId: "other-send", idempotencyKey: "other-send",
      conversationId: other.conversation.id, text: "continue", policy: "queue" });
    const start = Date.now();
    for (let elapsed = 0; elapsed < 60_000; elapsed += 100) {
      setSystemTime(start + elapsed);
      await kickStructuredDeliveryQueue();
    }
    expect(other.host.ledger.writes).toHaveLength(1);
    expect(f.journal.operationResult("applying")?.receipt.status).toBe("applying");
    expect(silent.requests()).toBeGreaterThan(1);
    expect(silent.requests()).toBeLessThanOrEqual(6);
    unavailable = false;
    f.journal.executeOperation({ kind: "reconfigure", operationId: "replacement", idempotencyKey: "replacement",
      conversationId: f.conversation.id, model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "account-c" });
    await kickStructuredDeliveryQueue();
    expect(f.journal.operationResult("applying")?.receipt.reason).toBe("superseded");
    expect(f.journal.operationResult("replacement")?.receipt.status).toBe("failed");
  } finally { await f.cleanup(); await silent.close(); }
}, 20_000);

test("a teammate's turn never runs on a host that holds the owner's Telegram", async () => {
  const f = fixture();
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(f.root, "telegram-fence-state");
  resetTeamStoreForTests();
  const person = (role: "owner" | "member") => ({ kind: "member" as const, memberId: `m_${role}` });
  for (const role of ["owner", "member"] as const) teamStore().insertMember({ id: `m_${role}`, name: role, role, status: "active",
    color: "teal", telegram: null, createdAt: "2026-01-01T00:00:00.000Z", createdBy: "claim", revokedAt: null });
  grantQueueWorkspace(f.root);
  let turn: string | null = "owner-turn", released = 0;
  const health = f.host.health.bind(f.host);
  const connected = Object.assign(f.host, { telegramConnector: true });
  f.host.health = async () => ({ ...await health(), status: turn ? "active" : "idle", activeTurnRef: turn });
  f.host.release = async () => { released += 1; };
  const restarted = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {}, telegramConnector: false });
  const write = (role: "owner" | "member", id: string) => {
    teamStore().admitConversationMember(f.conversation.id, `m_${role}`);
    f.journal.executeOperation({ kind: "send", operationId: id, idempotencyKey: id, conversationId: f.conversation.id,
      text: id, policy: "queue", origin: personMessageOrigin(person(role)) });
  };
  const written = (host: FakeEngineHost) => host.ledger.writes.map(entry => entry.id);
  const recover = async () => {
    await publishStructuredDeliveryHost({ key: f.key, host: restarted });
    return { target: null, path: f.conversation.generations[0]!.path, conversationId: f.conversation.id, spawned: true };
  };
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: connected }], { registry: f.registry, client: f.client,
      hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0, recover });
    /* The owner's turn is running: the teammate waits and nothing is stopped. */
    write("member", "teammate-waits");
    await kickStructuredDeliveryQueue();
    expect([written(connected), released]).toEqual([[], 0]);
    /* The owner writes before that turn ends. The host stays the owner's, and
       the teammate's words end with a reason instead of running on it. */
    write("owner", "owner-next");
    turn = null;
    await kickStructuredDeliveryQueue();
    expect([written(connected), released]).toEqual([["owner-next"], 0]);
    expect(f.journal.operationResult("teammate-waits")?.receipt).toMatchObject({ status: "failed", reason: TELEGRAM_HELD_FOR_OWNER });
    /* A teammate's message to the idle host restarts it first. */
    write("member", "teammate-restarts");
    for (let pass = 0; pass < 20 && !written(restarted).length; pass += 1) await kickStructuredDeliveryQueue();
    expect(released).toBe(1);
    expect(written(connected)).toEqual(["owner-next"]);
    expect(written(restarted)).toEqual(["teammate-restarts"]);
  } finally {
    await f.cleanup();
    resetTeamStoreForTests();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  }
});

/** The fixture conversation as the owner's Telegram agent, and one settled agent of the owner and of a member. */
async function withTeamAgents(run: (f: ReturnType<typeof fixture>, agents: { owner: string; member: string }) => Promise<void>, grant = true, engine: "codex" | "claude" = "codex") {
  const f = fixture(engine) as ReturnType<typeof fixture>;
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(f.root, "team-agents-state");
  resetTeamStoreForTests();
  for (const role of ["owner", "member"] as const) teamStore().insertMember({ id: `m_${role}`, name: role, role, status: "active",
    color: "teal", telegram: null, createdAt: "2026-01-01T00:00:00.000Z", createdBy: "claim", revokedAt: null });
  grantQueueWorkspace(f.root);
  const agent = (role: "owner" | "member") => {
    const artifact = path.join(f.root, `${role}-agent.jsonl`);
    fs.writeFileSync(artifact, "{}\n");
    f.registry.reconcileConversations([{ engine: "codex", path: artifact, accountId: "account-a",
      launchProfile: emptyLaunchProfile({ cwd: f.root }), turn: { state: "idle", source: "empty", terminalAt: null },
      observedAt: "2026-01-01T00:00:00.000Z" }]);
    const { id } = f.registry.conversationForPath(artifact)!;
    teamStore().admitConversationMember(id, `m_${role}`);
    return id as string;
  };
  const conversation = f.registry.conversation.bind(f.registry);
  const granted = spyOn(f.registry, "conversation").mockImplementation((id, options) => {
    const row = conversation(id, options);
    if (row?.id === f.conversation.id && grant) row.generations.at(-1)!.launchProfile.mcpServers = ["viewer", "telegram"];
    return row;
  });
  try { await run(f, { owner: agent("owner"), member: agent("member") }); }
  finally {
    await f.cleanup(); granted.mockRestore(); resetTeamStoreForTests();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  }
}

test("a teammate's agent never writes to a live host that holds the owner's Telegram", async () => withTeamAgents(async (f, agents) => {
  let released = 0;
  const connected = Object.assign(f.host, { telegramConnector: true });
  f.host.release = async () => { released += 1; };
  const restarted = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {}, telegramConnector: false });
  const written = (host: FakeEngineHost) => host.ledger.writes.map(entry => entry.id);
  const send = (id: string, origin: MessageOrigin) => f.journal.executeOperation({ kind: "send", operationId: id, idempotencyKey: id,
    conversationId: f.conversation.id, text: id, policy: "queue", origin });
  const from = (conversationId: string): MessageOrigin => ({ kind: "agent", role: "agent", conversationId });
  const lookup = (id: string) => f.registry.conversation(id as never);
  await bindStructuredDeliveryQueue([{ key: f.key, host: connected }], { registry: f.registry, client: f.client,
    hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0, recover: async () => {
      await publishStructuredDeliveryHost({ key: f.key, host: restarted });
      return { target: null, path: f.conversation.generations[0]!.path, conversationId: f.conversation.id, spawned: true };
    } });
  teamStore().admitConversationMember(f.conversation.id, "m_owner");
  /* Entries that never passed admission: queued by an earlier build, or by a sender nothing can read. */
  send("mine", from(agents.owner)); send("mate-unadmitted", from(agents.member)); send("unknown", from("conversation_unknown"));
  for (let pass = 0; pass < 5; pass += 1) await kickStructuredDeliveryQueue();
  expect([written(connected), released]).toEqual([["mine"], 0]);
  for (const id of ["mate-unadmitted", "unknown"]) expect(f.journal.operationResult(id)?.receipt).toMatchObject({ status: "failed", reason: TELEGRAM_HELD_FOR_OWNER });
  /* The mark outlives the sender: the owner takes that agent over before the entry runs. */
  const marked = admitAgentInput(lookup, from(agents.member), null);
  teamStore().admitConversationMember(agents.member, "m_owner");
  send("mate-marked", marked);
  for (let pass = 0; pass < 5; pass += 1) await kickStructuredDeliveryQueue();
  expect(f.journal.operationResult("mate-marked")?.receipt).toMatchObject({ status: "failed", reason: TELEGRAM_HELD_FOR_OWNER });
  /* Admission records the sender on the target, so the host restarts without the connector first. */
  teamStore().admitConversationMember(agents.member, "m_member");
  send("mate-admitted", admitAgentInput(lookup, from(agents.member), f.conversation.id));
  for (let pass = 0; pass < 20 && !written(restarted).length; pass += 1) await kickStructuredDeliveryQueue();
  expect([released, written(connected), written(restarted)]).toEqual([1, ["mine"], ["mate-admitted"]]);
}));

test.each([["person", true], ["agent", true], ["owner-steered agent", true], ["person", false], ["agent", false]] as const)("a teammate's %s input never enters Codex's own queue (Telegram granted: %s)", async (who, grant) => withTeamAgents(async (f, agents) => {
  const binding = { threadId: f.key.sessionId, accountId: "account-a" }, calls: string[] = [], started: string[] = [];
  const nativeHost = (host: FakeEngineHost, connector: boolean, turn: () => string | null) => {
    const health = host.health.bind(host);
    host.health = async () => ({ ...await health(), status: turn() ? "active" : "idle", activeTurnRef: turn(), activeFlags: ["native-queue"] });
    return Object.assign(host, { telegramConnector: connector, onStateChange: () => () => {}, nativeQueue: {
      queue: new NativeCodexQueue({ rpc: async (method, params) => {
        if (method === "thread/queue/list") return { data: [], nextCursor: null };
        calls.push(method);
        return { queuedSubmission: { id: `native-${calls.length}`, clientUserMessageId: params.clientUserMessageId, input: params.input } };
      } }, binding.threadId),
      prepare: async (_entry: unknown, version: { text: string }) => [{ type: "text" as const, text: version.text }], evidence: async () => null,
      sendWithdrawn: async (entry: { entryId: string }) => { started.push(`${connector ? "connected" : "plain"}:${entry.entryId}`); return { turnId: `turn-${entry.entryId}` }; },
    } }) as unknown as typeof f.host;
  };
  f.client.nativeQueueRead = async id => f.journal.nativeQueueRead(id);
  f.client.nativeQueueTransition = async (id, change) => f.journal.nativeQueueTransition(id, change);
  const lookup = (id: string) => f.registry.conversation(id as never);
  const mateOrigin = who === "person" ? personMessageOrigin({ kind: "member", memberId: "m_member" })
    : { kind: "agent" as const, role: "agent", conversationId: agents.member };
  const native = (action: "add" | "update", operationId: string, origin: MessageOrigin, entry?: { entryId: string; expectedRevision: number }) =>
    f.journal.executeOperation({ kind: "native-queue", action, binding, operationId, idempotencyKey: operationId, conversationId: f.conversation.id, text: operationId, origin, ...entry } as never);
  const settle = async () => { for (let pass = 0; pass < 4; pass += 1) await kickStructuredDeliveryQueue(); };
  if (who === "owner-steered agent") teamStore().admitConversationMember(agents.member, "m_owner");
  await bindStructuredDeliveryQueue([{ key: f.key, host: nativeHost(f.host, false, () => "running") }], { registry: f.registry, client: f.client,
    hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
  /* The owner's own entry goes to Codex as before. */
  native("add", "mine", { kind: "operator" });
  await settle();
  expect(calls).toEqual(["thread/queue/add"]);
  if (who === "person") teamStore().admitConversationMember(f.conversation.id, "m_member"); else admitAgentInput(lookup, mateOrigin, f.conversation.id);
  native("update", "mate-edit", mateOrigin, { entryId: "mine", expectedRevision: 1 });
  await settle();
  native("add", "mate", mateOrigin);
  await settle();
  expect(calls).toEqual(["thread/queue/add"]);
  expect(f.journal.operationResult("mate-edit")?.receipt).toMatchObject({ status: "failed", reason: TEAMMATE_EDIT_HELD });
  expect(f.journal.nativeQueueRead(f.conversation.id).find(entry => entry.entryId === "mate")).toMatchObject({ state: "admitted", nativeSubmissionId: null });
  teamStore().admitConversationMember(f.conversation.id, "m_owner");
  if (!grant) {
    /* Idle, it starts from Delegatus as a turn of its own, once. */
    await publishStructuredDeliveryHost({ key: f.key, host: nativeHost(new FakeEngineHost(), false, () => null) });
    await settle();
    expect([calls, started]).toEqual([["thread/queue/add"], ["plain:mate"]]);
    expect(teamStore().turnTeammate(f.conversation.id)).toBe("m_member");
    return;
  }
  /* The owner writes, and the conversation is re-hosted with the connector. */
  expect(telegramWithheld(lookup, f.conversation.id)).toBe(false);
  await publishStructuredDeliveryHost({ key: f.key, host: nativeHost(new FakeEngineHost(), true, () => null) });
  await settle();
  expect([calls, started]).toEqual([["thread/queue/add"], []]);
  expect(f.journal.operationResult("mate")?.receipt).toMatchObject({ status: "failed", reason: TELEGRAM_HELD_FOR_OWNER });
}, grant));

type AnswerSender = { agent: string } | { person: "owner" | "member" };

/** The answer routes, the runtime journal and the delivery queue as they run,
 * over a host that holds the connector. Only the transcript read of the
 * pending question is synthetic. Nothing drains until `drain`. */
async function answerRoutes(f: ReturnType<typeof fixture>, telegramConnector = true) {
  const answered: string[] = [];
  let pending = "";
  const connected = Object.assign(f.host, { telegramConnector, answer: async (id: string) => { answered.push(id); } });
  const client = { ...f.client, command: async (command: Parameters<typeof f.journal.executeOperation>[0]) => f.journal.executeOperation(command) } as RuntimeHostClient;
  await bindStructuredDeliveryQueue([{ key: f.key, host: connected }], { registry: f.registry, client: f.client,
    hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
  setAgentRegistryForTests(f.registry);
  setConversationHostDependenciesForTests({ recordOperatorRequest: () => null, applyConversationAction: request => applyConversationAction(request, {
    registry: () => f.registry, structuredEnabled: () => true,
    dispatchStructuredControl: input => dispatchStructuredControl(input, { registry: f.registry, client, enabled: () => true, kick: () => {} }),
    resumeConversation: async () => { throw new Error("unexpected resume"); },
    pendingQuestion: async () => ({ kind: "question", toolUseId: `tool-${pending}`, questions: [{ question: "Go on?", options: [{ label: "Yes" }] }] }) as never,
  }) });
  return {
    answered,
    async send(id: string, action: "answer" | "permission" | "runtime", target: "id" | "path", sender: AnswerSender) {
      pending = id;
      f.journal.append({ scope: `session:${f.conversation.id}`, kind: "attention", payload: { id, conversationId: f.conversation.id, sessionKey: f.key, turnId: null,
        kind: "question", title: "question", body: "", resolvable: true, resolution: null, openedAt: "2026-01-01T00:00:00.000Z" } } as never);
      const entry = Object.values(f.registry.snapshot().entries).find(row => row.key.sessionId === f.key.sessionId)!;
      f.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, attentionVerified: true, pendingAttention: [id],
        pendingPermissions: action === "permission" ? [{ id, tool: "Bash", command: null, reason: null, reasonType: null, since: "2026-01-01T00:00:00.000Z" }] : [],
        pendingToolUses: action === "answer" ? [{ id, toolUseId: `tool-${id}` }] : [] } });
      setCallerConversationResolverForTests(() => "agent" in sender ? sender.agent : null);
      const address = target === "id" ? { conversationId: f.conversation.id } : { path: f.conversation.generations.at(-1)!.path };
      const request = (body: unknown) => new NextRequest("http://127.0.0.1/api/conversation-host", { method: "POST",
        headers: { host: "127.0.0.1", "content-type": "application/json", ..."agent" in sender ? { "x-llv-spawn-capability": "a".repeat(43) } : {} }, body: JSON.stringify(body) });
      if (action === "runtime") {
        return handleRuntimeCommand(request({ ...address, operationId: id, idempotencyKey: id, attentionId: id, resolution: { behavior: "allow" } }), "answer",
          { enabled: () => true, structuredEnabled: () => true, registry: () => f.registry, client: () => client, kick: async () => {} });
      }
      const body = request({ ...address, action, operationId: id, requestId: action === "answer" ? `tool-${id}` : id, decision: "allow", answer: { answers: [1] } });
      return "person" in sender ? conversationHostPOST(body, { actor: { kind: "member", memberId: `m_${sender.person}` } }) : conversationHostPOST(body);
    },
    async drain() { for (let pass = 0; pass < 4; pass += 1) await kickStructuredDeliveryQueue(); },
    outcome: (id: string) => { const receipt = f.journal.operationResult(id)?.receipt; return [receipt?.status, receipt?.reason ?? null]; },
    restore() { setConversationHostDependenciesForTests(null); setCallerConversationResolverForTests(null); setAgentRegistryForTests(null); },
  };
}

/** Designates the fixture conversation as a seat the installation owns. */
function designateInstallationSeat(f: ReturnType<typeof fixture>) {
  teamStore().insertWorkspace({ id: "w_fixture", name: "Fixture", nameKey: "fixture", color: "teal", createdAt: "2026-01-01T00:00:00.000Z", createdBy: "m_owner", updatedAt: "2026-01-01T00:00:00.000Z" });
  const seat = { project: "telegram-answer-seat", clientRequestId: "seat-intent", conversationId: f.conversation.id };
  expect(beginOrchestratorSeatIntent({ ...seat, mandate: "Own the board", mode: "existing" }).kind).toBe("begun");
  expect(completeOrchestratorSeatIntent({ ...seat, path: f.conversation.generations.at(-1)!.path }).kind).toBe("activated");
}

test.each((["claude", "codex"] as const).flatMap(engine => (["answer", "permission"] as const).flatMap(action => (["id", "path"] as const).map(target => [engine, action, target] as const))))(
"a teammate's agent never reaches a %s host that holds the owner's Telegram with its %s by %s", async (engine, action, target) => withTeamAgents(async (f, agents) => {
  const routes = await answerRoutes(f);
  try {
    for (const [id, agent] of [["mate", agents.member], ["unknown", "conversation_unknown"], ["owner-waits", agents.member]] as const) {
      /* The owner's message waits behind the teammate's turn on that agent. */
      if (id === "owner-waits") teamStore().admitConversationMember(agent, "m_owner");
      teamStore().admitConversationMember(f.conversation.id, "m_owner");
      expect((await routes.send(id, action, target, { agent })).status).toBe(202);
      /* The next start and the next agent down the chain see whose answer it was. */
      expect(telegramWithheld(key => f.registry.conversation(key as never), f.conversation.id)).toBe(true);
      await routes.drain();
      expect([id, ...routes.outcome(id)]).toEqual([id, "failed", TELEGRAM_HELD_FOR_OWNER]);
    }
    teamStore().admitConversationMember(f.conversation.id, "m_owner");
    const write = spyOn(teamStore(), "admitConversationMember").mockImplementation(() => { throw new Error("fixture write refused"); });
    try { expect((await routes.send("unrecorded", action, target, { agent: agents.member })).status).toBe(503); }
    finally { write.mockRestore(); }
    expect(routes.outcome("unrecorded")).toEqual([undefined, null]);
    expect((await routes.send("mine", action, target, { agent: agents.owner })).status).toBe(202);
    await routes.drain();
    expect(routes.answered).toEqual(["mine"]);
    designateInstallationSeat(f);
    expect((await routes.send("seat", action, target, { agent: agents.member })).status).toBe(202);
    await routes.drain();
    expect(routes.answered).toEqual(["mine", "seat"]);
  } finally { routes.restore(); }
}, true, engine));

test.each([["answer", "member"], ["permission", "member"], ["answer", "agent"], ["permission", "agent"], ["runtime", "agent"]] as const)(
"a teammate's %s still waiting when the owner writes is refused (from the %s)", async (action, who) => withTeamAgents(async (f, agents) => {
  const routes = await answerRoutes(f);
  try {
    const ownerWrites = () => teamStore().admitConversationMember(f.conversation.id, "m_owner");
    ownerWrites();
    expect((await routes.send("late", action, "id", who === "member" ? { person: "member" } : { agent: agents.member })).status).toBe(202);
    expect(routes.outcome("late")).toEqual(["pending", null]);
    ownerWrites();
    await routes.drain();
    expect(routes.outcome("late")).toEqual(["failed", TELEGRAM_HELD_FOR_OWNER]);
    /* The owner's own waiting answer, and one an earlier build journaled without an author, still arrive. */
    await routes.send("mine", action, "id", action === "runtime" ? { agent: agents.owner } : { person: "owner" });
    expect(routes.outcome("mine")).toEqual(["pending", null]);
    await routes.drain();
    f.journal.append({ scope: `session:${f.conversation.id}`, kind: "attention", payload: { id: "earlier", conversationId: f.conversation.id, sessionKey: f.key, turnId: null,
      kind: "question", title: "question", body: "", resolvable: true, resolution: null, openedAt: "2026-01-01T00:00:00.000Z" } } as never);
    f.journal.executeOperation({ kind: "answer", operationId: "earlier", idempotencyKey: "earlier", conversationId: f.conversation.id, attentionId: "earlier", resolution: { behavior: "allow" } });
    await routes.drain();
    expect(routes.answered).toEqual(["mine", "earlier"]);
    designateInstallationSeat(f);
    await routes.send("seat", action, "id", who === "member" ? { person: "member" } : { agent: agents.member });
    ownerWrites();
    await routes.drain();
    expect(routes.answered).toEqual(["mine", "earlier", "seat"]);
  } finally { routes.restore(); }
}));

/** An agent on its own fake host without the connector, whose turns this controls. */
function hostedAgent(f: ReturnType<typeof fixture>, id: string) {
  const generation = f.registry.conversation(id as never)!.generations.at(-1)!;
  const key = { engine: "codex" as const, sessionId: generation.id };
  f.registry.upsert({ key, artifactPath: generation.path, cwd: f.root, accountId: "account-a", launchProfile: generation.launchProfile, status: "idle", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: "fake:agent", process: null, eventCursor: 0, protocolVersion: "fake", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 1, claimOwner: "fixture", pendingAction: null } as never);
  const host = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {}, telegramConnector: false });
  const health = host.health.bind(host);
  const running = { turn: null as string | null };
  host.health = async () => ({ ...await health(), status: running.turn ? "active" : "idle", activeTurnRef: running.turn });
  return { key, host, running, written: () => host.ledger.writes.map(entry => entry.id),
    /** The order of every send route: authority first, then the command. */
    person(role: "owner" | "member", operationId: string, policy: "queue" | "steer-or-queue" = "queue") {
      teamStore().admitConversationMember(id, `m_${role}`);
      f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId, conversationId: id as never, text: operationId, policy,
        origin: personMessageOrigin({ kind: "member", memberId: `m_${role}` }) });
    } };
}

const mixedTurns = (["claude", "codex"] as const).flatMap(engine => (["queued", "steered"] as const).map(input => [engine, input] as const));
const settleQueue = async () => { for (let pass = 0; pass < 6; pass += 1) await kickStructuredDeliveryQueue(); };

test.each(mixedTurns)("an agent on a teammate's turn never reaches the owner's live %s host with the connector once the owner's message is %s; the owner's own turn does", async (engine, input) => withTeamAgents(async (f, agents) => {
  const agent = hostedAgent(f, agents.member), lookup = (id: string) => f.registry.conversation(id as never);
  const connected = Object.assign(f.host, { telegramConnector: true });
  await bindStructuredDeliveryQueue([{ key: f.key, host: connected }, { key: agent.key, host: agent.host }], { registry: f.registry, client: f.client,
    hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
  const client = { ...f.client, ...runtimeJournalClient(f.journal) } as RuntimeHostClient;
  projectHostedRestart(f.journal, engine, f.conversation.id, f.key.sessionId, f.root, f.conversation.generations.at(-1)!.path);
  setAgentRegistryForTests(f.registry); setCallerConversationResolverForTests(() => agents.member);
  const relay = async (id: string) => {
    teamStore().admitConversationMember(f.conversation.id, "m_owner");
    const response = await handleRuntimeCommand(new NextRequest("http://127.0.0.1/api/runtime/send", { method: "POST",
      headers: { host: "127.0.0.1", "content-type": "application/json", "x-llv-spawn-capability": "a".repeat(43) },
      body: JSON.stringify({ conversationId: f.conversation.id, operationId: id, idempotencyKey: id, text: id, policy: "queue" }) }), "send",
      { enabled: () => true, structuredEnabled: () => true, registry: () => f.registry, client: () => client, kick: async () => {}, enqueue: enqueueStructuredMessage });
    expect(response.status).toBeLessThan(300);
  };
  try {
    agent.person("member", "teammate-turn"); await settleQueue();
    agent.running.turn = "teammate-turn";
    agent.person("owner", "owner-later", input === "steered" ? "steer-or-queue" : "queue"); await settleQueue();
    expect(agent.written()).toEqual(input === "steered" ? ["teammate-turn", "owner-later"] : ["teammate-turn"]);
    await relay("for-teammate");
    /* The next start and the next agent down the chain see whose it is. */
    expect(telegramWithheld(lookup, f.conversation.id)).toBe(true);
    teamStore().admitConversationMember(f.conversation.id, "m_owner");
    await settleQueue();
    expect(connected.ledger.writes).toEqual([]);
    expect(f.journal.operationResult("for-teammate")?.receipt).toMatchObject({ status: "failed", reason: TELEGRAM_HELD_FOR_OWNER });
    /* The owner's own turn opens on the agent. */
    agent.running.turn = null;
    if (input === "steered") agent.person("owner", "owner-turn");
    await settleQueue();
    expect(agent.written().at(-1)).toBe(input === "steered" ? "owner-turn" : "owner-later");
    await relay("for-owner"); await settleQueue();
    expect(connected.ledger.writes.map(entry => entry.id)).toEqual(["for-owner"]);
  } finally { setCallerConversationResolverForTests(null); setAgentRegistryForTests(null); }
}, true, engine));

test.each((["claude", "codex"] as const).flatMap(engine => (["teammate", "owner"] as const).map(whose => [engine, whose] as const)))(
"a stopped %s agent of the owner starts as the %s's when an agent on their turn writes to it", async (engine, whose) => withTeamAgents(async (f, agents) => {
  const agent = hostedAgent(f, agents.member), lookup = (id: string) => f.registry.conversation(id as never);
  const started: boolean[] = [], woken = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {}, telegramConnector: false });
  await bindStructuredDeliveryQueue([{ key: agent.key, host: agent.host }], { registry: f.registry, client: f.client, hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
  const recover = async () => { /* The question every host start asks. */
    woken.telegramConnector = !telegramWithheld(lookup, f.conversation.id); started.push(woken.telegramConnector);
    await publishStructuredDeliveryHost({ key: f.key, host: woken });
    projectHostedRestart(f.journal, engine, f.conversation.id, f.key.sessionId, f.root, f.conversation.generations.at(-1)!.path);
    return { target: null, path: f.conversation.generations.at(-1)!.path, conversationId: f.conversation.id, spawned: true };
  };
  teamStore().admitConversationMember(f.conversation.id, "m_owner");
  agent.person("member", "teammate-turn"); await settleQueue(); agent.running.turn = "teammate-turn";
  agent.person("owner", "owner-later"); await settleQueue();
  if (whose === "owner") { agent.running.turn = null; await settleQueue(); agent.running.turn = "owner-later"; }
  expect(agent.written()).toEqual(whose === "owner" ? ["teammate-turn", "owner-later"] : ["teammate-turn"]);
  const client = { ...f.client, ...runtimeJournalClient(f.journal) } as RuntimeHostClient;
  await enqueueStructuredMessage({ path: f.conversation.generations.at(-1)!.path, conversationId: f.conversation.id, clientMessageId: "relayed", operationId: "relayed",
    text: "relayed", policy: "queue", origin: { kind: "agent", role: "agent", conversationId: agents.member } },
    { enabled: () => true, registry: () => f.registry, client: () => client, kick: async () => {}, recover: recover as never });
  await settleQueue();
  expect(started).toEqual([whose === "owner"]);
  expect(woken.ledger.writes.map(entry => [entry.id, entry.origin?.teammate === true])).toEqual([["relayed", whose === "teammate"]]);
}, true, engine));

/** {@link hostedAgent} with a queue that behaves as Codex's does: it retains
 * what it is given and starts the head by itself, with no Delegatus write. */
function nativeAgent(f: ReturnType<typeof fixture>, id: string) {
  const agent = hostedAgent(f, id), binding = { threadId: agent.key.sessionId, accountId: "account-a" };
  const retained: string[] = [], turns: string[] = [];
  const open = (turn: string) => { agent.running.turn = turn; turns.push(turn); return { turnId: turn }; };
  const equip = (host: FakeEngineHost) => {
    const health = host.health.bind(host), send = host.send.bind(host);
    host.health = async () => ({ ...await health(), status: agent.running.turn ? "active" : "idle", activeTurnRef: agent.running.turn, activeFlags: ["native-queue"] });
    host.send = async entry => {
      const receipt = await send(entry);
      if (agent.running.turn) return { ...receipt, outcome: "steered", turnId: agent.running.turn } as typeof receipt;
      return { ...receipt, turnId: open(entry.id).turnId } as typeof receipt;
    };
    return Object.assign(host, { onStateChange: () => () => {}, telegramConnector: false,
      agentControlState: () => ({ sessionKey: binding.threadId, status: agent.running.turn ? "active" : "idle", turnId: agent.running.turn,
        idle: !agent.running.turn, attentionPending: false, activeFlags: ["native-queue"] }), nativeQueue: {
      queue: new NativeCodexQueue({ rpc: async (method, params) => {
        if (method === "thread/queue/list") return { data: [], nextCursor: null };
        if (method === "thread/queue/start") return { turn: { id: open(retained.shift()!).turnId } };
        const text = (params.input as { text: string }[])[0]!.text;
        if (agent.running.turn) retained.push(text); else open(text);
        return { queuedSubmission: { id: `native-${params.clientUserMessageId}`, clientUserMessageId: params.clientUserMessageId, input: params.input } };
      } }, binding.threadId),
      prepare: async (_entry: unknown, version: { text: string }) => [{ type: "text" as const, text: version.text }], evidence: async () => null,
      sendWithdrawn: async (entry: { entryId: string }) => {
        if (agent.running.turn) throw new Error("a turn is already running");
        return open(entry.entryId);
      },
    } }) as unknown as typeof f.host;
  };
  equip(agent.host);
  f.client.nativeQueueRead = async key => f.journal.nativeQueueRead(key);
  f.client.nativeQueueTransition = async (key, change) => f.journal.nativeQueueTransition(key, change);
  return { ...agent, equip, retained, turns,
    /** Codex starts its own head when a turn ends. */
    endTurn() { agent.running.turn = null; const head = retained.shift(); if (head) open(head); },
    native(role: "owner" | "member", action: "add" | "start", operationId: string) {
      teamStore().admitConversationMember(id, `m_${role}`);
      f.journal.executeOperation({ kind: "native-queue", action, binding, operationId, idempotencyKey: operationId, conversationId: id,
        ...(action === "add" ? { text: operationId } : { turnId: null }), origin: personMessageOrigin({ kind: "member", memberId: `m_${role}` }) } as never);
    },
    entry: (operationId: string) => f.journal.nativeQueueRead(id as never).find(row => row.entryId === operationId)!,
    receipt: (operationId: string) => f.journal.operationResult(operationId)!.receipt };
}

const quiet = { hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 };

test.each(["fresh", "reused", "cancelled", "connector changed"] as const)(
"a teammate add ahead of a held send survives only an automatic release to a safe source (%s)", async mode => withTeamAgents(async (f, agents) => {
  const prior = process.env.LLV_ACCOUNT_CONTROLLER_DISABLED;
  const start = Date.parse("2026-12-24T12:00:00Z");
  const id = agents.member as ViewerConversationId;
  const agent = nativeAgent(f, id), registry = f.registry;
  const client = Object.assign(f.client, runtimeJournalClient(f.journal));
  const artifact = registry.conversation(id)!.generations.at(-1)!.path;
  const hosts = [{ key: agent.key, host: agent.host }];
  const dependencies = { enabled: () => true, registry: () => registry, client: () => client, kick: () => {}, progress: null };
  let reopened: AgentRegistry | undefined;
  try {
    delete process.env.LLV_ACCOUNT_CONTROLLER_DISABLED;
    setSystemTime(start);
    await bindStructuredDeliveryQueue(hosts, { registry, client, ...quiet });
    agent.person("owner", "owner-turn"); await settleQueue();
    const origin = personMessageOrigin({ kind: "member", memberId: "m_member" });
    registry.recordDirectAdmission({ handOff: { conversationId: id, clientMessageId: "first",
      command: { operationId: "first", kind: "send", policy: "queue", origin }, text: handOffRequestText({ text: "first" }),
      contentDigest: null, evidenceText: "first", evidenceImageCount: 0 } });
    agent.native("member", "add", "first"); await settleQueue();
    expect([agent.turns, agent.retained, agent.entry("first").state]).toEqual([["owner-turn"], [], "admitted"]);

    setSystemTime(start + 1000);
    recordFullAccount(registry, "codex", "account-a");
    registry.setEngineRouting("codex", "account-b");
    const shared = mode === "reused" ? registry.requestConversationMigrationToActiveAccount(agents.owner as ViewerConversationId) : null;
    projectHostedRestart(f.journal, "codex", id, agent.key.sessionId, f.root, artifact, "running");
    const second = await enqueueStructuredMessage({ path: artifact, conversationId: id, clientMessageId: "second",
      operationId: "second", text: "second", policy: "queue", origin }, { ...dependencies, requestMigrationTick: () => {} });
    expect(second?.outcome).toBe("held");
    const move = registry.conversation(id)!.migration!;
    expect(move.enrollmentOrigin).toBe("auto");
    if (shared) expect(move.intentId).toBe(shared.migration!.intentId);
    setSystemTime(start + 2000);
    process.env.LLV_ACCOUNT_CONTROLLER_DISABLED = "1";
    if (mode === "cancelled") registry.cancelConversationSwitch(id, move.revision);
    const drain = new HeldDeliveryDrain(registry, createMigrationDeliveryPort({
      progress: null, structuredDelivery: request => deliverHeldStructuredMessage(request, dependencies),
    }));
    await drain.tick();
    await bindStructuredDeliveryQueue([], { client: null });
    resetTeamStoreForTests();
    reopened = new AgentRegistry(path.join(f.root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    expect(reopened.conversation(id)?.migration?.phase).toBe("rolled-back");
    await bindStructuredDeliveryQueue(hosts, { registry: reopened, client, ...quiet });
    await settleQueue();
    expect([agent.turns, agent.retained]).toEqual([["owner-turn"], []]);
    if (mode === "cancelled") {
      expect(agent.receipt("first")).toMatchObject({ status: "failed", reason: "runtime switch cancelled" });
      return;
    }
    expect([agent.receipt("first").status, agent.entry("first").state]).toEqual(["queued", "admitted"]);
    if (mode === "connector changed") {
      client.nativeQueueTransition = async (key, change) => {
        if (key === "first" && change.phase === "prepared") {
          teamStore().admitConversationMember(id, "m_owner");
          agent.host.telegramConnector = true;
        }
        return f.journal.nativeQueueTransition(key, change);
      };
    }
    agent.endTurn(); await settleQueue();
    if (mode === "connector changed") {
      expect(agent.receipt("first")).toMatchObject({ status: "failed", reason: TELEGRAM_HELD_FOR_OWNER });
      expect([agent.turns, agent.retained]).toEqual([["owner-turn"], []]);
      return;
    }
    expect(agent.receipt("first").status).toBe("applied");
    expect(agent.turns).toEqual(["owner-turn", "first"]);
    expect(teamStore().turnTeammate(id)).toBe("m_member");
    expect(telegramWithheld(key => reopened!.conversation(key as ViewerConversationId), id)).toBe(true);
    agent.endTurn(); await settleQueue();
    agent.endTurn(); await settleQueue();
    expect([agent.turns, agent.retained]).toEqual([["owner-turn", "first", "second"], []]);
  } finally {
    if (prior === undefined) delete process.env.LLV_ACCOUNT_CONTROLLER_DISABLED;
    else process.env.LLV_ACCOUNT_CONTROLLER_DISABLED = prior;
    await bindStructuredDeliveryQueue([], { client: null });
    reopened?.close();
  }
}), 60_000);

test.each(["allowed", "connected", "rotated"] as const)("urgent seat messages keep teammate attribution at dispatch (%s)", async mode =>
  withTeamAgents(async (f, agents) => {
    const project = conversationProjectKey(f.conversation.projectOwnership, f.conversation.generations.at(-1)!.launchProfile)!;
    const seat = (conversationId: string, clientRequestId: string) => {
      const input = { project, conversationId, clientRequestId, now: "2026-01-01T00:00:00.000Z" };
      expect(beginOrchestratorSeatIntent({ ...input, mode: "existing", mandate: "Coordinate the project" }).kind).toBe("begun");
      expect(completeOrchestratorSeatIntent({ ...input, path: null }).kind).toBe("activated");
    };
    const origin = admitAgentInput(id => f.registry.conversation(id as `conversation_${string}`),
      { kind: "agent", role: "orchestrator", conversationId: agents.member, urgent: true } as const, null);
    expect(origin).toMatchObject({ teammate: true, urgent: true });
    seat(agents.member, "urgent-seat-start");
    teamStore().admitConversationMember(f.conversation.id, "m_owner");
    projectHostedRestart(f.journal, "codex", f.conversation.id, f.key.sessionId, f.root, f.conversation.generations.at(-1)!.path);
    const send = () => f.journal.executeOperation({ kind: "send", operationId: "urgent-note", idempotencyKey: "urgent-note",
      conversationId: f.conversation.id, text: "Check progress", policy: "steer-or-queue", origin: parseMessageOrigin(origin)! });
    expect(send().receipt.status).toBe("queued");
    if (mode === "rotated") seat(agents.owner, "urgent-seat-change");
    const host = Object.assign(f.host, { telegramConnector: mode === "connected" });
    const writes = spyOn(host, "send");
    await bindStructuredDeliveryQueue([{ key: f.key, host }], { registry: f.registry, client: f.client, ...quiet });
    await settleQueue();
    send();
    await settleQueue();
    expect(writes).toHaveBeenCalledTimes(mode === "allowed" ? 1 : 0);
    if (mode === "allowed") expect(host.ledger.writes.map(entry => entry.origin)).toEqual([origin]);
    else expect(f.journal.operationResult("urgent-note")?.receipt).toMatchObject({ status: "failed",
      reason: mode === "connected" ? TELEGRAM_HELD_FOR_OWNER : "urgent_seat_required" });
  }));

test.each((["queue", "steer-or-queue"] as const).flatMap(input => (["codex", "queue-start"] as const).flatMap(start =>
  (["live", "stopped"] as const).flatMap(target => (["teammate", "owner"] as const).map(whose => [input, start, target, whose] as const)))))(
"after a stop and the owner's %s message, a teammate's queued entry runs as theirs (next start by %s; %s connector host asked on the %s's turn)", async (input, start, target, whose) => withTeamAgents(async (f, agents) => {
  const agent = nativeAgent(f, agents.member), lookup = (id: string) => f.registry.conversation(id as never);
  const connected = Object.assign(f.host, { telegramConnector: true });
  const started: boolean[] = [], woken = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {}, telegramConnector: false });
  await bindStructuredDeliveryQueue([...(target === "live" ? [{ key: f.key, host: connected }] : []), { key: agent.key, host: agent.host }],
    { registry: f.registry, client: f.client, ...quiet });
  if (target === "live") projectHostedRestart(f.journal, "codex", f.conversation.id, f.key.sessionId, f.root, f.conversation.generations.at(-1)!.path);
  agent.person("owner", "owner-turn"); await settleQueue();
  agent.native("member", "add", "mate"); await settleQueue();
  expect([agent.turns, agent.retained, agent.entry("mate").state]).toEqual([["owner-turn"], [], "admitted"]);
  /* The owner stops the turn and writes before Delegatus looks again. */
  agent.endTurn();
  if (input === "queue") agent.native("owner", "add", "owner-next"); else agent.person("owner", "owner-next", "steer-or-queue");
  await settleQueue();
  expect([agent.turns, agent.running.turn, agent.retained]).toEqual([["owner-turn", "mate"], "mate", input === "queue" ? ["owner-next"] : []]);
  expect(teamStore().turnTeammate(agents.member)).toBe("m_member");
  if (whose === "owner") {
    if (start === "queue-start") {
      agent.running.turn = null;
      agent.native("owner", "start", "press"); await settleQueue();
    } else agent.endTurn();
    expect(agent.turns.filter(turn => turn === "mate")).toHaveLength(1);
    expect(agent.retained).toEqual([]);
    /* A turn Delegatus opens for the owner is theirs alone. */
    agent.running.turn = null;
    agent.person("owner", "owner-own"); await settleQueue();
    expect([agent.running.turn, teamStore().turnTeammate(agents.member)]).toEqual(["owner-own", null]);
  }
  teamStore().admitConversationMember(f.conversation.id, "m_owner");
  const client = { ...f.client, ...runtimeJournalClient(f.journal) } as RuntimeHostClient;
  const recover = async () => {
    woken.telegramConnector = !telegramWithheld(lookup, f.conversation.id); started.push(woken.telegramConnector);
    await publishStructuredDeliveryHost({ key: f.key, host: woken });
    projectHostedRestart(f.journal, "codex", f.conversation.id, f.key.sessionId, f.root, f.conversation.generations.at(-1)!.path);
    return { target: null, path: f.conversation.generations.at(-1)!.path, conversationId: f.conversation.id, spawned: true };
  };
  await enqueueStructuredMessage({ path: f.conversation.generations.at(-1)!.path, conversationId: f.conversation.id, clientMessageId: "relayed", operationId: "relayed",
    text: "relayed", policy: "queue", origin: { kind: "agent", role: "agent", conversationId: agents.member } },
    { enabled: () => true, registry: () => f.registry, client: () => client, kick: async () => {}, recover: recover as never });
  await settleQueue();
  expect(connected.ledger.writes.map(entry => entry.id)).toEqual(whose === "owner" && target === "live" ? ["relayed"] : []);
  if (target === "stopped") expect([started, woken.ledger.writes.map(entry => entry.id)]).toEqual([[whose === "owner"], ["relayed"]]);
}));

test("while a teammate's message is held, the owner still steers and replaces the turn; later messages keep their order and each runs once", async () => withTeamAgents(async (f, agents) => {
  const agent = nativeAgent(f, agents.member), interrupted: string[] = [];
  agent.host.interrupt = async () => { interrupted.push(agent.running.turn!); agent.running.turn = null; };
  const progress = new DeliveryProgressStore(null);
  await bindStructuredDeliveryQueue([{ key: agent.key, host: agent.host }], { registry: f.registry, client: f.client, progress, ...quiet });
  agent.person("owner", "owner-turn"); await settleQueue();
  agent.native("member", "add", "mate"); agent.native("owner", "add", "owner-after"); agent.person("owner", "owner-steer", "steer-or-queue");
  await settleQueue();
  expect([agent.turns, agent.written(), agent.retained]).toEqual([["owner-turn"], ["owner-steer"], []]);
  /* What the composer and send_message's receipt read. */
  expect(agent.receipt("mate").status).toBe("queued");
  for (const id of ["mate", "owner-after"]) expect(progress.get(id)).toMatchObject({ waitReason: "awaiting-turn", terminal: null });
  f.journal.executeOperation({ kind: "send", operationId: "replacement", idempotencyKey: "replacement", conversationId: agents.member as never,
    text: "replacement", policy: "interrupt-active", origin: { kind: "operator" } });
  await settleQueue();
  expect([interrupted, agent.turns]).toEqual([["owner-turn"], ["owner-turn", "replacement"]]);
  agent.endTurn(); await settleQueue();
  expect([agent.turns, agent.retained]).toEqual([["owner-turn", "replacement", "mate"], ["owner-after"]]);
  agent.endTurn(); await settleQueue();
  expect(agent.turns).toEqual(["owner-turn", "replacement", "mate", "owner-after"]);
}));

test.each(["restart", "dead host", "refused recovery", "failed recovery"] as const)("a held teammate message does not outlive its agent's %s undelivered and unanswered", async end => withTeamAgents(async (f, agents) => {
  const agent = nativeAgent(f, agents.member);
  await bindStructuredDeliveryQueue([{ key: agent.key, host: agent.host }], { registry: f.registry, client: f.client, ...quiet });
  agent.person("owner", "owner-turn"); await settleQueue();
  agent.native("member", "add", "first"); agent.native("member", "add", "second"); await settleQueue();
  expect([agent.turns, agent.retained]).toEqual([["owner-turn"], []]);
  let recovered = 0;
  const recover = async () => {
    recovered += 1;
    if (end === "failed recovery") throw new Error("recovery unavailable");
    if (end !== "refused recovery") await publishStructuredDeliveryHost({ key: agent.key, host: agent.equip(new FakeEngineHost()) });
    return { target: null, path: f.registry.conversation(agents.member as never)!.generations.at(-1)!.path, conversationId: agents.member, spawned: end !== "refused recovery" };
  };
  const dead = agent.equip(new FakeEngineHost());
  dead.health = async () => ({ ...await new FakeEngineHost().health(), status: "dead" });
  Object.assign(dead, { agentControlState: undefined });
  agent.running.turn = null;
  /* The next Delegatus reads authorship and the held entries from disk. */
  await bindStructuredDeliveryQueue([], { registry: f.registry, client: null });
  resetTeamStoreForTests();
  await bindStructuredDeliveryQueue(end === "dead host" ? [{ key: agent.key, host: dead }] : [], { registry: f.registry, client: f.client, ...quiet, recover: recover as never });
  await settleQueue();
  if (end === "refused recovery" || end === "failed recovery") {
    /* The sender is told, and no entry stays open in the queue panel. */
    for (const id of ["first", "second"]) expect([agent.receipt(id).status, agent.entry(id).state]).toEqual(["failed", "refused"]);
    expect(agent.turns).toEqual(["owner-turn"]);
    return;
  }
  expect([recovered, agent.turns]).toEqual([1, ["owner-turn", "first"]]);
  agent.endTurn(); await settleQueue();
  agent.endTurn(); await settleQueue();
  expect([recovered, agent.turns, agent.retained]).toEqual([1, ["owner-turn", "first", "second"], []]);
  expect(teamStore().turnTeammate(agents.member)).toBe("m_member");
}));

test("a teammate's queue entry for an idle agent on the owner's Telegram restarts it without the connector and runs once", async () => withTeamAgents(async (f) => {
  const agent = nativeAgent(f, f.conversation.id);
  agent.host.telegramConnector = true;
  await bindStructuredDeliveryQueue([{ key: agent.key, host: agent.host }], { registry: f.registry, client: f.client, ...quiet, recover: (async () => {
    await publishStructuredDeliveryHost({ key: agent.key, host: agent.equip(new FakeEngineHost()) });
    return { target: null, path: f.conversation.generations.at(-1)!.path, conversationId: f.conversation.id, spawned: true };
  }) as never });
  let released = 0;
  agent.host.release = async () => { released += 1; };
  agent.native("member", "add", "mate"); await settleQueue(); await settleQueue();
  expect([released, agent.turns, agent.retained]).toEqual([1, ["mate"], []]);
}));

test("a teammate's message queued to an installation seat stays theirs after the seat ends", async () => withTeamAgents(async (f) => {
  designateInstallationSeat(f);
  const agent = nativeAgent(f, f.conversation.id);
  await bindStructuredDeliveryQueue([{ key: agent.key, host: agent.host }], { registry: f.registry, client: f.client, ...quiet });
  agent.person("owner", "owner-turn"); await settleQueue();
  agent.native("member", "add", "mate"); await settleQueue();
  expect([agent.turns, agent.retained]).toEqual([["owner-turn"], []]);
  agent.endTurn(); await settleQueue();
  expect([agent.turns, teamStore().turnTeammate(f.conversation.id)]).toEqual([["owner-turn", "mate"], "m_member"]);
}));

test("revoking a waiting author during a turn prevents the next Codex write", async () => withTeamAgents(async (f, agents) => {
  const agent = nativeAgent(f, agents.owner);
  await bindStructuredDeliveryQueue([{ key: agent.key, host: agent.host }], { registry: f.registry, client: f.client, ...quiet });
  agent.person("owner", "owner-turn"); await settleQueue();
  agent.native("member", "add", "waiting"); await settleQueue();
  expect(agent.entry("waiting").state).toBe("admitted");
  const store = teamStore();
  revokeMember(store, store.member("m_owner")!, store.member("m_member")!, Date.UTC(2026, 1, 1));
  agent.endTurn(); await settleQueue();
  expect(agent.turns).toEqual(["owner-turn"]);
  expect(agent.entry("waiting")).toMatchObject({ state: "refused", reason: AUTHOR_ACCESS_LOST });
}, false));

const revokeWaitingMember = () => {
  const store = teamStore();
  return revokeMember(store, store.member("m_owner")!, store.member("m_member")!, Date.UTC(2026, 1, 1));
};

test("revocation checks the admitted agent, refusing unproven reservations before journal admission", async () =>
  withTeamAgents(async (f, agents) => {
    teamStore().admitConversationMember(f.conversation.id, "m_owner");
    const hold = (id: string, conversationId: string, legacy = false) => f.registry.holdDelivery(f.conversation.id, id, id, "text", [], null,
      { operationId: id, origin: legacy ? { kind: "agent", conversationId, teammate: true }
        : admitAgentInput(key => f.registry.conversation(key as ViewerConversationId), { kind: "agent", conversationId }, null) });
    const member = hold("waiting-agent", agents.member);
    const owner = hold("owner-agent", agents.owner);
    const unknown = hold("unknown-agent", agents.member, true);
    teamStore().admitConversationMember(agents.member, "m_owner");
    teamStore().admitConversationMember(agents.owner, "m_member");
    revokeWaitingMember();
    await reconcileMemberRevocations({ store: teamStore(), registry: f.registry, client: f.client, assertActive: () => {} });
    expect(f.registry.heldDeliveryById(member.id)).toMatchObject({ state: "failed", error: AUTHOR_ACCESS_LOST });
    expect(f.registry.heldDeliveryById(owner.id)?.state).toBe(owner.state);
    expect(f.registry.heldDeliveryById(unknown.id)).toMatchObject({ state: "failed", error: AUTHOR_NOT_FOUND });
  }, false));

test("revocation drains other people's busy conversations, including entries behind another member", async () => withTeamAgents(async (f, agents) => {
  const store = teamStore();
  store.insertMember({ ...store.member("m_member")!, id: "m_second", name: "Second" });
  store.putWorkspaceMember("w_queue", "m_second", "member", "m_owner", "2026-01-02T00:00:00.000Z");
  const a = nativeAgent(f, agents.owner), b = hostedAgent(f, f.conversation.id);
  await bindStructuredDeliveryQueue([a, b].map(({ key, host }) => ({ key, host })), { registry: f.registry, client: f.client, ...quiet });
  a.person("owner", "busy"); b.running.turn = "other-turn"; await settleQueue();
  const add = (operationId: string, origin: MessageOrigin) => f.journal.executeOperation({ kind: "native-queue", action: "add",
    operationId, idempotencyKey: operationId, conversationId: agents.owner, text: operationId, origin,
    binding: { threadId: a.key.sessionId, accountId: "account-a" } } as never);
  const second = personMessageOrigin({ kind: "member", memberId: "m_second" });
  add("before", second);
  a.native("member", "add", "blocked");
  add("agent", admitAgentInput(id => f.registry.conversation(id as never),
    { kind: "agent", conversationId: agents.member, role: "agent" }, agents.owner));
  add("after", second);
  b.person("member", "ordinary");
  const held = f.registry.holdDelivery(f.conversation.id, "before journal", "before-journal", "text", [], null,
    { operationId: "before-journal", origin: personMessageOrigin({ kind: "member", memberId: "m_member" }) });
  await settleQueue();
  expect(a.entry("agent").versions[0]!.origin?.teammateId).toBe("m_member");
  expect(b.written()).toEqual([]);
  store.admitConversationMember(agents.member, "m_owner");
  store.admitConversationMember(agents.owner, "m_second");
  revokeWaitingMember();
  await reconcileMemberRevocations({ store, registry: f.registry, client: f.client, assertActive: () => {} });
  expect(f.registry.heldDeliveryById(held.id)).toMatchObject({ state: "failed", error: AUTHOR_ACCESS_LOST });
  for (const id of ["blocked", "agent", "ordinary"]) expect(a.receipt(id)).toMatchObject({ status: "failed", reason: AUTHOR_ACCESS_LOST });
  expect([a.running.turn, b.running.turn]).toEqual(["busy", "other-turn"]);
  a.endTurn(); await settleQueue();
  a.endTurn(); await settleQueue();
  expect(a.turns).toEqual(["busy", "before", "after"]);
  expect(store.turnTeammate(agents.owner)).toBe("m_second");
}, false));

async function restartForAuthorCheck(f: ReturnType<typeof fixture>, claude = false, mandateProject?: string) {
  await bindStructuredDeliveryQueue([], { client: null });
  resetTeamStoreForTests();
  // Replay the persisted operations in a fresh executor with no admission state.
  const child = Bun.spawn([process.execPath, "-e", `
    import { RuntimeJournal } from "./src/runtime-host/journal";
    import { AgentRegistry } from "./src/lib/agent/registry";
    import { runtimeJournalClient } from "./src/lib/runtime/startupRecipient.fixture";
    import { bindStructuredDeliveryQueue } from "./src/lib/runtime/structuredDeliveryController";
    import { kickStructuredDeliveryQueue } from "./src/lib/runtime/structuredDeliverySignal";
    import { FakeEngineHost } from "./src/lib/runtime/fixtures/fakeEngineHost";
    const root = process.env.FIXTURE_ROOT;
    const host = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {} });
    const hosts = process.env.CLAUDE_SESSION ? [{ key: { engine: "claude", sessionId: process.env.CLAUDE_SESSION }, host }] : [];
    const journal = new RuntimeJournal(root + "/journal.sqlite", { structuredHosts: true });
    const registry = new AgentRegistry(root + "/registry.json", undefined, undefined, { sqliteMode: "sqlite" });
    const client = runtimeJournalClient(journal);
    client.nativeQueueRead = async id => journal.nativeQueueRead(id);
    client.nativeQueueTransition = async (id, change) => journal.nativeQueueTransition(id, change);
    try {
      let queueTiming;
      if (process.env.MANDATE_PROJECT) {
        const { orchestratorSeatFor } = await import("./src/lib/orchestrator/seats");
        const { spawnMessageOrigin } = await import("./src/lib/runtime/structuredSpawn");
        const seat = orchestratorSeatFor(process.env.MANDATE_PROJECT).active;
        const receipt = registry.spawnReceiptForClientAttempt(seat.intent.clientRequestId);
        const origin = seat.intent.mode === "spawn" ? spawnMessageOrigin(receipt) : seat.intent.mandateOrigin;
        await Bun.write(root + "/origin.json", JSON.stringify(origin));
        // Continue one second after the frozen ordering clock.
        queueTiming = { now: () => Date.parse(seat.designatedAt) + 1000 };
      }
      await bindStructuredDeliveryQueue(hosts, { registry, client, queueTiming, watchdogIntervalMs: 0,
        hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
      for (let pass = 0; pass < 6; pass++) await kickStructuredDeliveryQueue();
      if (hosts.length) await Bun.write(root + "/writes.json", JSON.stringify(host.ledger.writes.map(row => row.id)));
    } finally {
      await bindStructuredDeliveryQueue([], { client: null });
      registry.close();
      journal.close();
    }
  `], { env: { ...process.env, FIXTURE_ROOT: f.root, MANDATE_PROJECT: mandateProject, CLAUDE_SESSION: claude ? f.key.sessionId : "" }, stderr: "inherit", stdout: "ignore" });
  expect(await child.exited).toBe(0);
}

test.each(["restore", "unreadable", "narrow", "last check", "restart"] as const)("held Codex author at dispatch: %s", async mode => withTeamAgents(async (f, agents) => {
  const store = teamStore(), agent = nativeAgent(f, agents.owner);
  const bind = () => bindStructuredDeliveryQueue([{ key: agent.key, host: agent.host }], { registry: f.registry, client: f.client, ...quiet });
  await bind();
  agent.person("owner", "busy"); await settleQueue();
  agent.native("member", "add", "held"); await settleQueue();
  expect(agent.entry("held").state).toBe("admitted");
  if (mode === "last check") {
    const transition = f.client.nativeQueueTransition!;
    f.client.nativeQueueTransition = async (id, change) => {
      const result = await transition(id, change);
      if (id === "held" && change.phase === "prepared") revokeWaitingMember();
      return result;
    };
  }
  if (mode === "narrow") store.removeWorkspaceMember("w_queue", "m_member");
  if (mode === "restore") restoreMember(store, store.member("m_owner")!, revokeWaitingMember(), Date.UTC(2026, 1, 2));
  if (mode === "restart") {
    revokeWaitingMember();
    await restartForAuthorCheck(f);
    expect(agent.entry("held").reason).toBe(AUTHOR_ACCESS_LOST);
    await bind();
  }
  agent.endTurn();
  if (mode === "unreadable") {
    const failure = spyOn(store, "workspaceMemberships").mockImplementation(() => { throw new Error("unavailable"); });
    try {
      await settleQueue();
      expect(agent.turns).toEqual(["busy"]);
      expect(agent.receipt("held").status).toBe("queued");
    } finally { failure.mockRestore(); }
  }
  await settleQueue();
  const allowed = mode === "restore" || mode === "unreadable";
  expect(agent.turns).toEqual(allowed ? ["busy", "held"] : ["busy"]);
  if (!allowed) expect(agent.entry("held")).toMatchObject({ state: "refused", reason: AUTHOR_ACCESS_LOST });
}, false));

test.each(["revoked", "last check", "narrow", "unreadable"] as const)("ordinary Claude send checks its author: %s", async mode => withTeamAgents(async f => {
  let active = true;
  const health = f.host.health.bind(f.host);
  f.host.health = async () => ({ ...await health(), status: active ? "active" : "idle", activeTurnRef: active ? "busy" : null });
  const transition = f.client.transitionOperation.bind(f.client);
  f.client.transitionOperation = async (...args) => {
    const result = await transition(...args);
    if (mode === "last check" && args[1] === "delivering") revokeWaitingMember();
    return result;
  };
  await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, ...quiet });
  const store = teamStore();
  store.admitConversationMember(f.conversation.id, "m_member");
  f.journal.executeOperation({ kind: "send", conversationId: f.conversation.id, operationId: "queued", idempotencyKey: "queued",
    policy: "queue", text: "waiting", origin: personMessageOrigin({ kind: "member", memberId: "m_member" }) });
  await settleQueue();
  expect(f.journal.operationResult("queued")?.receipt.status).toBe("queued");
  if (mode === "revoked") revokeWaitingMember();
  if (mode === "narrow") store.removeWorkspaceMember("w_queue", "m_member");
  active = false;
  if (mode === "unreadable") {
    const failure = spyOn(store, "workspaceMemberships").mockImplementation(() => { throw new Error("unavailable"); });
    try {
      await settleQueue();
      expect(f.host.ledger.writes).toEqual([]);
      expect(f.journal.operationResult("queued")?.receipt.status).toBe("queued");
    } finally { failure.mockRestore(); }
  }
  await settleQueue();
  expect(f.host.ledger.writes.map(row => row.id)).toEqual(mode === "unreadable" ? ["queued"] : []);
  if (mode !== "unreadable") expect(f.journal.operationResult("queued")?.receipt).toMatchObject({ status: "failed", reason: AUTHOR_ACCESS_LOST });
  if (mode === "revoked") {
    const retry = f.journal.retryOperation("queued", "fresh-attempt");
    await settleQueue();
    expect(f.journal.operationResult(retry.operationId)?.receipt).toMatchObject({ status: "failed", reason: AUTHOR_ACCESS_LOST });
    expect(f.host.ledger.writes).toEqual([]);
  }
}, false, "claude"));

test.each(["revoke", "narrow", "last check", "unreadable", "late read", "active", "owner"] as const)(
"queued Claude answer checks the author at the host call: %s", async mode => withTeamAgents(async f => {
  const transition = f.client.transitionOperation.bind(f.client);
  f.client.transitionOperation = async (...args) => {
    const result = await transition(...args);
    if (mode === "last check" && args[1] === "delivering") revokeWaitingMember();
    if (mode === "late read" && args[1] === "delivering" && !failure) {
      failure = spyOn(teamStore(), "workspaceMemberships").mockImplementation(() => { throw new Error("unavailable"); });
    }
    return result;
  };
  let failure: ReturnType<typeof spyOn> | undefined;
  const routes = await answerRoutes(f, false);
  try {
    expect((await routes.send("question", "answer", "id", { person: mode === "owner" ? "owner" : "member" })).status).toBe(202);
    expect(routes.outcome("question")).toEqual(["pending", null]);
    if (mode === "revoke" || mode === "owner") revokeWaitingMember();
    if (mode === "narrow") teamStore().removeWorkspaceMember("w_queue", "m_member");
    if (mode === "unreadable") {
      const failure = spyOn(teamStore(), "workspaceMemberships").mockImplementation(() => { throw new Error("unavailable"); });
      try {
        await routes.drain();
        expect(routes.answered).toEqual([]);
        expect(routes.outcome("question")).toEqual(["pending", null]);
      } finally { failure.mockRestore(); }
    }
    if (mode === "late read") {
      await routes.drain();
      expect(failure).toBeDefined();
      expect(routes.answered).toEqual([]);
      expect(routes.outcome("question")[0]).toBe("queued");
      failure!.mockRestore();
    }
    await routes.drain();
    const allowed = ["active", "owner", "unreadable", "late read"].includes(mode);
    expect(routes.answered).toEqual(allowed ? ["question"] : []);
    expect(routes.outcome("question")).toEqual(allowed ? ["answered", null] : ["failed", AUTHOR_ACCESS_LOST]);
  } finally { failure?.mockRestore(); routes.restore(); }
}, false, "claude"));

test.each(["owner", "member", "revoked", "once"] as const)("an unreadable %s agent retries before reservation and keeps its admitted author", async who =>
  withTeamAgents(async (f, agents) => {
    const store = teamStore();
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, ...quiet });
    const owner = who === "owner" || who === "once";
    const conversationId = owner ? agents.owner : agents.member;
    const failure = spyOn(store, "latestConversationMember");
    const unavailable = () => { throw new Error("unreadable"); };
    if (who === "once") failure.mockImplementationOnce(unavailable);
    else failure.mockImplementation(unavailable);
    const admit = () => admitAgentInput<MessageOrigin>(id => f.registry.conversation(id as never),
      { kind: "agent", conversationId }, f.conversation.id);
    try {
      expect(admit).toThrow("sender authority unavailable");
      expect(f.host.ledger.writes).toEqual([]);
      if (who === "once") expect(admit().ownerAgent).toBe(true);
    } finally { failure.mockRestore(); }
    const origin = admit();
    expect(origin.teammateId).toBe(owner ? undefined : "m_member");
    f.journal.executeOperation({ kind: "send", text: "request", operationId: "agent", idempotencyKey: "agent",
      policy: "queue", origin, conversationId: f.conversation.id });
    store.admitConversationMember(conversationId, owner ? "m_member" : "m_owner");
    const access = spyOn(store, "workspaceMemberships").mockImplementation(unavailable);
    try {
      if (!owner) {
        await settleQueue();
        expect(f.host.ledger.writes).toEqual([]);
        expect(f.journal.operationResult("agent")?.receipt.status).toBe("queued");
      }
    } finally { access.mockRestore(); }
    if (who === "revoked") revokeWaitingMember();
    await settleQueue();
    expect(f.host.ledger.writes.map(row => row.id)).toEqual(who === "revoked" ? [] : ["agent"]);
    if (who === "revoked") expect(f.journal.operationResult("agent")?.receipt.reason).toBe(AUTHOR_ACCESS_LOST);
    else expect(store.turnTeammate(f.conversation.id)).toBe(who === "member" ? "m_member" : null);
  }, false, "claude"));

// Each cell runs with revocation and narrowing while the mandate waits.
// O = operator, A = operator's agent (one write, member cannot withdraw).
// M = member, T = member's agent (refused, zero writes).
// Caller           Create new   Create existing   Rotate new   Rotate with existing id
// Operator             O               O              O                  O
// Member               M               M              M                  M
// Operator agent       A               A              A                  A
// Member agent         T               T              T                  T
// Tick                 O               O              O                  O
// Restart              T               T              T                  T
// Rotation always spawns. The existing id must never redirect its mandate.
// Tick creation exercises the internal caller shape. The scheduler only rotates.
const mandateCallers = ["operator", "member", "operator agent", "member agent", "tick", "restart"] as const;
for (const caller of mandateCallers) for (const action of ["create", "rotate"] as const)
  for (const target of ["new", "existing"] as const) test.each(["revoke", "narrow"] as const)(
    `seat order by ${caller}, ${action} with ${target} target: %s`, async mode => withTeamAgents(async (f, agents) => {
      const { executeOrchestratorSeatRequest, executeOrchestratorRotation, productionSeatCommandDependencies } = await import("@/lib/orchestrator/seatCommand");
      const { orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
      const { seatMessageKeys } = await import("@/lib/orchestrator/seatDeliveryKeys");
      const { turnWorkspacePrincipal } = await import("./telegramAuthority");
      const { canDiscardOperation } = await import("./queuedAuthor");
      const spawn = await import("@/lib/agent/spawnCommand");
      const clients = await import("./client");
      const now = "2026-01-15T00:00:00.000Z";
      setSystemTime(new Date(now));
      const generation = f.conversation.generations.at(-1)!;
      const project = conversationProjectKey(f.conversation.projectOwnership, generation.launchProfile)!;
      const workspace = { memberId: "m_member", workspaceId: "w_queue" };
      const memberAgent = caller === "member agent" || caller === "restart";
      const agent = memberAgent ? agents.member : caller === "operator agent" ? agents.owner : null;
      const blocked = memberAgent || caller === "member";
      const expected: MessageOrigin = {
        ...(agent ? { kind: "agent", conversationId: agent, ...(!blocked ? { ownerAgent: true as const } : {}) } : { kind: "operator" }),
        ...(blocked ? { teammate: true, teammateId: workspace.memberId } : {}),
      };
      const actor = agent ? { kind: "agent" as const, conversationId: agent, seatEpoch: null }
        : caller === "tick" ? null : { kind: "operator" as const, conversationId: null, seatEpoch: null };
      const admission = agent ? { workspace: turnWorkspacePrincipal(id => f.registry.conversation(id as ViewerConversationId), agent) ?? undefined }
        : caller === "member" ? { workspaceMemberId: workspace.memberId } : { autonomous: caller === "tick" };
      const clientRequestId = "mandate-order";
      const body = { project, clientRequestId, engine: "claude", cwd: f.root, mandate: "Coordinate the release",
        ...(target === "existing" ? { conversationId: f.conversation.id } : {}),
        mandateOrigin: { kind: "operator" }, triggeredBy: null, workspaceMemberId: "m_owner" };
      const deps: typeof productionSeatCommandDependencies = {
        ...productionSeatCommandDependencies, now: () => now, resolveProject: () => ({ project, displayName: "Queue" }),
        conversationTarget: conversationId => ({ kind: "eligible", conversationId, project, path: generation.path, cwd: f.root, engine: "claude" }),
        engineReadiness: () => "connected", resolvedConversation: () => null, startBoardReport: undefined, stampRegistryIdentity: () => {},
      };
      const client = { ...f.client, ...runtimeJournalClient(f.journal) };
      const account = { engine: "claude" as const, kind: "managed" as const, accountId: "account-a",
        home: f.root, transcriptRoot: f.root, env: { NODE_ENV: "test" as const } };
      const turn = busyConversation(f);
      const socket = process.env.LLV_RUNTIME_HOST_SOCKET;
      process.env.LLV_RUNTIME_HOST_SOCKET = path.join(f.root, "fixture.sock");
      setAgentRegistryForTests(f.registry);
      const clientSpy = spyOn(clients, "runtimeHostClient").mockReturnValue(client);
      // Keep the seat's in-process adapter and the spawn reservation. Only
      // account selection and starting the external engine are fixture work.
      const execute = spawn.executeSpawnRequest;
      const reserve = spyOn(spawn, "executeSpawnRequest").mockImplementation((request, ports) => execute(request, {
        ...(ports ?? spawn.productionSpawnCommandDependencies), engineReadiness: () => "connected",
        registry: () => f.registry, assertStructuredRuntime: () => {}, defer: () => {},
        resolveHealthySpawnAccount: async () => account, resolveSpawnAccount: () => account,
        runtimeHostClient: () => client, storeImages: () => [],
      }));
      try {
        const existing = action === "create" && target === "existing";
        if (action === "rotate") {
          const prior = { project, clientRequestId: "previous-order", conversationId: f.conversation.id, now };
          teamStore().admitConversationMember(prior.conversationId, workspace.memberId);
          expect(beginOrchestratorSeatIntent({ ...prior, mode: "existing", mandate: "Coordinate", workspace, workspaceFromMessage: true }).kind).toBe("begun");
          completeOrchestratorSeatIntent({ ...prior, path: generation.path });
        }
        let key = f.key;
        const bind = (id: string, artifact: string) => {
          projectHostedRestart(f.journal, "claude", id, key.sessionId, f.root, artifact);
          return bindStructuredDeliveryQueue([{ key, host: f.host }], { registry: f.registry, client, ...quiet });
        };
        if (existing) await bind(f.conversation.id, generation.path);
        const order = (ports: typeof deps, replay = false) => action === "rotate"
          ? executeOrchestratorRotation(body, ports, replay ? null : actor, replay ? undefined : admission)
          : executeOrchestratorSeatRequest(body, ports, agent && !replay ? actor : null, replay ? undefined : admission);
        const replay = caller === "restart" && !existing;
        if (replay) {
          const paused = await order({ ...deps, spawn: async () => ({ status: 409, body: { code: "AUTO_UPDATE_DRAIN" } }) });
          expect(paused.body.code).toBe("launch_held_for_update");
          teamStore().admitConversationMember(agents.member, "m_owner");
          (await import("@/lib/orchestrator/seatStore")).resetOrchestratorSeatStoreForTests();
        }
        const result = await order(deps, replay);
        expect(result.status, JSON.stringify(result.body.error)).toBe(existing ? 200 : 202);
        const seat = orchestratorSeatFor(project).active!;
        expect(seat.intent.mandateOrigin).toEqual(expected);
        expect(seat.intent.mode).toBe(existing ? "existing" : "spawn");
        const id = seat.conversationId as ViewerConversationId;
        let message = seatMessageKeys.mandate + clientRequestId;
        const launch = f.registry.spawnReceiptForClientAttempt(clientRequestId);
        if (existing) {
          expect(launch).toBeNull();
          expect(id).toBe(f.conversation.id);
        } else {
          if (!launch?.queuedPinnedSpawn) throw new Error("missing launch payload");
          expect(launch.conversationId).toBe(id);
          expect(id).not.toBe(f.conversation.id);
          expect(launch.promptOrigin).toEqual(expected);
          if (memberAgent || action === "rotate" && (caller === "tick" || caller === "operator")) {
            expect(launch.launchProfile.workspace).toEqual({ ...workspace, fromMessage: true });
          }
          const origin = spawnMessageOrigin(launch);
          expect(origin).toEqual(expected);
          key = { engine: "claude", sessionId: [8, 4, 4, 4, 12].map(size => "a".repeat(size)).join("-") };
          const artifactPath = path.join(f.root, key.sessionId + ".jsonl");
          fs.writeFileSync(artifactPath, "{}\n");
          const settled = f.registry.settleSpawn(launch.launchId, { key, artifactPath, accountId: account.accountId, cwd: f.root,
            status: "idle", host: null, claimEpoch: 1, claimOwner: "fixture", pendingAction: null,
            structuredHost: { kind: "claude-broker", endpoint: "fake:host", process: null, eventCursor: 0,
              protocolVersion: "fake", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
          expect(settled.kind).toBe("settled");
          expect(f.registry.conversation(id)?.generations.at(-1)?.id).toBe(key.sessionId);
          await bind(id, artifactPath);
          message = "spawn_" + launch.launchId;
          const queued = await enqueueStructuredMessage({ conversationId: id, path: artifactPath, clientMessageId: message,
            operationId: "spawn_message_" + launch.launchId, launchId: launch.launchId, text: launch.queuedPinnedSpawn.prompt, origin });
          expect(queued?.ok).toBe(true);
        }
        const held = f.registry.deliveryAdmissionForKey(id, message);
        if (held.outcome !== "admitted") throw new Error("missing waiting mandate");
        const { operationId } = held;
        await settleQueue();
        expect(f.host.ledger.writes).toEqual([]);
        const waiting = f.journal.operationResult(operationId)?.receipt;
        expect(waiting?.status, waiting?.reason ?? undefined).toBe("queued");
        const snapshot = f.registry.deliverySnapshotForOperation(operationId);
        expect(snapshot.deliveryOperationOwners[operationId].command.origin).toEqual(expected);
        expect(canDiscardOperation({ kind: "member", memberId: workspace.memberId }, f.registry, snapshot, operationId, id)).toBe(blocked);
        if (mode === "narrow") teamStore().removeWorkspaceMember(workspace.workspaceId, workspace.memberId);
        else revokeWaitingMember();
        if (caller === "restart" || action === "rotate" && target === "existing" && !blocked) {
          await restartForAuthorCheck({ ...f, key }, true, project);
          expect(JSON.parse(fs.readFileSync(path.join(f.root, "origin.json"), "utf8"))).toEqual(expected);
          expect(JSON.parse(fs.readFileSync(path.join(f.root, "writes.json"), "utf8"))).toEqual(blocked ? [] : [operationId]);
        } else {
          if (mode === "revoke") await reconcileMemberRevocations({ store: teamStore(), registry: f.registry, client, assertActive: () => {} });
          turn.busy = false;
          await settleQueue();
          expect(f.host.ledger.writes.map(row => row.id)).toEqual(blocked ? [] : [operationId]);
        }
        if (launch && !blocked) {
          const { assertMemberLaunchAllowed } = await import("@/lib/team/memberLaunchAuthority");
          const { waitForStructuredInitialMessage } = await import("./structuredSpawn");
          await waitForStructuredInitialMessage(client, operationId, { timeoutMs: 0 });
          const current = f.registry.spawnReceipt(launch.launchId)!;
          expect(current.state).toBe("completed");
          assertMemberLaunchAllowed(current);
        }
        expect(f.journal.operationResult(operationId)?.receipt).toMatchObject(blocked
          ? { status: "failed", reason: AUTHOR_ACCESS_LOST } : { status: "delivered" });
      } finally {
        reserve.mockRestore();
        clientSpy.mockRestore();
        setAgentRegistryForTests(null);
        if (socket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET; else process.env.LLV_RUNTIME_HOST_SOCKET = socket;
      }
    }, false, "claude"));

test.each(["revoke", "narrow", "owner"] as const)("busy Claude relay, parallel question and first prompt preserve the author: %s", async mode =>
  withTeamAgents(async f => {
    const id = f.conversation.id, generation = f.conversation.generations.at(-1)!;
    const project = conversationProjectKey(f.conversation.projectOwnership, generation.launchProfile)!;
    const memberId = mode === "owner" ? "m_owner" : "m_member";
    const actor = { kind: "member", memberId } as const;
    const seat = { project, conversationId: id, clientRequestId: "relay-seat" };
    setAgentRegistryForTests(f.registry);
    try {
      expect(beginOrchestratorSeatIntent({ ...seat, mode: "existing", mandate: "Coordinate" }).kind).toBe("begun");
      expect(completeOrchestratorSeatIntent({ ...seat, path: generation.path }).kind).toBe("activated");
      const req = new NextRequest("http://127.0.0.1/api/conversation-host", { method: "POST" });
      const relay = (key: string) => admitOrchestratorRelay(req, project, id, key, key, undefined, actor);
      const old = f.registry.holdDelivery(id, "old", "old", "text", [], null, { operationId: "old-send", origin: { kind: "operator" } });
      f.registry.recordDeliveryOutcome(old.id, "delivered", null, "delivered");
      expect(relay("old")).toMatchObject({ ok: true, operationId: "old-send", origin: { kind: "operator" } });
      const admitted = relay("relay");
      if (!admitted.ok) throw new Error(admitted.error);
      const spawn = beginLegacySpawnFixture(f.registry, { engine: "claude", cwd: f.root,
        promptOrigin: personMessageOrigin(actor), launchProfile: { ...generation.launchProfile, workspace: { memberId, workspaceId: "w_queue" } } });
      if (spawn.kind !== "created") throw new Error("spawn refused");
      let busy = true;
      const health = f.host.health.bind(f.host);
      f.host.health = async () => ({ ...await health(), status: busy ? "active" : "idle", activeTurnRef: busy ? "busy" : null });
      await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, ...quiet });
      const authors = { relay: admitted.origin, parallel: deputyDeliveryOrigin({ kind: "operator" }, memberId),
        launch: spawnMessageOrigin(spawn.receipt) };
      for (const [key, origin] of Object.entries(authors)) {
        expect(origin).toEqual(personMessageOrigin(actor));
        f.journal.executeOperation({ kind: "send", conversationId: id, operationId: key, idempotencyKey: key, policy: "queue", text: key, origin });
      }
      await settleQueue();
      expect(f.host.ledger.writes).toEqual([]);
      if (mode === "narrow") teamStore().removeWorkspaceMember("w_queue", "m_member");
      else revokeWaitingMember();
      busy = false;
      await settleQueue();
      for (const key of Object.keys(authors)) {
        const receipt = f.journal.operationResult(key)!.receipt;
        if (mode === "owner") expect(["turn-started", "delivered"]).toContain(receipt.status);
        else expect(receipt).toMatchObject({ status: "failed", reason: AUTHOR_ACCESS_LOST });
      }
      if (mode !== "owner") expect(f.host.ledger.writes).toEqual([]);
    } finally { setAgentRegistryForTests(null); }
  }, false, "claude"));

test.each(["final write", "restart"] as const)("Claude revocation at %s keeps the remaining authors in order", async mode =>
  withTeamAgents(async f => {
    const store = teamStore();
    store.insertMember({ ...store.member("m_member")!, id: "m_second", name: "Second" });
    store.putWorkspaceMember("w_queue", "m_second", "member", "m_owner", "2026-01-02T00:00:00.000Z");
    let busy = true, revoked = false;
    const health = f.host.health.bind(f.host);
    f.host.health = async () => ({ ...await health(), status: busy ? "active" : "idle", activeTurnRef: busy ? "busy" : null });
    const transition = f.client.transitionOperation.bind(f.client);
    f.client.transitionOperation = async (...args) => {
      const result = await transition(...args);
      if (mode === "final write" && args[0] === "member" && args[1] === "delivering") {
        revokeWaitingMember();
        revoked = true;
      }
      return result;
    };
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, ...quiet });
    for (const id of ["member", "second", "owner"]) {
      f.journal.executeOperation({ kind: "send", text: id, operationId: id, idempotencyKey: id, conversationId: f.conversation.id,
        policy: "queue", origin: personMessageOrigin({ kind: "member", memberId: "m_" + id }) });
    }
    await settleQueue();
    expect(f.host.ledger.writes).toEqual([]);
    expect(f.journal.operationResult("member")?.receipt.status).toBe("queued");
    if (mode === "restart") {
      revokeWaitingMember();
      await restartForAuthorCheck(f, true);
      expect(JSON.parse(fs.readFileSync(path.join(f.root, "writes.json"), "utf8"))).toEqual(["second", "owner"]);
    } else {
      busy = false;
      await settleQueue();
      expect(revoked).toBe(true);
      expect(f.host.ledger.writes.map(row => row.id)).toEqual(["second", "owner"]);
    }
    expect(f.journal.operationResult("member")?.receipt).toMatchObject({ status: "failed", reason: AUTHOR_ACCESS_LOST });
  }, false, "claude"));

function busyConversation(f: ReturnType<typeof fixture>) {
  const health = f.host.health.bind(f.host);
  const state = { busy: true };
  f.host.health = async () => ({ ...await health(), status: state.busy ? "active" : "idle", activeTurnRef: state.busy ? "busy" : null });
  return state;
}

function queueWords(f: ReturnType<typeof fixture>, operationId: string, origin: MessageOrigin) {
  f.journal.executeOperation({ kind: "send", text: operationId, conversationId: f.conversation.id,
    operationId, idempotencyKey: "submission-" + operationId, policy: "queue", origin });
}

test.each(["claude", "codex"] as const)("%s revocation inside the host call before the guarded write", async engine =>
  withTeamAgents(async f => {
    const turn = busyConversation(f);
    const host: EngineHost = f.host;
    const write = f.host.send.bind(f.host);
    let checked = false;
    host.send = async (entry, _first, authorize) => {
      if (entry.id === "member") {
        revokeWaitingMember();
        checked = true;
      }
      authorize?.();
      return write(entry);
    };
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, ...quiet });
    queueWords(f, "member", personMessageOrigin({ kind: "member", memberId: "m_member" }));
    queueWords(f, "owner", { kind: "operator" });
    await settleQueue();
    expect(checked).toBe(false);
    turn.busy = false;
    await settleQueue();
    expect(checked).toBe(true);
    expect(f.journal.operationResult("member")?.receipt).toMatchObject({ status: "failed", reason: AUTHOR_ACCESS_LOST });
    expect(f.host.ledger.writes.map(row => row.id)).toEqual(["owner"]);
  }, false, engine));

test.each(["active", "revoked", "absent", "missing person", "other conversation", "read failed", "retry"] as const)(
  "a legacy person submission does not strand the next Claude message: %s", async mode => withTeamAgents(async f => {
    const turn = busyConversation(f), store = teamStore();
    const key = "submission-legacy";
    if (mode !== "absent") store.recordMessageAuthor({ clientMessageId: key, memberId: mode === "missing person" ? "m_missing" : "m_member",
      conversationId: mode === "other conversation" ? "conversation_other" : f.conversation.id,
      at: "2026-01-02T00:00:00.000Z", textDigest: null });
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, ...quiet });
    queueWords(f, "legacy", { kind: "operator", teammate: true });
    if (mode === "retry") {
      // The old journal omitted the origin from request_json. Only the
      // effect carries the mark until settlement.
      const { Database } = await import("bun:sqlite");
      const db = new Database(path.join(f.root, "journal.sqlite"));
      try { db.run("UPDATE operations SET request_json = json_remove(request_json, '$.origin') WHERE operation_id = 'legacy'"); }
      finally { db.close(); }
    }
    if (mode === "revoked" || mode === "retry") revokeWaitingMember();
    queueWords(f, "owner", { kind: "operator" });
    if (mode === "read failed") {
      const read = spyOn(store, "messageAuthors").mockImplementationOnce(() => { throw new Error("unreadable"); });
      try {
        await kickStructuredDeliveryQueue();
        expect(read).toHaveBeenCalled();
        expect(f.journal.operationResult("legacy")?.receipt.status).toBe("queued");
      } finally { read.mockRestore(); }
    }
    await settleQueue();
    expect(f.host.ledger.writes).toEqual([]);
    if (mode === "retry") {
      store.recordMessageAuthor({ clientMessageId: "new-key", memberId: "m_owner", conversationId: f.conversation.id,
        at: "2026-01-03T00:00:00.000Z", textDigest: null });
      const retry = f.journal.retryOperation("legacy", "new-key");
      await settleQueue();
      expect(f.journal.operationResult(retry.operationId)?.receipt.reason).toBe(AUTHOR_ACCESS_LOST);
    }
    turn.busy = false;
    await settleQueue();
    const allowed = mode === "active" || mode === "read failed";
    expect(f.host.ledger.writes.map(row => row.id)).toEqual(allowed ? ["legacy", "owner"] : ["owner"]);
    if (allowed) expect(f.host.ledger.writes[0]!.origin?.teammateId).toBe("m_member");
    else expect(f.journal.operationResult("legacy")?.receipt).toMatchObject({ status: "failed",
      reason: mode === "revoked" || mode === "retry" ? AUTHOR_ACCESS_LOST : AUTHOR_NOT_FOUND });
  }, false, "claude"));

test.each(["active", "revoked", "absent"] as const)("legacy Codex add uses the admitted version key: %s", async mode =>
  withTeamAgents(async (f, agents) => {
    const a = nativeAgent(f, agents.owner), store = teamStore();
    await bindStructuredDeliveryQueue([{ key: a.key, host: a.host }], { registry: f.registry, client: f.client, ...quiet });
    a.person("owner", "busy"); await settleQueue();
    const binding = { threadId: a.key.sessionId, accountId: "account-a" };
    f.journal.executeOperation({ kind: "native-queue", action: "add", conversationId: agents.owner, binding,
      operationId: "legacy", idempotencyKey: "request-key", text: "legacy", origin: { kind: "operator", teammate: true } });
    if (mode !== "absent") store.recordMessageAuthor({ clientMessageId: "legacy-v1", memberId: "m_member",
      conversationId: agents.owner, at: "2026-01-02T00:00:00.000Z", textDigest: null });
    if (mode === "revoked") revokeWaitingMember();
    a.native("owner", "add", "next"); await settleQueue();
    a.endTurn(); await settleQueue();
    if (mode === "active") {
      expect(store.turnTeammate(agents.owner)).toBe("m_member");
      a.endTurn(); await settleQueue();
    } else expect(a.entry("legacy")).toMatchObject({ state: "refused", reason: mode === "absent" ? AUTHOR_NOT_FOUND : AUTHOR_ACCESS_LOST });
    expect(a.turns).toEqual(mode === "active" ? ["busy", "legacy", "next"] : ["busy", "next"]);
  }, false));

test.each(["active", "revoked", "no projects", "unreadable", "different member", "unbound"] as const)(
  "a Legatus first prompt requires its member's live project set: %s", async mode => withTeamAgents(async f => {
    const { MEMBER_WORKSPACE_SET } = await import("@/lib/team/workspacePrincipal");
    const { canDiscardOperation } = await import("./queuedAuthor");
    const artifact = path.join(f.root, "service.jsonl");
    fs.writeFileSync(artifact, "{}\n");
    const workspace = { memberId: "m_member", workspaceId: MEMBER_WORKSPACE_SET };
    const profile = emptyLaunchProfile({ cwd: f.root, project: "legatus:install-fixture",
      workspace: mode === "unbound" ? undefined : mode === "different member" ? { ...workspace, memberId: "m_other" } : workspace });
    f.registry.reconcileConversations([{ engine: "codex", path: artifact, accountId: "account-a", launchProfile: profile,
      turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: "2026-01-01T00:00:00.000Z" }]);
    const id = f.registry.conversationForPath(artifact)!.id;
    const a = hostedAgent(f, id), store = teamStore();
    await bindStructuredDeliveryQueue([{ key: a.key, host: a.host }], { registry: f.registry, client: f.client, ...quiet });
    const spawn = beginLegacySpawnFixture(f.registry, { engine: "codex", cwd: f.root, launchProfile: { ...profile, workspace } });
    if (spawn.kind !== "created") throw new Error("spawn refused");
    const origin = spawnMessageOrigin(spawn.receipt)!;
    expect(origin.teammateId).toBe(workspace.memberId);
    f.registry.holdDelivery(id, "held", "held", "text", [], null, { operationId: "held", origin });
    f.journal.executeOperation({ kind: "send", text: "start", operationId: "start", idempotencyKey: "start",
      conversationId: id, policy: "queue", origin });
    if (mode === "revoked") revokeWaitingMember();
    if (mode === "no projects") store.removeWorkspaceMember("w_queue", "m_member");
    const discard = () => canDiscardOperation({ kind: "member", memberId: "m_member" }, f.registry,
      f.registry.deliverySnapshotForOperation("held"), "held", id);
    if (mode === "unreadable") {
      const failure = spyOn(store, "workspaceMemberships").mockImplementation(() => { throw new Error("unavailable"); });
      try {
        await settleQueue();
        expect(a.written()).toEqual([]);
        expect(f.journal.operationResult("start")!.receipt.status).toBe("queued");
        expect(discard()).toBe(false);
      } finally { failure.mockRestore(); }
    }
    const allowed = mode === "active" || mode === "unreadable";
    expect(discard()).toBe(allowed);
    await settleQueue();
    expect(a.written()).toEqual(allowed ? ["start"] : []);
    if (!allowed) expect(f.journal.operationResult("start")!.receipt.reason).toBe(AUTHOR_ACCESS_LOST);
  }, false));

test("creating a workspace rechecks journaled and pre-journal messages while Claude is busy", async () =>
  withTeamAgents(async f => {
    const { POST } = await import("@/app/api/team/workspaces/route");
    const { MEMBER_COOKIE, mintSession } = await import("@/lib/team/sessions");
    const turn = busyConversation(f), store = teamStore(), id = f.conversation.id;
    const project = conversationProjectKey(f.conversation.projectOwnership, f.conversation.generations.at(-1)!.launchProfile)!;
    setAgentRegistryForTests(f.registry);
    try {
      await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, ...quiet });
      const hold = (who: string) => {
        const origin = personMessageOrigin({ kind: "member", memberId: "m_" + who });
        queueWords(f, who, origin);
        return f.registry.holdDelivery(id, who, "held-" + who, "text", [], null, { operationId: "held-" + who, origin });
      };
      const member = hold("member"), owner = hold("owner");
      await settleQueue();
      expect(f.journal.operationResult("member")!.receipt.status).toBe("queued");
      const session = mintSession(store, "m_owner", "claim", { surface: "desktop", browser: "chrome" });
      const result = await POST(new NextRequest("http://localhost/api/team/workspaces", { method: "POST",
        headers: { host: "localhost", cookie: MEMBER_COOKIE + "=" + session.value, "content-type": "application/json" },
        body: JSON.stringify({ id: "w_" + "a".repeat(32), name: "Other", projects: [project] }) }));
      expect(result.status).toBe(201);
      await settleQueue();
      expect(f.registry.heldDeliveryById(member.id)).toMatchObject({ state: "failed", error: AUTHOR_ACCESS_LOST });
      expect(f.registry.heldDeliveryById(owner.id)?.state).toBe(owner.state);
      expect(f.journal.operationResult("member")!.receipt.reason).toBe(AUTHOR_ACCESS_LOST);
      expect(f.journal.operationResult("owner")!.receipt.status).toBe("queued");
      expect(f.host.ledger.writes).toEqual([]);
      turn.busy = false;
      await settleQueue();
      expect(f.host.ledger.writes.map(row => row.id)).toEqual(["owner"]);
    } finally { setAgentRegistryForTests(null); }
  }, false, "claude"));

for (const branch of ["direct", "recovered"] as const) test.each(["revoke", "narrow", "replay", "owner", "agent"] as const)(
  `a ${branch} mandate uses the recorded designator on a busy conversation: %s`, async mode => withTeamAgents(async (f, agents) => {
    const { executeOrchestratorSeatRequest, productionSeatCommandDependencies } = await import("@/lib/orchestrator/seatCommand");
    const clientModule = await import("./client");
    const recovery = await import("./structuredRecovery");
    const delivery = await import("./structuredMessageDelivery");
    const turn = busyConversation(f), id = f.conversation.id, generation = f.conversation.generations.at(-1)!;
    const project = conversationProjectKey(f.conversation.projectOwnership, generation.launchProfile)!;
    const target = { conversationId: id, project, path: generation.path, cwd: f.root, engine: "claude" as const };
    const seat = { conversationId: id, clientRequestId: "mandate-request", project, mandate: "Coordinate" };
    const workspace = { memberId: "m_member", workspaceId: "w_queue" };
    const client = { ...f.client, ...runtimeJournalClient(f.journal) };
    setAgentRegistryForTests(f.registry);
    const clientSpy = spyOn(clientModule, "runtimeHostClient").mockReturnValue(client);
    const recover = spyOn(recovery, "recoverDeadStructuredConversation").mockResolvedValue({
      target: null, path: target.path, conversationId: id, spawned: false });
    const enqueue = spyOn(delivery, "enqueueStructuredMessage");
    if (branch === "recovered") enqueue.mockResolvedValueOnce(null);
    try {
      await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, ...quiet });
      projectHostedRestart(f.journal, "claude", id, f.key.sessionId, f.root, target.path);
      if (mode === "replay" || mode === "revoke") {
        expect(beginOrchestratorSeatIntent({ ...seat, mode: "existing", workspace }).kind).toBe("begun");
      }
      const result = await executeOrchestratorSeatRequest({ ...seat, origin: { kind: "operator" }, workspaceMemberId: "m_owner" },
        { ...productionSeatCommandDependencies, resolveProject: () => ({ project, displayName: "Queue" }),
          conversationTarget: () => ({ kind: "eligible", ...target }), startBoardReport: undefined, stampRegistryIdentity: () => {} },
        mode === "agent" ? { kind: "agent", conversationId: agents.member, seatEpoch: null } : null,
        mode === "agent" ? { workspace } : { workspaceMemberId: mode === "narrow" ? "m_member" : "m_owner" });
      expect({ status: result.status, error: result.body.error }).toEqual({ status: 200, error: undefined });
      expect(enqueue.mock.calls.length).toBe(branch === "direct" ? 1 : 2);
      const input = enqueue.mock.calls.at(-1)![0];
      expect(input.origin?.teammateId).toBe(mode === "owner" ? undefined : "m_member");
      const admission = f.registry.deliveryAdmissionForKey(id, input.clientMessageId!);
      if (admission.outcome !== "admitted") throw new Error("mandate not admitted");
      await settleQueue();
      expect(f.host.ledger.writes).toEqual([]);
      if (mode === "narrow") teamStore().removeWorkspaceMember("w_queue", "m_member");
      else if (mode !== "replay") revokeWaitingMember();
      turn.busy = false;
      await settleQueue();
      const allowed = mode === "owner" || mode === "replay";
      expect(f.host.ledger.writes.length).toBe(allowed ? 1 : 0);
      if (!allowed) expect(f.journal.operationResult(admission.operationId)?.receipt).toMatchObject({ status: "failed", reason: AUTHOR_ACCESS_LOST });
    } finally {
      enqueue.mockRestore(); recover.mockRestore(); clientSpy.mockRestore(); setAgentRegistryForTests(null);
    }
  }, false, "claude"));

test("revocation plans shutdown and checks held work before an unrelated send finishes", async () =>
  withTeamAgents(async f => {
    const { setStructuredDeliveryKick } = await import("./structuredDeliverySignal");
    const store = teamStore();
    const held = f.registry.holdDelivery(f.conversation.id, "pending", "legacy", "text", [], null,
      { operationId: "legacy", origin: { kind: "operator", teammate: true } });
    store.recordMessageAuthor({ clientMessageId: "legacy", memberId: "m_member", conversationId: f.conversation.id,
      at: "2026-01-02T00:00:00.000Z", textDigest: null });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    setStructuredDeliveryKick(() => pending);
    revokeWaitingMember();
    const planned = spyOn(store, "markRevocationPlanned");
    const work = reconcileMemberRevocations({ store, registry: f.registry, client: f.client, assertActive: () => {} });
    try {
      expect(planned).toHaveBeenCalledTimes(1);
      expect(store.memberRevocationPending()).toBe(true);
    } finally { release(); setStructuredDeliveryKick(null); planned.mockRestore(); await work; }
    expect(f.registry.heldDeliveryById(held.id)?.error).toBe(AUTHOR_ACCESS_LOST);
    expect(store.memberRevocationPending()).toBe(false);
  }, false));

type OrderedLaunch = NonNullable<ReturnType<AgentRegistry["spawnReceipt"]>>;
type OrderFixture = ReturnType<typeof fixture>;
type Loss = "revoke" | "narrow";

function loseAccess(mode: Loss) {
  if (mode === "revoke") revokeWaitingMember();
  else teamStore().removeWorkspaceMember("w_queue", "m_member");
}

// Use production reservation, storage, replay and journal. Only engine startup
// and account selection are replaced. Each launch has its own broker identity.
async function withLaunchOrders(f: OrderFixture, run: (world: {
  deliver(receipt: OrderedLaunch): Promise<{ key: OrderFixture["key"]; operation: string }>;
  settle(receipt: OrderedLaunch): { id: ViewerConversationId; artifactPath: string };
  seat: typeof import("@/lib/orchestrator/seatCommand").productionSeatCommandDependencies;
  project: string;
}) => Promise<void>) {
  const cmd = await import("@/lib/orchestrator/seatCommand");
  const spawn = await import("@/lib/agent/spawnCommand");
  const clients = await import("./client");
  const generation = f.conversation.generations.at(-1)!;
  const project = conversationProjectKey(f.conversation.projectOwnership, generation.launchProfile)!;
  const client = { ...f.client, ...runtimeJournalClient(f.journal) };
  const account = { engine: "claude" as const, kind: "managed" as const, accountId: "account-a",
    home: f.root, transcriptRoot: f.root, env: { NODE_ENV: "test" as const } };
  const socket = process.env.LLV_RUNTIME_HOST_SOCKET;
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(f.root, "fixture.sock");
  setAgentRegistryForTests(f.registry);
  const clientSpy = spyOn(clients, "runtimeHostClient").mockReturnValue(client);
  const execute = spawn.executeSpawnRequest;
  const reserve = spyOn(spawn, "executeSpawnRequest").mockImplementation((request, ports) => execute(request, {
    ...(ports ?? spawn.productionSpawnCommandDependencies), engineReadiness: () => "connected",
    registry: () => f.registry, assertStructuredRuntime: () => {}, defer: () => {},
    resolveHealthySpawnAccount: async () => account, resolveSpawnAccount: () => account,
    runtimeHostClient: () => client, storeImages: () => [],
  }));
  let index = 0;
  const settle = (receipt: OrderedLaunch) => {
    const key = { engine: "claude" as const, sessionId: `aaaaaaaa-aaaa-aaaa-aaaa-${String(++index).padStart(12, "0")}` };
    const artifactPath = path.join(f.root, key.sessionId + ".jsonl");
    fs.writeFileSync(artifactPath, "{}\n");
    const result = f.registry.settleSpawn(receipt.launchId, { key, artifactPath, accountId: account.accountId, cwd: f.root,
      status: "idle", host: null, claimEpoch: 1, claimOwner: "fixture", pendingAction: null,
      structuredHost: { kind: "claude-broker", endpoint: "fake:host", process: null, eventCursor: 0,
        protocolVersion: "fake", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
    if (result.kind !== "settled") throw new Error("launch settlement failed");
    return { key, artifactPath, id: result.conversation.id };
  };
  const deliver = async (receipt: OrderedLaunch) => {
    const { key, artifactPath, id } = settle(receipt);
    projectHostedRestart(f.journal, "claude", id, key.sessionId, f.root, artifactPath);
    await bindStructuredDeliveryQueue([{ key, host: f.host }], { registry: f.registry, client, ...quiet });
    const operation = "spawn_message_" + receipt.launchId;
    const origin = spawnMessageOrigin(f.registry.spawnReceipt(receipt.launchId)!);
    const queued = await enqueueStructuredMessage({ conversationId: id, path: artifactPath,
      clientMessageId: "spawn_" + receipt.launchId, operationId: operation, launchId: receipt.launchId,
      text: receipt.queuedPinnedSpawn!.prompt, origin });
    expect(queued?.ok).toBe(true);
    await settleQueue();
    return { key, operation };
  };
  try {
    await run({ settle, deliver, project, seat: { ...cmd.productionSeatCommandDependencies,
      resolveProject: () => ({ project, displayName: "Queue" }),
      conversationTarget: conversationId => ({ kind: "eligible", conversationId, project, path: generation.path, cwd: f.root, engine: "claude" }),
      engineReadiness: () => "connected", resolvedConversation: () => null, startBoardReport: undefined,
      stampRegistryIdentity: () => {}, summarizeHandoffs: async () => ({ kind: "fallback", reason: "error" }) } });
  } finally {
    reserve.mockRestore();
    clientSpy.mockRestore();
    setAgentRegistryForTests(null);
    if (socket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET; else process.env.LLV_RUNTIME_HOST_SOCKET = socket;
  }
}

const launchPaths = ["2a member", "2b owner", "2c helper", "2d takeover", "2e browser headers", "2e no source", "2f nested", "owner helper"] as const;
for (const route of launchPaths) for (const phase of ["waiting", "booting", "recovered"] as const)
  test.each(["revoke", "narrow"] as const)(`launch order ${route} ${phase} %s`, async mode => withTeamAgents(async f =>
    withLaunchOrders(f, async ({ settle, deliver }) => {
      const { executeSpawnRequest } = await import("@/lib/agent/spawnCommand");
      const { spawnCapabilityDigest } = await import("@/lib/agent/callerClaims");
      const { defaultModelFor } = await import("@/lib/agent/models");
      const { mintSession, MEMBER_COOKIE } = await import("@/lib/team/sessions");
      const { canDiscardOperation } = await import("./queuedAuthor");
      const owner = route.includes("owner"), direct = route === "2a member" || route === "2b owner";
      const turn = busyConversation(f);
      const agent = (index: number, parent?: ViewerConversationId, launch?: OrderedLaunch) => {
        const capability = Buffer.alloc(32, index).toString("base64url");
        const begun = beginLegacySpawnFixture(f.registry, { engine: "claude", cwd: f.root,
          role: parent ? "builder" : "orchestrator", parentConversationId: parent,
          origin: parent ? { kind: "agent", conversationId: parent } : { kind: "operator" },
          spawnCapabilityDigest: spawnCapabilityDigest(capability), launchProfile: launch?.launchProfile ?? { mcpServers: ["viewer"] } });
        if (begun.kind !== "created") throw new Error("missing parent");
        return { capability, ...settle(begun.receipt) };
      };
      const order = async (key: string, parent?: ReturnType<typeof agent>) => {
        const headers = new Headers({ host: "127.0.0.1", "content-type": "application/json" });
        if (direct || route.startsWith("2e")) {
          headers.set("origin", "http://127.0.0.1");
          headers.set("sec-fetch-site", "same-origin");
        }
        if (parent) headers.set("x-llv-spawn-capability", parent.capability);
        else headers.set("cookie", MEMBER_COOKIE + "=" + mintSession(teamStore(), owner ? "m_owner" : "m_member",
          "claim", { surface: "desktop", browser: "chrome" }).value);
        const response = await executeSpawnRequest(new NextRequest("http://127.0.0.1/api/spawn", { method: "POST", headers,
          body: JSON.stringify({ clientAttemptId: key, title: "Check pending input", engine: "claude", model: defaultModelFor("claude"),
            role: "builder", cwd: f.root, prompt: "Check the change", origin: { kind: "operator" }, promptOrigin: { kind: "operator" },
            mandateOrigin: { kind: "operator" }, ...(parent && route !== "2e no source" ? { src: parent.artifactPath } : {}) }) }));
        expect(response.status, await response.text()).toBe(202);
        return f.registry.spawnReceiptForClientAttempt(key)!;
      };
      const root = direct ? undefined : agent(1);
      if (root) teamStore().admitConversationMember(root.id, owner ? "m_owner" : "m_member");
      let receipt = await order("first-launch", root);
      if (route === "2f nested") receipt = await order("second-launch", agent(2, root!.id, receipt));
      if (root && route !== "2c helper") teamStore().admitConversationMember(root.id, owner ? "m_member" : "m_owner");
      expect(receipt.promptOrigin?.kind).toBe(direct ? "operator" : "agent");
      expect(receipt.promptOrigin?.teammateId).toBe(owner ? undefined : "m_member");
      if (phase === "booting") loseAccess(mode);
      const { key, operation } = await deliver(receipt);
      const snapshot = f.registry.deliverySnapshotForOperation(operation);
      expect(snapshot.deliveryOperationOwners[operation].command.origin).toEqual(receipt.promptOrigin!);
      if (phase !== "booting") {
        expect(canDiscardOperation({ kind: "member", memberId: "m_member" }, f.registry, snapshot, operation, receipt.conversationId)).toBe(!owner);
        loseAccess(mode);
      }
      if (phase === "recovered") {
        await restartForAuthorCheck({ ...f, key }, true);
        expect(JSON.parse(fs.readFileSync(path.join(f.root, "writes.json"), "utf8"))).toEqual(owner ? [operation] : []);
      } else {
        turn.busy = false;
        await settleQueue();
        expect(f.host.ledger.writes.map(row => row.id)).toEqual(owner ? [operation] : []);
      }
      expect(f.journal.operationResult(operation)?.receipt).toMatchObject(owner
        ? { status: "delivered" } : { status: "failed", reason: AUTHOR_ACCESS_LOST });
    }), false, "claude"), 60000);

const operatorOrder = { kind: "operator" as const, conversationId: null, seatEpoch: null };
function incumbentOrder(f: OrderFixture, project: string) {
  const prior = { project, clientRequestId: "first-order", conversationId: f.conversation.id };
  beginOrchestratorSeatIntent({ ...prior, mode: "existing", mandate: "Coordinate", mandateOrigin: { kind: "operator" } });
  completeOrchestratorSeatIntent({ ...prior, path: f.conversation.generations.at(-1)!.path });
}

for (const second of ["1g operator", "1h tick"] as const) for (const phase of ["waiting", "booting", "recovered", "history"] as const)
  test.each(["revoke", "narrow"] as const)(`carried notes ${second} ${phase} %s`, async mode => withTeamAgents(async f =>
    withLaunchOrders(f, async ({ seat, project, deliver }) => {
      const { executeOrchestratorRotation } = await import("@/lib/orchestrator/seatCommand");
      const { orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
      const { resetOrchestratorSeatStoreForTests } = await import("@/lib/orchestrator/seatStore");
      const notes = "Check the previous release";
      const request = { project, engine: "claude", cwd: f.root };
      incumbentOrder(f, project);
      const first = await executeOrchestratorRotation({ ...request, clientRequestId: "member-rotation", handoffNotes: notes },
        seat, operatorOrder, { workspaceMemberId: "m_member" });
      expect(first.status).toBe(202);
      const turn = busyConversation(f);
      if (phase === "booting") loseAccess(mode);
      const copy = await deliver(f.registry.spawnReceiptForClientAttempt("member-rotation")!);
      const rotate = (clientRequestId: string) => executeOrchestratorRotation({ ...request, clientRequestId }, seat,
        second === "1h tick" ? null : operatorOrder, second === "1h tick" ? { autonomous: true } : { workspaceMemberId: "m_owner" });
      if (phase === "waiting" || phase === "recovered") loseAccess(mode);
      if (phase === "recovered") await restartForAuthorCheck({ ...f, key: copy.key }, true, project);
      turn.busy = false;
      await settleQueue();
      if (phase === "history") {
        expect((await rotate("intermediate-rotation")).status).toBe(202);
        const middle = f.registry.spawnReceiptForClientAttempt("intermediate-rotation")!;
        expect(middle.queuedPinnedSpawn!.prompt).toContain(notes);
        expect(orchestratorSeatFor(project).active!.intent.historyOrigins?.[0]?.teammateId).toBe("m_member");
        await deliver(middle);
        const store = teamStore(), read = store.member.bind(store);
        const unavailable = spyOn(store, "member").mockImplementation(id => {
          if (id === "m_member") throw new Error("unreadable");
          return read(id);
        });
        try {
          expect((await rotate("successor-rotation")).status).toBe(503);
          expect(f.registry.spawnReceiptForClientAttempt("successor-rotation")).toBeNull();
          expect(orchestratorSeatFor(project).active!.mandate).toContain(notes);
        } finally { unavailable.mockRestore(); }
        loseAccess(mode);
      } else {
        expect(f.journal.operationResult(copy.operation)?.receipt).toMatchObject({ status: "failed", reason: AUTHOR_ACCESS_LOST });
        expect(f.host.ledger.writes).toEqual([]);
      }
      resetOrchestratorSeatStoreForTests();
      const last = await rotate("successor-rotation");
      expect(last.status, JSON.stringify(last.body.error)).toBe(202);
      const successor = f.registry.spawnReceiptForClientAttempt("successor-rotation")!;
      expect(successor.queuedPinnedSpawn!.prompt).not.toContain(notes);
      expect(successor.promptOrigin).toEqual({ kind: "operator" });
      const { operation } = await deliver(successor);
      expect(f.host.ledger.writes.at(-1)?.id).toBe(operation);
    }), false, "claude"), 60000);

for (const legacy of [false, true]) for (const memberFirst of [true, false])
  for (const phase of ["waiting", "booting", "recovered"] as const)
  test.each(["revoke", "narrow"] as const)(`rotation replay ${legacy ? "5b legacy" : "5a current"} member first ${memberFirst} ${phase} %s`, async mode =>
    withTeamAgents(async f => withLaunchOrders(f, async ({ project, seat, deliver }) => {
      const { executeOrchestratorRotation } = await import("@/lib/orchestrator/seatCommand");
      const { mutateOrchestratorSeatStore } = await import("@/lib/orchestrator/seatStore");
      incumbentOrder(f, project);
      const request = { project, clientRequestId: "shared-order", engine: "claude", cwd: f.root };
      const held = await executeOrchestratorRotation({ ...request, handoffNotes: "First order" },
        { ...seat, spawn: async () => ({ status: 409, body: { code: "AUTO_UPDATE_DRAIN" } }) },
        operatorOrder, { workspaceMemberId: memberFirst ? "m_member" : "m_owner" });
      expect(held.body.code).toBe("launch_held_for_update");
      if (legacy) mutateOrchestratorSeatStore(file => {
        const pending = file.pending[project]!;
        file.pending[project] = { ...pending, intent: { ...pending.intent } };
        delete file.pending[project].confirmsDesignation;
        delete file.pending[project].intent.mandateOrigin;
        return { write: true, result: null };
      });
      const next = await executeOrchestratorRotation({ ...request, handoffNotes: "Second order" }, seat, operatorOrder,
        { workspaceMemberId: memberFirst ? "m_owner" : "m_member" });
      expect(next.status, JSON.stringify(next.body.error)).toBe(202);
      const launch = f.registry.spawnReceiptForClientAttempt(request.clientRequestId)!;
      const member = legacy ? !memberFirst : memberFirst;
      expect(launch.queuedPinnedSpawn!.prompt).toContain(legacy ? "Second order" : "First order");
      expect(launch.queuedPinnedSpawn!.prompt).not.toContain(legacy ? "First order" : "Second order");
      expect(launch.promptOrigin?.teammateId).toBe(member ? "m_member" : undefined);
      const turn = busyConversation(f);
      if (phase === "booting") loseAccess(mode);
      const { operation, key } = await deliver(launch);
      if (phase !== "booting") loseAccess(mode);
      if (phase === "recovered") {
        await restartForAuthorCheck({ ...f, key }, true, project);
        expect(JSON.parse(fs.readFileSync(path.join(f.root, "writes.json"), "utf8"))).toEqual(member ? [] : [operation]);
      } else {
        turn.busy = false;
        await settleQueue();
        expect(f.host.ledger.writes.map(row => row.id)).toEqual(member ? [] : [operation]);
      }
      expect(f.journal.operationResult(operation)?.receipt).toMatchObject(member
        ? { status: "failed", reason: AUTHOR_ACCESS_LOST } : { status: "delivered" });
    }), false, "claude"), 60000);

// The web and phone clients share the answer handler. Replay each type of
// admitted input through the journal independently of its transport tests.
for (const phase of ["waiting", "booting", "recovered"] as const)
  test.each(["revoke", "narrow"] as const)(`ordered text at the host boundary, ${phase}: %s`, async mode =>
    withTeamAgents(async (f, agents) => {
      const { delegatusMessageOrigin } = await import("./agentMessageAuthor");
      const { storedTextAuthor } = await import("./messageOrigin");
      const person = personMessageOrigin({ kind: "member", memberId: "m_member" });
      const owner = personMessageOrigin({ kind: "member", memberId: "m_owner" });
      const agent = (conversationId: string) => admitAgentInput<MessageOrigin>(
        id => f.registry.conversation(id as ViewerConversationId), { kind: "agent", conversationId }, null);
      const sender = agent(agents.member);
      const rows: [string, MessageOrigin, "sent" | "lost" | "missing"][] = [
        ["1a-operator", owner, "sent"], ["1b-tick", owner, "sent"], ["1c-owner-agent", agent(agents.owner), "sent"],
        ["1d-member", person, "lost"], ["1e-member-agent", sender, "lost"], ["1f-restart", storedTextAuthor(sender), "lost"],
        ["3a-board", person, "lost"], ["3b-phone", person, "lost"], ["3c-tool", sender, "lost"],
        ["4a-relay", sender, "lost"], ["4b-parallel", deputyDeliveryOrigin({ kind: "operator" }, "m_member"), "lost"],
        ["4c-voice", { ...person, channel: "voice-delegatus" }, "lost"], ["4d-seat-copy", storedTextAuthor(sender), "lost"],
        ["5c-foreign-key", { kind: "operator", teammate: true }, "missing"], ["5d-restart", storedTextAuthor(person), "lost"],
        ["5e-edit", person, "lost"], ["5f-submission", { kind: "operator", teammate: true }, "lost"],
        ["5f-unknown", { kind: "operator", teammate: true }, "missing"],
        ["5f-legacy", storedTextAuthor(), "sent"],
        ["5f-pipeline", { kind: "agent", role: "pipeline", teammate: true }, "missing"],
        ["5f-unknown-agent", { kind: "agent", conversationId: agents.member, teammate: true }, "missing"], ["5f-workspace", storedTextAuthor(undefined, "m_member"), "lost"],
        ["6a-task", person, "lost"], ["6b-form", person, "lost"], ["6b-prototype", person, "lost"],
        ["6c-telegram", owner, "sent"], ["6d-controller", delegatusMessageOrigin("pipeline"), "sent"],
      ];
      for (const [key, conversationId] of [["5c-foreign-key", "conversation_other"], ["5f-submission", f.conversation.id]]) {
        teamStore().recordMessageAuthor({ clientMessageId: "submission-" + key, memberId: "m_member",
          conversationId, at: "2026-01-02T00:00:00.000Z", textDigest: null });
      }
      const turn = busyConversation(f);
      const bind = () => bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, ...quiet });
      if (phase === "booting") loseAccess(mode);
      await bind();
      for (const [key, origin] of rows) queueWords(f, key, origin);
      if (phase !== "booting") await settleQueue();
      expect(f.host.ledger.writes).toEqual([]);
      teamStore().admitConversationMember(agents.member, "m_owner");
      teamStore().admitConversationMember(agents.owner, "m_member");
      if (phase !== "booting") loseAccess(mode);
      if (phase === "recovered") await restartForAuthorCheck(f, true);
      else {
        turn.busy = false;
        await settleQueue();
      }
      for (const [key, , expected] of rows) {
        const receipt = f.journal.operationResult(key)!.receipt;
        if (expected === "sent") expect(["turn-started", "delivered"], key).toContain(receipt.status);
        else expect(receipt, key).toMatchObject({ status: "failed", reason: expected === "lost" ? AUTHOR_ACCESS_LOST : AUTHOR_NOT_FOUND });
      }
      const writes = phase === "recovered" ? JSON.parse(fs.readFileSync(path.join(f.root, "writes.json"), "utf8"))
        : f.host.ledger.writes.map(row => row.id);
      // Human sends precede agent sends. FIFO applies within each priority.
      expect(writes).toEqual(["1a-operator", "1b-tick", "5f-legacy", "6c-telegram", "1c-owner-agent", "6d-controller"]);
    }, false, "claude"), 60000);
