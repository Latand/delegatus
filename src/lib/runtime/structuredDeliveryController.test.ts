import { bindVoiceSession, releaseVoiceSession } from "./voiceViewBinding";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import type { HostState, ViewerMcpObservation, QueueEntry, DeliveryReceipt } from "./engineHost";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import { statePath } from "@/lib/configDir";
import path from "node:path";

import { expect, setSystemTime, spyOn, test } from "bun:test";

import { claudeAccountsRoot, sharedClaudeProjectsRoot } from "@/lib/accounts/claude";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry, normalizeRegistry, type AgentRegistryEntry } from "@/lib/agent/registry";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { readAgentProjection, subjectId } from "@/lib/agentState/store";
import { AgentStateService } from "@/lib/agentState/service";
import { conversationDeliverabilityFromRecord } from "@/lib/conversation/deliverability";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { procBackend } from "@/lib/proc";
import { registryLockHolder } from "@/lib/agent/registryLockHolderFixture";
import { failHeldSwitch, migrationDeliveryFixture } from "@/test-helpers/migrationDelivery";
import { STOPPED_MIGRATION_DELIVERY_REASON } from "@/lib/accounts/migration/intentLiveness";
import { FileClaudeDeliveryLedger } from "./claudeStreamBrokerHost";
import { deliveryDedupToken } from "./deliveryDedup";
import { structuredContent } from "./structuredContent";
import { UnixRuntimeHostClient, type RuntimeHostClient } from "./client";
import { SEND_UNSETTLEABLE_REASON, sendReceiptFor } from "./sendSettlement";
import {
  structuredDeliveryMcpObservation,
  bindStructuredDeliveryQueue,
  completeStructuredDeliveryQueueStartup,
  reconcileOlderFailedDeliveries,
  structuredDeliveryHeapCounts,
  releaseIdleStructuredHostEventWindows,
  publishStructuredHostProjection,
  publishStructuredDeliveryHost,
  terminateStructuredDeliveryHost,
  settleKilledStructuredSpawnReceipts,
} from "./structuredDeliveryController";

for (const kind of ["interrupt", "answer"] as const) test.each([
  "missing observation", "previous generation", "unknown process", "current closed turn",
] as const)(
  `${kind} without an adapter needs current central evidence and opens no transcript (%s)`,
  async evidence => {
    const now = Date.parse("2026-11-20T12:00:00.000Z");
    setSystemTime(new Date(now));
    const f = migrationDeliveryFixture();
    const observedAt = new Date(now).toISOString();
    const turnId = "turn-inherited";
    const attentionId = "permission-one";
    const pid = 2_000_000_000;
    const pidAlive = procBackend.pidAlive.bind(procBackend);
    const alive = spyOn(procBackend, "pidAlive").mockImplementation(p => p === pid ? false : pidAlive(p));
    const reconcile = async (entry: AgentRegistryEntry, status: "dead" | "unverified") => {
      const service = new AgentStateService({ registry: f.registry, now: () => now, owns: () => true,
        process: () => status, memory: () => null, release: "fixture", publish: async () => false });
      try {
        await service.reconcile(entry);
        return readAgentProjection(f.registry, subjectId(entry))?.facts;
      } finally { service.stop(); }
    };
    try {
      const original = f.registry.hostEntry(f.key)!;
      const closed = evidence === "current closed turn";
      const records = [
        { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
        { type: "response_item", payload: { type: "function_call", call_id: "call-inherited" } },
        ...(closed ? [{ type: "event_msg", payload: { type: "task_complete", turn_id: turnId } }] : []),
      ].map((record, index) => JSON.stringify({ ...record, timestamp: new Date(now - 180_000 + index * 1000).toISOString() })).join("\n") + "\n";
      fs.writeFileSync(original.artifactPath, records);
      if (!closed) f.registry.reconcileConversations([{ engine: "codex", path: original.artifactPath, accountId: original.accountId,
        launchProfile: f.conversation.generations.at(-1)!.launchProfile,
        turn: { state: "busy", source: "lifecycle", terminalAt: null }, observedAt }]);
      f.registry.upsert({ ...original, status: "live", structuredHost: {
        ...original.structuredHost!, process: { pid, startIdentity: "fixture-host", bootEpoch: "fixture-boot" },
        activeTurnRef: turnId, pendingAttention: [attentionId],
      } });
      let key = f.key;
      let artifactPath = original.artifactPath;
      if (evidence === "previous generation") {
        const predecessor = f.registry.hostEntry(f.key)!;
        expect(await reconcile(predecessor, "dead")).toMatchObject({
          process: { determined: true, value: { status: "dead" } }, turn: { determined: true, value: { state: "open" } },
        });
        key = { engine: "codex", sessionId: "successor-session" };
        artifactPath = path.join(f.root, "successor.jsonl");
        fs.writeFileSync(artifactPath, records);
        f.registry.upsert({ ...predecessor, key, artifactPath });
        f.registry.agentStateWrite(file => {
          const generations = file.conversations[f.conversation.id]!.generations;
          const previous = generations.at(-1)!;
          previous.archivedAt = observedAt;
          generations.push({ ...previous, id: key.sessionId, path: artifactPath, createdAt: observedAt, archivedAt: null });
        });
        expect(f.registry.conversation(f.conversation.id)?.generations.at(-1)?.id).toBe(key.sessionId);
        expect(readAgentProjection(f.registry, subjectId(predecessor))?.facts.process.determined).toBe(true);
      }
      const entry = f.registry.hostEntry(key)!;
      if (closed) {
        expect(await reconcile(entry, "dead")).toMatchObject({
          process: { determined: true, value: { status: "dead" } }, turn: { determined: true, value: { state: "closed" } },
        });
        fs.unlinkSync(artifactPath);
      } else if (evidence === "unknown process") {
        expect(await reconcile(entry, "unverified")).toMatchObject({
          process: { determined: false }, turn: { determined: true, value: { state: "open" } },
        });
      } else {
        expect(readAgentProjection(f.registry, subjectId(entry))).toBeNull();
      }

      const scope = { type: "session" as const, id: f.conversation.id };
      f.journal.append({ scope, kind: "session-status", producer: { kind: "codex-app-server" }, payload: {
        conversationId: f.conversation.id, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "running",
        provenance: "structured", accountId: null, parentConversationId: null, cwd: f.root, artifactPath,
        capabilities: { steer: true, structuredAttention: true }, activeTurnId: turnId,
      } });
      f.journal.append({ scope, kind: "attention", payload: {
        id: attentionId, conversationId: f.conversation.id, kind: "question", state: "open", unowned: false,
        createdAt: observedAt, request: { question: { prompt: "Proceed?" } }, turnId,
      } });
      const operation = { operationId: kind, idempotencyKey: kind, conversationId: f.conversation.id };
      const { receipt } = f.journal.executeOperation(kind === "answer"
        ? { ...operation, kind, attentionId, resolution: { behavior: "allow" } }
        : { ...operation, kind, turnId });
      expect(receipt.status).toBe("pending");
      const effects = () => f.journal.effectBatch(100, [`runtime.${kind}`]);
      const pending = effects();
      expect(pending).toHaveLength(1);

      const withoutTranscriptReads = async (drain: () => Promise<void>) => {
        const opens = spyOn(fs.promises, "open");
        try {
          await drain();
          expect(opens.mock.calls.filter(([target]) => target === artifactPath || target === original.artifactPath)).toHaveLength(0);
        } finally { opens.mockRestore(); }
      };
      await withoutTranscriptReads(async () => {
        await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client,
          watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
        await kickStructuredDeliveryQueue();
      });

      if (!closed) {
        expect(f.journal.operationResult(kind)?.receipt).toEqual(receipt);
        expect(effects()).toEqual(pending);
        expect(await reconcile(f.registry.hostEntry(key)!, "dead")).toMatchObject({
          process: { determined: true, value: { status: "dead" } }, turn: { determined: true, value: { state: "open" } },
        });
        fs.unlinkSync(artifactPath);
        await withoutTranscriptReads(async () => { await kickStructuredDeliveryQueue(); });
      }
      expect(f.journal.operationResult(kind)?.receipt).toMatchObject({
        operationId: kind, status: kind === "answer" ? "failed" : "interrupted",
        reason: `structured host is severed: ${closed ? "the recorded host ended after its turn settled" : "the process owning the open turn ended"}`,
      });
      expect(effects()).toEqual([]);
    } finally {
      setSystemTime();
      alive.mockRestore();
      await f.cleanup();
    }
  },
);

for (const revoked of [false, true]) test(`an addressed startup host retains its dispatch proof when recovery publishes before returning (${revoked})`, async () => {
  const f = migrationDeliveryFixture();
  const operationId = `startup-original-${revoked}`;
  const startup = await import("./startup");
  const { StructuredRecoveryHeldForUpdateError } = await import("./structuredRecovery");
  let current = true;
  const guard = () => { if (!current) throw new StructuredRecoveryHeldForUpdateError("fixture recipient authority changed"); };
  const prepare = spyOn(startup, "prepareStructuredStartupRecipient").mockImplementation(async () => ({
    admissionGuard: guard, authorityGuard: guard, acceptSuccessorClaim: guard,
    refreshForRetry: async () => guard(),
  }));
  let recoveries = 0;
  try {
    f.journal.append({ scope: { type: "session", id: f.conversation.id }, kind: "session-status",
      producer: { kind: "codex-app-server" }, payload: {
        conversationId: f.conversation.id, sessionKey: f.key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
        provenance: "structured", accountId: null, parentConversationId: null, cwd: f.root,
        artifactPath: f.conversation.generations.at(-1)!.path, capabilities: { steer: true, structuredAttention: true }, activeTurnId: null,
      } });
    await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, deferStartupWork: true,
      watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0,
      recover: async () => {
        recoveries++;
        await publishStructuredDeliveryHost({ key: f.key, host: f.host });
        if (revoked) { current = false; guard(); }
        return { target: null, path: f.conversation.generations.at(-1)!.path, conversationId: f.conversation.id,
          spawned: true, admissionGuard: guard };
      },
    });
    f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
      conversationId: f.conversation.id, text: "original addressed operation", policy: "queue" });
    await kickStructuredDeliveryQueue();
    await kickStructuredDeliveryQueue();
    expect(recoveries).toBe(1);
    expect(prepare.mock.calls[0]?.[3]).toBe(operationId);
    expect(f.host.ledger.writes).toHaveLength(revoked ? 0 : 1);
    expect(f.journal.operationResult(operationId)?.receipt.status).toBe(revoked ? "queued" : "delivered");
  } finally { prepare.mockRestore(); await f.cleanup(); }
});

test("a conversation whose own host is adopted answers while global startup adoption is still pending", async () => {
  const f = migrationDeliveryFixture();
  const startup = await import("./startup");
  const prepare = spyOn(startup, "prepareStructuredStartupRecipient");
  let recoveries = 0;
  try {
    f.journal.append({ scope: { type: "session", id: f.conversation.id }, kind: "session-status",
      producer: { kind: "codex-app-server" }, payload: {
        conversationId: f.conversation.id, sessionKey: f.key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
        provenance: "structured", accountId: null, parentConversationId: null, cwd: f.root,
        artifactPath: f.conversation.generations.at(-1)!.path, capabilities: { steer: true, structuredAttention: true }, activeTurnId: null,
      } });
    // Startup binds the controller first and seats hosts one by one; the
    // global pass has not completed when this host is adopted.
    await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, deferStartupWork: true,
      watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0,
      recover: async () => { recoveries++; return null; },
    });
    await publishStructuredDeliveryHost({ key: f.key, host: f.host });
    f.journal.executeOperation({ kind: "send", operationId: "own-host-send", idempotencyKey: "own-host-send",
      conversationId: f.conversation.id, text: "answered before startup finishes", policy: "queue" });
    await kickStructuredDeliveryQueue();
    await kickStructuredDeliveryQueue();
    expect(f.journal.operationResult("own-host-send")?.receipt.status).toBe("delivered");
    expect(f.host.ledger.writes).toHaveLength(1);
    // Its own adopted host answered: no startup recovery or recipient
    // preparation stood between the message and the host.
    expect(recoveries).toBe(0);
    expect(prepare).not.toHaveBeenCalled();
  } finally { prepare.mockRestore(); await f.cleanup(); }
});

