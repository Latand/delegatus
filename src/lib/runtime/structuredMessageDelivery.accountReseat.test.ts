import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, setSystemTime, test } from "bun:test";

import { recordFullAccount } from "@/lib/accounts/fullAccount.fixture";
import { AgentRegistry } from "@/lib/agent/registry";
import { advanceConversationMigration, drainHeldDeliveries } from "@/lib/accounts/migration/coordinator";
import { emptyLaunchProfile, type SuccessorProviderPort, type TurnState } from "@/lib/accounts/migration/contracts";
import { projectLaunchConversations } from "@/lib/agent/spawnProjection";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import type { RuntimeHostClient } from "./client";
import type { RuntimeSnapshot, RuntimeTurnAxis } from "./contracts";
import { runtimeImageCapability } from "./runtimeImageStore";
import type { StructuredImageRef } from "./structuredContent";
import { StructuredDeliveryControllerUnavailableError } from "./structuredDeliveryController";

import { captureProcessIdentity } from "@/lib/processIdentity";
import { HeldDeliveryDrain } from "@/lib/accounts/migration/heldDeliveryDrain";
import { createMigrationDeliveryPort } from "@/lib/accounts/migration/deliveryPort";
import { readSendFailureNotice } from "./sendFailureNotice";
import { resolveSendReceipt, SEND_SETTLEMENT_WINDOW_MS, sendReceiptFor } from "./sendSettlement";
import { deliverHeldStructuredMessage, enqueueStructuredMessage } from "./structuredMessageDelivery";

const artifactPath = "/sessions/native-source.jsonl";
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-account-reseat-"));
const PNG_BASE64 = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex").toString("base64");
let registryNumber = 0;

afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function registryWithConversation(
  accountId = "seat-source",
  engine: "codex" | "claude" = "codex",
  turnState: Exclude<TurnState["state"], "terminal"> = "idle",
  turnSource: TurnState["source"] = turnState === "idle" ? "empty" : "assistant",
) {
  const registry = new AgentRegistry(path.join(sandbox, `registry-${registryNumber += 1}.json`));
  registry.reconcileConversations([{
    engine,
    path: artifactPath,
    accountId,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", project: "project" }),
    turn: { state: turnState, source: turnSource, terminalAt: null },
    observedAt: "2026-07-21T00:00:00.000Z",
  }]);
  /* These suites follow a message through an account move. For Codex a message
     starts one when the conversation's own account is full; a Claude
     conversation stays there until the operator switches the engine. */
  recordFullAccount(registry, engine, accountId);
  return { registry, conversation: registry.conversationForPath(artifactPath)! };
}

/** The operator's engine-wide switch: this inactive conversation moves with its next message. */
function operatorSwitch(registry: AgentRegistry, engine: "codex" | "claude", targetId: string): void {
  registry.commitMigrationIntent({ engine, targetId, origin: "manual", scope: "active",
    requestId: `switch-${engine}-${targetId}`, expectedRevision: registry.engineRouting(engine).revision });
}

function snapshot(
  conversationId: string,
  engine: "codex" | "claude" = "codex",
  host: "hosted" | "dead" = "hosted",
  turn: RuntimeTurnAxis = "idle",
): RuntimeSnapshot {
  return {
    schemaVersion: 1,
    snapshotSeq: 1,
    retentionFloorSeq: 0,
    serverTime: "2026-07-21T00:00:00.000Z",
    runtime: { hostEpoch: 1, health: "ready" },
    filesRevision: 0,
    sessions: [{
      conversationId,
      sessionKey: { engine, sessionId: "native-source" },
      hostKind: engine === "codex" ? "codex-app-server" : "claude-broker",
      host,
      turn,
      provenance: "structured",
      revision: 1,
      attentionIds: [],
      recentReceipts: [],
      accountId: null,
      parentConversationId: null,
      flowId: null,
      workflowId: null,
      cwd: "/repo",
      artifactPath,
      capabilities: {
        steer: engine === "codex",
        structuredAttention: true,
        imageInput: runtimeImageCapability(engine, false),
      },
      activeTurnId: turn === "running" ? "turn-source" : null,
    }],
    attentions: [],
    recentOperations: [],
    edges: [],
    flows: [],
    workflows: [],
    tasks: [],
    deployments: [],
  };
}

function deliveredClient(
  conversationId: string,
  onCommand: () => void,
  turn: RuntimeTurnAxis = "idle",
): RuntimeHostClient {
  return {
    readSession: sessionReader(async () => snapshot(conversationId, "codex", "hosted", turn)),
    command: async (command: { operationId: string; idempotencyKey: string; conversationId: string }) => {
      onCommand();
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: command.conversationId,
          kind: "send" as const,
          status: "delivered" as const,
          at: "2026-07-21T00:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;
}

function recordStructuredOwner(
  registry: AgentRegistry,
  conversation: ReturnType<typeof registryWithConversation>["conversation"],
): void {
  const generation = conversation.generations.at(-1)!;
  registry.upsert({
    key: { engine: conversation.engine, sessionId: generation.id },
    artifactPath: generation.path,
    cwd: generation.launchProfile.cwd,
    accountId: generation.accountId,
    launchProfile: generation.launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:deployment-window",
      process: { pid: 101, startIdentity: "runtime-before-restart" },
      eventCursor: 17,
      protocolVersion: "v2",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: "structured-host:runtime-before-restart",
    pendingAction: null,
  });
}

test("a pinned first prompt bypasses selected-account migration and terminal delivery failure settles its receipt", async () => {
  const registry = new AgentRegistry(path.join(sandbox, `registry-${registryNumber += 1}.json`));
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    transport: "structured",
    accountId: "pinned",
    accountPin: true,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", title: "Pinned first prompt fixture" }),
  });
  if (begun.kind !== "created") throw new Error("expected pinned launch receipt");
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "native-source" },
    artifactPath,
    cwd: "/repo",
    accountId: "pinned",
    launchProfile: begun.receipt.launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:pinned-account",
      process: { pid: 101, startIdentity: "pinned-account" },
      eventCursor: 0,
      protocolVersion: "v2",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:pinned-account",
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("expected staged pinned launch");
  registry.setEngineRouting("codex", "selected");

  const client: RuntimeHostClient = {
    readSession: sessionReader(async () => snapshot(staged.conversation.id)),
    command: async (command: { operationId: string; idempotencyKey: string; conversationId: string }) => ({
      operationId: command.operationId,
      replayed: false,
      receipt: {
        operationId: command.operationId,
        idempotencyKey: command.idempotencyKey,
        conversationId: command.conversationId,
        kind: "send",
        status: "failed",
        reason: "pinned account cannot accept the first prompt",
        at: "2026-07-31T12:00:00.000Z",
        revision: 1,
      },
    }),
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: staged.conversation.id,
    clientMessageId: `spawn_${begun.receipt.launchId}`,
    operationId: `spawn_message_${begun.receipt.launchId}`,
    text: "first prompt",
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    requestMigrationTick: () => {},
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: false, outcome: "failed", error: "pinned account cannot accept the first prompt" });
  expect(registry.conversation(staged.conversation.id)).toMatchObject({ pinnedAccountId: "pinned", migration: null });
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    accountId: "pinned",
    accountPin: true,
    state: "failed",
    error: "pinned account cannot accept the first prompt",
  });
  expect(registry.pendingDeliveries(staged.conversation.id)).toMatchObject([{
    state: "failed",
    attempts: 1,
    error: "pinned account cannot accept the first prompt",
  }]);
  const card = projectLaunchConversations([], registry.snapshot()).cards.find((item) => item.conversationId === staged.conversation.id);
  expect(card?.spawn).toMatchObject({ accountId: "pinned", accountPin: true, state: "failed", retrySafe: true, error: "pinned account cannot accept the first prompt" });
});

