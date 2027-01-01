import { afterEach, expect, setSystemTime, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { RuntimeJournal } from "@/runtime-host/journal";
import { hostControlFactsFromHealth } from "@/lib/agentState/control";

afterEach(() => setSystemTime());

import { REGISTRY_WRITER_BUSY } from "@/lib/agent/registry";
import { StructuredSendRefusedError, StructuredDispatchDeferredError } from "./engineHost";
import { SEAT_QUOTA_RECOVERY_ROLE } from "./recoveryNotices";
import type { DeliveryReceipt, EngineHost, FirstDispatchEvidence, HostState, QueueEntry, RuntimeEvent } from "./engineHost";
import {
  CONTROL_SETTLEMENT_WINDOW_MS,
  StructuredDeliveryQueue,
  type StructuredDeliveryTransition,
  type StructuredDeliveryEffect,
  type StructuredDeliveryQueuePort,
} from "./structuredDeliveryQueue";
import { STRUCTURED_IMAGE_CAPABILITY, structuredContentDigest, type StructuredImageRef } from "./structuredContent";
import type { DeliveryProgressSink } from "./deliveryProgress";
import { deputySeatNoteRequest } from "@/lib/orchestrator/deputySweep";
import { ROLE_MEMORY_CHANGED_MESSAGE, roleMemoryCollection, roleMemoryRevisionToken, storedLessonRevision } from "@/lib/memory/roleStore";

const privacyFixtureId = "r:delivery-privacy-fence-test";
afterEach(() => {
  roleMemoryCollection(true)?.boundedPatch(1, tx => tx.delete(privacyFixtureId));
});

/**
 * The ownership stamp every message `delivering` write now carries (#1131).
 *
 * The executor identity is minted per instance, and these tests are about what
 * the transition MEANS rather than which executor wrote it. `@?` is the claim a
 * port that cannot answer for one records: nothing to compare against, so the
 * row is never read as abandoned.
 */
const deliveringOwner = expect.stringContaining("delivering-owner:");

function idleState(sessionKey = "session-one"): HostState {
  return {
    status: "idle",
    sessionKey,
    endpoint: "test:host",
    pid: 1,
    processStartIdentity: "1",
    eventCursor: 0,
    protocolVersion: "test",
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
    account: null,
  };
}

function host(send: (entry: QueueEntry, firstDispatch?: FirstDispatchEvidence, authorize?: () => void) => Promise<DeliveryReceipt>): EngineHost {
  return {
    supportsSteer: true,
    attach: () => ({ async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {} }),
    send,
    interrupt: async () => {},
    answer: async () => {},
    health: async () => idleState(),
    release: async () => {},
  };
}

test.each([
  { operationId: "legatus_initial", turnId: null },
  { operationId: "seat_redirect_successor", turnId: null },
  { operationId: "legacy_tick_operation", turnId: undefined },
])("a native Claude turn finishes before the Legatus send $operationId", async ({ operationId, turnId }) => {
  let running = true;
  let status: StructuredDeliveryTransition = "queued";
  const writes: string[] = [];
  const delivered = Promise.withResolvers<void>();
  const adapter = Object.assign(host(async (_entry, _first, authorize) => {
    authorize?.();
    writes.push(running ? "busy" : "idle");
    return { outcome: "turn-started", turnId: "next" };
  }), { supportsSteer: false, supportsQueuedSend: true, coalescesQueuedInput: true, usesNativeInputIdentity: true,
    sendWaitsForRunningTurn: true, acceptsInputDuringTurn: true,
    agentControlState: () => hostControlFactsFromHealth({ ...idleState(), status: running ? "active" : "idle", activeTurnRef: running ? "current" : null }) });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:" + operationId, kind: "runtime.send", eventSeq: 1, payload: { operationId,
      conversationId: "conversation_seat", text: "Next instruction", policy: "steer-or-queue", turnId, origin: { kind: "agent", role: "legatus", project: "legatus-project" } } }],
    status: async () => ({ status }),
    transition: async (_id, next) => { status = next; if (next === "delivered") delivered.resolve(); },
  }, () => adapter);
  try {
    await queue.drain();
    expect({ writes, status }).toEqual({ writes: [], status: "queued" });
    running = false;
    await queue.drain();
    await delivered.promise;
    expect(writes).toEqual(["idle"]);
  } finally { queue.retire(); }
});

test.each(["current", "antigravity", "turn", "writer", "engine", "session", "attention"] as const)(
  "delivery rechecks %s at the journal-to-host boundary",
  async replacement => {
    const writes: string[] = [];
    const statuses: string[] = [];
    let status: "pending" | StructuredDeliveryTransition = "pending";
    let turn = "turn-one";
    let writer = "writer:1";
    let sessionId = "session-one";
    const initialEngine = replacement === "antigravity" ? "antigravity" : "codex";
    let engine: "codex" | "claude" | "antigravity" = initialEngine;
    let request = {};
    const adapter = host(async (_entry, _dispatch, authorize) => {
      authorize?.();
      writes.push("send");
      return { outcome: "turn-started", turnId: "new-turn" };
    });
    adapter.health = async () => { throw new Error("delivery must read live facts synchronously"); };
    adapter.agentControlState = () => hostControlFactsFromHealth({
      ...idleState(sessionId), activeTurnRef: turn, status: "active",
    });
    adapter.agentAttentionRequest = () => request;
    adapter.answer = async () => { writes.push("answer"); };
    adapter.interrupt = async () => { writes.push("interrupt"); };
    const accepted = replacement === "current" || replacement === "antigravity";
    const answer = replacement === "attention" || accepted;
    const kind = answer ? "answer" : "interrupt";
    const queue = new StructuredDeliveryQueue({
      effects: async () => [{ id: "effect:control", kind: `runtime.${kind}`, eventSeq: 1,
        payload: { operationId: "control", conversationId: "conversation-one",
          controlBinding: { engine: initialEngine, sessionId: "session-one", writerClaim: "writer:1" },
          ...(answer ? { attentionId: "request-one", resolution: { behavior: "allow" } } : { turnId: "turn-one" }) } }],
      status: async () => ({ status, revision: 1 }),
      currentHostClaim: () => writer,
      currentHostSessionKey: () => ({ engine, sessionId }),
      transition: async (_id, next, details) => {
        status = next;
        statuses.push(next);
        if (next !== "delivering") {
          if (next === "failed" && (replacement === "engine" || replacement === "session")) {
            expect(details?.reason).toBe("stale-generation");
          }
          return;
        }
        expect(details?.reason).toEndWith(`@${writer}`);
        if (replacement === "turn") turn = "turn-two";
        if (replacement === "writer" || replacement === "engine" || replacement === "session") writer = "writer:2";
        if (replacement === "engine") engine = "claude";
        if (replacement === "session") sessionId = "session-two";
        if (replacement === "attention") request = {};
      },
    }, () => adapter);

    try {
      await queue.drain();
      expect(writes).toEqual(accepted ? ["answer"] : []);
      if (replacement === "writer" || replacement === "engine" || replacement === "session") {
        expect(statuses).toEqual(["delivering", "queued"]);
        await queue.drain();
        expect(statuses).toEqual(replacement === "writer"
          ? ["delivering", "queued", "delivering", "interrupted"]
          : ["delivering", "queued", "failed"]);
        expect(writes).toEqual(replacement === "writer" ? ["interrupt"] : []);
      } else {
        expect(statuses).toEqual(["delivering", accepted ? "answered" : "failed"]);
      }
    } finally { queue.retire(); }
  },
);

test.each([
  ["interrupt", "active", "attention", "interrupted"],
  ["interrupt", "attention", "active", "interrupted"],
  ["answer", "active", "attention", "answered"],
  ["answer", "attention", "active", "answered"],
] as const)(
  "%s reaches the host when the same turn changes from %s to %s",
  async (kind, initialStatus, dispatchStatus, settledStatus) => {
    let status: "active" | "attention" = initialStatus;
    const question = { blocking: false };
    const resolution = { answer: "yes" };
    const calls: unknown[][] = [];
    const transitions: string[] = [];
    const readHostState = (): HostState => ({
      ...idleState(), status, activeTurnRef: "turn-one",
      pendingAttention: status === "attention" ? ["question-one", "permission-one"] : ["question-one"],
    });
    const adapter = Object.assign(host(async () => { throw new Error("expected a control"); }), {
      health: async () => readHostState(),
      agentControlState: () => ({
        sessionKey: "session-one", status, turnId: "turn-one", idle: false, attentionPending: true, activeFlags: [],
      }),
      agentAttentionRequest: (id: string) => id === "question-one" ? question : undefined,
      answer: async (id: string, value: unknown) => { calls.push(["answer", id, value, status]); },
      interrupt: async (turnId: string) => { calls.push(["interrupt", turnId, status]); },
    });
    const queue = new StructuredDeliveryQueue({
      effects: async () => [{
        id: "effect:control", kind: `runtime.${kind}`, eventSeq: 1,
        payload: { operationId: "control", conversationId: "conversation-one",
          controlBinding: { engine: "codex", sessionId: "session-one", writerClaim: "writer:1" },
          ...(kind === "answer" ? { attentionId: "question-one", resolution } : { turnId: "turn-one" }) },
      }],
      status: async () => ({ status: "pending", revision: 1 }),
      currentHostClaim: () => "writer:1",
      currentHostSessionKey: () => ({ engine: "codex", sessionId: "session-one" }),
      transition: async (_id, next, details) => {
        transitions.push(details?.reason && next !== "delivering" ? `${next}:${details.reason}` : next);
        if (next === "delivering") status = dispatchStatus;
      },
    }, () => adapter);

    await queue.drain();
    expect(transitions).toEqual(["delivering", settledStatus]);
    expect(calls).toEqual(kind === "answer"
      ? [["answer", "question-one", resolution, dispatchStatus]]
      : [["interrupt", "turn-one", dispatchStatus]]);
  },
);

test.each([
  ["queue", "journal write"],
  ["steer-or-queue", "journal write"],
  ["interrupt-active", "journal write"],
  ["operator interrupt-active", "journal write"],
  ["steer-or-queue", "host preparation"],
  ["queue", "attention resolved"],
  ["queue", "new turn"],
] as const)(
  "a single %s send rechecks the running turn after %s",
  async (mode, boundary) => {
    let status: StructuredDeliveryTransition = "queued";
    let attention = boundary === "attention resolved";
    let turnId = "turn-one";
    let writes = 0;
    let interrupts = 0;
    const operator = mode === "operator interrupt-active";
    const policy = operator ? "interrupt-active" : mode;
    const native = mode === "interrupt-active";
    const verdicts = [Promise.withResolvers<{ status: string; reason?: string | null }>(),
      Promise.withResolvers<{ status: string; reason?: string | null }>()];
    let verdict = 0;
    const adapter = Object.assign(host(async (_entry, _dispatch, authorize) => {
      if (boundary === "host preparation") {
        await Promise.resolve();
        attention = true;
      }
      authorize?.();
      writes++;
      return { outcome: "queued-next-turn", turnId };
    }), {
      supportsSteer: false,
      supportsQueuedSend: !operator,
      coalescesQueuedInput: native,
      usesNativeInputIdentity: native,
      sendWaitsForRunningTurn: policy === "interrupt-active",
      acceptsInputDuringTurn: policy === "interrupt-active",
      interrupt: async () => { interrupts++; },
    });
    adapter.agentControlState = () => hostControlFactsFromHealth({
      ...idleState(), status: attention ? "attention" : "active", activeTurnRef: turnId,
      pendingAttention: attention ? ["permission-one"] : [],
    });
    const queue = new StructuredDeliveryQueue({
      effects: async () => [{
        id: "effect:follow-up", kind: "runtime.send", eventSeq: 1,
        payload: { operationId: "follow-up", conversationId: "conversation-one", text: "Follow-up", policy,
          origin: operator ? { kind: "operator" } : { kind: "agent", role: "seat-tick" } },
      }],
      status: async () => ({ status }),
      transition: async (_id, next, details) => {
        status = next;
        if (next === "delivering") {
          if (verdict === 0 && boundary === "journal write") attention = true;
          if (boundary === "attention resolved") attention = false;
          if (verdict === 0 && boundary === "new turn") { attention = true; turnId = "turn-two"; }
        } else verdicts[verdict++]!.resolve({ status: next, reason: details?.reason });
      },
    }, () => adapter);
    await queue.drain();
    expect(await verdicts[0]!.promise).toEqual(boundary === "new turn"
      ? { status: "queued", reason: "stale-turn" }
      : { status: "queued", reason: "attention changed before queued delivery" });
    expect(writes).toBe(0);
    attention = boundary === "host preparation";
    await queue.drain();
    expect((await verdicts[1]!.promise).status).toBe("delivered");
    expect(writes).toBe(1);
    expect(interrupts).toBe(0);
  },
);

for (const policy of ["queue", "steer-or-queue", "interrupt-active"] as const) {
  for (const boundary of ["journal", "host preparation"] as const) {
    test.each([
      ["turn end", "turn-one", null],
      ["turn start", null, "turn-two"],
      ["turn replacement", "turn-one", "turn-two"],
    ] as const)(`an operator ${policy} send retries a %s during ${boundary}`, async (_change, initial, next) => {
      let turnId: string | null = initial;
      let changed = false;
      let status = "queued" as StructuredDeliveryTransition;
      const writes: Array<string | null> = [];
      const changeTurn = () => { if (!changed) { turnId = next; changed = true; } };
      const health = (): HostState => ({ ...idleState(), status: turnId ? "active" : "idle", activeTurnRef: turnId });
      const adapter = Object.assign(host(async (entry, _dispatch, authorize) => {
        if (boundary === "host preparation") {
          await Promise.resolve();
          changeTurn();
        }
        authorize?.();
        if (entry.expectedTurnId !== turnId) return { outcome: "rejected", reason: "stale-turn" };
        writes.push(turnId);
        return { outcome: "queued-next-turn", turnId: turnId ?? "started-turn" };
      }), {
        supportsSteer: false,
        supportsQueuedSend: true,
        sendWaitsForRunningTurn: policy === "interrupt-active",
        acceptsInputDuringTurn: true,
        health: async () => health(),
        agentControlState: () => hostControlFactsFromHealth(health()),
      });
      const queue = new StructuredDeliveryQueue({
        effects: async () => [{
          id: "effect:send", kind: "runtime.send", eventSeq: 1,
          payload: { operationId: "send", conversationId: "conversation-one", text: "Follow-up", policy, origin: { kind: "operator" } },
        }],
        status: async () => ({ status }),
        transition: async (_id, nextStatus) => {
          status = nextStatus;
          if (nextStatus === "delivering" && boundary === "journal") changeTurn();
        },
      }, () => adapter);
      try {
        await queue.drain();
        expect(status).toBe("queued");
        expect(writes).toEqual([]);
        await queue.drain();
        expect(status).toBe("delivered");
        expect(writes).toEqual([next]);
      } finally { queue.retire(); }
    });
  }
}

for (const kind of ["interrupt", "answer"] as const) {
  test.each([
    ["retirement during its delivering write", "pending"],
    ["update handoff during its delivering write", "pending"],
    ["update handoff before its first drain", "pending"],
    ["update handoff before its first drain", "resolved before adoption"],
    ["update handoff before its first drain", "resolved during successor's delivering write"],
    ["Viewer exits after its delivering write", "pending"],
  ] as const)(
    `the journaled ${kind} control rechecks its target after %s (%s)`,
    async (handoff, target) => {
      setSystemTime(new Date("2026-11-25T00:00:00Z"));
      const crashed = handoff === "Viewer exits after its delivering write";
      const root = crashed ? fs.mkdtempSync(path.join(os.tmpdir(), "control-replay-")) : null;
      const filename = root ? path.join(root, "journal.sqlite") : ":memory:";
      let journal = new RuntimeJournal(filename, { structuredHosts: true });
      const conversationId = "conversation-one";
      const operationId = "control";
      const sessionKey = { engine: "codex", sessionId: "session-one" } as const;
      const heldAtAdmission = handoff === "update handoff before its first drain";
      const pending = target === "pending";
      let held = heldAtAdmission;
      let writer = "writer:1";
      let targetPending = true;
      const request = {};
      const resolution = { behavior: "allow" };
      const writes: unknown[][] = [];
      const adapter = Object.assign(host(async () => { throw new Error("expected a control"); }), {
        agentControlState: () => hostControlFactsFromHealth({
          ...idleState(), status: kind === "answer" || targetPending ? "active" : "idle",
          activeTurnRef: kind === "answer" || targetPending ? "turn-one" : null,
          pendingAttention: targetPending ? ["permission-one"] : [],
        }),
        agentAttentionRequest: (id: string) => targetPending && id === "permission-one" ? request : undefined,
        interrupt: async (turnId: string) => { writes.push(["interrupt", turnId]); },
        answer: async (id: string, value: unknown) => { writes.push(["answer", id, value]); },
      });
      const publishHost = () => journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
        conversationId, sessionKey, hostKind: "codex-app-server", host: "hosted",
        turn: kind === "answer" || targetPending ? "running" : "idle",
        activeTurnId: kind === "answer" || targetPending ? "turn-one" : null,
        writerClaim: writer, provenance: "structured", capabilities: { steer: true, structuredAttention: true },
      } });
      const effects = () => journal.effectBatch(100, [`runtime.${kind}`]);
      const port: StructuredDeliveryQueuePort = {
        effects: async () => effects(),
        status: async id => journal.operationResult(id)?.receipt ?? null,
        hostClaim: async () => writer,
        currentHostClaim: () => writer,
        currentHostSessionKey: () => sessionKey,
        handoffHeld: () => held,
        transition: async (id, next, details, options) => {
          journal.transitionOperation(id, next, details, options);
          if (next !== "delivering") return;
          if (writer === "writer:1") {
            if (handoff === "retirement during its delivering write") queue.retire();
            else held = true;
          } else if (target === "resolved during successor's delivering write") targetPending = false;
        },
      };
      const queue = new StructuredDeliveryQueue(port, () => adapter);
      const successor = new StructuredDeliveryQueue(port, () => adapter);
      try {
        publishHost();
        journal.append({ scope: { type: "session", id: conversationId }, kind: "attention", payload: {
          id: "permission-one", conversationId, kind: "question", state: "open", unowned: false,
          createdAt: new Date().toISOString(), request: { question: { prompt: "Proceed?" } }, turnId: "turn-one",
        } });
        const command = { conversationId, operationId, idempotencyKey: operationId };
        const admitted = journal.executeOperation(kind === "interrupt"
          ? { ...command, kind, turnId: "turn-one", origin: { kind: "operator" } }
          : { ...command, kind, attentionId: "permission-one", resolution });
        expect(admitted.receipt.status).toBe("pending");
        expect(effects()[0]?.payload.controlBinding).toEqual({ ...sessionKey, writerClaim: "writer:1" });
        if (crashed) {
          journal.transitionOperation(operationId, "delivering", {
            reason: "delivering-owner:previous-executor@writer:1",
            ...(kind === "interrupt" ? { turnId: "turn-one" } : {}),
          }, { fromStatuses: ["pending"] });
        } else {
          await queue.drain();
          expect(journal.operationResult(operationId)?.receipt).toMatchObject(heldAtAdmission
            ? { status: "pending" } : { status: "queued", reason: "automatic-update-handoff" });
        }
        expect(writes).toEqual([]);
        queue.retire();
        if (crashed) {
          journal.close();
          journal = new RuntimeJournal(filename, { structuredHosts: true });
          expect(journal.operationResult(operationId)?.receipt.status).toBe("delivering");
        }
        writer = "writer:2";
        targetPending = target !== "resolved before adoption";
        publishHost();
        held = false;
        await successor.drain();
        if (crashed) {
          expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");
          expect(writes).toEqual([]);
        }
        await successor.drain();
        expect(journal.operationResult(operationId)?.receipt).toMatchObject(pending
          ? { status: kind === "interrupt" ? "interrupted" : "answered" }
          : { status: "failed", reason: kind === "interrupt" ? "stale-turn" : "attention changed before dispatch" });
        expect(writes).toEqual(!pending ? [] : kind === "interrupt"
          ? [["interrupt", "turn-one"]] : [["answer", "permission-one", resolution]]);
      } finally {
        queue.retire();
        successor.retire();
        journal.close();
        if (root) fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
}

test("every regular drain reconciles the native queue before reading even an empty effect batch (#1674)", async () => {
  const order: string[] = [];
  const queue = new StructuredDeliveryQueue({
    nativeQueueReconcile: async () => { order.push("reconcile"); },
    effects: async () => { order.push("effects"); return []; },
    status: async () => null,
    transition: async () => {},
  }, () => null);
  await queue.drain();
  await queue.drain();
  expect(order).toEqual(["reconcile", "effects", "reconcile", "effects"]);
});

test("a durable queued turn waits while automatic restart admission is held", async () => {
  let held = true;
  let sends = 0;
  const queue = new StructuredDeliveryQueue({
    handoffHeld: () => held,
    effects: async () => [{ id: "effect:held", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "held", conversationId: "conversation-one", text: "queued input", policy: "queue" } }],
    status: async () => ({ status: "queued", revision: 1 }),
    hostClaim: async () => "owner:1",
    transition: async () => {},
  }, () => host(async () => { sends += 1; return { outcome: "turn-started", turnId: "turn-one" }; }));
  await queue.drain();
  expect(sends).toBe(0);
  held = false;
  await queue.drain();
  expect(sends).toBe(1);
});

test("a role-memory change during delivery admission prevents first-message dispatch", async () => {
  const collection = roleMemoryCollection(true)!;
  collection.boundedPatch(1, tx => tx.put({
    kind: "rule", id: "delivery-privacy-fence-test", scope: "machine", rule: "old privacy fixture",
    why: "", state: "active", hints: [], source: { project: "fixture", pipelineId: "fixture", stageId: "build",
      attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation-one" },
    createdAt: "2026-10-19T00:00:00Z", changedAt: "2026-10-19T00:00:00Z",
  }));
  const revision = crypto.createHash("sha256").update(storedLessonRevision()).digest("hex");
  const prompt = "filtered first message from the old revision";
  const transitions: Array<{ status: string; reason?: string | null }> = [];
  let sent = 0;
  let changed = false;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:role-privacy", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "spawn_message_privacy_fixture", conversationId: "conversation-one",
        text: prompt, policy: "queue", roleMemoryRevision: revision } }],
    status: async () => {
      if (!changed) {
        changed = true;
        collection.boundedPatch(1, tx => tx.put({
          kind: "rule", id: "delivery-privacy-fence-test", scope: "machine", rule: "new privacy fixture",
          why: "", state: "active", hints: [], source: { project: "fixture", pipelineId: "fixture", stageId: "build",
            attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation-one" },
          createdAt: "2026-10-19T00:00:00Z", changedAt: "2026-10-19T00:00:01Z",
        }));
      }
      return { status: "queued", revision: 1 };
    },
    hostClaim: async () => "owner:privacy",
    transition: async (_id, status, options) => { transitions.push({ status, reason: options?.reason }); },
  }, () => host(async entry => {
    sent += 1;
    expect(entry.text).toBe(prompt);
    return { outcome: "turn-started", turnId: "turn-privacy" };
  }));

  await queue.drain();
  expect(changed).toBe(true);
  expect(sent).toBe(0);
  expect(transitions).toContainEqual({ status: "failed", reason: ROLE_MEMORY_CHANGED_MESSAGE });
  expect(transitions.some(transition => transition.status === "uncertain")).toBe(false);
  await queue.drain();
  expect(sent).toBe(0);
});