for (const outcome of ["renew", "ready", "stopped", "connection", "postclaim", "settlement", "preparation"]) test(`a queued send behind a refused startup proof waits for ${outcome}`, async () => {
  const status = await import("./startupStatus");
  const renewable = outcome === "renew";
  status.markStructuredHostStartupRetryStarted();
  const f = migrationDeliveryFixture();
  const operationId = `startup-stalled-${outcome}`;
  const startup = await import("./startup");
  const { StructuredRecoveryHeldForUpdateError } = await import("./structuredRecovery");
  const { STARTUP_RECIPIENT_REFUSAL_BOUND_MS, STARTUP_RECIPIENT_RENEW_INTERVAL_MS, STARTUP_RECIPIENT_UNAVAILABLE } =
    await import("./structuredDeliveryController");
  let clock = Date.parse("2026-12-15T16:59:16.000Z");
  let current = true;
  let refusals = 0;
  const guard = () => {
    if (!current) {
      refusals++;
      throw new StructuredRecoveryHeldForUpdateError("fixture recipient authority changed");
    }
  };
  const refreshes: ({ force?: boolean } | undefined)[] = [];
  const prepare = spyOn(startup, "prepareStructuredStartupRecipient").mockImplementation(async () => ({
    admissionGuard: guard, authorityGuard: guard, acceptSuccessorClaim: guard,
    // The fixture's startup pass never advances: only a forced renewal can
    // read fresh authority, and only the renewable case finds it restored.
    refreshForRetry: async (options?: { force?: boolean }) => {
      refreshes.push(options);
      if (options?.force && renewable) current = true;
    },
  }));
  const { DeliveryProgressStore } = await import("./deliveryProgress");
  const progressPath = path.join(f.root, "startup-progress.sqlite");
  let progress = new DeliveryProgressStore(progressPath);
  if (outcome === "preparation") prepare.mockImplementation(async () => {
    refusals++;
    throw new StructuredRecoveryHeldForUpdateError("startup preparation unavailable");
  });
  const late = outcome === "connection" || outcome === "postclaim";
  const transition = f.client.transitionOperation.bind(f.client);
  let interrupted = false;
  f.client.transitionOperation = async (id, state, details, options) => {
    if (late && id === operationId && state === "delivering") {
      await Promise.resolve();
      if (outcome === "connection") current = false;
      options?.authorizeBeforeWrite?.();
      const result = await transition(id, state, details, options);
      current = false;
      return result;
    }
    if (outcome === "postclaim" && id === operationId && state === "queued" && !current) {
      interrupted = true;
      throw new Error("journal disconnected before requeue");
    }
    return transition(id, state, details, options);
  };
  const transitions = spyOn(f.journal, "transitionOperation");
  try {
    f.journal.append({ scope: { type: "session", id: f.conversation.id }, kind: "session-status",
      producer: { kind: "codex-app-server" }, payload: {
        conversationId: f.conversation.id, sessionKey: f.key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
        provenance: "structured", accountId: null, parentConversationId: null, cwd: f.root,
        artifactPath: f.conversation.generations.at(-1)!.path, capabilities: { steer: true, structuredAttention: true }, activeTurnId: null,
      } });
    await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, progress, deferStartupWork: true,
      watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0, now: () => clock,
      recover: async () => {
        await publishStructuredDeliveryHost({ key: f.key, host: f.host });
        // Startup authority moves after the proof was taken (a host adopted,
        // a membership revised) and the pass that took it never ends.
        current = late;
        return { target: null, path: f.conversation.generations.at(-1)!.path, conversationId: f.conversation.id,
          spawned: true, admissionGuard: guard };
      },
    });
    const origin = outcome === "settlement" || outcome === "preparation" ? { kind: "agent" as const } : undefined;
    const held = origin && f.registry.holdDelivery(f.conversation.id, "queued across the deploy", operationId, "text", [], null,
      { operationId, kind: "send", policy: "queue", turnId: null, origin });
    if (held) f.registry.beginDeliveryAttempt(held.id, held.generationId!);
    f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
      conversationId: f.conversation.id, text: "queued across the deploy", policy: "queue", origin });
    if (late) {
      try { await kickStructuredDeliveryQueue(); } catch (error) { if (!interrupted) throw error; }
      expect(refusals).toBeGreaterThan(0);
      expect(f.host.ledger.writes).toHaveLength(0);
      expect(interrupted).toBe(outcome === "postclaim");
      expect(transitions.mock.calls.filter(([id, state]) => id === operationId && state === "delivering"))
        .toHaveLength(interrupted ? 1 : 0);
      await bindStructuredDeliveryQueue([], { registry: f.registry, client: null });
      progress.close();
      progress = new DeliveryProgressStore(progressPath);
      if (interrupted) {
        const { revision } = f.journal.operationResult(operationId)!.receipt;
        expect(progress.get(operationId)?.startupRefusal?.revision).toBe(revision);
        expect(() => f.journal.transitionOperation(operationId, "queued", {}, { fromRevision: revision - 1 }))
          .toThrow("runtime operation moved");
      }
      f.client.transitionOperation = transition;
      const entry = f.registry.hostEntry(f.key)!;
      f.registry.upsert({ ...entry, claimEpoch: 2, structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 2 } });
      await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client, progress,
        watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
      await kickStructuredDeliveryQueue();
      await kickStructuredDeliveryQueue();
      expect(f.journal.operationResult(operationId)?.receipt.status).toBe("delivered");
      expect(f.host.ledger.writes.map(write => write.id)).toEqual([operationId]);
      return;
    }
    await kickStructuredDeliveryQueue();
    if (outcome === "preparation") expect(progress.get(operationId)?.startupHeld).toBeTrue();
    await kickStructuredDeliveryQueue();
    expect(refusals).toBeGreaterThan(0);
    expect(f.journal.operationResult(operationId)?.receipt.status).toBe("queued");
    expect(f.host.ledger.writes).toHaveLength(0);

    const delivering = () => transitions.mock.calls.filter(([id, state]) => id === operationId && state === "delivering");
    if (held) {
      const { resolveSendReceipt, settleDueSends, sendSettlementDue } = await import("./sendSettlement");
      const ports = { progress, registry: f.registry, client: f.client, now: () => Date.parse(held.createdAt) + 1_201_000 };
      for (let cycle = 1; cycle <= 2; cycle++) {
        status.markStructuredHostStartupFailed("timeout", { hostKey: null, deadline: "timeout", nextRetryAt: new Date(clock + 5000).toISOString() });
        await kickStructuredDeliveryQueue();
        clock += 300_000;
      }
      if (outcome === "preparation") {
        await bindStructuredDeliveryQueue([], { registry: f.registry, client: null });
        progress.close();
        ports.progress = progress = new DeliveryProgressStore(progressPath);
        expect(progress.get(operationId)?.startupHeld).toBeTrue();
      }
      await settleDueSends(ports);
      expect(f.journal.operationResult(operationId)?.receipt.status).toBe("queued");
      expect(sendSettlementDue(operationId, ports)).toBeFalse();
      expect((await resolveSendReceipt(operationId, ports))?.state).not.toBe("failed");
      expect(delivering()).toHaveLength(0);
      if (outcome === "preparation") {
        await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, progress,
          deferStartupWork: true, watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
      }
      await completeStructuredDeliveryQueueStartup(outcome === "preparation" ? [{ key: f.key, host: f.host }] : []);
      await kickStructuredDeliveryQueue();
      expect(f.journal.operationResult(operationId)?.receipt.status).toBe("delivered");
      expect(f.host.ledger.writes.map(write => write.id)).toEqual([operationId]);
      return;
    }
    expect(delivering()).toHaveLength(0);
    const queued = f.journal.operationResult(operationId)?.receipt;
    // Within one interval of the refusal only a new startup attempt renews it.
    clock += STARTUP_RECIPIENT_RENEW_INTERVAL_MS - 1;
    await kickStructuredDeliveryQueue();
    expect(refreshes.length).toBeGreaterThan(0);
    expect(refreshes.every(options => options?.force === false)).toBe(true);
    expect(f.journal.operationResult(operationId)?.receipt.status).toBe("queued");
    expect(f.host.ledger.writes).toHaveLength(0);

    clock += 1;
    await kickStructuredDeliveryQueue();
    expect(refreshes.at(-1)).toEqual({ force: true });
    if (renewable) {
      expect(f.journal.operationResult(operationId)?.receipt.status).toBe("delivered");
      await kickStructuredDeliveryQueue();
      expect(f.host.ledger.writes.map(write => write.id)).toEqual([operationId]);
      return;
    }
    expect(f.journal.operationResult(operationId)?.receipt.status).toBe("queued");
    const forced = refreshes.filter(options => options?.force).length;
    await kickStructuredDeliveryQueue();
    expect(refreshes.filter(options => options?.force).length).toBe(forced);

    // One millisecond short of the bound the send is still owed.
    clock = Date.parse("2026-12-15T16:59:16.000Z") + STARTUP_RECIPIENT_REFUSAL_BOUND_MS - 1;
    await kickStructuredDeliveryQueue();
    expect(refreshes.filter(options => options?.force).length).toBe(forced + 1);
    expect(f.journal.operationResult(operationId)?.receipt.status).toBe("queued");

    clock += 1;
    status.markStructuredHostStartupFailed("timeout", { hostKey: null, deadline: "timeout", nextRetryAt: new Date(clock + 5000).toISOString() });
    await kickStructuredDeliveryQueue();
    expect(f.journal.operationResult(operationId)?.receipt).toEqual(queued);
    expect(delivering()).toHaveLength(0);
    if (outcome === "ready") {
      // Other launches keep changing the journal after the refusal bound.
      // No drain may add a delivering/queued pair for the idle recipient.
      for (let tick = 0; tick < 6; tick++) {
        clock += 200;
        const id = `traffic-${tick}`;
        const revision = () => f.journal.startupSessionEvidence([]).effectsVersion;
        const before = revision();
        f.journal.executeOperation({ kind: "spawn", operationId: id, idempotencyKey: id,
          conversationId: `conversation_traffic_${tick}`, cwd: f.root, engine: "codex",
          ["prompt"]: id, accountId: null, parentConversationId: null });
        f.journal.transitionOperation(id, "failed", { reason: "fixture settled" });
        const moved = revision();
        expect(moved).not.toBe(before);
        await kickStructuredDeliveryQueue();
        expect(revision()).toBe(moved);
        expect(f.journal.operationResult(operationId)?.receipt).toEqual(queued);
        expect(delivering()).toHaveLength(0);
      }
      await completeStructuredDeliveryQueueStartup([]);
      await kickStructuredDeliveryQueue();
      expect(f.journal.operationResult(operationId)?.receipt.status).toBe("delivered");
      expect(delivering()).toHaveLength(1);
      expect(f.host.ledger.writes.map(write => write.id)).toEqual([operationId]);
      return;
    }
    status.markStructuredHostStartupFailed("terminal");
    await kickStructuredDeliveryQueue();
    expect(delivering()).toHaveLength(0);
    expect(f.journal.operationResult(operationId)?.receipt).toMatchObject({
      status: "failed", reason: STARTUP_RECIPIENT_UNAVAILABLE, operationId, conversationId: f.conversation.id,
    });
    expect(f.host.ledger.writes).toHaveLength(0);

    // A resend gets a window of its own, and is delivered once authority returns.
    f.journal.executeOperation({ kind: "send", operationId: `${operationId}-resend`, idempotencyKey: `${operationId}-resend`,
      conversationId: f.conversation.id, text: "queued across the deploy", policy: "queue" });
    await kickStructuredDeliveryQueue();
    expect(f.journal.operationResult(`${operationId}-resend`)?.receipt.status).toBe("queued");
    current = true;
    await kickStructuredDeliveryQueue();
    expect(f.journal.operationResult(`${operationId}-resend`)?.receipt.status).toBe("delivered");
    expect(f.journal.operationResult(operationId)?.receipt.status).toBe("failed");
    expect(f.host.ledger.writes.map(write => write.id)).toEqual([`${operationId}-resend`]);
  } finally { status.markStructuredHostStartupReady(); transitions.mockRestore(); prepare.mockRestore(); await f.cleanup(); progress.close(); }
});