test("simultaneous pinned first prompts deliver independently after the selected account changes", async () => {
  const registry = new AgentRegistry(path.join(sandbox, `registry-${registryNumber += 1}.json`));
  const stagePinned = (accountId: string, sessionId: string) => {
    const receipt = registry.beginSpawnRequest({
      engine: "codex",
      cwd: "/repo",
      transport: "structured",
      accountId,
      accountPin: true,
      launchProfile: emptyLaunchProfile({ cwd: "/repo", title: `Pinned ${sessionId}` }),
    });
    if (receipt.kind !== "created") throw new Error("expected a pinned launch receipt");
    const path = `/sessions/${sessionId}.jsonl`;
    const staged = registry.stageStructuredSpawn(receipt.receipt.launchId, {
      key: { engine: "codex", sessionId },
      artifactPath: path,
      cwd: "/repo",
      accountId,
      launchProfile: receipt.receipt.launchProfile,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: `stdio:${sessionId}`,
        process: { pid: 100 + sessionId.length, startIdentity: sessionId },
        eventCursor: 0,
        protocolVersion: "v2",
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: `structured-host:${sessionId}`,
      pendingAction: "spawn",
    });
    if (staged.kind !== "settled") throw new Error("expected a staged pinned launch");
    return { receipt: receipt.receipt, conversation: staged.conversation, path, sessionId };
  };

  const first = stagePinned("account-one", "pinned-one");
  const second = stagePinned("account-two", "pinned-two");
  registry.setEngineRouting("codex", "selected-before");
  registry.setEngineRouting("codex", "selected-after");
  const staged = [first, second];
  const commands: string[] = [];
  const client: RuntimeHostClient = {
    readSession: sessionReader(async () => {
      const result = snapshot(first.conversation.id);
      result.sessions = staged.map((item) => ({
        ...result.sessions[0]!,
        conversationId: item.conversation.id,
        sessionKey: { engine: "codex", sessionId: item.sessionId },
        artifactPath: item.path,
      }));
      return result;
    }),
    command: async (command: { operationId: string; idempotencyKey: string; conversationId: string }) => {
      commands.push(command.conversationId);
      return {
        operationId: command.operationId,
        replayed: false,
        receipt: {
          operationId: command.operationId,
          idempotencyKey: command.idempotencyKey,
          conversationId: command.conversationId,
          kind: "send" as const,
          status: "delivered" as const,
          at: "2026-07-31T12:00:00.000Z",
          revision: 1,
        },
      };
    },
  } as unknown as RuntimeHostClient;

  const results = await Promise.all(staged.map(async (item) => await enqueueStructuredMessage({
    path: item.path,
    conversationId: item.conversation.id,
    clientMessageId: `spawn_${item.receipt.launchId}`,
    operationId: `spawn_message_${item.receipt.launchId}`,
    text: `first prompt for ${item.sessionId}`,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    requestMigrationTick: () => {},
    kick: () => {},
  })));

  expect(results).toEqual(staged.map((item) => expect.objectContaining({
    ok: true,
    outcome: "delivered",
    target: item.conversation.id,
  })));
  expect(commands.sort()).toEqual(staged.map((item) => item.conversation.id).sort());
  for (const item of staged) {
    expect(registry.conversation(item.conversation.id)).toMatchObject({
      pinnedAccountId: item.receipt.accountId,
      migration: null,
      generations: [{ accountId: item.receipt.accountId }],
    });
  }
});

type RuntimeSynchronization = "live" | "absent-client" | "snapshot-failure" | "missing-session";

function synchronizationClient(
  synchronization: RuntimeSynchronization,
  conversationId: string,
  runtimeTurn: RuntimeTurnAxis,
  onCommand: () => void,
): RuntimeHostClient | null {
  switch (synchronization) {
    case "live":
      return deliveredClient(conversationId, onCommand, runtimeTurn);
    case "absent-client":
      return null;
    case "snapshot-failure":
      return { readSession: sessionReader(async () => { throw new Error("runtime snapshot failed"); }) } as unknown as RuntimeHostClient;
    case "missing-session":
      return { readSession: sessionReader(async () => ({ ...snapshot(conversationId), sessions: [] })) } as unknown as RuntimeHostClient;
  }
}

async function expectWaitingTurnReseatRestart(
  turnState: Extract<TurnState["state"], "busy" | "unknown">,
  synchronization: RuntimeSynchronization = "live",
) {
  const { registry, conversation } = registryWithConversation("seat-source", "codex", turnState);
  registry.setEngineRouting("codex", "seat-active");
  const sourceGeneration = conversation.generations.at(-1)!;
  let predecessorCommands = 0;
  const runtimeTurn = turnState === "busy" ? "running" : "unknown";
  if (synchronization !== "live") recordStructuredOwner(registry, conversation);
  const client = synchronizationClient(
    synchronization,
    conversation.id,
    runtimeTurn,
    () => { predecessorCommands += 1; },
  );
  const clientMessageId = `${synchronization}-${turnState}-account-reseat`;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId,
    text: `deliver after ${turnState} turn account adoption`,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    requestMigrationTick: () => {},
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: true, structured: true, target: conversation.id, outcome: "held" });
  expect(predecessorCommands).toBe(0);
  expect(registry.conversation(conversation.id)).toMatchObject({
    id: conversation.id,
    migration: { targetId: "seat-active", phase: "waiting-turn" },
    generations: [{ id: sourceGeneration.id, path: sourceGeneration.path, accountId: "seat-source" }],
  });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId,
    state: "held",
    generationId: null,
  }]);

  const restarted = new AgentRegistry(registry.filename);
  const successorId = `native-successor-${turnState}`;
  const successorPath = `/sessions/${successorId}.jsonl`;
  let successorCreates = 0;
  const provider: SuccessorProviderPort = {
    virtualSource: true,
    async create(input) {
      successorCreates += 1;
      expect(input).toMatchObject({
        conversationId: conversation.id,
        targetAccountId: "seat-active",
        source: { id: sourceGeneration.id, path: sourceGeneration.path, accountId: "seat-source" },
      });
      return {
        operationId: input.operationId,
        nativeId: successorId,
        path: successorPath,
        continuityPaths: [successorPath],
        historyHash: "synthetic-history",
        host: {
          kind: "codex-app-server",
          identity: successorId,
          epoch: 1,
          verifiedAt: "2026-07-21T00:01:00.000Z",
        },
      };
    },
    async verify() {},
  };
  const successorDeliveries: string[] = [];
  const delivery = {
    async deliver(input: { delivery: { text: string }; path: string; clientMessageId: string }) {
      if (input.path === artifactPath) predecessorCommands += 1;
      else {
        expect(input.path).toBe(successorPath);
        successorDeliveries.push(input.clientMessageId);
      }
      return "delivered" as const;
    },
  };

  await drainHeldDeliveries(conversation.id, delivery, restarted);
  await advanceConversationMigration(conversation.id, restarted, provider, { deferBoardRepair: true });
  expect({ predecessorCommands, successorCreates, successorDeliveries }).toEqual({
    predecessorCommands: 0,
    successorCreates: 0,
    successorDeliveries: [],
  });
  expect(restarted.conversation(conversation.id)?.migration?.phase).toBe("waiting-turn");
  expect(restarted.pendingDeliveries(conversation.id)).toMatchObject([{ clientMessageId, state: "held", generationId: null }]);

  restarted.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "seat-source",
    launchProfile: emptyLaunchProfile({ cwd: "/repo", project: "project" }),
    turn: { state: "idle", source: "assistant", terminalAt: null },
    observedAt: "2026-07-21T00:02:00.000Z",
  }]);
  await advanceConversationMigration(conversation.id, restarted, provider, { deferBoardRepair: true });
  await drainHeldDeliveries(conversation.id, delivery, restarted);
  await drainHeldDeliveries(conversation.id, delivery, restarted);

  /* #1709: the held message was never attempted, so the switch carries it and the drain delivers it once. */
  expect({ predecessorCommands, successorCreates, successorDeliveries }).toEqual({
    predecessorCommands: 0,
    successorCreates: 1,
    successorDeliveries: [clientMessageId],
  });
  expect(restarted.conversation(conversation.id)).toMatchObject({
    id: conversation.id,
    migration: { targetId: "seat-active", phase: "committed" },
    generations: [
      { id: sourceGeneration.id, path: sourceGeneration.path, accountId: "seat-source", archivedAt: expect.any(String) },
      { id: successorId, path: successorPath, accountId: "seat-active", archivedAt: null },
    ],
  });
  expect(restarted.pendingDeliveries(conversation.id)).toEqual([]);
  expect(Object.values(restarted.snapshot().heldDeliveries).filter((item) => item.clientMessageId === clientMessageId))
    .toMatchObject([{ state: "delivered", generationId: successorId, attempts: 1 }]);
}

test("a newly admitted busy-turn reseat stays held through restart and is delivered once on the successor", async () => {
  await expectWaitingTurnReseatRestart("busy");
});

test("a newly admitted unknown-turn reseat stays held through restart and is delivered once on the successor", async () => {
  await expectWaitingTurnReseatRestart("unknown");
});

test("an absent runtime client keeps a busy-turn reseat held through restart and becomes cancelled evidence", async () => {
  await expectWaitingTurnReseatRestart("busy", "absent-client");
});

test("an absent runtime client keeps an unknown-turn reseat held through restart and becomes cancelled evidence", async () => {
  await expectWaitingTurnReseatRestart("unknown", "absent-client");
});