test("a role-memory change after inbox binding fences the stale member", async () => {
  const collection = roleMemoryCollection(true)!;
  collection.boundedPatch(1, tx => tx.put({
    kind: "rule", id: "delivery-privacy-batch-test", scope: "machine", rule: "old batch privacy fixture",
    why: "", state: "active", hints: [], source: { project: "fixture", pipelineId: "fixture", stageId: "build",
      attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation-one" },
    createdAt: "2026-10-19T00:00:00Z", changedAt: "2026-10-19T00:00:00Z",
  }));
  const revision = crypto.createHash("sha256").update(storedLessonRevision()).digest("hex");
  let sent = 0;
  let changed = false;
  let running = true;
  const transitions: Array<{ id: string; status: string; reason?: string | null }> = [];
  const statuses = new Map(["spawn_message_one", "spawn_message_two"].map(id => [id,
    { status: "queued", revision: 1, admittedAt: "2026-10-20T00:00:00Z", reason: null as string | null, turnId: null as string | null }]));
  const queueHost = host(async (_entry, _proof, authorize) => {
    authorize?.();
    sent++;
    return { outcome: "turn-started", turnId: "turn-privacy-batch" };
  });
  Object.assign(queueHost, { supportsSteer: false, coalescesQueuedInput: true, sendWaitsForRunningTurn: true, supportsQueuedSend: false });
  queueHost.health = async () => ({ ...idleState(), ...(running ? { status: "active" as const, activeTurnRef: "incumbent" } : {}) });
  const queue = new StructuredDeliveryQueue({
    effects: async () => ["one", "two"].map((id, index) => ({ id: `effect:${id}`, kind: "runtime.send" as const,
      eventSeq: index + 1, payload: { kind: "send" as const, operationId: `spawn_message_${id}`, conversationId: "conversation-one",
        text: id, policy: "queue" as const, roleMemoryRevision: revision } })),
    status: async id => statuses.get(id) ?? null,
    hostClaim: async () => "owner:privacy-batch",
    coalescesConversation: () => true,
    bindDeliveryBatch: async () => {
      if (!changed) {
        changed = true;
        collection.boundedPatch(1, tx => tx.put({
          kind: "rule", id: "delivery-privacy-batch-test", scope: "machine", rule: "new batch privacy fixture",
          why: "", state: "active", hints: [], source: { project: "fixture", pipelineId: "fixture", stageId: "build",
            attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation-one" },
          createdAt: "2026-10-19T00:00:00Z", changedAt: "2026-10-19T00:00:01Z",
        }));
      }
      return true;
    },
    transition: async (id, status, details) => {
      transitions.push({ id, status, reason: details?.reason });
      statuses.set(id, { ...statuses.get(id)!, ...details, status, revision: statuses.get(id)!.revision + 1 });
    },
  }, () => queueHost);
  try {
    await queue.drain();
    running = false;
    await queue.drain();
    expect(changed, JSON.stringify({ transitions })).toBe(true);
    expect(sent).toBe(0);
    expect(transitions).toContainEqual({ id: "spawn_message_one", status: "failed", reason: ROLE_MEMORY_CHANGED_MESSAGE });
    expect(transitions).not.toContainEqual(expect.objectContaining({ status: "uncertain" }));
  } finally {
    collection.boundedPatch(1, tx => tx.delete("r:delivery-privacy-batch-test"));
  }
});

test.each(["delivered", "uncertain", "delivering", "privacy-unreadable", "ordinary-send", "delivery-auto-retry", "retry-handoff", "legacy-handoff", "retry-race", "refusal-status-unreadable", "refusal-status-missing", "read-retry", "delivery-wins", "uncertainty-wins"] as const)(
  "stale privacy fencing preserves durable %s evidence", async mode => {
    setSystemTime(new Date("2026-10-29T00:00:00Z"));
    const privacyFile = roleMemoryCollection(true)!.filename;
    // The isolated state and temp roots can live on different filesystems.
    const root = fs.mkdtempSync(path.join(path.dirname(privacyFile), "delivery-privacy-evidence-"));
    const filename = path.join(root, "runtime.sqlite");
    let journal = new RuntimeJournal(filename, { structuredHosts: true });
    const unavailablePrivacy = path.join(root, "privacy.sqlite");
    const operationId = mode === "ordinary-send" ? "ordinary-delivery" : "spawn_message_privacy_evidence";
    const changePrivacy = () => {
      roleMemoryCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "rule", id: "delivery-privacy-fence-test",
        scope: "machine", rule: "changed privacy evidence", why: "", state: "active", hints: [],
        source: { project: "fixture", pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder",
          fixRound: false, conversationId: "conversation_privacy_evidence" },
        createdAt: "2026-10-19T00:00:00Z", changedAt: "2026-10-19T00:00:01Z" }));
    };
    try {
      journal.append({ scope: { type: "session", id: "conversation_privacy_evidence" }, kind: "session-status", payload: {
        conversationId: "conversation_privacy_evidence", sessionKey: { engine: "codex",
          sessionId: ["00000000", "0000", "4000", "8000", "000000000001"].join("-") },
        hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null, provenance: "structured",
        capabilities: { steer: true, structuredAttention: true },
      } });
      journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
        conversationId: "conversation_privacy_evidence", text: "durable input", policy: "queue",
        ...(mode !== "ordinary-send" ? { roleMemoryRevision: roleMemoryRevisionToken() } : {}),
      });
      const effects = journal.effectBatch(100, ["runtime.send"]);
      expect(effects).toHaveLength(1);
      if (mode === "delivered" || mode === "uncertain" || mode === "delivering") {
        journal.transitionOperation(operationId, "delivering", { reason: "delivering-owner:earlier@owner:old" });
        if (mode !== "delivering") journal.transitionOperation(operationId, mode, { reason: "prior native outcome" });
      }
      if (mode === "delivery-auto-retry" || mode === "retry-handoff") {
        journal.transitionOperation(operationId, "delivering");
        journal.transitionOperation(operationId, "queued", { reason: "delivery-auto-retry" });
      }
      if (mode === "retry-handoff") {
        let held = false;
        const handoff = new StructuredDeliveryQueue({
          effects: async () => journal.effectBatch(100, ["runtime.send"]),
          status: async id => journal.operationResult(id)?.receipt ?? null,
          hostClaim: async () => "owner:handoff",
          handoffHeld: () => held,
          transition: async (id, status, details, options) => {
            journal.transitionOperation(id, status, details, options);
            if (status === "delivering") held = true;
          },
        }, () => host(async () => { throw new Error("handoff must prevent dispatch"); }));
        await handoff.drain();
        expect(journal.operationResult(operationId)?.receipt).toMatchObject({ status: "queued", reason: "automatic-update-handoff" });
      }
      if (mode === "legacy-handoff") {
        journal.transitionOperation(operationId, "delivering");
        journal.transitionOperation(operationId, "queued", { reason: "delivery-auto-retry" });
        journal.transitionOperation(operationId, "delivering");
        journal.transitionOperation(operationId, "queued", { reason: "automatic-update-handoff" });
      }
      journal.close();
      if (mode === "legacy-handoff") {
        const database = new Database(filename);
        try {
          database.query("UPDATE operations SET receipt_json = json_remove(receipt_json, '$.deliveryUnverified') WHERE operation_id = ?").run(operationId);
        } finally { database.close(); }
      }
      journal = new RuntimeJournal(filename, { structuredHosts: true });
      if (mode === "legacy-handoff") {
        const forged = { deliveryUnverified: false } as unknown as import("./contracts").RuntimeTransitionDetails;
        expect(() => journal.transitionOperation(operationId, "delivering", forged)).toThrow("runtime delivery evidence cannot be cleared");
        expect(journal.operationResult(operationId)?.receipt.deliveryUnverified).toBeUndefined();
      }
      if (mode === "privacy-unreadable") {
        // Exercise an actual store-read refusal with the fixture's own file.
        fs.renameSync(privacyFile, unavailablePrivacy);
      } else if (mode !== "read-retry") {
        changePrivacy();
      }
      let sends = 0;
      let refuseStatus = false;
      let refusedReads = 0;
      const queue = new StructuredDeliveryQueue({
        // A stale page retained across restart must still consult the receipt.
        effects: async () => effects,
        status: async id => {
          if (refuseStatus) {
            refuseStatus = false;
            refusedReads++;
            if (mode === "refusal-status-missing") return null;
            throw new Error("receipt temporarily unreadable");
          }
          return journal.operationResult(id)?.receipt ?? null;
        },
        hostClaim: async () => "owner:current",
        transition: async (id, status, details, options) => {
          if (mode === "retry-race" && status === "delivering") {
            // A peer's ambiguous send completes its requeue after our status
            // snapshot, but before our pending/queued compare-and-set wins.
            journal.transitionOperation(id, "delivering");
            const retry: import("./contracts").RuntimeTransitionDetails = { reason: "delivery-auto-retry", deliveryUnverified: true };
            journal.transitionOperation(id, "queued", retry);
          }
          if (status === "failed" && (mode === "delivery-wins" || mode === "uncertainty-wins")) {
            journal.transitionOperation(id, mode === "delivery-wins" ? "delivered" : "uncertain", { reason: "native winner" });
          }
          journal.transitionOperation(id, status, details, options);
          if ((mode === "refusal-status-unreadable" || mode === "refusal-status-missing") && status === "delivering") refuseStatus = true;
        },
      }, () => host(async () => {
        sends++;
        if (mode === "read-retry") {
          changePrivacy();
          throw new Error("request timed out: thread/read");
        }
        return { outcome: "turn-started", turnId: "ordinary-turn" };
      }));
      await queue.drain();
      await queue.drain();
      const receipt = journal.operationResult(operationId)!.receipt;
      if (mode === "refusal-status-unreadable" || mode === "refusal-status-missing") expect(refusedReads).toBe(1);
      expect(sends).toBe(mode === "ordinary-send" || mode === "read-retry" ? 1 : 0);
      expect(receipt.status).toBe(["delivered", "ordinary-send", "delivery-wins"].includes(mode) ? "delivered" : "uncertain");
      if (mode !== "ordinary-send") expect(receipt.reason).not.toBe(ROLE_MEMORY_CHANGED_MESSAGE);
    } finally {
      if (fs.existsSync(unavailablePrivacy)) fs.renameSync(unavailablePrivacy, privacyFile);
      journal.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("only the first journal admission under a known claim supplies first-dispatch evidence", async () => {
  for (const [revision, claim] of [[1, "owner:1"], [2, "owner:1"], [undefined, "owner:1"], [1, null], [1, "?"]] as const) {
    const seen: Array<FirstDispatchEvidence | undefined> = [];
    const queue = new StructuredDeliveryQueue({
      effects: async () => [{id: "effect:fresh", kind: "runtime.send", eventSeq: 1,
        payload: {kind: "send", operationId: "fresh", conversationId: "conversation-one", text: "fresh input", policy: "queue", firstDispatch: true}}],
      status: async () => ({status: "queued", revision}),
      hostClaim: async () => claim,
      transition: async () => {},
    }, () => host(async (_entry, proof) => {
      seen.push(proof);
      return {outcome: "turn-started", turnId: "turn-one"};
    }));
    await queue.drain();
    expect(seen).toEqual([revision === 1 && claim && claim !== "?" ? {operationId: "fresh", writerClaim: claim, firstDispatch: true} : undefined]);
  }
});

test("retry evidence binds to the resolved host generation before delivery starts", async () => {
  const order: string[] = [];
  const engine = host(async () => {
    order.push("host-send");
    return { outcome: "turn-started", turnId: "turn-successor" };
  });
  engine.health = async () => idleState("generation-successor");
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:retry-generation", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "retry-generation", conversationId: "conversation-one", text: "retry", policy: "queue" } }],
    status: async () => ({ status: "queued", revision: 1 }),
    hostClaim: async () => "owner:1",
    bindDeliveryGeneration: async (operationId, generationId) => {
      order.push(`bind:${operationId}:${generationId}`);
      return true;
    },
    transition: async (_id, status) => { if (status === "delivering") order.push("delivering"); },
  }, () => engine);

  await queue.drain();
  expect(order).toEqual([
    "bind:retry-generation:generation-successor",
    "delivering",
    "host-send",
  ]);
});

test("a read retry never reuses first-dispatch evidence", async () => {
  const seen: Array<FirstDispatchEvidence | undefined> = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{id: "effect:fresh", kind: "runtime.send", eventSeq: 1,
      payload: {kind: "send", operationId: "fresh", conversationId: "conversation-one", text: "fresh input", policy: "queue"}}],
    status: async () => ({status: "queued", revision: 1}), hostClaim: async () => "owner:1", transition: async () => {},
  }, () => host(async (_entry, proof) => {
    seen.push(proof);
    if (seen.length === 1) throw new Error("thread/read timed out");
    return {outcome: "turn-started", turnId: "turn-one"};
  }));
  await queue.drain();
  expect(seen).toEqual([{operationId: "fresh", writerClaim: "owner:1", firstDispatch: true}, undefined]);
});

test("interrupt-only waits retain first-dispatch evidence only under the same writer claim", async () => {
  for (const changeClaim of [false, true]) {
    let active = true;
    let claim = "owner:1";
    let receipt = {status: "queued", revision: 1};
    const seen: Array<FirstDispatchEvidence | undefined> = [];
    const engine = host(async (_entry, proof) => { seen.push(proof); return {outcome: "turn-started", turnId: "next"}; });
    engine.health = async () => ({...idleState(), status: active ? "active" : "idle", activeTurnRef: active ? "old-turn" : null});
    const queue = new StructuredDeliveryQueue({
      effects: async () => [{id: "effect:interrupt", kind: "runtime.send", eventSeq: 1,
        payload: {kind: "send", operationId: "fresh", conversationId: "conversation-one", text: "fresh input", policy: "interrupt-active"}}],
      status: async () => ({...receipt}), hostClaim: async () => claim,
      transition: async (_id, status) => { receipt = {status, revision: receipt.revision + 1}; },
    }, () => engine);
    await queue.drain();
    expect(seen).toHaveLength(0);
    expect(receipt.status).toBe("queued");
    active = false;
    if (changeClaim) claim = "owner:2";
    await queue.drain();
    expect(seen).toEqual([changeClaim ? undefined : {operationId: "fresh", writerClaim: "owner:1", firstDispatch: true}]);
  }
});

test("structured delivery preserves queue order within one conversation", async () => {
  const sent: string[] = [];
  const transitions: Array<[string, string]> = [];
  const port: StructuredDeliveryQueuePort = {
    effects: async () => [
      {
        id: "effect:op-two",
        kind: "runtime.send",
        eventSeq: 12,
        payload: { kind: "send", operationId: "op-two", conversationId: "conversation-one", text: "second", idempotencyKey: "two", policy: "queue" },
      },
      {
        id: "effect:op-one",
        kind: "runtime.send",
        eventSeq: 11,
        payload: { kind: "send", operationId: "op-one", conversationId: "conversation-one", text: "first", idempotencyKey: "one", policy: "queue" },
      },
    ],
    transition: async (operationId, status) => {
      transitions.push([operationId, status]);
    },
  };
  const queue = new StructuredDeliveryQueue(port, () => host(async (entry) => {
    sent.push(entry.id);
    return { outcome: "turn-started", turnId: `turn-${entry.id}` };
  }));

  await queue.drain();

  expect(sent).toEqual(["op-one", "op-two"]);
  expect(transitions).toEqual([
    ["op-one", "delivering"],
    ["op-one", "delivered"],
    ["op-two", "delivering"],
    ["op-two", "delivered"],
  ]);
});

test("one conversation transition failure does not stop another conversation in the same pass", async () => {
  const sent: string[] = [];
  let targetRetryRequests = 0;
  const port: StructuredDeliveryQueuePort = {
    effects: async () => [
      {
        id: "effect:op-failing",
        kind: "runtime.send",
        eventSeq: 1,
        payload: { operationId: "op-failing", conversationId: "conversation-failing", text: "first", policy: "queue" },
      },
      {
        id: "effect:op-delivered",
        kind: "runtime.send",
        eventSeq: 2,
        payload: { operationId: "op-delivered", conversationId: "conversation-delivered", text: "second", policy: "queue" },
      },
    ],
    transition: async (operationId, status) => {
      if (operationId === "op-failing" && status === "delivering") {
        throw new Error("transition unavailable");
      }
    },
  };
  const queue = new StructuredDeliveryQueue(port, () => host(async (entry) => {
    sent.push(entry.id);
    return { outcome: "turn-started", turnId: `turn-${entry.id}` };
  }), undefined, () => {
    targetRetryRequests += 1;
  });

  await queue.drain();

  expect(sent).toEqual(["op-delivered"]);
  expect(queue.lastTargetError("conversation-failing")).toBe("transition unavailable");
  expect(targetRetryRequests).toBe(1);
});

test("an all-target failure is left to the pass-level retry path", async () => {
  let targetRetryRequests = 0;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-failing",
      kind: "runtime.send",
      eventSeq: 1,
      payload: { operationId: "op-failing", conversationId: "conversation-failing", text: "first", policy: "queue" },
    }],
    transition: async () => { throw new Error("transition unavailable"); },
  }, () => host(async () => ({ outcome: "turn-started", turnId: "turn-unexpected" })), undefined, () => {
    targetRetryRequests += 1;
  });

  await expect(queue.drain()).rejects.toThrow("structured delivery failed for every target: transition unavailable");

  expect(targetRetryRequests).toBe(0);
});

test("one malformed effect transition failure does not stop another conversation", async () => {
  const sent: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      {
        id: "effect:op-malformed",
        kind: "runtime.send",
        eventSeq: 1,
        payload: {
          operationId: "op-malformed",
          conversationId: "conversation-malformed",
          text: "malformed",
          contentDigest: "invalid",
        },
      },
      {
        id: "effect:op-ready",
        kind: "runtime.send",
        eventSeq: 2,
        payload: { operationId: "op-ready", conversationId: "conversation-ready", text: "ready", policy: "queue" },
      },
    ],
    transition: async (operationId, status) => {
      if (operationId === "op-malformed" && status === "failed") throw new Error("transition unavailable");
    },
  }, () => host(async (entry) => {
    sent.push(entry.id);
    return { outcome: "turn-started", turnId: "turn-ready" };
  }));

  await queue.drain();

  expect(sent).toEqual(["op-ready"]);
});

test("a malformed effect blocks later delivery only within its conversation", async () => {
  const sent: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      {
        id: "effect:op-malformed",
        kind: "runtime.send",
        eventSeq: 1,
        payload: {
          operationId: "op-malformed",
          conversationId: "conversation-blocked",
          text: "malformed",
          contentDigest: "invalid",
        },
      },
      {
        id: "effect:op-blocked",
        kind: "runtime.send",
        eventSeq: 2,
        payload: { operationId: "op-blocked", conversationId: "conversation-blocked", text: "blocked", policy: "queue" },
      },
      {
        id: "effect:op-ready",
        kind: "runtime.send",
        eventSeq: 3,
        payload: { operationId: "op-ready", conversationId: "conversation-ready", text: "ready", policy: "queue" },
      },
    ],
    transition: async (operationId, status) => {
      if (operationId === "op-malformed" && status === "failed") throw new Error("transition unavailable");
    },
  }, () => host(async (entry) => {
    sent.push(entry.id);
    return { outcome: "turn-started", turnId: "turn-ready" };
  }));

  await queue.drain();

  expect(sent).toEqual(["op-ready"]);
});

test("an effect-page failure remains available to a queued conversation deadline", async () => {
  const queue = new StructuredDeliveryQueue({
    effects: async () => { throw new Error("runtime host request timed out"); },
    transition: async () => {},
  }, () => null);

  await expect(queue.drain()).rejects.toThrow("runtime host request timed out");

  expect(queue.lastTargetError("conversation-pending")).toBe("runtime host request timed out");
});

test("an uncertain operation already held by a pass is skipped", async () => {
  const transitions: string[] = [];
  const sent: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-uncertain",
      kind: "runtime.send",
      eventSeq: 1,
      payload: { operationId: "op-uncertain", conversationId: "conversation-one", text: "settled", policy: "queue" },
    }],
    status: async () => ({ status: "uncertain", reason: "delivery outcome is unverified" }),
    transition: async (operationId) => {
      transitions.push(operationId);
      throw new Error("runtime operation transition is invalid");
    },
  }, () => host(async (entry) => {
    sent.push(entry.id);
    return { outcome: "turn-started", turnId: "turn-unexpected" };
  }));

  await queue.drain();

  expect(transitions).toEqual([]);
  expect(sent).toEqual([]);
});

test("a dead-host requeue refused after terminal settlement does not fail the pass", async () => {
  let status = "queued";
  let recoveries = 0;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-settled-during-pass",
      kind: "runtime.send",
      eventSeq: 1,
      payload: { operationId: "op-settled-during-pass", conversationId: "conversation-one", text: "settled", policy: "queue" },
    }],
    status: async () => ({ status, reason: status === "uncertain" ? "delivery outcome is unverified" : null }),
    transition: async (_operationId, next) => {
      if (next !== "queued") return;
      status = "uncertain";
      throw new Error("runtime operation transition is invalid");
    },
  }, () => null, undefined, undefined, async () => {
    recoveries += 1;
    return false;
  });

  await queue.drain();

  expect(recoveries).toBe(0);
});

test("an account pick carries the sends it holds back that no host was handed, and only those", async () => {
  /* 2026-10-07, run 3: the send behind the pick was claimed on the old
     account, and the switch waited for it while it waited for the switch. */
  const carried: Array<readonly string[] | undefined> = [];
  const receipts: Record<string, { status: string; revision: number }> = {
    "pick-b": { status: "queued", revision: 1 },
    "never-dispatched": { status: "queued", revision: 1 },
    "dispatched-before": { status: "queued", revision: 3 },
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      { id: "effect:pick-b", kind: "runtime.reconfigure", eventSeq: 1,
        payload: { operationId: "pick-b", conversationId: "conversation-one", model: "claude-haiku-4-5", effort: "low", fast: false, accountId: "account-b" } },
      { id: "effect:dispatched-before", kind: "runtime.send", eventSeq: 2,
        payload: { kind: "send", operationId: "dispatched-before", conversationId: "conversation-one", text: "earlier", policy: "queue" } },
      { id: "effect:never-dispatched", kind: "runtime.send", eventSeq: 3,
        payload: { kind: "send", operationId: "never-dispatched", conversationId: "conversation-one", text: "Second message", policy: "interrupt-active" } },
    ],
    status: async (operationId) => receipts[operationId] ?? null,
    transition: async () => {},
  }, () => host(async () => ({ outcome: "turn-started", turnId: "turn-one" })), undefined, () => {}, undefined, async (_effect, ownership) => {
    carried.push(ownership.carriedSends);
    return "pending";
  });

  await queue.drain();

  expect(carried).toEqual([["never-dispatched"]]);
});

test("a switch refused the registry writer goes back to queued with the reason the composer shows", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      { id: "effect:pick-b", kind: "runtime.reconfigure", eventSeq: 1,
        payload: { operationId: "pick-b", conversationId: "conversation-one", model: "claude-haiku-4-5", effort: "low", fast: false, accountId: "account-b" } },
      { id: "effect:carried", kind: "runtime.send", eventSeq: 2,
        payload: { kind: "send", operationId: "carried", conversationId: "conversation-one", text: "Second message", policy: "queue" } },
    ],
    status: async () => ({ status: "queued", revision: 1 }),
    transition: async (operationId, next, details) => { transitions.push([operationId, next, details?.reason]); },
  }, () => host(async () => ({ outcome: "turn-started", turnId: "turn-one" })), undefined, () => {}, undefined, async () => "writer-busy");

  await queue.drain();

  expect(transitions).toEqual([["pick-b", "applying", undefined], ["pick-b", "queued", "switch-writer-busy"]]);
});

test("a busy structured turn keeps reconfigure queued and applies it before later messages", async () => {
  const actions: string[] = [];
  const terminal = new Set<string>();
  let retries = 0;
  let active = true;
  const currentHost = host(async (entry) => {
    actions.push(`send:${entry.id}`);
    return { outcome: "turn-started", turnId: `turn-${entry.id}` };
  });
  currentHost.health = async () => ({
    ...idleState(),
    status: active ? "active" : "idle",
    activeTurnRef: active ? "turn-current" : null,
  });
  const effects = [
    {
      id: "effect:switch-model",
      kind: "runtime.reconfigure",
      eventSeq: 1,
      payload: {
        operationId: "switch-model", conversationId: "conversation-one",
        model: "gpt-5.6-sol", effort: "high", fast: false,
      },
    },
    {
      id: "effect:message-after-switch",
      kind: "runtime.send",
      eventSeq: 2,
      payload: { operationId: "message-after-switch", conversationId: "conversation-one", text: "next", policy: "queue" },
    },
  ];
  const queue = new StructuredDeliveryQueue({
    effects: async () => effects.filter((effect) => !terminal.has(String(effect.payload.operationId))),
    status: async () => ({ status: "queued", admittedAt: new Date().toISOString() }),
    transition: async (operationId, status) => {
      actions.push(`${status}:${operationId}`);
      if (status === "applied" || status === "failed" || status === "delivered") terminal.add(operationId);
    },
  }, () => currentHost, undefined, () => {
    retries += 1;
  }, undefined, async (effect) => {
    actions.push(`reconfigure:${effect.model}:${effect.effort}`);
  });

  await queue.drain();
  expect(actions).toEqual([]);
  expect(retries).toBe(1);

  active = false;
  await queue.drain();
  expect(retries).toBe(1);
  expect(actions).toEqual([
    "applying:switch-model",
    "reconfigure:gpt-5.6-sol:high",
    "applied:switch-model",
    "delivering:message-after-switch",
    "send:message-after-switch",
    "delivered:message-after-switch",
  ]);
});

test("queued reconfigures are last-write-wins with one host restart", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const applied: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      {
        id: "effect:switch-one", kind: "runtime.reconfigure", eventSeq: 1,
        payload: { operationId: "switch-one", conversationId: "conversation-one", model: "gpt-5.5", effort: "high", fast: false },
      },
      {
        id: "effect:switch-two", kind: "runtime.reconfigure", eventSeq: 2,
        payload: { operationId: "switch-two", conversationId: "conversation-one", model: "gpt-5.6-sol", effort: "xhigh", fast: true },
      },
    ],
    transition: async (operationId, status, details) => { transitions.push([operationId, status, details?.reason]); },
  }, () => host(async () => ({ outcome: "turn-started", turnId: "unused" })), undefined, undefined, undefined, async (effect) => {
    applied.push(effect.operationId);
  });

  await queue.drain();

  expect(applied).toEqual(["switch-two"]);
  expect(transitions).toEqual([
    ["switch-one", "failed", "superseded"],
    ["switch-two", "applying", undefined],
    ["switch-two", "applied", undefined],
  ]);
});

test("a reconfigure whose registry write the lock refused stays listed, neither failed nor applied", async () => {
  /* docs/design/delivery-progress-and-drain.md, C3. */
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let holds = 0;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:switch-busy", kind: "runtime.reconfigure", eventSeq: 1,
      payload: { operationId: "switch-busy", conversationId: "conversation-one", model: "gpt-5.6-sol", effort: "high", fast: false },
    }],
    transition: async (operationId, status, details) => { transitions.push([operationId, status, details?.reason]); },
    holdForFailedSwitch: () => { holds += 1; },
  }, () => host(async () => ({ outcome: "turn-started", turnId: "unused" })), undefined, undefined, undefined, async () => {
    throw new Error(REGISTRY_WRITER_BUSY);
  });
  await queue.drain();
  expect(transitions).toEqual([
    ["switch-busy", "applying", undefined],
    ["switch-busy", "queued", REGISTRY_WRITER_BUSY],
  ]);
  expect(holds).toBe(0);
});

test("a reconfigure admitted during an active apply supersedes it before publication", async () => {
  const effects = [{
    id: "effect:switch-b",
    kind: "runtime.reconfigure",
    eventSeq: 10,
    payload: { operationId: "switch-b", conversationId: "conversation-one", model: "gpt-5.6-sol", effort: "high", fast: false, accountId: "b" },
  }, {
    /* An account switch moves the conversation when a message engages it (#1846). */
    id: "effect:message-engaging",
    kind: "runtime.send",
    eventSeq: 9,
    payload: { operationId: "message-engaging", conversationId: "conversation-one", text: "continue", policy: "queue" },
  }];
  const terminal = new Set<string>();
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const applied: string[] = [];
  let releaseB!: () => void;
  let enteredB!: () => void;
  const bGate = new Promise<void>((resolve) => { releaseB = resolve; });
  const bEntered = new Promise<void>((resolve) => { enteredB = resolve; });
  const queue = new StructuredDeliveryQueue({
    effects: async () => effects.filter((item) => !terminal.has(String(item.payload.operationId))),
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
      if (status === "applied" || status === "failed") terminal.add(operationId);
    },
  }, () => null, undefined, undefined, undefined, async (effect, ownership) => {
    if (effect.operationId === "switch-b") {
      enteredB();
      await bGate;
    }
    if (!await ownership.isCurrent()) throw new Error("superseded");
    applied.push(effect.operationId);
  });

  const firstDrain = queue.drain();
  await bEntered;
  effects.push({
    id: "effect:switch-c",
    kind: "runtime.reconfigure",
    eventSeq: 11,
    payload: { operationId: "switch-c", conversationId: "conversation-one", model: "gpt-5.6-terra", effort: "xhigh", fast: true, accountId: "c" },
  });
  const rerun = queue.drain();
  releaseB();
  await Promise.all([firstDrain, rerun]);

  expect(applied).toEqual(["switch-c"]);
  expect(transitions.filter(([operationId]) => operationId.startsWith("switch-"))).toEqual([
    ["switch-b", "applying", undefined],
    ["switch-b", "failed", "superseded"],
    ["switch-c", "applying", undefined],
    ["switch-c", "applied", undefined],
  ]);
});

test("a dead host applies pending reconfigure before queued delivery recovery", async () => {
  const actions: string[] = [];
  let recovered = false;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      {
        id: "effect:switch-after-crash", kind: "runtime.reconfigure", eventSeq: 1,
        payload: { operationId: "switch-after-crash", conversationId: "conversation-one", model: "claude-opus-4-6", effort: "high", fast: null },
      },
      {
        id: "effect:message-after-crash", kind: "runtime.send", eventSeq: 2,
        payload: { operationId: "message-after-crash", conversationId: "conversation-one", text: "continue", policy: "queue" },
      },
    ],
    transition: async (operationId, status) => { actions.push(`${status}:${operationId}`); },
  }, () => recovered ? host(async (entry) => {
    actions.push(`send:${entry.id}`);
    return { outcome: "turn-started", turnId: "turn-recovered" };
  }) : null, undefined, undefined, undefined, async () => {
    actions.push("recover");
    recovered = true;
  });

  await queue.drain();

  expect(actions).toEqual([
    "applying:switch-after-crash",
    "recover",
    "applied:switch-after-crash",
    "delivering:message-after-crash",
    "send:message-after-crash",
    "delivered:message-after-crash",
  ]);
});

test("a runtime settings snapshot on the durable effect rides the queue entry to the host (issue #390 §10)", async () => {
  const entries: QueueEntry[] = [];
  const failures: string[] = [];
  const port: StructuredDeliveryQueuePort = {
    effects: async () => [
      {
        id: "effect:op-runtime",
        kind: "runtime.send",
        eventSeq: 1,
        payload: {
          kind: "send", operationId: "op-runtime", conversationId: "conversation-one",
          text: "run at ultra", idempotencyKey: "one", policy: "queue",
          runtime: { effort: "ultra", fast: true },
        },
      },
      {
        id: "effect:op-plain",
        kind: "runtime.send",
        eventSeq: 2,
        payload: {
          kind: "send", operationId: "op-plain", conversationId: "conversation-one",
          text: "host defaults", idempotencyKey: "two", policy: "queue",
          /* A malformed snapshot drops silently and the message itself delivers
             (#390 §10). Admission validated this payload with the same parser,
             so a blemish on a durable record describes a record no admission
             produced — and failing the message over it loses the one thing the
             outbox exists to keep. */
          runtime: "ultra",
        },
      },
    ],
    transition: async (id, status) => { if (status === "failed") failures.push(id); },
  };
  const queue = new StructuredDeliveryQueue(port, () => host(async (entry) => {
    entries.push(entry);
    return { outcome: "turn-started", turnId: `turn-${entry.id}` };
  }));

  await queue.drain();

  expect(entries).toHaveLength(2);
  expect(entries[0]!.runtime).toEqual({ effort: "ultra", fast: true });
  expect(entries[1]!.runtime).toBeUndefined();
  expect(failures).toEqual([]);
});

test("a per-turn service tier on the durable effect rides the queue entry too (#1629)", async () => {
  /* Native's `turn/start` takes `serviceTier` and `serviceTierForTurn`, so the
     durable reader has to carry them — the reason it validates with the same
     parser admission uses rather than the older three-field reader. */
  const entries: QueueEntry[] = [];
  const port: StructuredDeliveryQueuePort = {
    effects: async () => [{
      id: "effect:op-tier",
      kind: "runtime.send",
      eventSeq: 1,
      payload: {
        kind: "send", operationId: "op-tier", conversationId: "conversation-one",
        text: "priority please", idempotencyKey: "tier", policy: "queue",
        runtime: { serviceTierForTurn: "priority", serviceTier: null },
      },
    }],
    transition: async () => {},
  };
  const queue = new StructuredDeliveryQueue(port, () => host(async (entry) => {
    entries.push(entry);
    return { outcome: "turn-started", turnId: "turn-tier" };
  }));
  await queue.drain();
  expect(entries[0]!.runtime).toEqual({ serviceTier: null, serviceTierForTurn: "priority" });
});