for (const qualified of [false, true]) test(`${qualified ? "qualified" : "unqualified"} termination preserves a replacement host claimed during writer admission`, async () => {
  const f = migrationDeliveryFixture();
  const registeredHost = qualified ? Object.assign(f.host, { releaseIfOwned: async () => true }) : f.host;
  const holder = registryLockHolder(path.join(f.root, "registry.sqlite"));
  const originalWithWriter = SqliteAgentRegistryStore.prototype.withWriter;
  let observedWait!: () => void;
  const waiting = new Promise<void>(resolve => { observedWait = resolve; });
  const withWriter = spyOn(SqliteAgentRegistryStore.prototype, "withWriter").mockImplementation((async function (
    this: SqliteAgentRegistryStore, ...args: Parameters<SqliteAgentRegistryStore["withWriter"]>
  ) {
    if (this.filename === holder.sqliteFilename) observedWait();
    return originalWithWriter.apply(this, args);
  }) as typeof originalWithWriter);
  const originalDeliveryWrite = f.registry.deliveryWriteOrBusy.bind(f.registry);
  let replacementPublished = false;
  const admission = spyOn(f.registry, "deliveryWriteOrBusy").mockImplementation(async (correlation, write) => {
    if (correlation.label !== "registry.terminateStructuredHost") return originalDeliveryWrite(correlation, write);
    return originalDeliveryWrite(correlation, () => {
      const current = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
      f.registry.upsert({ ...current, status: "live", claimEpoch: 2, claimOwner: "replacement-owner",
        structuredHost: { ...current.structuredHost!, endpoint: "replacement", writerClaimEpoch: 2 } });
      replacementPublished = true;
      return write();
    });
  });
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: registeredHost }], { registry: f.registry, client: f.client,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
    expect(structuredDeliveryHeapCounts()).toMatchObject({ hosts: 1, registrations: 1 });
    await holder.hold();
    const termination = terminateStructuredDeliveryHost(f.key, qualified ? { pid: process.pid + 100_000, startIdentity: "expected-old-host" } : undefined);
    await waiting;
    await holder.release();
    expect(await termination).toBe(true);
    expect(replacementPublished).toBe(true);
    expect(f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]).toMatchObject({
      status: "live", claimEpoch: 2, claimOwner: "replacement-owner",
      structuredHost: { endpoint: "replacement", writerClaimEpoch: 2 },
    });
  } finally {
    admission.mockRestore();
    withWriter.mockRestore();
    await holder.close();
    await f.cleanup();
  }
});

test("unqualified termination still retires its captured host row", async () => {
  const f = migrationDeliveryFixture();
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
    expect(await terminateStructuredDeliveryHost(f.key)).toBe(true);
    expect(f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]).toMatchObject({
      status: "dead", claimOwner: null, structuredHost: null,
    });
  } finally { await f.cleanup(); }
});

test("parked refusal cleanup preserves a successor launch staged after original-row retirement", async () => {
  const conversationId = "conversation-resume-successor";
  const key = { engine: "codex" as const, sessionId: "session-resumed" };
  type Receipt = {
    launchId: string;
    transport: "structured";
    conversationId: string;
    key: typeof key;
    state: "starting" | "failed";
    error: string | null;
  };
  const original: Receipt = { launchId: "original-launch", transport: "structured", conversationId, key,
    state: "starting", error: null };
  const successor: Receipt = { launchId: "successor-launch", transport: "structured", conversationId, key,
    state: "starting", error: null };
  const snapshot = {
    receipts: { "original-launch": original, "successor-launch": successor },
    heldDeliveries: { "successor-delivery": { conversationId, state: "held", launchId: "successor-launch" } },
    entries: { "codex:session-resumed": { key, status: "idle", structuredHostOperationId: "successor-launch" } },
  };
  const failed: string[] = [];
  const transitioned: string[] = [];
  const registry = {
    readOnlySnapshot: () => snapshot,
    failStructuredSpawnOffLoop: async (launchId: string, reason: string) => {
      failed.push(launchId);
      const receipt = snapshot.receipts[launchId as keyof typeof snapshot.receipts];
      receipt.state = "failed";
      receipt.error = reason;
      return { receipt };
    },
  } as unknown as AgentRegistry;
  const client = {
    operationStatus: async (launchId: string) => ({ receipt: { status: "queued", operationId: launchId } }),
    transitionOperation: async (launchId: string) => { transitioned.push(launchId); },
  } as unknown as RuntimeHostClient;

  // The original row has retired; the resume successor was admitted before
  // receipt cleanup reached this conversation/session pair.
  await settleKilledStructuredSpawnReceipts(registry, client, conversationId, key,
    "structured launch host was intentionally terminated", "original-launch");

  expect(failed).toEqual(["original-launch"]);
  expect(transitioned).toEqual(["original-launch"]);
  expect(successor).toMatchObject({ state: "starting", error: null });
  expect(snapshot.heldDeliveries["successor-delivery"]).toMatchObject({ state: "held", launchId: "successor-launch" });
  expect(snapshot.entries["codex:session-resumed"]).toMatchObject({ status: "idle", structuredHostOperationId: "successor-launch" });
});

test("accepted native release evidence survives a registry writer failure", async () => {
  const f = migrationDeliveryFixture();
  let accepted = 0;
  const releaseIfOwned = async (_expected: { pid: number; startIdentity: string }, authorize?: () => Promise<{ status: 403 | 409; error: string } | null>) => {
    expect(await authorize?.()).toBeNull();
    return true;
  };
  const host = Object.assign(f.host, { releaseIfOwned });
  const admission = spyOn(f.registry, "deliveryWriteOrBusy").mockImplementation(async (correlation) => {
    if (correlation.label === "registry.terminateStructuredHost") throw new Error("registry writer admission timed out after release");
    throw new Error(`unexpected writer: ${correlation.label}`);
  });
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host }], { registry: f.registry, client: f.client,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
    await expect(terminateStructuredDeliveryHost(f.key,
      { pid: process.pid + 100_000, startIdentity: "expected-old-host" }, async () => null,
      () => { accepted++; })).rejects.toThrow("registry writer admission timed out after release");
    expect(accepted).toBe(1);
  } finally {
    admission.mockRestore();
    await f.cleanup();
  }
});

test.each(["success", "retry", "new writer"] as const)("host publication preserves transitions during cursor bursts (%s)", async scenario => {
  const f = migrationDeliveryFixture();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const attempts: string[] = [];
  const append = f.client.append.bind(f.client);
  f.client.append = async event => {
    if (event.kind === "session-status" && event.payload.activeTurnId) {
      attempts.push(event.producer!.eventKey!);
      if (attempts.length === 1) {
        started.resolve();
        await resume.promise;
      }
      if (scenario !== "success" && attempts.length <= 2) throw new Error("append unavailable");
    }
    return append(event);
  };
  let notify!: (state: HostState) => void;
  const host = Object.assign(f.host, { onStateChange(listener: typeof notify) {
    notify = listener;
    return () => {};
  } });
  const snapshots = spyOn(f.registry, "readOnlySnapshot");
  try {
    await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, deferStartupWork: true,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
    snapshots.mockClear();
    const detach = await publishStructuredDeliveryHost({ key: f.key, host });
    const initial = await host.health();
    notify({ ...initial, eventCursor: 1 });
    expect(structuredDeliveryHeapCounts().pendingPublishChains).toBe(0);
    const send = (eventCursor: number, activeTurnRef: string) =>
      notify({ ...initial, eventCursor, status: "active", activeTurnRef });
    send(2, "first");
    await started.promise;
    send(3, "first");
    send(4, "first");
    send(5, "second");
    send(6, "second");
    send(7, "first");
    expect(structuredDeliveryHeapCounts().pendingPublishChains).toBe(1);
    if (scenario === "new writer") {
      const current = f.registry.hostEntry(f.key)!;
      f.registry.upsert({ ...current, claimEpoch: 2, claimOwner: "replacement",
        structuredHost: { ...current.structuredHost!, writerClaimEpoch: 2 } });
    }
    resume.resolve();
    await waitForHistory(() => structuredDeliveryHeapCounts().pendingPublishChains === 0);
    const prefix = `structured-host:codex:${f.key.sessionId}:1:`;
    const expected = scenario === "new writer" ? [2] : scenario === "retry" ? [2, 3, 4, 5, 7] : [2, 5, 7];
    expect(attempts).toEqual(expected.map(cursor => `${prefix}${cursor}:active:${cursor === 5 ? "second" : "first"}:`));
    await detach();
    expect(snapshots).not.toHaveBeenCalled();
  } finally { resume.resolve(); snapshots.mockRestore(); await f.cleanup(); }
});

test("structured host projection publishes a files revision for connected viewers", async () => {
  let filesRevision = 14;
  const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const client = {
    append: async (event: { kind: string; payload: Record<string, unknown> }) => {
      events.push(event);
      if (event.kind === "files.revision") filesRevision = Number(event.payload.filesRevision);
    },
    snapshot: async () => ({ filesRevision }),
  } as unknown as RuntimeHostClient;

  await publishStructuredHostProjection(client, {
    scope: { type: "session", id: "conversation-one" },
    kind: "session-status",
    producer: { kind: "claude-broker" },
    payload: {
      conversationId: "conversation-one",
      host: "dead",
      hostKind: "unhosted",
      turn: "idle",
    },
  });

  expect(events.map((event) => event.kind)).toEqual(["session-status", "files.revision"]);
  expect(events[1]?.payload).toEqual({ filesRevision: 15 });
});