test("a failed runtime snapshot keeps a busy-turn reseat held through restart and becomes cancelled evidence", async () => {
  await expectWaitingTurnReseatRestart("busy", "snapshot-failure");
});

test("a failed runtime snapshot keeps an unknown-turn reseat held through restart and becomes cancelled evidence", async () => {
  await expectWaitingTurnReseatRestart("unknown", "snapshot-failure");
});

test("a missing runtime session keeps a busy-turn reseat held through restart and becomes cancelled evidence", async () => {
  await expectWaitingTurnReseatRestart("busy", "missing-session");
});

test("a missing runtime session keeps an unknown-turn reseat held through restart and becomes cancelled evidence", async () => {
  await expectWaitingTurnReseatRestart("unknown", "missing-session");
});

/* 2026-10-06: a send to an idle seat whose account was being switched forced
   the switch inside its own request, and the operator's request stayed open
   for the whole fork, start and commit. Admission now answers at once and the
   coordinator carries the held message to the successor, once. */
test("a send during a pending reseat is admitted at once with its wait reason and delivered once on the successor", async () => {
  const { registry, conversation } = registryWithConversation();
  registry.setEngineRouting("codex", "seat-active");
  const sourceGeneration = conversation.generations.at(-1)!;
  let predecessorCommands = 0;
  let drainRequests = 0;
  const neverSettles = new Promise<void>(() => {});
  const client = deliveredClient(conversation.id, () => { predecessorCommands += 1; });
  const clientMessageId = "send-during-pending-reseat";

  const sending = enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    clientMessageId, text: "continue after the switch" }, {
    enabled: () => true, registry: () => registry, client: () => client,
    /* A drain or switch that never finishes must not hold the answer back. */
    kick: () => { drainRequests += 1; return neverSettles; },
    requestMigrationTick: () => {},
  });
  const result = await Promise.race([sending, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000))]);
  const operationId = (result as { operationId: string } | null)?.operationId ?? "";

  expect(typeof operationId === "string" && operationId.length > 0).toBe(true);
  expect(result).toMatchObject({ ok: true, structured: true, target: conversation.id, outcome: "held" });
  expect(drainRequests).toBe(1);
  expect(registry.conversation(conversation.id)?.migration).toMatchObject({ targetId: "seat-active", phase: "requested" });
  expect(Object.values(registry.snapshot().heldDeliveries)).toMatchObject([{
    clientMessageId, state: "held", attempts: 0, generationId: null, waitReason: "switching-accounts",
  }]);
  expect(sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId)).toMatchObject({
    state: "in-flight", reason: "switching-accounts", resend: null,
  });

  const successorId = "native-successor-pending-reseat";
  const successorPath = `/sessions/${successorId}.jsonl`;
  const provider: SuccessorProviderPort = {
    virtualSource: true,
    async create(input) {
      return {
        operationId: input.operationId,
        nativeId: successorId,
        path: successorPath,
        continuityPaths: [successorPath],
        historyHash: "synthetic-history",
        host: { kind: "codex-app-server", identity: successorId, epoch: 1, verifiedAt: "2026-07-21T00:01:00.000Z" },
      };
    },
    async verify() {},
  };
  const successorDeliveries: string[] = [];
  const delivery = {
    async deliver(input: { path: string; clientMessageId: string }) {
      if (input.path === sourceGeneration.path) predecessorCommands += 1;
      else successorDeliveries.push(input.clientMessageId);
      return "delivered" as const;
    },
  };
  await advanceConversationMigration(conversation.id, registry, provider, { deferBoardRepair: true });
  await drainHeldDeliveries(conversation.id, delivery, registry);
  await drainHeldDeliveries(conversation.id, delivery, registry);

  expect({ predecessorCommands, successorDeliveries }).toEqual({ predecessorCommands: 0, successorDeliveries: [clientMessageId] });
  expect(Object.values(registry.snapshot().heldDeliveries)).toMatchObject([{
    clientMessageId, state: "delivered", generationId: successorId, attempts: 1, waitReason: null,
  }]);
  expect(sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId)).toMatchObject({ state: "delivered", resend: "not-needed" });
});

test("a send held behind a busy turn's reseat names the wait for the turn on its receipt", async () => {
  const { registry, conversation } = registryWithConversation("seat-source", "codex", "busy");
  registry.setEngineRouting("codex", "seat-active");
  const client = deliveredClient(conversation.id, () => { throw new Error("source must stay fenced"); }, "running");
  const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    clientMessageId: "send-behind-busy-reseat", text: "after this turn" }, {
    enabled: () => true, registry: () => registry, client: () => client,
    kick: () => {}, requestMigrationTick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "held" });
  expect(registry.conversation(conversation.id)?.migration?.phase).toBe("waiting-turn");
  expect(sendReceiptFor(registry.deliverySnapshotForOperation((result as { operationId: string }).operationId), (result as { operationId: string }).operationId))
    .toMatchObject({ state: "in-flight", reason: "switch-after-turn" });
});

test.each(["none", "lazy", "manual", "started"] as const)("idle host with migration disabled and %s switch", async mode => {
  const prior = process.env.LLV_ACCOUNT_CONTROLLER_DISABLED;
  const { registry, conversation } = registryWithConversation("account-a", "codex", "busy");
  const id = conversation.id;
  const sender = registry.ensureConversation("codex", "/sessions/sender.jsonl", "account-a");
  registry.setEngineRouting("codex", "account-b");
  if (mode === "manual") registry.requestConversationReseat(id, "account-b");
  if (mode === "lazy" || mode === "started") registry.requestConversationMigrationToActiveAccount(id);
  const migration = registry.conversation(id)?.migration;
  if (mode !== "none") expect(migration?.phase).toBe("waiting-turn");
  recordStructuredOwner(registry, conversation);
  const entry = registry.hostEntry({ engine: "codex", sessionId: conversation.generations.at(-1)!.id })!;
  const hostTurn = (activeTurnRef: string | null) => registry.upsert({ ...entry,
    structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(process.pid), activeTurnRef } });
  hostTurn(null);
  let commands = 0;
  const client = deliveredClient(id, () => { commands++; });
  client.operationStatus = async () => null;
  const dependencies = { enabled: () => true, registry: () => registry, client: () => client, kick: () => {}, progress: null };
  const drain = new HeldDeliveryDrain(registry, createMigrationDeliveryPort({
    progress: null, structuredDelivery: request => deliverHeldStructuredMessage(request, dependencies),
  }));
  try {
    process.env.LLV_ACCOUNT_CONTROLLER_DISABLED = "1";
    const ticks: (() => Promise<void>)[] = [];
    const result = await enqueueStructuredMessage({
      path: artifactPath, conversationId: id, clientMessageId: `idle-send-${mode}`, text: "start the next turn",
      origin: { kind: "agent", role: "orchestrator", conversationId: sender.id },
    }, { ...dependencies, requestMigrationTick: () => ticks.push(() => drain.tick()) });
    if (!result?.ok) throw new Error("expected an admitted send");
    if (mode === "none") {
      expect(result.outcome).toBe("delivered");
      expect(registry.conversation(id)?.migration).toBeNull();
      expect(commands).toBe(1);
      return;
    }
    expect(result).toMatchObject({ outcome: "held", waitReason: "switch-after-turn" });
    expect(ticks).toHaveLength(1);
    if (mode === "started") registry.transitionConversationMigration(id, migration!.revision, ["waiting-turn"], { phase: "preparing" });
    if (mode === "manual") hostTurn("running");
    await ticks[0]!();
    const receipt = () => resolveSendReceipt(result.operationId, { registry, client: null, progress: null });
    if (mode === "manual") {
      expect(await receipt()).toMatchObject({ state: "in-flight" });
      hostTurn(null);
    }
    await drain.tick();
    if (mode === "lazy") {
      expect(registry.conversation(id)?.migration?.phase).toBe("rolled-back");
      expect(await receipt()).toMatchObject({ state: "delivered", resend: "not-needed" });
      expect(commands).toBe(1);
    } else if (mode === "manual") {
      expect(await receipt()).toMatchObject({ state: "failed", duplicateRisk: false, resend: "safe",
        primaryFailure: { reason: expect.stringContaining("account switch") } });
      expect(readSendFailureNotice(result.operationId)).toMatchObject({ senderConversationId: sender.id, resend: "safe",
        reason: expect.stringContaining("account switch") });
      registry.rollbackConversationMigration(id);
      await drain.tick();
      expect(commands).toBe(0);
    } else {
      expect(registry.conversation(id)?.migration?.phase).toBe("preparing");
      expect(commands).toBe(0);
    }
  } finally {
    if (prior === undefined) delete process.env.LLV_ACCOUNT_CONTROLLER_DISABLED;
    else process.env.LLV_ACCOUNT_CONTROLLER_DISABLED = prior;
    registry.close();
  }
});