test("unrelated outbox effects cannot starve structured message delivery", async () => {
  const allEffects = [
    ...Array.from({ length: 100 }, (_, index) => ({
      id: `effect:spawn-${index}`,
      kind: "runtime.spawn",
      eventSeq: index + 1,
      payload: { operationId: `spawn-${index}` },
    })),
    {
      id: "effect:op-after-spawns",
      kind: "runtime.send",
      eventSeq: 101,
      payload: { operationId: "op-after-spawns", conversationId: "conversation-one", text: "deliver me", policy: "queue" },
    },
  ];
  const requestedKinds: Array<readonly string[]> = [];
  const sent: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async (kinds?: readonly string[]) => {
      requestedKinds.push(kinds ?? []);
      return allEffects.filter((effect) => !kinds || kinds.includes(effect.kind)).slice(0, 100);
    },
    transition: async () => {},
  }, () => host(async (entry) => {
    sent.push(entry.id);
    return { outcome: "turn-started", turnId: "turn-after-spawns" };
  }));

  await queue.drain();

  expect(requestedKinds).toEqual([[
    "runtime.native-queue",
    "runtime.send",
    "runtime.steer",
    /* #1560: injection is drained in the same pass as every other message
       effect, so it cannot be starved by control traffic either. */
    "runtime.inject",
    "runtime.answer",
    "runtime.interrupt",
    "runtime.kill",
    "runtime.kill-boundary",
    "runtime.reconfigure",
    "runtime.compact",
  ]]);
  expect(sent).toEqual(["op-after-spawns"]);
});

test("a full page from one busy conversation cannot hide a later ready conversation", async () => {
  const effects = [
    ...Array.from({ length: 100 }, (_, index) => ({
      id: `effect:blocked-${index}`,
      kind: "runtime.send",
      eventSeq: index + 1,
      payload: {
        operationId: `blocked-${index}`,
        conversationId: "conversation-blocked",
        text: `blocked ${index}`,
        policy: "queue",
      },
    })),
    {
      id: "effect:ready-101",
      kind: "runtime.send",
      eventSeq: 101,
      payload: {
        operationId: "ready-101",
        conversationId: "conversation-ready",
        text: "deliver me",
        policy: "queue",
      },
    },
  ];
  const sent: string[] = [];
  let busySends = 0;
  const busyHost = host(async () => {
    busySends += 1;
    return { outcome: "turn-started", turnId: "unexpected" };
  });
  busyHost.health = async () => ({ ...idleState("session-blocked"), status: "active", activeTurnRef: "turn-blocked" });
  const queue = new StructuredDeliveryQueue({
    effects: async (_kinds, afterEventSeq = 0) => effects
      .filter((effect) => effect.eventSeq > afterEventSeq)
      .slice(0, 100),
    transition: async () => {},
  }, (conversationId) => conversationId === "conversation-blocked"
    ? busyHost
    : host(async (entry) => {
      sent.push(entry.id);
      return { outcome: "turn-started", turnId: "turn-ready" };
    }));

  await queue.drain();

  expect(sent).toEqual(["ready-101"]);
  expect(busySends).toBe(0);
});

test("a retained successful-kill boundary fences only earlier operations", async () => {
  const pending = new Set(["send-before", "send-after"]);
  const transitions: Array<[string, string]> = [];
  const writes: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async (_kinds, afterEventSeq = 0) => [{
      id: "effect:send-before",
      kind: "runtime.send",
      eventSeq: 1,
      payload: { operationId: "send-before", conversationId: "conversation-one", text: "stale", policy: "queue" },
    }, {
      id: "kill-boundary:conversation-one",
      kind: "runtime.kill-boundary",
      eventSeq: 2,
      payload: { operationId: "kill-one", conversationId: "conversation-one", admissionEventSeq: 2 },
    }, {
      id: "effect:send-after",
      kind: "runtime.send",
      eventSeq: 3,
      payload: { operationId: "send-after", conversationId: "conversation-one", text: "successor", policy: "queue" },
    }].filter((effect) => effect.eventSeq > afterEventSeq
      && (effect.kind === "runtime.kill-boundary" || pending.has(String(effect.payload.operationId)))),
    transition: async (operationId, status) => {
      transitions.push([operationId, status]);
      if (status === "delivered" || status === "failed") pending.delete(operationId);
    },
  }, () => host(async (entry) => {
    writes.push(entry.id);
    return { outcome: "turn-started", turnId: `turn:${entry.id}` };
  }));

  await queue.drain();
  await queue.drain();

  expect(writes).toEqual(["send-after"]);
  expect(transitions).toEqual([
    ["send-before", "failed"],
    ["send-after", "delivering"],
    ["send-after", "delivered"],
  ]);
});

test("a host that cannot answer for a send it was handed settles it unverified", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const port: StructuredDeliveryQueuePort = {
    effects: async () => [{
      id: "effect:op-failed",
      kind: "runtime.send",
      eventSeq: 20,
      payload: { kind: "send", operationId: "op-failed", conversationId: "conversation-one", text: "hello", idempotencyKey: "failed", policy: "queue" },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  };
  const queue = new StructuredDeliveryQueue(port, () => host(async () => {
    throw new Error("engine write failed");
  }));

  await queue.drain();

  /* The send was already in the host's hands when the write threw, and a live
     host proves nothing about it either: the confirmed-delivery record that
     could have said is the very thing this call failed to get. `failed` is what
     the receipt reads as fenced and answers `resend: "safe"` — and a resend
     goes out under a new request id, which nothing on the host side would
     dedupe against this attempt — so the fate is recorded as unknown (#1131). */
  expect(transitions).toEqual([
    ["op-failed", "delivering", deliveringOwner],
    ["op-failed", "uncertain", "delivery was started and the structured host did not answer; whether it reached the recipient is unverified: engine write failed"],
  ]);
});

test.each<[string, NonNullable<StructuredDeliveryQueuePort["confirmedDelivery"]>, string]>([
  ["proof", async () => ({ source: "claude-native-transcript" as const, turnId: null, sessionId: "fixture", inputUuid: "fixture-input" }), "delivered"],
  ["no proof", async () => null, "uncertain"],
  ["unreadable evidence", async () => { throw new Error("fixture transcript is unavailable"); }, "uncertain"],
  ["evidence that never answers", () => new Promise<never>(() => {}), "uncertain"],
])("a host that gives up on a send settles it from the recipient's record: %s", async (_name, confirmedDelivery, status) => {
  const transitions: Array<[string, string]> = [];
  let sends = 0;
  let open = true;
  const port: StructuredDeliveryQueuePort = {
    effects: async () => open ? [{
      id: "effect:op-given-up", kind: "runtime.send", eventSeq: 20,
      payload: { kind: "send", operationId: "op-given-up", conversationId: "conversation-one", text: "hello", idempotencyKey: "given-up", policy: "queue" },
    }] : [],
    confirmedDelivery,
    transition: async (operationId, next) => { transitions.push([operationId, next]); if (next !== "delivering") open = false; },
  };
  const queue = new StructuredDeliveryQueue(port, () => host(async () => { sends += 1; throw new Error("Claude delivery confirmation timed out; outcome is uncertain"); }),
  undefined, undefined, undefined, undefined, undefined, undefined, { reconcileReadMs: 50 });
  await queue.drain();
  await queue.drain();
  expect(transitions).toEqual([["op-given-up", "delivering"], ["op-given-up", status]]);
  expect(sends).toBe(1);
});

test("a Codex thread/read timeout retries within the bounded drain", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let attempts = 0;
  const slowHost = host(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("thread/read timed out");
    return { outcome: "steered", turnId: "turn-slow-read" };
  });
  slowHost.health = async () => ({ ...idleState(), status: "active", activeTurnRef: "turn-slow-read" });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-slow-read",
      kind: "runtime.send",
      eventSeq: 21,
      payload: {
        operationId: "op-slow-read",
        conversationId: "conversation-slow-read",
        text: "please keep going",
        policy: "steer-if-active",
      },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => slowHost);

  await queue.drain();

  expect(attempts).toBe(2);
  expect(transitions).toEqual([
    ["op-slow-read", "delivering", deliveringOwner],
    ["op-slow-read", "delivered", undefined],
  ]);
});

test("an exhausted thread/read budget stays queued for automatic delivery", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let attempts = 0;
  let retries = 0;
  const slowHost = host(async () => {
    attempts += 1;
    throw new Error("Codex app-server request timed out: thread/read");
  });
  slowHost.health = async () => ({ ...idleState(), status: "active", activeTurnRef: "turn-slow-read" });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-slow-read-retry",
      kind: "runtime.send",
      eventSeq: 22,
      payload: {
        operationId: "op-slow-read-retry",
        conversationId: "conversation-slow-read",
        text: "keep this safe",
        policy: "steer-if-active",
      },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => slowHost, undefined, () => { retries += 1; });

  await queue.drain();

  expect(attempts).toBe(2);
  expect(retries).toBe(1);
  expect(transitions).toEqual([
    ["op-slow-read-retry", "delivering", deliveringOwner],
    ["op-slow-read-retry", "queued", "delivery-auto-retry"],
  ]);
});

test("a host crash leaves the message it took unverified, never queued as unexecuted", async () => {
  const sent: string[] = [];
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let dead = false;
  const crashHost = host(async (entry) => {
    sent.push(entry.id);
    dead = true;
    throw new Error("engine child exited");
  });
  crashHost.health = async () => ({ ...idleState(), status: dead ? "dead" : "idle" });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      {
        id: "effect:op-crash",
        kind: "runtime.send",
        eventSeq: 22,
        payload: { operationId: "op-crash", conversationId: "conversation-one", text: "first", policy: "queue" },
      },
      {
        id: "effect:op-after-crash",
        kind: "runtime.send",
        eventSeq: 23,
        payload: { operationId: "op-after-crash", conversationId: "conversation-one", text: "second", policy: "queue" },
      },
    ],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => crashHost);

  await queue.drain();

  /* The host HAD the instruction before it died — that is what `sent` records —
     so putting the operation back to `queued` said it was never executed, and a
     receipt read from that called a resend safe. It is absorbing and uncertain
     instead (#1131); the effect behind it still waits for recovery. */
  expect(sent).toEqual(["op-crash"]);
  expect(transitions).toEqual([
    ["op-crash", "delivering", deliveringOwner],
    ["op-crash", "uncertain", "delivery was started and the structured host did not answer; whether it reached the recipient is unverified: engine child exited"],
  ]);
});

test("a bounded stalled target still delivers another ready conversation", async () => {
  let rejectStalled!: (error: Error) => void;
  const stalled = new Promise<DeliveryReceipt>((_resolve, reject) => { rejectStalled = reject; });
  let stalledDead = false;
  const stalledHost = host(async () => stalled);
  stalledHost.health = async () => ({ ...idleState("session-stalled"), status: stalledDead ? "dead" : "idle" });
  const sent: string[] = [];
  const transitions: Array<[string, string]> = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      {
        id: "effect:op-stalled",
        kind: "runtime.send",
        eventSeq: 25,
        payload: { operationId: "op-stalled", conversationId: "conversation-stalled", text: "wait", policy: "queue" },
      },
      {
        id: "effect:op-ready",
        kind: "runtime.send",
        eventSeq: 26,
        payload: { operationId: "op-ready", conversationId: "conversation-ready", text: "deliver", policy: "queue" },
      },
    ],
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
  }, (conversationId) => conversationId === "conversation-stalled"
    ? stalledHost
    : host(async (entry) => {
      sent.push(entry.id);
      return { outcome: "turn-started", turnId: "turn-ready" };
    }));

  const drain = queue.drain();
  await Bun.sleep(0);
  expect(sent).toEqual(["op-ready"]);

  stalledDead = true;
  rejectStalled(new Error("Claude delivery confirmation timed out; outcome is uncertain"));
  await drain;

  expect(transitions).toContainEqual(["op-ready", "delivered"]);
  /* The stalled target's own send was already in the host's hands when the
     confirmation timed out and the host died, so it settles as unverified
     rather than going back to `queued`. */
  expect(transitions).toContainEqual(["op-stalled", "uncertain"]);
});

test("an unavailable host keeps the conversation head queued", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let sends = 0;
  const deadHost = host(async () => {
    sends += 1;
    return { outcome: "turn-started", turnId: "unexpected" };
  });
  deadHost.health = async () => ({ ...idleState(), status: "dead" });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-waiting",
      kind: "runtime.send",
      eventSeq: 24,
      payload: { operationId: "op-waiting", conversationId: "conversation-one", text: "hello", policy: "queue" },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => deadHost);

  await queue.drain();

  expect(sends).toBe(0);
  expect(transitions).toEqual([["op-waiting", "queued", "dead-host"]]);
});

test("structured delivery preserves ordered image refs and their content digest", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const sent: QueueEntry[] = [];
  const images: StructuredImageRef[] = [
    { sha256: "a".repeat(64), mime: "image/png", bytes: 67 },
    { sha256: "b".repeat(64), mime: "image/jpeg", bytes: 91 },
  ];
  const contentDigest = structuredContentDigest({ text: "see images", images });
  const imageHost = host(async (entry) => {
    sent.push(entry);
    return { outcome: "turn-started", turnId: "turn-image" };
  });
  imageHost.health = async () => ({ ...idleState(), activeFlags: [STRUCTURED_IMAGE_CAPABILITY] });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-image",
      kind: "runtime.send",
      eventSeq: 21,
      payload: {
        kind: "send",
        operationId: "op-image",
        conversationId: "conversation-one",
        text: "see images",
        images,
        contentDigest,
        idempotencyKey: "image",
        policy: "queue",
      },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => imageHost);

  await queue.drain();

  expect(sent).toEqual([{
    id: "op-image",
    content: { text: "see images", images },
    contentDigest,
    text: "see images",
    images,
    expectedTurnId: null,
  }]);
  expect(transitions).toEqual([
    ["op-image", "delivering", deliveringOwner],
    ["op-image", "delivered", undefined],
  ]);
});

test("an image effect reaches the host when capability discovery is still pending", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let sends = 0;
  const images: StructuredImageRef[] = [{ sha256: "c".repeat(64), mime: "image/png", bytes: 67 }];
  const contentDigest = structuredContentDigest({ text: "probe again", images });
  const imageHost = host(async () => {
    sends += 1;
    throw new Error("Codex image capability discovery is temporarily unavailable; retry shortly.");
  });
  imageHost.health = async () => ({ ...idleState(), activeFlags: [] });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-image-probe",
      kind: "runtime.send",
      eventSeq: 22,
      payload: {
        operationId: "op-image-probe",
        conversationId: "conversation-one",
        text: "probe again",
        images,
        contentDigest,
        policy: "queue",
      },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => imageHost);

  await queue.drain();

  expect(sends).toBe(1);
  /* A capability the host refused by throwing is indistinguishable, from out
     here, from a write that reached the engine and could not be confirmed —
     `host.send` either returns a receipt or does not. So it settles unverified
     too: one caller verification is the cheaper of the two errors, and the
     alternative is telling them a resend is safe on a send that may have
     landed (#1131). */
  expect(transitions).toEqual([
    ["op-image-probe", "delivering", deliveringOwner],
    ["op-image-probe", "uncertain", "delivery was started and the structured host did not answer; whether it reached the recipient is unverified: Codex image capability discovery is temporarily unavailable; retry shortly."],
  ]);
});

test("an invalid durable image effect is terminalized instead of disappearing from the queue", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let hostResolutions = 0;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-invalid-image",
      kind: "runtime.send",
      eventSeq: 22,
      payload: {
        operationId: "op-invalid-image",
        conversationId: "conversation-one",
        text: "see image",
        images: [{ sha256: "a".repeat(64), mime: "image/png", bytes: 67 }],
        contentDigest: "b".repeat(64),
        policy: "queue",
      },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => {
    hostResolutions += 1;
    return null;
  });

  await queue.drain();

  expect(hostResolutions).toBe(0);
  expect(transitions).toEqual([["op-invalid-image", "failed", "structured delivery effect is invalid"]]);
});

test("structured delivery retries the same durable entry after a host race", async () => {
  const sent: string[] = [];
  const transitions: Array<[string, string]> = [];
  let attempt = 0;
  const port: StructuredDeliveryQueuePort = {
    effects: async () => [{
      id: "effect:op-retry",
      kind: "runtime.send",
      eventSeq: 30,
      payload: { kind: "send", operationId: "op-retry", conversationId: "conversation-one", text: "retry", idempotencyKey: "retry", policy: "queue" },
    }],
    transition: async (operationId, status) => {
      transitions.push([operationId, status]);
    },
  };
  const queue = new StructuredDeliveryQueue(port, () => host(async (entry) => {
    sent.push(entry.id);
    attempt += 1;
    return attempt === 1
      ? { outcome: "rejected", reason: "dead-host" }
      : { outcome: "turn-started", turnId: "turn-retry" };
  }));

  await queue.drain();
  await queue.drain();

  expect(sent).toEqual(["op-retry", "op-retry"]);
  expect(transitions).toEqual([
    ["op-retry", "delivering"],
    ["op-retry", "queued"],
    ["op-retry", "delivering"],
    ["op-retry", "delivered"],
  ]);
});

test("an idle queue admission keeps its null turn fence when a turn starts before send", async () => {
  const expectedTurns: Array<string | null | undefined> = [];
  const transitions: Array<[string, string, string | null | undefined, string | null | undefined]> = [];
  const racingHost = host(async (entry) => {
    expectedTurns.push(entry.expectedTurnId);
    return { outcome: "rejected", reason: "stale-turn" };
  });
  racingHost.health = async () => idleState();
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-idle-race",
      kind: "runtime.send",
      eventSeq: 30,
      payload: {
        operationId: "op-idle-race",
        conversationId: "conversation-one",
        text: "queue after the active turn",
        policy: "queue",
      },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.turnId, details?.reason]);
    },
  }, () => racingHost);

  await queue.drain();

  expect(expectedTurns).toEqual([null]);
  expect(transitions).toEqual([
    ["op-idle-race", "delivering", null, deliveringOwner],
    ["op-idle-race", "queued", undefined, "stale-turn"],
  ]);
});

test.each(["queue", "interrupt-active"] as const)(
  "a journal-stamped %s send retries a stale-turn receipt",
  async policy => {
    const operationId = "stamped-send";
    const effect: StructuredDeliveryEffect = {
      id: "effect:stamped-send",
      kind: "runtime.send",
      eventSeq: 1,
      payload: { operationId, conversationId: "conversation-one", text: "Continue", policy, turnId: "turn-one" },
    };
    let row: { status: StructuredDeliveryTransition; reason?: string | null } = { status: "queued" };
    const calls: Array<[string, string | null | undefined]> = [];
    const adapter = Object.assign(host(async (entry, _dispatch, authorize) => {
      authorize?.();
      calls.push([entry.id, entry.expectedTurnId]);
      return calls.length === 1
        ? { outcome: "rejected", reason: "stale-turn" }
        : { outcome: "queued-next-turn", turnId: "turn-two" };
    }), {
      supportsSteer: false,
      supportsQueuedSend: true,
      coalescesQueuedInput: true,
      sendWaitsForRunningTurn: true,
      acceptsInputDuringTurn: true,
      agentControlState: () => hostControlFactsFromHealth({
        ...idleState(), status: "active", activeTurnRef: "turn-one",
      }),
      interrupt: async () => { throw new Error("the broker keeps the running turn"); },
    });
    const queue = new StructuredDeliveryQueue({
      effects: async () => row.status === "queued" ? [effect] : [],
      status: async () => row,
      transition: async (_id, status, details) => { row = { status, reason: details?.reason }; },
    }, () => adapter);
    try {
      await queue.drain();
      expect(row).toEqual({ status: "queued", reason: "stale-turn" });
      await queue.drain();
      await queue.drain();
      expect(row.status).toBe("delivered");
      expect(calls).toEqual([[operationId, "turn-one"], [operationId, "turn-one"]]);
    } finally {
      queue.retire();
    }
  },
);

test.each(["receipt", "pre-write refusal", "route change", "idle continuation"] as const)(
  "an idle-fenced send requeues a stale turn at %s",
  async boundary => {
    let row: { status: string; reason?: string | null } = { status: "pending" };
    let turnId: string | null = null;
    const transitions: string[] = [];
    const fences: Array<string | null | undefined> = [];
    const adapter = host(async (entry, _dispatch, authorize) => {
      authorize?.();
      fences.push(entry.expectedTurnId);
      if (fences.length === 1) {
        if (boundary === "pre-write refusal") throw new StructuredSendRefusedError("stale-turn");
        if (boundary !== "route change") return { outcome: "rejected", reason: "stale-turn" };
      }
      return { outcome: "turn-started", turnId: "turn-delivered" };
    });
    adapter.agentControlState = () => hostControlFactsFromHealth({
      ...idleState(), status: turnId ? "active" : "idle", activeTurnRef: turnId,
    });
    const queue = new StructuredDeliveryQueue({
      effects: async () => [{
        id: "effect:idle-fenced", kind: "runtime.send", eventSeq: 1,
        payload: { operationId: "idle-fenced", conversationId: "conversation-one", text: "Continue", policy: "queue", turnId: null,
          ...(boundary === "idle continuation" ? { onlyIfIdle: { revision: 1, writerClaim: "writer:1" } } : {}) },
      }],
      status: async () => row,
      idleContinuationCurrent: async () => true,
      transition: async (_id, status, details) => {
        row = { status, reason: details?.reason };
        transitions.push(status);
        if (transitions.length === 1 && boundary === "route change") turnId = "turn-intervening";
      },
    }, () => adapter);
    try {
      await queue.drain();
      expect(row).toEqual({ status: "queued", reason: "stale-turn" });
      expect(fences).toEqual(boundary === "route change" ? [] : [null]);
      turnId = boundary === "idle continuation" ? "turn-intervening" : null;
      await queue.drain();
      if (boundary === "idle continuation") {
        expect(row).toEqual({ status: "failed", reason: "idle-continuation-cancelled" });
        expect(transitions).toEqual(["delivering", "queued", "failed"]);
        expect(fences).toEqual([null]);
      } else {
        expect(transitions).toEqual(["delivering", "queued", "delivering", "delivered"]);
        expect(fences).toEqual(boundary === "route change" ? [null] : [null, null]);
      }
    } finally { queue.retire(); }
  },
);

test("interrupt-active stops the current turn before starting the user message", async () => {
  const actions: string[] = [];
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let active = true;
  const replacingHost = host(async (entry) => {
    actions.push(`send:${String(entry.expectedTurnId)}`);
    return { outcome: "turn-started", turnId: "turn-new" };
  });
  replacingHost.health = async () => ({
    ...idleState(),
    status: active ? "active" : "idle",
    activeTurnRef: active ? "turn-current" : null,
  });
  replacingHost.interrupt = async (turnId) => {
    actions.push(`interrupt:${turnId}`);
    active = false;
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-replace",
      kind: "runtime.send",
      eventSeq: 31,
      payload: {
        operationId: "op-replace",
        conversationId: "conversation-one",
        text: "new direction",
        policy: "interrupt-active",
      },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.turnId]);
    },
  }, () => replacingHost);

  await queue.drain();

  expect(actions).toEqual(["interrupt:turn-current", "send:null"]);
  expect(transitions).toEqual([
    ["op-replace", "delivering", "turn-current"],
    ["op-replace", "delivered", "turn-new"],
  ]);
});

test("interrupt-active waits for the interrupted turn to become idle before sending", async () => {
  const actions: string[] = [];
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const effect = {
    id: "effect:op-wait-for-interrupt",
    kind: "runtime.send",
    eventSeq: 32,
    payload: {
      operationId: "op-wait-for-interrupt",
      conversationId: "conversation-one",
      text: "start after interruption",
      policy: "interrupt-active",
    } as Record<string, unknown>,
  };
  let active = true;
  let pending = true;
  const replacingHost = host(async (entry) => {
    actions.push(`send:${String(entry.expectedTurnId)}`);
    pending = false;
    return { outcome: "turn-started", turnId: "turn-new" };
  });
  replacingHost.health = async () => ({
    ...idleState(),
    status: active ? "active" : "idle",
    activeTurnRef: active ? "turn-current" : null,
  });
  replacingHost.interrupt = async (turnId) => {
    actions.push(`interrupt:${turnId}`);
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => pending ? [effect] : [],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.turnId]);
      if (status === "delivering" && effect.payload.turnId === undefined) {
        effect.payload.turnId = details?.turnId;
      }
    },
  }, () => replacingHost);

  await queue.drain();
  expect(actions).toEqual(["interrupt:turn-current"]);

  active = false;
  await queue.drain();

  expect(actions).toEqual(["interrupt:turn-current", "send:null"]);
  expect(transitions).toEqual([
    ["op-wait-for-interrupt", "delivering", "turn-current"],
    ["op-wait-for-interrupt", "queued", undefined],
    ["op-wait-for-interrupt", "delivering", "turn-current"],
    ["op-wait-for-interrupt", "delivered", "turn-new"],
  ]);
});

test("interrupt-active preserves a newer turn during ambiguous delivery recovery", async () => {
  const actions: string[] = [];
  let activeTurn: string | null = "turn-newer";
  let pending = true;
  const recoveringHost = host(async (entry) => {
    actions.push(`send:${String(entry.expectedTurnId)}`);
    pending = false;
    return { outcome: "turn-started", turnId: "turn-recovered" };
  });
  recoveringHost.health = async () => ({
    ...idleState(),
    status: activeTurn ? "active" : "idle",
    activeTurnRef: activeTurn,
  });
  recoveringHost.interrupt = async (turnId) => {
    actions.push(`interrupt:${turnId}`);
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => pending ? [{
      id: "effect:op-recover-replacement",
      kind: "runtime.send",
      eventSeq: 33,
      payload: {
        operationId: "op-recover-replacement",
        conversationId: "conversation-one",
        text: "recover safely",
        policy: "interrupt-active",
        turnId: "turn-original",
      },
    }] : [],
    transition: async () => {},
  }, () => recoveringHost);

  await queue.drain();
  expect(actions).toEqual([]);

  activeTurn = null;
  await queue.drain();
  expect(actions).toEqual(["send:null"]);
});

test("a stale steer never retries as a fresh turn after the host becomes idle", async () => {
  const expectedTurns: Array<string | null | undefined> = [];
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let active = true;
  let pending = true;
  const steerHost = host(async (entry) => {
    expectedTurns.push(entry.expectedTurnId);
    active = false;
    return entry.expectedTurnId === "turn-old"
      ? { outcome: "rejected", reason: "stale-turn" }
      : { outcome: "turn-started", turnId: "fresh-turn" };
  });
  steerHost.health = async () => ({
    ...idleState(),
    status: active ? "active" : "idle",
    activeTurnRef: active ? "turn-current" : null,
  });
  const queue = new StructuredDeliveryQueue({
    effects: async () => pending ? [{
      id: "effect:op-stale-steer",
      kind: "runtime.steer",
      eventSeq: 31,
      payload: { operationId: "op-stale-steer", conversationId: "conversation-one", text: "amend", turnId: "turn-old" },
    }] : [],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
      if (status === "failed") pending = false;
    },
  }, () => steerHost);

  await queue.drain();
  await queue.drain();

  expect(expectedTurns).toEqual(["turn-old"]);
  expect(transitions).toEqual([
    ["op-stale-steer", "delivering", deliveringOwner],
    ["op-stale-steer", "failed", "stale-turn"],
  ]);
});

test("a send an earlier executor already took is never delivered a second time", async () => {
  /* The durable receipt is the fence. A process that died between `delivering`
     and its terminal transition leaves the effect in the outbox, and whoever
     drains next — this process after a runtime-host restart, a successor
     release, a Viewer that came back — would otherwise deliver an instruction
     the recipient may already have. The same guard `drainCompact` applies to a
     control (#1131).

     What the fence SETTLES is a second question, and a row carrying no
     ownership at all answers neither of them: it is not proof that its executor
     is gone, so this pass writes nothing and the receipt deadline is what ends
     the send. What matters here is the arithmetic — one engine write in total,
     whatever the row can prove. */
  const sent: string[] = [];
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-stranded",
      kind: "runtime.send",
      eventSeq: 40,
      payload: { kind: "send", operationId: "op-stranded", conversationId: "conversation-one", text: "roll the release forward", policy: "queue" },
    }],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
    status: async () => ({ status: "delivering" }),
  }, () => host(async (entry) => {
    sent.push(entry.text ?? "");
    return { outcome: "turn-started", turnId: "turn-stranded" };
  }));

  await queue.drain();

  expect(sent).toEqual([]);
  expect(transitions).toEqual([]);
});