test("startup adoption repairs a stale completed structured launch before draining delivery", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-1583-controller-"));
  const sessionId = crypto.randomUUID();
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const profile = emptyLaunchProfile({ cwd: directory, title: "Issue 1583 controller fixture" });
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd: directory,
    accountId: "default",
    transport: "structured",
    expectedArtifactPath: artifactPath,
    launchProfile: profile,
  });
  if (begun.kind !== "created") throw new Error("expected a structured launch receipt");
  const owner = captureProcessIdentity(process.pid);
  const key = { engine: "codex" as const, sessionId };
  const entry = {
    key,
    artifactPath,
    cwd: directory,
    accountId: "default",
    launchProfile: profile,
    status: "idle" as const,
    host: null,
    structuredHost: {
      kind: "codex-app-server" as const,
      endpoint: "stdio:issue-1583-controller",
      process: owner,
      eventCursor: 1,
      protocolVersion: "v2",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: `structured-host:${JSON.stringify(owner)}`,
    pendingAction: "spawn" as const,
    structuredHostOperationId: begun.receipt.launchId,
  };
  if (registry.stageStructuredSpawn(begun.receipt.launchId, entry).kind !== "settled") {
    throw new Error("expected structured launch staging to settle");
  }
  const evidence = {
    key: entry.key,
    artifactPath: entry.artifactPath,
    cwd: entry.cwd,
    accountId: entry.accountId,
    launchProfile: entry.launchProfile,
    status: entry.status,
    host: entry.host,
    structuredHost: {
      ...entry.structuredHost,
      endpoint: "runtime:reconciled",
      process: null,
      writerClaimEpoch: 0,
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  };
  const recovered = registry.recoverStructuredSpawnFromEvidence(begun.receipt.launchId, {
    ...evidence,
  });
  if (recovered.kind !== "settled") throw new Error("expected structured launch recovery to settle");
  const legacyEntry = { ...recovered.entry };
  delete legacyEntry.structuredHostOperationId;
  registry.upsert({ ...legacyEntry, pendingAction: "spawn" });

  expect(await conversationDeliverabilityFromRecord(registry.snapshot(), {
    conversationId: begun.receipt.conversationId,
  })).toMatchObject({ condition: "synchronizing", deliverable: false });

  await bindStructuredDeliveryQueue([], { registry, client: null });
  expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]?.pendingAction).toBe("spawn");

  const client = {
    snapshot: async () => ({ filesRevision: 0, sessions: [] }),
    append: async () => {},
    effectBatch: async () => [],
    operationStatus: async () => null,
    transitionOperation: async () => { throw new Error("unexpected operation transition"); },
  } as unknown as RuntimeHostClient;
  try {
    await bindStructuredDeliveryQueue([], { registry, client });
    expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]?.pendingAction).toBeNull();
    expect(await conversationDeliverabilityFromRecord(registry.snapshot(), {
      conversationId: begun.receipt.conversationId,
    })).toMatchObject({ condition: "deliverable", deliverable: true });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
  }
});