test.each(["first", "shared", "release", "claim"] as const)("a dead seat resumes once and receives its waiting sends in order after restart (%s)", async mode => {
  const { registry, conversation } = registryWithConversation("account-a", "codex", "busy");
  const { id } = conversation;
  const source = conversation.generations.at(-1)!;
  const seat = { project: `waiting-seat-${mode}`, clientRequestId: `seat-${mode}`, now: "2026-07-21T00:00:00.000Z" };
  beginOrchestratorSeatIntent({ ...seat, mode: "existing", mandate: "coordinate work" });
  expect(completeOrchestratorSeatIntent({ ...seat, conversationId: id, path: artifactPath }).kind).toBe("activated");
  registry.setEngineRouting("codex", "account-b");
  // The engine reuses the intent created for the first conversation on this route.
  const other = registry.ensureConversation("codex", "/sessions/other.jsonl", "account-a");
  const first = registry.requestConversationMigrationToActiveAccount(mode === "first" ? id : other.id);
  const migration = registry.requestConversationMigrationToActiveAccount(id).migration!;
  expect(migration).toMatchObject({ phase: "waiting-turn", intentId: first.migration!.intentId });
  const sends = ["first", "second"].map(text => registry.holdDelivery(id, text, `${mode}-${text}`));
  for (const send of sends) expect(send).toMatchObject({ state: "held", fencedBy: migration.operationId });
  const ended = "2026-07-21T00:01:00.000Z";
  registry.reconcileConversations([{ engine: "codex", path: artifactPath, accountId: "account-a",
    launchProfile: source.launchProfile, observedAt: ended, turn: { state: "terminal", source: "lifecycle", terminalAt: ended } }]);
  registry.upsert({ key: { engine: "codex", sessionId: source.id }, artifactPath, cwd: source.launchProfile.cwd,
    accountId: source.accountId, launchProfile: source.launchProfile, status: "dead", host: null, structuredHost: null,
    claimEpoch: 1, claimOwner: null, pendingAction: null });
  if (mode === "release" || mode === "claim") {
    expect(registry.releaseUnadvancedSwitch(id, migration, "lost", () => false)).toBe(true);
    if (mode === "claim") expect(registry.beginDeliveryAttempt(sends[0]!.id, source.id)?.state).toBe("delivery-uncertain");
  }
  registry.close();

  const restarted = new AgentRegistry(registry.filename);
  try {
    expect(restarted.conversation(id)?.turn.state).toBe("terminal");
    const resumes: Array<string | undefined> = [];
    const commands: Array<string | undefined> = [];
    const client = deliveredClient(id, () => {});
    client.readSession = sessionReader(async () => snapshot(id, "codex", resumes.length ? "hosted" : "dead"));
    client.operationStatus = async () => null;
    const dispatch = client.command;
    client.command = async command => {
      commands.push(command.operationId);
      return dispatch(command);
    };
    const drain = new HeldDeliveryDrain(restarted, createMigrationDeliveryPort({
      progress: null,
      structuredDelivery: request => deliverHeldStructuredMessage(request, {
        enabled: () => true, registry: () => restarted, client: () => client, kick: () => {}, progress: null,
        recover: async input => {
          resumes.push(input.operationId);
          recordStructuredOwner(restarted, conversation);
          return { target: null, path: artifactPath, conversationId: id, spawned: true };
        },
      }),
    }));
    await drain.tick();
    expect(resumes).toEqual([sends[0]!.command.operationId]);
    expect(commands).toEqual([]);
    expect(restarted.conversation(id)?.migration?.phase).toBe("rolled-back");
    await drain.tick();
    await drain.tick();
    expect(resumes).toHaveLength(1);
    expect(commands).toEqual(sends.map(send => send.command.operationId));
    for (const send of sends) {
      expect(restarted.deliverySnapshotForOperation(send.command.operationId).heldDeliveries[send.id])
        .toMatchObject({ state: "delivered", generationId: source.id });
    }
  } finally { restarted.close(); }
});

test("a released claim needs matching journal evidence before the next send can pass", async () => {
  const filename = path.join(sandbox, "released-claim.json");
  const open = () => new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  const registry = open();
  const conversation = registry.ensureConversation("codex", artifactPath, "account-a");
  const { id } = conversation;
  const source = conversation.generations.at(-1)!;
  recordFullAccount(registry, "codex", "account-a");
  registry.setEngineRouting("codex", "account-b");
  const move = registry.requestConversationMigrationToActiveAccount(id).migration!;
  const first = registry.holdDelivery(id, "first", "journal-first");
  const second = registry.holdDelivery(id, "second", "journal-second");
  expect(registry.releaseUnadvancedSwitch(id, move, "lost", () => false)).toBe(true);
  expect(registry.beginDeliveryAttempt(first.id, source.id)?.state).toBe("delivery-uncertain");
  registry.close();

  const restarted = open();
  try {
    expect(restarted.beginDeliveryAttempt(second.id, source.id)).toBeNull();
    const client = deliveredClient(id, () => {});
    const dispatch = client.command;
    const commands: Array<string | undefined> = [];
    client.command = async command => {
      commands.push(command.operationId);
      return dispatch(command);
    };
    const drain = new HeldDeliveryDrain(restarted, createMigrationDeliveryPort({
      progress: null, structuredDelivery: request => deliverHeldStructuredMessage(request, {
        enabled: () => true, registry: () => restarted, client: () => client, kick: () => {}, progress: null,
      }),
    }));
    client.operationStatus = async () => { throw new Error("journal offline"); };
    await drain.tick();
    expect(commands).toEqual([]);
    const operationId = first.command.operationId;
    const receipt = { operationId, conversationId: id, kind: first.command.kind, idempotencyKey: "foreign",
      status: "queued" as const, at: "2026-07-21T00:01:00.000Z", revision: 1 };
    client.operationStatus = async key => key === operationId ? { operationId, replayed: true, receipt } : null;
    await drain.tick();
    expect(commands).toEqual([]);
    receipt.idempotencyKey = first.clientMessageId!;
    await drain.tick();
    expect(commands).toEqual([second.command.operationId]);
    expect(restarted.openDeliveries(id)).toMatchObject([{ id: first.id, state: "delivery-uncertain" }]);
    client.operationStatus = async () => ({ operationId, replayed: true, receipt: { ...receipt, status: "delivered" } });
    await drain.tick();
    expect(commands).toEqual([second.command.operationId]);
    expect(restarted.openDeliveries(id)).toEqual([]);
  } finally { restarted.close(); }
});

test.each(["commit", "expire"] as const)("a manual engine switch taking over a lazy intent owns both sends through %s", async mode => {
  const { registry, conversation } = registryWithConversation("account-a", "codex", "busy");
  const { id } = conversation;
  try {
    registry.setEngineRouting("codex", "account-b");
    const lazy = registry.requestConversationMigrationToActiveAccount(id).migration!;
    const first = registry.holdDelivery(id, "first", "before-takeover");
    expect(first.fencedBy).toBe(lazy.operationId);
    operatorSwitch(registry, "codex", "account-c");
    const manual = registry.conversation(id)!.migration!;
    expect(manual).toMatchObject({ intentId: lazy.intentId, phase: "waiting-turn", targetId: "account-c" });
    const second = registry.holdDelivery(id, "second", "after-takeover");
    const commands: string[] = [];
    const port = { async deliver({ delivery }: { delivery: typeof first }) {
      commands.push(delivery.command.operationId);
      return "delivered" as const;
    } };
    await new HeldDeliveryDrain(registry, port).tick();
    expect(commands).toEqual([]);
    expect(registry.conversation(id)?.migration).toEqual(manual);
    for (const send of [first, second]) {
      expect(registry.deliverySnapshotForOperation(send.command.operationId).heldDeliveries[send.id])
        .toMatchObject({ state: "held", fencedBy: manual.operationId, attempts: 0 });
    }
    const ended = "2026-07-21T00:01:00.000Z";
    registry.reconcileConversations([{ engine: "codex", path: artifactPath, accountId: "account-a",
      launchProfile: conversation.generations.at(-1)!.launchProfile, observedAt: ended,
      turn: { state: "terminal", source: "lifecycle", terminalAt: ended } }]);
    if (mode === "expire") {
      const now = () => Date.parse(second.createdAt) + SEND_SETTLEMENT_WINDOW_MS + 1;
      for (const send of [first, second]) {
        expect(await resolveSendReceipt(send.command.operationId, { registry, client: null, progress: null, now }))
          .toMatchObject({ state: "failed", resend: "safe", primaryFailure: { reason: expect.stringContaining("account switch") } });
      }
      expect(registry.conversation(id)?.migration?.operationId).toBe(manual.operationId);
      return;
    }
    const successor = "chosen-successor";
    const pathname = "/sessions/chosen-successor.jsonl";
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create({ operationId, targetAccountId }) {
        expect(targetAccountId).toBe("account-c");
        return { operationId, nativeId: successor, path: pathname, continuityPaths: [pathname], historyHash: "synthetic-history",
          host: { kind: "codex-app-server", identity: successor, epoch: 1, verifiedAt: ended } };
      },
      async verify() {},
    };
    await advanceConversationMigration(id, registry, provider, { deferBoardRepair: true });
    expect(registry.conversation(id)?.migration?.phase).toBe("committed");
    await drainHeldDeliveries(id, port, registry);
    await drainHeldDeliveries(id, port, registry);
    expect(commands).toEqual([first.command.operationId, second.command.operationId]);
    for (const send of [first, second]) {
      expect(registry.deliverySnapshotForOperation(send.command.operationId).heldDeliveries[send.id])
        .toMatchObject({ state: "delivered", generationId: successor, attempts: 1 });
    }
  } finally { registry.close(); }
});