test("a dropped steer is retried after a concurrent control pass reads its stale delivering snapshot", async () => {
  const statuses = new Map<string, { status: StructuredDeliveryTransition | "pending"; reason?: string | null }>([
    ["supplement", { status: "queued" }],
    ["interrupt", { status: "pending" }],
  ]);
  let includeInterrupt = false;
  let active = true;
  let resolveSteer!: (value: "dropped") => void;
  let resolveInterrupt!: () => void;
  let interruptStarted!: () => void;
  let queuedTransition!: () => void;
  const observedSteer = new Promise<"dropped">((resolve) => { resolveSteer = resolve; });
  const interruptGate = new Promise<void>((resolve) => { resolveInterrupt = resolve; });
  const interruptEntered = new Promise<void>((resolve) => { interruptStarted = resolve; });
  const becameQueued = new Promise<void>((resolve) => { queuedTransition = resolve; });
  const target = host(async () => ({ outcome: "turn-started", turnId: "successor-turn" }));
  target.health = async () => ({ ...idleState(), status: active ? "active" : "idle", activeTurnRef: active ? "original-turn" : null });
  target.steer = async () => ({ turnId: "original-turn", observe: () => observedSteer });
  target.interrupt = async () => {
    interruptStarted();
    await interruptGate;
    active = false;
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      ...(includeInterrupt ? [{
        id: "effect:interrupt",
        kind: "runtime.interrupt",
        eventSeq: 1,
        payload: { operationId: "interrupt", conversationId: "conversation-one", turnId: "original-turn" },
      }] : []),
      ...(statuses.get("supplement")?.status === "queued" || statuses.get("supplement")?.status === "delivering" ? [{
        id: "effect:supplement",
        kind: "runtime.send",
        eventSeq: 2,
        payload: { operationId: "supplement", conversationId: "conversation-one", text: "continue after rotation", policy: "steer-or-queue" },
      }] : []),
    ],
    status: async (id) => statuses.get(id) ?? null,
    transition: async (id, status, details) => {
      statuses.set(id, { status, reason: details?.reason });
      if (id === "supplement" && status === "queued" && details?.reason === "steer-dropped") queuedTransition();
    },
  }, () => target);

  await queue.drain();
  expect(statuses.get("supplement")?.status).toBe("delivering");

  includeInterrupt = true;
  const concurrentPass = queue.drain();
  await interruptEntered;
  resolveSteer("dropped");
  await becameQueued;
  resolveInterrupt();
  await concurrentPass;

  expect(statuses.get("supplement")?.status).toBe("delivered");
});

test("a steered send the dying host took is not delivered again when the host returns", async () => {
  const expectedTurns: Array<string | null | undefined> = [];
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const effect = {
    id: "effect:op-ambiguous-steer",
    kind: "runtime.send",
    eventSeq: 32,
    payload: {
      operationId: "op-ambiguous-steer",
      conversationId: "conversation-one",
      text: "amend",
      policy: "steer-if-active",
    } as Record<string, unknown>,
  };
  let recovered = false;
  let pending = true;
  const recoveredHost = host(async (entry) => {
    expectedTurns.push(entry.expectedTurnId);
    if (!recovered) throw new Error("engine child exited");
    return entry.expectedTurnId === "turn-old"
      ? { outcome: "rejected", reason: "stale-turn" }
      : { outcome: "turn-started", turnId: "fresh-turn" };
  });
  recoveredHost.health = async () => ({
    ...idleState(),
    status: recovered ? "idle" : expectedTurns.length > 0 ? "dead" : "active",
    activeTurnRef: recovered ? null : "turn-old",
  });
  const queue = new StructuredDeliveryQueue({
    effects: async () => pending ? [effect] : [],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.turnId]);
      if (status === "delivering" && details?.turnId !== undefined) effect.payload.turnId = details.turnId;
      if (status === "failed" || status === "uncertain") pending = false;
    },
  }, () => recoveredHost);

  await queue.drain();
  recovered = true;
  await queue.drain();

  /* The host took this steer under `turn-old` and then died. Re-delivering it
     when the host came back was a SECOND actuation of an instruction that may
     already have landed, so the recovered host is handed nothing at all and the
     receipt says the fate is unknown. The turn fence a live host preserves
     across attempts is covered by the stale-steer test above. */
  expect(expectedTurns).toEqual(["turn-old"]);
  expect(transitions.map(([operationId, status]) => [operationId, status])).toEqual([
    ["op-ambiguous-steer", "delivering"],
    ["op-ambiguous-steer", "uncertain"],
  ]);
});

test("overlapping queue kicks share one drain", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let sends = 0;
  let pending = true;
  const port: StructuredDeliveryQueuePort = {
    effects: async () => pending ? [{
      id: "effect:op-one",
      kind: "runtime.send",
      eventSeq: 1,
      payload: { kind: "send", operationId: "op-one", conversationId: "conversation-one", text: "hello", idempotencyKey: "one", policy: "queue" },
    }] : [],
    transition: async (_operationId, status) => {
      if (status === "delivered") pending = false;
    },
  };
  const queue = new StructuredDeliveryQueue(port, () => host(async () => {
    sends += 1;
    await gate;
    return { outcome: "turn-started", turnId: "turn-one" };
  }));

  const first = queue.drain();
  await Promise.resolve();
  await Promise.resolve();
  const second = queue.drain();
  release();
  await Promise.all([first, second]);

  expect(sends).toBe(1);
});

test("a post-admission barrier starts a fresh pass after an active drain", async () => {
  let releasePreAdmissionPass!: () => void;
  const preAdmissionPass = new Promise<void>((resolve) => { releasePreAdmissionPass = resolve; });
  let preAdmissionPassStarted!: () => void;
  const preAdmissionPassEntered = new Promise<void>((resolve) => { preAdmissionPassStarted = resolve; });
  let passes = 0;
  let initialDrainSettled = false;
  let pending = false;
  let sends = 0;
  const queue = new StructuredDeliveryQueue({
    effects: async () => {
      const pendingAtPassStart = pending;
      passes += 1;
      if (passes === 1) {
        preAdmissionPassStarted();
        await preAdmissionPass;
      }
      return pendingAtPassStart ? [{
        id: "effect:post-admission",
        kind: "runtime.send",
        eventSeq: 1,
        payload: {
          kind: "send",
          operationId: "post-admission",
          conversationId: "conversation-one",
          text: "recover",
          idempotencyKey: "post-admission",
          policy: "queue",
        },
      }] : [];
    },
    transition: async (_operationId, status) => {
      if (status === "delivered") pending = false;
    },
  }, () => host(async () => {
    expect(initialDrainSettled).toBe(true);
    sends += 1;
    return { outcome: "turn-started", turnId: "turn-recovered" };
  }));

  const initialDrain = queue.drain();
  void initialDrain.then(() => { initialDrainSettled = true; });
  await preAdmissionPassEntered;
  pending = true;
  const settled = queue.drainAfterAdmission();
  releasePreAdmissionPass();
  await Promise.all([initialDrain, settled]);

  expect(passes).toBe(2);
  expect(sends).toBe(1);
});

test("an answer reaches the host command channel before queued messages", async () => {
  const calls: string[] = [];
  const transitions: Array<[string, string]> = [];
  const target = host(async (entry) => {
    calls.push(`send:${entry.text}`);
    return { outcome: "turn-started", turnId: "turn-next" };
  });
  target.answer = async (attentionId, resolution) => {
    calls.push(`answer:${attentionId}:${JSON.stringify(resolution)}`);
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => [
      { id: "send", kind: "runtime.send", eventSeq: 1, payload: { operationId: "send", conversationId: "conversation-one", text: "resume" } },
      { id: "answer", kind: "runtime.answer", eventSeq: 2, payload: { operationId: "answer", conversationId: "conversation-one", attentionId: "question-one", resolution: { answer: "yes" } } },
    ],
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
  }, () => target);

  await queue.drain();

  expect(calls).toEqual([
    'answer:question-one:{"answer":"yes"}',
    "send:resume",
  ]);
  expect(transitions).toContainEqual(["answer", "answered"]);
});

test("interrupt actuates a deliberately held fake-host turn", async () => {
  const calls: string[] = [];
  const target = host(async () => ({ outcome: "queued-next-turn", turnId: "turn-held" }));
  target.health = async () => ({ ...idleState(), status: "active", activeTurnRef: "turn-held" });
  target.interrupt = async (turnId) => { calls.push(turnId); };
  const transitions: Array<[string, string]> = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "interrupt",
      kind: "runtime.interrupt",
      eventSeq: 3,
      payload: { operationId: "interrupt", conversationId: "conversation-one", turnId: "turn-held" },
    }],
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
  }, () => target);

  await queue.drain();

  expect(calls).toEqual(["turn-held"]);
  expect(transitions).toEqual([
    ["interrupt", "delivering"],
    ["interrupt", "interrupted"],
  ]);
});

test("a control deferred before dispatch retries on the replacement host", async () => {
  let status = "pending" as StructuredDeliveryTransition | "pending";
  const transitions: string[] = [];
  const calls: string[] = [];
  const controlHost = (name: string): EngineHost => {
    const adapter = host(async () => { throw new Error("expected an interrupt"); });
    adapter.health = async () => ({ ...idleState(), status: "active", activeTurnRef: "turn-one" });
    adapter.interrupt = async turnId => { calls.push(`${name}:${turnId}`); };
    return adapter;
  };
  let target = controlHost("first");
  const second = controlHost("second");
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:control", kind: "runtime.interrupt", eventSeq: 1,
      payload: { operationId: "control", conversationId: "conversation-one", turnId: "turn-one",
        controlBinding: { engine: "codex", sessionId: "session-one", writerClaim: "writer:1" } },
    }],
    status: async () => ({ status }),
    currentHostClaim: () => "writer:1",
    currentHostSessionKey: () => ({ engine: "codex", sessionId: "session-one" }),
    transition: async (_id, next, _details, options) => {
      if (options?.fromStatuses) expect(options.fromStatuses).toContain(status);
      transitions.push(next);
      status = next;
      if (next === "delivering") target = second;
    },
  }, () => target);
  try {
    await queue.drain();
    expect(transitions).toEqual(["delivering", "queued"]);
    expect(calls).toEqual([]);
    await queue.drain();
    expect(transitions).toEqual(["delivering", "queued", "delivering", "interrupted"]);
    expect(calls).toEqual(["second:turn-one"]);
  } finally { queue.retire(); }
});

for (const kind of ["answer", "interrupt"] as const) {
  test.each([
    ["legacy", "pending"],
    ["previous writer", "pending"],
    ["legacy", "gone"],
    ["previous writer", "gone"],
    ["previous writer", "gone while requeuing"],
    ["previous writer", "gone during claim"],
    ["previous writer", "different session"],
    ["previous writer", "different engine"],
    ["previous writer", "unverified engine"],
    ["previous writer", "writer changes while requeuing"],
    ["live writer", "pending"],
    ["unreadable writer", "pending"],
  ] as const)(
    `a delivering ${kind} respects its executor fence (%s, %s)`,
    async (owner, fence) => {
      const admittedAt = new Date("2026-11-25T00:00:00Z");
      setSystemTime(admittedAt);
      let row: { status: StructuredDeliveryTransition; reason?: string | null } = {
        status: "delivering", reason: owner === "legacy" ? null : "delivering-owner:other-executor@writer:1",
      };
      let writer = owner === "previous writer" ? "writer:2" : "writer:1";
      let pending = fence !== "gone";
      const transitions: string[] = [];
      const actuations: string[] = [];
      const request = {};
      const adapter = host(async () => ({ outcome: "turn-started", turnId: "turn-next" }));
      adapter.agentControlState = () => hostControlFactsFromHealth({
        ...idleState(fence === "different session" ? "session-two" : "session-one"), status: "attention",
        activeTurnRef: pending || kind === "answer" ? "turn-one" : "turn-two",
        pendingAttention: pending ? ["permission-one"] : ["different-permission"],
      });
      adapter.agentAttentionRequest = id => pending && id === "permission-one" ? request : undefined;
      adapter.answer = async id => { actuations.push(id); };
      adapter.interrupt = async id => { actuations.push(id); };
      const queue = new StructuredDeliveryQueue({
        effects: async () => [{
          id: "effect:control", kind: `runtime.${kind}`, eventSeq: 1,
          payload: { operationId: "control", conversationId: "conversation-one",
            ...(kind === "answer" ? { attentionId: "permission-one", resolution: { behavior: "allow" } }
              : { turnId: "turn-one" }),
            ...(owner === "previous writer" ? {
              controlBinding: { engine: "codex", sessionId: "session-one", writerClaim: "writer:1" },
            } : {}) },
        }],
        status: async () => ({ ...row, admittedAt: admittedAt.toISOString() }),
        hostClaim: async () => {
          if (owner === "unreadable writer") throw new Error("host claim unavailable");
          return writer;
        },
        currentHostSessionKey: () => fence === "unverified engine" ? null : {
          engine: fence === "different engine" ? "claude" : "codex", sessionId: "session-one",
        },
        transition: async (_id, next, details, options) => {
          if (options?.fromStatuses) expect(options.fromStatuses).toContain(row.status);
          transitions.push(next);
          row = { status: next, reason: details?.reason };
          if ((next === "queued" && fence === "gone while requeuing")
            || (next === "delivering" && fence === "gone during claim")) pending = false;
          if (next === "queued" && fence === "writer changes while requeuing") writer = "writer:3";
        },
      }, () => adapter);
      try {
        await queue.drain();
        await queue.drain();
        expect(queue.lastTargetError("conversation-one")).toBeNull();
        const held = owner === "live writer" || owner === "unreadable writer";
        const delivered = !held && fence === "pending";
        const completed = kind === "answer" ? "answered" : "interrupted";
        const expected = held ? [] : fence === "pending" ? ["queued", "delivering", completed]
          : fence === "gone during claim" ? ["queued", "delivering", "uncertain"]
          : fence === "gone while requeuing" || fence === "writer changes while requeuing"
            ? ["queued", "uncertain"] : ["uncertain"];
        expect(transitions).toEqual(expected);
        expect(row.status).toBe(held ? "delivering" : delivered ? completed : "uncertain");
        expect(actuations).toEqual(delivered ? [kind === "answer" ? "permission-one" : "turn-one"] : []);
        if (owner === "unreadable writer") {
          setSystemTime(admittedAt.getTime() + CONTROL_SETTLEMENT_WINDOW_MS);
          await queue.drain();
          expect(transitions).toEqual(["uncertain"]);
          expect(actuations).toEqual([]);
        }
      } finally { queue.retire(); }
    },
  );
}

test.each(["same writer", "replacement writer"] as const)(
  "a requeued legacy control keeps its recovery fence across journal restart (%s)",
  async ownership => {
    setSystemTime(new Date("2026-11-25T00:00:00Z"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "control-replay-"));
    const filename = path.join(root, "journal.sqlite");
    let journal = new RuntimeJournal(filename, { structuredHosts: true });
    let writerClaim = "writer:1";
    const calls: string[] = [];
    const conversationId = "conversation-one";
    const operationId = "legacy-interrupt";
    const adapter = host(async () => { throw new Error("expected an interrupt"); });
    adapter.agentControlState = () => hostControlFactsFromHealth({
      ...idleState(), status: "active", activeTurnRef: "turn-one",
    });
    adapter.interrupt = async turnId => { calls.push(turnId); };
    const executor = () => new StructuredDeliveryQueue({
      effects: async () => journal.effectBatch(100, ["runtime.interrupt"]),
      status: async id => journal.operationResult(id)?.receipt ?? null,
      hostClaim: () => writerClaim,
      currentHostClaim: () => writerClaim,
      transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
    }, () => adapter);
    const predecessor = executor();
    const successor = executor();
    try {
      journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
        conversationId, sessionKey: { engine: "codex", sessionId: "session-one" },
        hostKind: "codex-app-server", host: "hosted", turn: "running", activeTurnId: "turn-one",
        writerClaim: null, provenance: "structured", capabilities: { steer: true, structuredAttention: true },
      } });
      journal.executeOperation({ kind: "interrupt", conversationId, operationId, idempotencyKey: operationId, turnId: "turn-one" });
      journal.transitionOperation(operationId, "delivering", { turnId: "turn-one" });
      await predecessor.drain();
      expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");
      expect(calls).toEqual([]);

      predecessor.retire();
      journal.close();
      journal = new RuntimeJournal(filename, { structuredHosts: true });
      if (ownership === "replacement writer") writerClaim = "writer:2";
      await successor.drain();
      await successor.drain();
      expect(journal.operationResult(operationId)?.receipt.status)
        .toBe(ownership === "same writer" ? "interrupted" : "uncertain");
      expect(calls).toEqual(ownership === "same writer" ? ["turn-one"] : []);
      expect(journal.effectBatch(100, ["runtime.interrupt"])).toEqual([]);
    } finally {
      predecessor.retire();
      successor.retire();
      journal.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each([
  ["legacy", null, "unknown"],
  ["previous writer", "delivering-owner:earlier-executor@writer:1", "unknown"],
  ["unreadable liveness", "delivering-owner:earlier-executor@writer:1", "unreadable"],
  ["severed turn", "delivering-owner:earlier-executor@writer:1", "severed"],
] as const)(
  "a recovering interrupt follows host liveness evidence during adoption (%s)",
  async (_case, reason, liveness) => {
    setSystemTime(new Date("2026-11-25T00:00:00Z"));
    const journal = new RuntimeJournal(":memory:", { structuredHosts: true });
    const conversationId = "conversation-one";
    const operationId = "recovering-interrupt";
    const calls: string[] = [];
    const adapter = host(async () => { throw new Error("expected an interrupt"); });
    adapter.agentControlState = () => hostControlFactsFromHealth({
      ...idleState(), status: "active", activeTurnRef: "turn-one",
    });
    adapter.interrupt = async turnId => { calls.push(turnId); };
    let adopted = false;
    const queue = new StructuredDeliveryQueue({
      effects: async () => journal.effectBatch(100, ["runtime.interrupt"]),
      status: async id => journal.operationResult(id)?.receipt ?? null,
      hostClaim: () => "writer:2",
      currentHostClaim: () => "writer:2",
      transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
    }, () => adopted ? adapter : null, undefined, undefined, undefined, undefined, async () => {
      if (liveness === "unreadable") throw new Error("registry snapshot is unavailable");
      return liveness === "severed" ? "the host process exited" : null;
    });
    try {
      journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
        conversationId, sessionKey: { engine: "codex", sessionId: "session-one" },
        hostKind: "codex-app-server", host: "hosted", turn: "running", activeTurnId: "turn-one",
        writerClaim: null, provenance: "structured", capabilities: { steer: true, structuredAttention: true },
      } });
      journal.executeOperation({ kind: "interrupt", conversationId, operationId, idempotencyKey: operationId, turnId: "turn-one" });
      journal.transitionOperation(operationId, "delivering", { turnId: "turn-one", reason });
      const delivering = journal.operationResult(operationId)?.receipt;
      expect(delivering?.status).toBe("delivering");

      await queue.drain();
      expect(calls).toEqual([]);
      if (liveness === "severed") {
        expect(journal.operationResult(operationId)?.receipt).toMatchObject({
          status: "interrupted", reason: "structured host is severed: the host process exited",
        });
      } else {
        expect(journal.operationResult(operationId)?.receipt).toEqual(delivering);
      }
      adopted = true;
      await queue.drain();
      await queue.drain();
      expect(journal.operationResult(operationId)?.receipt.status).toBe("interrupted");
      expect(journal.effectBatch(100, ["runtime.interrupt"])).toEqual([]);
      expect(calls).toEqual(liveness === "severed" ? [] : ["turn-one"]);
    } finally {
      queue.retire();
      journal.close();
    }
  },
);

test("an interrupt for a conversation with no host settles once the host is proven severed", async () => {
  const transitions: Array<[string, string, string | undefined]> = [];
  const effects = [
    {
      id: "interrupt-severed",
      kind: "runtime.interrupt",
      eventSeq: 3,
      payload: { operationId: "interrupt-severed", conversationId: "conversation-one", turnId: "turn-inherited" },
    },
    {
      id: "send-behind",
      kind: "runtime.send",
      eventSeq: 4,
      payload: { operationId: "send-behind", conversationId: "conversation-one", text: "are you there", policy: "queue" },
    },
  ];
  const settled = new Set<string>();
  const queue = new StructuredDeliveryQueue({
    effects: async () => effects.filter((effect) => !settled.has(String(effect.payload.operationId))),
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason ?? undefined]);
      if (status !== "queued" && status !== "delivering") settled.add(operationId);
    },
  }, () => null, undefined, undefined, async () => false, undefined,
  async () => "it has written nothing since its own launch");

  await queue.drain();

  /* Holding the control forever is what parked every message behind a turn no
     process was running (#1281): the group has to drain past it. */
  expect(transitions[0]).toEqual([
    "interrupt-severed",
    "interrupted",
    "structured host is severed: it has written nothing since its own launch",
  ]);
  expect(transitions.map(([operationId]) => operationId)).toContain("send-behind");
});

test("an interrupt for a conversation with no host waits when the severed evidence cannot be read", async () => {
  const transitions: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "interrupt-unreadable",
      kind: "runtime.interrupt",
      eventSeq: 3,
      payload: { operationId: "interrupt-unreadable", conversationId: "conversation-one", turnId: "turn-held" },
    }],
    transition: async (operationId) => { transitions.push(operationId); },
  }, () => null, undefined, undefined, async () => false, undefined,
  async () => { throw new Error("registry snapshot is unavailable"); });

  await queue.drain();

  /* The liveness decision answers `severed` from evidence and `unknown` from
     anything it could not read (#1281); a read that never completed is the
     same nothing one step earlier, and settles the control no more than
     `unknown` does (#1131). */
  expect(transitions).toEqual([]);
});

test("an interrupt for a conversation with no host keeps waiting while nothing proves it severed", async () => {
  const transitions: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "interrupt-unknown",
      kind: "runtime.interrupt",
      eventSeq: 3,
      payload: { operationId: "interrupt-unknown", conversationId: "conversation-one", turnId: "turn-held" },
    }],
    transition: async (operationId) => { transitions.push(operationId); },
  }, () => null);

  await queue.drain();

  expect(transitions).toEqual([]);
});

test("a control operation behind a full message page still reaches the active host", async () => {
  const effects = [
    ...Array.from({ length: 100 }, (_, index) => ({
      id: `send-${index}`,
      kind: "runtime.send",
      eventSeq: index + 1,
      payload: { operationId: `send-${index}`, conversationId: "conversation-one", text: `message ${index}`, policy: "queue" },
    })),
    {
      id: "interrupt-after-page",
      kind: "runtime.interrupt",
      eventSeq: 101,
      payload: { operationId: "interrupt-after-page", conversationId: "conversation-one", turnId: "turn-held" },
    },
  ];
  let active = true;
  const interrupts: string[] = [];
  const target = host(async () => ({ outcome: "turn-started", turnId: "unexpected" }));
  target.health = async () => ({ ...idleState(), status: active ? "active" : "idle", activeTurnRef: active ? "turn-held" : null });
  target.interrupt = async (turnId) => { interrupts.push(turnId); active = false; };
  const completed = new Set<string>();
  const queue = new StructuredDeliveryQueue({
    effects: async (_kinds, afterEventSeq = 0) => effects
      .filter((effect) => effect.eventSeq > afterEventSeq && !completed.has(String(effect.payload.operationId)))
      .slice(0, 100),
    transition: async (operationId, status) => {
      if (status === "interrupted" || status === "delivered" || status === "failed") completed.add(operationId);
    },
  }, () => target);

  await queue.drain();

  expect(interrupts).toEqual(["turn-held"]);
});

test("a structured kill terminates its host and completes its receipt", async () => {
  const transitions: Array<[string, string]> = [];
  const terminated: string[] = [];
  const target = host(async () => ({ outcome: "turn-started", turnId: "unexpected" }));
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "kill-one",
      kind: "runtime.kill",
      eventSeq: 1,
      payload: {
        operationId: "kill-one",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    }],
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
  }, () => target, async (conversationId, sessionKey) => {
    terminated.push(`${conversationId}:${sessionKey.engine}:${sessionKey.sessionId}`);
    return true;
  });

  await queue.drain();

  expect(terminated).toEqual(["conversation-one:codex:thread-one"]);
  expect(transitions).toEqual([
    ["kill-one", "delivering"],
    ["kill-one", "delivered"],
  ]);
});

test("startup admits kills to their actuation guards while sends stay deferred", async () => {
  const statuses = new Map<string, string>();
  const terminated: string[] = [];
  const inputs: string[] = [];
  let handoffHeld = true;
  const effects: StructuredDeliveryEffect[] = [
    { id: "send-held", kind: "runtime.send", eventSeq: 1, payload: {
      operationId: "send-held", conversationId: "conversation-held", text: "keep pending", policy: "queue",
    } },
    { id: "retire-held", kind: "runtime.kill", eventSeq: 2, payload: {
      operationId: "retire-held", conversationId: "conversation-held",
      sessionKey: { engine: "codex", sessionId: "thread-held" },
      onlyIfIdle: { revision: 1, writerClaim: "owner:held" },
    } },
    { id: "kill-held", kind: "runtime.kill", eventSeq: 3, payload: {
      operationId: "kill-held", conversationId: "conversation-held",
      sessionKey: { engine: "codex", sessionId: "thread-held" },
    } },
    { id: "send-healthy", kind: "runtime.send", eventSeq: 4, payload: {
      operationId: "send-healthy", conversationId: "conversation-healthy", text: "keep working", policy: "queue",
    } },
  ];
  const queue = new StructuredDeliveryQueue({
    handoffHeld: () => handoffHeld,
    deferTarget: (id) => id === "conversation-held",
    effects: async () => effects,
    status: async (id) => ({ status: statuses.get(id) ?? "queued", revision: 1 }),
    hostClaim: async () => "owner:healthy",
    transition: async (id, status) => { statuses.set(id, status); },
  }, (id) => id === "conversation-healthy" ? host(async (entry) => {
    inputs.push(entry.id);
    return { outcome: "turn-started", turnId: "turn-healthy" };
  }) : null, async (id, key) => {
    terminated.push(`${id}:${key.sessionId}`);
    return true;
  });

  await queue.drain();
  expect(terminated).toEqual([]);
  handoffHeld = false;
  await queue.drain();
  // This port cannot grant an exclusive retirement claim. The conditional
  // kill is refused by that guard; the next pass still delivers explicit kill.
  expect(statuses.get("retire-held")).toBe("failed");
  await queue.drain();
  expect(terminated).toEqual(["conversation-held:thread-held"]);
  expect(statuses.get("kill-held")).toBe("delivered");
  expect(statuses.get("retire-held")).toBe("failed");
  expect(statuses.get("send-held")).toBeUndefined();
  expect(statuses.get("send-healthy")).toBe("delivered");
  expect(inputs).toEqual(["send-healthy"]);

  await queue.drain();
  expect(statuses.get("send-held")).toBeUndefined();
  expect(terminated).toEqual(["conversation-held:thread-held"]);
});

test("an expired explicit kill settles during startup deferral without terminating a host", async () => {
  const transitions: Array<[string, string]> = [];
  let terminations = 0;
  const queue = new StructuredDeliveryQueue({
    deferTarget: () => true,
    effects: async () => [{ id: "expired-kill", kind: "runtime.kill", eventSeq: 1, payload: {
      operationId: "expired-kill", conversationId: "conversation-held",
      sessionKey: { engine: "codex", sessionId: "thread-held" },
    } }],
    status: async () => ({ status: "queued", revision: 1,
      admittedAt: new Date(Date.now() - CONTROL_SETTLEMENT_WINDOW_MS - 1_000).toISOString() }),
    transition: async (id, status) => { transitions.push([id, status]); },
  }, () => null, async () => { terminations += 1; return true; });

  await queue.drain();
  expect(terminations).toBe(0);
  expect(transitions).toEqual([["expired-kill", "failed"]]);
});

for (const recoverable of [false, true]) {
  test(`an explicit interrupt held by startup deferral settles at its ceiling${recoverable ? " when recipient recovery is permitted" : ""}`, async () => {
    const admittedAt = Date.parse("2026-11-09T15:47:00.000Z");
    setSystemTime(admittedAt + 1_000);
    const statuses = new Map<string, string>();
    const reasons = new Map<string, string | null | undefined>();
    const queue = new StructuredDeliveryQueue({
      deferTarget: () => true,
      canRecoverDeferredTarget: () => recoverable,
      effects: async () => statuses.has("held-interrupt") ? [] : [{ id: "held-interrupt", kind: "runtime.interrupt", eventSeq: 1, payload: {
        operationId: "held-interrupt", conversationId: "conversation-held", turnId: "turn-held",
      } }],
      status: async id => ({ status: statuses.get(id) ?? "queued", revision: 1, admittedAt: new Date(admittedAt).toISOString() }),
      transition: async (id, status, details) => { statuses.set(id, status); reasons.set(id, details?.reason); },
    }, () => null);
    try {
      await queue.drain();
      expect(statuses.has("held-interrupt")).toBeFalse();
      setSystemTime(admittedAt + CONTROL_SETTLEMENT_WINDOW_MS + 1_000);
      await queue.drain();
      expect(statuses.get("held-interrupt")).toBe("failed");
      expect(reasons.get("held-interrupt")).toBe("interrupt control exceeded its 2-minute settlement deadline; retry from the current conversation state");
    } finally { queue.retire(); }
  });
}

/* The startup shortcut that settles a held control runs outside the ordinary
   drain, so it must carry that drain's ownership fences across its own status
   read. Each case holds the read, changes who owns the conversation, then lets
   an overdue queued receipt come back. "current-owner" changes nothing and
   keeps the ordinary deadline settlement. */
