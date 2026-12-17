import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgentRegistry } from "@/lib/agent/registry";
import { setBoardFileForTests } from "@/lib/board/store";
import { conversationDeliveryQueue } from "@/lib/conversation/deliverability";
import type { SuccessorProviderPort, ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { recoverConversationDeliveries, type HeldDeliveryPort } from "@/lib/accounts/migration/manualSwitch";

import { registerDeliveryRecoveryTick, requestDeliveryRecoveryTick } from "./deliveryRecoverySignal";

/* 2026-12-16: a send accepted while its host was being recovered stayed
   `assigned`, and every later send to that idle, deliverable seat was refused
   its claim behind it until its settlement deadline fenced it. The delivery
   recovery Viewer maintenance starts is the pass that claims such a head. */

const roots: string[] = [];

afterEach(() => {
  // Clears whatever registration a test left on the process-wide signal.
  registerDeliveryRecoveryTick(async () => {})();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function registry(): AgentRegistry {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-delivery-recovery-"));
  roots.push(root);
  setBoardFileForTests(path.join(root, "board.json"));
  return new AgentRegistry(path.join(root, "registry.json"));
}

/** A seat whose structured host is recorded and claimed, so nothing about the
    host keeps a send back. */
function deliverableSeat(store: AgentRegistry, name = "seat"): ViewerConversationId {
  const conversation = store.ensureConversation("codex", `/sessions/${name}.jsonl`, "a");
  const generation = conversation.generations.at(-1)!;
  store.upsert({
    key: { engine: "codex", sessionId: generation.id },
    artifactPath: generation.path,
    cwd: generation.launchProfile.cwd,
    accountId: generation.accountId,
    launchProfile: generation.launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: `stdio:${name}`,
      process: { pid: 101, startIdentity: `${name}-host` },
      eventCursor: 1,
      protocolVersion: "v2",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: `structured-host:${name}-host`,
    pendingAction: null,
  });
  return conversation.id;
}

/** The first send's request returned before claiming it; every later send is
    refused its claim behind it. */
function stuckBehindAnUnclaimedHead(store: AgentRegistry, conversationId: ViewerConversationId, count = 3) {
  const sends = Array.from({ length: count }, (_, index) =>
    store.holdDelivery(conversationId, `order ${index + 1}`, `legatus-order-${index + 1}`));
  for (const later of sends.slice(1)) {
    expect(store.beginDeliveryAttempt(later.id, later.generationId!)).toBeNull();
  }
  for (const send of sends) expect(send).toMatchObject({ state: "assigned", attempts: 0 });
  return sends;
}

function recordingPort(delivered: string[]): HeldDeliveryPort {
  return {
    async deliver({ delivery }) {
      delivered.push(delivery.command.operationId);
      return "delivered" as const;
    },
  };
}

const noProvider = (calls: string[]): SuccessorProviderPort => ({
  virtualSource: true,
  async create() { calls.push("create"); throw new Error("no switch was requested"); },
  async verify() { calls.push("verify"); },
});

test("with no delivery recovery registered, a send stuck behind an unclaimed head stays stuck, and the request says so", async () => {
  const store = registry();
  const seat = deliverableSeat(store);
  const sends = stuckBehindAnUnclaimedHead(store, seat);

  expect(requestDeliveryRecoveryTick()).toBe(false);
  await Promise.resolve();

  const restarted = new AgentRegistry(store.filename);
  expect(restarted.pendingDeliveries(seat).map(row => [row.command.operationId, row.state, row.attempts]))
    .toEqual(sends.map(send => [send.command.operationId, "assigned", 0]));
});

test("after a restart, the registered recovery delivers the unclaimed head and every send behind it, once and in order", async () => {
  const store = registry();
  const seat = deliverableSeat(store);
  const sends = stuckBehindAnUnclaimedHead(store, seat);

  // A fresh registry stands in for the restarted Viewer: the reservations are
  // durable, the recovery's registration is not.
  const restarted = new AgentRegistry(store.filename);
  const delivered: string[] = [];
  const calls: string[] = [];
  let passes = 0;
  const pass = async () => {
    passes += 1;
    await recoverConversationDeliveries(noProvider(calls), recordingPort(delivered), restarted, { passBudgetMs: 2_000 });
  };
  registerDeliveryRecoveryTick(pass);
  await pass();

  expect(delivered).toEqual(sends.map(send => send.command.operationId));
  expect(restarted.pendingDeliveries(seat)).toEqual([]);
  for (const send of sends) {
    expect(restarted.snapshot().heldDeliveries[send.id]).toMatchObject({ state: "delivered", attempts: 1 });
  }
  expect(calls).toEqual([]);

  // The registration answers the queue's lost-wake request, and that pass
  // finds nothing left to deliver.
  expect(requestDeliveryRecoveryTick()).toBe(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(passes).toBe(2);
  await pass();
  expect(delivered).toHaveLength(sends.length);
});

test("a send the recovery cannot hand over yet stays assigned and is delivered once the host can take it", async () => {
  const store = registry();
  const seat = deliverableSeat(store);
  const [head, behind] = stuckBehindAnUnclaimedHead(store, seat, 2);
  let hostReady = false;
  const delivered: string[] = [];
  const port: HeldDeliveryPort = {
    async deliver({ delivery }) {
      if (!hostReady) return "held" as const;
      delivered.push(delivery.command.operationId);
      return "delivered" as const;
    },
  };
  await recoverConversationDeliveries(noProvider([]), port, store, { passBudgetMs: 2_000 });
  expect(store.pendingDeliveries(seat).map(row => row.state)).toEqual(["assigned", "assigned"]);

  hostReady = true;
  await recoverConversationDeliveries(noProvider([]), port, store, { passBudgetMs: 2_000 });
  expect(delivered).toEqual([head!.command.operationId, behind!.command.operationId]);
});

test("each conversation's unclaimed head is delivered in its own order", async () => {
  const store = registry();
  const first = deliverableSeat(store, "seat-a");
  const second = deliverableSeat(store, "seat-b");
  const a = stuckBehindAnUnclaimedHead(store, first, 2);
  const b = stuckBehindAnUnclaimedHead(store, second, 2);
  const delivered: string[] = [];
  await recoverConversationDeliveries(noProvider([]), recordingPort(delivered), store, { passBudgetMs: 2_000 });

  expect(delivered.filter(id => a.some(send => send.command.operationId === id)))
    .toEqual(a.map(send => send.command.operationId));
  expect(delivered.filter(id => b.some(send => send.command.operationId === id)))
    .toEqual(b.map(send => send.command.operationId));
});

test("deliverability reports the sends that wait behind an unclaimed head, from the same record the recovery claims from", async () => {
  const store = registry();
  const seat = deliverableSeat(store);
  expect(conversationDeliveryQueue(store.snapshot(), seat)).toBeNull();

  const sends = stuckBehindAnUnclaimedHead(store, seat);
  expect(conversationDeliveryQueue(store.snapshot(), seat)).toEqual({
    open: 3,
    awaitingClaim: 3,
    headOperationId: sends[0]!.command.operationId,
    headAcceptedAt: sends[0]!.createdAt,
  });

  await recoverConversationDeliveries(noProvider([]), recordingPort([]), store, { passBudgetMs: 2_000 });
  expect(conversationDeliveryQueue(store.snapshot(), seat)).toBeNull();
});