test.each(["self", "other"] as const)("a routing-shaped manual key for %s cannot release a manual engine switch", async mode => {
  const { registry, conversation: { id } } = registryWithConversation("account-a", "codex", "busy");
  const other = registry.ensureConversation("codex", "/sessions/other.jsonl", "account-a");
  registry.commitMigrationIntent({ engine: "codex", targetId: "account-b", origin: "manual", scope: "all",
    requestId: `lazy:1:${mode === "other" ? other.id : id}`, expectedRevision: registry.engineRouting("codex").revision });
  const manual = registry.conversation(id)!.migration!;
  expect(manual.phase).toBe("waiting-turn");
  const held = registry.holdDelivery(id, "after user switch", "manual-key");
  registry.close();
  const restarted = new AgentRegistry(registry.filename);
  try {
    const commands: string[] = [];
    await new HeldDeliveryDrain(restarted, { async deliver({ delivery }) {
      commands.push(delivery.command.operationId);
      return "delivered" as const;
    } }).tick();
    expect(commands).toEqual([]);
    expect(restarted.conversation(id)?.migration).toEqual(manual);
    expect(restarted.pendingDeliveries(id)).toMatchObject([{ id: held.id, state: "held", fencedBy: manual.operationId }]);
  } finally { restarted.close(); }
});

test.each(["complete", "deferred"] as const)("a %s manual intent on the same route preserves the current enrollment across restart", async mode => {
  const filename = path.join(sandbox, `intent-${mode}.json`);
  const open = () => new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  const registry = open();
  if (mode === "deferred") registry.ensureConversation("codex", artifactPath, "account-a");
  const intent = registry.commitMigrationIntent({ engine: "codex", targetId: "account-b", origin: "manual",
    scope: mode === "complete" ? "all" : "active", requestId: "manual-move", expectedRevision: registry.engineRouting("codex").revision });
  expect(intent.state).toBe("complete");
  const { id } = registry.ensureConversation("codex", artifactPath, "account-a");
  recordFullAccount(registry, "codex", "account-a");
  const move = registry.requestConversationMigrationToActiveAccount(id).migration!;
  expect(move.phase).toBe("requested");
  const held = registry.holdDelivery(id, "queued", "after-manual");
  expect(held.state).toBe("held");
  registry.close();
  const restarted = open();
  try {
    const commands: string[] = [];
    const drain = new HeldDeliveryDrain(restarted, { async deliver({ delivery }) {
      commands.push(delivery.command.operationId);
      return "delivered" as const;
    } });
    await drain.tick();
    await drain.tick();
    const deferred = mode === "deferred";
    expect(commands).toEqual(deferred ? [] : [held.command.operationId]);
    expect(restarted.conversation(id)?.migration?.phase).toBe(deferred ? "requested" : "rolled-back");
    expect(restarted.deliverySnapshotForOperation(held.command.operationId).heldDeliveries[held.id]?.state)
      .toBe(deferred ? "held" : "delivered");
  } finally { restarted.close(); }
});

test.each(["shared", "manual", "complete", "deferred"] as const)("legacy %s enrollment is recovered conservatively", async mode => {
  setSystemTime(new Date("2026-07-21T00:00:00.000Z"));
  const registry = new AgentRegistry(path.join(sandbox, `legacy-${mode}.json`));
  try {
    const other = registry.ensureConversation("codex", "/sessions/other.jsonl", "account-a");
    if (mode !== "complete") registry.ensureConversation("codex", artifactPath, "account-a");
    recordFullAccount(registry, "codex", "account-a");
    if (mode === "shared") {
      registry.setEngineRouting("codex", "account-b");
      registry.requestConversationMigrationToActiveAccount(other.id);
    } else {
      registry.commitMigrationIntent({ engine: "codex", targetId: "account-b", origin: "manual",
        requestId: mode === "manual" ? `lazy:1:${other.id}` : "operator",
        scope: mode === "manual" ? "all" : "active", expectedRevision: registry.engineRouting("codex").revision });
    }
    setSystemTime(new Date("2026-07-21T00:01:00.000Z"));
    const { id } = registry.ensureConversation("codex", artifactPath, "account-a");
    const migration = registry.requestConversationMigrationToActiveAccount(id).migration!;
    // Earlier writers retained the intent and start time without an enrollment origin.
    delete migration.enrollmentOrigin;
    registry.setConversationMigration(id, migration);
    const held = registry.holdDelivery(id, "legacy", `legacy-${mode}`);
    const commands: string[] = [];
    await new HeldDeliveryDrain(registry, { async deliver({ delivery }) {
      commands.push(delivery.command.operationId);
      return "delivered" as const;
    } }).tick();
    expect(commands).toEqual(mode === "shared" || mode === "complete" ? [held.command.operationId] : []);
  } finally {
    registry.close();
    setSystemTime();
  }
});

test("a live structured send starts an active-account reseat and holds the operator message", async () => {
  const { registry, conversation } = registryWithConversation();
  registry.setEngineRouting("codex", "seat-active");
  const nativeGeneration = conversation.generations.at(-1)!;
  let commands = 0;
  let migrationTicks = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async () => {
      commands += 1;
      throw new Error("the predecessor host received a fenced message");
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "live-account-reseat",
    text: "continue after migration",
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    requestMigrationTick: () => { migrationTicks += 1; },
  });

  expect(result).toMatchObject({ ok: true, structured: true, target: conversation.id, outcome: "held" });
  expect({ commands, migrationTicks }).toEqual({ commands: 0, migrationTicks: 1 });
  expect(registry.conversationForPath(artifactPath)).toMatchObject({
    id: conversation.id,
    migration: { targetId: "seat-active", phase: "requested" },
    generations: [{ id: nativeGeneration.id, path: nativeGeneration.path, accountId: "seat-source" }],
  });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "live-account-reseat",
    text: "continue after migration",
    state: "held",
  }]);
  expect(Object.values(registry.snapshot().heldDeliveries)).toHaveLength(1);
});

test("a live continuation keeps an in-flight conversation reseat ahead of active routing", async () => {
  const { registry, conversation } = registryWithConversation("seat-source", "claude");
  registry.setEngineRouting("claude", "seat-previously-limited");
  const reseat = registry.requestConversationReseat(conversation.id, "seat-free");
  let commands = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude")),
    command: async () => { commands += 1; throw new Error("predecessor received continuation"); },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "stage-limit-continuation",
    text: "continue after limit",
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    requestMigrationTick: () => {},
  });

  expect(result).toMatchObject({ ok: true, target: conversation.id, outcome: "held" });
  expect(commands).toBe(0);
  expect(registry.conversation(conversation.id)?.migration).toMatchObject({
    targetId: "seat-free", operationId: reseat.migration!.operationId,
  });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "stage-limit-continuation", state: "held",
  }]);
});

test("a mismatched-account image rejection leaves migration state untouched", async () => {
  const { registry, conversation } = registryWithConversation();
  registry.setEngineRouting("codex", "seat-active");
  const before = registry.snapshot();
  const imageRef: StructuredImageRef = { sha256: "a".repeat(64), mime: "image/png", bytes: 67 };
  let migrationTicks = 0;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "rejected-account-reseat-image",
    text: "ambiguous image payload",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
    imageRefs: [imageRef],
  }, {
    enabled: () => true,
    client: () => ({ readSession: sessionReader(async () => snapshot(conversation.id)) }) as unknown as RuntimeHostClient,
    registry: () => registry,
    requestMigrationTick: () => { migrationTicks += 1; },
  });

  expect(result).toMatchObject({
    ok: false,
    outcome: "failed",
    error: "structured image payload is ambiguous",
  });
  expect(migrationTicks).toBe(0);
  expect(registry.snapshot()).toEqual(before);
});