for (const interleaving of ["current-owner", "retired", "update-handoff"] as const) {
  test(`a startup-held interrupt whose status read outlasts its owner writes nothing (${interleaving})`, async () => {
    const admittedAt = Date.parse("2026-11-09T15:47:00.000Z");
    setSystemTime(admittedAt + CONTROL_SETTLEMENT_WINDOW_MS + 1_000);
    const transitions: Array<[string, string]> = [];
    const progressWrites: string[] = [];
    let handoff = false;
    let releaseRead!: () => void;
    let readEntered!: () => void;
    const entered = new Promise<void>(resolve => { readEntered = resolve; });
    const held = new Promise<void>(resolve => { releaseRead = resolve; });
    const progress: DeliveryProgressSink = {
      mark: id => { progressWrites.push(`mark:${id}`); },
      note: id => { progressWrites.push(`note:${id}`); },
      stalled: id => { progressWrites.push(`stalled:${id}`); },
      deadline: id => { progressWrites.push(`deadline:${id}`); },
      settle: (id, state) => { progressWrites.push(`settle:${id}:${state}`); },
      get: () => null,
      open: () => [],
    };
    const queue = new StructuredDeliveryQueue({
      deferTarget: () => true,
      canRecoverDeferredTarget: () => false,
      handoffHeld: () => handoff,
      progress,
      effects: async () => transitions.length ? [] : [{ id: "owned-interrupt", kind: "runtime.interrupt", eventSeq: 1, payload: {
        operationId: "owned-interrupt", conversationId: "conversation-owned", turnId: "turn-owned",
      } }],
      status: async () => {
        readEntered();
        await held;
        return { status: "queued", revision: 1, admittedAt: new Date(admittedAt).toISOString() };
      },
      transition: async (id, status) => { transitions.push([id, status]); },
    }, () => null);
    try {
      const pass = queue.drain();
      await entered;
      const writesBeforeRelease = progressWrites.length;
      if (interleaving === "retired") queue.retire();
      if (interleaving === "update-handoff") handoff = true;
      releaseRead();
      await pass;
      if (interleaving === "current-owner") {
        expect(transitions).toEqual([["owned-interrupt", "failed"]]);
        expect(progressWrites).toContain("settle:owned-interrupt:failed");
      } else {
        expect(transitions).toEqual([]);
        expect(progressWrites.slice(writesBeforeRelease).filter(write => write.endsWith(":owned-interrupt")
          || write.startsWith("settle:owned-interrupt"))).toEqual([]);
      }
    } finally { queue.retire(); }
  });
}

for (const waitAt of ["transition-ack", "fallback-status-read"] as const) {
  for (const interleaving of ["current-owner", "retired", "update-handoff"] as const) {
    test(`an expired startup control fences ${waitAt} after ${interleaving}`, async () => {
      const admittedAt = Date.parse("2026-11-09T15:47:00.000Z");
      setSystemTime(admittedAt + CONTROL_SETTLEMENT_WINDOW_MS + 1_000);
      const transitions: Array<[string, string]> = [];
      const progressWrites: string[] = [];
      let handoff = false;
      let statusReads = 0;
      let releaseWait!: () => void;
      let waitEntered!: () => void;
      const entered = new Promise<void>(resolve => { waitEntered = resolve; });
      const held = new Promise<void>(resolve => { releaseWait = resolve; });
      let projections = 0;
      const progress: DeliveryProgressSink = {
        mark: id => { progressWrites.push(`mark:${id}`); },
        note: id => { progressWrites.push(`note:${id}`); },
        stalled: id => { progressWrites.push(`stalled:${id}`); },
        deadline: id => { progressWrites.push(`deadline:${id}`); },
        settle: (id, state) => { progressWrites.push(`settle:${id}:${state}`); },
        get: () => null,
        open: () => [],
      };
      const queue = new StructuredDeliveryQueue({
        deferTarget: () => true,
        canRecoverDeferredTarget: () => false,
        handoffHeld: () => handoff,
        progress,
        effects: async () => transitions.length ? [] : [{ id: "expired-interrupt", kind: "runtime.interrupt", eventSeq: 1, payload: {
          operationId: "expired-interrupt", conversationId: "conversation-owned", turnId: "turn-owned",
        } }],
        status: async () => {
          statusReads += 1;
          if (waitAt === "fallback-status-read" && statusReads === 2) {
            waitEntered();
            await held;
          }
          return { status: statusReads > 1 ? "failed" : "queued", revision: 1, admittedAt: new Date(admittedAt).toISOString() };
        },
        transition: async (id, status) => {
          transitions.push([id, status]);
          if (waitAt === "transition-ack") {
            waitEntered();
            await held;
          } else {
            throw new Error("transition acknowledgement lost");
          }
        },
        projectTerminal: async () => { projections += 1; return true; },
      }, () => null);
      try {
        const pass = queue.drain();
        await entered;
        const writesBeforeRelease = progressWrites.length;
        if (interleaving === "retired") queue.retire();
        if (interleaving === "update-handoff") handoff = true;
        releaseWait();
        await pass;
        if (interleaving === "current-owner") {
          expect(transitions).toEqual([["expired-interrupt", "failed"]]);
          expect(progressWrites).toContain("settle:expired-interrupt:failed");
          expect(projections).toBe(waitAt === "fallback-status-read" ? 1 : 0);
        } else {
          expect(transitions).toEqual([["expired-interrupt", "failed"]]);
          expect(progressWrites.slice(writesBeforeRelease).filter(write => write.endsWith(":expired-interrupt")
            || write.startsWith("settle:expired-interrupt"))).toEqual([]);
          expect(projections).toBe(0);
        }
      } finally { queue.retire(); }
    });
  }
}

for (const interleaving of ["current-owner", "retired", "update-handoff"] as const) {
  test(`killed reconfigure settlement checks ownership after each transition (${interleaving})`, async () => {
    const transitions: Array<[string, string, string | null | undefined]> = [];
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const entered = new Promise<void>(resolve => { firstEntered = resolve; });
    const held = new Promise<void>(resolve => { releaseFirst = resolve; });
    let handoff = false;
    let heldFirst = false;
    let heldOperationId: string | null = null;
    const reconfigures = ["configure-one", "configure-two"].map((operationId, index) => ({
      id: operationId,
      kind: "runtime.reconfigure",
      eventSeq: index + 1,
      payload: {
        operationId,
        conversationId: "conversation-killed",
        sessionKey: { engine: "codex", sessionId: "thread-killed" },
        model: "gpt-5.6-sol",
        effort: "high",
        fast: false,
      },
    }));
    const kill = { id: "kill-one", kind: "runtime.kill", eventSeq: 3, payload: {
      operationId: "kill-one", conversationId: "conversation-killed",
      sessionKey: { engine: "codex", sessionId: "thread-killed" },
    } };
    const queue = new StructuredDeliveryQueue({
      deferTarget: () => true,
      effects: async () => [...reconfigures, kill],
      status: async () => ({ status: "queued", revision: 1 }),
      handoffHeld: () => handoff,
      transition: async (operationId, status, details) => {
        transitions.push([operationId, status, details?.reason]);
        if (operationId.startsWith("configure-") && status === "failed" && !heldFirst) {
          heldFirst = true;
          heldOperationId = operationId;
          firstEntered();
          await held;
        }
      },
    }, () => host(async () => ({ outcome: "turn-started", turnId: "unexpected" })), async () => true);
    try {
      const pass = queue.drain();
      await entered;
      if (interleaving === "retired") queue.retire();
      if (interleaving === "update-handoff") handoff = true;
      releaseFirst();
      await pass;
      const failedReconfigures = transitions
        .filter(([id, status]) => id.startsWith("configure-") && status === "failed")
        .map(([id]) => id);
      if (interleaving === "current-owner") {
        expect(failedReconfigures).toHaveLength(2);
      } else {
        expect(failedReconfigures).toEqual([heldOperationId!]);
      }
    } finally { queue.retire(); }
  });
}

test("an interrupt queued before a send cannot keep a deferred idle recipient from recovery", async () => {
  const admittedAt = Date.parse("2026-11-09T15:47:00.000Z");
  setSystemTime(admittedAt + 1_000);
  const statuses = new Map<string, string>();
  const sent: string[] = [];
  let recoveries = 0;
  let recovered = false;
  const effects: StructuredDeliveryEffect[] = [
    { id: "stuck-interrupt", kind: "runtime.interrupt", eventSeq: 1, payload: {
      operationId: "stuck-interrupt", conversationId: "conversation-idle", turnId: "turn-gone",
    } },
    { id: "operator-send", kind: "runtime.send", eventSeq: 2, payload: {
      operationId: "operator-send", conversationId: "conversation-idle", text: "resume and read this", policy: "queue",
    } },
  ];
  const queue = new StructuredDeliveryQueue({
    deferTarget: () => !recovered,
    canRecoverDeferredTarget: () => true,
    effects: async () => effects.filter(effect => !["failed", "interrupted", "delivered"].includes(statuses.get(effect.id) ?? "")),
    status: async id => ({ status: statuses.get(id) ?? "queued", revision: 1, admittedAt: new Date(admittedAt).toISOString() }),
    hostClaim: async () => "owner:idle",
    transition: async (id, status) => { statuses.set(id, status); },
  }, () => recovered ? host(async entry => {
    sent.push(entry.id);
    return { outcome: "turn-started", turnId: "operator-turn" };
  }) : null, undefined, undefined, async () => { recoveries += 1; recovered = true; return true; });
  try {
    await queue.drain();
    // Inside its ceiling the interrupt still holds the send behind it, in order.
    expect(statuses.has("stuck-interrupt")).toBeFalse();
    expect(recoveries).toBe(0);
    expect(sent).toEqual([]);
    setSystemTime(admittedAt + CONTROL_SETTLEMENT_WINDOW_MS + 1_000);
    await queue.drain();
    expect(statuses.get("stuck-interrupt")).toBe("failed");
    expect(recoveries).toBe(1);
    await queue.drain();
    expect(sent).toEqual(["operator-send"]);
    expect(statuses.get("operator-send")).toBe("delivered");
  } finally { queue.retire(); }
});

test("startup recovery does not let an explicit send overtake deferred configuration or automatic work", async () => {
  let deferred = true;
  const statuses = new Map<string, string>();
  const sent: string[] = [];
  const actions: string[] = [];
  const effects: StructuredDeliveryEffect[] = [
    { id: "explicit", kind: "runtime.send", eventSeq: 1, payload: {
      operationId: "explicit", conversationId: "conversation-one", text: "operator message", policy: "queue",
    } },
    { id: "automatic", kind: "runtime.send", eventSeq: 2, payload: {
      operationId: "automatic", conversationId: "conversation-one", text: "automatic continuation", policy: "queue",
      onlyIfIdle: { revision: 1, writerClaim: "owner:one" },
    } },
    { id: "configure", kind: "runtime.reconfigure", eventSeq: 3, payload: {
      operationId: "configure", conversationId: "conversation-one",
      sessionKey: { engine: "codex", sessionId: "thread-one" }, model: "fixture-model", effort: "high", fast: false,
    } },
  ];
  const queue = new StructuredDeliveryQueue({
    deferTarget: () => deferred,
    canRecoverDeferredTarget: () => true,
    effects: async () => effects,
    status: async id => ({ status: statuses.get(id) ?? "queued", revision: 1 }),
    hostClaim: async () => "owner:one",
    transition: async (id, status) => { statuses.set(id, status); },
  }, () => host(async entry => {
    sent.push(entry.id);
    actions.push(entry.id);
    return { outcome: "turn-started", turnId: "operator-turn" };
  }), undefined, undefined, undefined, async () => {
    actions.push("configure");
    return "applied";
  });

  await queue.drain();
  expect(sent).toEqual([]);
  expect(statuses.has("explicit")).toBeFalse();
  expect(statuses.has("automatic")).toBeFalse();
  expect(statuses.has("configure")).toBeFalse();
  deferred = false;
  await queue.drain();
  expect(actions).toEqual(["configure", "explicit"]);
  expect(statuses.get("configure")).toBe("applied");
  expect(statuses.get("explicit")).toBe("delivered");
});

test("startup recovery keeps a message queued when its predecessor is not registered yet", async () => {
  let deferred = true;
  let recoveryCalls = 0;
  const statuses = new Map<string, string>();
  const queue = new StructuredDeliveryQueue({
    deferTarget: () => deferred,
    canRecoverDeferredTarget: () => true,
    effects: async () => [{ id: "waiting", kind: "runtime.send", eventSeq: 1, payload: {
      operationId: "waiting", conversationId: "conversation-one", text: "keep this message", policy: "queue",
    } }],
    status: async id => ({ status: statuses.get(id) ?? "queued", revision: 1 }),
    transition: async (id, status) => { statuses.set(id, status); },
  }, () => null, undefined, undefined, async () => { recoveryCalls += 1; return false; });

  await queue.drain();
  expect(recoveryCalls).toBe(1);
  expect(statuses.get("waiting")).toBe("queued");
  deferred = false;
  await queue.drain();
  expect(statuses.get("waiting")).toBe("failed");
});

for (const deferredFirst of [false, true]) {
for (const order of ["reconfigure-then-kill", "kill-then-reconfigure"] as const) {
  test(`a delivered kill fences a pending same-generation reconfigure admitted ${order}${deferredFirst ? " across startup deferral" : ""}`, async () => {
    const reconfigure = {
      id: "reconfigure-one",
      kind: "runtime.reconfigure",
      eventSeq: order === "reconfigure-then-kill" ? 1 : 2,
      payload: {
        operationId: "reconfigure-one",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
        model: "gpt-5.6-sol",
        effort: "high",
        fast: false,
      },
    };
    const kill = {
      id: "kill-one",
      kind: "runtime.kill",
      eventSeq: order === "reconfigure-then-kill" ? 2 : 1,
      payload: {
        operationId: "kill-one",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    };
    const transitions: Array<[string, string, string | null | undefined]> = [];
    const statuses = new Map<string, string>();
    const actions: string[] = [];
    let hosted = true;
    let deferred = deferredFirst;
    const pendingEffects = [reconfigure, kill];
    const target = host(async () => ({ outcome: "turn-started", turnId: "unexpected" }));
    const queue = new StructuredDeliveryQueue({
      deferTarget: () => deferred,
      effects: async () => pendingEffects.filter(effect => !["delivered", "failed", "applied"].includes(statuses.get(effect.id) ?? "")),
      status: async id => ({ status: statuses.get(id) ?? "queued", revision: 1 }),
      transition: async (operationId, status, details) => {
        statuses.set(operationId, status);
        transitions.push([operationId, status, details?.reason]);
      },
    }, () => hosted ? target : null, async () => {
      actions.push("terminate");
      hosted = false;
      return true;
    }, undefined, undefined, async () => {
      actions.push("recover");
      hosted = true;
    });

    await queue.drain();
    expect(statuses.get("reconfigure-one")).toBe("failed");
    deferred = false;
    await queue.drain();

    expect(actions).toEqual(["terminate"]);
    expect(hosted).toBeFalse();
    expect(transitions).toEqual([
      ["kill-one", "delivering", undefined],
      ["kill-one", "delivered", undefined],
      ["reconfigure-one", "failed", "conversation-killed"],
    ]);

    // A new operator choice after the stop is independent of the cancelled one.
    pendingEffects.push({ ...reconfigure, id: "reconfigure-later", eventSeq: 3,
      payload: { ...reconfigure.payload, operationId: "reconfigure-later" } });
    await queue.drain();
    expect(statuses.get("reconfigure-later")).toBe("applied");
    expect(actions).toEqual(["terminate", "recover"]);
  });
}
}

for (const eventSeq of [1, 3]) {
  test(`a restarted queue fences only reconfigures preceding its durable kill boundary (${eventSeq})`, async () => {
    const statuses = new Map<string, string>();
    let reconfigures = 0;
    const queue = new StructuredDeliveryQueue({
      effects: async () => [
        { id: "kill-boundary", kind: "runtime.kill-boundary", eventSeq: 2,
          payload: { operationId: "kill-one", conversationId: "conversation-one", admissionEventSeq: 2 } },
        { id: "configure", kind: "runtime.reconfigure", eventSeq, payload: {
          operationId: "configure", conversationId: "conversation-one",
          sessionKey: { engine: "codex", sessionId: "thread-one" }, model: "gpt-5.6-sol", effort: "high", fast: false,
        } },
      ],
      transition: async (id, status) => { statuses.set(id, status); },
    }, () => null, undefined, undefined, undefined, async () => { reconfigures += 1; return "applied"; });
    await queue.drain();
    expect(reconfigures).toBe(eventSeq > 2 ? 1 : 0);
    expect(statuses.get("configure")).toBe(eventSeq > 2 ? "applied" : "failed");
  });
}

test("a failed kill leaves the queued send eligible for its live host", async () => {
  const pending = new Set(["send-one", "kill-one"]);
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const writes: string[] = [];
  const target = host(async (entry) => {
    writes.push(entry.id);
    return { outcome: "turn-started", turnId: `turn:${entry.id}` };
  });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "send-one",
      kind: "runtime.send",
      eventSeq: 1,
      payload: {
        operationId: "send-one",
        conversationId: "conversation-one",
        text: "deliver after the failed kill",
        policy: "queue",
      },
    }, {
      id: "kill-one",
      kind: "runtime.kill",
      eventSeq: 2,
      payload: {
        operationId: "kill-one",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    }].filter((effect) => pending.has(String(effect.payload.operationId))),
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
      if (status === "delivered" || status === "failed") pending.delete(operationId);
    },
  }, () => target, async () => false);

  await queue.drain();

  expect(writes).toEqual(["send-one"]);
  expect(transitions).toEqual([
    ["kill-one", "delivering", undefined],
    ["kill-one", "failed", "structured host termination is unavailable"],
    ["send-one", "delivering", deliveringOwner],
    ["send-one", "delivered", undefined],
  ]);
});

test("concurrent kills finish after the first kill removes the host", async () => {
  const pending = new Set(["kill-one", "kill-two"]);
  const transitions: Array<[string, string]> = [];
  let hosted = true;
  let terminations = 0;
  const target = host(async () => ({ outcome: "turn-started", turnId: "unexpected" }));
  const queue = new StructuredDeliveryQueue({
    effects: async () => [...pending].map((operationId, index) => ({
      id: operationId,
      kind: "runtime.kill",
      eventSeq: index + 1,
      payload: {
        operationId,
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    })),
    transition: async (operationId, status) => {
      transitions.push([operationId, status]);
      if (status === "delivered" || status === "failed") pending.delete(operationId);
    },
  }, () => hosted ? target : null, async () => {
    terminations += 1;
    hosted = false;
    return true;
  });

  await queue.drain();

  expect(terminations).toBe(2);
  expect(transitions).toEqual([
    ["kill-one", "delivering"],
    ["kill-one", "delivered"],
    ["kill-two", "delivering"],
    ["kill-two", "delivered"],
  ]);
  expect(pending.size).toBe(0);
});

test("an absent-host kill retries after terminal projection fails", async () => {
  let pending = true;
  let attempts = 0;
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => pending ? [{
      id: "kill-retry",
      kind: "runtime.kill",
      eventSeq: 1,
      payload: {
        operationId: "kill-retry",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    }] : [],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
      if (status === "delivered" || status === "failed") pending = false;
    },
  }, () => null, async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("dead projection unavailable");
    return true;
  });

  await expect(queue.drain()).rejects.toThrow("dead projection unavailable");

  expect(pending).toBeTrue();
  expect(transitions).toEqual([
    ["kill-retry", "queued", "dead projection unavailable"],
  ]);

  setSystemTime(Date.now() + 1_001);
  await queue.drain();

  expect(pending).toBeFalse();
  expect(transitions).toEqual([
    ["kill-retry", "queued", "dead projection unavailable"],
    ["kill-retry", "delivering", undefined],
    ["kill-retry", "delivered", undefined],
  ]);
});

test("a queued hostless kill past its settlement deadline terminalizes with retry guidance", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let terminations = 0;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "kill-deadline",
      kind: "runtime.kill",
      eventSeq: 1,
      payload: {
        operationId: "kill-deadline",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    }],
    status: async () => ({
      status: "queued",
      admittedAt: "2026-07-22T00:00:00.000Z",
      at: "2026-07-22T00:00:00.000Z",
    }),
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => null, async () => {
    terminations += 1;
    return false;
  });

  await queue.drain();

  expect(terminations).toBe(0);
  expect(transitions).toEqual([[
    "kill-deadline",
    "failed",
    "kill control exceeded its 2-minute settlement deadline; retry from the current conversation state",
  ]]);
});

test("every accepted runtime control shares the bounded terminal deadline", async () => {
  const effects: StructuredDeliveryEffect[] = [
    {
      id: "answer-deadline",
      kind: "runtime.answer",
      eventSeq: 1,
      payload: {
        operationId: "answer-deadline",
        conversationId: "conversation-answer",
        attentionId: "attention-one",
        resolution: { kind: "dismiss" },
      },
    },
    {
      id: "interrupt-deadline",
      kind: "runtime.interrupt",
      eventSeq: 2,
      payload: { operationId: "interrupt-deadline", conversationId: "conversation-interrupt", turnId: "turn-one" },
    },
    {
      id: "kill-deadline-all",
      kind: "runtime.kill",
      eventSeq: 3,
      payload: {
        operationId: "kill-deadline-all",
        conversationId: "conversation-kill",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    },
    {
      id: "compact-deadline",
      kind: "runtime.compact",
      eventSeq: 4,
      payload: {
        operationId: "compact-deadline",
        conversationId: "conversation-compact",
        sessionKey: { engine: "claude", sessionId: "session-one" },
      },
    },
    {
      id: "reconfigure-deadline",
      kind: "runtime.reconfigure",
      eventSeq: 5,
      payload: {
        operationId: "reconfigure-deadline",
        conversationId: "conversation-reconfigure",
        sessionKey: { engine: "codex", sessionId: "thread-two" },
        model: "gpt-5.6-sol",
        effort: "high",
        fast: false,
      },
    },
  ];
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => effects,
    status: async () => ({ status: "queued", admittedAt: "2026-07-22T00:00:00.000Z" }),
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => {
    throw new Error("an expired control must settle before host resolution");
  });

  await queue.drain();

  expect(transitions.sort(([left], [right]) => left.localeCompare(right))).toEqual([
    ["answer-deadline", "failed", "answer control exceeded its 2-minute settlement deadline; retry from the current conversation state"],
    ["compact-deadline", "failed", "compact control exceeded its 2-minute settlement deadline; retry from the current conversation state"],
    ["interrupt-deadline", "failed", "interrupt control exceeded its 2-minute settlement deadline; retry from the current conversation state"],
    ["kill-deadline-all", "failed", "kill control exceeded its 2-minute settlement deadline; retry from the current conversation state"],
    ["reconfigure-deadline", "failed", "reconfigure control exceeded its 2-minute settlement deadline; retry from the current conversation state"],
  ]);
});

test("restart recovery terminalizes a past-deadline issued kill without replaying it", async () => {
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let terminations = 0;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "kill-issued-before-restart",
      kind: "runtime.kill",
      eventSeq: 1,
      payload: {
        operationId: "kill-issued-before-restart",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    }],
    status: async () => ({
      status: "delivering",
      admittedAt: "2026-07-22T00:00:00.000Z",
    }),
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => host(async () => ({ outcome: "turn-started", turnId: "unexpected" })), async () => {
    terminations += 1;
    return true;
  });

  await queue.drain();

  expect(terminations).toBe(0);
  expect(transitions).toEqual([[
    "kill-issued-before-restart",
    "uncertain",
    "kill control exceeded its 2-minute settlement deadline after actuation began; verify the conversation state before retrying",
  ]]);
});

test("restart recovery rejects a queued branch kill before resolving or terminating its shared host", async () => {
  const reason = "branch conversations share their root runtime host; dismiss the branch card or terminate the root conversation explicitly";
  const transitions: Array<[string, string, string | null | undefined]> = [];
  let hostResolutions = 0;
  let terminations = 0;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "queued-branch-kill",
      kind: "runtime.kill",
      eventSeq: 1,
      payload: {
        operationId: "queued-branch-kill",
        conversationId: "conversation-child",
        sessionKey: { engine: "codex", sessionId: "thread-child" },
      },
    }],
    status: async () => ({ status: "queued", admittedAt: new Date().toISOString() }),
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
    },
  }, () => {
    hostResolutions += 1;
    return host(async () => ({ outcome: "turn-started", turnId: "unexpected" }));
  }, async () => {
    terminations += 1;
    return true;
  }, undefined, undefined, undefined, undefined, () => reason);

  await queue.drain();

  expect(hostResolutions).toBe(0);
  expect(terminations).toBe(0);
  expect(transitions).toEqual([["queued-branch-kill", "failed", reason]]);
});

test("a queued hostless kill schedules a drain that will cross its settlement deadline", async () => {
  let retries = 0;
  let terminations = 0;
  const transitions: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "kill-awaiting-deadline",
      kind: "runtime.kill",
      eventSeq: 1,
      payload: {
        operationId: "kill-awaiting-deadline",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    }],
    status: async () => ({
      status: "queued",
      admittedAt: new Date(Date.now() - CONTROL_SETTLEMENT_WINDOW_MS + 30_000).toISOString(),
    }),
    transition: async (_operationId, status) => { transitions.push(status); },
  }, () => null, async () => {
    terminations += 1;
    return false;
  }, () => {
    retries += 1;
  });

  await queue.drain();

  expect(terminations).toBe(1);
  expect(transitions).toEqual([]);
  expect(retries).toBe(1);
});

test("an active-host kill retries after terminal projection fails", async () => {
  let pending = true;
  let attempts = 0;
  const transitions: Array<[string, string, string | null | undefined]> = [];
  const target = host(async () => ({ outcome: "turn-started", turnId: "unexpected" }));
  const queue = new StructuredDeliveryQueue({
    effects: async () => pending ? [{
      id: "kill-active-retry",
      kind: "runtime.kill",
      eventSeq: 1,
      payload: {
        operationId: "kill-active-retry",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
      },
    }] : [],
    transition: async (operationId, status, details) => {
      transitions.push([operationId, status, details?.reason]);
      if (status === "delivered" || status === "failed") pending = false;
    },
  }, () => target, async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("dead projection unavailable");
    return true;
  });

  await expect(queue.drain()).rejects.toThrow("dead projection unavailable");

  expect(pending).toBeTrue();
  expect(transitions).toEqual([
    ["kill-active-retry", "delivering", undefined],
    ["kill-active-retry", "queued", "dead projection unavailable"],
  ]);

  setSystemTime(Date.now() + 1_001);
  await queue.drain();

  expect(pending).toBeFalse();
  expect(transitions).toEqual([
    ["kill-active-retry", "delivering", undefined],
    ["kill-active-retry", "queued", "dead projection unavailable"],
    ["kill-active-retry", "delivering", undefined],
    ["kill-active-retry", "delivered", undefined],
  ]);
});

/**
 * A durable delivery journal small enough to be read twice, by two executors
 * (#1131). The receipt keeps whatever reason the transition recorded, because
 * that is where an executor stamps the claim it is delivering under.
 */
function ownershipJournal(claim: () => string | null): {
  port: StructuredDeliveryQueuePort;
  receipts: Map<string, { status: string; reason?: string | null }>;
  writes: string[];
  pending: Set<string>;
  transitions: Array<[string, string, string | null]>;
} {
  const receipts = new Map<string, { status: string; reason?: string | null }>([
    ["op-owned", { status: "queued", reason: null }],
  ]);
  const pending = new Set(["op-owned"]);
  const writes: string[] = [];
  const transitions: Array<[string, string, string | null]> = [];
  return {
    receipts,
    writes,
    pending,
    transitions,
    port: {
      effects: async () => [...pending].map((operationId) => ({
        id: `effect:${operationId}`,
        kind: "runtime.send",
        eventSeq: 21,
        payload: { kind: "send", operationId, conversationId: "conversation-one", text: "ship it", idempotencyKey: "owned", policy: "queue" },
      })),
      transition: async (operationId, status, details) => {
        transitions.push([operationId, status, details?.reason ?? null]);
        receipts.set(operationId, { status, reason: details?.reason ?? null });
        if (status !== "queued" && status !== "delivering") pending.delete(operationId);
      },
      status: async (operationId) => receipts.get(operationId) ?? null,
      hostClaim: () => claim(),
    },
  };
}

