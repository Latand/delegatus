import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgentRegistry } from "@/lib/agent/registry";
import { setBoardFileForTests } from "@/lib/board/store";
import { conversationDeliveryQueue } from "@/lib/conversation/deliverability";

import { emptyLaunchProfile, type SuccessorProviderPort, type ViewerConversationId } from "./contracts";
import { reconcileMigrations, type HeldDeliveryPort } from "./coordinator";
import { registerAccountMigrationTick, requestAccountMigrationTick } from "./controllerSignal";
import { HeldDeliveryDrain, startHeldDeliveryDrain } from "./heldDeliveryDrain";

const roots: string[] = [];
const unregister: Array<() => void> = [];
const drainHost = process as typeof process & { __llvHeldDeliveryDrain?: HeldDeliveryDrain };

afterEach(() => {
  for (const release of unregister.splice(0)) release();
  // Clears whatever registration a test left on the process-wide signal.
  registerAccountMigrationTick(async () => {})();
  delete drainHost.__llvHeldDeliveryDrain;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function registry(): AgentRegistry {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-held-delivery-drain-"));
  roots.push(root);
  setBoardFileForTests(path.join(root, "board.json"));
  return new AgentRegistry(path.join(root, "registry.json"));
}

/** A seat conversation whose structured host is recorded and claimed: the
    host is deliverable, so nothing about the host keeps a send back. */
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

/** The incident's shape: the first send is accepted while its host is being
    recovered and its request returns before claiming it; every later send is
    refused its claim behind it ("an earlier delivery on this conversation is
    still being claimed"). */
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

const untouchedProvider = (calls: string[]): SuccessorProviderPort => ({
  virtualSource: true,
  async create() { calls.push("create"); throw new Error("a delivery-only pass must not create a successor"); },
  async verify() { calls.push("verify"); },
});

test("with no held-delivery drain registered, a send stuck behind an unclaimed head stays stuck, and the request says so", async () => {
  const store = registry();
  const seat = deliverableSeat(store);
  const sends = stuckBehindAnUnclaimedHead(store, seat);

  expect(requestAccountMigrationTick()).toBe(false);
  await Promise.resolve();

  const restarted = new AgentRegistry(store.filename);
  expect(restarted.pendingDeliveries(seat).map(row => [row.command.operationId, row.state, row.attempts]))
    .toEqual(sends.map(send => [send.command.operationId, "assigned", 0]));
});

test("after a restart, the drain a Viewer runs with account migration off delivers the unclaimed head and every send behind it, once and in order", async () => {
  const store = registry();
  const seat = deliverableSeat(store);
  const sends = stuckBehindAnUnclaimedHead(store, seat);

  // A fresh registry instance stands in for the restarted Viewer; the
  // reservations are durable, the drain's registration is not.
  const restarted = new AgentRegistry(store.filename);
  const delivered: string[] = [];
  await startHeldDeliveryDrain(restarted, recordingPort(delivered));
  await drainHost.__llvHeldDeliveryDrain!.tick();

  expect(delivered).toEqual(sends.map(send => send.command.operationId));
  expect(restarted.pendingDeliveries(seat)).toEqual([]);
  for (const send of sends) {
    expect(restarted.snapshot().heldDeliveries[send.id]).toMatchObject({ state: "delivered", attempts: 1 });
  }

  // The registration answers the queue's lost-wake request, and a later pass
  // finds nothing left to deliver.
  expect(requestAccountMigrationTick()).toBe(true);
  await drainHost.__llvHeldDeliveryDrain!.tick();
  expect(delivered).toHaveLength(sends.length);
});

test("a send admitted while the drain is running is claimed by its trailing pass, never twice", async () => {
  const store = registry();
  const seat = deliverableSeat(store);
  const [head] = stuckBehindAnUnclaimedHead(store, seat, 1);
  const delivered: string[] = [];
  const seen: { late?: ReturnType<AgentRegistry["holdDelivery"]> } = {};
  const drain = new HeldDeliveryDrain(store, {
    async deliver({ delivery }) {
      delivered.push(delivery.command.operationId);
      if (!seen.late) {
        // Admitted while the head is being delivered, by a request that
        // returned before claiming it (a host recovery in progress).
        seen.late = store.holdDelivery(seat, "later order", "legatus-late");
        void drain.tick();
      }
      return "delivered" as const;
    },
  });
  unregister.push(registerAccountMigrationTick(() => drain.tick()));
  await drain.tick();
  await drain.tick();

  expect(delivered).toEqual([head!.command.operationId, seen.late!.command.operationId]);
  expect(store.pendingDeliveries(seat)).toEqual([]);
});

test("a send the drain cannot hand over yet stays assigned and is delivered once the host can take it", async () => {
  const store = registry();
  const seat = deliverableSeat(store);
  const [head, behind] = stuckBehindAnUnclaimedHead(store, seat, 2);
  let hostReady = false;
  const delivered: string[] = [];
  const drain = new HeldDeliveryDrain(store, {
    async deliver({ delivery }) {
      if (!hostReady) return "held" as const;
      delivered.push(delivery.command.operationId);
      return "delivered" as const;
    },
  });
  await drain.tick();
  expect(store.pendingDeliveries(seat).map(row => row.state)).toEqual(["assigned", "assigned"]);

  hostReady = true;
  await drain.tick();
  expect(delivered).toEqual([head!.command.operationId, behind!.command.operationId]);
});

test("a delivery-only pass never advances a switch, and the switch keeps the sends it holds", async () => {
  const store = registry();
  const seat = deliverableSeat(store, "switching");
  store.requestConversationReseat(seat, "b");
  expect(store.conversation(seat)!.migration).toMatchObject({ phase: "requested" });
  const held = store.holdDelivery(seat, "held for the switch", "held-switch");
  expect(held.state).toBe("held");

  const calls: string[] = [];
  const delivered: string[] = [];
  await reconcileMigrations(untouchedProvider(calls), recordingPort(delivered), store, { passBudgetMs: 200, deliveryOnly: true });

  expect(calls).toEqual([]);
  expect(delivered).toEqual([]);
  expect(store.conversation(seat)!.migration).toMatchObject({ phase: "requested" });
  expect(store.snapshot().heldDeliveries[held.id]).toMatchObject({ state: "held" });
});

test("a delivery-only pass leaves another conversation's unclaimed head to its own lane", async () => {
  const store = registry();
  const first = deliverableSeat(store, "seat-a");
  const second = deliverableSeat(store, "seat-b");
  const a = stuckBehindAnUnclaimedHead(store, first, 2);
  const b = stuckBehindAnUnclaimedHead(store, second, 2);
  const delivered: string[] = [];
  await reconcileMigrations(untouchedProvider([]), recordingPort(delivered), store, { passBudgetMs: 2_000, deliveryOnly: true });

  expect(delivered.filter(id => a.some(send => send.command.operationId === id)))
    .toEqual(a.map(send => send.command.operationId));
  expect(delivered.filter(id => b.some(send => send.command.operationId === id)))
    .toEqual(b.map(send => send.command.operationId));
});

test("deliverability reports the sends that wait behind an unclaimed head, from the same record the queue claims from", async () => {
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

  const drain = new HeldDeliveryDrain(store, recordingPort([]));
  await drain.tick();
  expect(conversationDeliveryQueue(store.snapshot(), seat)).toBeNull();
});

/** The 2026-12-18 seat: its conversation runs on account "a"; routing names
    "b", and an automatic switch there was opened while a turn ran. The turn
    then ended and the structured host exited, so the switch waits for a turn
    end that already happened, and every send stays held behind it. */
function seatHeldByAnUnadvancedSwitch(store: AgentRegistry, name: string, holdSends = 2) {
  const pathname = `/sessions/${name}.jsonl`;
  const observe = (turn: { state: "busy" | "terminal"; source: "tool" | "lifecycle"; terminalAt: string | null }, observedAt: string) =>
    store.reconcileConversations([{ engine: "claude", path: pathname, accountId: "a",
      launchProfile: emptyLaunchProfile({ cwd: "/repo", project: "repo" }), turn, observedAt }]);
  observe({ state: "busy", source: "tool", terminalAt: null }, "2026-12-18T16:33:30.000Z");
  const conversation = store.conversationForPath(pathname)!;
  const generation = conversation.generations.at(-1)!;
  store.commitMigrationIntent({ engine: "claude", targetId: "b", origin: "manual", requestId: `${name}-routing`,
    expectedRevision: store.engineRouting("claude").revision });
  const migration = store.conversation(conversation.id)!.migration!;
  expect(migration).toMatchObject({ phase: "waiting-turn", targetId: "b", providerReceipt: null });
  const sends = Array.from({ length: holdSends }, (_, index) =>
    store.holdDelivery(conversation.id, `order ${index + 1}`, `${name}-order-${index + 1}`));
  for (const send of sends) expect(send).toMatchObject({ state: "held", fencedBy: migration.operationId });
  observe({ state: "terminal", source: "lifecycle", terminalAt: "2026-12-18T16:33:59.574Z" }, "2026-12-18T20:04:55.151Z");
  store.upsert({
    key: { engine: "claude", sessionId: generation.id },
    artifactPath: generation.path,
    cwd: generation.launchProfile.cwd,
    accountId: "a",
    launchProfile: generation.launchProfile,
    status: "dead",
    host: null,
    structuredHost: null,
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
  });
  expect(store.conversation(conversation.id)!.turn.state).toBe("terminal");
  return { conversationId: conversation.id, generationId: generation.id, migration, sends };
}

test("after a restart with account migration off, an automatic switch waiting on a turn that already ended on a dead host is released and its sends go out on the current account, in order", async () => {
  const store = registry();
  const { conversationId, generationId, migration, sends } = seatHeldByAnUnadvancedSwitch(store, "stale-switch-seat");

  const restarted = new AgentRegistry(store.filename);
  const calls: string[] = [];
  const delivered: string[] = [];
  const drain = new HeldDeliveryDrain(restarted, recordingPort(delivered));
  await reconcileMigrations(untouchedProvider(calls), recordingPort(delivered), restarted, { passBudgetMs: 2_000, deliveryOnly: true });

  expect(calls).toEqual([]);
  expect(delivered).toEqual(sends.map(send => send.command.operationId));
  const after = restarted.conversation(conversationId)!;
  expect(after.migration).toMatchObject({ operationId: migration.operationId, phase: "rolled-back" });
  expect(after.generations.map(generation => [generation.id, generation.accountId])).toEqual([[generationId, "a"]]);
  for (const send of sends) {
    expect(restarted.snapshot().heldDeliveries[send.id]).toMatchObject({ state: "delivered", attempts: 1, generationId });
  }

  // A later send is not held by the released switch, and nothing is sent twice.
  const later = restarted.holdDelivery(conversationId, "a later order", "stale-switch-seat-later");
  expect(later.state).toBe("assigned");
  await drain.tick();
  expect(delivered).toEqual([...sends, later].map(send => send.command.operationId));
});

test("a send that cannot be handed over yet stays assigned on the current account after the stale switch is released", async () => {
  const store = registry();
  const { conversationId, sends } = seatHeldByAnUnadvancedSwitch(store, "stale-switch-recovering", 1);
  let hostReady = false;
  const delivered: string[] = [];
  const port: HeldDeliveryPort = {
    async deliver({ delivery }) {
      if (!hostReady) return "held" as const;
      delivered.push(delivery.command.operationId);
      return "delivered" as const;
    },
  };
  await reconcileMigrations(untouchedProvider([]), port, store, { passBudgetMs: 2_000, deliveryOnly: true });
  expect(store.conversation(conversationId)!.migration?.phase).toBe("rolled-back");
  expect(store.pendingDeliveries(conversationId).map(row => row.state)).toEqual(["assigned"]);

  hostReady = true;
  await reconcileMigrations(untouchedProvider([]), port, store, { passBudgetMs: 2_000, deliveryOnly: true });
  expect(delivered).toEqual([sends[0]!.command.operationId]);
});

test("a delivery-only pass leaves an operator's own switch for one conversation held while it waits for its turn", async () => {
  const store = registry();
  const pathname = "/sessions/operator-switch.jsonl";
  store.reconcileConversations([{ engine: "claude", path: pathname, accountId: "a",
    launchProfile: emptyLaunchProfile({ cwd: "/repo", project: "repo" }),
    turn: { state: "busy", source: "tool", terminalAt: null }, observedAt: "2026-12-18T16:33:30.000Z" }]);
  const conversation = store.conversationForPath(pathname)!;
  expect(store.requestConversationReseat(conversation.id, "b").migration).toMatchObject({ phase: "waiting-turn" });
  const held = store.holdDelivery(conversation.id, "held for the operator's switch", "operator-switch-order");
  expect(held.state).toBe("held");

  const delivered: string[] = [];
  await reconcileMigrations(untouchedProvider([]), recordingPort(delivered), store, { passBudgetMs: 2_000, deliveryOnly: true });

  expect(delivered).toEqual([]);
  expect(store.conversation(conversation.id)!.migration).toMatchObject({ phase: "waiting-turn", targetId: "b" });
  expect(store.snapshot().heldDeliveries[held.id]).toMatchObject({ state: "held" });
});

test("an automatic switch that has already started its successor is left to its owner", async () => {
  const store = registry();
  const { conversationId, migration, sends } = seatHeldByAnUnadvancedSwitch(store, "started-switch", 1);
  store.transitionConversationMigration(conversationId, migration.revision, ["waiting-turn"], { phase: "requested" });
  const requested = store.conversation(conversationId)!.migration!;
  store.transitionConversationMigration(conversationId, requested.revision, ["requested"], { phase: "preparing" });

  const delivered: string[] = [];
  await reconcileMigrations(untouchedProvider([]), recordingPort(delivered), store, { passBudgetMs: 2_000, deliveryOnly: true });

  expect(delivered).toEqual([]);
  expect(store.conversation(conversationId)!.migration?.phase).toBe("preparing");
  expect(store.snapshot().heldDeliveries[sends[0]!.id]).toMatchObject({ state: "held" });
});