test("a synchronization idempotency conflict leaves mismatched-account migration state untouched", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  registry.setEngineRouting("codex", "seat-active");
  registry.holdDelivery(conversation.id, "original payload", "conflicting-account-reseat");
  const before = registry.snapshot();
  let migrationTicks = 0;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "conflicting-account-reseat",
    text: "changed payload",
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => { migrationTicks += 1; },
  });

  expect(result).toMatchObject({
    ok: false,
    outcome: "failed",
    status: 409,
    error: "client message id is already reserved for another request",
  });
  expect(migrationTicks).toBe(0);
  expect(registry.snapshot()).toEqual(before);
});

test("synchronization terminal replays leave mismatched-account migration state untouched", async () => {
  for (const terminalState of ["delivered", "failed"] as const) {
    const { registry, conversation } = registryWithConversation();
    recordStructuredOwner(registry, conversation);
    const operationId = `terminal-account-reseat-operation-${terminalState}`;
    const clientMessageId = `terminal-account-reseat-client-${terminalState}`;
    const terminal = registry.holdDelivery(
      conversation.id,
      `already ${terminalState}`,
      clientMessageId,
      "text",
      [],
      null,
      { operationId },
    );
    registry.beginDeliveryAttempt(terminal.id, terminal.generationId!);
    registry.recordDeliveryOutcome(terminal.id, terminalState);
    const compacted = registry.snapshot();
    delete compacted.heldDeliveries[terminal.id];
    fs.writeFileSync(registry.filename, JSON.stringify(compacted));

    const restarted = new AgentRegistry(registry.filename);
    restarted.setEngineRouting("codex", "seat-active");
    const before = restarted.snapshot();
    let migrationTicks = 0;

    const result = await enqueueStructuredMessage({
      path: artifactPath,
      conversationId: conversation.id,
      clientMessageId,
      operationId,
      text: `already ${terminalState}`,
    }, {
      enabled: () => true,
      client: () => null,
      registry: () => restarted,
      requestMigrationTick: () => { migrationTicks += 1; },
    });

    if (terminalState === "delivered") {
      expect(result).toMatchObject({
        ok: true,
        outcome: "delivered",
        operationId,
        receipt: { status: "delivered" },
      });
    } else {
      expect(result).toMatchObject({
        ok: false,
        outcome: "failed",
        status: 409,
        error: "delivery failed",
      });
    }
    expect(migrationTicks).toBe(0);
    expect(restarted.snapshot()).toEqual(before);
  }
});

test("a dead structured send is durable before predecessor recovery", async () => {
  const { registry, conversation } = registryWithConversation("seat-source", "claude");
  operatorSwitch(registry, "claude", "seat-active");
  const imageRef: StructuredImageRef = { sha256: "d".repeat(64), mime: "image/png", bytes: 67 };
  let republishes = 0;
  let recoveries = 0;
  let commands = 0;
  let storedImages = 0;
  let migrationTicks = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id, "claude", "dead")),
    command: async () => {
      commands += 1;
      throw new Error("the predecessor received the held message");
    },
  } as unknown as RuntimeHostClient;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "dead-account-reseat",
    text: "continue with the successor",
    images: [{ base64: PNG_BASE64, mime: "image/png" }],
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    republish: async () => { republishes += 1; return true; },
    recover: async () => {
      recoveries += 1;
      throw new Error("predecessor recovery ran during account reseat");
    },
    previewImageRefs: () => [imageRef],
    storeImages: () => { storedImages += 1; return [imageRef]; },
    requestMigrationTick: () => { migrationTicks += 1; },
  });

  expect(result).toMatchObject({ ok: true, structured: true, target: conversation.id, outcome: "held" });
  expect({ republishes, recoveries, commands, storedImages, migrationTicks }).toEqual({
    republishes: 0,
    recoveries: 0,
    commands: 0,
    storedImages: 1,
    migrationTicks: 1,
  });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "dead-account-reseat",
    payloadKind: "runtime-images",
    runtimeImages: [imageRef],
    state: "held",
  }]);
});

test("runtime synchronization without published ownership durably admits a selected-account handoff", async () => {
  const { registry, conversation } = registryWithConversation("seat-source", "claude");
  operatorSwitch(registry, "claude", "seat-active");
  let migrationTicks = 0;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "unpublished-account-reseat",
    text: "continue after runtime ownership synchronizes",
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => { migrationTicks += 1; },
  });

  expect(result).toMatchObject({
    ok: true,
    structured: true,
    target: conversation.id,
    outcome: "held",
  });
  expect(migrationTicks).toBe(1);
  expect(registry.conversation(conversation.id)).toMatchObject({
    id: conversation.id,
    migration: { targetId: "seat-active", phase: "requested" },
  });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "unpublished-account-reseat",
    state: "held",
    generationId: null,
  }]);

  const restarted = new AgentRegistry(registry.filename);
  expect(restarted.conversation(conversation.id)).toMatchObject({
    id: conversation.id,
    migration: { targetId: "seat-active", phase: "requested" },
  });
  expect(restarted.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "unpublished-account-reseat",
    state: "held",
    generationId: null,
  }]);
});

test("a matching account keeps the direct structured delivery path", async () => {
  const { registry, conversation } = registryWithConversation();
  registry.setEngineRouting("codex", "seat-source");
  registry.requestConversationMigrationToActiveAccount = (() => {
    throw new Error("matching-account delivery attempted a migration write");
  }) as typeof registry.requestConversationMigrationToActiveAccount;
  let commands = 0;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "matching-account-send",
    text: "continue directly",
  }, {
    enabled: () => true,
    client: () => deliveredClient(conversation.id, () => { commands += 1; }),
    registry: () => registry,
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "delivered", target: conversation.id });
  expect(commands).toBe(1);
  expect(registry.conversation(conversation.id)?.migration).toBeNull();
});

test("an explicit migration opt-out keeps structured delivery on the source account", async () => {
  const { registry, conversation } = registryWithConversation();
  const intent = registry.commitMigrationIntent({
    engine: "codex",
    targetId: "seat-active",
    origin: "manual",
    requestId: "opt-out-before-send",
    expectedRevision: registry.engineRouting("codex").revision,
    scope: "all",
  });
  registry.setMigrationIntentState(intent.id, "stopped", intent.revision);
  const beforeIntents = registry.snapshot().migrationIntents;
  let commands = 0;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "opted-out-send",
    text: "stay on the source",
  }, {
    enabled: () => true,
    client: () => deliveredClient(conversation.id, () => { commands += 1; }),
    registry: () => registry,
    kick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "delivered", target: conversation.id });
  expect(commands).toBe(1);
  expect(registry.snapshot().migrationIntents).toEqual(beforeIntents);
  expect(registry.conversation(conversation.id)).toMatchObject({
    migration: { phase: "rolled-back", targetId: "seat-active" },
    migrationOptOut: { targetId: "seat-active" },
  });
});

test("an opted-out reseat settles its early image reservation when the source rejects images", async () => {
  const { registry, conversation } = registryWithConversation("seat-source", "claude");
  const intent = registry.commitMigrationIntent({ engine: "claude", targetId: "seat-active", origin: "manual",
    requestId: "opt-out-image", expectedRevision: registry.engineRouting("claude").revision, scope: "all" });
  registry.setMigrationIntentState(intent.id, "stopped", intent.revision);
  const client = deliveredClient(conversation.id, () => { throw new Error("rejected image reached source"); });
  client.readSession = sessionReader(async () => snapshot(conversation.id, "claude"));
  const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    clientMessageId: "opted-out-image", text: "source cannot accept this image",
    imageRefs: [{ sha256: "e".repeat(64), mime: "image/png", bytes: 67 }] },
  { enabled: () => true, client: () => client,
    registry: () => registry, kick: () => {}, progress: null });
  expect(result).toMatchObject({ ok: false, status: 409 });
  expect(registry.pendingDeliveries(conversation.id).filter(item => ["held", "assigned", "delivery-uncertain"].includes(item.state))).toEqual([]);
  expect(Object.values(registry.snapshot().heldDeliveries)).toMatchObject([{ state: "failed" }]);
});