test("a delivering send whose executor still owns the host is left to that executor", async () => {
  /* The row an executor writes before it calls the engine says only that
     actuation began; whether it was ABANDONED is a separate question, and the
     answer used to be assumed. A second executor draining the same journal
     during a release succession would terminalize a send the first one was
     still delivering — the durable fence dropping work that was going
     somewhere. The claim it recorded is the evidence: while it still owns the
     host, the row is its to settle. */
  let claim: string | null = "claim-alpha:3";
  const journal = ownershipJournal(() => claim);
  const writes: string[] = [];
  const engine = () => host(async (entry) => {
    writes.push(entry.id);
    return { outcome: "turn-started" as const, turnId: "turn-owned" };
  });

  /* The owner takes it into delivery and does not come back within this pass —
     the send is on the wire. */
  const owner = new StructuredDeliveryQueue(journal.port, engine);
  await owner.drain();
  expect(writes).toEqual(["op-owned"]);
  const recorded = journal.transitions.find(([, status]) => status === "delivering")?.[2] ?? null;
  expect(recorded).toContain("delivering-owner:");
  journal.receipts.set("op-owned", { status: "delivering", reason: recorded });
  journal.pending.add("op-owned");

  /* A second executor, drained while the first still holds the claim. */
  const successor = new StructuredDeliveryQueue(journal.port, engine);
  await successor.drain();
  expect(writes).toEqual(["op-owned"]);
  expect(journal.receipts.get("op-owned")).toMatchObject({ status: "delivering", reason: recorded });

  /* Ownership actually changes — the host was re-adopted, so the earlier
     executor can no longer write to the engine and can no longer answer for the
     send either. NOW it is abandoned, and it ends the only way an actuated send
     may: unverified, never queued, never written again. */
  claim = "claim-beta:4";
  const afterHandover = new StructuredDeliveryQueue(journal.port, engine);
  await afterHandover.drain();
  expect(writes).toEqual(["op-owned"]);
  expect(journal.receipts.get("op-owned")).toMatchObject({
    status: "uncertain",
    reason: "delivery was started by an earlier executor; whether it reached the recipient is unverified",
  });
});

test("a delivering send whose ownership evidence cannot be read is left to its executor", async () => {
  /* The finding this closes: an absent or failing claim read arrived at the
     comparison as `null` and lost it, so a gap in the claim projection was
     enough to terminalize a send another executor was actuating right then.
     Absence of evidence is not evidence of a handover. Both shapes of "cannot
     read" — a projection with nothing recorded, and one that throws — leave the
     row where it is; the receipt deadline is what ends a send whose owner never
     comes back, and it needs none of this to be healthy. */
  let claim: () => string | null = () => "claim-alpha:3";
  const journal = ownershipJournal(() => claim());
  const writes: string[] = [];
  const engine = () => host(async (entry) => {
    writes.push(entry.id);
    return { outcome: "turn-started" as const, turnId: "turn-owned" };
  });

  const owner = new StructuredDeliveryQueue(journal.port, engine);
  await owner.drain();
  const recorded = journal.transitions.find(([, status]) => status === "delivering")?.[2] ?? null;
  expect(recorded).toContain("delivering-owner:");
  const stillDelivering = () => {
    journal.receipts.set("op-owned", { status: "delivering", reason: recorded });
    journal.pending.add("op-owned");
  };

  /* Nothing recorded for the conversation. */
  claim = () => null;
  stillDelivering();
  await new StructuredDeliveryQueue(journal.port, engine).drain();
  expect(writes).toEqual(["op-owned"]);
  expect(journal.receipts.get("op-owned")).toMatchObject({ status: "delivering", reason: recorded });

  /* The read itself fails. */
  claim = () => { throw new Error("claim projection is unavailable"); };
  stillDelivering();
  await new StructuredDeliveryQueue(journal.port, engine).drain();
  expect(writes).toEqual(["op-owned"]);
  expect(journal.receipts.get("op-owned")).toMatchObject({ status: "delivering", reason: recorded });

  /* No pass has terminalized it, and none has sent it again either — the row is
     still exactly where its executor left it. */
  expect(journal.transitions.filter(([, status]) => status === "uncertain")).toEqual([]);

  /* And an explicitly DIFFERENT claim, which is the only evidence that proves
     the executor can no longer write to the engine, still ends it. */
  claim = () => "claim-beta:4";
  stillDelivering();
  await new StructuredDeliveryQueue(journal.port, engine).drain();
  expect(writes).toEqual(["op-owned"]);
  expect(journal.receipts.get("op-owned")).toMatchObject({
    status: "uncertain",
    reason: "delivery was started by an earlier executor; whether it reached the recipient is unverified",
  });
});

test("a delivering send this executor abandoned itself settles unverified rather than waiting on itself", async () => {
  /* Ownership evidence must never become a way to hang: a row this executor
     wrote and then lost — a pass that threw between the engine write and the
     transition — matches the current claim, and there is nobody but this pass
     to end it. */
  const journal = ownershipJournal(() => "claim-alpha:3");
  const writes: string[] = [];
  const queue = new StructuredDeliveryQueue(journal.port, () => host(async (entry) => {
    writes.push(entry.id);
    throw new Error("runtime stopped before confirmation commit");
  }));

  await queue.drain().catch(() => undefined);
  expect(journal.receipts.get("op-owned")?.status).toBe("uncertain");
  /* The pass that threw before its own transition landed: the row is still
     `delivering`, stamped by this very executor. */
  journal.receipts.set("op-owned", {
    status: "delivering",
    reason: journal.transitions.find(([, status]) => status === "delivering")?.[2] ?? null,
  });
  journal.pending.add("op-owned");
  await queue.drain();

  expect(writes).toEqual(["op-owned"]);
  expect(journal.receipts.get("op-owned")?.status).toBe("uncertain");
});

test("a claim unavailable before the delivering write leaves the send to its executor", async () => {
  /* The gap that survived inside the ownership fix: the claim read failed at
     the moment the row was WRITTEN, so the row carried no ownership, and the
     next executor read that absence as a handover and terminalized a send the
     first one was actuating right then. The same unreadable evidence, one step
     earlier. The stamp records the executor either way now, with the claim
     recorded as unknown — nothing to compare against, so nothing is proved. */
  let claim: () => string | null = () => { throw new Error("claim projection is unavailable"); };
  const journal = ownershipJournal(() => claim());
  const writes: string[] = [];
  const engine = () => host(async (entry) => {
    writes.push(entry.id);
    return { outcome: "turn-started" as const, turnId: "turn-owned" };
  });

  const owner = new StructuredDeliveryQueue(journal.port, engine);
  await owner.drain();
  expect(writes).toEqual(["op-owned"]);
  const recorded = journal.transitions.find(([, status]) => status === "delivering")?.[2] ?? null;
  expect(recorded).toContain("delivering-owner:");
  journal.receipts.set("op-owned", { status: "delivering", reason: recorded });
  journal.pending.add("op-owned");

  /* A second executor drains, and its own claim read works perfectly. It still
     cannot say the first executor lost the host, because the row never recorded
     which claim it was delivering under. */
  claim = () => "claim-beta:4";
  await new StructuredDeliveryQueue(journal.port, engine).drain();

  expect(writes).toEqual(["op-owned"]);
  expect(journal.receipts.get("op-owned")).toMatchObject({ status: "delivering", reason: recorded });
  expect(journal.transitions.filter(([, status]) => status === "uncertain")).toEqual([]);
});

test("an unreadable operation status blocks the drain instead of actuating past the fence", async () => {
  /* The status read is what tells this pass that an executor already handed
     this send to the engine. Failing it used to arrive as `null` — the same
     value a send nobody has touched produces — and the pass went on to the
     engine call, so one unreachable journal read was the whole distance between
     a send and a SECOND copy of it. */
  const writes: string[] = [];
  const transitions: Array<[string, string]> = [];
  let readable = false;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-status-unreadable",
      kind: "runtime.send",
      eventSeq: 50,
      payload: {
        kind: "send",
        operationId: "op-status-unreadable",
        conversationId: "conversation-one",
        text: "hold the cutover until I say go",
        policy: "queue",
      },
    }],
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
    status: async () => {
      if (!readable) throw new Error("runtime host is unavailable");
      return { status: "delivering", reason: "delivering-owner:another-executor@claim-beta:4" };
    },
    /* The host has since been re-adopted, so the recorded owner's claim is
       explicitly no longer the current one — the one piece of evidence that
       proves the row's writer can no longer answer for it. */
    hostClaim: () => "claim-gamma:9",
  }, () => host(async (entry) => {
    writes.push(entry.id);
    return { outcome: "turn-started", turnId: "turn-status" };
  }));

  await queue.drain();

  expect(writes).toEqual([]);
  expect(transitions).toEqual([]);

  /* And once the journal answers, the fence it was hiding is applied. */
  readable = true;
  await queue.drain();

  expect(writes).toEqual([]);
  expect(transitions).toEqual([["op-status-unreadable", "uncertain"]]);
});

test("an unreadable settlement record blocks the drain instead of actuating past the fence", async () => {
  /* The other fence, from the durable record: a send a receipt query already
     ended during an outage must not arrive once the socket comes back. An
     unreadable record used to become `false` — indistinguishable from a record
     that says the send is still open — and the delivery went out after the
     sender had been told it had not. */
  const writes: string[] = [];
  const transitions: Array<[string, string]> = [];
  let readable = false;
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-record-unreadable",
      kind: "runtime.send",
      eventSeq: 51,
      payload: {
        kind: "send",
        operationId: "op-record-unreadable",
        conversationId: "conversation-one",
        text: "hold the cutover until I say go",
        policy: "queue",
      },
    }],
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
    settled: () => {
      if (!readable) throw new Error("delivery record is unavailable");
      return true;
    },
  }, () => host(async (entry) => {
    writes.push(entry.id);
    return { outcome: "turn-started", turnId: "turn-record" };
  }));

  await queue.drain();

  expect(writes).toEqual([]);
  expect(transitions).toEqual([]);

  readable = true;
  await queue.drain();

  expect(writes).toEqual([]);
  expect(transitions).toEqual([["op-record-unreadable", "uncertain"]]);
});

test("an unreadable status leaves a compaction unissued rather than compacting a thread twice", async () => {
  /* A control is fenced by the same read, and the duplicate it prevents is a
     second compaction of a thread an earlier executor may already have
     compacted (#862). The pass issues nothing and comes back. */
  const compactions: string[] = [];
  const transitions: Array<[string, string]> = [];
  let readable = false;
  const compactHost = Object.assign(host(async () => ({ outcome: "turn-started" as const, turnId: "unused" })), {
    compact: async (request: { operationId: string }) => {
      compactions.push(request.operationId);
      return { compactionId: "compaction-one" };
    },
  });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-compact-unreadable",
      kind: "runtime.compact",
      eventSeq: 52,
      payload: {
        operationId: "op-compact-unreadable",
        conversationId: "conversation-one",
        sessionKey: { engine: "codex", sessionId: "session-one" },
      },
    }],
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
    status: async () => {
      if (!readable) throw new Error("runtime host is unavailable");
      return { status: "delivering" };
    },
  }, () => compactHost);

  await queue.drain();

  expect(compactions).toEqual([]);
  expect(transitions).toEqual([]);

  readable = true;
  await queue.drain();

  expect(compactions).toEqual([]);
  expect(transitions).toEqual([["op-compact-unreadable", "uncertain"]]);
});

test("an unreadable host state leaves the send unhanded rather than delivering on it", async () => {
  /* The live host's state is a failable read like the journal fences, and it is
     the last one before the engine write. It used to be read bare here, so the
     only thing standing between a message and an unreadable host was an
     exception thrown out of the whole pass; every other host state — idle,
     active, dead — decides something, and "could not be read" decides nothing.
     The pass writes nothing and comes back. */
  const writes: string[] = [];
  const transitions: Array<[string, string]> = [];
  let retries = 0;
  let readable = false;
  const target = host(async (entry) => {
    writes.push(entry.id);
    return { outcome: "turn-started", turnId: "turn-state" };
  });
  target.health = async () => {
    if (!readable) throw new Error("structured host socket timed out");
    return idleState();
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => (transitions.some(([, status]) => status === "delivered") ? [] : [{
      id: "effect:op-state-unreadable",
      kind: "runtime.send",
      eventSeq: 60,
      payload: {
        kind: "send",
        operationId: "op-state-unreadable",
        conversationId: "conversation-one",
        text: "roll the cutover forward",
        policy: "queue",
      },
    }]),
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
  }, () => target, undefined, () => { retries += 1; });

  await queue.drain();

  expect(writes).toEqual([]);
  expect(transitions).toEqual([]);
  expect(retries).toBeGreaterThan(0);

  /* And once the host answers for itself, the same send is delivered once. */
  readable = true;
  await queue.drain();

  expect(writes).toEqual(["op-state-unreadable"]);
  expect(transitions).toEqual([
    ["op-state-unreadable", "delivering"],
    ["op-state-unreadable", "delivered"],
  ]);
});

test("an unreadable host state after a failed control never issues the control again", async () => {
  /* `queued` on a control that already reached the engine hands it to a later
     pass to issue a SECOND time, and that is only honest where the host is read
     to be GONE. This read used to become `null` on failure and land in exactly
     that branch, so one unreadable host state was the whole distance between an
     answer and two of them. */
  const answers: string[] = [];
  const transitions: Array<[string, string]> = [];
  const terminal = new Set<string>();
  const target = host(async () => ({ outcome: "turn-started", turnId: "turn-unused" }));
  target.answer = async (attentionId) => {
    answers.push(attentionId);
    issued = true;
    throw new Error("attention answer timed out; outcome is uncertain");
  };
  /* Readable while the control is issued — a host that could not be read is
     never actuated against at all — and unreadable from the moment the answer
     failed, which is the outage this test is about. */
  let issued = false;
  target.health = async () => {
    if (issued) throw new Error("structured host socket timed out");
    return idleState();
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => (terminal.has("op-answer-unreadable") ? [] : [{
      id: "effect:op-answer-unreadable",
      kind: "runtime.answer",
      eventSeq: 61,
      payload: {
        operationId: "op-answer-unreadable",
        conversationId: "conversation-one",
        attentionId: "question-one",
        resolution: { answer: "yes" },
      },
    }]),
    transition: async (operationId, status) => {
      transitions.push([operationId, status]);
      if (status === "failed" || status === "answered" || status === "delivered") terminal.add(operationId);
    },
  }, () => target);

  await queue.drain();
  await queue.drain();

  expect(answers).toEqual(["question-one"]);
  expect(transitions).toEqual([
    ["op-answer-unreadable", "delivering"],
    ["op-answer-unreadable", "failed"],
  ]);
});

test("an unreadable host state issues no control at all", async () => {
  /* The other half of the same call site: an answer and an interrupt are engine
     writes, so a host whose state could not be read is not written to in the
     first place, exactly as a message is not handed over on one. */
  const answers: string[] = [];
  const transitions: Array<[string, string]> = [];
  const target = host(async () => ({ outcome: "turn-started", turnId: "turn-unused" }));
  target.answer = async (attentionId) => { answers.push(attentionId); };
  target.health = async () => { throw new Error("structured host socket timed out"); };
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:op-answer-unreadable-state",
      kind: "runtime.answer",
      eventSeq: 62,
      payload: {
        operationId: "op-answer-unreadable-state",
        conversationId: "conversation-one",
        attentionId: "question-one",
        resolution: { answer: "yes" },
      },
    }],
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
  }, () => target);

  await queue.drain();

  expect(answers).toEqual([]);
  expect(transitions).toEqual([]);
});

test("unsupported active steering refuses before the Claude broker can write or interrupt", async () => {
  let writes = 0;
  let interrupts = 0;
  const transitions: string[] = [];
  const broker: EngineHost = { ...host(async () => { writes++; return { outcome: "queued-next-turn", turnId: "incumbent" }; }),
    supportsSteer: false,
    health: async () => ({ ...idleState(), status: "active", activeTurnRef: "incumbent" }),
    interrupt: async () => { interrupts++; },
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:unsupported", eventSeq: 1, kind: "runtime.send", payload: {
      operationId: "unsupported", conversationId: "conversation-broker", text: "supplementary", policy: "steer-if-active", turnId: "incumbent",
    } }],
    transition: async (_id, status, details) => { transitions.push(`${status}:${details?.reason}`); },
  }, () => broker);
  await queue.drain();
  expect(writes).toBe(0); expect(interrupts).toBe(0);
  expect(transitions).toEqual(["failed:unsupported-steering"]);
});

/* The sweep's actual request joins the seat's running turn. */
test("a deputy's end note joins the running turn by steer and never interrupts it", async () => {
  const request = deputySeatNoteRequest({ seatPath: "/t/seat.jsonl", seatConversationId: "conversation-seat" }, "deputy_note_x", "Your parallel self handled: «file a task».");
  let active = true;
  const sent: string[] = [];
  let interrupts = 0;
  const transitions: Array<[string, string]> = [];
  const engine = host(async (entry) => { sent.push(entry.id); return { outcome: "turn-started", turnId: "turn-note" }; });
  engine.interrupt = async () => { interrupts += 1; };
  engine.health = async () => ({ ...idleState(), status: active ? "active" : "idle", activeTurnRef: active ? "turn-seat" : null });
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:note", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: request.clientMessageId, conversationId: request.conversationId, text: request.text, policy: request.policy, origin: request.origin } }],
    transition: async (operationId, status) => { transitions.push([operationId, status]); },
  }, () => engine);

  await queue.drain();
  expect(sent).toEqual(["deputy_note_x"]);
  expect(interrupts).toBe(0);

  active = false;
  expect(sent).toEqual(["deputy_note_x"]);
  expect(interrupts).toBe(0);
  expect(transitions.at(-1)).toEqual(["deputy_note_x", "delivered"]);
});


function steerQueueFixture(policies: string[] = ["steer-or-queue"], conversations = policies.map(() => "conversation-a")) {
  const effects = policies.map((policy, i) => ({ id: `effect:m${i}`, kind: "runtime.send", eventSeq: i + 1,
    payload: { kind: "send", operationId: `m${i}`, conversationId: conversations[i]!, text: `note ${i}`, policy } }));
  const states = new Map<string, { status: string; revision: number; reason?: string }>(effects.map(e => [e.payload.operationId, { status: "queued", revision: 1 }]));
  const transitions: Array<{id: string; status: string; reason?: string | null}> = [];
  const writes: string[] = [];
  const interrupts: string[] = [];
  let active: string | null = "turn-a";
  const target = host(async entry => { writes.push(`start:${entry.id}`); active = "turn-next"; return { outcome: "turn-started", turnId: active }; });
  target.health = async () => ({ ...idleState(), status: active ? "active" : "idle", activeTurnRef: active });
  target.interrupt = async turn => { interrupts.push(turn); active = null; };
  target.steer = async entry => { writes.push(`steer:${entry.id}`); return { turnId: active!, observe: async () => "landed" }; };
  const port: StructuredDeliveryQueuePort = {
    effects: async () => effects.filter(e => !["delivered", "failed", "uncertain"].includes(states.get(e.payload.operationId)!.status)),
    status: async id => states.get(id) ?? null,
    hostClaim: async () => "fixture-owner",
    transition: async (id, status, details) => {
      transitions.push({id, status, reason: details?.reason});
      states.set(id, { status, revision: (states.get(id)?.revision ?? 0) + 1, ...(details?.reason ? {reason: details.reason} : {}) });
    },
  };
  const queue = new StructuredDeliveryQueue(port, () => target);
  return { queue, target, states, writes, interrupts, transitions, setActive: (turn: string | null) => { active = turn; }, effects, port };
}

test("an explicit next-turn fence waits through a running turn without steering", async () => {
  const f = steerQueueFixture();
  Object.assign(f.effects[0]!.payload, { turnId: null });
  await f.queue.drain(); await f.queue.drain();
  expect(f.writes).toEqual([]);
  expect(f.interrupts).toEqual([]);
  expect(f.states.get("m0")!.status).toBe("queued");
  f.setActive(null);
  await f.queue.drain(); await f.queue.drain();
  expect(f.writes).toEqual(["start:m0"]);
  expect(f.states.get("m0")!.status).toBe("delivered");
});

for (const fallback of ["claude", "copilot"]) test(`steer-or-queue waits durably on ${fallback} without declared queued-send support`, async () => {
  const f = steerQueueFixture();
  Object.assign(f.target, { supportsSteer: false, ...(fallback === "copilot" ? {steerFallback: "interrupt"} : {}) });
  await f.queue.drain(); await f.queue.drain();
  expect(f.writes).toEqual([]); expect(f.interrupts).toEqual([]);
  expect(f.states.get("m0")!.status).toBe("queued");
  f.setActive(null); await f.queue.drain();
  expect(f.writes).toEqual(["start:m0"]); expect(f.states.get("m0")!.status).toBe("delivered");
});

for (const policy of ["queue", "steer-or-queue"]) test(`${policy} queues in engine order during a turn and respects the update hold`, async () => {
  const f = steerQueueFixture([policy, policy]);
  for (const effect of f.effects) Object.assign(effect.payload, { origin: { kind: "agent" } });
  Object.assign(f.target, { supportsSteer: false, supportsQueuedSend: true });
  f.target.send = async entry => {
    f.writes.push(`queue:${entry.id}:${entry.expectedTurnId}`);
    return { outcome: "queued-next-turn", turnId: entry.id };
  };
  let held = true;
  f.port.autonomousTurnHeld = () => held;
  await f.queue.drain();
  expect(f.writes).toEqual([]);
  held = false;
  await f.queue.drain();
  await f.queue.drain();
  expect(f.writes).toEqual(["queue:m0:turn-a", "queue:m1:turn-a"]);
  expect(f.interrupts).toEqual([]);
  expect([...f.states.values()].map(receipt => receipt.status)).toEqual(["delivered", "delivered"]);
});

test("a queued send awaiting its turn frees the lane and holds later messages behind it", async () => {
  const f = steerQueueFixture(["queue", "queue"]);
  Object.assign(f.target, { supportsSteer: false, supportsQueuedSend: true });
  const confirmations = new Map<string, (receipt: { outcome: "queued-next-turn"; turnId: string }) => void>();
  f.target.send = entry => {
    f.writes.push(`queue:${entry.id}`);
    return new Promise(resolve => confirmations.set(entry.id, resolve));
  };
  await f.queue.drain();
  await f.queue.drain();
  expect(f.writes).toEqual(["queue:m0"]);
  expect(f.states.get("m0")!.status).toBe("delivering");
  expect(f.states.get("m1")!.status).toBe("queued");
  confirmations.get("m0")!({ outcome: "queued-next-turn", turnId: "m0" });
  for (let attempt = 0; attempt < 50 && f.states.get("m0")!.status !== "delivered"; attempt += 1) await Bun.sleep(1);
  expect(f.states.get("m0")!.status).toBe("delivered");
  await f.queue.drain();
  expect(f.writes).toEqual(["queue:m0", "queue:m1"]);
  confirmations.get("m1")!({ outcome: "queued-next-turn", turnId: "m1" });
  for (let attempt = 0; attempt < 50 && f.states.get("m1")!.status !== "delivered"; attempt += 1) await Bun.sleep(1);
  expect([...f.states.values()].map(receipt => receipt.status)).toEqual(["delivered", "delivered"]);
  expect(f.interrupts).toEqual([]);
});

test("a refused steer waits on the same turn across passes", async () => {
  const f = steerQueueFixture();
  f.target.steer = async entry => { f.writes.push(`steer:${entry.id}`); throw new StructuredSendRefusedError("cannot steer a compact turn"); };
  await f.queue.drain(); await f.queue.drain();
  expect(f.writes).toEqual(["steer:m0"]);
  expect(f.states.get("m0")).toMatchObject({ status: "queued", reason: "steer-refused: cannot steer a compact turn" });
  f.setActive(null); await f.queue.drain();
  expect(f.writes).toEqual(["steer:m0", "start:m0"]);
});

test("unobserved steering releases other conversations and preserves same-turn order", async () => {
  const f = steerQueueFixture(["steer-or-queue", "steer-or-queue", "queue"], ["conversation-a", "conversation-a", "conversation-b"]);
  const observers: Array<(value: "landed") => void> = [];
  f.target.steer = async entry => {
    f.writes.push(`steer:${entry.id}`);
    const promise = new Promise<"landed">(resolve => { observers.push(resolve); });
    return { turnId: "turn-a", observe: () => promise };
  };
  const other = host(async entry => { f.writes.push(`other:${entry.id}`); return { outcome: "turn-started", turnId: "turn-b" }; });
  const queue = new StructuredDeliveryQueue(f.port, id => id === "conversation-a" ? f.target : other);
  await queue.drain(); await queue.drain();
  expect(f.writes.filter(w => w.startsWith("steer:"))).toEqual(["steer:m0", "steer:m1"]);
  expect(f.writes).toContain("other:m2");
  expect(f.states.get("m0")!.status).toBe("delivering");
  observers.forEach(resolve => resolve("landed"));
  await Promise.resolve(); await Promise.resolve();
  expect(f.states.get("m0")!.status).toBe("delivered");
});

for (const nextTurn of [null, "other-turn"]) test(`an ended turn waits for the earlier steer before a later send with next turn ${nextTurn}`, async () => {
  const f = steerQueueFixture(["steer-or-queue", "steer-or-queue"]);
  f.effects.pop();
  let resolve!: (value: "dropped") => void;
  f.target.steer = async entry => {
    f.writes.push(`steer:${entry.id}`);
    return { turnId: "turn-a", observe: () => new Promise<"dropped">(r => { resolve = r; }) };
  };
  await f.queue.drain();
  f.setActive(nextTurn);
  f.effects.push({ id: "effect:m1", kind: "runtime.send", eventSeq: 2,
    payload: { kind: "send", operationId: "m1", conversationId: "conversation-a", text: "later", policy: "steer-or-queue" } });
  await f.queue.drain();
  expect(f.writes).toEqual(["steer:m0"]);
  resolve("dropped"); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  f.setActive(null);
  f.target.steer = async entry => { f.writes.push(`steer:${entry.id}`); return { turnId: "turn-next", observe: async () => "landed" }; };
  await f.queue.drain();
  expect(f.writes).toEqual(["steer:m0", "start:m0", "steer:m1"]);
});

test("an operator interrupt proceeds while an agent steer is observing", async () => {
  const f = steerQueueFixture(["steer-or-queue", "interrupt-active"]);
  let resolve!: (value: "landed") => void;
  f.target.steer = async entry => {
    f.writes.push(`steer:${entry.id}`);
    return { turnId: "turn-a", observe: () => new Promise<"landed">(r => { resolve = r; }) };
  };
  await f.queue.drain();
  expect(f.interrupts).toEqual(["turn-a"]);
  expect(f.writes).toEqual(["steer:m0", "start:m1"]);
  resolve("landed"); await Promise.resolve();
});

for (const policy of ["steer-or-queue", "steer-if-active"]) test(`${policy} unknown is absorbing and dropped explicit steer fails`, async () => {
  const f = steerQueueFixture([policy]);
  f.target.steer = async entry => { f.writes.push(`steer:${entry.id}`); return { turnId: "turn-a", observe: async () => "unknown" }; };
  await f.queue.drain(); await Promise.resolve(); await f.queue.drain();
  expect(f.states.get("m0")!.status).toBe("uncertain");
  expect(f.writes).toEqual(["steer:m0"]);
  const dropped = steerQueueFixture([policy]);
  dropped.target.steer = async () => ({ turnId: "turn-a", observe: async () => "dropped" });
  await dropped.queue.drain(); await Promise.resolve();
  expect(dropped.states.get("m0")!.status).toBe(policy === "steer-or-queue" ? "queued" : "failed");
  expect((await dropped.target.health()).status).toBe("active");
});

test.each(["steer", "idle", "unsupported", "interrupt", "fallback-policy", "fallback-effect"] as const)("update drain permits original-turn steering and holds fresh %s turn actuation", async (seam) => {
  const f = steerQueueFixture([seam === "interrupt" ? "interrupt-active" : seam === "fallback-policy" ? "steer-if-active" : seam === "fallback-effect" ? "queue" : "steer-or-queue"]);
  Object.assign(f.effects[0].payload, { origin: { kind: "agent" } });
  if (seam === "fallback-effect") Object.assign(f.effects[0], { kind: "runtime.steer" });
  let held = true;
  f.port.autonomousTurnHeld = () => held;
  if (seam === "idle") f.setActive(null);
  if (seam === "unsupported" || seam.startsWith("fallback")) Object.assign(f.target, { supportsSteer: false, steerFallback: "interrupt" });
  await f.queue.drain();
  expect(f.interrupts).toEqual([]);
  if (seam === "steer") { expect(f.writes).toEqual(["steer:m0"]); return; }
  expect(f.writes).toEqual([]); expect(f.states.get("m0")!.status).toBe("queued");
  held = false; f.setActive(null);
  await f.queue.drain(); await f.queue.drain();
  expect(f.writes).toEqual(["start:m0"]);
});
test("a fresh autonomous message cannot recover a missing host during update drain", async () => {
  const f = steerQueueFixture();
  Object.assign(f.effects[0].payload, { origin: { kind: "agent" } });
  f.port.autonomousTurnHeld = () => true;
  let recoveries = 0;
  const queue = new StructuredDeliveryQueue(f.port, () => null, undefined, undefined, async () => { recoveries++; return false; });
  await queue.drain(); await queue.drain();
  expect(recoveries).toBe(0); expect(f.transitions).toEqual([]);
});