test("an unpublished staged host stays out of delivery resolution and is released on demotion", async () => {
  const { retainUnpublishedStructuredLaunchHost, releaseStructuredDeliveryHostsForDemotion, hasStructuredDeliveryHost } = await import("./structuredDeliveryController");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-unpublished-release-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const key = { engine: "codex" as const, sessionId: crypto.randomUUID() };
  let released = 0;
  const host = { health: async () => ({ status: "idle" }) } as unknown as import("./structuredDeliveryController").StructuredDeliveryHost["host"];
  const forget = retainUnpublishedStructuredLaunchHost({ key, host, registry, release: async () => { released++; } });
  try {
    expect(hasStructuredDeliveryHost(key)).toBe(false);
    await releaseStructuredDeliveryHostsForDemotion();
    await releaseStructuredDeliveryHostsForDemotion();
    expect(released).toBe(1);
    expect(hasStructuredDeliveryHost(key)).toBe(false);
  } finally {
    forget();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test("concurrent unpublished releases run once while runtime projection is unavailable", async () => {
  const { retainUnpublishedStructuredLaunchHost, releaseStructuredDeliveryHost } = await import("./structuredDeliveryController");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-unpublished-outage-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const key = { engine: "codex" as const, sessionId: crypto.randomUUID() };
  const owner = captureProcessIdentity(process.pid);
  const begun = registry.beginSpawnRequest({ engine: "codex", cwd: directory, transport: "structured", accountId: "test", launchProfile: emptyLaunchProfile({ cwd: directory, title: "Recover staged publication" }) });
  if (begun.kind !== "created") throw new Error("fixture reservation failed");
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key, artifactPath: path.join(directory, "session.jsonl"), cwd: directory, accountId: "test",
    status: "idle", host: null, claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(owner)}`, pendingAction: "spawn",
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:pending", process: owner, eventCursor: 0,
      protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
  });
  const client = {
    snapshot: async () => { throw new Error("runtime host request timed out"); },
    append: async () => { throw new Error("runtime host request timed out"); },
  } as unknown as RuntimeHostClient;
  await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });
  let released = 0;
  let resolve!: () => void;
  const blocked = new Promise<void>((done) => { resolve = done; });
  const host = { health: async () => ({ status: "idle" }) } as unknown as import("./structuredDeliveryController").StructuredDeliveryHost["host"];
  const forget = retainUnpublishedStructuredLaunchHost({ key, host, registry, release: async () => { released++; await blocked; } });
  try {
    const first = releaseStructuredDeliveryHost(key);
    const second = releaseStructuredDeliveryHost(key);
    await Promise.resolve();
    expect(released).toBe(1);
    resolve();
    expect(await Promise.all([first, second])).toEqual([true, true]);
  } finally {
    resolve();
    forget();
    await bindStructuredDeliveryQueue([]);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test("seat inbox echo stamps every member once with its own ingress and excludes history", async () => {
  const subject = await import("./structuredDeliveryController");
  expect(subject.observeDeliveryEcho).toBeFunction();
  const records = new Map(["one", "two", "foreign"].map((id, i) => [id, { conversationId: id === "foreign" ? "other" : "seat", ingressAt: `2026-10-17T06:00:0${i}.000Z`, engineEchoAt: null as string | null }]));
  let writes = 0;
  const progress = { get: (id: string) => records.get(id), timing: (id: string, values: { engineEchoAt: string }) => {
    const record = records.get(id)!;
    if (!record.engineEchoAt) { record.engineEchoAt = values.engineEchoAt; writes++; }
  } };
  const echo = { operationId: "inbox_batch", memberOperationIds: ["one", "two", "foreign"], at: "2026-10-17T06:01:00.000Z" };
  subject.observeDeliveryEcho(progress, "seat", echo, false);
  expect(writes).toBe(0);
  subject.observeDeliveryEcho(progress, "seat", echo);
  subject.observeDeliveryEcho(progress, "seat", echo);
  expect(writes).toBe(2);
  expect(records.get("one")!.engineEchoAt).toBe(echo.at);
  expect(records.get("two")!.ingressAt).toBe("2026-10-17T06:00:01.000Z");
  expect(records.get("foreign")!.engineEchoAt).toBeNull();
  const latency = ["one", "two"].map(id => Date.parse(records.get(id)!.engineEchoAt!) - Date.parse(records.get(id)!.ingressAt));
  expect(latency).toEqual([60000, 59000]);
  subject.observeDeliveryEcho(progress, "seat", { ...echo, at: null });
  expect(writes).toBe(2);
});

const MCP_DENIED: ViewerMcpObservation = { seq: 1, observedAt: "2026-11-06T00:00:00.000Z",
  denied: [{ tool: "get_task", seq: 1 }], unverified: false };

test("live MCP reads fence owner replacement, unreadable state and controller succession", async () => {
  const f = migrationDeliveryFixture();
  let observation: ViewerMcpObservation | undefined;
  let replaceDuringRead = false;
  const host = Object.assign(f.host, { readViewerMcpObservation: () => {
    if (replaceDuringRead) {
      const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
      f.registry.upsert({ ...entry, claimOwner: "replacement-owner" });
    }
    return observation;
  } });
  const bind = () => bindStructuredDeliveryQueue([{ key: f.key, host }], { registry: f.registry, client: f.client,
    watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
  try {
    await bind();
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)).toBeUndefined();
    observation = MCP_DENIED;
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)).toEqual(MCP_DENIED);
    await bind();
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)).toEqual(MCP_DENIED);
    const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
    f.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, viewerMcp: { ...MCP_DENIED, seq: 9 } } });
    observation = { ...MCP_DENIED, seq: 8, denied: [] };
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)?.unverified).toBe(true);
    observation = { ...MCP_DENIED, seq: 10, denied: [] };
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)?.denied).toEqual([]);
    f.registry.upsert(entry);
    observation = undefined;
    replaceDuringRead = true;
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)?.unverified).toBe(true);
    replaceDuringRead = false;
    await bind();
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)?.unverified).toBe(true);
    const read = spyOn(f.registry, "seatTickConversation").mockImplementation(() => { throw new Error("fixture unreadable"); });
    try { expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)?.unverified).toBe(true); }
    finally { read.mockRestore(); }
    await bindStructuredDeliveryQueue([], { client: null });
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)?.unverified).toBe(true);
  } finally { await f.cleanup(); }
});

for (const phase of ["queued", "host-write"] as const) test(`automatic wake retains its key when MCP denial arrives at ${phase}`, async () => {
  const f = migrationDeliveryFixture();
  let observation: ViewerMcpObservation | undefined;
  let refuseAtWrite = phase === "host-write";
  const send = f.host.send.bind(f.host);
  const host = Object.assign(f.host, {
    readViewerMcpObservation: () => observation,
    send: async (entry: QueueEntry, _first?: unknown, authorize?: () => void): Promise<DeliveryReceipt> => {
      await Promise.resolve();
      if (refuseAtWrite) { observation = MCP_DENIED; refuseAtWrite = false; }
      authorize?.();
      return send(entry);
    },
  });
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host }], { registry: f.registry, client: f.client,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
    if (phase === "queued") observation = MCP_DENIED;
    f.journal.executeOperation({ kind: "send", operationId: "mcp-wake", idempotencyKey: "mcp-wake",
      conversationId: f.conversation.id, text: "synthetic wake", policy: "queue", origin: { kind: "agent", role: "seat-tick" } });
    await kickStructuredDeliveryQueue();
    expect(host.ledger.writes).toHaveLength(0);
    expect(f.journal.operationResult("mcp-wake")?.receipt).toMatchObject({ status: "queued", reason: "seat-mcp-unavailable" });
    observation = { ...MCP_DENIED, seq: 2, denied: [] };
    await kickStructuredDeliveryQueue();
    expect(host.ledger.writes.filter(entry => entry.id === "mcp-wake")).toHaveLength(1);
    expect(f.journal.operationResult("mcp-wake")?.receipt.status).toBe("delivered");
    await kickStructuredDeliveryQueue();
    expect(host.ledger.writes.filter(entry => entry.id === "mcp-wake")).toHaveLength(1);
  } finally { await f.cleanup(); }
});

for (const field of ["claimOwner", "claimEpoch", "endpoint", "artifactPath"] as const) test(`live MCP read rejects replaced ${field}`, async () => {
  const f = migrationDeliveryFixture();
  const host = Object.assign(f.host, { readViewerMcpObservation: () => undefined });
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host }], { registry: f.registry, client: f.client,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)).toBeUndefined();
    const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
    f.registry.upsert(field === "endpoint" ? { ...entry, structuredHost: { ...entry.structuredHost!, endpoint: "replacement" } }
      : field === "claimEpoch" ? { ...entry, claimEpoch: 2, structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 2 } }
      : { ...entry, [field]: "replacement" });
    expect(structuredDeliveryMcpObservation(f.conversation.id, f.registry)?.unverified).toBe(true);
  } finally { await f.cleanup(); }
});

test("engine denial leaves an ordinary operator control eligible", async () => {
  const f = migrationDeliveryFixture();
  const host = Object.assign(f.host, { readViewerMcpObservation: () => MCP_DENIED });
  try {
    await bindStructuredDeliveryQueue([{ key: f.key, host }], { registry: f.registry, client: f.client,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
    f.journal.executeOperation({ kind: "send", operationId: "mcp-operator", idempotencyKey: "mcp-operator",
      conversationId: f.conversation.id, text: "synthetic operator control", policy: "queue", origin: { kind: "operator" } });
    await kickStructuredDeliveryQueue();
    expect(host.ledger.writes).toHaveLength(1);
    expect(f.journal.operationResult("mcp-operator")?.receipt.status).toBe("delivered");
  } finally { await f.cleanup(); }
});

for (const change of ["none", "voice-before", "voice-after", "owner-after", "epoch-after", "process-after", "writer-after"] as const) {
  test(`idle window sweep rechecks published ownership and voice binding: ${change}`, async () => {
    const f = migrationDeliveryFixture();
    let cleared = false;
    Object.assign(f.host, { releaseIdleEventWindow: async (canRelease: () => boolean) => {
      if (!canRelease()) return false;
      await Promise.resolve();
      if (change === "voice-after") bindVoiceSession(f.conversation.id, "fixture-call", null);
      if (change === "owner-after") await bindStructuredDeliveryQueue([], { registry: f.registry, client: null });
      if (change === "epoch-after") {
        const row = f.registry.hostEntry(f.key)!;
        f.registry.upsert({ ...row, claimEpoch: row.claimEpoch + 1 });
      }
      if (change === "process-after" || change === "writer-after") {
        const row = f.registry.hostEntry(f.key)!;
        f.registry.upsert({ ...row, structuredHost: { ...row.structuredHost!,
          ...(change === "process-after" ? { process: { pid: 1234567, startIdentity: "replacement", bootEpoch: "fixture" } }
            : { writerClaimEpoch: row.structuredHost!.writerClaimEpoch + 1 }),
        } });
      }
      if (!canRelease()) return false;
      cleared = true;
      return true;
    } });
    try {
      await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client: f.client,
        watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
      if (change === "voice-before") bindVoiceSession(f.conversation.id, "fixture-call", null);
      expect(await releaseIdleStructuredHostEventWindows()).toBe(change === "none" ? 1 : 0);
      expect(cleared).toBe(change === "none");
    } finally { releaseVoiceSession(f.conversation.id); await f.cleanup(); }
  });
}

test("fallback publication retries an interrupted archive sweep and repeats it after the journal is replaced", async () => {
  const f = migrationDeliveryFixture();
  const previousJournal = process.env.LLV_RUNTIME_JOURNAL;
  const journalPath = path.join(f.root, "publication-identity.sqlite");
  fs.writeFileSync(journalPath, "first journal identity");
  process.env.LLV_RUNTIME_JOURNAL = journalPath;
  const entry = f.registry.hostEntry(f.key)!;
  f.registry.upsert({ ...entry, status: "dead", claimOwner: null,
    structuredHost: { ...entry.structuredHost!, endpoint: "stdio:released" } });
  expect(f.registry.archiveInactiveRows()).toBe(1);
  const client = {
    ...f.client, readSession: async () => null,
    append: async (_event: Parameters<RuntimeHostClient["append"]>[0]): Promise<unknown> => {
      throw new Error("fixture lost publication reply");
    },
  };
  const read = spyOn(client, "readSession");
  try {
    const bind = () => bindStructuredDeliveryQueue([], { registry: f.registry, client, deferStartupWork: true,
      watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
    await bind();
    await expect(completeStructuredDeliveryQueueStartup([])).rejects.toThrow("fixture lost publication reply");
    expect(f.registry.startupFallbackSweep("unrelated-journal")!.previous).toBeNull();
    client.append = f.client.append;
    await completeStructuredDeliveryQueueStartup([]);
    expect(read).toHaveBeenCalledTimes(2);
    const before = read.mock.calls.length;
    await bind();
    await completeStructuredDeliveryQueueStartup([]);
    expect(read).toHaveBeenCalledTimes(before);
    const replacement = `${journalPath}.new`;
    fs.writeFileSync(replacement, "replacement journal identity");
    fs.renameSync(replacement, journalPath);
    await bind();
    await completeStructuredDeliveryQueueStartup([]);
    expect(read).toHaveBeenCalledTimes(before + 1);
  } finally {
    read.mockRestore();
    if (previousJournal === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
    else process.env.LLV_RUNTIME_JOURNAL = previousJournal;
    await f.cleanup();
  }
});

test("startup checks an archived recipient when its first message arrives", async () => {
  const f = migrationDeliveryFixture();
  const current = f.registry.hostEntry(f.key)!;
  f.registry.upsert({ ...current, status: "dead", claimOwner: null,
    structuredHost: { ...current.structuredHost!, endpoint: "stdio:released" } });
  expect(f.registry.archiveInactiveRows()).toBe(1);
  const startup = await import("./startup");
  let held = true;
  const authority = spyOn(startup, "pipelineStartupTargetDeferred").mockImplementation(async () => held);
  const recover = spyOn({ recover: async () => null }, "recover");
  try {
    await bindStructuredDeliveryQueue([], {
      registry: f.registry, client: f.client, deferStartupWork: true, recover,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0,
    });
    await completeStructuredDeliveryQueueStartup([], undefined, undefined, new Set(), {
      registry: f.registry, snapshot: await f.registry.prepareReadOnlySnapshot(), deferUnselected: true,
    });
    f.journal.append({ scope: { type: "session", id: f.conversation.id }, kind: "session-status", payload: {
      conversationId: f.conversation.id, sessionKey: f.key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
      accountId: null, parentConversationId: null, cwd: f.root, artifactPath: current.artifactPath,
    } });
    const operationId = "archived-recipient-held-at-startup";
    const send = f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
      conversationId: f.conversation.id, text: "Synthetic message after startup", policy: "queue" });
    expect(["queued", "pending"]).toContain(send.receipt.status);
    expect(f.journal.effectBatch(100, ["runtime.send"])).toHaveLength(1);
    await kickStructuredDeliveryQueue();
    expect(authority).toHaveBeenCalledWith(f.registry, f.conversation.id);
    expect(recover).not.toHaveBeenCalled();
    expect(["queued", "pending"]).toContain(f.journal.operationResult(operationId)?.receipt.status ?? "missing");
    held = false;
    await kickStructuredDeliveryQueue();
    expect(recover).toHaveBeenCalledTimes(1);
  } finally {
    authority.mockRestore();
    recover.mockRestore();
    await f.cleanup();
  }
});

function seedRecipient(f: ReturnType<typeof migrationDeliveryFixture>) {
  f.journal.append({ scope: { type: "session", id: f.conversation.id }, kind: "session-status",
    producer: { kind: "codex-app-server" }, payload: {
      conversationId: f.conversation.id, sessionKey: f.key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
      provenance: "structured", accountId: null, parentConversationId: null, cwd: f.root,
      artifactPath: f.conversation.generations.at(-1)!.path, capabilities: { steer: true, structuredAttention: true }, activeTurnId: null,
    } });
}

for (const backlog of [2, 2000]) test(`startup reconciles recent failures and uncertainty before ready (historical failures: ${backlog})`, async () => {
  const { runStructuredHostStartup } = await import("@/lib/viewerInstrumentation");
  const { structuredStartupStatus } = await import("./startupStatus");
  const now = Date.parse("2026-12-25T10:00:00Z");
  setSystemTime(now - 2 * 86_400_000);
  const f = migrationDeliveryFixture();
  try {
    seedRecipient(f);
    const reserve = (operationId: string) => {
      const row = f.registry.holdDelivery(f.conversation.id, operationId, operationId, "text", [], null,
        { operationId, kind: "send", policy: "queue", turnId: null });
      f.registry.beginDeliveryAttempt(row.id, row.generationId!);
      f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
        conversationId: f.conversation.id, text: operationId, policy: "queue" });
      f.journal.transitionOperation(operationId, "delivering");
      f.journal.transitionOperation(operationId, "delivered");
      return row.id;
    };
    const old = reserve("old");
    f.registry.recordDeliveryOutcome(old, "failed", "fixture failure");
    const uncertain = reserve("uncertain");
    const recent = reserve("recent");
    const undated = reserve("undated");
    setSystemTime(now - 86_400_000);
    for (const id of [recent, undated]) f.registry.recordDeliveryOutcome(id, "failed", "fixture failure");
    setSystemTime(now);
    const peer = new SqliteAgentRegistryStore(path.join(f.root, "registry.sqlite"), {
      initialSnapshot: f.registry.readOnlySnapshot(), normalize: normalizeRegistry,
    });
    try {
      peer.mutate(file => {
        file.deliveryOperationOwners.undated!.settledAt = "invalid";
        const row = file.heldDeliveries[old]!;
        for (let i = 1; i < backlog; i++) {
          const id = `old-${i}`;
          const command = { ...row.command, operationId: id };
          // Stay below the registry's per-conversation compaction threshold.
          const conversationId = `conversation_history_${Math.floor(i / 40)}` as const;
          const target = { conversationId, runtimeConversationId: conversationId, clientMessageId: id, command };
          file.heldDeliveries[id] = { ...row, ...target, id };
          file.deliveryOperationOwners[id] = { ...file.deliveryOperationOwners.old!, ...target, deliveryId: id };
        }
      }, false);
    } finally { peer.close(); }
    const select = f.registry.terminalDeliveryCandidates.bind(f.registry);
    let visited = 0;
    let atTimer = -1;
    f.registry.terminalDeliveryCandidates = (...args) => {
      const rows = select(...args);
      expect(rows.length).toBeLessThanOrEqual(16);
      if (!visited) setTimeout(() => { atTimer = visited; }, 0);
      visited += rows.length;
      return rows;
    };
    const reads: string[] = [];
    let fail = true;
    const client = { ...f.client, operationStatus: async (id: string) => {
      reads.push(id);
      if (id === "old" && fail) { fail = false; throw new Error("fixture unavailable"); }
      return f.journal.operationResult(id);
    } };
    await bindStructuredDeliveryQueue([], { registry: f.registry, client, deferStartupWork: true,
      hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    const status = (id: string) => f.registry.heldDeliveryById(id)?.state;
    await runStructuredHostStartup(async () => {
      await completeStructuredDeliveryQueueStartup([{ key: f.key, host: f.host }]);
    }, console.error, { schedule: () => ({ unref() {} }) });
    expect([status(recent), status(uncertain), status(undated)]).toEqual(["delivered", "delivered", "delivered"]);
    expect(structuredStartupStatus()?.state).toBe("ready");
    expect(visited).toBe(backlog + 3);
    if (backlog > 16) expect(atTimer).toBe(16);
    expect(reads.sort()).toEqual(["recent", "uncertain", "undated"]);
    expect(status(old)).toBe("failed");
    reads.length = 0;
    const active = () => { if (backlog > 16 && reads.length >= 16) throw new Error("fixture retired"); };
    await Promise.all([reconcileOlderFailedDeliveries(active), reconcileOlderFailedDeliveries(active)]);
    expect(reads).toHaveLength(Math.min(16, backlog));
    expect(status(old)).toBe("failed");
    expect(structuredStartupStatus()?.state).toBe("ready");
    if (backlog === 2) {
      reads.length = 0;
      await reconcileOlderFailedDeliveries(active);
      expect(reads).toEqual(["old"]);
      expect(status(old)).toBe("delivered");
    }
    expect(visited).toBe(backlog + 3);
    expect(f.host.ledger.writes).toEqual([]);
  } finally { setSystemTime(); await f.cleanup(); }
}, 60_000);

test("compaction between startup pages preserves the last confirmation", async () => {
  const now = Date.parse("2026-12-25T10:00:00Z");
  setSystemTime(now - 7 * 86_400_000 + 1000);
  const f = migrationDeliveryFixture();
  try {
    seedRecipient(f);
    const rows = Array.from({ length: 17 }, (_, index) => {
      const operationId = "sample-" + index;
      const row = f.registry.holdDelivery(f.conversation.id, operationId, operationId, "text", [], null,
        { operationId, kind: "send", policy: "queue", turnId: null });
      f.registry.beginDeliveryAttempt(row.id, row.generationId!);
      f.registry.recordDeliveryOutcome(row.id, "failed", "unverified", "unverified");
      return { id: row.id, operationId };
    });
    const { id, operationId } = rows.sort((a, b) => a.id < b.id ? -1 : 1).at(-1)!;
    f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
      conversationId: f.conversation.id, text: operationId, policy: "queue" });
    f.journal.transitionOperation(operationId, "delivering");
    f.journal.transitionOperation(operationId, "delivered");
    setSystemTime(now);
    const select = f.registry.terminalDeliveryCandidates.bind(f.registry);
    const sizes: number[] = [];
    f.registry.terminalDeliveryCandidates = (...args) => {
      const page = select(...args);
      sizes.push(page.length);
      if (sizes.length === 1) {
        setSystemTime(now + 2000);
        f.registry.holdDelivery(f.conversation.id, "new", "new", "text", [], null,
          { operationId: "new", kind: "send", policy: "queue", turnId: null });
        expect(f.registry.heldDeliveryById(id)).toBeFalsy();
      }
      return page;
    };
    await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, deferStartupWork: true,
      hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    await completeStructuredDeliveryQueueStartup([{ key: f.key, host: f.host }]);
    expect(sizes).toEqual([16, 1, 0]);
    await reconcileOlderFailedDeliveries(() => {});
    expect(f.registry.deliverySnapshotForOperation(operationId).deliveryOperationOwners[operationId]?.terminalState).toBe("delivered");
    expect(f.host.ledger.writes).toEqual([]);
  } finally { setSystemTime(); await f.cleanup(); }
});

test.each(["current", "retired", "release"] as const)("historical projection checks socket admission (%s)", async scenario => {
  const now = Date.parse("2026-12-25T10:00:00Z");
  setSystemTime(now - 2 * 86_400_000);
  const f = migrationDeliveryFixture();
  const socket = path.join(f.root, "ack.sock");
  let writes = 0;
  const server = net.createServer(peer => peer.once("data", chunk => {
    const request = JSON.parse(chunk.toString());
    writes++;
    const result = f.journal.acknowledgeTerminalProjection(request.params.operationIds);
    peer.end(JSON.stringify({ id: request.id, ok: true, result }) + "\n");
  }));
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    const real = new UnixRuntimeHostClient(socket, 2000);
    seedRecipient(f);
    const operationId = "project";
    const row = f.registry.holdDelivery(f.conversation.id, operationId, operationId, "text", [], null,
      { operationId, kind: "send", policy: "queue", turnId: null });
    f.registry.beginDeliveryAttempt(row.id, row.generationId!);
    f.registry.recordDeliveryOutcome(row.id, "failed", "unverified", "unverified");
    f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
      conversationId: f.conversation.id, text: operationId, policy: "queue" });
    f.journal.transitionOperation(operationId, "delivering");
    f.journal.transitionOperation(operationId, "delivered", {}, { awaitProjection: true });
    setSystemTime(now);
    let stopped: Promise<void> | undefined;
    let active = true;
    let calls = 0;
    const client: RuntimeHostClient = { ...f.client, acknowledgeTerminalProjection: (...args) => {
      calls++;
      const result = real.acknowledgeTerminalProjection(...args);
      if (scenario === "retired") stopped = bindStructuredDeliveryQueue([], { client: null });
      if (scenario === "release") active = false;
      return result;
    } };
    await bindStructuredDeliveryQueue([], { registry: f.registry, client, deferStartupWork: true,
      hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    await completeStructuredDeliveryQueueStartup([{ key: f.key, host: f.host }]);
    await reconcileOlderFailedDeliveries(() => { if (!active) throw new Error("release retired"); });
    await stopped;
    expect(calls).toBe(1);
    expect(writes).toBe(scenario === "current" ? 1 : 0);
    expect(f.journal.unprojectedTerminalOperationIds()).toEqual(scenario === "current" ? [] : [operationId]);
  } finally { server.close(); setSystemTime(); await f.cleanup(); }
});

async function waitForHistory(done: () => boolean) {
  for (let turn = 0; turn < 500 && !done(); turn++) await new Promise(resolve => setTimeout(resolve, 2));
  expect(done()).toBe(true);
}

test.each(["before sweep", "during backoff", "replacement", "mid-page", "lost reply", "discard", "cancel"] as const)(
  "historical confirmation survives retention and respects final decisions (%s)", async scenario => {
    const { runStructuredHostStartup } = await import("@/lib/viewerInstrumentation");
    const { structuredStartupStatus } = await import("./startupStatus");
    const now = Date.parse("2026-12-25T10:00:00Z");
    setSystemTime(now - 7 * 86_400_000 + 1000);
    const f = migrationDeliveryFixture();
    const real = globalThis.setTimeout;
    let scheduled = 0;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay = 0, ...args: unknown[]) => {
      if (delay === 60_000) {
        scheduled++;
        if (scenario === "during backoff") delay = 0;
      }
      return (real as unknown as (...args: unknown[]) => ReturnType<typeof setTimeout>)(run, delay, ...args);
    }) as typeof setTimeout);
    try {
      seedRecipient(f);
      const operationId = "historical";
      const row = f.registry.holdDelivery(f.conversation.id, operationId, operationId, "text", [], null,
        { operationId, kind: "send", policy: "queue", turnId: null });
      f.registry.beginDeliveryAttempt(row.id, row.generationId!);
      f.registry.recordDeliveryOutcome(row.id, "failed", "fixture failure", scenario === "before sweep" ? undefined : "unverified");
      f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
        conversationId: f.conversation.id, text: operationId, policy: "queue" });
      f.journal.transitionOperation(operationId, "delivering");
      if (scenario === "discard") f.journal.transitionOperation(operationId, "uncertain");
      const reason = scenario === "discard" ? "delivery-discarded" : scenario === "cancel" ? STOPPED_MIGRATION_DELIVERY_REASON : "unverified";
      if (scenario === "before sweep" || scenario === "mid-page") f.journal.transitionOperation(operationId, "delivered");
      else {
        f.journal.transitionOperation(operationId, "failed", { reason });
        fs.appendFileSync(f.conversation.generations.at(-1)!.path, JSON.stringify({ type: "event_msg", payload: {
          type: "user_message", message: `<!-- llv:structured-user dedup=${deliveryDedupToken(operationId)} -->\n${operationId}`,
        } }) + "\n");
      }
      setSystemTime(now);
      let transitions = 0;
      let reads = 0;
      const bind = async (client: RuntimeHostClient) => {
        await bindStructuredDeliveryQueue([], { registry: f.registry, client, deferStartupWork: true,
          hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
        await completeStructuredDeliveryQueueStartup([{ key: f.key, host: f.host }]);
      };
      const client = { ...f.client,
        operationStatus: async (id: string) => {
          reads++;
          if (scenario === "mid-page") await bind(f.client);
          return f.journal.operationResult(id);
        },
        transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => {
          transitions++;
          if (transitions === 1 && (scenario === "replacement" || scenario === "during backoff")) throw new Error("writer unavailable");
          const result = await f.client.transitionOperation(...args);
          if (scenario === "lost reply") throw new Error("reply unavailable");
          return result;
        },
      } as RuntimeHostClient;
      await runStructuredHostStartup(() => bind(client), console.error, { schedule: () => ({ unref() {} }) });
      const compact = () => {
        setSystemTime(now + 2000);
        f.registry.holdDelivery(f.conversation.id, "new", "new", "text", [], null,
          { operationId: "new", kind: "send", policy: "queue", turnId: null });
        expect(f.registry.heldDeliveryById(row.id)).toBeFalsy();
      };
      const owner = () => f.registry.deliverySnapshotForOperation(operationId).deliveryOperationOwners[operationId]!;
      if (scenario === "before sweep") compact();
      await reconcileOlderFailedDeliveries(() => {});
      if (scenario === "during backoff" || scenario === "replacement") {
        expect(scheduled).toBe(1);
        expect(owner().terminalState).toBe("failed");
        if (scenario === "during backoff") compact();
        else await bind(f.client);
      }
      if (scenario === "discard" || scenario === "cancel") {
        expect(scheduled).toBe(0);
        expect(transitions).toBe(1);
        expect(f.journal.operationResult(operationId)?.receipt.reason).toBe(reason);
        expect(owner().terminalState).toBe("failed");
      } else {
        await waitForHistory(() => owner().terminalState === "delivered");
        expect(f.journal.operationResult(operationId)?.receipt.status).toBe("delivered");
        expect(reads).toBe(1);
        if (scenario === "during backoff") expect(transitions).toBe(2);
        if (scenario === "lost reply") {
          expect(transitions).toBe(1);
          expect(scheduled).toBe(0);
        }
      }
      expect(structuredStartupStatus()?.state).toBe("ready");
      expect(f.host.ledger.writes).toEqual([]);
    } finally { timers.mockRestore(); setSystemTime(); await f.cleanup(); }
  },
);

test.each(["retire", "release", "replace"] as const)("a shared legacy Claude scan checks authority before allocation (%s)", checkClaudeScan);
test("an interrupted Claude scan retries the unconfirmed operation", () => checkClaudeScan("append"));

const nativeScans = ["missing", "moved", "unreadable", "moving", "shared", "stale", "restored",
  "journal", "journal retry", "no write", "foreign", "unreadable first", "contended"] as const;
const legacyScans = ["legacy missing", "legacy moved", "legacy unreadable", "legacy ambiguous", "legacy empty", "legacy foreign"] as const;
test.each([...nativeScans])("native Claude receipt with a %s transcript", checkClaudeScan);
test.each([...legacyScans])("Claude receipt recovery with a %s transcript", checkClaudeScan);

async function checkClaudeScan(scenario: "retire" | "release" | "replace" | "append"
  | typeof nativeScans[number] | typeof legacyScans[number]) {
  const now = Date.parse("2026-12-25T10:00:00Z");
  setSystemTime(now - 2 * 86_400_000);
  const f = migrationDeliveryFixture();
  const fixtureUuid = (index: number) => "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
  const sessionId = fixtureUuid({
    retire: 33, release: 34, replace: 35, append: 36, missing: 37, moved: 38, unreadable: 39, moving: 40, shared: 41,
    stale: 42, restored: 43, journal: 44, "journal retry": 45, "no write": 46, foreign: 47, "unreadable first": 48,
    contended: 49, "legacy missing": 71, "legacy moved": 72, "legacy unreadable": 73, "legacy ambiguous": 74,
    "legacy empty": 75, "legacy foreign": 76,
  }[scenario]);
  const slug = path.basename(f.root);
  const transcript = scenario === "shared"
    ? path.join(claudeAccountsRoot(), "fixture", "projects", slug, sessionId + ".jsonl")
    : path.join(f.root, sessionId + ".jsonl");
  const ledger = new FileClaudeDeliveryLedger();
  try {
    const id = f.registry.ensureConversation("claude", transcript, null).id;
    f.journal.append({ scope: { type: "session", id }, kind: "session-status",
      producer: { kind: "claude-broker" }, payload: {
        conversationId: id, sessionKey: { engine: "claude", sessionId }, hostKind: "claude-broker", host: "hosted", turn: "idle",
        provenance: "structured", accountId: null, parentConversationId: null, cwd: f.root,
        artifactPath: transcript, capabilities: { steer: true, structuredAttention: true }, activeTurnId: null,
      } });
    const native = nativeScans.some(name => name === scenario);
    const noWrite = scenario === "no write";
    const journalProof = scenario === "journal" || scenario === "journal retry";
    const count = scenario === "replace" ? 16 : 1;
    const turns: string[] = [];
    for (let i = 0; i < count; i++) {
      const input = structuredContent("Check the queue " + i, []);
      const operationId = "op" + i;
      const row = f.registry.holdDelivery(id, input.content.text, "key-" + i, "text", [], input.contentDigest,
        { operationId, kind: "send", policy: "queue", origin: { kind: "operator" } });
      f.registry.beginDeliveryAttempt(row.id, sessionId);
      f.registry.recordDeliveryOutcome(row.id, "failed", noWrite ? "not dispatched" : "unverified", noWrite ? "lost" : "unverified");
      f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
        conversationId: id, text: input.content.text, policy: "queue" });
      if (native) {
        f.journal.transitionOperation(operationId, "delivering");
        f.journal.transitionOperation(operationId, journalProof ? "delivered" : noWrite ? "failed" : "uncertain");
        await ledger.recordNativeIntent(sessionId, { id: operationId, ...input }, "turn-started", {
          version: 1, sessionId, writerId: fixtureUuid(50), process: { pid: 4100, startIdentity: "4100:fixture" },
          inputUuid: fixtureUuid(51), intent: "may-have-written",
        });
        if (noWrite) await ledger.recordNativeNoWrite(sessionId, operationId, fixtureUuid(51));
        turns.push(JSON.stringify({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn",
          sessionId, commandUuid: fixtureUuid(51), content: input.content.text, timestamp: new Date(now).toISOString() }));
        continue;
      }
      f.journal.transitionOperation(operationId, "failed", { reason: "unverified" });
      ledger.recordQueued(sessionId, { id: operationId, origin: { kind: "operator" }, ...input }, "turn-started");
      turns.push(JSON.stringify({ type: "user", sessionId, uuid: fixtureUuid(i),
        timestamp: new Date(now).toISOString(), message: { role: "user", content: input.content.text } }));
    }
    setSystemTime(now);
    const padding = JSON.stringify({ type: "assistant", message: { role: "assistant", content: "x".repeat(8192) } }) + "\n";
    if (scenario !== "shared") fs.writeFileSync(transcript, padding.repeat(count === 16 ? 2048 : 1) + turns.join("\n") + "\n");
    const bind = (client: RuntimeHostClient) => bindStructuredDeliveryQueue([], { registry: f.registry, client,
      deferStartupWork: true, hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    if (native || scenario.startsWith("legacy ")) {
      const moved = path.join(scenario === "shared" ? path.join(sharedClaudeProjectsRoot(), slug) : path.join(f.root, "moved"), path.basename(transcript));
      fs.mkdirSync(path.dirname(moved), { recursive: true });
      if (scenario === "shared") fs.writeFileSync(moved, turns.join("\n") + "\n");
      else fs.renameSync(transcript, moved);
      const missing = scenario === "missing" || scenario === "legacy missing";
      const unreadable = scenario === "unreadable" || scenario === "legacy unreadable";
      const foreign = scenario === "foreign" || scenario === "legacy foreign";
      if (missing) {
        const unrelated = path.join(f.root, fixtureUuid(60) + ".jsonl");
        fs.renameSync(moved, unrelated);
        f.registry.recordConversationContinuityPath(id, unrelated);
      }
      if (unreadable || scenario === "unreadable first") fs.mkdirSync(transcript);
      if (scenario === "stale") fs.writeFileSync(transcript, padding);
      if (scenario === "legacy empty") fs.writeFileSync(transcript, "");
      if (foreign) fs.writeFileSync(moved, turns[0]!.replace(sessionId, fixtureUuid(60)) + "\n");
      if (scenario === "legacy ambiguous") fs.writeFileSync(transcript, turns[0]!.replace(fixtureUuid(0), fixtureUuid(61)) + "\n");
      if (foreign || ["moved", "stale", "unreadable first", "legacy moved", "legacy ambiguous"].includes(scenario)) {
        f.registry.recordConversationContinuityPath(id, moved);
      }
      const start = async () => {
        await bind(f.client);
        await completeStructuredDeliveryQueueStartup([]);
      };
      await start();
      if (scenario === "moving" || scenario === "restored") {
        const write = f.registry.deliveryWrite.bind(f.registry);
        f.registry.deliveryWrite = (correlation, callback, correlate) => {
          if (correlation.label === "delivery.missing-transcript") {
            if (scenario === "moving") f.registry.recordConversationContinuityPath(id, moved);
            else fs.renameSync(moved, transcript);
          }
          return write(correlation, callback, correlate);
        };
      }
      if (scenario === "contended") {
        const write = f.registry.deliveryWriteNow.bind(f.registry);
        f.registry.deliveryWriteNow = (correlation, callback, options) => {
          if (correlation.label === "delivery.missing-transcript") {
            fs.renameSync(moved, transcript);
            return { acquired: false };
          }
          return write(correlation, callback, options);
        };
      }
      const receipt = () => sendReceiptFor(f.registry.deliverySnapshotForOperation("op0"), "op0");
      const status = spyOn(f.client, "operationStatus");
      const opens = spyOn(fs.promises, "open");
      try {
        if (scenario === "journal retry") status.mockRejectedValueOnce(new Error("journal unavailable"));
        await reconcileOlderFailedDeliveries(() => {});
        if (noWrite) expect(opens.mock.calls.some(([name]) => name === transcript)).toBe(false);
      } finally { status.mockRestore(); opens.mockRestore(); }
      if (unreadable || ["moving", "restored", "contended", "journal retry"].includes(scenario)) {
        expect(receipt()).toMatchObject({ state: "failed", reason: "unverified" });
        if (unreadable) {
          fs.rmdirSync(transcript);
          fs.renameSync(moved, transcript);
        }
        await reconcileOlderFailedDeliveries(() => {});
      }
      const failed = { state: "failed", duplicateRisk: true, resend: "verify-first" };
      if (missing) {
        expect(receipt()).toMatchObject(failed);
        expect(receipt()?.reason).toContain("transcript is missing");
        expect(f.registry.rearmUncertainDeliveryForOperation("op0")?.rearmed).toBe(false);
        const roundTrip = normalizeRegistry(JSON.parse(JSON.stringify(f.registry.readOnlySnapshot())));
        expect(sendReceiptFor(roundTrip, "op0")).toEqual(receipt());
      } else if (noWrite) {
        expect(receipt()).toMatchObject({ state: "failed", duplicateRisk: false, resend: "safe", reason: "not dispatched" });
        const owner = f.registry.deliverySnapshotForOperation("op0").deliveryOperationOwners.op0!;
        expect(f.registry.closeMissingDeliveryTranscript(owner, [transcript])).toBe(false);
      } else if (foreign || scenario === "legacy ambiguous" || scenario === "legacy empty") {
        expect(receipt()).toMatchObject({ ...failed, reason: "unverified" });
        expect(ledger.load(sessionId)[0]?.delivered).toBeFalsy();
      } else {
        expect(receipt()?.state).toBe("delivered");
        expect(f.journal.operationResult("op0")?.receipt.status).toBe("delivered");
        if (!native) expect(ledger.load(sessionId)[0]?.engineMessageId).toBe(fixtureUuid(0));
      }
      const before = receipt();
      await bindStructuredDeliveryQueue([], { client: null });
      f.registry.close();
      f.registry = new AgentRegistry(path.join(f.root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
      const reads = spyOn(FileClaudeDeliveryLedger.prototype, "load");
      const journal = spyOn(f.client, "operationStatus");
      try {
        await start();
        await reconcileOlderFailedDeliveries(() => {});
        if (missing) {
          expect(reads.mock.calls.some(([key]) => key === sessionId)).toBe(false);
          expect(journal.mock.calls.some(([op]) => op === "op0")).toBe(false);
          expect(f.journal.operationResult("op0")?.receipt.status).toBe(native ? "uncertain" : "failed");
        }
        expect(receipt()).toEqual(before);
        expect(f.host.ledger.writes).toEqual([]);
      } finally {
        journal.mockRestore();
        reads.mockRestore();
        await bindStructuredDeliveryQueue([], { client: null });
        f.registry.close();
      }
      return;
    }
    if (scenario === "append") {
      const { runStructuredHostStartup } = await import("@/lib/viewerInstrumentation");
      const { structuredStartupStatus } = await import("./startupStatus");
      await bind(f.client);
      await runStructuredHostStartup(() => completeStructuredDeliveryQueueStartup([]), console.error, { schedule: () => ({ unref() {} }) });
      const create = fs.createReadStream;
      let scans = 0;
      const streams = spyOn(fs, "createReadStream").mockImplementation((name, options) => {
        if (name === transcript && ++scans === 1) fs.appendFileSync(transcript, padding);
        return create(name, options);
      });
      const timers = spyOn(globalThis, "setTimeout");
      try {
        await reconcileOlderFailedDeliveries(() => {});
        expect(structuredStartupStatus()?.state).toBe("ready");
        expect(timers.mock.calls.filter(([, ms]) => ms === 60_000)).toHaveLength(1);
        expect(f.journal.operationResult("op0")?.receipt.status).toBe("failed");
        await reconcileOlderFailedDeliveries(() => {});
        expect(scans).toBe(2);
        expect(f.registry.deliverySnapshotForOperation("op0").deliveryOperationOwners.op0?.terminalState).toBe("delivered");
        expect(f.host.ledger.writes).toEqual([]);
      } finally { timers.mockRestore(); streams.mockRestore(); }
      return;
    }
    let writes = 0;
    await bind({ ...f.client, transitionOperation: async () => { writes++; throw new Error("retired"); } } as RuntimeHostClient);
    await completeStructuredDeliveryQueueStartup([]);
    const read = f.registry.deliverySnapshotForOperation.bind(f.registry);
    let active = true;
    let replacement: Promise<void> | undefined;
    f.registry.deliverySnapshotForOperation = (key, options) => {
      const snapshot = read(key, options);
      if (key === "op0") queueMicrotask(() => {
        if (scenario === "release") active = false;
        else replacement = scenario === "replace" ? bind(f.client) : bindStructuredDeliveryQueue([], { client: null });
      });
      return snapshot;
    };
    await reconcileOlderFailedDeliveries(() => { if (!active) throw new Error("release retired"); });
    await replacement;
    f.registry.deliverySnapshotForOperation = read;
    expect(ledger.load(sessionId).every(row => !row.delivered)).toBe(true);
    expect(writes).toBe(0);
    expect(read("op0").deliveryOperationOwners.op0?.terminalState).toBe("failed");
    expect(f.journal.operationResult("op0")?.receipt.status).toBe("failed");
    if (scenario === "replace") {
      const filename = statePath("claude-delivery-ledger", sessionId + ".jsonl");
      fs.appendFileSync(filename, Array.from({ length: 512 }, (_, i) => JSON.stringify({
        kind: "queued", entry: { id: "other-" + i, origin: { kind: "operator" }, ...structuredContent("q".repeat(4096) + i, []) },
        disposition: "turn-started", queuedAt: new Date(now - 86_400_000).toISOString(),
      }) + "\n").join(""));
      expect(ledger.load(sessionId)).toHaveLength(528);
      const streams = spyOn(fs, "createReadStream");
      const allocations = spyOn(FileClaudeDeliveryLedger.prototype, "confirmDelivered");
      const ticks = new Set<number>();
      const timer = setInterval(() => { ticks.add(allocations.mock.calls.length); }, 1);
      try {
        await completeStructuredDeliveryQueueStartup([]);
        await waitForHistory(() => read("op0").deliveryOperationOwners.op0?.terminalState === "delivered");
        expect(f.journal.operationResult("op0")?.receipt.status).toBe("delivered");
        expect(streams.mock.calls.filter(([name]) => name === transcript)).toHaveLength(1);
        expect(allocations.mock.calls).toHaveLength(count);
        expect([...ticks].filter(n => n > 0 && n < count).length).toBeGreaterThan(1);
        for (const row of ledger.load(sessionId).filter(row => row.entry.id.startsWith("op"))) {
          expect(row.engineMessageId).toBe(fixtureUuid(Number(row.entry.id.slice(2))));
        }
      } finally { clearInterval(timer); allocations.mockRestore(); streams.mockRestore(); }
    }
    expect(f.host.ledger.writes).toEqual([]);
  } finally {
    setSystemTime();
    if (scenario === "shared") fs.rmSync(path.join(sharedClaudeProjectsRoot(), slug), { recursive: true, force: true });
    await f.cleanup();
  }
}

test.each(["reserved", "compacted", "taken meanwhile"] as const)(
  "a send an outage ended before its host saw it is named as not sent (%s)", async (state) => {
    const f = migrationDeliveryFixture();
    const operationId = "ended-by-outage";
    try {
      const client = state !== "taken meanwhile" ? f.client : { ...f.client,
        transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => {
          /* Another executor takes and requeues it between the read and the write. */
          if (args[1] === "failed") {
            f.journal.transitionOperation(operationId, "delivering");
            f.journal.transitionOperation(operationId, "queued");
          }
          return f.journal.transitionOperation(...args);
        } } as RuntimeHostClient;
      await bindStructuredDeliveryQueue([{ key: f.key, host: f.host }],
        { registry: f.registry, client, hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
      const held = f.registry.holdDelivery(f.conversation.id, "check the build", operationId, "text", [], null,
        { operationId, kind: "send", policy: "queue", turnId: null });
      f.registry.beginDeliveryAttempt(held.id, held.generationId!);
      f.journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
        conversationId: f.conversation.id, text: "check the build", policy: "queue" });
      /* The journal could not be asked, so the record ended the send unverified. */
      f.registry.recordDeliveryOutcome(held.id, "failed", SEND_UNSETTLEABLE_REASON, "unverified");
      expect(f.registry.incomingDeliveryHealth(f.conversation.id)?.uncertain).toBe(1);
      if (state === "compacted") {
        setSystemTime(new Date(Date.now() + 8 * 24 * 60 * 60_000));
        f.registry.compactDeliveryReservations();
        setSystemTime();
        expect(f.registry.heldDeliveryById(held.id)).toBeUndefined();
      }
      await kickStructuredDeliveryQueue();
      await kickStructuredDeliveryQueue();

      const unsent = state !== "taken meanwhile";
      expect(f.host.ledger.writes).toEqual([]);
      expect(f.journal.effectBatch(100, ["runtime.send"])).toEqual([]);
      expect(f.journal.operationResult(operationId)?.receipt.status).toBe(unsent ? "failed" : "uncertain");
      expect(sendReceiptFor(f.registry.readOnlySnapshot(), operationId)).toMatchObject(unsent
        ? { state: "failed", duplicateRisk: false, resend: "safe", reason: expect.stringContaining("never handed to the recipient") }
        : { state: "failed", duplicateRisk: true, resend: "verify-first" });
      expect(f.registry.incomingDeliveryHealth(f.conversation.id)?.uncertain).toBe(unsent ? 0 : 1);
    } finally { await f.cleanup(); }
  });

test("a message a failed account switch withdrew is not counted as unconfirmed", async () => {
  const f = migrationDeliveryFixture();
  try {
    const { failed } = await failHeldSwitch(f);
    expect(failed.status).toBe("failed");
    expect(sendReceiptFor(f.registry.readOnlySnapshot(), "held-send")).toMatchObject({ state: "failed", duplicateRisk: false, resend: "safe" });
    expect(f.registry.incomingDeliveryHealth(f.conversation.id)?.uncertain).toBe(0);
    expect(f.host.ledger.writes).toEqual([]);
  } finally { await f.cleanup(); }
});

test.each(["pending", "timeout", "binding", "caller", "late binding", "idle publication", "late busy", "late writer", "late work", "writer exit", "new message", "running", "replacement"] as const)(
  "a startup retirement uses one conditional stop and checks the recorded process (%s)", async scenario => {
    const { Database } = await import("bun:sqlite");
    const { savePipelines } = await import("@/lib/pipelines/store");
    const { processIdentityStatus } = await import("@/lib/processIdentity");
    const status = await import("./startupStatus");
    const { setHandoffQueueForTests } = await import("./handoffQueueStore");
    setHandoffQueueForTests(null);
    const f = migrationDeliveryFixture();
    const previous = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = path.join(f.root, "state");
    savePipelines([]);
    const db = new Database(statePath("state.sqlite"));
    db.exec("CREATE TABLE fixture_writes(n INTEGER)");
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], { stdout: "ignore", stderr: "ignore" });
    try {
      const identity = captureProcessIdentity(child.pid)!;
      const entry = f.registry.hostEntry(f.key)!;
      const bindProcess = () => f.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: identity } });
      let clock = Date.now();
      const veto = scenario === "late busy" || scenario === "late writer" || scenario === "late work";
      const awaitingBinding = scenario === "caller" || veto || scenario === "binding" || scenario === "late binding" || scenario === "idle publication";
      if (!awaitingBinding) bindProcess();
      if (scenario === "writer exit") {
        const write = f.registry.deliveryWriteOrBusy.bind(f.registry);
        f.registry.deliveryWriteOrBusy = (options, operation) => {
          if (options.label === "registry.controller-stop-settle") {
            expect(processIdentityStatus(identity)).toBe("dead");
            expect(f.registry.releaseStructuredHostClaim(f.key, entry.claimOwner!, entry.claimEpoch)).toBe(true);
          }
          return write(options, operation);
        };
      }
      const conversationId = f.conversation.id;
      const publish = (turn: "idle" | "running", writerClaim = "fixture:1") => f.journal.append({
        scope: { type: "session", id: conversationId }, kind: "session-status",
        payload: { conversationId, sessionKey: f.key, hostKind: "codex-app-server", host: "hosted", turn,
          writerClaim, activeTurnId: turn === "idle" ? null : "new-turn", provenance: "structured",
          artifactPath: entry.artifactPath, capabilities: { steer: true, structuredAttention: true } },
      });
      publish("idle");
      let operationId = "retire-finished";
      let claims = 0, checks = 0;
      const settled = Promise.withResolvers<void>();
      const client: RuntimeHostClient = {
        ...f.client, readSession: async id => f.journal.readSession(id),
        operationStatus: async id => {
          const result = f.journal.operationResult(id);
          if (id === operationId && result?.receipt.status === "delivering") {
            checks++;
            db.exec("INSERT INTO fixture_writes VALUES(1)");
            if (checks === 2 && scenario === "new message") f.registry.holdDelivery(conversationId, "wait", "incoming");
            if (checks === 2 && scenario === "replacement") f.registry.upsert({
              ...entry, claimEpoch: 2, structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 2, process: identity },
            });
          }
          return result;
        },
        transitionOperation: async (id, state, details, options) => {
          if (id === operationId && state === "delivering") {
            claims++;
            if (scenario === "running" || scenario === "late busy") publish("running");
            if (scenario === "late writer") publish("idle", "successor:2");
            if (scenario === "late work") f.journal.executeOperation({ kind: "send", operationId: "late-send",
              idempotencyKey: "late-send", conversationId, text: "work", policy: "queue" });
          }
          const result = f.journal.transitionOperation(id, state, details, options);
          if (id === operationId && state === "delivered") settled.resolve();
          return result;
        },
      };
      status.markStructuredHostStartupRetryStarted();
      await bindStructuredDeliveryQueue([], { registry: f.registry, client, deferStartupWork: true,
        now: () => clock, watchdogIntervalMs: 0, settlementSweepMs: 0, hostlessSettleIntervalMs: 0 });
      if (scenario === "timeout") status.markStructuredHostStartupFailed("timeout", {
        deadline: "timeout", hostKey: null, nextRetryAt: "2030-01-01T00:00:00.000Z",
      });
      if (scenario === "timeout") {
        const stale = f.journal.executeOperation({ kind: "kill", operationId: "stale", idempotencyKey: "stale",
          conversationId, sessionKey: f.key, onlyIfIdle: { revision: 1, writerClaim: "previous:1" } });
        expect(stale.receipt).toMatchObject({ status: "rejected", reason: "idle-retirement-deferred" });
        expect(processIdentityStatus(identity)).toBe("alive");
      }
      const session = f.journal.readSession({ conversationId })!;
      const command = { kind: "kill" as const, operationId, conversationId, idempotencyKey: operationId, sessionKey: f.key,
        onlyIfIdle: { revision: session.revision, writerClaim: session.writerClaim! } };
      if (scenario === "caller") {
        const { retirePipelineStageAgent } = await import("@/lib/pipelines/engine");
        const { setAgentRegistryForTests } = await import("@/lib/agent/registry");
        setAgentRegistryForTests(f.registry);
        let dispatches = 0;
        try {
          const { terminalIdleStopKey } = await import("@/lib/pipelines/stageControlCustody");
          const target = { stageId: "finished", attempt: 1, conversationId, agentPath: entry.artifactPath, paneId: null };
          const retire = () => retirePipelineStageAgent(target,
            { client, operationId: terminalIdleStopKey(target), budgetMs: 0, action: async request => {
              dispatches++;
              operationId = request.operationId!;
              const { receipt } = f.journal.executeOperation({ ...command, operationId, idempotencyKey: operationId, onlyIfIdle: request.onlyIfIdle });
              return { status: 200, body: { ok: true, operationId, receipt } };
            } });
          publish("idle", "different:2");
          expect((await retire()).outcome).toBe("deferred");
          expect(dispatches).toBe(0);
          publish("idle");
          expect((await retire()).outcome).toBe("unconfirmed");
          await retire();
          expect(dispatches).toBe(1);
          expect(f.journal.operationResult(operationId)?.receipt.status).toBe("queued");
        } finally { setAgentRegistryForTests(null); }
      } else expect(f.journal.executeOperation(command).receipt.status).toBe("queued");
      await kickStructuredDeliveryQueue();
      await kickStructuredDeliveryQueue();
      if (awaitingBinding) {
        expect(claims).toBe(0);
        expect(f.journal.operationResult(operationId)?.receipt.status).toBe("queued");
        const held = f.journal.operationResult(operationId)!.receipt;
        if (scenario !== "binding") clock = Date.parse(held.admittedAt ?? held.at) + 121_000;
        await kickStructuredDeliveryQueue();
        expect(f.journal.operationResult(operationId)!.receipt).toEqual(held);
        if (scenario === "idle publication" || veto) publish("idle");
        bindProcess();
        const { allowStructuredStartupRecovery } = await import("./structuredDeliveryController");
        allowStructuredStartupRecovery(f.registry);
        await kickStructuredDeliveryQueue();
        if (veto) {
          expect(f.journal.operationResult(operationId)?.receipt).toMatchObject({ status: "failed", reason: "idle-retirement-deferred" });
          expect(processIdentityStatus(identity)).toBe("alive");
          return;
        }
        expect(f.journal.operationResult(operationId)?.receipt.status).toBe("delivered");
        await settled.promise;
        await kickStructuredDeliveryQueue();
      }
      const stopped = scenario === "pending" || scenario === "timeout" || awaitingBinding || scenario === "writer exit";
      expect(f.journal.operationResult(operationId)?.receipt.status).toBe(stopped ? "delivered" : "failed");
      expect(claims).toBe(1);
      if (scenario !== "running") expect(checks).toBeGreaterThanOrEqual(2);
      expect(processIdentityStatus(identity)).toBe(stopped ? "dead" : "alive");
      if (stopped) expect(f.registry.hostEntry(f.key)?.status).toBe("dead");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await child.exited;
      db.close();
      setHandoffQueueForTests(null);
      status.markStructuredHostStartupReady();
      await f.cleanup();
      if (previous === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previous;
    }
  },
);