test("an explicit migration opt-out keeps a synchronization hold assigned to the source account", async () => {
  const { registry, conversation } = registryWithConversation();
  recordStructuredOwner(registry, conversation);
  const sourceGeneration = conversation.generations.at(-1)!;
  const intent = registry.commitMigrationIntent({
    engine: "codex",
    targetId: "seat-active",
    origin: "manual",
    requestId: "synchronization-opt-out-before-send",
    expectedRevision: registry.engineRouting("codex").revision,
    scope: "all",
  });
  registry.setMigrationIntentState(intent.id, "stopped", intent.revision);
  const beforeIntents = registry.snapshot().migrationIntents;

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "synchronization-opted-out-send",
    text: "stay on the source through synchronization",
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "held", target: conversation.id });
  expect(registry.snapshot().migrationIntents).toEqual(beforeIntents);
  expect(registry.conversation(conversation.id)).toMatchObject({
    migration: { phase: "rolled-back", targetId: "seat-active" },
    migrationOptOut: { targetId: "seat-active" },
  });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: "synchronization-opted-out-send",
    state: "assigned",
    generationId: sourceGeneration.id,
  }]);

  const restarted = new AgentRegistry(registry.filename);
  const sourceDeliveries: string[] = [];
  const delivery = {
    async deliver(input: { path: string; clientMessageId: string }) {
      expect(input.path).toBe(artifactPath);
      sourceDeliveries.push(input.clientMessageId);
      return "delivered" as const;
    },
  };
  await drainHeldDeliveries(conversation.id, delivery, restarted);
  await drainHeldDeliveries(conversation.id, delivery, restarted);
  expect(sourceDeliveries).toEqual(["synchronization-opted-out-send"]);
});

test("a fresh empty-turn prompt on a draining source account is delivered once on the successor", async () => {
  const { registry, conversation } = registryWithConversation("seat-source", "codex", "unknown", "empty");
  registry.setEngineRouting("codex", "seat-active");
  let predecessorCommands = 0;
  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "fresh-empty-turn-send",
    text: "start on the selected account",
  }, {
    enabled: () => true,
    client: () => deliveredClient(conversation.id, () => { predecessorCommands += 1; }, "unknown"),
    registry: () => registry,
    requestMigrationTick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "held" });
  expect(predecessorCommands).toBe(0);
  expect(registry.conversation(conversation.id)?.migration?.phase).toBe("requested");

  let successorCreates = 0;
  const successorPath = "/sessions/fresh-empty-successor.jsonl";
  await advanceConversationMigration(conversation.id, registry, {
    virtualSource: true,
    async create(input) {
      successorCreates += 1;
      return {
        operationId: input.operationId,
        nativeId: "fresh-empty-successor",
        path: successorPath,
        continuityPaths: [successorPath],
        historyHash: "fresh-empty-history",
        host: { kind: "codex-app-server", identity: "fresh-empty-successor", epoch: 1, verifiedAt: new Date().toISOString() },
      };
    },
    async verify() {},
  }, { deferBoardRepair: true });
  const delivered: string[] = [];
  const port = {
    async deliver(input: { path: string; clientMessageId: string }) {
      expect(input.path).toBe(successorPath);
      delivered.push(input.clientMessageId);
      return "delivered" as const;
    },
  };
  await drainHeldDeliveries(conversation.id, port, registry);
  await drainHeldDeliveries(conversation.id, port, registry);

  /* #1709: never attempted, so the committing switch carries it to the successor. */
  expect({ successorCreates, delivered }).toEqual({
    successorCreates: 1,
    delivered: ["fresh-empty-turn-send"],
  });
  expect(registry.conversation(conversation.id)?.migration?.phase).toBe("committed");
  expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
});

test("a post-rollback held delivery re-arms when the restored source host returns", async () => {
  const { registry, conversation } = registryWithConversation("seat-source", "codex", "busy");
  recordStructuredOwner(registry, conversation);
  registry.setEngineRouting("codex", "seat-active");
  const admitted = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "stale-busy-post-rollback",
    text: "continue after the orphaned turn",
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => {},
  });
  expect(admitted).toMatchObject({ ok: true, outcome: "held" });
  registry.rollbackConversationMigration(conversation.id, registry.conversation(conversation.id)!.migration!.revision);

  const restoredDeliveries: string[] = [];
  const port = {
    async deliver({ delivery }: { delivery: { text: string } }) {
      restoredDeliveries.push(delivery.text);
      return "delivered" as const;
    },
  };
  await drainHeldDeliveries(conversation.id, port, registry);
  await drainHeldDeliveries(conversation.id, port, registry);

  expect(restoredDeliveries).toEqual(["continue after the orphaned turn"]);
  expect(Object.values(registry.snapshot().heldDeliveries)).toMatchObject([{
    clientMessageId: "stale-busy-post-rollback",
    state: "delivered",
    text: "",
    attempts: 1,
    error: null,
  }]);
});

test("runtime synchronization preserves an already-claimed source delivery during reseat", async () => {
  const { registry, conversation } = registryWithConversation("seat-source", "codex", "busy");
  recordStructuredOwner(registry, conversation);
  const sourceGeneration = conversation.generations.at(-1)!;
  const claimed = registry.holdDelivery(
    conversation.id,
    "finish the claimed source delivery",
    "synchronization-claimed-source",
  );
  expect(registry.beginDeliveryAttempt(claimed.id, sourceGeneration.id)).toMatchObject({ state: "delivery-uncertain" });
  registry.setEngineRouting("codex", "seat-active");

  const result = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "synchronization-claimed-source",
    text: "finish the claimed source delivery",
  }, {
    enabled: () => true,
    client: () => null,
    registry: () => registry,
    requestMigrationTick: () => {},
  });

  expect(result).toMatchObject({ ok: true, outcome: "held", target: conversation.id });
  expect(registry.conversation(conversation.id)?.migration).toMatchObject({ phase: "waiting-turn", targetId: "seat-active" });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    id: claimed.id,
    state: "delivery-uncertain",
    generationId: sourceGeneration.id,
    attempts: 1,
  }]);

  const restarted = new AgentRegistry(registry.filename);
  const sourceReconciliations: string[] = [];
  const delivery = {
    async deliver() {
      throw new Error("a claimed source delivery was treated as fresh work");
    },
    async reconcileUncertain(input: { path: string; clientMessageId: string }) {
      expect(input.path).toBe(artifactPath);
      sourceReconciliations.push(input.clientMessageId);
      return "delivered" as const;
    },
  };
  await drainHeldDeliveries(conversation.id, delivery, restarted);
  await drainHeldDeliveries(conversation.id, delivery, restarted);
  expect(sourceReconciliations).toEqual(["synchronization-claimed-source"]);
});

test("an exact retry reuses one account migration and one held delivery", async () => {
  const { registry, conversation } = registryWithConversation();
  registry.setEngineRouting("codex", "seat-active");
  let commands = 0;
  let migrationTicks = 0;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async () => {
      commands += 1;
      throw new Error("a held retry reached the predecessor");
    },
  } as unknown as RuntimeHostClient;
  const request = {
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "idempotent-account-reseat",
    text: "deliver once",
  };
  const dependencies = {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    requestMigrationTick: () => { migrationTicks += 1; },
  };

  const first = await enqueueStructuredMessage(request, dependencies);
  const firstMigration = registry.conversation(conversation.id)?.migration;
  const retry = await enqueueStructuredMessage(request, dependencies);

  expect(first).toMatchObject({ ok: true, outcome: "held" });
  expect(retry).toMatchObject({ ok: true, outcome: "held" });
  expect({ commands, migrationTicks }).toEqual({ commands: 0, migrationTicks: 2 });
  expect(registry.conversation(conversation.id)?.migration).toMatchObject({
    intentId: firstMigration?.intentId,
    operationId: firstMigration?.operationId,
    revision: firstMigration?.revision,
  });
  expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{
    clientMessageId: request.clientMessageId,
    text: request.text,
    state: "held",
    attempts: 0,
  }]);
});