test.each(["running", "attention", "flags", "unreadable"])("automatic kill defers owned host with %s evidence", async (scenario) => {
  let pending = true;
  let receiptStatus = "queued";
  let claim: import("./contracts").RuntimeRetirementClaim | undefined;
  let terminations = 0;
  const transitions: string[] = [];
  const owned = host(async () => { throw new Error("no delivery expected"); });
  owned.health = async () => {
    if (scenario === "unreadable") throw new Error("health unavailable");
    return { ...idleState(), ...(scenario === "running" ? { status: "active" as const, activeTurnRef: "resumed-turn" } : {}),
      pendingAttention: scenario === "attention" ? ["request-one"] : [],
      activeFlags: scenario === "flags" ? ["busy"] : [] };
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => pending ? [{ id: "effect:retire-one", kind: "runtime.kill", eventSeq: 1,
      payload: { operationId: "retire-one", conversationId: "conversation-one", sessionKey: { engine: "codex", sessionId: "generation-one" },
        onlyIfIdle: { revision: 4, writerClaim: "owner:1" } } }] : [],
    status: async () => ({ status: receiptStatus, retirementClaim: claim, revision: 1 }),
    transition: async (_id, status, _details, options) => { receiptStatus = status; claim = options?.retirementClaim; transitions.push(status); if (status === "failed") pending = false; },
  }, () => owned, async () => { terminations++; return true; });
  await queue.drain();
  expect(terminations).toBe(0);
  expect(transitions).toEqual(["delivering", "failed"]);
});


test.each(["native-queue", "native-inject", "structured-image-v1", "native-turn-profile", "native-multi-agent-deny:Task"])("automatic kill permits idle capability marker %s", async (flag) => {
  let pending = true;
  let terminations = 0;
  let receiptStatus = "queued";
  let claim: import("./contracts").RuntimeRetirementClaim | undefined;
  const owned = host(async () => { throw new Error("no delivery expected"); });
  owned.health = async () => ({ ...idleState(), activeFlags: [flag] });
  const queue = new StructuredDeliveryQueue({
    effects: async () => pending ? [{ id: "effect:retire-capability", kind: "runtime.kill", eventSeq: 1,
      payload: { operationId: "retire-capability", conversationId: "conversation-one", sessionKey: { engine: "codex", sessionId: "generation-one" },
        onlyIfIdle: { revision: 4, writerClaim: "owner:1" } } }] : [],
    status: async () => ({ status: receiptStatus, retirementClaim: claim, revision: 1 }),
    transition: async (_id, status, _details, options) => { receiptStatus = status; claim = options?.retirementClaim; if (status === "delivered") pending = false; },
  }, () => owned, async () => { terminations++; return true; });
  await queue.drain();
  expect(terminations).toBe(1);
});


test.each(["unchanged", "active", "claim-cancelled", "unreadable", "post-claim-cancelled", "post-claim-unreadable", "missing-guard"] as const)("idle continuation execution preserves its fence: %s", scenario => {
  let status = "queued";
  let reads = 0;
  let sends = 0;
  const queue = new StructuredDeliveryQueue({
    effects: async () => status === "queued" ? [{ id: "effect:automatic", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "automatic", conversationId: "conversation-one", text: "continue", policy: "queue", turnId: null,
        onlyIfIdle: { revision: 1, writerClaim: "owner:1" } } }] : [],
    status: async () => {
      reads += 1;
      if (scenario === "unreadable" && status === "delivering") throw new Error("journal unavailable");
      return { status, revision: 1 } as Awaited<ReturnType<NonNullable<StructuredDeliveryQueuePort["status"]>>>;
    },
    ...(scenario === "missing-guard" ? {} : { idleContinuationCurrent: async () => {
      if (scenario === "post-claim-unreadable") throw new Error("session unavailable");
      return scenario !== "post-claim-cancelled";
    } }),
    hostClaim: async () => "owner:1",
    transition: async (_operation, next) => { status = next === "delivering" && scenario === "claim-cancelled" ? "failed" : next; },
  }, () => ({ ...host(async entry => {
    expect(entry.expectedTurnId).toBeNull();
    sends += 1;
    return { outcome: "turn-started" as const, turnId: "automatic-turn" };
  }), health: async () => scenario === "active" ? { ...idleState(), status: "active" as const, activeTurnRef: "operator-turn" } : idleState() }));
  return queue.drain().then(() => {
    expect(reads).toBeGreaterThan(0);
    expect(sends).toBe(scenario === "unchanged" ? 1 : 0);
    if (["active", "claim-cancelled", "post-claim-cancelled", "missing-guard"].includes(scenario)) expect(status).toBe("failed");
    if (scenario === "post-claim-unreadable") expect(status).toBe("queued");
  });
});


test.each(["current", "revoked", "no-guard", "unreadable", "read-error", "host-await"] as const)("seat reset recovery checks authority after claim and at native write: %s", async scenario => {
  let status = "queued", sends = 0, guardCalls = 0;
  let unavailable = scenario === "read-error";
  let revoked = scenario === "revoked";
  const queue = new StructuredDeliveryQueue({
    effects: async () => status === "queued" ? [{ id: "effect:seat-reset", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "seat-reset", conversationId: "conversation-one", text: "continuation", policy: "queue", turnId: null,
        origin: { kind: "agent", role: SEAT_QUOTA_RECOVERY_ROLE, project: "fixture" }, onlyIfIdle: { revision: 1, writerClaim: "owner:1" } } }] : [],
    status: async () => ({ status, revision: 1 }) as Awaited<ReturnType<NonNullable<StructuredDeliveryQueuePort["status"]>>>,
    hostClaim: async () => "owner:1", idleContinuationCurrent: async () => true,
    transition: async (_operation, next) => { status = next; },
    ...(scenario === "no-guard" ? {} : { seatQuotaDispatchGuard: async (id: string, conversation: string, project: string) => {
      expect([id, conversation, project, status]).toEqual(["seat-reset", "conversation-one", "fixture", "delivering"]);
      if (unavailable) throw new Error("authority store unavailable");
      if (scenario === "unreadable") throw new StructuredDispatchDeferredError("evidence unavailable");
      const guard = () => { guardCalls++; if (revoked) throw new StructuredSendRefusedError("seat revoked"); };
      guard(); return guard;
    } }),
  }, () => host(async (_entry, _first, authorize) => {
    await Promise.resolve();
    if (scenario === "host-await") revoked = true;
    authorize?.();
    sends++; return { outcome: "turn-started", turnId: "seat-resumed" };
  }));
  await queue.drain();
  expect(sends).toBe(scenario === "current" ? 1 : 0);
  if (scenario === "unreadable" || scenario === "read-error") expect(status).toBe("queued");
  else if (scenario !== "current") expect(status).toBe("failed");
  if (scenario === "current" || scenario === "host-await") expect(guardCalls).toBeGreaterThanOrEqual(2);
  if (scenario === "read-error") {
    unavailable = false; await queue.drain();
    expect(sends).toBe(1);
  }
});

test.each(["before-claim", "after-claim", "serialized-control", "after-claim-kill", "after-claim-failed-kill",
  "after-claim-agent-kill", "after-claim-failed-agent-kill"] as const)("provider continuation dispatch orders cancellation at %s", async timing => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { runtimeIdleKillMatches } = await import("./contracts");
  const { invalidateProviderContinuation } = await import("@/lib/pipelines/engine");
  const { default: path } = await import("node:path");
  const journal = new RuntimeJournal(path.join(process.env.LLV_STATE_DIR!, `dispatch-${timing}.sqlite`), { structuredHosts: true });
  const conversationId = `conversation_dispatch_${timing}`;
  journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "codex", sessionId: "dispatch-generation" }, hostKind: "codex-app-server",
    host: "hosted", turn: "idle", activeTurnId: null, writerClaim: "fixture:1", attentionIds: [],
    capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
  } });
  const session = journal.readSession({ conversationId })!;
  const fence = { revision: session.revision, writerClaim: session.writerClaim! };
  journal.executeOperation({ kind: "send", conversationId, operationId: `automatic-${timing}`, idempotencyKey: `automatic-${timing}`,
    text: "continue", policy: "queue", turnId: null, onlyIfIdle: fence });
  const order: string[] = [];
  const cancellations: Promise<void>[] = [];
  const cancel = () => invalidateProviderContinuation(conversationId, { append: async event => {
    order.push("cancel-acknowledged");
    return journal.append(event);
  } } as import("./client").RuntimeHostClient);
  if (timing === "before-claim") await cancel();
  const queue = new StructuredDeliveryQueue({
    effects: async () => journal.effectBatch(100, ["runtime.send"]),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    hostClaim: async () => "fixture:1",
    idleContinuationCurrent: async (id, expected) => {
      const current = journal.readSession({ conversationId: id })!;
      return runtimeIdleKillMatches({ ...current, retirementBlocked: false }, current.sessionKey, expected);
    },
    transition: async (id, next, details) => {
      journal.transitionOperation(id, next, details);
      if (next === "delivering") {
        if (timing === "after-claim") journal.append({ scope: { type: "session", id: conversationId }, kind: "pipeline.provider-continuation-cancelled", payload: { conversationId } });
        if (timing === "serialized-control") cancellations.push(cancel());
        if (timing.includes("kill")) {
          const operationId = `late-stop-${timing}`;
          journal.executeOperation({ kind: "kill", conversationId, operationId, idempotencyKey: operationId,
            sessionKey: session.sessionKey, origin: { kind: timing.includes("agent-kill") ? "agent" : "operator" } });
          if (timing.includes("failed")) journal.transitionOperation(operationId, "failed", { reason: "termination unavailable" });
        }
      }
    },
  }, () => ({ ...host(async () => {
    await Promise.resolve();
    order.push("send");
    return { outcome: "turn-started" as const, turnId: "automatic-turn" };
  }), health: async () => idleState("dispatch-generation") }));
  try {
    await queue.drain();
    await Promise.all(cancellations);
    expect(order).toEqual(timing === "serialized-control" ? ["send", "cancel-acknowledged"] : timing.includes("agent-kill") ? ["send"]
      : timing === "before-claim" ? ["cancel-acknowledged"] : []);
    expect(journal.operationResult(`automatic-${timing}`)!.receipt.status).toBe(timing === "serialized-control" || timing.includes("agent-kill") ? "delivered" : "failed");
  } finally { journal.close(); }
});


test.each([false, true])("provider recovery authority reaches termination with an owned host: %s", async ownedHost => {
  const providerRecovery = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: 42,
    controlGeneration: null, launchId: "launch-fixture" };
  const onlyIfIdle = { revision: 4, writerClaim: "owner:1" };
  let pending = true;
  let receiptStatus = "queued";
  let claim: import("./contracts").RuntimeRetirementClaim | undefined;
  const terminations: unknown[][] = [];
  const owned = host(async () => { throw new Error("no delivery expected"); });
  owned.health = async () => idleState();
  const queue = new StructuredDeliveryQueue({
    effects: async () => pending ? [{ id: "effect:provider-retire", kind: "runtime.kill", eventSeq: 1,
      payload: { operationId: "provider-retire", conversationId: "conversation-one", sessionKey: { engine: "codex", sessionId: "generation-one" },
        onlyIfIdle, providerRecovery } }] : [],
    status: async () => ({ status: receiptStatus, retirementClaim: claim, revision: 1 }),
    transition: async (_id, status, _details, options) => { receiptStatus = status; claim = options?.retirementClaim; if (status === "delivered") pending = false; },
  }, () => ownedHost ? owned : null, async (...args) => { terminations.push(args); return true; });
  await queue.drain();
  expect(receiptStatus).toBe("delivered");
  expect(terminations).toEqual([["conversation-one", { engine: "codex", sessionId: "generation-one" }, onlyIfIdle,
    expect.objectContaining({ operationId: "provider-retire" }), providerRecovery]]);
});

test("dispatch authorization is rechecked after the delivering journal wait", async () => {
  let allowed = true, sends = 0;
  const statuses: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:owner-cutoff", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "owner-cutoff", conversationId: "conversation-one", text: "Owner instruction", policy: "queue" } }],
    status: async () => ({ status: "queued", revision: 1 }),
    hostClaim: async () => "owner:1",
    settled: () => !allowed,
    authorizeDispatch: () => { if (!allowed) throw new StructuredSendRefusedError("owner first prompt revoked"); },
    transition: async (_id, status) => { statuses.push(status); if (status === "delivering") { await Promise.resolve(); allowed = false; } },
  }, () => host(async () => { sends++; return { outcome: "turn-started", turnId: "turn-one" }; }));
  await queue.drain();
  expect(sends).toBe(0);
  expect(statuses).toContain("failed");
});

for (const cut of ["before drain", "during journal write", "before resend"] as const) test(`runtime switch retirement prevents continuation delivery: ${cut}`, async () => {
  let retired = cut === "before drain", sends = 0;
  const statuses: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:switch-retry", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "switch-retry", conversationId: "conversation-one", text: "Continue stage", policy: "queue" } }],
    status: async () => ({ status: "queued", revision: 1 }), hostClaim: async () => "owner:1",
    conversationRetired: () => retired ? "runtime switch retry withdrew execution authority" : null,
    transition: async (_id, status) => { statuses.push(status); if (cut === "during journal write" && status === "delivering") retired = true; },
  }, () => host(async () => { sends++; retired = true; throw Error("thread/read timed out"); }));
  await queue.drain();
  expect(sends).toBe(cut === "before resend" ? 1 : 0);
  expect(statuses).toContain("failed");
});

test("dispatch authorization is rechecked before a thread-read resend", async () => {
  let allowed = true, sends = 0;
  const statuses: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:owner-read-retry", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "owner-read-retry", conversationId: "conversation-one", text: "Owner instruction", policy: "queue" } }],
    status: async () => ({ status: "queued", revision: 1 }), hostClaim: async () => "owner:1",
    authorizeDispatch: () => { if (!allowed) throw new StructuredSendRefusedError("owner first prompt revoked"); },
    transition: async (_id, status) => { statuses.push(status); },
  }, () => host(async () => { sends++; allowed = false; throw Error("thread/read timed out"); }));
  await queue.drain();
  expect(sends).toBe(1);
  expect(statuses).toContain("failed");
});

test.each(["uncertain", "unavailable"] as const)("a %s Codex callback outcome is never requeued after its process dies", async outcome => {
  const { StructuredAnswerError } = await import("./engineHost");
  let writes = 0, terminal = false;
  const transitions: string[] = [];
  const target = host(async () => ({ outcome: "turn-started", turnId: "unused" }));
  target.answer = async () => { writes++; throw new StructuredAnswerError("callback process lost", outcome); };
  target.health = async () => ({ ...idleState(), ...(writes ? { status: "dead" as const } : {}) });
  const queue = new StructuredDeliveryQueue({
    effects: async () => terminal ? [] : [{ id: "effect:callback-loss", kind: "runtime.answer", eventSeq: 1, payload: {
      operationId: "callback-loss", conversationId: "conversation-one", attentionId: "callback", resolution: { decision: "accept" },
    } }],
    transition: async (_id, status) => { transitions.push(status); if (status === "uncertain" || status === "failed") terminal = true; },
  }, () => target);
  await queue.drain(); await queue.drain();
  expect(writes).toBe(1);
  expect(transitions).toEqual(["delivering", outcome === "uncertain" ? "uncertain" : "failed"]);
});

for (const boundary of ["drain", "engine", "unknown", "unknown-at-engine"] as const) test(`seat channel fences queued sends at ${boundary}`, async () => {
  let authority: "open" | "revoked" | "unknown" = boundary === "engine" || boundary === "unknown-at-engine" ? "open" : boundary === "unknown" ? "unknown" : "revoked";
  let sends = 0;
  const transitions: { status: string; reason?: string | null }[] = [];
  const reason = "the orchestrator seat was replaced before this reached it; it was not delivered there";
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:seat-fence", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "seat-fence", conversationId: "conversation-one", text: "saved operator answer", policy: "queue" } }],
    status: async () => ({ status: "queued", revision: 1 }), hostClaim: async () => "owner:1",
    seatRecipient: () => authority === "open" ? { kind: "open" } : { kind: authority, reason },
    transition: async (_id, status, details) => {
      transitions.push({ status, reason: details?.reason });
      if (status === "delivering") authority = boundary === "unknown-at-engine" ? "unknown" : "revoked";
    },
  }, () => host(async () => { sends++; return { outcome: "turn-started", turnId: "turn-one" }; }));
  await queue.drain();
  expect(sends).toBe(0);
  if (boundary === "unknown") expect(transitions).toEqual([]);
  else if (boundary === "unknown-at-engine") expect(transitions.at(-1)).toMatchObject({ status: "queued" });
  else expect(transitions.at(-1)).toEqual({ status: "failed", reason });
});

for (const kind of ["interrupt", "kill"] as const) test(`a revoked seat can still receive the ${kind} control`, async () => {
  let acted = 0;
  const target = host(async () => { throw new Error("no message expected"); });
  target.health = async () => ({ ...idleState(), status: "active", activeTurnRef: "held-turn" });
  target.interrupt = async () => { acted++; };
  const queue = new StructuredDeliveryQueue({
    effects: async () => [{ id: "effect:seat-control", kind: `runtime.${kind}`, eventSeq: 1,
      payload: { kind, operationId: "seat-control", conversationId: "conversation-one", turnId: "held-turn", sessionKey: { engine: "codex", sessionId: "thread-one" } } }],
    seatRecipient: () => ({ kind: "revoked", reason: "revoked seat" }),
    transition: async () => {},
  }, () => target, async () => { acted++; return true; });
  await queue.drain();
  expect(acted).toBe(1);
});


// Seat inbox: a deterministic host changes turns only when the test releases it.
function inboxHarness(count = 8, overrides: Partial<StructuredDeliveryQueuePort> = {}) {
  // Drain this live inbox just after its last admission, on the same clock as its receipts.
  setSystemTime(new Date("2026-10-17T06:01:00.000Z"));
  const inputs: StructuredDeliveryEffect[] = Array.from({ length: count }, (_, i) => ({
    id: `inbox-effect-${i}`, kind: "runtime.send", eventSeq: i + 1,
    payload: { kind: "send", operationId: `inbox-${i}`, conversationId: "conversation_inbox",
      text: `answer ${i}`, policy: i === 6 ? "interrupt-active" : i === 7 ? "queue" : "steer-or-queue",
      origin: i <= 6 ? { kind: "operator" } : { kind: "agent", role: "seat-tick" } },
  }));
  const rows = new Map(inputs.map(e => [e.payload.operationId as string, { status: "queued", revision: 1,
    admittedAt: `2026-10-17T06:00:${String(e.eventSeq).padStart(2, "0")}.000Z`, reason: null as string | null, turnId: null as string | null }]));
  const sends: QueueEntry[] = [];
  const bindings: Array<{ id: string; members: readonly string[] }> = [];
  let running = true, interrupts = 0;
  const engine: EngineHost = { ...host(async () => ({ outcome: "rejected", reason: "dead-host" })),
    supportsSteer: false, supportsQueuedSend: false, sendWaitsForRunningTurn: true,
    ...{ coalescesQueuedInput: true },
    health: async () => ({ ...idleState(), ...(running ? { status: "active", activeTurnRef: "incumbent" } : {}) }),
    send: async (entry, _proof, authorize) => {
      authorize?.(); sends.push(entry); running = true;
      return { outcome: "turn-started", turnId: entry.id };
    },
    interrupt: async () => { interrupts++; },
  };
  const port: StructuredDeliveryQueuePort = {
    ...{ coalescesConversation: () => true, bindDeliveryBatch: async (id: string, members: readonly string[]) => {
      bindings.push({ id, members }); return true;
    } },
    seatRecipient: () => ({ kind: "open" }),
    effects: async () => inputs,
    status: async id => rows.get(id) ?? null,
    hostClaim: async () => "fixture-owner",
    transition: async (id, state, details, options) => {
      const row = rows.get(id)!;
      if (["delivered", "failed", "uncertain"].includes(row.status)) throw new Error("terminal receipt");
      if (options?.fromStatuses && !(options.fromStatuses as readonly string[]).includes(row.status)) throw new Error("compare-and-set refused");
      Object.assign(row, { status: state, revision: row.revision + 1 }, details);
    },
    ...overrides,
  };
  const queue = new StructuredDeliveryQueue(port, () => engine);
  return { queue, port, engine, inputs, rows, sends, bindings, idle: () => { running = false; }, interrupts: () => interrupts };
}

test.each([
  ["queue", "queue"],
  ["default steer-or-queue", undefined],
  ["waiting interrupt-active", "interrupt-active"],
  ["operator interrupt-active", "interrupt-active"],
] as const)("a composed %s send retains its members when the running turn asks for permission", async (mode, policy) => {
  let attention = false;
  let running = true;
  let binds = 0;
  const h = inboxHarness(2, { bindDeliveryBatch: async () => {
    await Promise.resolve();
    if (++binds === 1) attention = true;
    return true;
  } });
  for (const input of h.inputs) {
    if (policy) input.payload.policy = policy;
    if (mode === "waiting interrupt-active") input.payload.origin = { kind: "agent", role: "seat-tick" };
  }
  Object.assign(h.engine, { supportsQueuedSend: true, usesNativeInputIdentity: true, acceptsInputDuringTurn: true });
  h.engine.agentControlState = () => hostControlFactsFromHealth({
    ...idleState(), ...(running ? { status: attention ? "attention" : "active", activeTurnRef: "incumbent" } : {}),
    pendingAttention: attention ? ["permission-one"] : [],
  });
  const settled = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const transition = h.port.transition;
  h.port.transition = async (id, status, details, options) => {
    await transition(id, status, details, options);
    if ([...h.rows.values()].every(row => row.status === status) && status !== "delivering") {
      settled[binds - 1]?.resolve();
    }
  };

  await h.queue.drain();
  await settled[0]!.promise;
  expect(h.sends).toEqual([]);
  expect([...h.rows.values()].map(row => [row.status, row.reason])).toEqual([
    ["queued", "attention changed before queued delivery"],
    ["queued", "attention changed before queued delivery"],
  ]);

  attention = false;
  running = false;
  await h.queue.drain();
  await settled[1]!.promise;
  expect(h.sends).toHaveLength(1);
  expect(h.sends[0]?.parts?.map(part => part.operationId)).toEqual(["inbox-0", "inbox-1"]);
  expect([...h.rows.values()].map(row => row.status)).toEqual(["delivered", "delivered"]);
  expect(h.interrupts()).toBe(0);
});

test.each([undefined, null, "named-turn", "incumbent"])("native seat composition retains caller fence %j", async turnId => {
  const h = inboxHarness(2);
  Object.assign(h.engine, { supportsQueuedSend: true, usesNativeInputIdentity: true, acceptsInputDuringTurn: true });
  for (const input of h.inputs) input.payload.turnId = turnId;
  h.engine.send = async (entry, _proof, authorize, timing) => {
    authorize?.(); h.sends.push(entry);
    timing?.("claude-write-end");
    return { outcome: "steered", turnId: "incumbent" };
  };
  await h.queue.drain();
  if (turnId !== undefined && turnId !== "incumbent") {
    expect(h.sends).toHaveLength(0);
    expect([...h.rows.values()].every(row => row.status === (turnId === null ? "queued" : "failed"))).toBe(true);
  } else if (turnId === "incumbent") {
    for (let i = 0; i < 100 && [...h.rows.values()].some(row => row.status !== "delivered"); i++) await Bun.sleep(1);
    expect(h.sends).toHaveLength(2);
    expect(h.sends.every(entry => entry.expectedTurnId === "incumbent" && entry.attemptTurnId === "incumbent")).toBe(true);
  } else {
    for (let i = 0; i < 100 && [...h.rows.values()].some(row => row.status !== "delivered"); i++) await Bun.sleep(1);
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]).toMatchObject({ attemptTurnId: "incumbent", parts: [
      expect.objectContaining({ operationId: "inbox-0" }), expect.objectContaining({ operationId: "inbox-1" }),
    ] });
    expect(h.sends[0]!.expectedTurnId).toBeUndefined();
    expect([...h.rows.values()].map(row => [row.status, row.turnId])).toEqual([["delivered", "incumbent"], ["delivered", "incumbent"]]);
  }
});

test.each(["authorization", "handoff", "seat"])("native composed send rechecks %s after asynchronous preparation", async guard => {
  let revoked = false;
  const h = inboxHarness(2, { authorizeDispatch: id => {
    if (guard === "authorization" && revoked && id === "inbox-1") throw new StructuredSendRefusedError("fixture authority revoked");
  }, handoffHeld: () => guard === "handoff" && revoked,
    seatRecipient: () => guard === "seat" && revoked ? { kind: "revoked", reason: "fixture seat replaced" } : { kind: "open" },
  });
  Object.assign(h.engine, { supportsQueuedSend: true, usesNativeInputIdentity: true, acceptsInputDuringTurn: true });
  h.engine.send = async (entry, _proof, authorize) => {
    authorize?.();
    await Promise.resolve();
    revoked = true;
    authorize?.();
    h.sends.push(entry);
    return { outcome: "steered", turnId: "incumbent" };
  };
  await h.queue.drain();
  for (let i = 0; i < 100 && [...h.rows.values()].some(row => row.status === "delivering"); i++) await Bun.sleep(1);
  expect(h.sends).toHaveLength(0);
  expect([...h.rows.values()].every(row => row.status !== "delivering")).toBe(true);
});

test("native handover custody follows a new batch owner without blocking its next input", async () => {
  const h = inboxHarness(1, { coalescesConversation: () => false });
  Object.assign(h.engine, { supportsQueuedSend: true, usesNativeInputIdentity: true, acceptsInputDuringTurn: true });
  let finish!: (receipt: DeliveryReceipt) => void;
  const pending = new Promise<DeliveryReceipt>(resolve => { finish = resolve; });
  h.engine.send = async (entry, _proof, authorize, timing) => {
    authorize?.(); h.sends.push(entry);
    timing?.("claude-write-end");
    return entry.id === "inbox-0" ? pending : { outcome: "steered", turnId: "inbox-0" };
  };
  try {
    await h.queue.drain();
    expect(h.sends.map(entry => entry.id)).toEqual(["inbox-0"]);
    h.engine.health = async () => ({ ...idleState(), status: "active", activeTurnRef: "inbox-0" });
    h.inputs.push({ id: "credit-effect", kind: "runtime.send", eventSeq: 2, payload: {
      kind: "send", operationId: "credit-follow-up", conversationId: "conversation_inbox", text: "fixture later", policy: "queue",
    } });
    h.rows.set("credit-follow-up", { status: "queued", revision: 1, admittedAt: "2026-10-17T06:00:02.000Z", reason: null, turnId: null });
    await h.queue.drain();
    for (let i = 0; i < 100 && h.rows.get("credit-follow-up")!.status !== "delivered"; i++) await Bun.sleep(1);
    expect(h.sends.map(entry => [entry.id, entry.attemptTurnId])).toEqual([["inbox-0", "incumbent"], ["credit-follow-up", "inbox-0"]]);
    expect(h.rows.get("credit-follow-up")!.turnId).toBe("inbox-0");
  } finally { finish({ outcome: "queued-next-turn", turnId: "inbox-0" }); await h.queue.drain(); }
});

test("idle and active native inbox attempts retain one durable payload identity", async () => {
  const { normalizeQueueEntry } = await import("./engineHost");
  const h = inboxHarness(2); h.idle();
  Object.assign(h.engine, { supportsQueuedSend: true, usesNativeInputIdentity: true, acceptsInputDuringTurn: true });
  h.engine.send = async (entry, _proof, authorize) => {
    authorize?.(); h.sends.push(entry);
    return h.sends.length === 1 ? { outcome: "rejected", reason: "stale-turn" } : { outcome: "steered", turnId: "incumbent" };
  };
  await h.queue.drain();
  for (let i = 0; i < 100 && [...h.rows.values()].some(row => row.status === "delivering"); i++) await Bun.sleep(1);
  expect(h.sends).toHaveLength(1);
  h.engine.health = async () => ({ ...idleState(), status: "active", activeTurnRef: "incumbent" });
  await h.queue.drain();
  for (let i = 0; i < 100 && [...h.rows.values()].some(row => row.status !== "delivered"); i++) await Bun.sleep(1);
  expect(h.sends).toHaveLength(2);
  expect(h.sends.map(entry => entry.attemptTurnId)).toEqual([null, "incumbent"]);
  expect(normalizeQueueEntry(h.sends[0]!)).toEqual(normalizeQueueEntry(h.sends[1]!));
});

test("an individual native input rechecks handoff after asynchronous preparation", async () => {
  let held = false;
  const h = inboxHarness(1, { coalescesConversation: () => false, handoffHeld: () => held });
  Object.assign(h.engine, { supportsQueuedSend: true, usesNativeInputIdentity: true, acceptsInputDuringTurn: true });
  h.engine.send = async (entry, _proof, authorize) => {
    authorize?.(); await Promise.resolve(); held = true; authorize?.();
    h.sends.push(entry); return { outcome: "steered", turnId: "incumbent" };
  };
  await h.queue.drain();
  for (let i = 0; i < 100 && h.rows.get("inbox-0")!.status === "delivering"; i++) await Bun.sleep(1);
  expect(h.sends).toHaveLength(0);
  expect(h.rows.get("inbox-0")!.status).toBe("queued");
});

test("seat inbox acceptance: six answers, chat and wake reach one turn without interrupt", async () => {
  const h = inboxHarness();
  await h.queue.drain();
  expect(h.sends).toHaveLength(0);
  h.idle(); await h.queue.drain();
  expect(h.sends).toHaveLength(1);
  expect(h.sends[0]!.parts?.map(p => p.operationId)).toEqual(h.inputs.map(e => String(e.payload.operationId)));
  expect([...h.rows.values()].map(r => r.status)).toEqual(Array(8).fill("delivered"));
  expect(new Set([...h.rows.values()].map(r => r.turnId))).toEqual(new Set([h.sends[0]!.id]));
  expect(h.bindings).toHaveLength(1);
  expect(h.interrupts()).toBe(0);
});

test("seat inbox priority preserves ordinary admission order across a forty-message backlog", async () => {
  const h = inboxHarness(41);
  const claims: string[] = [], requeues: string[] = [];
  const transition = h.port.transition;
  h.port.transition = async (id, status, details, options) => {
    if (status === "delivering") claims.push(id);
    if (status === "queued") requeues.push(id);
    await transition(id, status, details, options);
  };
  h.inputs.forEach((e, i) => Object.assign(e.payload, { text: i === 40 ? "c".repeat(80) : String(i).padStart(3, "0") + "o".repeat(14997),
    policy: i === 40 ? "interrupt-active" : "queue", origin: i === 40 ? { kind: "operator" } : { kind: "agent" },
    ...(i === 40 ? { runtime: { model: "claude-opus-4-7" } } : {}) }));
  h.idle(); await h.queue.drain();
  expect(claims).toHaveLength(3);
  expect(requeues).toEqual([]);
  expect([...h.rows.entries()].filter(([, row]) => row.status === "queued").map(([id]) => id))
    .toEqual(h.inputs.slice(2, 40).map(e => String(e.payload.operationId)));
  for (let i = 1; i < 21; i++) { h.idle(); await h.queue.drain(); }
  expect(h.sends).toHaveLength(20);
  expect(h.sends[0]!.parts?.map(p => p.operationId)).toEqual(["inbox-0", "inbox-1", "inbox-40"]);
  expect(h.sends[0]!.runtime).toEqual({ model: "claude-opus-4-7" });
  expect(h.sends[0]!.content!.text).toContain("38 older messages are held for your next turn.");
  const ordinary = h.sends.flatMap(e => e.parts?.map(p => p.operationId) ?? [e.id]).filter(id => id !== "inbox-40");
  expect(ordinary).toEqual(h.inputs.slice(0, 40).map(e => String(e.payload.operationId)));
  expect([...h.rows.values()].every(r => r.status === "delivered")).toBe(true);
});

test("seat inbox overflow notice counts only older ordinary members still eligible after a lost claim", async () => {
  const h = inboxHarness(41);
  h.inputs.forEach((e, i) => Object.assign(e.payload, { text: i === 40 ? "chat" : String(i).padStart(3, "0") + "o".repeat(14997),
    policy: i === 40 ? "interrupt-active" : "queue", origin: i === 40 ? { kind: "operator" } : { kind: "agent" } }));
  const transition = h.port.transition;
  h.port.transition = async (...args) => args[0] === "inbox-0" && args[1] === "delivering"
    ? (h.rows.get("inbox-0")!.status = "failed", Promise.reject(new Error("compare-and-set lost")))
    : transition(...args);
  h.idle(); await h.queue.drain();
  expect(h.sends[0]!.parts?.map(part => part.operationId)).toEqual(["inbox-1", "inbox-40"]);
  expect(h.sends[0]!.content!.text).toContain("38 older messages are held for your next turn.");
});

for (const reason of ["stale-turn", "dead-host"] as const) test(`seat inbox ${reason} returns every member to queued`, async () => {
  const h = inboxHarness(3); h.idle();
  h.engine.send = async entry => { h.sends.push(entry); return { outcome: "rejected", reason }; };
  await h.queue.drain();
  expect(h.sends[0]!.parts).toHaveLength(3);
  expect([...h.rows.values()].map(r => r.status)).toEqual(Array(3).fill("queued"));
});

test("seat inbox unknown write terminalizes every member and never resends", async () => {
  const h = inboxHarness(3); h.idle();
  h.engine.send = async entry => { h.sends.push(entry); throw new Error("lost acknowledgement after write"); };
  await h.queue.drain(); await h.queue.drain();
  expect(h.sends).toHaveLength(1);
  expect([...h.rows.values()].map(r => r.status)).toEqual(Array(3).fill("uncertain"));
});

test("seat inbox binding refusal sends nothing and releases every delivering member", async () => {
  const h = inboxHarness(3, { ...{ bindDeliveryBatch: async () => false } }); h.idle();
  await h.queue.drain();
  expect(h.sends).toHaveLength(0);
  expect([...h.rows.values()].map(r => r.status)).toEqual(Array(3).fill("queued"));
});

test("seat inbox excludes a lost compare-and-set and recomputes membership", async () => {
  const h = inboxHarness(3); h.idle();
  const transition = h.port.transition;
  h.port.transition = async (...args) => args[0] === "inbox-1" && args[1] === "delivering" ? (h.rows.get("inbox-1")!.status = "failed", Promise.reject(new Error("compare-and-set lost"))) : transition(...args);
  await h.queue.drain();
  expect(h.sends[0]!.parts?.map(p => p.operationId)).toEqual(["inbox-0", "inbox-2"]);
  expect(h.rows.get("inbox-1")!.status).toBe("failed");
});

for (const boundary of ["preparation", "after-binding"] as const) test(`seat inbox per-member authorization refusal at ${boundary} fails only that member before recomposition`, async () => {
  let bound = false;
  const attempts: string[] = [];
  const h = inboxHarness(3, { authorizeDispatch: id => { if (id === "inbox-1" && (boundary === "preparation" || bound)) throw new StructuredSendRefusedError("withdrawn"); },
    ...{ bindDeliveryBatch: async (id: string) => { attempts.push(id); bound = true; return true; } } }); h.idle();
  await h.queue.drain();
  expect(h.sends).toHaveLength(0);
  expect([...h.rows.values()].map(r => r.status)).toEqual(["queued", "failed", "queued"]);
  await h.queue.drain();
  expect(h.sends[0]!.parts?.map(p => p.operationId)).toEqual(["inbox-0", "inbox-2"]);
  if (boundary === "after-binding") expect(attempts[0]).not.toBe(attempts[1]);
});

for (const verdict of ["revoked", "unknown"] as const) test(`seat inbox ${verdict} at engine write applies to the entire batch`, async () => {
  let bound = false;
  const h = inboxHarness(3, { seatRecipient: () => bound ? { kind: verdict, reason: "seat authority changed" } : { kind: "open" },
    ...{ bindDeliveryBatch: async () => { bound = true; return true; } } }); h.idle();
  await h.queue.drain();
  expect(h.sends).toHaveLength(0);
  expect([...h.rows.values()].map(r => r.status)).toEqual(Array(3).fill(verdict === "revoked" ? "failed" : "queued"));
});

for (const enabled of [false, undefined]) test(`seat inbox scope falls back to individual sends when eligibility is ${enabled}`, async () => {
  const positive = inboxHarness(3); positive.idle(); await positive.queue.drain();
  expect(positive.sends[0]!.parts).toHaveLength(3);
  const h = inboxHarness(3, { ...{ coalescesConversation: () => enabled } });
  for (let i = 0; i < 3; i++) { h.idle(); await h.queue.drain(); }
  expect(h.sends).toHaveLength(3);
  expect(h.sends.every(e => !e.parts)).toBe(true);
});


test.each(["gone", "window-wait", "window-requeue", "unknown", "unreadable", "publishing", "actuated", "actuation-wins", "previously-actuated", "previously-actuated-legacy"] as const)("a proven dead stage fails its journaled follow-up once and late recovery cannot revive it: %s", async mode => {
  const { isolatedStageRegistry, stageFollowup } = await import("./deadStageDelivery.fixture");
  const { captureProcessIdentity } = await import("@/lib/processIdentity");
  const { procBackend } = await import("@/lib/proc");
  const { spyOn } = await import("bun:test");
  const { bindStructuredDeliveryQueue } = await import("./structuredDeliveryController");
  const { kickStructuredDeliveryQueue } = await import("./structuredDeliverySignal");
  const { DeliveryProgressStore } = await import("./deliveryProgress");
  const { StructuredRecoveryHeldForUpdateError } = await import("./structuredRecovery");
  setSystemTime(new Date("2026-11-01T00:00:00Z"));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "journaled-dead-stage-"));
  const { registry, conversation } = isolatedStageRegistry(directory);
  const f = stageFollowup(registry, conversation.id);
  registry.beginDeliveryAttempt(f.held.id, conversation.generations.at(-1)!.id);
  const journal = new RuntimeJournal(path.join(directory, "journal.sqlite"), { structuredHosts: true });
  const progress = new DeliveryProgressStore(path.join(directory, "progress.json"));
  let commands = 0, recoveries = 0, engineWrites = 0, late = false;
  const transitions: string[] = [];
  const client = {
    readSession: async identity => journal.readSession(identity), snapshot: async () => journal.snapshot(),
    append: async event => journal.append(event), events: async after => journal.replay(after),
    effectBatch: async (kinds, after) => journal.effectBatch(100, kinds, after),
    operationStatus: async id => journal.operationResult(id),
    command: async command => { commands++; return journal.executeOperation(command); },
    transitionOperation: async (id, status, details, options) => {
      if (status === "failed") expect(options?.requirePristineAdmission).toBe(true);
      if (mode === "actuation-wins" && status === "failed") {
        journal.transitionOperation(id, "delivering", { reason: "delivering-owner:other-executor@other-writer" });
        journal.transitionOperation(id, "queued", { reason: "delivery-auto-retry", deliveryUnverified: true });
      }
      const result = journal.transitionOperation(id, status, details, options);
      if (status === "failed") transitions.push(id);
      if (mode === "actuation-wins" && status === "uncertain") throw new Error("terminal acknowledgement lost");
      return result;
    },
  } as import("./client").RuntimeHostClient;
  journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: {
    conversationId: conversation.id, sessionKey: { engine: "codex", sessionId: conversation.generations.at(-1)!.id },
    hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null, writerClaim: null, provenance: "structured",
    attentionIds: [], capabilities: { steer: true, structuredAttention: true }, revision: 1,
  } });
  journal.executeOperation({ kind: "send", conversationId: conversation.id, operationId: f.held.command.operationId,
    idempotencyKey: f.held.clientMessageId!, text: f.held.text, policy: "queue",
    contentDigest: structuredContentDigest({ text: f.held.text, images: [] }) });
  const key = { engine: conversation.engine, sessionId: conversation.generations.at(-1)!.id };
  const entry = registry.hostEntry(key)!;
  let identityRead: ReturnType<typeof spyOn> | undefined;
  if (mode === "unknown" || mode === "unreadable") registry.upsert({ ...entry, structuredHost: {
    ...entry.structuredHost!, process: { ...captureProcessIdentity(process.pid),
      ...(mode === "unknown" ? { startIdentity: null } : {}) } } });
  if (mode === "unreadable") identityRead = spyOn(procBackend, "processIdentity").mockReturnValue(null);
  if (mode === "publishing") registry.upsert({ ...entry, status: "starting", pendingAction: "spawn",
    structuredHost: { ...entry.structuredHost!, process: null } });
  if (mode === "window-wait" || mode === "window-requeue") {
    const id = f.held.command.operationId;
    if (mode === "window-requeue") {
      journal.transitionOperation(id, "delivering");
      journal.transitionOperation(id, "queued");
    }
    const wait = journal.transitionOperation(id, "queued", { reason: "input-window-full" }, { fromStatuses: ["queued"] });
    expect(wait.receipt.revision).toBe(mode === "window-wait" ? 2 : 4);
  }
  if (mode === "actuated") journal.transitionOperation(f.held.command.operationId, "delivering", {
    reason: "delivering-owner:earlier-executor@previous-writer" });
  if (mode === "previously-actuated" || mode === "previously-actuated-legacy") {
    journal.transitionOperation(f.held.command.operationId, "delivering");
    journal.transitionOperation(f.held.command.operationId, "queued", mode === "previously-actuated"
      ? { reason: "delivery-auto-retry", deliveryUnverified: true } : {});
  }
  const dependencies = { registry, client, progress, hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0,
    recover: async () => { recoveries++; if (late) return { target: null, path: conversation.generations.at(-1)!.path,
      conversationId: conversation.id, spawned: true }; throw new StructuredRecoveryHeldForUpdateError(); } };
  try {
    await bindStructuredDeliveryQueue([], dependencies);
    const failed = journal.operationResult(f.held.command.operationId)!;
    if (mode !== "gone" && mode !== "window-wait") {
      expect(failed.receipt.status).toBe(mode === "actuated" ? "delivering"
        : mode === "actuation-wins" || mode === "window-requeue" || mode === "previously-actuated" || mode === "previously-actuated-legacy" ? "uncertain" : "queued");
      expect(failed.receipt.reason ?? "").not.toContain("stage host is gone");
      expect(commands).toBe(0);
      if (mode === "actuation-wins") {
        const { sendReceiptFor } = await import("./sendSettlement");
        expect(sendReceiptFor(registry.snapshot(), f.held.command.operationId)).toMatchObject({
          duplicateRisk: true, resend: "verify-first",
        });
      }
      return;
    }
    expect(failed.receipt.status, failed.receipt.reason ?? "").toBe("failed");
    expect(failed.receipt.reason).toContain("stage host is gone");
    expect(failed.receipt.reason).toContain("retry the stage");
    expect(registry.snapshot().heldDeliveries[f.held.id]).toMatchObject({ state: "failed", text: f.held.text, command: f.held.command });
    const { sendReceiptFor } = await import("./sendSettlement");
    expect(sendReceiptFor(registry.snapshot(), f.held.command.operationId)).toMatchObject({ state: "failed", duplicateRisk: false, resend: "safe" });
    late = true;
    setSystemTime(new Date("2026-11-01T00:05:00Z"));
    // A late live host and a fresh controller cannot consume the ended operation.
    registry.upsert({ ...entry, status: "idle", structuredHost: { ...entry.structuredHost!,
      process: captureProcessIdentity(process.pid) }, claimOwner: "fixture-writer" });
    const target = { ...host(async () => { engineWrites++; return { outcome: "turn-started", turnId: "late-turn" }; }),
      health: async () => ({ ...idleState(key.sessionId), pid: process.pid,
        processStartIdentity: captureProcessIdentity(process.pid).startIdentity }),
      onStateChange: () => () => {},
    };
    await bindStructuredDeliveryQueue([{ key, host: target }], dependencies);
    await kickStructuredDeliveryQueue();
    expect(journal.operationResult(f.held.command.operationId)).toEqual(failed);
    expect(transitions).toEqual([f.held.command.operationId]);
    expect(engineWrites).toBe(0);
    expect(commands).toBe(0);
    expect(recoveries).toBe(0);
  } finally {
    identityRead?.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close(); fs.rmSync(directory, { recursive: true, force: true }); setSystemTime();
  }
});

test("a settings switch made during a turn of many hours waits for it and then applies; without a host it still settles", async () => {
  let turn: "running" | "ended" = "running", hosted = true, retries = 0;
  const actions: string[] = [], terminal = new Set<string>();
  const live = host(async () => ({ outcome: "turn-started", turnId: "unexpected" }));
  live.health = async () => ({ ...idleState(), status: turn === "running" ? "active" : "idle", activeTurnRef: turn === "running" ? "turn-long" : null });
  const effect = { id: "effect:leave-persistent", kind: "runtime.reconfigure", eventSeq: 1,
    payload: { operationId: "leave-persistent", conversationId: "conversation-long", model: "gpt-6.3-astra", effort: "high", fast: false } };
  const queue = () => new StructuredDeliveryQueue({
    effects: async () => terminal.has("leave-persistent") ? [] : [effect],
    status: async () => ({ status: "queued", admittedAt: new Date(Date.now() - 20 * 3_600_000).toISOString() }),
    transition: async (operationId, status) => { actions.push(status); if (status === "applied" || status === "failed") terminal.add(operationId); },
  }, () => hosted ? live : null, undefined, () => { retries += 1; }, undefined, async (change) => { actions.push(`effort ${change.effort}`); });
  await queue().drain();
  expect(actions).toEqual([]);
  expect(retries).toBe(0);
  turn = "ended";
  await queue().drain();
  expect(actions).toEqual(["applying", "effort high", "applied"]);
  actions.length = 0; terminal.clear(); hosted = false;
  await queue().drain();
  expect(actions).toEqual(["failed"]);
});

/* Real receipts: the journal keeps the switch's one deadline, whoever drains it. */
function longTurnSwitch() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-long-switch-"));
  const clock = { now: Date.parse("2026-11-01T00:00:00Z") };
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true, now: () => clock.now });
  const conversationId = "conversation_long-switch";
  const sessionKey = { engine: "codex" as const, sessionId: "long-switch" };
  journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: { conversationId, sessionKey, hostKind: "codex-app-server",
    host: "hosted", turn: "running", activeTurnId: "turn-long", accountId: "account-a", capabilities: { steer: true, structuredAttention: true } } });
  const state = { turn: "turn-long" as string | null, loseReplies: 0 };
  const live = Object.assign(host(async () => ({ outcome: "turn-started", turnId: "turn-next" })), { supportsSteer: true });
  live.health = async () => ({ ...idleState(), status: state.turn ? "active" : "idle", activeTurnRef: state.turn });
  const change = (operationId: string) => journal.executeOperation({ kind: "reconfigure", operationId, idempotencyKey: operationId, conversationId, sessionKey,
    model: "gpt-6.3-astra", effort: "high", fast: false} as never);
  const receipt = (operationId: string) => journal.operationResult(operationId)!.receipt;
  const queue = (apply: () => Promise<void | "pending">) => new StructuredDeliveryQueue({
    effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    transition: async (id, status, details, options) => {
      journal.transitionOperation(id, status, details, options);
      if (state.loseReplies > 0) { state.loseReplies -= 1; throw new Error("the journal's reply was lost"); }
    },
  }, () => live, undefined, undefined, undefined, apply, undefined, undefined, { now: () => clock.now });
  return { clock, state, change, receipt, queue, close: () => { journal.close(); fs.rmSync(directory, { recursive: true, force: true }); } };
}

test("a settings switch nothing ever takes settles in one window from the end of the turn it waited for, across restarts", async () => {
  const f = longTurnSwitch();
  let attempts = 0;
  const busy = async () => { attempts += 1; throw new Error(REGISTRY_WRITER_BUSY); };
  try {
    f.change("switch");
    f.clock.now += 20 * 3_600_000;
    await f.queue(busy).drain();
    expect([attempts, f.receipt("switch").status]).toEqual([0, "queued"]);
    f.state.turn = null;
    await f.queue(busy).drain();
    const { settleBy } = f.receipt("switch");
    expect(Date.parse(settleBy!)).toBe(f.clock.now + CONTROL_SETTLEMENT_WINDOW_MS);
    // Each Viewer that starts finds the same deadline instead of a window of its own.
    for (let restart = 0; restart < 3; restart += 1) {
      f.clock.now += CONTROL_SETTLEMENT_WINDOW_MS / 4;
      await f.queue(busy).drain();
      expect(f.receipt("switch")).toMatchObject({ status: "queued", settleBy });
    }
    f.clock.now = Date.parse(settleBy!);
    await f.queue(busy).drain();
    expect(f.receipt("switch").status).toBe("failed");
  } finally { f.close(); }
});

test("a switch whose reply is lost just after it began keeps its window, however long it waited before", async () => {
  const f = longTurnSwitch();
  let applied = 0;
  try {
    f.change("switch");
    f.clock.now += 20 * 3_600_000;
    f.state.turn = null;
    f.state.loseReplies = 1;
    await f.queue(async () => { applied += 1; }).drain().catch(() => undefined);
    expect([applied, f.receipt("switch").status]).toEqual([0, "applying"]);
    f.clock.now += 1_000;
    await f.queue(async () => { applied += 1; }).drain();
    expect([applied, f.receipt("switch").status]).toEqual([1, "applied"]);
  } finally { f.close(); }
});

test("a switch that never answers after it began is uncertain at its own deadline", async () => {
  const f = longTurnSwitch();
  try {
    f.change("switch");
    f.clock.now += 20 * 3_600_000;
    f.state.turn = null;
    f.state.loseReplies = 1;
    await f.queue(async () => undefined).drain().catch(() => undefined);
    f.clock.now += CONTROL_SETTLEMENT_WINDOW_MS;
    await f.queue(async () => { throw new Error("must not be applied after its deadline"); }).drain();
    expect(f.receipt("switch").status).toBe("uncertain");
  } finally { f.close(); }
});

test("a queue that settled many switches holds nothing of any of them", async () => {
  const f = longTurnSwitch();
  try {
    f.state.turn = null;
    let index = 0;
    const queue = f.queue(async () => { if (index % 3 === 0) throw new Error("the account refused"); });
    for (; index < 40; index += 1) {
      f.change(`switch-${index}`);
      if (index % 2) f.change(`switch-${index}-later`);
      await queue.drain();
    }
    await queue.drain();
    const held = Object.entries(queue as unknown as Record<string, unknown>)
      .filter(([, value]) => (value instanceof Map || value instanceof Set) && [...value.keys()].some(key => String(key).startsWith("switch-")));
    expect(held.map(([name]) => name)).toEqual([]);
  } finally { f.close(); }
});

test.each([["steer-if-active", null, true], ["steer-or-queue", "turn-long", true], ["steer-or-queue", null, false], ["steer-or-queue", "turn-earlier", true]] as const)("a steer reaches the running turn while a settings switch waits for its end (%s, %s)", async (policy, turnId, steers) => {
  let turn: string | null = "turn-long";
  const actions: string[] = [], terminal = new Set<string>();
  const live = Object.assign(host(async (entry) => {
    actions.push(`${entry.id} ${turn ? "into the turn" : "after it"}`);
    return turn ? { outcome: "steered", turnId: turn } : { outcome: "turn-started", turnId: "turn-next" };
  }), { supportsSteer: true, interrupt: async () => { actions.push("interrupt"); } });
  live.health = async () => ({ ...idleState(), status: turn ? "active" : "idle", activeTurnRef: turn });
  const effects = [
    { id: "effect:switch", kind: "runtime.reconfigure", eventSeq: 1, payload: { operationId: "switch", conversationId: "conversation-long", model: "gpt-6.3-astra", effort: "high", fast: false } },
    { id: "effect:steer", kind: "runtime.send", eventSeq: 2, payload: { operationId: "steer", conversationId: "conversation-long", text: "look here", policy, turnId } },
  ];
  const queue = new StructuredDeliveryQueue({
    effects: async () => effects.filter(effect => !terminal.has(effect.payload.operationId)),
    status: async () => ({ status: "queued", admittedAt: new Date().toISOString() }),
    transition: async (operationId, status) => { if (["applied", "failed", "delivered", "steered"].includes(status)) terminal.add(operationId); },
  }, () => live, undefined, undefined, undefined, async () => { actions.push("switch"); });
  await queue.drain();
  expect(actions).toEqual(steers ? ["steer into the turn"] : []);
  turn = null;
  await queue.drain();
  expect(actions).toEqual(steers ? ["steer into the turn", "switch"] : ["switch", "steer after it"]);
});

test.each(["persistent", "high"])("a steer reaches the turn an account pick waits for, and the pick goes with the next message (%s)", async (effort) => {
  let turn: string | null = "turn-long", account = "account-a", endsAtDispatch = false, reads = 0;
  const actions: string[] = [], terminal = new Set<string>();
  const live = Object.assign(host(async (entry) => {
    actions.push(`${entry.id} ${turn ? "into the turn" : "as a turn"} on ${account}`);
    return turn ? { outcome: "steered", turnId: turn } : { outcome: "turn-started", turnId: "turn-next" };
  }), { supportsSteer: true });
  live.health = async () => { if (endsAtDispatch && (reads += 1) > 1) turn = null; return { ...idleState(), status: turn ? "active" : "idle", activeTurnRef: turn }; };
  const effect = (operationId: string, kind: string, eventSeq: number, payload: object) => ({ id: `effect:${operationId}`, kind, eventSeq, payload: { operationId, conversationId: "conversation-long", ...payload } });
  const effects = [effect("pick", "runtime.reconfigure", 1, { model: "gpt-6.3-astra", effort, fast: false, accountId: "account-b" }),
    effect("steer", "runtime.send", 2, { text: "look here", policy: "steer-or-queue", turnId: "turn-long" })];
  const queue = new StructuredDeliveryQueue({
    effects: async () => effects.filter(item => !terminal.has(item.payload.operationId)),
    status: async () => ({ status: "queued", admittedAt: new Date().toISOString() }),
    transition: async (operationId, status) => { if (["applied", "failed", "delivered", "steered"].includes(status)) terminal.add(operationId); },
  }, () => live, undefined, undefined, undefined, async (change) => { account = change.accountId!; actions.push(`move to ${account}`); });
  await queue.drain();
  expect(actions).toEqual(["steer into the turn on account-a"]);
  // The turn ends. No message asks for the other account yet, so the pick stays.
  turn = null;
  await queue.drain();
  expect(actions).toHaveLength(1);
  effects.push(effect("next", "runtime.send", 3, { text: "go on", policy: "queue" }));
  await queue.drain();
  expect(actions.slice(1)).toEqual(["move to account-b", "next as a turn on account-b"]);

  // A turn that ends while its steer is on the way: the message is the next one, so it takes the pick.
  actions.length = 0; terminal.clear(); effects.length = 2; account = "account-a"; turn = "turn-long"; endsAtDispatch = true;
  await queue.drain(); await queue.drain();
  expect(actions).toEqual(["move to account-b", "steer as a turn on account-b"]);
});

test("a steer whose turn ends before it is written waits for the settings switch, and a stop is not held by either", async () => {
  let reads = 0;
  const actions: string[] = [], terminal = new Set<string>();
  const live = Object.assign(host(async (entry) => { actions.push(`send ${entry.id}`); return { outcome: "turn-started", turnId: "turn-next" }; }), { supportsSteer: true });
  // Running when the pass orders its work, over by the time the steer is dispatched.
  live.health = async () => { const running = (reads += 1) <= 1; return { ...idleState(), status: running ? "active" : "idle", activeTurnRef: running ? "turn-long" : null }; };
  const effect = (operationId: string, kind: string, eventSeq: number, payload: object) => ({ id: `effect:${operationId}`, kind, eventSeq, payload: { operationId, conversationId: "conversation-long", ...payload } });
  const queue = (effects: ReturnType<typeof effect>[], target = live) => new StructuredDeliveryQueue({
    effects: async () => effects.filter(item => !terminal.has(item.payload.operationId)),
    status: async () => ({ status: "queued", admittedAt: new Date().toISOString() }),
    transition: async (operationId, status) => { if (["applied", "failed", "delivered", "interrupted"].includes(status)) terminal.add(operationId); },
  }, () => target, undefined, undefined, undefined, async () => { actions.push("switch"); });
  const settings = effect("switch", "runtime.reconfigure", 1, { model: "gpt-6.3-astra", effort: "high", fast: false });
  const late = queue([settings, effect("steer", "runtime.send", 2, { text: "look here", policy: "steer-or-queue", turnId: "turn-long" })]);
  await late.drain(); await late.drain(); await late.drain();
  expect(actions).toEqual(["switch", "send steer"]);

  actions.length = 0; terminal.clear();
  let running = true;
  const stopped = Object.assign(host(async () => ({ outcome: "turn-started", turnId: "unexpected" })), { supportsSteer: true,
    interrupt: async (turnRef: string) => { actions.push(`stop ${turnRef}`); running = false; } });
  stopped.health = async () => ({ ...idleState(), status: running ? "active" : "idle", activeTurnRef: running ? "turn-long" : null });
  const stopping = queue([settings, effect("stop", "runtime.interrupt", 2, { turnId: "turn-long" })], stopped);
  await stopping.drain(); await stopping.drain();
  expect(actions).toEqual(["stop turn-long", "switch"]);
});