test("restart preserves one Viewer conversation and delivers its held input once on the successor", async () => {
  const { registry, conversation } = registryWithConversation();
  registry.setEngineRouting("codex", "seat-active");
  const sourceGeneration = conversation.generations.at(-1)!;
  const client = {
    readSession: sessionReader(async () => snapshot(conversation.id)),
    command: async () => { throw new Error("a held delivery reached the source host"); },
  } as unknown as RuntimeHostClient;

  expect(await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "restart-safe-account-reseat",
    text: "deliver after adoption",
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    requestMigrationTick: () => {},
  })).toMatchObject({ ok: true, outcome: "held" });

  const restarted = new AgentRegistry(registry.filename);
  const successorId = "native-successor";
  const successorPath = `/sessions/${successorId}.jsonl`;
  const provider: SuccessorProviderPort = {
    virtualSource: true,
    async create(input) {
      expect(input).toMatchObject({
        conversationId: conversation.id,
        targetAccountId: "seat-active",
        source: { id: sourceGeneration.id, path: sourceGeneration.path, accountId: "seat-source" },
      });
      return {
        operationId: input.operationId,
        nativeId: successorId,
        path: successorPath,
        continuityPaths: [successorPath],
        historyHash: "synthetic-history",
        host: {
          kind: "codex-app-server",
          identity: successorId,
          epoch: 1,
          verifiedAt: "2026-07-21T00:01:00.000Z",
        },
      };
    },
    async verify() {},
  };

  await advanceConversationMigration(conversation.id, restarted, provider, { deferBoardRepair: true });
  expect(restarted.conversation(conversation.id)).toMatchObject({
    id: conversation.id,
    migration: { phase: "committed", targetId: "seat-active" },
    generations: [
      { id: sourceGeneration.id, path: sourceGeneration.path, accountId: "seat-source", archivedAt: expect.any(String) },
      { id: successorId, path: successorPath, accountId: "seat-active", archivedAt: null },
    ],
  });

  const delivered: string[] = [];
  const delivery = {
    async deliver(input: { delivery: { text: string }; path: string; clientMessageId: string }) {
      delivered.push(input.clientMessageId);
      expect(input).toMatchObject({
        path: successorPath,
        clientMessageId: "restart-safe-account-reseat",
        delivery: { text: "deliver after adoption" },
      });
      return "delivered" as const;
    },
  };
  await drainHeldDeliveries(conversation.id, delivery, restarted);
  await drainHeldDeliveries(conversation.id, delivery, restarted);

  expect(delivered).toEqual(["restart-safe-account-reseat"]);
  expect(Object.values(restarted.snapshot().heldDeliveries)).toMatchObject([{
    clientMessageId: "restart-safe-account-reseat",
    state: "delivered",
    generationId: successorId,
    attempts: 1,
  }]);
});

test("controller startup retry publishes one selected-account successor and delivers held input once for both engines", async () => {
  for (const engine of ["claude", "codex"] as const) {
    const { registry, conversation } = registryWithConversation("seat-source", engine);
    if (engine === "claude") operatorSwitch(registry, engine, "seat-active");
    else registry.setEngineRouting(engine, "seat-active");
    const clientMessageId = `${engine}-controller-startup-reseat`;
    expect(await enqueueStructuredMessage({
      path: artifactPath,
      conversationId: conversation.id,
      clientMessageId,
      text: `continue ${engine} after controller startup`,
    }, {
      enabled: () => true,
      client: () => null,
      registry: () => registry,
      requestMigrationTick: () => {},
    })).toMatchObject({ ok: true, outcome: "held" });

    const successorId = `${engine}-controller-successor`;
    const successorPath = `/sessions/${successorId}.jsonl`;
    let creates = 0;
    let publications = 0;
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        creates += 1;
        return {
          operationId: input.operationId,
          nativeId: successorId,
          path: successorPath,
          continuityPaths: [successorPath],
          historyHash: `${engine}-controller-history`,
          host: {
            kind: engine === "claude" ? "claude-stream" : "codex-app-server",
            identity: successorId,
            epoch: 1,
            verifiedAt: "2026-07-21T00:01:00.000Z",
          },
        };
      },
      async verify() {},
      async publishHost() {
        publications += 1;
        if (publications === 1) throw new StructuredDeliveryControllerUnavailableError();
      },
    };

    const duringStartup = new AgentRegistry(registry.filename);
    await advanceConversationMigration(conversation.id, duringStartup, provider, { deferBoardRepair: true });
    expect(duringStartup.conversation(conversation.id)?.migration).toMatchObject({
      phase: "verifying",
      providerReceipt: { nativeId: successorId, path: successorPath },
    });
    expect(duringStartup.pendingDeliveries(conversation.id)).toMatchObject([{
      clientMessageId,
      state: "held",
      generationId: null,
    }]);

    const controllerReady = new AgentRegistry(registry.filename);
    await advanceConversationMigration(conversation.id, controllerReady, provider, { deferBoardRepair: true });
    const delivered: string[] = [];
    const delivery = {
      async deliver(input: { clientMessageId: string; path: string }) {
        delivered.push(input.clientMessageId);
        expect(input.path).toBe(successorPath);
        return "delivered" as const;
      },
    };
    await drainHeldDeliveries(conversation.id, delivery, controllerReady);
    await drainHeldDeliveries(conversation.id, delivery, controllerReady);

    expect({ creates, publications, delivered }).toEqual({
      creates: 1,
      publications: 2,
      delivered: [clientMessageId],
    });
    expect(controllerReady.conversation(conversation.id)?.migration?.phase).toBe("committed");
    expect(controllerReady.pendingDeliveries(conversation.id)).toEqual([]);
  }
});

function sessionReader(read: () => Promise<RuntimeSnapshot>): NonNullable<RuntimeHostClient["readSession"]> {
  return async identity => {
    const state = await read();
    return state.sessions.find(row => row.conversationId === identity.conversationId)
      ?? state.sessions.find(row => row.artifactPath === identity.artifactPath) ?? null;
  };
}

test("a delivered image replay racing reseat admission wins over source capability refusal", async () => {
  const { registry, conversation } = registryWithConversation("seat-source", "claude");
  const intent = registry.commitMigrationIntent({ engine: "claude", targetId: "seat-active", origin: "manual",
    requestId: "opt-out-delivered-image", expectedRevision: registry.engineRouting("claude").revision, scope: "all" });
  registry.setMigrationIntentState(intent.id, "stopped", intent.revision);
  const beforeIntents = registry.snapshot().migrationIntents;
  const hold = registry.holdDeliveryOffLoop.bind(registry);
  registry.holdDeliveryOffLoop = async (...args) => {
    await args[8]?.();
    const admission = args.slice(0, 8) as Parameters<typeof registry.holdDelivery>;
    const raced = registry.holdDelivery(...admission);
    registry.recordDeliveryOutcome(raced.id, "delivered", null, "delivered");
    return hold(...args);
  };
  const client = deliveredClient(conversation.id, () => { throw new Error("delivered replay reached source"); });
  client.readSession = sessionReader(async () => snapshot(conversation.id, "claude"));
  const result = await enqueueStructuredMessage({ path: artifactPath, conversationId: conversation.id,
    clientMessageId: "delivered-image-race", text: "Already delivered image.",
    imageRefs: [{ sha256: "f".repeat(64), mime: "image/png", bytes: 67 }] },
  { enabled: () => true, client: () => client, registry: () => registry, kick: () => {}, progress: null });
  expect(result).toMatchObject({ ok: true, outcome: "delivered" });
  expect(registry.snapshot().migrationIntents).toEqual(beforeIntents);
  expect(Object.values(registry.snapshot().heldDeliveries)).toMatchObject([{ state: "delivered" }]);
});

/* Task d7759de2: routing a crash left on a removed account (a hidden Main or
   a retired one) names nothing, so a send never reseats its conversation onto
   it; spawn admission would refuse that account and the message would fail. */
for (const removed of ["default", "seat-removed"] as const) {
  test(`routing left on a removed account (${removed}) never reseats a live send onto it`, async () => {
    const { seedAccountRegistry } = await import("@/lib/accounts/accountsStoreFixture");
    seedAccountRegistry("codex", { version: 1, active: "default", accounts: [], retired: [{ id: "seat-removed", label: "Removed", retiredAt: 1, archived: true }], removals: [], legacyHidden: true });
    try {
      const { registry, conversation } = registryWithConversation();
      registry.setEngineRouting("codex", removed);
      let commands = 0;
      const result = await enqueueStructuredMessage({
        path: artifactPath,
        conversationId: conversation.id,
        clientMessageId: `removed-routing-${removed}`,
        text: "stay on the account this conversation runs on",
      }, {
        enabled: () => true,
        client: () => deliveredClient(conversation.id, () => { commands += 1; }),
        registry: () => registry,
        requestMigrationTick: () => {},
        kick: () => {},
      });

      expect(result).toMatchObject({ ok: true, structured: true });
      expect((result as { outcome?: string }).outcome).not.toBe("held");
      expect(commands).toBe(1);
      expect(registry.conversation(conversation.id)?.migration ?? null).toBeNull();
    } finally {
      seedAccountRegistry("codex", { version: 1, active: "default", accounts: [], retired: [], removals: [] });
    }
  });
}
