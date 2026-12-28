import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AsyncResource } from "node:async_hooks";
import { spawn } from "node:child_process";

import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";

import { advanceConversationMigration } from "@/lib/accounts/migration/coordinator";
import { emptyLaunchProfile, type ProviderReceipt, type SuccessorProviderPort } from "@/lib/accounts/migration/contracts";
import { RegisteredSuccessorProvider } from "@/lib/accounts/migration/provider";
import type { AccountContext } from "@/lib/accounts/contracts";
import type { ResumeSpec } from "@/lib/agent/cli";
import { claudeTranscriptPath } from "@/lib/agent/transcript";
import { AgentRegistry, RegistryWriterBusyError, type ProcessIdentity } from "@/lib/agent/registry";
import { spawnResponseForReceipt } from "@/lib/agent/spawnResponse";
import { procBackend } from "@/lib/proc";
import { captureProcessIdentity, systemBootEpoch } from "@/lib/processIdentity";
import { conversationTurnLiveness } from "./liveness";
import { resolveSpawnRole } from "@/lib/roles/registry";
import { RuntimeJournal } from "@/runtime-host/journal";
import { RuntimeHost } from "@/runtime-host/host";
import { serveRuntimeHost } from "@/runtime-host/socket";

import { RuntimeHostUnavailableError, UnixRuntimeHostClient, type RuntimeHostClient } from "./client";
import { FileClaudeDeliveryLedger, terminalClaudeExitReason } from "./claudeStreamBrokerHost";
import type { ClaudeNativeInput } from "./claudeNativeDelivery";
import { CodexAppServerHost, type CodexAppServerHostOptions } from "./codexAppServerHost";
import { StructuredHostAdoptionCleanupError, type DeliveryReceipt, type HostState, type QueueEntry, type RuntimeEvent } from "./engineHost";
import { bindStructuredDeliveryQueue, hasStructuredDeliveryHost, publishStructuredDeliveryHost, releaseStructuredDeliveryHost } from "./structuredDeliveryController";
import { recoverStagedStructuredLaunch } from "./structuredSpawn";
import { dispatchStructuredControl } from "./structuredControls";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { readStructuredHostRecords, terminateStructuredHostTree } from "./structuredHostControl";
import { enqueueStructuredMessage } from "./structuredMessageDelivery";
import { recoverDeadStructuredConversation } from "./structuredRecovery";
import { ADMISSION_RETRY_DEADLINE_MS, INITIAL_MESSAGE_TIMEOUT_MS, STALE_STRUCTURED_SPAWN_TIMEOUT_MS, stagedLaunchRecovery, STAGED_RECOVERY_BUDGET_MS, STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS, reconcileStructuredSpawnReplay, recoverPendingStructuredSpawns, spawnStructuredConversation, StructuredInitialMessageTimeoutError, claudeHostLaunchPaths, structuredClaudeLaunchForm, structuredClaudePermissionMode, structuredClaudeSpawnPolicyBaseSettingsPath, waitForStructuredInitialMessage, withRuntimeAdmissionRetry, type SpawnedStructuredHost } from "./structuredSpawn";
import { structuredContentDigest } from "./structuredContent";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { orphanWriterTree } from "./fixtures/orphanWriterTree";
import { claimPass, patchPass, readPass } from "@/lib/memory/curation/store";
import { newRuleId, roleMemoryCollection, roleScope } from "@/lib/memory/roleStore";
import { defaultSeatTickSources } from "@/lib/monitor/seatTickSources";
import { defaultSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { emptySeatTickState } from "@/lib/monitor/types";
import { FileRuntimeEventStore } from "./eventStore";
import { writeSeatTickState } from "@/lib/monitor/seatTickState";
import { OperationLease } from "@/lib/operationLease";
import { conversationDeliverabilityFromRecord } from "@/lib/conversation/deliverability";
import { agentLivenessSnapshot, productionLivenessSources } from "@/lib/lifecycle/liveness";
import { projectStartKey } from "@/lib/projects/startContract";
import { DEFAULT_STALL_AFTER_MS } from "@/lib/lifecycle/limits";

type UnsequencedEvent = RuntimeEvent extends infer Event
  ? Event extends RuntimeEvent ? Omit<Event, "seq"> : never
  : never;

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-spawn-"));
const ownedFixtureCleanup: Array<() => Promise<void>> = [];
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));
afterEach(async () => {
  for (const cleanup of ownedFixtureCleanup.splice(0)) await cleanup();
  await bindStructuredDeliveryQueue([]);
});

test("structured Claude permission mapping distinguishes trusted autonomous spawn paths", () => {
  expect(structuredClaudePermissionMode("bypassPermissions", {
    agentInitiated: true,
    operatorAuthenticated: true,
    roleSpawn: true,
  })).toBe("bypassPermissions");
  expect(structuredClaudePermissionMode("bypassPermissions", {
    agentInitiated: false,
    operatorAuthenticated: false,
    roleSpawn: true,
  })).toBe("bypassPermissions");
  expect(structuredClaudePermissionMode("bypassPermissions", {
    agentInitiated: true,
    operatorAuthenticated: false,
    roleSpawn: true,
  })).toBe("bypassPermissions");
  expect(structuredClaudePermissionMode("bypassPermissions", {
    agentInitiated: true,
    operatorAuthenticated: false,
    roleSpawn: false,
  })).toBe("default");
  expect(structuredClaudePermissionMode("bypassPermissions", {
    agentInitiated: false,
    operatorAuthenticated: false,
    roleSpawn: false,
  })).toBe("bypassPermissions");
  expect(structuredClaudePermissionMode("plan", {
    agentInitiated: true,
    operatorAuthenticated: false,
    roleSpawn: true,
  })).toBe("plan");
});

test("structured Claude receipts expose the effective permission mode", () => {
  const store = new AgentRegistry(path.join(sandbox, `permission-receipt-${crypto.randomUUID()}.json`), undefined, undefined, { sqliteMode: "off" });
  const trusted = beginLegacySpawnFixture(store, {
    engine: "claude",
    cwd: "/repo",
    transport: "structured",
    launchProfile: emptyLaunchProfile({ cwd: "/repo", permissionMode: "bypassPermissions" }),
  });
  const downgraded = beginLegacySpawnFixture(store, {
    engine: "claude",
    cwd: "/repo",
    transport: "structured",
    launchProfile: emptyLaunchProfile({ cwd: "/repo", permissionMode: "default" }),
  });
  if (trusted.kind !== "created" || downgraded.kind !== "created") throw new Error("spawn receipt was unavailable");

  expect(spawnResponseForReceipt(trusted.receipt, null)).toMatchObject({
    state: "starting",
    effectivePermissionMode: "bypassPermissions",
  });
  expect(spawnResponseForReceipt(downgraded.receipt, null)).toMatchObject({
    state: "starting",
    effectivePermissionMode: "default",
  });
});

test("a structured admission owner keeps its boot identity across registry reopen", () => {
  const filename = path.join(sandbox, `boot-aware-admission-owner-${crypto.randomUUID()}.json`);
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd: "/repo",
    transport: "structured",
    launchProfile: emptyLaunchProfile({ cwd: "/repo" }),
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const owner = begun.receipt.admissionOwner;
  expect(owner?.pid).toBe(process.pid);
  expect(typeof owner?.startIdentity).toBe("string");
  expect(owner?.bootEpoch).toBe(systemBootEpoch());

  const reopened = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
  expect(reopened.snapshot().receipts[begun.receipt.launchId]!.admissionOwner)
    .toEqual(owner);
});

test("another boot identity cannot release a structured admission owner", () => {
  const filename = path.join(sandbox, `boot-aware-admission-release-${crypto.randomUUID()}.json`);
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd: "/repo",
    transport: "structured",
    launchProfile: emptyLaunchProfile({ cwd: "/repo" }),
  });
  if (begun.kind !== "created" || !begun.receipt.admissionOwner) {
    throw new Error("spawn admission owner was unavailable");
  }
  const owner = begun.receipt.admissionOwner;

  const released = registry.releaseStartingStructuredSpawn(begun.receipt.launchId, {
    ...owner,
    bootEpoch: `${owner.bootEpoch}:different`,
  });

  expect(released.released).toBeFalse();
  expect(released.receipt.admissionOwner).toEqual(owner);
});

test("fresh managed Claude structured spawns select the shared settings snapshot", () => {
  const managed = { kind: "managed" } as AccountContext;
  const legacy = { kind: "legacy" } as AccountContext;

  expect(structuredClaudeSpawnPolicyBaseSettingsPath(managed, () => "/shared/claude/settings.json"))
    .toBe("/shared/claude/settings.json");
  expect(structuredClaudeSpawnPolicyBaseSettingsPath(legacy, () => "/shared/claude/settings.json"))
    .toBeNull();
});

test("every Claude host launch reads its MCP configuration from the owning account (#1732)", () => {
  const managed = { kind: "managed", home: "/accounts/claude/managed-a" } as AccountContext;
  const legacy = { kind: "legacy", home: "/operator/.claude" } as AccountContext;
  const shared = () => "/shared/claude/settings.json";

  expect(claudeHostLaunchPaths(managed, shared)).toEqual({
    claudeConfigDir: "/accounts/claude/managed-a",
    mcpStatePath: "/accounts/claude/managed-a/.claude.json",
    spawnPolicyBaseSettingsPath: "/shared/claude/settings.json",
  });
  /* The legacy account answers a config dir too. Without one the CLI is
     launched with a bare `--strict-mcp-config` and the session has no viewer
     connector at all (#1732). */
  expect(claudeHostLaunchPaths(legacy, shared)).toEqual({
    claudeConfigDir: "/operator/.claude",
    mcpStatePath: "/operator/.claude.json",
    spawnPolicyBaseSettingsPath: null,
  });
});

test("attempt e9e8a4b4 terminalizes a queued initial message after the bounded host timeout", async () => {
  let now = 0;
  let polls = 0;
  const client = {
    operationStatus: async () => {
      polls += 1;
      return {
        receipt: {
          operationId: "spawn_message_e9e8a4b4",
          idempotencyKey: "spawn_e9e8a4b4",
          conversationId: "conversation_e9e8a4b4",
          kind: "send" as const,
          status: "queued" as const,
          at: new Date(0).toISOString(),
          revision: polls,
        },
        replayed: polls > 1,
      };
    },
  } as unknown as RuntimeHostClient;

  await expect(waitForStructuredInitialMessage(client, "spawn_message_e9e8a4b4", {
    now: () => now,
    sleep: async (ms) => { now += ms; },
  })).rejects.toThrow(`initial message remained queued for ${INITIAL_MESSAGE_TIMEOUT_MS}ms`);
  expect(now).toBe(INITIAL_MESSAGE_TIMEOUT_MS);
  expect(polls).toBeGreaterThan(1);
});

test("initial-message confirmation survives a transient runtime status read", async () => {
  let now = 0;
  let polls = 0;
  const client = {
    operationStatus: async () => {
      polls += 1;
      if (polls === 1) throw new Error("runtime socket is resynchronizing");
      return {
        receipt: {
          operationId: "spawn_message_transient",
          idempotencyKey: "spawn_transient",
          conversationId: "conversation_transient",
          kind: "send" as const,
          status: "delivered" as const,
          at: new Date(0).toISOString(),
          revision: polls,
        },
        replayed: true,
      };
    },
  } as unknown as RuntimeHostClient;

  await waitForStructuredInitialMessage(client, "spawn_message_transient", {
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });

  expect(polls).toBe(2);
  expect(now).toBe(250);
});

test("attempt 93c42855 recovers a failed registry receipt from transcript evidence", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `transcript-replay-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "account-a",
    clientAttemptId: "attempt_93c42855_account_a",
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: id },
    artifactPath,
    cwd,
    accountId: "account-a",
    status: "unhosted",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  registry.failStructuredSpawn(begun.receipt.launchId, "structured host ownership is unavailable");
  fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Own issue #282" } })}\n`);

  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, runtimeClient(journal));

  expect(reconciled).toMatchObject({ state: "completed", initialMessage: "delivered" });
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "completed",
    completionMode: "route-recovered",
    error: null,
  });
});

test("issue 533: restart recovery adopts late child delivery after released-main parent failure", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `released-parent-late-child-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "work" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const key = { engine: "codex" as const, sessionId: id };
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "work",
    status: "unhosted",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "codex",
    cwd,
    "prompt": "late child delivery",
    accountId: "work",
    parentConversationId: null,
  });
  await client.append({
    scope: { type: "session", id: begun.receipt.conversationId },
    kind: "session-status",
    payload: {
      conversationId: begun.receipt.conversationId,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      accountId: "work",
      cwd,
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: null,
    },
  });
  const childOperationId = `spawn_message_${begun.receipt.launchId}`;
  await client.command({
    kind: "send",
    operationId: childOperationId,
    conversationId: begun.receipt.conversationId,
    idempotencyKey: `spawn_${begun.receipt.launchId}`,
    text: "late child delivery",
    policy: "queue",
  });
  await client.transitionOperation(childOperationId, "delivered");
  await client.transitionOperation(begun.receipt.launchId, "failed", { reason: "released timeout failure" });
  registry.failStructuredSpawn(begun.receipt.launchId, "released timeout failure");
  fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "late child delivery" } })}\n`);

  await recoverPendingStructuredSpawns(registry, client);

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "completed",
    completionMode: "route-recovered",
    error: null,
  });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt.status).toBe("failed");
  expect((await client.operationStatus(childOperationId))?.receipt.status).toBe("delivered");
});

test("clientAttemptId replay materializes its reserved conversation from runtime and transcript evidence", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `runtime-replay-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "terra",
    clientAttemptId: "p0_282_runtime_replay_20260716_a1",
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "runtime replay" } })}\n`);
  const client = {
    snapshot: async () => ({
      schemaVersion: 1,
      snapshotSeq: 4,
      retentionFloorSeq: 0,
      serverTime: new Date().toISOString(),
      runtime: { hostEpoch: 1, health: "ready" },
      filesRevision: 0,
      sessions: [{
        conversationId: begun.receipt.conversationId,
        sessionKey: { engine: "codex" as const, sessionId: id },
        hostKind: "codex-app-server" as const,
        host: "hosted" as const,
        turn: "running" as const,
        provenance: "structured" as const,
        revision: 4,
        attentionIds: [],
        recentReceipts: [],
        accountId: "terra",
        parentConversationId: null,
        flowId: null,
        workflowId: null,
        cwd,
        artifactPath,
        capabilities: { steer: true, structuredAttention: true },
        activeTurnId: "turn-initial",
      }],
      attentions: [],
      recentOperations: [],
      edges: [],
      flows: [],
      workflows: [],
      tasks: [],
      deployments: [],
    }),
    operationStatus: async (operationId: string) => operationId === `spawn_message_${begun.receipt.launchId}` ? {
      receipt: {
        operationId,
        idempotencyKey: `spawn_${begun.receipt.launchId}`,
        conversationId: begun.receipt.conversationId,
        kind: "send" as const,
        status: "delivered" as const,
        at: new Date().toISOString(),
        revision: 2,
      },
      replayed: true,
    } : null,
  } as unknown as RuntimeHostClient;

  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client);

  expect(reconciled).toMatchObject({
    state: "completed",
    conversationId: begun.receipt.conversationId,
    artifactPath,
    key: { engine: "codex", sessionId: id },
    initialMessage: "delivered",
  });
  expect(registry.snapshot().conversations[begun.receipt.conversationId]?.generations).toHaveLength(1);
});

test("issue 533: matching runtime and transcript evidence preserves a claimed path-pending structured host", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `claimed-runtime-replay-${id}`);
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "work" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const key = { engine: "codex" as const, sessionId: id };
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key, artifactPath, cwd, accountId: "work", status: "idle", host: null,
    structuredHost: {
      kind: "codex-app-server", endpoint: "stdio:claimed",
      process: { pid: process.pid, startIdentity: "claimed-runtime-host" },
      eventCursor: 3, protocolVersion: "1", writerClaimEpoch: 7,
      activeTurnRef: "turn-initial", pendingAttention: [], activeFlags: [],
    },
    claimEpoch: 7, claimOwner: "claim-runtime-owner", pendingAction: "spawn",
  });
  fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "claimed runtime replay" } })}\n`);
  const client = {
    operationStatus: async (operationId: string) => operationId === `spawn_message_${begun.receipt.launchId}` ? {
      receipt: {
        operationId, idempotencyKey: `spawn_${begun.receipt.launchId}`,
        conversationId: begun.receipt.conversationId, kind: "send" as const,
        status: "delivered" as const, at: new Date().toISOString(), revision: 4,
      }, replayed: true,
    } : null,
    snapshot: async () => ({
      schemaVersion: 1, snapshotSeq: 4, retentionFloorSeq: 0,
      serverTime: new Date().toISOString(), runtime: { hostEpoch: 1, health: "ready" as const }, filesRevision: 0,
      sessions: [{
        conversationId: begun.receipt.conversationId, sessionKey: key,
        hostKind: "codex-app-server" as const, host: "hosted" as const,
        turn: "running" as const, provenance: "structured" as const, revision: 4,
        attentionIds: [], recentReceipts: [], accountId: "work", parentConversationId: null,
        flowId: null, workflowId: null, cwd, artifactPath,
        capabilities: { steer: true, structuredAttention: true }, activeTurnId: "turn-initial",
      }],
      attentions: [], recentOperations: [], edges: [], flows: [], workflows: [], tasks: [], deployments: [],
    }),
  } as unknown as RuntimeHostClient;

  const recovered = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client);

  expect(recovered).toMatchObject({ state: "completed", initialMessage: "delivered" });
  expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
    claimOwner: "claim-runtime-owner", claimEpoch: 7, pendingAction: null,
    structuredHost: {
      endpoint: "stdio:claimed",
      process: { pid: process.pid, startIdentity: "claimed-runtime-host" },
      writerClaimEpoch: 7,
    },
  });
});

test("completed replay preserves its live structured host ownership", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `completed-live-replay-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "review current diff" } })}\n`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    clientAttemptId: `completed-live-${id}`,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const key = { engine: "codex" as const, sessionId: id };
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    status: "live",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:4312",
      process: { pid: 4312, startIdentity: "4312:live" },
      eventCursor: 8,
      protocolVersion: "0.144.5",
      writerClaimEpoch: 3,
      activeTurnRef: "turn-live",
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 3,
    claimOwner: "structured-host:live-owner",
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("spawn staging failed");
  expect(registry.finalizeStructuredSpawn(begun.receipt.launchId)).toMatchObject({ kind: "settled" });
  const entryBeforeReplay = registry.snapshot().entries[`codex:${id}`];
  const client = {
    snapshot: async () => ({
      sessions: [{
        conversationId: begun.receipt.conversationId,
        sessionKey: key,
        cwd,
        artifactPath,
        hostKind: "codex-app-server" as const,
        host: "unhosted" as const,
        turn: "idle" as const,
        revision: 9,
        attentionIds: [],
        activeTurnId: null,
      }],
    }),
    operationStatus: async (operationId: string) => operationId === `spawn_message_${begun.receipt.launchId}` ? {
      receipt: {
        operationId,
        idempotencyKey: `spawn_${begun.receipt.launchId}`,
        conversationId: begun.receipt.conversationId,
        kind: "send" as const,
        status: "delivered" as const,
        at: new Date().toISOString(),
        revision: 3,
      },
      replayed: true,
    } : null,
  } as unknown as RuntimeHostClient;
  let released = 0;

  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client, {
    releaseHost: async () => { released += 1; return true; },
  });

  expect(reconciled).toMatchObject({ state: "completed", initialMessage: "delivered" });
  expect(registry.snapshot().entries[`codex:${id}`]).toEqual(entryBeforeReplay);
  expect(released).toBe(0);
});

test.each(["codex", "claude"] as const)("%s replay terminalizes a live registering spawn at the receipt timeout", async (engine) => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `registering-replay-${engine}-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const key = { engine, sessionId: id };
  const begun = beginLegacySpawnFixture(registry, {
    engine,
    cwd,
    transport: "structured",
    accountId: `${engine}-subscription`,
    clientAttemptId: `registering-${engine}-${id}`,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: `${engine}-subscription`,
    status: "unhosted",
    host: null,
    structuredHost: {
      kind: engine === "codex" ? "codex-app-server" : "claude-broker",
      endpoint: "stdio:registering",
      process: null,
      eventCursor: 0,
      protocolVersion: null,
      writerClaimEpoch: 0,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  const claimed = registry.claimStructuredHost(key, { pid: process.pid, startIdentity: `${engine}-registering` }, { allowUnhosted: true });
  if (!claimed?.claimOwner || !claimed.structuredHost) throw new Error("registering host claim was unavailable");
  registry.setStructuredHostClaimed(key, {
    ...claimed.structuredHost,
    endpoint: "stdio:registering",
    process: { pid: process.pid, startIdentity: `${engine}-registering` },
    writerClaimEpoch: claimed.claimEpoch,
  }, "starting", claimed.claimOwner, claimed.claimEpoch);
  await client.append({
    scope: { type: "session", id: begun.receipt.conversationId },
    kind: "session-status",
    payload: {
      conversationId: begun.receipt.conversationId,
      sessionKey: key,
      hostKind: engine === "codex" ? "codex-app-server" : "claude-broker",
      host: "registering",
      turn: "idle",
      provenance: "structured",
      accountId: `${engine}-subscription`,
      cwd,
      artifactPath,
      capabilities: { steer: engine === "codex", structuredAttention: true },
      activeTurnId: null,
    },
  });
  let released = 0;

  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client, {
    now: () => Date.parse(begun.receipt.createdAt) + STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS,
    releaseHost: async () => { released += 1; return true; },
  });

  expect(reconciled).toMatchObject({
    state: "failed",
    initialMessage: "failed",
    key,
    artifactPath,
    error: `structured spawn durable setup remained incomplete for ${STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS}ms`,
  });
  expect(registry.snapshot().entries[`${engine}:${id}`]).toMatchObject({
    status: "dead",
    pendingAction: null,
    claimOwner: null,
    structuredHost: null,
  });
  expect(released).toBe(1);
});

test("replay measures the delivery timeout from initial-message admission", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `admission-timing-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "codex-subscription" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const key = { engine: "codex" as const, sessionId: id };
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    status: "starting",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  const receiptCreatedAt = Date.parse(begun.receipt.createdAt);
  const messageAdmittedAt = receiptCreatedAt + INITIAL_MESSAGE_TIMEOUT_MS - 1;
  const client = {
    snapshot: async () => ({
      sessions: [{
        conversationId: begun.receipt.conversationId,
        sessionKey: key,
        cwd,
        artifactPath,
        host: "hosted" as const,
      }],
    }),
    operationStatus: async (operationId: string) => operationId === `spawn_message_${begun.receipt.launchId}` ? {
      receipt: {
        operationId,
        idempotencyKey: `spawn_${begun.receipt.launchId}`,
        conversationId: begun.receipt.conversationId,
        kind: "send" as const,
        status: "queued" as const,
        at: new Date(messageAdmittedAt).toISOString(),
        revision: 1,
      },
      replayed: true,
    } : null,
  } as unknown as RuntimeHostClient;
  let released = 0;

  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client, {
    now: () => receiptCreatedAt + INITIAL_MESSAGE_TIMEOUT_MS,
    releaseHost: async () => { released += 1; return true; },
  });

  expect(reconciled).toMatchObject({ state: "path-pending", initialMessage: "queued", error: null });
  expect(released).toBe(0);
});

test.each(["hosted", "recovering"] as const)("a matching %s session fails its queued first message at the timeout threshold", async (host) => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `${host}-queued-threshold-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "work" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const key = { engine: "codex" as const, sessionId: id };
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "work",
    status: "starting",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  const admittedAt = Date.parse(begun.receipt.createdAt);
  const client = {
    snapshot: async () => ({
      sessions: [{
        conversationId: begun.receipt.conversationId,
        sessionKey: key,
        cwd,
        artifactPath,
        host,
      }],
    }),
    operationStatus: async (operationId: string) => operationId === `spawn_message_${begun.receipt.launchId}` ? {
      receipt: {
        operationId,
        idempotencyKey: `spawn_${begun.receipt.launchId}`,
        conversationId: begun.receipt.conversationId,
        kind: "send" as const,
        status: "queued" as const,
        at: new Date(admittedAt).toISOString(),
        revision: 1,
      },
      replayed: true,
    } : null,
  } as unknown as RuntimeHostClient;
  let released = 0;

  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client, {
    now: () => admittedAt + STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS,
    releaseHost: async () => { released += 1; return true; },
    drainError: () => "runtime host request timed out",
  });

  expect(reconciled).toMatchObject({
    state: "failed",
    initialMessage: "failed",
    error: "first message never drained: runtime host request timed out",
  });
  expect(released).toBe(1);
});

test.each(["registering", "hosted", "recovering"] as const)("a healthy slow %s launch survives ordinary replay during the cold-start window", async (host) => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `${host}-cold-start-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "work" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const key = { engine: "codex" as const, sessionId: id };
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "work",
    status: "starting",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  const admittedAt = Date.parse(begun.receipt.createdAt);
  const client = {
    snapshot: async () => ({
      sessions: [{
        conversationId: begun.receipt.conversationId,
        sessionKey: key,
        cwd,
        artifactPath,
        host,
      }],
    }),
    operationStatus: async (operationId: string) => operationId === `spawn_message_${begun.receipt.launchId}` ? {
      receipt: {
        operationId,
        idempotencyKey: `spawn_${begun.receipt.launchId}`,
        conversationId: begun.receipt.conversationId,
        kind: "send" as const,
        status: "queued" as const,
        at: new Date(admittedAt).toISOString(),
        revision: 1,
      },
      replayed: true,
    } : null,
  } as unknown as RuntimeHostClient;
  let released = 0;

  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client, {
    now: () => admittedAt + 60_000,
    releaseHost: async () => { released += 1; return true; },
  });

  expect(STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS).toBeGreaterThan(60_000);
  expect(reconciled).toMatchObject({ state: "path-pending", initialMessage: "queued", error: null });
  expect(released).toBe(0);
});

test("replay terminalizes an explicit initial-message failure before the stage timeout", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `explicit-failure-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "codex-subscription" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const key = { engine: "codex" as const, sessionId: id };
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    status: "starting",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  const client = {
    snapshot: async () => ({ sessions: [] }),
    operationStatus: async (operationId: string) => operationId === `spawn_message_${begun.receipt.launchId}` ? {
      receipt: {
        operationId,
        idempotencyKey: `spawn_${begun.receipt.launchId}`,
        conversationId: begun.receipt.conversationId,
        kind: "send" as const,
        status: "failed" as const,
        reason: "provider rejected the initial prompt",
        at: begun.receipt.createdAt,
        revision: 1,
      },
      replayed: true,
    } : null,
  } as unknown as RuntimeHostClient;
  let released = 0;

  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client, {
    now: () => Date.parse(begun.receipt.createdAt) + 1,
    releaseHost: async () => { released += 1; return true; },
  });

  expect(reconciled).toMatchObject({
    state: "failed",
    initialMessage: "failed",
    error: "provider rejected the initial prompt",
  });
  expect(released).toBe(1);
});

test("p0_282 empty-host replay terminalizes at the durable startup deadline and releases its stale guard", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `empty-host-replay-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "terra",
    clientAttemptId: "p0_282_spawn_visibility_20260716_a1",
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: id },
    artifactPath,
    cwd,
    accountId: "terra",
    status: "unhosted",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  const client = {
    snapshot: async () => ({ sessions: [] }),
    operationStatus: async (operationId: string) => operationId === begun.receipt.launchId ? ({
      receipt: {
        operationId,
        idempotencyKey: operationId,
        conversationId: begun.receipt.conversationId,
        kind: "spawn" as const,
        status: "delivered" as const,
        at: begun.receipt.createdAt,
        revision: 1,
      },
      replayed: true,
    }) : null,
    effectBatch: async () => [],
  } as unknown as RuntimeHostClient;
  let released = 0;

  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client, {
    now: () => Date.parse(begun.receipt.createdAt) + STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS,
    releaseHost: async () => { released += 1; return true; },
  });

  expect(reconciled).toMatchObject({ state: "failed", initialMessage: "failed" });
  expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
    status: "dead",
    claimOwner: null,
    pendingAction: null,
  });
  expect(released).toBe(1);
});

function runtimeClient(journal: RuntimeJournal): RuntimeHostClient {
  return {
    readSession: async (identity) => journal.readSession(identity),
    snapshot: async () => journal.snapshot(),
    events: async (after) => journal.replay(after),
    waitEvents: async (after) => journal.replay(after),
    append: async (event) => journal.append(event),
    appendSessionFenced: async (event) => journal.append(event),
    operation: async (event) => journal.append(event),
    command: async (command) => journal.executeOperation(command),
    operationStatus: async (operationId) => journal.operationResult(operationId),
    retryOperation: async (operationId) => journal.retryOperation(operationId),
    producerCursor: async (producerKind, eventKeyPrefix) => journal.producerCursor(producerKind, eventKeyPrefix),
    effectBatch: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (operationId, status, details) => journal.transitionOperation(operationId, status, details),
  } as RuntimeHostClient;
}

test("a real host's empty Viewer catalog persists as a failed launch card without delivering work", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "mcp-launch-card-"));
  const engine = path.join(cwd, "engine.mjs");
  const inputs = path.join(cwd, "inputs.jsonl");
  fs.writeFileSync(engine, `
    import fs from "node:fs";
    import { createInterface } from "node:readline";
    createInterface({ input: process.stdin }).on("line", line => {
      fs.appendFileSync(${JSON.stringify(inputs)}, line + "\\n");
      const message = JSON.parse(line);
      if (typeof message.id !== "number") return;
      const result = message.method === "initialize" ? { userAgent: "fixture" }
        : message.method === "account/read" ? { account: { type: "chatgpt", planType: "pro" } }
        : message.method === "config/read" ? { config: { mcp_servers: {} } }
        : message.method === "thread/start" ? { thread: { id: "mcp-launch-card", path: null } }
        : message.method === "mcpServerStatus/list" ? { data: [{ name: "viewer", runtimeStatus: "failed", tools: {}, toolsError: "Viewer release target is missing" }], nextCursor: null }
        : { data: [] };
      console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  `);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "test-account" });
  if (begun.kind !== "created") throw new Error("fixture admission failed");
  try {
    await expect(spawnStructuredConversation({ engine: "codex", receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "mcp-launch-card", engine: "codex", transcript: path.join(cwd, "session.jsonl") },
      account: { engine: "codex", accountId: "test-account", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "Synthetic launch fixture instruction", registry, client: runtimeClient(journal),
    }, { startHost: async () => CodexAppServerHost.start({ cwd, readProtocolVersion: () => "0.162.1",
      eventStore: new FileRuntimeEventStore(path.join(cwd, "events")),
      spawnProcess: (_command, _args, options) => spawn(process.execPath, [engine], options),
    }), deliverFirst: async () => { throw new Error("work admitted without MCP verification"); } })).rejects.toThrow("Viewer MCP launch failed");
    const reopened = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
    const card = spawnResponseForReceipt(reopened.snapshot().receipts[begun.receipt.launchId]!);
    expect(card.state).toBe("failed");
    expect(card.launched).toBe(false);
    expect(card.error).toContain("Viewer release target is missing");
    expect(fs.readFileSync(inputs, "utf8")).not.toContain('"turn/start"');
  } finally { journal.close(); }
});

test.each(["stdio", "http"] as const)("the launch receipt records the Codex host's effective MCP transport: %s", transport =>
  exerciseTransportLaunch(transport));

test.each(["released", "busy", "replaced"] as const)("finalization contention preserves delivery for replay with owner %s", owner =>
  exerciseTransportLaunch("stdio", owner));

async function exerciseTransportLaunch(transport: "stdio" | "http", owner?: "released" | "busy" | "replaced") {
  const busy = owner !== undefined;
  const refuseRelease = owner === "busy" || owner === "replaced";
  const id = ["10000000", "0000", "4000", "8000", busy ? "000000000091" : transport === "http" ? "000000000092" : "000000000093"].join("-");
  const root = path.join(sandbox, `effective-transport-${id}-${owner ?? transport}`);
  fs.mkdirSync(root, { recursive: true });
  const artifactPath = path.join(root, "sessions", `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: root, transport: "structured", launchProfile: emptyLaunchProfile({ cwd: root }) });
  if (begun.kind !== "created") throw new Error("fixture admission failed");
  const host = Object.assign(new RoundTripHost("codex", artifactPath, id), { viewerMcpTransport: transport });
  await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });
  const { launchId, conversationId } = begun.receipt;
  const message = `spawn_message_${launchId}`;
  const write = registry.deliveryWriteOrBusy.bind(registry);
  let refused = false;
  const admit = registry.deliveryWrite.bind(registry);
  let releases = 0;
  if (refuseRelease) registry.deliveryWrite = async (tag, action, correlate) => {
    if (refused && tag.label === "spawn.admission.release") {
      releases++;
      return { acquired: false };
    }
    return admit(tag, action, correlate);
  };
  if (busy) registry.deliveryWriteOrBusy = async (tag, action) => {
    if (tag.label === "registry.finalizeStructuredSpawn") {
      expect(journal.operationResult(message)?.receipt).toMatchObject({ status: "delivered", conversationId });
      refused = true;
      throw new RegistryWriterBusyError(tag.label, "inventory.reconcile");
    }
    return write(tag, action);
  };
  try {
    const response = await spawnStructuredConversation({ engine: "codex", receipt: begun.receipt,
      spec: { command: "codex", cwd: root, engine: "codex", windowName: "transport" },
      account: { engine: "codex", accountId: "fixture-account", kind: "legacy", home: root, transcriptRoot: path.join(root, "sessions"), env: { NODE_ENV: "test" } },
      registry, client, prompt: "Fixture turn",
    }, {
      startHost: async () => host,
      bindHost: async (target, key, running, owner, epoch) => {
        const state = await running.health();
        target.setStructuredHostClaimed(key, { kind: "codex-app-server", endpoint: state.endpoint,
          process: { pid: process.pid, startIdentity: "test-process" }, eventCursor: state.eventCursor, protocolVersion: state.protocolVersion,
          writerClaimEpoch: epoch, activeTurnRef: state.activeTurnRef, pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
        }, "idle", owner, epoch);
        return () => {};
      },
      processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
    });
    if (busy) {
      expect(refused).toBe(true);
      expect(response).toMatchObject({ launchId, conversationId, retrySafe: false, state: "path-pending" });
      expect(host.releaseCount).toBe(0);
      expect(journal.operationResult(launchId)?.receipt.status).toBe("delivered");
      registry.deliveryWriteOrBusy = write;
      const pending = registry.spawnReceipt(launchId)!;
      const recovery = stagedLaunchRecovery(pending)!;
      expect(recovery.phase).toBe("delivered");
      if (refuseRelease) {
        expect(releases).toBe(1);
        expect(pending.admissionOwner).toEqual(begun.receipt.admissionOwner);
        const held = await reconcileStructuredSpawnReplay(launchId, registry, client, { now: () => recovery.nextTryAt });
        expect(held.state).toBe("path-pending");
        expect(stagedLaunchRecovery(held)).toEqual(recovery);
        expect(releases).toBe(2);
        registry.deliveryWrite = admit;
        if (owner === "replaced") {
          const replacement = { ...begun.receipt.admissionOwner!, startIdentity: null };
          registry.deliveryWrite = async (tag, action, correlate) => {
            if (tag.label === "spawn.admission.release") {
              const before = registry.snapshot();
              const after = structuredClone(before);
              after.receipts[launchId]!.admissionOwner = replacement;
              registry.restoreSnapshot(before, after);
            }
            return admit(tag, action, correlate);
          };
          const blocked = await reconcileStructuredSpawnReplay(launchId, registry, client, { now: () => recovery.nextTryAt });
          expect(blocked).toMatchObject({ state: "path-pending", admissionOwner: replacement });
          expect(stagedLaunchRecovery(blocked)).toEqual(recovery);
          expect(host.sent.map(row => row.id)).toEqual([message]);
          expect(host.releaseCount).toBe(0);
          registry.deliveryWrite = admit;
          expect(registry.releaseStructuredSpawnAdmissionOwner(launchId, replacement).released).toBe(true);
        }
      }
      const replay = await reconcileStructuredSpawnReplay(launchId, registry, client, { now: () => recovery.nextTryAt });
      expect(replay).toMatchObject({ state: "completed", conversationId, artifactPath, key: { engine: "codex", sessionId: id } });
      expect(replay.admissionOwner).toBeNull();
      expect(host.sent.map(row => row.id)).toEqual([message]);
      expect(host.releaseCount).toBe(0);
    }
    expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "completed", viewerMcpTransport: transport });
  } finally { await host.release(); journal.close(); }
}

test.each([false, true])("structured Claude symlink materialization with precomputed transcript=%s", async (precomputed) => {
  const id = crypto.randomUUID();
  const directory = path.join(sandbox, `symlink-${id}`);
  const real = path.join(directory, "disk", "repository-pipeline");
  const link = path.join(directory, "Projects");
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(path.dirname(real), link, "junction");
  const cwd = path.join(link, "repository-pipeline");
  const home = path.join(directory, "home", ".claude");
  const projects = path.join(home, "projects");
  // Independent of Delegatus's predictor: the host writes at its physical cwd.
  const artifactPath = path.join(projects, fs.realpathSync.native(cwd).replace(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const begun = beginLegacySpawnFixture(registry, {
    engine: "claude", cwd, transport: "structured", accountId: "account-a",
    launchProfile: emptyLaunchProfile({ cwd }),
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const host = new RoundTripHost("claude", artifactPath, id);
  await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });
  try {
    const response = await spawnStructuredConversation({
      engine: "claude", receipt: begun.receipt,
      spec: { command: "claude", cwd, engine: "claude", windowName: "symlink",
        ...(precomputed ? { transcript: claudeTranscriptPath(cwd, id, projects) } : {}) },
      account: { engine: "claude", accountId: "account-a", kind: "managed", home, transcriptRoot: projects, env: { NODE_ENV: "test" } },
      "prompt": "materialize through the symlink", registry, client,
    }, {
      startHost: async () => host,
      bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(key, {
          kind: "claude-broker", endpoint: state.endpoint,
          process: { pid: process.pid, startIdentity: "test-process" },
          eventCursor: state.eventCursor, protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch, activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
      durableSetupTimeoutMs: 2_000,
    });
    expect(response).toMatchObject({ launched: true, state: "settled", initialMessage: "delivered", path: artifactPath });
    expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "completed", artifactPath });
  } finally {
    await host.release();
    journal.close();
  }
});

test.each(["off", "sqlite"] as const)("the next send recovers an idle host with a dead writer, dead engine and retained scope exactly once (%s)", async (sqliteMode) => {
  const id = ["10000000", "0000", "4000", "8000", "000000000001"].join("-");
  const cwd = path.join(sandbox, `${id}-${sqliteMode}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const filename = path.join(cwd, "registry.json");
  let registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd });
  const account: AccountContext = { engine: "claude", accountId: "account-a", kind: "managed",
    home: path.join(cwd, "account"), transcriptRoot: cwd, env: { NODE_ENV: "test" } };
  const children = [Bun.spawn(["sleep", "300"]), Bun.spawn(["sleep", "300"]), Bun.spawn(["sleep", "300"])];
  const [writer, engine, successor] = children.map(child => captureProcessIdentity(child.pid));
  const predecessor = new RoundTripHost("claude", artifactPath, id);
  const host = new RoundTripHost("claude", artifactPath, id);
  const predecessorHealth = predecessor.health.bind(predecessor);
  const successorHealth = host.health.bind(host);
  Object.assign(predecessor, { health: async (): Promise<HostState> => ({ ...await predecessorHealth(),
    pid: engine.pid, processStartIdentity: engine.startIdentity,
    scope: { unit: "delegatus-agent-deploy-stale-host.scope", bootEpoch: engine.bootEpoch! } }) });
  Object.assign(host, { health: async (): Promise<HostState> => ({ ...await successorHealth(),
    pid: successor.pid, processStartIdentity: successor.startIdentity }) });
  try {
    for (const identity of [writer, engine, successor]) {
      expect(identity.startIdentity).toBeTruthy();
      expect(identity.bootEpoch).toBeTruthy();
    }
    const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, transport: "structured",
      accountId: account.accountId, launchProfile });
    if (begun.kind !== "created") throw new Error("spawn receipt unavailable");
    const response = await spawnStructuredConversation({ engine: "claude", receipt: begun.receipt,
      spec: { command: "claude", cwd, engine: "claude", windowName: id, transcript: artifactPath, launchProfile },
      account, prompt: "", registry, client }, {
      startHost: async () => predecessor, processIdentity: () => writer,
      publishHost: async () => async () => {},
    });
    expect(response.state).toBe("settled");
    const health = () => agentLivenessSnapshot({ conversationId: response.conversationId!, transcriptPath: artifactPath }, {
      ...productionLivenessSources(), now: () => Date.parse("2030-01-01T00:00:00Z"),
      registrySnapshot: () => registry.readOnlySnapshot(),
      registrySnapshotForConversation: () => registry.readOnlySnapshot(), prepareRegistrySnapshot: undefined,
      describeTranscript: async () => ({ path: artifactPath, project: "repo-fixture", title: "Recovery fixture",
        engine: "claude", mtimeMs: fs.statSync(artifactPath).mtimeMs, conversationId: response.conversationId!,
        activity: null, activityReason: null }),
      pipelines: () => [], flows: () => [],
    });
    expect((await health()).conversations[0]?.host.state).toBe("alive");
    expect(await conversationDeliverabilityFromRecord(registry.readOnlySnapshot(), { conversationId: response.conversationId }))
      .toMatchObject({ deliverable: true, resumeRequired: false });
    const liveEntry = registry.readOnlySnapshot().entries[`claude:${id}`]!;
    registry.upsert({ ...liveEntry, status: "starting", pendingAction: "spawn" });
    expect(await conversationDeliverabilityFromRecord(registry.readOnlySnapshot(), { conversationId: response.conversationId }))
      .toMatchObject({ deliverable: false, condition: "synchronizing", resumeRequired: false });
    registry.upsert(liveEntry);
    for (const child of children.slice(0, 2)) { child.kill("SIGTERM"); await child.exited; }
    // Reopen the durable output of the real spawn, with no exit projection from the lost Viewer.
    registry.close();
    registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
    const key = { engine: "claude" as const, sessionId: id };
    await client.append({ scope: { type: "session", id: response.conversationId! }, kind: "session-status",
      payload: { conversationId: response.conversationId, sessionKey: key, hostKind: "claude-broker",
        host: "dead", turn: "idle", provenance: "structured", artifactPath, cwd,
        capabilities: { steer: true, structuredAttention: true } } });
    expect(registry.readOnlySnapshot().entries[`claude:${id}`]).toMatchObject({
      status: "idle", pendingAction: null, claimEpoch: 1,
      structuredHost: { process: engine, scope: { unit: "delegatus-agent-deploy-stale-host.scope" } },
    });
    const staleEntry = registry.readOnlySnapshot().entries[`claude:${id}`]!;
    const staleMarkers = [
      { status: "idle", pendingAction: "spawn" },
      { status: "idle", pendingAction: "resume" },
      { status: "idle", pendingAction: "handoff" },
      { status: "starting", pendingAction: null },
      { status: "handoff", pendingAction: null },
    ] as const;
    for (const marker of staleMarkers) {
      const markerSnapshot = structuredClone(registry.readOnlySnapshot());
      const markerEntry = markerSnapshot.entries[`claude:${id}`]!;
      markerEntry.status = marker.status;
      markerEntry.pendingAction = marker.pendingAction;
      expect(await conversationDeliverabilityFromRecord(markerSnapshot, { conversationId: response.conversationId }))
        .toMatchObject({ deliverable: false, condition: "reclaimed", resumeRequired: true });
    }
    const uncertainSnapshot = structuredClone(registry.readOnlySnapshot());
    const uncertainEntry = uncertainSnapshot.entries[`claude:${id}`]!;
    uncertainEntry.status = "starting";
    uncertainEntry.pendingAction = "spawn";
    uncertainEntry.claimOwner = null;
    uncertainEntry.structuredHost!.process = null;
    delete uncertainEntry.structuredHost!.scope;
    expect(await conversationDeliverabilityFromRecord(uncertainSnapshot, { conversationId: response.conversationId }))
      .toMatchObject({ deliverable: false, condition: "synchronizing", resumeRequired: false });
    registry.upsert({ ...staleEntry, status: "idle", pendingAction: null });
    const staleHealth = await health();
    const staleDelivery = await conversationDeliverabilityFromRecord(registry.readOnlySnapshot(), { conversationId: response.conversationId });
    await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });
    let starts = 0;
    const request = { path: artifactPath, conversationId: response.conversationId,
      clientMessageId: "deploy-recovery-message", operationId: "deploy-recovery-operation",
      text: "continue after deploy", hasImages: false };
    let resumeAdmissionDelivery: Awaited<ReturnType<typeof conversationDeliverabilityFromRecord>> | null = null;
    let unverifiableAdmissionDelivery: Awaited<ReturnType<typeof conversationDeliverabilityFromRecord>> | null = null;
    const resumeAdmissionEvidence: { hostState: string | null } = { hostState: null };
    const dependencies = { enabled: () => true, registry: () => registry, client: () => client,
      recover: (input: Parameters<typeof recoverDeadStructuredConversation>[0]) => recoverDeadStructuredConversation(input, {
        registry, client, transportAvailable: () => true, resolveAccount: () => account, park: () => null,
        spawn: async (input) => {
          const activeSnapshot = registry.readOnlySnapshot();
          resumeAdmissionDelivery = await conversationDeliverabilityFromRecord(activeSnapshot, { conversationId: response.conversationId });
          const unverifiableSnapshot = structuredClone(activeSnapshot);
          const resumeReceipt = Object.values(unverifiableSnapshot.receipts).find(receipt =>
            receipt.purpose === "resume-successor" && receipt.conversationId === response.conversationId);
          if (!resumeReceipt?.admissionOwner) throw new Error("resume admission owner was not recorded");
          resumeReceipt.admissionOwner.startIdentity = null;
          unverifiableAdmissionDelivery = await conversationDeliverabilityFromRecord(unverifiableSnapshot, { conversationId: response.conversationId });
          resumeAdmissionEvidence.hostState = (await health()).conversations[0]?.host.state ?? null;
          return spawnStructuredConversation(input, { startHost: async () => { starts += 1; return host; },
            orphanStop: { scopeLoadState: async () => "not-found" } });
        },
      }), kick: () => {} } satisfies NonNullable<Parameters<typeof enqueueStructuredMessage>[1]>;
    const delivered = await enqueueStructuredMessage(request, dependencies);
    expect(delivered).toMatchObject({ ok: true, structured: true, spawned: true });
    expect(resumeAdmissionDelivery).toMatchObject({ deliverable: false, condition: "synchronizing", resumeRequired: false });
    expect(unverifiableAdmissionDelivery).toMatchObject({ deliverable: false, condition: "synchronizing", resumeRequired: false });
    expect(resumeAdmissionEvidence.hostState).toBe("alive");
    expect(staleHealth.conversations[0]?.host.state).toBe("gone");
    expect(staleDelivery).toMatchObject({ deliverable: false, condition: "reclaimed", resumeRequired: true, processRecorded: true });
    await kickStructuredDeliveryQueue();
    await waitFor(() => host.sent.length === 1);
    await enqueueStructuredMessage(request, dependencies);
    await kickStructuredDeliveryQueue();
    expect(starts).toBe(1);
    expect(host.sent.map(message => ({ id: message.id, text: message.text })))
      .toEqual([{ id: request.operationId, text: request.text }]);
    expect((await client.operationStatus(request.operationId))?.receipt.status).toBe("delivered");
    expect(registry.readOnlySnapshot().entries[`claude:${id}`]).toMatchObject({ claimEpoch: 2,
      structuredHost: { process: successor, writerClaimEpoch: 2 } });
    expect(registry.readOnlySnapshot().entries[`claude:${id}`]?.structuredHost?.scope).toBeUndefined();
    expect((await health()).conversations[0]?.host.state).toBe("alive");
    expect(await conversationDeliverabilityFromRecord(registry.readOnlySnapshot(), { conversationId: response.conversationId }))
      .toMatchObject({ deliverable: true, resumeRequired: false });
    expect(registry.ownsStructuredHostClaim(key, registry.readOnlySnapshot().entries[`claude:${id}`]!.claimOwner!, 2)).toBeTrue();
  } finally {
    try {
      await bindStructuredDeliveryQueue([]);
      await predecessor.release();
      await host.release();
    } finally {
      for (const child of children) { if (child.exitCode === null) child.kill("SIGKILL"); await child.exited; }
      journal.close();
      registry.close();
    }
  }
});

test.each(["off", "sqlite"] as const)("an open launch receipt keeps dead-host delivery synchronizing while its admission owner lives (%s)", async (sqliteMode) => {
  const id = `11000000-0000-4000-8000-00000000000${sqliteMode === "off" ? "1" : "2"}`;
  const cwd = path.join(sandbox, `live-launch-admission-${sqliteMode}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode });
  const child = Bun.spawn(["sleep", "300"]);
  try {
    const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured",
      accountId: "account-a", launchProfile: emptyLaunchProfile({ cwd }) });
    if (begun.kind !== "created") throw new Error("launch receipt unavailable");
    const key = { engine: "codex" as const, sessionId: id };
    const initial = registry.stageStructuredSpawn(begun.receipt.launchId, {
      key, artifactPath, cwd, accountId: "account-a", launchProfile: emptyLaunchProfile({ cwd }),
      status: "unhosted", host: null,
      structuredHost: { kind: "codex-app-server", endpoint: "stdio:launch-admission", process: null,
        eventCursor: 0, protocolVersion: "v2", writerClaimEpoch: 0, activeTurnRef: null,
        pendingAttention: [], activeFlags: [] },
      claimEpoch: 0, claimOwner: null, pendingAction: "spawn",
    });
    expect(initial.kind).toBe("settled");
    const claimed = registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true });
    if (!claimed?.claimOwner || !claimed.structuredHost) throw new Error("launch writer claim unavailable");
    const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
      ...claimed,
      artifactPath,
      status: "starting",
      structuredHost: { ...claimed.structuredHost, process: captureProcessIdentity(child.pid!), endpoint: "stdio:launch-admission" },
      pendingAction: "spawn",
    });
    expect(staged.kind).toBe("settled");
    child.kill("SIGTERM");
    await child.exited;
    expect(registry.releaseStructuredHostClaim(key, claimed.claimOwner, claimed.claimEpoch)).toBe(true);
    expect(Object.values(registry.readOnlySnapshot().receipts).find(receipt => receipt.launchId === begun.receipt.launchId))
      .toMatchObject({ purpose: "launch", state: "path-pending", admissionOwner: { pid: process.pid } });
    expect(await conversationDeliverabilityFromRecord(registry.readOnlySnapshot(), { conversationId: begun.receipt.conversationId }))
      .toMatchObject({ deliverable: false, condition: "synchronizing", resumeRequired: false, processRecorded: true });
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    registry.close();
  }
});

class RoundTripHost implements SpawnedStructuredHost {
  readonly sent: QueueEntry[] = [];
  readonly answers: Array<{ id: string; value: unknown }> = [];
  readonly interrupts: string[] = [];
  readonly identity: { threadId: string; path: string } | { sessionId: string };
  private readonly listeners = new Set<(state: HostState) => void>();
  private lifetimeResource: AsyncResource | null = null;
  private persistenceFlush: (() => Promise<void>) | null = null;
  private writerFence: (() => boolean) | null = null;
  lastNotification: Promise<void> = Promise.resolve();
  private readonly events: RuntimeEvent[] = [];
  private readonly waiters = new Set<() => void>();
  private cursor = 0;
  private status: HostState["status"] = "idle";
  private activeTurnRef: string | null = null;
  private pendingAttention: string[] = [];
  private released = false;
  private readonly materializeTranscriptOnHealth: boolean;
  private readonly materializationFailure: string | null;
  releaseCount = 0;

  constructor(
    readonly engine: "codex" | "claude",
    readonly artifactPath: string,
    sessionId: string,
    options: { materializeTranscript?: boolean; materializationFailure?: string } = {},
  ) {
    this.identity = engine === "codex" ? { threadId: sessionId, path: artifactPath } : { sessionId };
    this.materializeTranscriptOnHealth = options.materializeTranscript !== false;
    this.materializationFailure = options.materializationFailure ?? null;
  }

  async sessionMaterializationEvidence(_clientMessageId: string): Promise<
    | { state: "materialized" }
    | { state: "absent"; reason: string }
    | { state: "unavailable"; reason: string }
    | { state: "failed"; reason: string }
  > {
    return this.materializationFailure
      ? { state: "failed", reason: this.materializationFailure }
      : { state: "materialized" };
  }

  private materializeTranscript(): void {
    if (!this.materializeTranscriptOnHealth) return;
    const transcriptHasContent = (() => {
      try { return fs.statSync(this.artifactPath).size > 0; }
      catch { return false; }
    })();
    if (transcriptHasContent) return;
    const sessionId = this.engine === "codex"
      ? (this.identity as { threadId: string }).threadId
      : (this.identity as { sessionId: string }).sessionId;
    const record = this.engine === "codex"
      ? { type: "session_meta", payload: { id: sessionId } }
      : { type: "user", message: { role: "user", content: "fixture prompt" } };
    fs.mkdirSync(path.dirname(this.artifactPath), { recursive: true });
    fs.writeFileSync(this.artifactPath, `${JSON.stringify(record)}\n`);
  }

  setWriterFence(fence: () => boolean): void {
    this.writerFence = fence;
  }

  setPersistenceFlush(flush: () => Promise<void>): void {
    this.persistenceFlush = flush;
  }

  setTerminationCapture(_listener: ((root: number, tree: readonly ProcessIdentity[]) => boolean | Promise<boolean>) | null): void {}

  setLifetimeResource(resource: AsyncResource): void {
    this.lifetimeResource = resource;
  }

  runInLifetimeScope<T>(work: () => T): T {
    return this.lifetimeResource ? this.lifetimeResource.runInAsyncScope(work) : work();
  }

  async flushPersistence(): Promise<void> {
    if (!this.persistenceFlush) throw new Error("host persistence flush was not bound");
    await this.runInLifetimeScope(this.persistenceFlush);
  }

  writerClaimIsCurrent(): boolean {
    return this.runInLifetimeScope(() => this.writerFence?.() ?? false);
  }

  onStateChange(listener: (state: HostState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  attach(afterSeq: number): AsyncIterable<RuntimeEvent> {
    const isReleased = () => this.released;
    const eventAfter = (cursor: number) => this.events.find((candidate) => candidate.seq > cursor);
    const waitForEvent = () => new Promise<void>((resolve) => this.waiters.add(resolve));
    return {
      async *[Symbol.asyncIterator]() {
        let cursor = afterSeq;
        while (!isReleased()) {
          const event = eventAfter(cursor);
          if (event) {
            cursor = event.seq;
            yield event;
            continue;
          }
          await waitForEvent();
        }
      },
    };
  }

  async send(entry: QueueEntry): Promise<DeliveryReceipt> {
    this.sent.push({ ...entry });
    const turnId = `turn-${this.sent.length}`;
    this.status = "active";
    this.activeTurnRef = turnId;
    this.emit({ kind: "turn-started", turnId });
    this.notify();
    return { outcome: "turn-started", turnId };
  }

  finishTurn(): void {
    const turnId = this.activeTurnRef;
    if (!turnId) return;
    this.status = "idle";
    this.activeTurnRef = null;
    this.emit({ kind: "turn-ended", turnId, status: "completed" });
    this.notify();
  }

  ask(attentionId: string): void {
    this.status = "attention";
    this.pendingAttention = [attentionId];
    this.emit({
      kind: "attention",
      id: attentionId,
      method: this.engine === "codex" ? "item/tool/requestUserInput" : "control_request",
      attention: this.engine === "codex"
        ? { turnId: this.activeTurnRef, questions: [{ id: "scope", header: "Scope", question: "Continue?", options: [{ label: "Yes" }] }] }
        : { tool_name: "AskUserQuestion", input: { questions: [{ header: "Scope", question: "Continue?", options: [{ label: "Yes" }] }] } },
    });
    this.notify();
  }

  async answer(attentionRef: string, value: unknown): Promise<void> {
    this.answers.push({ id: attentionRef, value });
    this.pendingAttention = [];
    this.status = this.activeTurnRef ? "active" : "idle";
    this.emit({ kind: "attention-resolved", id: attentionRef, resolution: "answered" });
    this.notify();
  }

  async interrupt(turnRef: string): Promise<void> {
    this.interrupts.push(turnRef);
    this.activeTurnRef = null;
    this.status = "idle";
    this.emit({ kind: "turn-ended", turnId: turnRef, status: "interrupted" });
    this.notify();
  }

  async health(): Promise<HostState> {
    this.materializeTranscript();
    return {
      status: this.status,
      sessionKey: this.engine === "codex" ? (this.identity as { threadId: string }).threadId : (this.identity as { sessionId: string }).sessionId,
      endpoint: "fake:stdio",
      pid: process.pid,
      processStartIdentity: "test-process",
      eventCursor: this.cursor,
      protocolVersion: "fake-v1",
      activeTurnRef: this.activeTurnRef,
      pendingAttention: [...this.pendingAttention],
      activeFlags: [],
      account: { type: this.engine === "codex" ? "chatgpt" : "claude.ai", planType: "subscription" },
    };
  }

  async release(): Promise<void> {
    this.releaseCount += 1;
    this.released = true;
    this.status = "unhosted";
    this.activeTurnRef = null;
    this.pendingAttention = [];
    this.emit({ kind: "session-status", status: "unhosted" });
    const state = await this.health();
    for (const listener of this.listeners) this.runInLifetimeScope(() => listener(state));
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  private emit(event: UnsequencedEvent): void {
    this.cursor += 1;
    this.events.push({ ...event, seq: this.cursor } as RuntimeEvent);
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  private notify(): void {
    this.lastNotification = this.health().then((state) => {
      for (const listener of this.listeners) this.runInLifetimeScope(() => listener(state));
    });
  }
}

test.skipIf(process.platform !== "linux").each(["stalled", "late transcript", "late receipt"] as const)(
  "explicit Claude stall resume fences the recorded process before replacement (%s)", async control => {
    const cwd = path.join(sandbox, `claude-api-resume-${control}`);
    fs.mkdirSync(cwd);
    const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const sessionId = uuid(control === "late receipt" ? 338 : 337);
    const key = { engine: "claude" as const, sessionId };
    const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
    const child = Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    ownedFixtureCleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await child.exited;
    });
    const predecessor = captureProcessIdentity(child.pid);
    const owner = captureProcessIdentity(process.pid);
    let opened = Date.now() + 1_000;
    const now = () => opened + DEFAULT_STALL_AFTER_MS;
    const apiRequest = () => ({ type: "api-request", id: "fixture-open-api", timestamp: new Date(opened).toISOString() });
    fs.writeFileSync(artifactPath, JSON.stringify(apiRequest()) + "\n");
    const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeClient(journal);
    const accountId = "fixture-claude";
    const conversation = registry.ensureConversation("claude", artifactPath, accountId);
    const broker = new class extends RoundTripHost {
      override async health(): Promise<HostState> {
        return { ...await super.health(), status: "active", activeTurnRef: "fixture-incumbent",
          pid: predecessor.pid, processStartIdentity: predecessor.startIdentity };
      }
      agentStateMemory() {
        return { activeTurnRef: "fixture-incumbent", eventCursor: 0, pendingAttention: [] };
      }
    }("claude", artifactPath, sessionId);
    const claimOwner = `structured-host:${JSON.stringify(owner)}`;
    registry.upsert({ key, artifactPath, cwd, accountId, launchProfile: emptyLaunchProfile({ cwd }),
      claimOwner, claimEpoch: 1, status: "live", pendingAction: null, host: null,
      structuredHost: { kind: "claude-broker", endpoint: "fake:stdio", process: predecessor,
        eventCursor: 0, writerClaimEpoch: 1, protocolVersion: null, activeTurnRef: "fixture-incumbent",
        pendingAttention: [], activeFlags: [] },
    });
    const capture = registry.captureStructuredTerminationSurvivors.bind(registry);
    const write = spyOn(registry, "captureStructuredTerminationSurvivors").mockImplementation((...args) => {
      const receipt = capture(...args);
      if (receipt && control === "late transcript") fs.appendFileSync(artifactPath, JSON.stringify({
        type: "assistant", timestamp: new Date(now()).toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: "Fixture late response." }] },
      }) + "\n");
      return receipt;
    });
    const ledger = new FileClaudeDeliveryLedger();
    const inputUuid = uuid(339);
    const native: ClaudeNativeInput = { sessionId, process: { pid: child.pid, startIdentity: predecessor.startIdentity! },
      writerId: uuid(340), inputUuid, version: 1, intent: "may-have-written" };
    const admit = registry.deliveryWriteOrBusy.bind(registry);
    let terminalWritten = false;
    const admission = spyOn(registry, "deliveryWriteOrBusy").mockImplementation(async (correlation, action) => {
      const result = await admit(correlation, action);
      if (control === "late receipt" && correlation.label === "claude-api-stall-recovery" && result === true && !terminalWritten) {
        expect(await ledger.confirmNativeResult(sessionId, { ...native, turnId: "fixture-incumbent", status: "completed",
          resultUuid: uuid(341), inputUuids: [inputUuid] })).toBe("accepted");
        terminalWritten = true;
      }
      return result;
    });
    let launches = 0;
    try {
      if (control === "late receipt") {
        const text = "Fixture prompt.";
        await ledger.recordNativeIntent(sessionId, { id: "fixture-incumbent", text }, "turn-started", native);
        opened = Date.now() + 1_000;
        fs.writeFileSync(artifactPath, [
          { type: "user", sessionId, uuid: inputUuid, timestamp: new Date(opened - 500).toISOString(), message: { role: "user", content: text } },
          apiRequest(),
        ].map(row => JSON.stringify(row)).join("\n") + "\n");
      }
      await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });
      await publishStructuredDeliveryHost({ key, host: broker });
      const result = await dispatchStructuredControl({
        path: artifactPath, conversationId: conversation.id, action: "resume", operationId: "fixture-claude-resume",
      }, {
        registry, client, enabled: () => true, now, kick: () => {}, onResumed: () => {},
        recover: (request, dependencies) => recoverDeadStructuredConversation(request, {
          ...dependencies, client, transportAvailable: () => true, park: () => null,
          resolveAccount: () => ({ engine: "claude", accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
          requestDeliveryDrain: () => {},
          spawn: async input => {
            launches++;
            expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
            expect(input.receipt.conversationId).toBe(conversation.id);
            expect(input.receipt.purpose).toBe("resume-successor");
            return { ...spawnResponseForReceipt(input.receipt, null), path: artifactPath, state: "settled" };
          },
        }),
      });
      if (control !== "stalled") {
        if (control === "late transcript") expect(result).toMatchObject({ status: 503 });
        else {
          expect(terminalWritten).toBeTrue();
          expect(result).toMatchObject({ status: 200, body: { target: conversation.id, outcome: "resumed", spawned: false } });
        }
        expect(child.exitCode).toBeNull();
        expect(child.signalCode).toBeNull();
        expect(registry.hostEntry(key)?.structuredTerminationSurvivors ?? []).toEqual([]);
      } else {
        expect(result).toMatchObject({ status: 200, body: { target: conversation.id, outcome: "resumed", spawned: true } });
      }
      expect(write).toHaveBeenCalled();
      expect(launches).toBe(control === "stalled" ? 1 : 0);
    } finally {
      admission.mockRestore();
      write.mockRestore();
      await releaseStructuredDeliveryHost(key, broker);
      await bindStructuredDeliveryQueue([], { client: null });
      journal.close();
      registry.close();
    }
  }, 30_000);

test.each(["codex", "claude"] as const)("%s stale-live recovery converges registry and runtime on one durable conversation", async (engine) => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `stale-live-recovery-${engine}-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const accountId = `${engine}-subscription`;
  const conversation = registry.ensureConversation(engine, artifactPath, accountId);
  const key = { engine, sessionId } as const;
  const staleProcess = { pid: 2_000_000_000, startIdentity: `${engine}-stale-start` };
  const launchProfile = emptyLaunchProfile({ cwd, readOnly: false });
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId,
    launchProfile,
    status: "live",
    host: null,
    structuredHost: {
      kind: engine === "codex" ? "codex-app-server" : "claude-broker",
      endpoint: "stdio:stale",
      process: staleProcess,
      eventCursor: 7,
      protocolVersion: "v2",
      writerClaimEpoch: 4,
      activeTurnRef: `${engine}-stale-turn`,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: `structured-host:${JSON.stringify(staleProcess)}`,
    pendingAction: null,
  });
  await client.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    producer: {
      kind: engine === "codex" ? "codex-app-server" : "claude-broker",
      eventKey: `${engine}-stale-unhosted`,
    },
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: engine === "codex" ? "codex-app-server" : "claude-broker",
      host: "unhosted",
      turn: "idle",
      provenance: "derived",
      accountId,
      cwd,
      artifactPath,
      capabilities: { steer: engine === "codex", structuredAttention: true },
      activeTurnId: null,
    },
  });
  const host = new RoundTripHost(engine, artifactPath, sessionId);
  const owner = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
  let drainRequests = 0;

  const recovered = await recoverDeadStructuredConversation({
    path: artifactPath,
    conversationId: conversation.id,
  }, {
    registry,
    client,
    transportAvailable: () => true,
    resolveAccount: () => ({
      engine,
      accountId,
      kind: "managed",
      home: cwd,
      transcriptRoot: cwd,
      env: { NODE_ENV: "test" },
    }),
    spawn: (input) => spawnStructuredConversation(input, {
      startHost: async () => host,
      bindHost: async (targetRegistry, targetKey, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(targetKey, {
          kind: engine === "codex" ? "codex-app-server" : "claude-broker",
          endpoint: state.endpoint,
          process: owner,
          eventCursor: state.eventCursor,
          protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch,
          activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention,
          activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      publishHost: async (targetKey, runningHost) => {
        await bindStructuredDeliveryQueue([{ key: targetKey, host: runningHost }], { registry, client });
        return async () => {};
      },
      processIdentity: () => owner,
    }),
    processIdentity: () => owner,
    requestDeliveryDrain: () => { drainRequests += 1; },
  });

  expect(recovered).toMatchObject({
    conversationId: conversation.id,
    path: artifactPath,
    spawned: true,
  });
  expect(registry.conversation(conversation.id)).toMatchObject({
    id: conversation.id,
    generations: [expect.objectContaining({ id: sessionId, path: artifactPath })],
  });
  expect(registry.snapshot().entries[`${engine}:${sessionId}`]).toMatchObject({
    status: "idle",
    // The setup claim advances the stale writer's epoch 4 before host startup.
    claimEpoch: 5,
    pendingAction: null,
    structuredHost: {
      process: owner,
      activeTurnRef: null,
      writerClaimEpoch: 5,
    },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    conversationId: conversation.id,
    sessionKey: key,
    host: "hosted",
    turn: "idle",
  });
  expect(drainRequests).toBe(1);
  expect(host.sent).toEqual([]);
});

/* #925 kept a released row with a live recorded process from wedging every
   resume. Since #2790 the resume first stops that process by its recorded
   identity, so the successor never runs beside it. */
test("a resume successor stops the live process a released row still records, then claims the row", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `released-live-successor-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  const released = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const releasedExit = new Promise<void>((resolve) => { released.once("exit", () => resolve()); });
  let releasedProcess = captureProcessIdentity(released.pid!);
  for (let attempt = 0; attempt < 100 && !releasedProcess.startIdentity; attempt += 1) {
    await Bun.sleep(2);
    releasedProcess = captureProcessIdentity(released.pid!);
  }
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "unhosted",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: releasedProcess,
      eventCursor: 531,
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
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const successor = new RoundTripHost("codex", artifactPath, sessionId);
  const successorProcess = { pid: process.pid, startIdentity: "successor-owner" };

  try {
    await expect(spawnStructuredConversation({
      engine: "codex",
      receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
      account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "",
      registry,
      client,
    }, {
      startHost: async () => successor,
      bindHost: async (targetRegistry, targetKey, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        const persisted = targetRegistry.setStructuredHostClaimed(targetKey, {
          kind: "codex-app-server",
          endpoint: state.endpoint,
          process: successorProcess,
          eventCursor: state.eventCursor,
          protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch,
          activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention,
          activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        if (!persisted) throw new Error("successor host persistence failed");
        return () => {};
      },
      publishHost: async () => async () => {},
      processIdentity: () => successorProcess,
    })).resolves.toMatchObject({ launched: true, state: "settled", path: artifactPath });

    expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
      status: "idle",
      claimEpoch: 5,
      structuredHost: { process: successorProcess, eventCursor: 0, writerClaimEpoch: 5 },
    });
    expect(procBackend.processIdentity(releasedProcess.pid)).not.toBe(releasedProcess.startIdentity);
  } finally {
    journal.close();
    try { released.kill("SIGKILL"); } catch { /* already exited */ }
    await Promise.race([releasedExit, Bun.sleep(2_000)]);
  }
});

class UnreapableRoundTripHost extends RoundTripHost {
  override async release(): Promise<void> {
    this.releaseCount += 1;
    throw new Error("Codex app-server child could not be reaped");
  }
}

class LateReapingRoundTripHost extends RoundTripHost {
  private readonly lateReapListeners = new Set<(state: HostState) => void>();
  private reaped = false;

  override onStateChange(listener: (state: HostState) => void): () => void {
    this.lateReapListeners.add(listener);
    return () => this.lateReapListeners.delete(listener);
  }

  override async health(): Promise<HostState> {
    const state = await super.health();
    return {
      ...state,
      status: this.reaped ? "unhosted" : "idle",
      endpoint: this.reaped ? "stdio:released" : state.endpoint,
      pid: this.reaped ? null : state.pid,
      processStartIdentity: this.reaped ? null : state.processStartIdentity,
      eventCursor: 942,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    };
  }

  override async release(): Promise<void> {
    this.releaseCount += 1;
    throw new Error("Codex app-server child could not be reaped");
  }

  async completeLateReap(): Promise<void> {
    this.reaped = true;
    const state = await this.health();
    for (const listener of this.lateReapListeners) listener(state);
  }
}

async function waitFor(assertion: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (assertion()) return;
    await Bun.sleep(5);
  }
  throw new Error("round-trip condition did not settle");
}

async function completesWithin<T>(operation: T | PromiseLike<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(operation),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 1_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test.each([
  { cleanup: "releases its host", releaseResists: false },
  { cleanup: "records failure when host release is unconfirmed", releaseResists: true },
])("a structured Codex spawn $cleanup on authoritative permanent session absence (#1123)", async ({ releaseResists }) => {
  const engine = "codex" as const;
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `missing-transcript-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const accountId = `${engine}-subscription`;
  const begun = beginLegacySpawnFixture(registry, {
    engine,
    cwd,
    transport: "structured",
    accountId,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const host = releaseResists
    ? new UnreapableRoundTripHost(engine, artifactPath, id, {
      materializeTranscript: false,
      materializationFailure: "Codex app-server completed the confirmed first turn without materializing its session",
    })
    : new RoundTripHost(engine, artifactPath, id, {
      materializeTranscript: false,
      materializationFailure: "Codex app-server completed the confirmed first turn without materializing its session",
    });
  const expectedFailure = "Codex app-server completed the confirmed first turn without materializing its session";
  let sleepCalls = 0;

  try {
    await expect(spawnStructuredConversation({
      engine,
      receipt: begun.receipt,
      spec: { command: engine, cwd, windowName: "missing-transcript", engine, transcript: artifactPath },
      account: { engine, accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "build the scoped change",
      registry,
      client,
    }, {
      startHost: async () => host,
      bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(key, {
          kind: engine === "codex" ? "codex-app-server" : "claude-broker",
          endpoint: state.endpoint,
          process: { pid: process.pid, startIdentity: "missing-transcript-host", bootEpoch: systemBootEpoch() },
          eventCursor: state.eventCursor,
          protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch,
          activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention,
          activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      publishHost: async () => async () => {},
      deliverFirst: async () => {},
      processIdentity: () => ({ pid: process.pid, startIdentity: "missing-transcript-host", bootEpoch: systemBootEpoch() }),
      durableSetupTimeoutMs: 60_000,
      sleep: async () => { sleepCalls += 1; },
    })).rejects.toThrow(expectedFailure);

    expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
      state: "failed",
      error: expect.stringContaining(expectedFailure),
    });
    expect(host.releaseCount).toBe(1);
    expect(sleepCalls).toBe(0);
    if (!releaseResists) {
      expect(registry.snapshot().entries[`${engine}:${id}`]).toMatchObject({
        status: "dead",
        structuredHost: null,
        claimOwner: null,
        pendingAction: null,
      });
      return;
    }

    const processIdentity = {
      pid: process.pid,
      startIdentity: "missing-transcript-host",
      bootEpoch: systemBootEpoch(),
    };
    expect(registry.snapshot().entries[`${engine}:${id}`]).toMatchObject({
      status: "idle",
      structuredHost: { process: processIdentity },
      claimOwner: expect.any(String),
      pendingAction: null,
    });
    const [record] = readStructuredHostRecords({
      snapshot: () => registry.snapshot(),
      owned: () => false,
    });
    if (!record || !record.startIdentity) throw new Error("unreaped host has no Viewer kill authority");
    expect(record).toMatchObject({
      engine,
      sessionId: id,
      pid: processIdentity.pid,
      startIdentity: processIdentity.startIdentity,
      path: artifactPath,
      conversationId: begun.receipt.conversationId,
    });

    let alive = true;
    const terminated = await terminateStructuredHostTree({
      kind: "structured",
      pid: record.pid,
      startIdentity: record.startIdentity,
      bootEpoch: record.bootEpoch,
      engine: record.engine,
      sessionId: record.sessionId,
      conversationId: record.conversationId,
      seat: record.seat,
      turnBusy: record.turnBusy,
      owned: record.owned,
      lastActiveAt: null,
    }, {
      processIdentity: () => alive ? processIdentity.startIdentity : null,
      pidAlive: () => alive,
      ppidMap: () => new Map(),
      processGroupId: () => null,
      protectedPids: () => new Set(),
      terminateOwnedHost: async () => false,
      signal: () => { alive = false; },
      retireRegistryEntry: (key, expected) => { registry.terminateStructuredHost(key, expected); },
      graceMs: 0,
      deadlineMs: 0,
      sleep: async () => {},
    });

    expect(terminated).toMatchObject({ ok: true, via: "process-group" });
    expect(registry.snapshot().entries[`${engine}:${id}`]).toMatchObject({
      status: "dead",
      structuredHost: null,
      claimOwner: null,
    });
    expect(registry.claimFailedSpawnForRetry(
      begun.receipt.launchId,
      `pipeline-retry:${begun.receipt.launchId}`,
    ).kind).toBe("claimed");
  } finally {
    journal.close();
  }
});

test("a live Codex host whose transcript materializes after the former 30-second window succeeds (#1123)", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `slow-transcript-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const host = new RoundTripHost("codex", artifactPath, id, { materializeTranscript: false });
  let now = 0;
  let evidenceChecks = 0;
  const evidenceIds: string[] = [];
  host.sessionMaterializationEvidence = async (clientMessageId: string) => {
    evidenceChecks += 1;
    evidenceIds.push(clientMessageId);
    return evidenceChecks === 1
      ? { state: "absent", reason: "Codex app-server has not materialized the confirmed first message yet" }
      : { state: "materialized" };
  };

  try {
    const response = await spawnStructuredConversation({
      engine: "codex",
      receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "slow-transcript", engine: "codex", transcript: artifactPath },
      account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "build the scoped change",
      registry,
      client,
    }, {
      startHost: async () => host,
      bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(key, {
          kind: "codex-app-server",
          endpoint: state.endpoint,
          process: { pid: process.pid, startIdentity: "slow-transcript-host" },
          eventCursor: state.eventCursor,
          protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch,
          activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention,
          activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      publishHost: async () => async () => {},
      deliverFirst: async () => {
        await host.send({ id: `spawn_${begun.receipt.launchId}`, text: "build the scoped change" });
        now = INITIAL_MESSAGE_TIMEOUT_MS + 1;
      },
      processIdentity: () => ({ pid: process.pid, startIdentity: "slow-transcript-host" }),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "session_meta", payload: { id } })}\n`);
      },
    });

    expect(now).toBeGreaterThan(INITIAL_MESSAGE_TIMEOUT_MS);
    expect(evidenceChecks).toBe(2);
    /* Evidence hunts the id the engine wire carries — the operation id the
       drain stamps on the spawn first message — never the held delivery's
       clientMessageId (#1332). */
    expect(evidenceIds[0]).toBe(`spawn_message_${begun.receipt.launchId}`);
    expect(response).toMatchObject({ state: "settled", path: artifactPath, initialMessage: "delivered" });
    expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "completed" });
    expect(host.releaseCount).toBe(0);
  } finally {
    journal.close();
  }
});

test("a fresh structured spawn permits an intentionally empty first message", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `empty-spawn-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    accountId: "codex-subscription",
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const host = new RoundTripHost("codex", artifactPath, id, { materializeTranscript: false });

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "empty", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server",
        endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "test-process" },
        eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch,
        activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention,
        activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      return () => {};
    },
    publishHost: async () => async () => {},
    processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
  })).resolves.toMatchObject({
    launched: true,
    state: "path-pending",
    path: null,
    initialMessage: "pending",
  });

  expect(host.sent).toEqual([]);
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "path-pending",
    key: { engine: "codex", sessionId: id },
    artifactPath,
  });
  expect(await client.effectBatch(["runtime.send", "runtime.steer"], 0)).toEqual([]);
});

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => { resolve = accept; });
  return { promise, resolve };
}

test("a concurrent structured spawn replay stays pending until durable host setup finishes", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `pending-replay-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  await bindStructuredDeliveryQueue([], { registry, client });
  const parent = registry.ensureConversation("codex", path.join(cwd, "parent.jsonl"), "codex-subscription");
  const child = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const request = {
    engine: "codex" as const,
    cwd,
    accountId: "codex-subscription",
    parentConversationId: parent.id,
    conversationId: child.id,
    purpose: "resume-successor" as const,
    launchProfile: emptyLaunchProfile({ cwd, model: "gpt-5.6-luna", parentConversationId: parent.id }),
    clientAttemptId: `attempt_${id}`,
    requestDigest: id.replaceAll("-", "").padEnd(64, "0").slice(0, 64),
  };
  const begun = beginLegacySpawnFixture(registry, request);
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const host = new RoundTripHost("codex", artifactPath, id);
  const bindReached = deferred();
  const allowBind = deferred();
  const spawning = spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "pending", engine: "codex", transcript: artifactPath, launchProfile: request.launchProfile },
    account: { engine: "codex", accountId: request.accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "initial prompt",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      bindReached.resolve();
      await allowBind.promise;
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server",
        endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "test-process" },
        eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch,
        activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention,
        activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      return () => {};
    },
    processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
  });

  await bindReached.promise;
  const replay = beginLegacySpawnFixture(registry, request);
  if (replay.kind !== "replay") throw new Error("concurrent request did not replay");
  const response = spawnResponseForReceipt(replay.receipt, replay.receipt.artifactPath, { structured: true });
  expect(response).toMatchObject({ launched: false, state: "path-pending", path: null });

  allowBind.resolve();
  await expect(spawning).resolves.toMatchObject({ launched: true, state: "settled", path: artifactPath });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === begun.receipt.conversationId))
    .toMatchObject({ parentConversationId: parent.id });
  expect(journal.snapshot().edges.filter((edge) => edge.childConversationId === begun.receipt.conversationId))
    .toEqual([expect.objectContaining({ parentConversationId: parent.id })]);
});

test("a runtime synchronization hold preserves the staged spawn until recovery drains its first message once", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `held-first-message-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const host = new RoundTripHost("codex", artifactPath, id);
  await bindStructuredDeliveryQueue([{ key: { engine: "codex", sessionId: id }, host }], { registry, client });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    clientAttemptId: `held-${id}`,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");

  const response = await spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "held", engine: "codex", transcript: artifactPath },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "deliver after runtime recovery",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server",
        endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "held-test-process" },
        eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch,
        activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention,
        activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      return () => {};
    },
    deliverFirst: async () => "held" as never,
    processIdentity: () => ({ pid: process.pid, startIdentity: "held-test-process" }),
  });

  expect(response).toMatchObject({
    launchId: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    path: null,
    launched: true,
    retrySafe: false,
    initialMessage: "queued",
    state: "path-pending",
  });
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "path-pending",
    key: { engine: "codex", sessionId: id },
    artifactPath,
    error: expect.stringContaining("structured launch recovery: "),
  });
  expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
    pendingAction: "spawn",
    claimOwner: expect.any(String),
    structuredHostOperationId: begun.receipt.launchId,
    structuredHost: {
      process: { pid: process.pid, startIdentity: "held-test-process" },
    },
  });
  expect(host.releaseCount).toBe(0);

  await client.append({
    scope: { type: "session", id: begun.receipt.conversationId },
    kind: "session-status",
    payload: {
      conversationId: begun.receipt.conversationId,
      sessionKey: { engine: "codex", sessionId: id },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      accountId: "codex-subscription",
      cwd,
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: null,
    },
  });

  await recoverPendingStructuredSpawns(registry, client);
  const wait = stagedLaunchRecovery(registry.snapshot().receipts[begun.receipt.launchId])!;
  await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client, { now: () => wait.nextTryAt });
  await waitFor(() => host.sent.length === 1);

  expect(host.sent.map((entry) => ({ id: entry.id, text: entry.text }))).toEqual([{
    id: `spawn_message_${begun.receipt.launchId}`,
    text: "deliver after runtime recovery",
  }]);
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "completed",
    key: { engine: "codex", sessionId: id },
    artifactPath,
    error: null,
  });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt.status).toBe("delivered");
  expect(Object.values(registry.snapshot().heldDeliveries)
    .filter((delivery) => delivery.clientMessageId === `spawn_${begun.receipt.launchId}`))
    .toMatchObject([{ state: "delivered", text: "" }]);
  expect(host.releaseCount).toBe(0);
});

test("issue 533: an initial-message status timeout releases admission ownership and late success settles once", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `recoverable-timeout-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const host = new RoundTripHost("codex", artifactPath, id);
  await bindStructuredDeliveryQueue([{ key: { engine: "codex", sessionId: id }, host }], { registry, client });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "work" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");

  const response = await spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "timeout", engine: "codex", transcript: artifactPath },
    account: { engine: "codex", accountId: "work", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "continue after timeout",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server", endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "timeout-host" },
        eventCursor: state.eventCursor, protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch, activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      return () => {};
    },
    deliverFirst: async () => {
      throw new StructuredInitialMessageTimeoutError(
        `structured initial message remained queued for ${INITIAL_MESSAGE_TIMEOUT_MS}ms`,
      );
    },
    processIdentity: () => ({ pid: process.pid, startIdentity: "timeout-host" }),
  });

  expect(response).toMatchObject({ state: "path-pending", initialMessage: "queued", path: null });
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "path-pending",
    admissionOwner: null,
  });
  expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
    claimOwner: expect.any(String),
    pendingAction: "spawn",
    structuredHost: { process: { pid: process.pid, startIdentity: "timeout-host" } },
  });
  const claimedBeforeRecovery = registry.snapshot().entries[`codex:${id}`]!;
  expect(host.releaseCount).toBe(0);

  await bindStructuredDeliveryQueue([{ key: { engine: "codex", sessionId: id }, host }], { registry, client });
  await client.command({
    kind: "send",
    operationId: `spawn_message_${begun.receipt.launchId}`,
    conversationId: begun.receipt.conversationId,
    idempotencyKey: `spawn_${begun.receipt.launchId}`,
    text: "continue after timeout",
    contentDigest: structuredContentDigest({ text: "continue after timeout", images: [] }),
    policy: "queue",
    turnId: null,
  });
  await kickStructuredDeliveryQueue();
  await waitFor(() => host.sent.some((entry) => entry.text === "continue after timeout"));

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "completed", completionMode: "route-recovered" });
  expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
    claimOwner: claimedBeforeRecovery.claimOwner,
    claimEpoch: claimedBeforeRecovery.claimEpoch,
    pendingAction: null,
    structuredHost: { process: claimedBeforeRecovery.structuredHost!.process },
  });
  expect(host.releaseCount).toBe(0);
});

test("issue 533: transport-uncertain initial-message admission preserves the staged host", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `transport-uncertain-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const durableClient = runtimeClient(journal);
  const client = {
    ...durableClient,
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      const result = await durableClient.command(command);
      if (command.kind === "spawn") {
        await durableClient.append({
          scope: { type: "session", id: begun.receipt.conversationId },
          kind: "session-status",
          payload: {
            conversationId: begun.receipt.conversationId,
            sessionKey: { engine: "codex", sessionId: id },
            hostKind: "codex-app-server",
            host: "hosted",
            turn: "idle",
            provenance: "structured",
            accountId: "work",
            cwd,
            artifactPath,
            capabilities: { steer: true, structuredAttention: true },
            activeTurnId: null,
          },
        });
      }
      if (command.kind === "send") throw new RuntimeHostUnavailableError("runtime host request timed out");
      return result;
    },
  } as RuntimeHostClient;
  const host = new RoundTripHost("codex", artifactPath, id);
  await bindStructuredDeliveryQueue([{ key: { engine: "codex", sessionId: id }, host }], { registry, client });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "work" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");

  const response = await spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "uncertain", engine: "codex", transcript: artifactPath },
    account: { engine: "codex", accountId: "work", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "accepted before socket timeout",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server", endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "uncertain-host" },
        eventCursor: state.eventCursor, protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch, activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      return () => {};
    },
    processIdentity: () => ({ pid: process.pid, startIdentity: "uncertain-host" }),
  });

  expect(response).toMatchObject({ state: "path-pending", initialMessage: "queued", retrySafe: false });
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "path-pending",
    admissionOwner: null,
  });
  expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
    claimOwner: expect.any(String),
    pendingAction: "spawn",
  });
  expect((await durableClient.operationStatus(`spawn_message_${begun.receipt.launchId}`))?.receipt.status).toBe("queued");
  expect(host.releaseCount).toBe(0);
});

test("an uncertain first-message admission stays lookup-only until its budget is exhausted", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `pre-admission-timeout-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const durableClient = runtimeClient(journal);
  let begun: Extract<ReturnType<AgentRegistry["beginSpawnRequest"]>, { kind: "created" }> | null = null;
  const uncertainClient = {
    ...durableClient,
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (command.kind === "send") throw new RuntimeHostUnavailableError("runtime host request timed out");
      const result = await durableClient.command(command);
      if (command.kind === "spawn" && begun) {
        await durableClient.append({
          scope: { type: "session", id: begun.receipt.conversationId },
          kind: "session-status",
          payload: {
            conversationId: begun.receipt.conversationId,
            sessionKey: { engine: "codex", sessionId: id },
            hostKind: "codex-app-server",
            host: "hosted",
            turn: "idle",
            provenance: "structured",
            accountId: "work",
            cwd,
            artifactPath,
            capabilities: { steer: true, structuredAttention: true },
            activeTurnId: null,
          },
        });
      }
      return result;
    },
  } as RuntimeHostClient;
  const host = new RoundTripHost("codex", artifactPath, id);
  await bindStructuredDeliveryQueue([{ key: { engine: "codex", sessionId: id }, host }], { registry, client: uncertainClient });
  const reservation = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "work" });
  if (reservation.kind !== "created") throw new Error("spawn receipt was unavailable");
  begun = reservation;

  const response = await spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "pre-admission", engine: "codex", transcript: artifactPath },
    account: { engine: "codex", accountId: "work", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "replay immutable first message",
    registry,
    client: uncertainClient,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server", endpoint: state.endpoint,
        process: captureProcessIdentity(process.pid),
        eventCursor: state.eventCursor, protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch, activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      return () => {};
    },
    processIdentity: () => captureProcessIdentity(process.pid),
  });

  expect(response).toMatchObject({ state: "path-pending", initialMessage: "queued", retrySafe: false });
  expect(await durableClient.operationStatus(`spawn_message_${begun.receipt.launchId}`)).toBeNull();
  expect(host.releaseCount).toBe(0);

  await bindStructuredDeliveryQueue([{ key: { engine: "codex", sessionId: id }, host }], { registry, client: durableClient });
  await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, durableClient);
  await kickStructuredDeliveryQueue();
  expect(host.sent).toEqual([]);
  const wait = stagedLaunchRecovery(registry.snapshot().receipts[begun.receipt.launchId])!;
  await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, durableClient, {
    now: () => wait.startedAt + STAGED_RECOVERY_BUDGET_MS,
  });
  expect(stagedLaunchRecovery(registry.snapshot().receipts[begun.receipt.launchId])).toMatchObject({ stopped: true, phase: "uncertain" });
  expect(await durableClient.operationStatus(`spawn_message_${begun.receipt.launchId}`)).toBeNull();
  expect(host.sent).toEqual([]);
  expect(host.releaseCount).toBe(0);
});

test("a failed resume before identity staging projects dead ownership so the following send recovers", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `resume-before-identity-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 2_907,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: null,
    pendingAction: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client,
  }, {
    startHost: async () => { throw new Error("runtime event ledger sequence gap after 2907"); },
  })).rejects.toThrow("runtime event ledger sequence gap after 2907");

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "failed",
    error: "runtime event ledger sequence gap after 2907",
  });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "dead",
    claimOwner: null,
    pendingAction: null,
    structuredHost: { eventCursor: 2_907, process: null },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    host: "dead",
    sessionKey: key,
    artifactPath,
  });

  let recoveryCalls = 0;
  const delivery = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: conversation.id,
    clientMessageId: "send-after-failed-adoption",
    text: "continue after failed adoption",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => {
      recoveryCalls += 1;
      await client.append({
        scope: { type: "session", id: conversation.id },
        kind: "session-status",
        payload: {
          conversationId: conversation.id,
          sessionKey: key,
          hostKind: "codex-app-server",
          host: "hosted",
          turn: "idle",
          provenance: "structured",
          accountId: "codex-subscription",
          cwd,
          artifactPath,
          capabilities: { steer: true, structuredAttention: true },
        },
      });
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
    kick: () => {},
  });

  expect(recoveryCalls).toBe(1);
  expect(delivery).toMatchObject({
    ok: true,
    structured: true,
    spawned: true,
    outcome: "queued",
    receipt: { status: "queued", reason: null },
  });
  journal.close();
});

test("structured successor resume forwards the 942-record registry cursor into host adoption", async () => {
  const sessionId = "019f66b5-" + "8694-7410-8671-fbec75484a86";
  const cwd = path.join(sandbox, `resume-cursor-${crypto.randomUUID()}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, readOnly: false, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 3,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 3,
    claimOwner: null,
    pendingAction: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const seen: Array<{ sessionId: string; cursor: number | undefined }> = [];
  const adopt = spyOn(CodexAppServerHost, "adopt").mockImplementation(async (
    adoptedSessionId: string,
    options: CodexAppServerHostOptions,
  ) => {
    seen.push({ sessionId: adoptedSessionId, cursor: options.initialEventCursor });
    throw new Error("stop after adoption options capture");
  });

  try {
    await expect(spawnStructuredConversation({
      engine: "codex",
      receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
      account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "",
      registry,
      client,
    })).rejects.toThrow("stop after adoption options capture");
  } finally {
    adopt.mockRestore();
    journal.close();
  }

  expect(seen).toEqual([{ sessionId, cursor: 942 }]);
});

test("an uncertain adoption cleanup retains the child process and writer claim", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `uncertain-adoption-cleanup-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 3,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 3,
    claimOwner: null,
    pendingAction: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const host = new UnreapableRoundTripHost("codex", artifactPath, sessionId);

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client,
  }, {
    startHost: async () => {
      throw new StructuredHostAdoptionCleanupError("runtime event ledger sequence gap after 942", host);
    },
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      const persisted = targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server",
        endpoint: state.endpoint,
        process: { pid: state.pid!, startIdentity: state.processStartIdentity },
        eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch,
        activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention,
        activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      if (!persisted) throw new Error("uncertain adoption persistence failed");
      return () => { targetRegistry.releaseStructuredHostClaim(key, claimOwner, claimEpoch); };
    },
    processIdentity: () => ({ pid: process.pid, startIdentity: "uncertain-adoption-owner" }),
  })).rejects.toThrow("runtime event ledger sequence gap after 942");

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "starting" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    claimEpoch: 4,
    claimOwner: expect.any(String),
    structuredHost: {
      endpoint: "fake:stdio",
      process: { pid: process.pid, startIdentity: "test-process" },
      eventCursor: 0,
      writerClaimEpoch: 4,
    },
  });
  expect(host.releaseCount).toBe(1);
  journal.close();
});

test("late adoption cleanup preserves the open failure and terminalizes the released source", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `late-adoption-cleanup-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 3,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 3,
    claimOwner: null,
    pendingAction: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const host = new LateReapingRoundTripHost("codex", artifactPath, sessionId);
  const openFailure = new StructuredHostAdoptionCleanupError(
    "runtime event ledger sequence gap after 942",
    host,
  );
  let surfaced: unknown;

  try {
    await spawnStructuredConversation({
      engine: "codex",
      receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
      account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "",
      registry,
      client,
    }, {
      startHost: async () => { throw openFailure; },
      processIdentity: () => ({ pid: process.pid, startIdentity: "late-adoption-owner" }),
    });
  } catch (error) {
    surfaced = error;
  }

  await host.completeLateReap();

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "starting" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "dead",
    claimEpoch: 4,
    claimOwner: null,
    structuredHost: {
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      writerClaimEpoch: 4,
    },
  });
  expect(surfaced).toBe(openFailure);
  expect(host.releaseCount).toBe(1);
  journal.close();
});

test("failed adoption keeps dead projection retryable across an append failure and releases its claim", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `resume-projection-retry-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 4,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: null,
    pendingAction: null,
  });
  await client.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      provenance: "structured",
      accountId: "codex-subscription",
      cwd,
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: "stale-turn",
    },
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  let failProjectionAppend = true;
  const flakyClient = {
    ...client,
    append: async (...args: Parameters<RuntimeHostClient["append"]>) => {
      const event = args[0];
      if (failProjectionAppend && event.kind === "session-status"
        && (event.payload as { host?: unknown }).host === "dead") {
        failProjectionAppend = false;
        throw new Error("simulated runtime projection append failure");
      }
      return client.append(...args);
    },
  } as RuntimeHostClient;

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client: flakyClient,
  }, {
    startHost: async () => { throw new Error("runtime event ledger sequence gap after 942"); },
    processIdentity: () => ({ pid: 987_654, startIdentity: "failed-adoption" }),
  })).rejects.toThrow("runtime event ledger sequence gap after 942");

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "starting" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "dead",
    claimEpoch: 5,
    claimOwner: null,
    structuredHost: { eventCursor: 942, process: null, writerClaimEpoch: 5 },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.host).not.toBe("dead");

  await recoverPendingStructuredSpawns(registry, client);

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "failed" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "dead",
    claimOwner: null,
    pendingAction: null,
    structuredHost: { eventCursor: 942, process: null },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    host: "dead",
    turn: "idle",
    activeTurnId: null,
  });
  journal.close();
});

test("a staged resume releases its transferred claim when failure projection is unavailable", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `staged-projection-failure-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 5,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 5,
    claimOwner: null,
    pendingAction: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const host = new RoundTripHost("codex", artifactPath, sessionId);
  const flakyClient = {
    ...client,
    append: async (...args: Parameters<RuntimeHostClient["append"]>) => {
      const event = args[0];
      if (event.kind === "session-status" && (event.payload as { host?: unknown }).host === "dead") {
        throw new Error("simulated runtime projection append failure");
      }
      return client.append(...args);
    },
  } as RuntimeHostClient;

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client: flakyClient,
  }, {
    startHost: async () => host,
    bindHost: async () => { throw new Error("resume binding failed after identity staging"); },
    processIdentity: () => ({ pid: 765_432, startIdentity: "staged-adoption" }),
  })).rejects.toThrow("resume binding failed after identity staging");

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "path-pending" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    claimEpoch: 6,
    claimOwner: null,
    structuredHost: { eventCursor: 942, process: null, writerClaimEpoch: 6 },
  });
  expect(host.releaseCount).toBe(1);
  journal.close();
});

test("a projected same-session resume failure retains its terminal event cursor", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `staged-projected-failure-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 5,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 5,
    claimOwner: null,
    pendingAction: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const host = new RoundTripHost("codex", artifactPath, sessionId);

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async () => { throw new Error("resume binding failed after identity staging"); },
    processIdentity: () => ({ pid: 765_432, startIdentity: "staged-adoption" }),
  })).rejects.toThrow("resume binding failed after identity staging");

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "failed" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "dead",
    claimEpoch: 6,
    claimOwner: null,
    pendingAction: null,
    structuredHost: {
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      writerClaimEpoch: 6,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    host: "dead",
    turn: "idle",
  });
  expect(host.releaseCount).toBe(1);
  journal.close();
});

test("spawn failure preserves the staged writer when its child cannot be reaped", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `unreaped-spawn-failure-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const host = new UnreapableRoundTripHost("codex", artifactPath, sessionId);
  let published = false;

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      const persisted = targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server",
        endpoint: state.endpoint,
        process: { pid: state.pid!, startIdentity: state.processStartIdentity },
        eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch,
        activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention,
        activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      if (!persisted) throw new Error("staged writer persistence failed");
      return () => { targetRegistry.releaseStructuredHostClaim(key, claimOwner, claimEpoch); };
    },
    publishHost: async () => {
      published = true;
      return async () => { published = false; };
    },
    deliverFirst: async () => { throw new Error("first message delivery failed"); },
    processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
  })).rejects.toThrow("first message delivery failed");

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "path-pending" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    pendingAction: "spawn",
    structuredHostOperationId: begun.receipt.launchId,
    claimOwner: expect.any(String),
    structuredHost: {
      endpoint: "fake:stdio",
      process: { pid: process.pid, startIdentity: "test-process" },
    },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.host).not.toBe("dead");
  expect(host.releaseCount).toBe(1);
  expect(published).toBeTrue();
  journal.close();
});

test("startup recovery preserves a live adopted writer while settling its stale unstaged resume", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `live-writer-recovery-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(
    path.join(cwd, "registry.json"),
    () => true,
    undefined,
    { sqliteMode: "off" },
  );
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:live",
      process: { pid: 4321, startIdentity: "live-adopter" },
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 7,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 7,
    claimOwner: 'structured-host:{"pid":4321,"startIdentity":"live-adopter"}',
    pendingAction: null,
  });
  await client.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      accountId: "codex-subscription",
      cwd,
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: null,
    },
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: conversation.id,
    engine: "codex",
    cwd,
    "prompt": "",
    accountId: "codex-subscription",
  });
  await client.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      accountId: "codex-subscription",
      cwd,
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: null,
    },
  });

  // The interrupted foreground has handed admission back; the host writer
  // (where present) is independent and keeps its existing ownership assertions.
  registry.releaseStructuredSpawnAdmissionOwner(begun.receipt.launchId, begun.receipt.admissionOwner!);
  await recoverPendingStructuredSpawns(registry, client);

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "failed" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    claimEpoch: 7,
    claimOwner: 'structured-host:{"pid":4321,"startIdentity":"live-adopter"}',
    structuredHost: {
      endpoint: "stdio:live",
      eventCursor: 942,
      process: { pid: 4321, startIdentity: "live-adopter" },
      writerClaimEpoch: 7,
    },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.host).not.toBe("dead");
  journal.close();
});

test("startup recovery preserves a live adopted writer while settling its stale staged resume", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `live-staged-writer-recovery-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(
    path.join(cwd, "registry.json"),
    () => true,
    undefined,
    { sqliteMode: "off" },
  );
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:live-staged",
      process: { pid: 5432, startIdentity: "live-staged-adopter" },
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 11,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 11,
    claimOwner: 'structured-host:{"pid":5432,"startIdentity":"live-staged-adopter"}',
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("resume identity was unavailable");
  registry.upsert({
    ...staged.entry,
    structuredHostOperationId: "winning-resume-operation",
  });
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: conversation.id,
    engine: "codex",
    cwd,
    "prompt": "",
    accountId: "codex-subscription",
  });
  await client.transitionOperation(begun.receipt.launchId, "failed", { reason: "stale staged resume failed" });
  await client.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      accountId: "codex-subscription",
      cwd,
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: null,
    },
  });

  // The interrupted foreground has handed admission back; the host writer
  // (where present) is independent and keeps its existing ownership assertions.
  registry.releaseStructuredSpawnAdmissionOwner(begun.receipt.launchId, begun.receipt.admissionOwner!);
  await recoverPendingStructuredSpawns(registry, client);

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "failed" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    claimEpoch: 11,
    claimOwner: 'structured-host:{"pid":5432,"startIdentity":"live-staged-adopter"}',
    structuredHost: {
      endpoint: "stdio:live-staged",
      eventCursor: 942,
      process: { pid: 5432, startIdentity: "live-staged-adopter" },
      writerClaimEpoch: 11,
    },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    host: "hosted",
    turn: "idle",
  });
  journal.close();
});

function stagedOwnershipRace(label: string) {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `${label}-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:older",
      process: { pid: 6543, startIdentity: "older-adopter" },
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 13,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 13,
    claimOwner: 'structured-host:{"pid":6543,"startIdentity":"older-adopter"}',
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("resume identity was unavailable");
  registry.upsert({
    ...staged.entry,
    structuredHostOperationId: "newer-resume-operation",
    structuredHost: {
      ...staged.entry.structuredHost!,
      endpoint: "stdio:newer",
      process: { pid: 7654, startIdentity: "newer-adopter" },
      writerClaimEpoch: 14,
    },
    claimEpoch: 14,
    claimOwner: 'structured-host:{"pid":7654,"startIdentity":"newer-adopter"}',
  });
  return { registry, begun, sessionId };
}

test("an older failed spawn cannot erase a newer structured host owner", () => {
  const { registry, begun, sessionId } = stagedOwnershipRace("failed-operation-fence");

  registry.failStructuredSpawn(begun.receipt.launchId, "older operation failed");

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "failed",
    error: "older operation failed",
  });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    structuredHostOperationId: "newer-resume-operation",
    claimEpoch: 14,
    claimOwner: 'structured-host:{"pid":7654,"startIdentity":"newer-adopter"}',
    structuredHost: {
      endpoint: "stdio:newer",
      process: { pid: 7654, startIdentity: "newer-adopter" },
      writerClaimEpoch: 14,
    },
  });
});

test("an older finalize cannot settle across a newer structured host owner", () => {
  const { registry, begun, sessionId } = stagedOwnershipRace("finalize-operation-fence");

  expect(registry.finalizeStructuredSpawn(begun.receipt.launchId)).toMatchObject({
    kind: "conflict",
    code: "spawn_identity_conflict",
  });

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "conflicted",
    error: "spawn_identity_conflict",
  });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    pendingAction: "spawn",
    structuredHostOperationId: "newer-resume-operation",
    claimEpoch: 14,
    claimOwner: 'structured-host:{"pid":7654,"startIdentity":"newer-adopter"}',
  });
});

test("a stale finalize cannot project the newer structured owner dead", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `stale-finalize-projection-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 2,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 2,
    claimOwner: null,
    pendingAction: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const host = new RoundTripHost("codex", artifactPath, sessionId);

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, hostKey, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      const persisted = targetRegistry.setStructuredHostClaimed(hostKey, {
        kind: "codex-app-server",
        endpoint: state.endpoint,
        process: { pid: state.pid!, startIdentity: state.processStartIdentity },
        eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch,
        activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention,
        activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      if (!persisted) throw new Error("older writer persistence failed");
      return () => { targetRegistry.releaseStructuredHostClaim(hostKey, claimOwner, claimEpoch); };
    },
    publishHost: async () => async () => {},
    deliverFirst: async () => {
      const current = registry.snapshot().entries[`codex:${sessionId}`];
      registry.upsert({
        ...current,
        status: "idle",
        structuredHostOperationId: "newer-resume-operation",
        structuredHost: {
          ...current.structuredHost!,
          endpoint: "stdio:newer",
          process: { pid: 86_420, startIdentity: "newer-writer" },
          writerClaimEpoch: current.claimEpoch + 1,
        },
        claimEpoch: current.claimEpoch + 1,
        claimOwner: 'structured-host:{"pid":86420,"startIdentity":"newer-writer"}',
      });
      await client.append({
        scope: { type: "session", id: conversation.id },
        kind: "session-status",
        payload: {
          conversationId: conversation.id,
          sessionKey: key,
          hostKind: "codex-app-server",
          host: "hosted",
          turn: "idle",
          provenance: "structured",
          accountId: "codex-subscription",
          cwd,
          artifactPath,
          capabilities: { steer: true, structuredAttention: true },
          activeTurnId: null,
        },
      });
    },
    processIdentity: () => ({ pid: 75_310, startIdentity: "older-writer" }),
  })).rejects.toThrow("structured spawn registry conflict: spawn_identity_conflict");

  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    structuredHostOperationId: "newer-resume-operation",
    claimOwner: 'structured-host:{"pid":86420,"startIdentity":"newer-writer"}',
    structuredHost: { endpoint: "stdio:newer", process: { pid: 86_420, startIdentity: "newer-writer" } },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    host: "hosted",
    turn: "idle",
  });
  journal.close();
});

/* #2790: a host publishes `dead` when its stream fails and reaps its child
   later; a Viewer generation that ends in between leaves the row terminal over
   an engine process still writing in its worktree, under a claim owner that
   is gone. Resuming that conversation must stop the recorded process before
   it starts the new one, never run both. */
test("a resume over a terminal row stops its live recorded engine process before the new host starts", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `resume-terminal-orphan-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const orphanExit = new Promise<void>((resolve) => { orphan.once("exit", () => resolve()); });
  try {
    let identity: ProcessIdentity | null = null;
    for (let attempt = 0; attempt < 100 && !identity?.startIdentity; attempt += 1) {
      identity = orphan.pid ? captureProcessIdentity(orphan.pid) : null;
      if (!identity?.startIdentity) await Bun.sleep(2);
    }
    if (!identity?.startIdentity || !identity.bootEpoch) throw new Error("orphan test process identity is unavailable");
    const recorded = identity;
    const orphanAlive = () => procBackend.processIdentity(recorded.pid) === recorded.startIdentity;
    const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeClient(journal);
    const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
    const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
    const key = { engine: "codex" as const, sessionId };
    registry.upsert({
      key, artifactPath, cwd, accountId: "codex-subscription", launchProfile, status: "dead", host: null,
      structuredHost: {
        kind: "codex-app-server", endpoint: `stdio:${recorded.pid}`, process: recorded, eventCursor: 4,
        protocolVersion: "0.144.1", writerClaimEpoch: 3, activeTurnRef: null, pendingAttention: [], activeFlags: [],
      },
      claimEpoch: 3,
      claimOwner: `structured-host:${JSON.stringify({ pid: 2_000_000_121, startIdentity: "gone-viewer" })}`,
      pendingAction: null,
    });
    const begun = beginLegacySpawnFixture(registry, {
      engine: "codex", cwd, transport: "structured", accountId: "codex-subscription",
      conversationId: conversation.id, purpose: "resume-successor", expectedArtifactPath: artifactPath, launchProfile,
    });
    if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
    const orphanAliveAtStart: boolean[] = [];

    await expect(spawnStructuredConversation({
      engine: "codex",
      receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
      account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "",
      registry,
      client,
    }, {
      startHost: async () => {
        orphanAliveAtStart.push(orphanAlive());
        throw new Error("fixture stops at host start");
      },
    })).rejects.toThrow("fixture stops at host start");

    expect(orphanAliveAtStart).toEqual([false]);
    expect(orphanAlive()).toBe(false);
    journal.close();
  } finally {
    try { orphan.kill("SIGKILL"); } catch { /* already exited */ }
    await Promise.race([orphanExit, Bun.sleep(2_000)]);
  }
}, 15_000);

/* #2790: the recorded engine is not the only writer. A detached tool it
   started keeps appending in the worktree once the engine exits, and nothing
   can name it after that. The resume ends the whole captured tree before the
   new host starts; a tool that outlives the stop stays captured on the row,
   and the resume refuses rather than start beside it. */
async function resumeOverOrphanWriterTree(
  label: string,
  tree: Awaited<ReturnType<typeof orphanWriterTree>>,
  orphanStop?: { graceMs: number; deadlineMs: number },
  prepare?: (registry: AgentRegistry, conversationId: `conversation_${string}`, cwd: string) => void,
) {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `${label}-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  prepare?.(registry, conversation.id, cwd);
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key, artifactPath, cwd, accountId: "codex-subscription", launchProfile, status: "dead", host: null,
    structuredHost: {
      kind: "codex-app-server", endpoint: `stdio:${tree.engine.pid}`, process: tree.engine, eventCursor: 4,
      protocolVersion: "0.144.1", writerClaimEpoch: 3, activeTurnRef: null, pendingAttention: [], activeFlags: [],
    },
    claimEpoch: 3,
    claimOwner: `structured-host:${JSON.stringify({ pid: 2_000_000_123, startIdentity: "gone-viewer" })}`,
    pendingAction: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex", cwd, transport: "structured", accountId: "codex-subscription",
    conversationId: conversation.id, purpose: "resume-successor", expectedArtifactPath: artifactPath, launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const atStart: Array<{ engine: boolean; tool: boolean }> = [];
  try {
    const outcome = await spawnStructuredConversation({
      engine: "codex",
      receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
      account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "",
      registry,
      client: runtimeClient(journal),
    }, {
      ...(orphanStop ? { orphanStop } : {}),
      startHost: async () => {
        atStart.push({ engine: tree.engineAlive(), tool: tree.toolAlive() });
        throw new Error("fixture stops at host start");
      },
    }).then(() => null, (error: unknown) => error instanceof Error ? error.message : String(error));
    return { outcome, atStart, row: registry.readOnlySnapshot().entries[`codex:${sessionId}`] };
  } finally {
    journal.close();
  }
}

for (const engineIgnoresTerm of [false, true]) {
  test(`a resume ends a terminal-row orphan's detached writer before the new host starts${engineIgnoresTerm ? " (engine forced down)" : ""}`, async () => {
    const tree = await orphanWriterTree({ engineIgnoresTerm });
    try {
      const resumed = await resumeOverOrphanWriterTree("resume-orphan-tree", tree);
      expect(resumed.outcome).toBe("fixture stops at host start");
      expect(resumed.atStart).toEqual([{ engine: false, tool: false }]);
      expect(await tree.stillWriting()).toBe(false);
    } finally {
      await tree.stop();
    }
  }, 15_000);
}

test("a resume starts no host while a terminal-row orphan's writer outlives its stop", async () => {
  const tree = await orphanWriterTree({ toolIgnoresTerm: true });
  try {
    const resumed = await resumeOverOrphanWriterTree("resume-orphan-tree-incomplete", tree, { graceMs: 60_000, deadlineMs: 300 });
    expect(resumed.outcome).toStartWith("structured resume host claim is unavailable: ");
    // The writer in the way is named, with its pid.
    expect(resumed.outcome).toContain(`an unfinished stop holds 1 process: pid ${tree.tool.pid} (`);
    expect(resumed.atStart).toEqual([]);
    expect(tree.toolAlive()).toBe(true);
    expect(resumed.row?.structuredHost?.process).toEqual(tree.engine);
    expect(resumed.row?.structuredTerminationSurvivors).toContainEqual(tree.tool);
  } finally {
    await tree.stop();
  }
}, 15_000);

/* #3811: the conversation is a stage attempt the lane has parked. Its resume is
   refused its stage binding, so the process the row still records, which may be
   an agent at work, must not be stopped for a resume that cannot happen. */
for (const parked of [true, false]) {
  test(`a resume over a ${parked ? "parked" : "running"} stage attempt ${parked ? "is refused before the recorded process is stopped" : "still ends the recorded process"}`, async () => {
    const { pipelineCorpus } = await import("@/lib/pipelines/fixtures/corpus");
    const { savePipelines, pipelineIdentity } = await import("@/lib/pipelines/store");
    const tree = await orphanWriterTree();
    try {
      // The lane's worktree path is derived from its repository and id.
      const resumed = await resumeOverOrphanWriterTree("repo-pipeline", tree, undefined, (registry, conversationId, cwd) => {
        Bun.spawnSync(["git", "init", "-q", cwd]);
        fs.writeFileSync(path.join(cwd, ".git", "delegatus-stage-owner"), "fixture");
        const [, lane] = pipelineCorpus(2, 2);
        for (const stage of lane!.stages) if (stage.kind !== "run") Object.assign(stage, { kind: "run" });
        lane!.id = path.basename(cwd).slice("repo-pipeline-".length);
        lane!.repoDir = path.join(path.dirname(cwd), "repo");
        Object.assign(lane!, pipelineIdentity(lane!.id, lane!.task!, lane!.repoDir));
        expect(lane!.worktreeDir).toBe(cwd);
        lane!.state = parked ? "needs_decision" : "running";
        lane!.stateDetail = parked ? "provider recovery parked" : null;
        lane!.cursor = { ...lane!.cursor!, stageId: "build", state: "running" };
        Object.assign(lane!.runs.find(run => run.stageId === "build")!.attempts.at(-1)!, {
          state: parked ? "needs_decision" : "running", verdict: null, completedAt: null, launchId: "launch-parked-stage", conversationId,
          error: parked ? "provider recovery parked" : null });
        savePipelines([lane!]);
        registry.rememberMembership(conversationId, { kind: "pipeline", containerId: lane!.id, role: "builder", slot: "build:2",
          stageId: "build", stageOrder: 0, round: 2, parentConversationId: null });
      });
      if (parked) {
        expect(resumed.outcome).toBe("stage Git rehost cannot prove its original attempt");
        expect(resumed.atStart).toEqual([]);
        expect(tree.engineAlive()).toBe(true);
        expect(tree.toolAlive()).toBe(true);
        expect(resumed.row?.structuredHost?.process).toEqual(tree.engine);
      } else {
        expect(tree.engineAlive()).toBe(false);
        expect(tree.toolAlive()).toBe(false);
      }
    } finally {
      await tree.stop();
    }
  }, 15_000);
}

test("a resume claim loser leaves the winning writer projection and ownership intact", async () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `resume-claim-loser-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(
    path.join(cwd, "registry.json"),
    () => true,
    undefined,
    { sqliteMode: "off" },
  );
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:winner",
      process: { pid: 8765, startIdentity: "winning-adopter" },
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 9,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 9,
    claimOwner: 'structured-host:{"pid":8765,"startIdentity":"winning-adopter"}',
    pendingAction: null,
  });
  await client.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      accountId: "codex-subscription",
      cwd,
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: null,
    },
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client,
  }, {
    startHost: async () => { throw new Error("claim loser reached host adoption"); },
  })).rejects.toThrow("structured resume host claim is unavailable");

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "failed" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    claimEpoch: 9,
    claimOwner: 'structured-host:{"pid":8765,"startIdentity":"winning-adopter"}',
    structuredHost: {
      endpoint: "stdio:winner",
      eventCursor: 942,
      process: { pid: 8765, startIdentity: "winning-adopter" },
      writerClaimEpoch: 9,
    },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.host).not.toBe("dead");
  journal.close();
});

test("a retained survivor fences resume before runtime admission even after the host column was cleared", async () => {
  const sessionId = "aaaaaaaa-aaaa-0aaa-0aaa-aaaaaaaaaaaa";
  const cwd = path.join(sandbox, `resume-survivor-fence-${sessionId}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({
    key, artifactPath, cwd, accountId: "codex-subscription", launchProfile,
    status: "dead", host: null, structuredHost: null,
    claimEpoch: 1, claimOwner: null, pendingAction: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex", cwd, transport: "structured", accountId: "codex-subscription",
    conversationId: conversation.id, purpose: "resume-successor", expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const snapshot = registry.readOnlySnapshot();
  const current = snapshot.entries[`codex:${sessionId}`]!;
  const survivors: ProcessIdentity[] = [{ pid: 41_111, startIdentity: "41111:retained", bootEpoch: systemBootEpoch() }];
  registry.upsert({ ...current, structuredHost: null, structuredTerminationSurvivors: survivors });
  const snapshotSpy = spyOn(registry, "readOnlySnapshot").mockImplementation(() => {
    throw new Error("resume authorization rebuilt the registry");
  });
  let runtimeAdmissions = 0;
  let starts = 0;
  const trackingClient: RuntimeHostClient = {
    ...client,
    command: async input => {
      if (input.kind === "spawn") runtimeAdmissions += 1;
      return client.command(input);
    },
  };
  try {
    await expect(spawnStructuredConversation({
      engine: "codex", receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
      account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "", registry, client: trackingClient,
    }, {
      startHost: async () => { starts += 1; return new RoundTripHost("codex", artifactPath, sessionId); },
      processIdentity: () => captureProcessIdentity(process.pid),
    })).rejects.toThrow("structured resume host termination still has live survivors");
    expect(runtimeAdmissions).toBe(0);
    expect(starts).toBe(0);
    expect(await client.effectBatch(["runtime.spawn"], 0)).toEqual([]);
  } finally {
    snapshotSpy.mockRestore();
    journal.close();
    registry.close();
  }
});

test("post-bind lease expiry releases its host and admission owner before a fresh pass", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `lease-expiry-after-bind-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    clientAttemptId: `lease-expiry-${id}`,
  });
  if (begun.kind !== "created" || !begun.receipt.admissionOwner) throw new Error("spawn receipt or admission owner was unavailable");
  const host = new RoundTripHost("codex", artifactPath, id);
  const lease = new OperationLease();
  let dispatchCount = 0;
  const input = {
    engine: "codex" as const,
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "lease-expiry", engine: "codex" as const, transcript: artifactPath },
    account: { engine: "codex" as const, accountId: "codex-subscription", kind: "managed" as const, home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" as const } },
    ["prompt"]: "",
    registry,
    client,
  };
  const dependencies = {
    startHost: async () => { dispatchCount++; return host; },
    bindHost: async (targetRegistry: AgentRegistry, key: Parameters<AgentRegistry["setStructuredHostClaimed"]>[0], runningHost: SpawnedStructuredHost, claimOwner: string, claimEpoch: number) => {
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server",
        endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "lease-expiry-host" },
        eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch,
        activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention,
        activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      lease.expire();
      return () => {};
    },
  };

  try {
    await expect(lease.run(() => spawnStructuredConversation(input, dependencies))).rejects.toThrow();
    const failed = registry.spawnReceipt(begun.receipt.launchId);
    expect({ dispatchCount, releaseCount: host.releaseCount, state: failed?.state, admissionOwner: failed?.admissionOwner })
      .toMatchObject({ dispatchCount: 1, releaseCount: 1, state: "failed", admissionOwner: null });

    await expect(spawnStructuredConversation(input, dependencies)).rejects.toThrow();
    expect(dispatchCount).toBe(1);
    expect(host.releaseCount).toBe(1);
    expect(registry.spawnReceipt(begun.receipt.launchId)?.state).toBe("failed");
  } finally {
    if (host.releaseCount === 0) await host.release();
    journal.close();
    registry.close();
  }
});

test("delivery wake drains an accepted spawn after controller expiry", async () => {
  const id = ["00000000", "0000", "4000", "8000", "000000000008"].join("-");
  const cwd = path.join(sandbox, id);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const journalClient = runtimeClient(journal);
  const delivered = deferred();
  const sendId = "accepted-wake-message";
  let spawnDispatches = 0;
  const client = {
    ...journalClient,
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (command.kind === "spawn") spawnDispatches++;
      return journalClient.command(command);
    },
    transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => {
      const result = await journalClient.transitionOperation(...args);
      if (args[0] === sendId && args[1] === "delivered") delivered.resolve();
      return result;
    },
  };
  await bindStructuredDeliveryQueue([], { registry, client,
    watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0 });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex", cwd, transport: "structured", accountId: "codex-subscription", clientAttemptId: id,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "session_meta", payload: { id } })}\n`);
  const host = new RoundTripHost("codex", artifactPath, id);
  const lease = new OperationLease();
  let hostStarts = 0;
  const resources: AsyncResource[] = [];
  const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
  const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const wakes = new Map<ReturnType<typeof setTimeout>, () => void>();
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (ms !== 25) return nativeSetTimeout(run, ms, ...args);
    const resource = new AsyncResource("accepted-delivery-wake");
    resources.push(resource);
    const handle = { unref() {} } as unknown as ReturnType<typeof setTimeout>;
    wakes.set(handle, () => resource.runInAsyncScope(run, undefined, ...args));
    return handle;
  }) as typeof setTimeout);
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(handle => {
    if (!wakes.delete(handle as ReturnType<typeof setTimeout>)) nativeClearTimeout(handle as ReturnType<typeof setTimeout>);
  });
  const input = {
    engine: "codex" as const, receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "delivery-wake", engine: "codex" as const, transcript: artifactPath },
    account: { engine: "codex" as const, accountId: "codex-subscription", kind: "managed" as const,
      home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" as const } },
    "prompt": "", registry, client,
  };
  const dependencies = {
    startHost: async () => {
      hostStarts++;
      const resource = new AsyncResource("accepted-host-lifetime");
      resources.push(resource);
      host.setLifetimeResource(resource);
      return host;
    },
    processIdentity: () => captureProcessIdentity(process.pid),
  };
  try {
    await expect(lease.run(() => spawnStructuredConversation(input, dependencies)))
      .resolves.toMatchObject({ launched: true, state: "settled" });
    await client.command({ kind: "send", operationId: sendId, idempotencyKey: sendId,
      conversationId: begun.receipt.conversationId, text: "deliver after expiry", policy: "queue" });
    expect(host.sent).toEqual([]);
    lease.expire();
    expect(wakes.size).toBe(1);
    for (const [handle, run] of [...wakes]) {
      wakes.delete(handle);
      expect(run).not.toThrow();
    }
    await delivered.promise;
    expect(journal.operationResult(sendId)?.receipt.status).toBe("delivered");
    expect(host.sent.map(entry => ({ id: entry.id, text: entry.text })))
      .toEqual([{ id: sendId, text: "deliver after expiry" }]);
    await expect(reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client))
      .resolves.toMatchObject({ state: "completed" });
    expect(hostStarts).toBe(1);
    expect(spawnDispatches).toBe(1);
    expect(host.sent).toHaveLength(1);
  } finally {
    await host.release();
    await host.lastNotification;
    await bindStructuredDeliveryQueue([], { client: null });
    await host.flushPersistence().catch(() => {});
    timer.mockRestore();
    clear.mockRestore();
    for (const resource of resources) resource.emitDestroy();
    journal.close();
    registry.close();
  }
});

test("a completed native host keeps registry custody after its controller lease expires", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `completed-native-lease-lifetime-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const journalClient = runtimeClient(journal);
  let spawnDispatches = 0;
  let attentionProjection: ReturnType<typeof deferred> | null = null;
  let terminalProjection: ReturnType<typeof deferred> | null = null;
  const client = {
    ...journalClient,
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (command.kind === "spawn") spawnDispatches += 1;
      return journalClient.command(command);
    },
    append: async (event: Parameters<RuntimeHostClient["append"]>[0]) => {
      const result = await journalClient.append(event);
      if (event.kind === "session-status") {
        const eventKey = event.producer?.eventKey ?? "";
        if (attentionProjection && eventKey.includes("attention-after-expiry")) attentionProjection.resolve();
        if (terminalProjection && eventKey.includes("unhosted")) terminalProjection.resolve();
      }
      return result;
    },
  };
  await bindStructuredDeliveryQueue([], { registry, client });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    clientAttemptId: `completed-native-lease-${id}`,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "session_meta", payload: { id } })}\n`);
  const host = new RoundTripHost("codex", artifactPath, id);
  const lease = new OperationLease();
  let hostStarts = 0;
  const lifetimeResources: AsyncResource[] = [];
  const input = {
    engine: "codex" as const,
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "lease-lifetime", engine: "codex" as const, transcript: artifactPath },
    account: { engine: "codex" as const, accountId: "codex-subscription", kind: "managed" as const, home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" as const } },
    "prompt": "",
    registry,
    client,
  };
  const dependencies = {
    startHost: async () => {
      hostStarts += 1;
      const lifetimeResource = new AsyncResource("completed-native-host-lifetime");
      lifetimeResources.push(lifetimeResource);
      host.setLifetimeResource(lifetimeResource);
      return host;
    },
    processIdentity: () => captureProcessIdentity(process.pid),
  };

  try {
    await expect(lease.run(() => spawnStructuredConversation(input, dependencies)))
      .resolves.toMatchObject({ launched: true, state: "settled" });
    expect(registry.spawnReceipt(begun.receipt.launchId)?.state).toBe("completed");
    expect(hostStarts).toBe(1);
    expect(spawnDispatches).toBe(1);

    lease.expire();
    attentionProjection = deferred();
    host.runInLifetimeScope(() => host.ask("attention-after-expiry"));
    await host.lastNotification;
    await host.flushPersistence();
    await attentionProjection.promise;
    expect(host.writerClaimIsCurrent()).toBe(true);
    expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
      status: "live",
      structuredHost: { pendingAttention: ["attention-after-expiry"] },
    });

    terminalProjection = deferred();
    await host.runInLifetimeScope(() => host.release());
    await host.flushPersistence();
    await terminalProjection.promise;
    expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
      status: "unhosted",
      claimOwner: null,
      structuredHost: { process: null, pendingAttention: [] },
    });
    expect(hostStarts).toBe(1);
    expect(spawnDispatches).toBe(1);
  } finally {
    if (host.releaseCount === 0) await host.release();
    await host.lastNotification;
    await host.flushPersistence().catch(() => {});
    for (const resource of lifetimeResources) resource.emitDestroy();
    journal.close();
    registry.close();
  }
});

describe.each(["bind", "publish", "first-message"] as const)("structured spawn %s failure", (barrier) => {
  test("a concurrent replay never observes success", async () => {
    const id = crypto.randomUUID();
    const cwd = path.join(sandbox, `${barrier}-failure-${id}`);
    fs.mkdirSync(cwd, { recursive: true });
    const artifactPath = path.join(cwd, `${id}.jsonl`);
    const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeClient(journal);
    await bindStructuredDeliveryQueue([], { registry, client });
    const parent = registry.ensureConversation("codex", path.join(cwd, "reviewed.jsonl"), "codex-subscription");
    const child = registry.ensureConversation("codex", artifactPath, "codex-subscription");
    const request = {
      engine: "codex" as const,
      cwd,
      accountId: "codex-subscription",
      parentConversationId: parent.id,
      conversationId: child.id,
      purpose: "resume-successor" as const,
      launchProfile: emptyLaunchProfile({ cwd, model: "gpt-5.6-luna", parentConversationId: parent.id }),
      clientAttemptId: `attempt_${id}`,
      requestDigest: id.replaceAll("-", "").padEnd(64, "0").slice(0, 64),
    };
    const begun = beginLegacySpawnFixture(registry, request);
    if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
    const host = new RoundTripHost("codex", artifactPath, id);
    const reached = deferred();
    const release = deferred();
    const failAtBarrier = async (candidate: typeof barrier): Promise<void> => {
      if (candidate !== barrier) return;
      reached.resolve();
      await release.promise;
      throw new Error(`${barrier} failed`);
    };
    const spawning = spawnStructuredConversation({
      engine: "codex",
      receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "failure", engine: "codex", transcript: artifactPath, launchProfile: request.launchProfile },
      account: { engine: "codex", accountId: request.accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "initial prompt",
      registry,
      client,
    }, {
      startHost: async () => host,
      bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
        await failAtBarrier("bind");
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(key, {
          kind: "codex-app-server",
          endpoint: state.endpoint,
          process: { pid: process.pid, startIdentity: "test-process" },
          eventCursor: state.eventCursor,
          protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch,
          activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention,
          activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      publishHost: async () => {
        await failAtBarrier("publish");
        return async () => {};
      },
      deliverFirst: async () => { await failAtBarrier("first-message"); },
      processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
    });

    await reached.promise;
    const replay = beginLegacySpawnFixture(registry, request);
    if (replay.kind !== "replay") throw new Error("concurrent request did not replay");
    expect(spawnResponseForReceipt(replay.receipt, replay.receipt.artifactPath, { structured: true })).toMatchObject({
      launched: false,
      state: "path-pending",
      path: null,
    });

    release.resolve();
    await expect(spawning).rejects.toThrow(`${barrier} failed`);
    expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "failed", error: `${barrier} failed` });
    expect(Object.values(registry.snapshot().entries).find((entry) => entry.artifactPath === artifactPath)).toMatchObject({
      status: "dead",
      structuredHost: null,
      pendingAction: null,
    });
    expect(journal.snapshot().sessions.find((session) => session.conversationId === begun.receipt.conversationId)).toMatchObject({
      host: "dead",
      artifactPath,
      parentConversationId: parent.id,
    });
    expect(journal.snapshot().edges.filter((edge) => edge.childConversationId === begun.receipt.conversationId))
      .toEqual([expect.objectContaining({ parentConversationId: parent.id })]);
  });
});

function prepareReviewerIncidentState(
  registry: AgentRegistry,
  engine: "codex" | "claude",
  cwd: string,
  model: string,
) {
  const reviewedPath = path.join(cwd, "reviewed.jsonl");
  fs.writeFileSync(reviewedPath, [
    JSON.stringify({ type: "user", message: { role: "user", content: "implement the fixture" } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: "first turn complete" } }),
    JSON.stringify({ type: "user", message: { role: "user", content: "apply the queued relay" } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: "second turn complete" } }),
  ].join("\n") + "\n");
  const accountId = `${engine}-subscription`;
  const launchProfile = emptyLaunchProfile({ cwd, model });
  const reviewed = registry.ensureConversation(engine, reviewedPath, accountId);
  registry.reconcileConversations([{
    engine,
    path: reviewedPath,
    accountId,
    launchProfile,
    turn: { state: "terminal", source: "assistant", terminalAt: "2026-08-18T15:48:00.000Z" },
    observedAt: "2026-08-18T15:48:00.000Z",
  }]);
  const relay = registry.holdDelivery(
    reviewed.id,
    "review the delivered relay",
    "reviewer-trigger-relay",
    "text",
    [],
    null,
    { operationId: "reviewer-trigger-relay-operation" },
  );
  expect(registry.beginDeliveryAttempt(relay.id, reviewed.generations.at(-1)!.id)).not.toBeNull();
  registry.recordDeliveryOutcome(relay.id, "delivered");
  const reviewerRole = resolveSpawnRole({
    role: "reviewer",
    roleParams: { diffSource: "origin/main...HEAD", lens: "correctness" },
    engine,
    model,
  });
  if (!reviewerRole.ok || !reviewerRole.value) throw new Error("reviewer role scaffold was unavailable");
  const prompt = `${reviewerRole.value.scaffold}\n\nreview the implementer diff`;
  const begun = beginLegacySpawnFixture(registry, {
    engine,
    cwd,
    transport: "structured",
    accountId,
    parentConversationId: reviewed.id,
    role: "reviewer",
    reviewsConversationId: reviewed.id,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("reviewer spawn receipt was unavailable");
  return { accountId, begun, launchProfile, prompt, relay, reviewed };
}

/* Retained incident evidence shows the failed reviewers reached staged host
   identity before a runtime request timeout, while later builders against the
   same reviewed conversation completed. This controlled regression proves the
   second-turn/delivered-relay state itself traverses the healthy publication
   path; the separate #1074 regression below isolates the shared stalled append. */
test.each(["codex", "claude"] as const)("issue 1031: a %s reviewer launches after the implementer second turn and delivered relay", async (engine) => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `reviewer-trigger-${engine}-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const model = engine === "codex" ? "gpt-5.6-sol" : "opus";
  const fixture = prepareReviewerIncidentState(registry, engine, cwd, model);
  expect(registry.conversation(fixture.reviewed.id)?.turn.state).toBe("terminal");
  expect(registry.snapshot().heldDeliveries[fixture.relay.id]).toMatchObject({ state: "delivered", attempts: 1 });
  const host = new RoundTripHost(engine, artifactPath, id);
  await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });

  const response = await spawnStructuredConversation({
    engine,
    receipt: fixture.begun.receipt,
    spec: { command: engine, cwd, windowName: "reviewer", engine, transcript: artifactPath, launchProfile: fixture.launchProfile },
    account: { engine, accountId: fixture.accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": fixture.prompt,
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: engine === "codex" ? "codex-app-server" : "claude-broker",
        endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "test-process" },
        eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch,
        activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention,
        activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      return () => {};
    },
    processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
  });

  expect(response).toMatchObject({ launched: true, state: "settled", initialMessage: "delivered", path: artifactPath });
  expect(host.sent.map((entry) => entry.text)).toEqual([fixture.prompt]);
  expect(registry.snapshot().receipts[fixture.begun.receipt.launchId]).toMatchObject({
    state: "completed",
    agentRole: "reviewer",
    error: null,
  });
  expect(registry.snapshot().lineageEdges[fixture.begun.receipt.conversationId]).toMatchObject({
    kind: "review",
    role: "reviewer",
    reviewsConversationId: fixture.reviewed.id,
  });
  journal.close();
});

test.each(["codex", "claude"] as const)("issue 1074: a %s host start that outlives the setup deadline is fenced", async (engine) => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `late-host-start-${engine}-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const accountId = `${engine}-subscription`;
  const model = engine === "codex" ? "gpt-5.6-sol" : "opus";
  const launchProfile = emptyLaunchProfile({ cwd, model });
  const begun = beginLegacySpawnFixture(registry, {
    engine,
    cwd,
    transport: "structured",
    accountId,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("generic spawn receipt was unavailable");
  const host = new RoundTripHost(engine, artifactPath, id);
  const releaseStart = deferred();
  let bindCalls = 0;
  let publishCalls = 0;

  const spawning = spawnStructuredConversation({
    engine,
    receipt: begun.receipt,
    spec: { command: engine, cwd, windowName: "generic", engine, transcript: artifactPath, launchProfile },
    account: { engine, accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "start the generic host",
    registry,
    client,
  }, {
    startHost: async () => {
      await releaseStart.promise;
      return host;
    },
    bindHost: async () => {
      bindCalls += 1;
      return () => {};
    },
    publishHost: async () => {
      publishCalls += 1;
      return async () => {};
    },
    processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
    durableSetupTimeoutMs: 20,
  });

  await expect(spawning).rejects.toThrow("structured spawn durable host setup timed out after 20ms");
  const failed = registry.snapshot().receipts[begun.receipt.launchId]!;
  expect(failed).toMatchObject({
    state: "failed",
    key: null,
    artifactPath: null,
    error: "structured spawn durable host setup timed out after 20ms",
  });
  expect(spawnResponseForReceipt(failed, failed.artifactPath, { structured: true })).toMatchObject({
    state: "failed",
    retrySafe: true,
    initialMessage: "failed",
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === begun.receipt.conversationId))
    .toMatchObject({ host: "dead", turn: "idle", activeTurnId: null });
  expect(journal.operationResult(begun.receipt.launchId)?.receipt).toMatchObject({
    status: "failed",
    reason: "structured spawn durable host setup timed out after 20ms",
  });
  expect(bindCalls).toBe(0);
  expect(publishCalls).toBe(0);

  releaseStart.resolve();
  await waitFor(() => host.releaseCount === 1);
  expect(host.releaseCount).toBe(1);
  expect(bindCalls).toBe(0);
  expect(publishCalls).toBe(0);
  expect(registry.snapshot().entries[`${engine}:${id}`]).toBeUndefined();
  expect(hasStructuredDeliveryHost({ engine, sessionId: id })).toBe(false);
  journal.close();
});

test.each(["codex", "claude"] as const)("issue 1074: a %s launch fails when shared runtime publication never settles", async (engine) => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `generic-durable-setup-${engine}-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const durableClient = runtimeClient(journal);
  const publicationStarted = deferred();
  const publicationFinished = deferred();
  const releasePublication = deferred();
  const setupBudgetMs = 750;
  const setupDeadlineReason = `structured spawn durable host setup timed out after ${setupBudgetMs}ms`;
  let appendCalls = 0;
  const client = {
    ...durableClient,
    appendSessionFenced: async (...args: Parameters<NonNullable<RuntimeHostClient["appendSessionFenced"]>>) => {
      appendCalls += 1;
      if (appendCalls !== 1) return await durableClient.appendSessionFenced!(...args);
      publicationStarted.resolve();
      await releasePublication.promise;
      try {
        return await durableClient.appendSessionFenced!(...args);
      } finally {
        publicationFinished.resolve();
      }
    },
  } as RuntimeHostClient;
  const accountId = `${engine}-subscription`;
  const model = engine === "codex" ? "gpt-5.6-sol" : "opus";
  const launchProfile = emptyLaunchProfile({ cwd, model });
  const begun = beginLegacySpawnFixture(registry, {
    engine,
    cwd,
    transport: "structured",
    accountId,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("generic spawn receipt was unavailable");
  expect(begun.receipt.agentRole).toBeNull();
  const host = new RoundTripHost(engine, artifactPath, id, { materializeTranscript: false });
  await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });

  const spawning = spawnStructuredConversation({
    engine,
    receipt: begun.receipt,
    spec: { command: engine, cwd, windowName: "generic", engine, transcript: artifactPath, launchProfile },
    account: { engine, accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "start the generic host",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: engine === "codex" ? "codex-app-server" : "claude-broker",
        endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "test-process" },
        eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion,
        writerClaimEpoch: claimEpoch,
        activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention,
        activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      return () => {};
    },
    deliverFirst: async () => {},
    processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
    durableSetupTimeoutMs: setupBudgetMs,
  });
  await publicationStarted.promise;
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "path-pending",
    agentRole: null,
  });
  expect(registry.snapshot().entries[`${engine}:${id}`]).toMatchObject({
    status: "idle",
    pendingAction: "spawn",
    structuredHostOperationId: begun.receipt.launchId,
    structuredHost: {
      kind: engine === "codex" ? "codex-app-server" : "claude-broker",
      process: { pid: process.pid, startIdentity: "test-process" },
    },
  });
  expect((await durableClient.operationStatus(begun.receipt.launchId))?.receipt.status).toBe("queued");
  expect(fs.existsSync(artifactPath)).toBe(false);
  await expect(spawning).rejects.toThrow(setupDeadlineReason);

  expect(host.releaseCount).toBe(1);
  const failed = registry.snapshot().receipts[begun.receipt.launchId]!;
  expect(failed).toMatchObject({
    state: "failed",
    agentRole: null,
    error: setupDeadlineReason,
  });
  expect(registry.snapshot().entries[`${engine}:${id}`]).toMatchObject({
    status: "dead",
    pendingAction: null,
    structuredHost: null,
  });
  expect(spawnResponseForReceipt(failed, failed.artifactPath, { structured: true })).toMatchObject({
    state: "failed",
    retrySafe: true,
    initialMessage: "failed",
  });
  expect((await durableClient.operationStatus(begun.receipt.launchId))?.receipt).toMatchObject({
    status: "failed",
    reason: setupDeadlineReason,
  });
  releasePublication.resolve();
  await publicationFinished.promise;
  expect(journal.readSession({ conversationId: begun.receipt.conversationId })?.host).toBe("dead");
  expect(hasStructuredDeliveryHost({ engine, sessionId: id })).toBe(false);
  journal.close();
});

test("issue 1074: startup reconciliation recovers an overdue materialized placeholder", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `startup-materialized-placeholder-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, JSON.stringify({
    type: "event_msg",
    payload: { type: "user_message", message: "late startup message" },
  }) + "\n");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    launchProfile: emptyLaunchProfile({ cwd }),
  });
  if (begun.kind !== "created") throw new Error("stale startup receipt was unavailable");
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: id },
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile: emptyLaunchProfile({ cwd }),
    status: "dead",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "codex-subscription",
    launchProfile: emptyLaunchProfile({ cwd }),
    turn: { state: "busy", source: "assistant", terminalAt: null },
    observedAt: begun.receipt.createdAt,
  }]);
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "path-pending",
    artifactLifecycle: "materialized",
  });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  try {
    await recoverPendingStructuredSpawns(registry, runtimeClient(journal), {
      now: () => Date.parse(begun.receipt.createdAt) + STALE_STRUCTURED_SPAWN_TIMEOUT_MS + 60_000,
    });
  } finally { journal.close(); }

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "completed",
    artifactLifecycle: "materialized",
    completionMode: "route-recovered",
    error: null,
  });
});

test("startup recovery finalizes a staged spawn without duplicating its admitted first message", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `recovery-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, accountId: "codex-subscription", launchProfile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "codex",
    cwd,
    "prompt": "recover this first prompt",
    accountId: "codex-subscription",
    parentConversationId: null,
  });
  const key = { engine: "codex" as const, sessionId: id };
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "unhosted",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:pending",
      process: null,
      eventCursor: 0,
      protocolVersion: null,
      writerClaimEpoch: 0,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("spawn identity was unavailable");
  const claimed = registry.claimStructuredHost(key, { pid: process.pid, startIdentity: "test-process" }, { allowUnhosted: true });
  if (!claimed?.claimOwner) throw new Error("structured claim was unavailable");
  registry.setStructuredHostClaimed(key, {
    kind: "codex-app-server",
    endpoint: "fake:stdio",
    process: { pid: process.pid, startIdentity: "test-process" },
    eventCursor: 0,
    protocolVersion: "fake-v1",
    writerClaimEpoch: claimed.claimEpoch,
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
  }, "idle", claimed.claimOwner, claimed.claimEpoch);
  const host = new RoundTripHost("codex", artifactPath, id);
  await bindStructuredDeliveryQueue([{ key, host }], { registry, client });
  await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: begun.receipt.conversationId,
    clientMessageId: `spawn_${begun.receipt.launchId}`,
    operationId: `spawn_message_${begun.receipt.launchId}`,
    text: "recover this first prompt",
    hasImages: false,
  }, { client: () => client, registry: () => registry, enabled: () => true });
  await waitFor(() => host.sent.length === 1);

  await recoverPendingStructuredSpawns(registry, client);

  expect(host.sent.map((entry) => entry.text)).toEqual(["recover this first prompt"]);
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "completed", artifactPath });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt.status).toBe("delivered");
});

test("startup recovery withholds a staged identity when recovered delivery has no transcript (#1123)", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `recovery-unmaterialized-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, accountId: "codex-subscription", launchProfile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "codex",
    cwd,
    "prompt": "recover this first prompt",
    accountId: "codex-subscription",
    parentConversationId: null,
  });
  const key = { engine: "codex" as const, sessionId: id };
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "unhosted",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:pending",
      process: null,
      eventCursor: 0,
      protocolVersion: null,
      writerClaimEpoch: 0,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("spawn identity was unavailable");
  const identity = captureProcessIdentity(process.pid);
  const claimed = registry.claimStructuredHost(key, identity, { allowUnhosted: true });
  if (!claimed?.claimOwner) throw new Error("structured claim was unavailable");
  registry.setStructuredHostClaimed(key, {
    kind: "codex-app-server",
    endpoint: "fake:stdio",
    process: identity,
    eventCursor: 0,
    protocolVersion: "fake-v1",
    writerClaimEpoch: claimed.claimEpoch,
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
  }, "idle", claimed.claimOwner, claimed.claimEpoch);
  const host = new RoundTripHost("codex", artifactPath, id, { materializeTranscript: false });
  await bindStructuredDeliveryQueue([{ key, host }], { registry, client });

  await recoverPendingStructuredSpawns(registry, client);

  // Boot returns after durable admission. The existing controller owns the
  // send and its settlement under the original operation and message keys.
  expect(registry.snapshot().receipts[begun.receipt.launchId]?.state).toBe("path-pending");
  expect(await client.operationStatus(`spawn_message_${begun.receipt.launchId}`)).not.toBeNull();
  await kickStructuredDeliveryQueue();
  expect(host.sent.map((entry) => entry.text)).toEqual(["recover this first prompt"]);
  expect(fs.existsSync(artifactPath)).toBeFalse();
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "path-pending",
    artifactPath,
  });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt.status).toBe("delivered");
});

test("startup recovery terminalizes an admitted spawn interrupted before identity staging", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `unstaged-recovery-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "codex-subscription" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn", operationId: begun.receipt.launchId, idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId, engine: "codex", cwd, prompt: "durably admitted", accountId: "codex-subscription", parentConversationId: null,
  });

  // The interrupted foreground has handed admission back; the host writer
  // (where present) is independent and keeps its existing ownership assertions.
  registry.releaseStructuredSpawnAdmissionOwner(begun.receipt.launchId, begun.receipt.admissionOwner!);
  await recoverPendingStructuredSpawns(registry, client);
  await recoverPendingStructuredSpawns(registry, client);

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "failed", key: null });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt).toMatchObject({ status: "failed" });
  expect((await client.effectBatch(["runtime.spawn"], 0)).filter((effect) => effect.payload.operationId === begun.receipt.launchId)).toEqual([]);
  expect(beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    clientAttemptId: `fresh-${id}`,
  }).kind).toBe("created");
});

test("startup recovery settles a structured receipt after a crash before runtime admission", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `pre-admission-recovery-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const structured = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
  });
  const tmux = beginLegacySpawnFixture(registry, {
    engine: "claude",
    cwd,
    transport: "tmux",
    accountId: "claude-subscription",
  });
  if (structured.kind !== "created" || tmux.kind !== "created") throw new Error("spawn receipt was unavailable");

  // The interrupted foreground has handed admission back; the host writer
  // (where present) is independent and keeps its existing ownership assertions.
  registry.releaseStructuredSpawnAdmissionOwner(structured.receipt.launchId, structured.receipt.admissionOwner!);
  await recoverPendingStructuredSpawns(registry, client);
  await recoverPendingStructuredSpawns(registry, client);

  expect(registry.snapshot().receipts[structured.receipt.launchId]).toMatchObject({
    state: "failed",
    key: null,
    error: `structured spawn interrupted before runtime admission: ${structured.receipt.launchId}`,
  });
  expect(registry.snapshot().receipts[tmux.receipt.launchId]).toMatchObject({ state: "starting", key: null });
  expect(await client.effectBatch(["runtime.spawn"], 0)).toEqual([]);
  expect(beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    clientAttemptId: `fresh-${id}`,
  }).kind).toBe("created");
});

test.each(["failed", "delivered"] as const)("startup recovery settles a keyless receipt after the runtime operation is %s", async (terminalStatus) => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `pre-identity-${terminalStatus}-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "codex",
    cwd,
    "prompt": "durable pre-identity prompt",
    accountId: "codex-subscription",
    parentConversationId: null,
  });
  await client.transitionOperation(begun.receipt.launchId, terminalStatus, {
    ...(terminalStatus === "failed" ? { reason: "runtime spawn failed before identity" } : {}),
  });

  // The interrupted foreground has handed admission back; the host writer
  // (where present) is independent and keeps its existing ownership assertions.
  registry.releaseStructuredSpawnAdmissionOwner(begun.receipt.launchId, begun.receipt.admissionOwner!);
  await recoverPendingStructuredSpawns(registry, client);
  await recoverPendingStructuredSpawns(registry, client);

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "failed",
    key: null,
  });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt.status).toBe(terminalStatus);
  expect((await client.effectBatch(["runtime.spawn"], 0)).filter((effect) => effect.payload.operationId === begun.receipt.launchId)).toEqual([]);
  expect(beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "codex-subscription",
    clientAttemptId: `fresh-${id}`,
  }).kind).toBe("created");
});

test("startup recovery cleans a staged host whose spawn operation already failed", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `failed-recovery-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, accountId: "codex-subscription", launchProfile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "codex",
    cwd,
    "prompt": "crash-window prompt",
    accountId: "codex-subscription",
    parentConversationId: null,
  });
  const key = { engine: "codex" as const, sessionId: id };
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:stdio",
      process: { pid: process.pid, startIdentity: "test-process" },
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:test",
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("spawn identity was unavailable");
  const host = new RoundTripHost("codex", artifactPath, id);
  await bindStructuredDeliveryQueue([{ key, host }], { registry, client });
  await client.transitionOperation(begun.receipt.launchId, "failed", { reason: "engine child failed" });

  await recoverPendingStructuredSpawns(registry, client);
  await recoverPendingStructuredSpawns(registry, client);

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "failed",
    error: "engine child failed",
  });
  expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
    status: "dead",
    structuredHost: null,
    claimOwner: null,
    pendingAction: null,
  });
  expect(hasStructuredDeliveryHost(key)).toBeFalse();
  expect(host.releaseCount).toBe(1);
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt).toMatchObject({
    status: "failed",
    reason: "engine child failed",
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === begun.receipt.conversationId)).toMatchObject({
    host: "dead",
  });
});

test("startup recovery retains a failed staged writer when its child cannot be reaped", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `unreaped-failed-recovery-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, accountId: "codex-subscription", launchProfile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "codex",
    cwd,
    "prompt": "crash-window prompt",
    accountId: "codex-subscription",
    parentConversationId: null,
  });
  const key = { engine: "codex" as const, sessionId: id };
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:stdio",
      process: { pid: process.pid, startIdentity: "test-process" },
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:test",
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("spawn identity was unavailable");
  const host = new UnreapableRoundTripHost("codex", artifactPath, id);
  await bindStructuredDeliveryQueue([{ key, host }], { registry, client });
  await client.transitionOperation(begun.receipt.launchId, "failed", { reason: "engine child failed" });

  await expect(recoverPendingStructuredSpawns(registry, client))
    .rejects.toThrow("Codex app-server child could not be reaped");

  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "path-pending" });
  expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
    status: "idle",
    pendingAction: "spawn",
    structuredHostOperationId: begun.receipt.launchId,
    claimOwner: "structured-host:test",
    structuredHost: {
      endpoint: "fake:stdio",
      process: { pid: process.pid, startIdentity: "test-process" },
    },
  });
  expect(hasStructuredDeliveryHost(key)).toBeFalse();
  expect(host.releaseCount).toBe(1);
  expect(journal.snapshot().sessions.find((session) => session.conversationId === begun.receipt.conversationId)?.host).not.toBe("dead");
  journal.close();
});

test("startup recovery completes an intentionally empty spawn prompt without a host send", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `empty-prompt-recovery-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, accountId: "codex-subscription", launchProfile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "codex",
    cwd,
    "prompt": "",
    accountId: "codex-subscription",
    parentConversationId: null,
  });
  const key = { engine: "codex" as const, sessionId: id };
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:stdio",
      process: { pid: process.pid, startIdentity: "test-process" },
      eventCursor: 0,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:test",
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("spawn identity was unavailable");
  const host = new RoundTripHost("codex", artifactPath, id);
  await bindStructuredDeliveryQueue([{ key, host }], { registry, client });

  await recoverPendingStructuredSpawns(registry, client);

  expect(host.sent).toEqual([]);
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "completed", artifactPath });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt.status).toBe("delivered");
});

test("a queued kill terminalizes after restart when its generation is confirmed dead", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `dead-kill-recovery-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const generation = conversation.generations.at(-1);
  if (!generation) throw new Error("structured generation was unavailable");
  const key = { engine: "codex" as const, sessionId: generation.id };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    status: "dead",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 942,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
  });
  await client.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      accountId: "codex-subscription",
      parentConversationId: null,
      cwd,
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: null,
    },
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)?.host).toBe("hosted");
  const operationId = `kill_${id}`;
  const deliveringOperationId = `kill_delivering_${id}`;
  await client.command({
    kind: "kill",
    operationId,
    idempotencyKey: operationId,
    conversationId: conversation.id,
    sessionKey: key,
  });
  await client.command({
    kind: "kill",
    operationId: deliveringOperationId,
    idempotencyKey: deliveringOperationId,
    conversationId: conversation.id,
    sessionKey: key,
  });
  await client.transitionOperation(deliveringOperationId, "delivering");

  await bindStructuredDeliveryQueue([], { registry, client });

  expect((await client.operationStatus(operationId))?.receipt).toMatchObject({
    kind: "kill",
    status: "delivered",
  });
  expect((await client.operationStatus(deliveringOperationId))?.receipt).toMatchObject({
    kind: "kill",
    status: "delivered",
  });
  expect(registry.snapshot().entries[`codex:${generation.id}`]).toMatchObject({
    status: "dead",
    host: null,
    structuredHost: null,
    claimOwner: null,
    pendingAction: null,
  });
  expect(await client.effectBatch(["runtime.kill"], 0)).toEqual([]);
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    host: "dead",
    activeTurnId: null,
  });
  const rejected = await Promise.all(Array.from({ length: 3 }, async (_, index) => {
    const sendOperationId = `send_after_${index}_${id}`;
    return client.command({
      kind: "send",
      operationId: sendOperationId,
      idempotencyKey: sendOperationId,
      conversationId: conversation.id,
      text: "same visible text after failed adoption",
      policy: "queue",
    });
  }));
  expect(rejected.map((result) => result.receipt)).toEqual([
    expect.objectContaining({ status: "rejected", reason: "dead-host" }),
    expect.objectContaining({ status: "rejected", reason: "dead-host" }),
    expect.objectContaining({ status: "rejected", reason: "dead-host" }),
  ]);
});

test("a delivering kill terminalizes a stale structured wrapper owned by the live Viewer", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `absent-wrapper-kill-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const conversation = registry.ensureConversation("claude", artifactPath, "default");
  const key = { engine: "claude" as const, sessionId: id };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "default",
    status: "live",
    host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: "stdio:2000000000",
      process: { pid: 2_000_000_000, startIdentity: "missing-wrapper" },
      eventCursor: 17,
      protocolVersion: "2.1.209",
      writerClaimEpoch: 4,
      activeTurnRef: "completed-review-turn",
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 4,
    claimOwner: `structured-host:${JSON.stringify({
      pid: process.pid,
      startIdentity: null,
    })}`,
    pendingAction: null,
  });
  await client.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: key,
      hostKind: "claude-broker",
      host: "hosted",
      turn: "running",
      provenance: "structured",
      accountId: "default",
      parentConversationId: null,
      cwd,
      artifactPath,
      capabilities: { steer: false, structuredAttention: true },
      activeTurnId: "completed-review-turn",
    },
  });
  const operationId = `kill_absent_wrapper_${id}`;
  await client.command({
    kind: "kill",
    operationId,
    idempotencyKey: operationId,
    conversationId: conversation.id,
    sessionKey: key,
  });
  await client.transitionOperation(operationId, "delivering");

  await bindStructuredDeliveryQueue([], { registry, client });

  expect((await client.operationStatus(operationId))?.receipt).toMatchObject({
    kind: "kill",
    status: "delivered",
  });
  expect(registry.snapshot().entries[`claude:${id}`]).toMatchObject({
    status: "dead",
    structuredHost: null,
    claimOwner: null,
    pendingAction: null,
  });
  /* The delivered kill receipt now converges the projection in the journal
     transaction itself (#367): a dead host reads idle, never unknown. */
  expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
    host: "dead",
    turn: "idle",
    activeTurnId: null,
  });
  expect(await client.effectBatch(["runtime.kill"], 0)).toEqual([]);
});

test.each([false, true])("a predecessor kill terminalizes without touching its live successor (predecessor alive: %s)", async (live) => {
  const predecessorId = crypto.randomUUID();
  const successorId = crypto.randomUUID();
  const cwd = path.join(sandbox, `successor-kill-${predecessorId}`);
  fs.mkdirSync(cwd, { recursive: true });
  const predecessorPath = path.join(cwd, `${predecessorId}.jsonl`);
  const successorPath = path.join(cwd, `${successorId}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const conversation = registry.ensureConversation("codex", predecessorPath, "codex-subscription");
  const child = live ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }) : null;
  if (child) await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  const exited = child ? new Promise<void>(resolve => { child.once("exit", () => resolve()); }) : null;
  try {
    const predecessorKey = { engine: "codex" as const, sessionId: predecessorId };
    registry.upsert({
      key: predecessorKey,
      artifactPath: predecessorPath,
      cwd,
      accountId: "codex-subscription",
      status: live ? "live" : "dead",
      host: null,
      structuredHost: child ? {
        kind: "codex-app-server", endpoint: `stdio:${child.pid}`, process: captureProcessIdentity(child.pid!),
        eventCursor: 1, protocolVersion: "fixture", writerClaimEpoch: 1, activeTurnRef: "first-turn",
        pendingAttention: [], activeFlags: [],
      } : null,
      claimEpoch: 1,
      claimOwner: null,
      pendingAction: null,
    });
    const resumed = beginLegacySpawnFixture(registry, {
      engine: "codex",
      cwd,
      accountId: "codex-subscription",
      conversationId: conversation.id,
      purpose: "resume-successor",
    });
    if (resumed.kind !== "created") throw new Error("successor receipt was unavailable");
    const successorKey = { engine: "codex" as const, sessionId: successorId };
    const settled = registry.settleSpawn(resumed.receipt.launchId, {
      key: successorKey,
      artifactPath: successorPath,
      cwd,
      accountId: "codex-subscription",
      status: "live",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "fake:successor",
        process: { pid: process.pid, startIdentity: "successor-process" },
        eventCursor: 1,
        protocolVersion: "fake-v1",
        writerClaimEpoch: 2,
        activeTurnRef: "successor-turn",
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 2,
      claimOwner: "structured-host:successor",
      pendingAction: null,
    });
    if (settled.kind !== "settled") throw new Error("successor settlement failed");
    const successorBefore = registry.snapshot().entries[`codex:${successorId}`];
    const operationId = `kill_${predecessorId}`;
    await client.command({
      kind: "kill",
      operationId,
      idempotencyKey: operationId,
      conversationId: conversation.id,
      sessionKey: predecessorKey,
    });
    const successorHost = new RoundTripHost("codex", successorPath, successorId);

    await bindStructuredDeliveryQueue([{ key: successorKey, host: successorHost }], { registry, client });

    expect((await client.operationStatus(operationId))?.receipt.status).toBe("delivered");
    expect(registry.snapshot().entries[`codex:${successorId}`]).toEqual(successorBefore);
    expect(successorHost.releaseCount).toBe(0);
    expect(hasStructuredDeliveryHost(successorKey)).toBeTrue();
    expect(journal.snapshot().sessions.find((session) => session.conversationId === conversation.id)).toMatchObject({
      sessionKey: successorKey,
      host: "hosted",
      hostKind: "codex-app-server",
    });
    expect(await client.effectBatch(["runtime.kill"], 0)).toEqual([]);
    if (child) {
      await exited;
      expect(procBackend.pidAlive(child.pid!)).toBeFalse();
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
});

test.each(["path", "conversationId", "lost-parent-settlement"])("kill by %s ends an unadopted live launch host and fences its queued first prompt", async (target) => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "unadopted-launch-kill-"));
  const id = crypto.randomUUID();
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, JSON.stringify({ type: "session_meta", payload: { id, cwd } }) + "\n");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  const exited = new Promise<void>(resolve => { child.once("exit", () => resolve()); });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const baseClient = runtimeClient(journal);
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "account-a" });
  if (begun.kind !== "created") throw new Error("launch receipt was unavailable");
  let lostSettlement = false;
  const client: RuntimeHostClient = {
    ...baseClient,
    transitionOperation: async (...args) => {
      if (target === "lost-parent-settlement" && !lostSettlement && args[0] === begun.receipt.launchId && args[1] === "failed") {
        lostSettlement = true;
        throw new RuntimeHostUnavailableError("runtime host request timed out");
      }
      return baseClient.transitionOperation(...args);
    },
  };
  const conversation = { id: begun.receipt.conversationId };
  const key = { engine: "codex" as const, sessionId: id };
  const identity = captureProcessIdentity(child.pid!);
  try {
    expect(registry.stageStructuredSpawn(begun.receipt.launchId, {
      key, artifactPath, cwd, accountId: "account-a", status: "live", host: null,
      structuredHost: { kind: "codex-app-server", endpoint: `stdio:${child.pid}`, process: identity,
        eventCursor: 1, protocolVersion: "fixture", writerClaimEpoch: 1, activeTurnRef: "first-turn",
        pendingAttention: [], activeFlags: [] },
      claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`, pendingAction: null,
    }).kind).toBe("settled");
    await client.command({ kind: "spawn", operationId: begun.receipt.launchId, idempotencyKey: begun.receipt.launchId,
      conversationId: conversation.id, engine: "codex", cwd, prompt: "the original launch prompt", accountId: "account-a" });
    await client.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: {
      conversationId: conversation.id, sessionKey: key, host: "hosted", hostKind: "codex-app-server",
      turn: "running", activeTurnId: "first-turn", provenance: "structured", accountId: "account-a", cwd, artifactPath,
    } });
    const sendId = `spawn_message_${begun.receipt.launchId}`;
    await client.command({ kind: "send", operationId: sendId, idempotencyKey: sendId,
      conversationId: conversation.id, text: "the original launch prompt", policy: "queue" });
    const killId = `kill_unadopted_${id}`;
    expect(procBackend.pidAlive(child.pid!)).toBeTrue();
    expect(registry.readOnlySnapshot().entries[`codex:${id}`]?.status).toBe("live");
    expect(await dispatchStructuredControl({ action: "kill", operationId: killId,
      path: target === "path" ? artifactPath : "", conversationId: target !== "path" ? conversation.id : "",
    }, { registry, client, enabled: () => true, kick: () => {} })).toMatchObject({ status: 202 });
    const binding = bindStructuredDeliveryQueue([], { registry, client });
    if (target === "lost-parent-settlement") await expect(binding).rejects.toThrow("runtime host request timed out");
    else await binding;
    if (target === "lost-parent-settlement") await Bun.sleep(1_100);
    await kickStructuredDeliveryQueue();
    expect((await client.operationStatus(killId))?.receipt.status).toBe("delivered");
    await exited;
    expect(registry.readOnlySnapshot().entries[`codex:${id}`]).toMatchObject({ status: "dead", structuredHost: null, claimOwner: null });
    expect((await client.operationStatus(sendId))?.receipt.status).toBe("failed");
    expect(journal.snapshot().sessions.find(session => session.conversationId === conversation.id)).toMatchObject({ host: "dead", turn: "idle" });
    await recoverPendingStructuredSpawns(registry, client);
    expect(registry.readOnlySnapshot().receipts[begun.receipt.launchId]?.state).toBe("failed");
    expect((await client.operationStatus(begun.receipt.launchId))?.receipt.status).toBe("failed");
    await kickStructuredDeliveryQueue();
    expect(await client.effectBatch(["runtime.spawn", "runtime.send", "runtime.kill"], 0)).toEqual([]);
  } finally {
    // Only the process created above is ours to clean up, even on the red run.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
  }
}, 15_000);

test("a queued kill waits when an unadopted structured process may still be live", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `live-kill-recovery-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId: id };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    status: "live",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:unadopted",
      process: { pid: process.pid, startIdentity: null },
      eventCursor: 1,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:unadopted",
    pendingAction: null,
  });
  const entryBefore = registry.snapshot().entries[`codex:${id}`];
  const operationId = `kill_${id}`;
  await client.command({
    kind: "kill",
    operationId,
    idempotencyKey: operationId,
    conversationId: conversation.id,
    sessionKey: key,
  });

  await bindStructuredDeliveryQueue([], { registry, client });

  expect((await client.operationStatus(operationId))?.receipt.status).toBe("queued");
  expect(registry.snapshot().entries[`codex:${id}`]).toEqual(entryBefore);
  expect(await client.effectBatch(["runtime.kill"], 0)).toHaveLength(1);
});

test("a partial structured kill retains child identity across a root-dead retry", async () => {
  const id = crypto.randomUUID();
  const cwd = fs.mkdtempSync(path.join(sandbox, `partial-kill-${id}-`));
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const childPidFile = path.join(cwd, "child.pid");
  const childScript = `require("node:fs").writeFileSync(process.env.CHILD_PID_FILE, String(process.pid)); setInterval(() => {}, 1000)`;
  const parentScript = `const { spawn } = require("node:child_process");\nspawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { detached: true, stdio: "ignore", env: process.env });\nsetInterval(() => {}, 1000);`;
  const root = spawn(process.execPath, ["-e", parentScript], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, CHILD_PID_FILE: childPidFile },
  });
  await new Promise<void>((resolve, reject) => { root.once("spawn", resolve); root.once("error", reject); });
  const rootExited = new Promise<void>(resolve => { root.once("exit", () => resolve()); });
  let childPid: number | null = null;
  await waitFor(() => {
    if (!fs.existsSync(childPidFile)) return false;
    childPid = Number(fs.readFileSync(childPidFile, "utf8"));
    return Number.isSafeInteger(childPid) && childPid! > 1;
  });
  const childIdentity = captureProcessIdentity(childPid!);
  const registryPath = path.join(cwd, "registry.json");
  const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId: id };
  const rootIdentity = captureProcessIdentity(root.pid!);
  registry.upsert({
    key, artifactPath, cwd, accountId: "codex-subscription", status: "live", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: `stdio:${root.pid}`, process: rootIdentity,
      eventCursor: 1, protocolVersion: "fixture", writerClaimEpoch: 1, activeTurnRef: "turn:live",
      pendingAttention: [], activeFlags: [] },
    claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`, pendingAction: null,
  });
  const operationId = `kill_partial_${id}`;
  await client.command({ kind: "kill", operationId, idempotencyKey: operationId, conversationId: conversation.id, sessionKey: key });
  const originalKill = process.kill.bind(process);
  let refuseChildSignals = true;
  let evidenceAtFirstSignal: ProcessIdentity[] | null = null;
  let failedRecoveryHost: RoundTripHost | null = null;
  const killSpy = spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
    if (evidenceAtFirstSignal === null && (signal === "SIGTERM" || signal === "SIGKILL")) {
      evidenceAtFirstSignal = registry.readOnlySnapshot().entries[`codex:${id}`]?.structuredTerminationSurvivors ?? [];
    }
    if (pid === childPid && refuseChildSignals && (signal === "SIGTERM" || signal === "SIGKILL")) {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    }
    return originalKill(pid, signal as NodeJS.Signals);
  }) as typeof process.kill);
  const severedNow = Date.now() + 91_000;
  const severedLiveness = {
    now: () => severedNow,
    uptimeSeconds: () => os.uptime() + 91,
    processCpuMs: () => 0,
    readTranscript: async () => ({
      lastEventAt: severedNow - 182_000,
      kind: "tool-call" as const,
      lastWriteAt: severedNow - 182_000,
      turn: "busy" as const,
    }),
  };
  expect(await conversationTurnLiveness(registry, conversation.id, severedLiveness)).toMatchObject({ state: "severed" });
  const registeredHost = Object.assign(new RoundTripHost("codex", artifactPath, id), {
    health: async (): Promise<HostState> => ({
      status: "active",
      sessionKey: id,
      endpoint: `stdio:${root.pid}`,
      pid: root.pid!,
      processStartIdentity: rootIdentity.startIdentity,
      eventCursor: 1,
      protocolVersion: "fixture",
      activeTurnRef: "turn:live",
      pendingAttention: [],
      activeFlags: [],
      account: { type: "chatgpt" as const, planType: "subscription" as const },
    }),
    release: async () => {
      if (procBackend.pidAlive(root.pid!)) originalKill(root.pid!, "SIGTERM");
      await rootExited;
    },
    releaseIfOwned: async (expected: ProcessIdentity) => {
      if (expected.pid !== rootIdentity.pid || expected.startIdentity !== rootIdentity.startIdentity) return false;
      await registeredHost.release();
      return true;
    },
  });
  try {
    await bindStructuredDeliveryQueue([{ key, host: registeredHost }], { registry, client }).catch(error => {
      expect(String(error)).toContain("the kill was refused");
    });
    for (let attempt = 0; attempt < 500; attempt += 1) {
      if (journal.operationResult(operationId)?.receipt.status === "queued"
        && !procBackend.pidAlive(root.pid!) && procBackend.pidAlive(childPid!)) break;
      await Bun.sleep(10);
    }
    expect((await client.operationStatus(operationId))?.receipt.status).toBe("queued");
    expect(procBackend.pidAlive(root.pid!)).toBeFalse();
    expect(procBackend.pidAlive(childPid!)).toBeTrue();
    expect((evidenceAtFirstSignal ?? []) as ProcessIdentity[]).toContainEqual(rootIdentity);
    expect((evidenceAtFirstSignal ?? []) as ProcessIdentity[]).toContainEqual(childIdentity);
    expect(registry.readOnlySnapshot().entries[`codex:${id}`]).toMatchObject({ status: "live", structuredHost: { process: rootIdentity } });
    expect(captureProcessIdentity(childPid!)).toEqual(childIdentity);
    const reopenedRegistry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
    expect(reopenedRegistry.readOnlySnapshot().entries[`codex:${id}`]?.structuredTerminationSurvivors).toContainEqual(childIdentity);
    expect(reopenedRegistry.claimStructuredHost(key, rootIdentity, { allowUnhosted: true })).toBeNull();

    let starts = 0;
    const recoveryHost = failedRecoveryHost = new RoundTripHost("codex", artifactPath, id);
    const recovered = await recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
      registry: reopenedRegistry,
      client,
      transportAvailable: () => true,
      resolveAccount: () => ({
        engine: "codex",
        accountId: "codex-subscription",
        kind: "managed",
        home: cwd,
        transcriptRoot: cwd,
        env: { NODE_ENV: "test" },
      }),
      spawn: input => spawnStructuredConversation(input, {
        startHost: async () => { starts += 1; return recoveryHost; },
        bindHost: async (targetRegistry, targetKey, runningHost, claimOwner, claimEpoch) => {
          const state = await runningHost.health();
          targetRegistry.setStructuredHostClaimed(targetKey, {
            kind: "codex-app-server",
            endpoint: state.endpoint,
            process: rootIdentity,
            eventCursor: state.eventCursor,
            protocolVersion: state.protocolVersion,
            writerClaimEpoch: claimEpoch,
            activeTurnRef: state.activeTurnRef,
            pendingAttention: state.pendingAttention,
            activeFlags: state.activeFlags,
          }, "idle", claimOwner, claimEpoch);
          return () => {};
        },
        publishHost: async (targetKey, runningHost) => {
          await bindStructuredDeliveryQueue([{ key: targetKey, host: runningHost }], { registry: reopenedRegistry, client });
          return async () => {};
        },
        processIdentity: () => rootIdentity,
      }),
      processIdentity: () => rootIdentity,
      requestDeliveryDrain: () => {},
    });
    expect(recovered).toBeNull();
    expect(starts).toBe(0);
    expect(procBackend.pidAlive(childPid!)).toBeTrue();
    expect(reopenedRegistry.readOnlySnapshot().entries[`codex:${id}`]?.structuredTerminationSurvivors).toContainEqual(childIdentity);

    refuseChildSignals = false;
    await Bun.sleep(1_100);
    await bindStructuredDeliveryQueue([], { registry: reopenedRegistry, client });
    await kickStructuredDeliveryQueue();

    expect(procBackend.pidAlive(childPid!)).toBeFalse();
    expect((await client.operationStatus(operationId))?.receipt.status).toBe("delivered");
    expect(reopenedRegistry.readOnlySnapshot().entries[`codex:${id}`]).toMatchObject({ status: "dead", structuredHost: null, structuredTerminationSurvivors: [] });
    expect(killSpy.mock.calls.filter(([pid]) => pid === childPid).length).toBeGreaterThan(0);
  } finally {
    killSpy.mockRestore();
    if (procBackend.pidAlive(childPid!)) originalKill(childPid!, "SIGKILL");
    if (procBackend.pidAlive(root.pid!)) originalKill(root.pid!, "SIGKILL");
    await rootExited;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    await failedRecoveryHost?.release();
    journal.close();
  }
}, 20_000);

test("a queued kill waits through a processless structured adoption claim", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `claimed-kill-recovery-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId: id };
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId: "codex-subscription",
    status: "unhosted",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:pending",
      process: null,
      eventCursor: 0,
      protocolVersion: null,
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:adopting",
    pendingAction: null,
  });
  const entryBefore = registry.snapshot().entries[`codex:${id}`];
  const operationId = `kill_${id}`;
  await client.command({
    kind: "kill",
    operationId,
    idempotencyKey: operationId,
    conversationId: conversation.id,
    sessionKey: key,
  });

  await bindStructuredDeliveryQueue([], { registry, client });

  expect((await client.operationStatus(operationId))?.receipt.status).toBe("queued");
  expect(registry.snapshot().entries[`codex:${id}`]).toEqual(entryBefore);
  expect(await client.effectBatch(["runtime.kill"], 0)).toHaveLength(1);
});

describe.each(["codex", "claude"] as const)("%s structured spawn round trip", (engine) => {
  test("spawn, send, question, answer, interrupt, resume, and kill use one pane-less host", async () => {
    const id = crypto.randomUUID();
    const cwd = path.join(sandbox, `${engine}-${id}`);
    fs.mkdirSync(cwd, { recursive: true });
    const artifactPath = path.join(cwd, `${id}.jsonl`);
    const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeClient(journal);
    await bindStructuredDeliveryQueue([], { registry, client });
    const model = engine === "codex" ? "gpt-5.6-luna" : "claude-sonnet-4-6";
    const launchProfile = emptyLaunchProfile({ cwd, model });
    const begun = beginLegacySpawnFixture(registry, {
      engine,
      cwd,
      accountId: `${engine}-subscription`,
      launchProfile,
      clientAttemptId: `attempt_${id}`,
      requestDigest: id.replaceAll("-", "").padEnd(64, "0").slice(0, 64),
    });
    if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
    const spec: ResumeSpec = { command: engine, cwd, windowName: `test-${engine}`, engine, transcript: artifactPath, launchProfile };
    const account: AccountContext = {
      engine,
      accountId: `${engine}-subscription`,
      kind: "managed",
      home: path.join(cwd, "account"),
      transcriptRoot: cwd,
      env: { NODE_ENV: "test" },
    };
    const host = new RoundTripHost(engine, artifactPath, id);
    const hostProcess = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
    const hostProcessIdentity = captureProcessIdentity(hostProcess.pid);
    if (!hostProcessIdentity) throw new Error("round-trip host process identity is unavailable");
    ownedFixtureCleanup.push(async () => {
      if (hostProcess.exitCode === null) hostProcess.kill("SIGKILL");
      await hostProcess.exited;
    });
    const hostHealth = host.health.bind(host);
    const hostRelease = host.release.bind(host);
    Object.assign(host, {
      health: async (): Promise<HostState> => ({
        ...await hostHealth(),
        pid: hostProcess.pid,
        processStartIdentity: hostProcessIdentity.startIdentity,
      }),
      release: async () => {
        if (hostProcess.exitCode === null) hostProcess.kill("SIGTERM");
        await hostProcess.exited;
        await hostRelease();
      },
      releaseIfOwned: async (expected: ProcessIdentity) => {
        if (expected.pid !== hostProcessIdentity.pid || expected.startIdentity !== hostProcessIdentity.startIdentity) return false;
        await host.release();
        return true;
      },
    });

    const response = await spawnStructuredConversation({
      engine,
      receipt: begun.receipt,
      spec,
      account,
      "prompt": "initial prompt",
      registry,
      client,
    }, {
      startHost: async (input) => {
        expect(input.spec.launchProfile?.model).toBe(model);
        return host;
      },
      bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(key, {
          kind: engine === "codex" ? "codex-app-server" : "claude-broker",
          endpoint: state.endpoint,
          process: state.pid ? hostProcessIdentity : null,
          eventCursor: state.eventCursor,
          protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch,
          activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention,
          activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
    });

    expect(response).toMatchObject({ launched: true, target: null, path: artifactPath, state: "settled" });
    if (engine === "claude") {
      expect(response).toMatchObject({ effectivePermissionMode: "default" });
      /* Bypass acceptance readiness lands in the managed home before runtime
         admission, so no launch can wait at an interactive acceptance gate. */
      const homeState = JSON.parse(fs.readFileSync(path.join(account.home, ".claude.json"), "utf8")) as {
        bypassPermissionsModeAccepted?: boolean;
        projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
      };
      expect(homeState.bypassPermissionsModeAccepted).toBeTrue();
      expect(homeState.projects?.[cwd]?.hasTrustDialogAccepted).toBeTrue();
    }
    expect(registry.snapshot().receipts[begun.receipt.launchId]?.pane).toBeNull();
    await waitFor(() => host.sent.length === 1);
    host.finishTurn();

    const sent = await enqueueStructuredMessage({
      path: artifactPath,
      conversationId: response.conversationId,
      clientMessageId: `message_${id}`,
      text: "viewer send",
      hasImages: false,
    }, { client: () => client, registry: () => registry, enabled: () => true });
    expect(sent?.ok).toBeTrue();
    await waitFor(() => host.sent.some((entry) => entry.text === "viewer send"));

    host.ask("question-one");
    await waitFor(() => journal.snapshot().attentions.some((attention) => attention.id === "question-one"));
    const resolution = engine === "codex"
      ? { answers: { scope: { answers: ["Yes"] } } }
      : { behavior: "allow", updatedInput: { questions: [{ header: "Scope", question: "Continue?", options: [{ label: "Yes" }] }], answers: { "Continue?": "Yes" } } };
    await client.command({
      kind: "answer",
      operationId: `answer_${id}`,
      idempotencyKey: `answer_${id}`,
      conversationId: response.conversationId,
      attentionId: "question-one",
      resolution,
    });
    await kickStructuredDeliveryQueue();
    await waitFor(() => host.answers.length === 1);
    expect(host.answers[0]).toEqual({ id: "question-one", value: resolution });

    host.finishTurn();
    await enqueueStructuredMessage({
      path: artifactPath,
      conversationId: response.conversationId,
      clientMessageId: `slow_${id}`,
      text: "deliberately slow fake-host turn",
      hasImages: false,
    }, { client: () => client, registry: () => registry, enabled: () => true });
    await waitFor(() => host.sent.some((entry) => entry.text === "deliberately slow fake-host turn"));
    const slowTurn = (await host.health()).activeTurnRef!;
    await client.command({
      kind: "interrupt",
      operationId: `interrupt_${id}`,
      idempotencyKey: `interrupt_${id}`,
      conversationId: response.conversationId,
      turnId: slowTurn,
    });
    await kickStructuredDeliveryQueue();
    await waitFor(() => host.interrupts.includes(slowTurn));

    await enqueueStructuredMessage({
      path: artifactPath,
      conversationId: response.conversationId,
      clientMessageId: `resume_${id}`,
      text: "resume after interrupt",
      hasImages: false,
    }, { client: () => client, registry: () => registry, enabled: () => true });
    await waitFor(() => host.sent.some((entry) => entry.text === "resume after interrupt"));
    expect(host.sent.map((entry) => entry.text)).toEqual([
      "initial prompt",
      "viewer send",
      "deliberately slow fake-host turn",
      "resume after interrupt",
    ]);

    const pendingAfterKillId = `pending_after_kill_${id}`;
    await enqueueStructuredMessage({
      path: artifactPath,
      conversationId: response.conversationId,
      clientMessageId: pendingAfterKillId,
      text: "must stay queued after kill",
      hasImages: false,
      policy: "queue",
    }, { client: () => client, registry: () => registry, enabled: () => true });
    expect(host.sent.some((entry) => entry.text === "must stay queued after kill")).toBeFalse();

    const killOperationId = `kill_${id}`;
    const secondKillOperationId = `kill_again_${id}`;
    const kill = await dispatchStructuredControl({ path: artifactPath, conversationId: response.conversationId, action: "kill" }, {
      registry,
      client,
      operationId: () => killOperationId,
      kick: () => {},
      enabled: () => true,
    });
    expect(kill).toMatchObject({ status: 202, body: { ok: true, structured: true, operationId: killOperationId } });
    const secondKill = await dispatchStructuredControl({ path: artifactPath, conversationId: response.conversationId, action: "kill" }, {
      registry,
      client,
      operationId: () => secondKillOperationId,
      kick: () => {},
      enabled: () => true,
    });
    expect(secondKill).toMatchObject({ status: 202, body: { ok: true, structured: true, operationId: secondKillOperationId } });
    await completesWithin(kickStructuredDeliveryQueue(), "structured kill did not complete");
    await waitFor(() => host.releaseCount === 1);

    expect(hasStructuredDeliveryHost({ engine, sessionId: id })).toBeFalse();
    expect(registry.snapshot().entries[`${engine}:${id}`]).toMatchObject({
      status: "dead",
      host: null,
      structuredHost: null,
      claimOwner: null,
      pendingAction: null,
    });
    expect((await client.operationStatus(killOperationId))?.receipt).toMatchObject({
      kind: "kill",
      status: "delivered",
    });
    expect((await client.operationStatus(secondKillOperationId))?.receipt).toMatchObject({
      kind: "kill",
      status: "delivered",
    });
    expect(await client.effectBatch(["runtime.kill"], 0)).toEqual([]);
    expect(journal.snapshot().sessions.find((session) => session.conversationId === response.conversationId)).toMatchObject({
      host: "dead",
    });
    await completesWithin(kickStructuredDeliveryQueue(), "structured delivery queue stayed wedged after kill");
    expect(host.sent.some((entry) => entry.text === "must stay queued after kill")).toBeFalse();

    // Resume the stopped conversation on its existing native identity/profile.
    // Both hosts are injected, and the transcript's bytes must survive unchanged.
    const history = fs.readFileSync(artifactPath, "utf8");
    const resumeReceipt = beginLegacySpawnFixture(registry, {
      engine, cwd, transport: "structured", accountId: account.accountId,
      conversationId: begun.receipt.conversationId, purpose: "resume-successor",
      expectedArtifactPath: artifactPath, launchProfile,
    });
    if (resumeReceipt.kind !== "created") throw new Error("resume receipt unavailable");
    const successor = new RoundTripHost(engine, artifactPath, id);
    const resumed = await spawnStructuredConversation({
      engine, receipt: resumeReceipt.receipt, spec, account, prompt: "", registry, client,
    }, {
      startHost: async (input) => {
        expect(input.spec.launchProfile?.model).toBe(model);
        return successor;
      },
      bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(key, {
          kind: engine === "codex" ? "codex-app-server" : "claude-broker",
          endpoint: state.endpoint,
          process: state.pid ? { pid: state.pid, startIdentity: state.processStartIdentity } : null,
          eventCursor: state.eventCursor, protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch, activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      processIdentity: () => ({ pid: process.pid, startIdentity: "successor-process" }),
    });
    expect(resumed).toMatchObject({ conversationId: response.conversationId, path: artifactPath, state: "settled" });
    expect(registry.snapshot().entries[`${engine}:${id}`]).toMatchObject({ accountId: account.accountId, launchProfile: { model } });
    expect(fs.readFileSync(artifactPath, "utf8")).toBe(history);
    expect(host.releaseCount).toBe(1);

  });
});

test("structured spawn fails loudly when Codex omits the transcript-path capability", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `codex-gap-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, accountId: "codex-subscription", launchProfile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const host = new RoundTripHost("codex", path.join(cwd, `${id}.jsonl`), id);
  Object.defineProperty(host, "identity", { value: { threadId: id, path: null } });

  await expect(spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "gap", engine: "codex", launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "prompt",
    registry,
    client,
  }, { startHost: async () => host })).rejects.toThrow("app-server returned no transcript path");

  expect(registry.snapshot().receipts[begun.receipt.launchId]?.state).toBe("failed");
  expect(journal.operationResult(begun.receipt.launchId)?.receipt).toMatchObject({ status: "failed", reason: expect.stringContaining("transcript path") });
});

test("issue 367: four simultaneous structured Claude launches admit past transient runtime socket timeouts", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `concurrent-admission-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  /* Production: launches 6799487f/90d9d097/feee9a74/875ef8e1 all became
     terminal retry-safe failures on their first "runtime host request timed
     out". The admission command is idempotent by launch id, so a transport
     timeout must be retried instead of minting a failed receipt. */
  const timedOutOnce = new Set<string>();
  const flakyClient = {
    ...client,
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (command.kind === "spawn" && command.operationId && !timedOutOnce.has(command.operationId)) {
        timedOutOnce.add(command.operationId);
        throw new RuntimeHostUnavailableError("runtime host request timed out");
      }
      return client.command(command);
    },
  } as RuntimeHostClient;

  const launchProfile = emptyLaunchProfile({ cwd, permissionMode: "bypassPermissions" });
  const launches = Array.from({ length: 4 }, (_, index) => {
    const begun = beginLegacySpawnFixture(registry, {
      engine: "claude",
      cwd,
      transport: "structured",
      accountId: `claude-account-${index}`,
      launchProfile,
    });
    if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
    const sessionId = crypto.randomUUID();
    const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
    return { receipt: begun.receipt, host: new RoundTripHost("claude", artifactPath, sessionId), artifactPath };
  });

  const responses = await Promise.all(launches.map(({ receipt, host, artifactPath }) =>
    spawnStructuredConversation({
      engine: "claude",
      receipt,
      spec: { command: "claude", cwd, windowName: "fable", engine: "claude", transcript: artifactPath, launchProfile },
      account: { engine: "claude", accountId: receipt.accountId ?? "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "",
      registry,
      client: flakyClient,
    }, {
      startHost: async () => host,
      bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(key, {
          kind: "claude-broker",
          endpoint: state.endpoint,
          process: { pid: process.pid, startIdentity: "test-process" },
          eventCursor: state.eventCursor,
          protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch,
          activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention,
          activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      publishHost: async () => async () => {},
      processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
    })));

  expect(timedOutOnce.size).toBe(4);
  for (const [index, response] of responses.entries()) {
    expect(response).toMatchObject({ launched: true, state: "settled", initialMessage: "delivered" });
    const receipt = registry.snapshot().receipts[launches[index]!.receipt.launchId];
    expect(receipt?.state).toBe("completed");
    const operation = journal.operationResult(launches[index]!.receipt.launchId);
    expect(operation?.receipt.status).toBe("delivered");
  }
  journal.close();
});

test("issue 367: admission retry replays only transport failures", async () => {
  const attempts: number[] = [];
  let calls = 0;
  await expect(withRuntimeAdmissionRetry(async () => {
    calls += 1;
    if (calls < 3) throw new RuntimeHostUnavailableError("runtime host request timed out");
    return "admitted";
  }, { sleep: async (ms) => { attempts.push(ms); } })).resolves.toBe("admitted");
  expect(calls).toBe(3);
  expect(attempts).toEqual([250, 500]);

  await expect(withRuntimeAdmissionRetry(async () => {
    throw new RuntimeHostUnavailableError("runtime host request timed out");
  }, { sleep: async () => {} })).rejects.toThrow("runtime host request timed out");

  let deterministicCalls = 0;
  await expect(withRuntimeAdmissionRetry(async () => {
    deterministicCalls += 1;
    throw new RuntimeHostUnavailableError("idempotency key already belongs to another request", "conflict");
  }, { sleep: async () => {} })).rejects.toThrow("idempotency key already belongs to another request");
  expect(deterministicCalls).toBe(1);
});

test("issue 367: a launch failing before identity staging retires its registering placeholder", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `placeholder-retire-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd });
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, transport: "structured", launchProfile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");

  await expect(spawnStructuredConversation({
    engine: "claude",
    receipt: begun.receipt,
    spec: { command: "claude", cwd, windowName: "fable", engine: "claude", launchProfile },
    account: { engine: "claude", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "Implement",
    registry,
    client,
  }, {
    startHost: async () => { throw new Error("Claude stream hosting requires a claude.ai subscription login"); },
    processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
  })).rejects.toThrow("Claude stream hosting requires a claude.ai subscription login");

  const session = journal.snapshot().sessions.find((candidate) => candidate.conversationId === begun.receipt.conversationId);
  expect(session).toMatchObject({ host: "dead", turn: "idle", activeTurnId: null });
  expect(journal.operationResult(begun.receipt.launchId)?.receipt.status).toBe("failed");
  expect(registry.snapshot().receipts[begun.receipt.launchId]?.state).toBe("failed");
  journal.close();
});

test("issue 367: startup recovery closes a queued runtime spawn whose durable receipt already failed", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `startup-registering-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd });
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, transport: "structured", launchProfile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");

  /* Production shape: the admission command landed in the journal, the Viewer
     then failed the durable receipt, and its terminal transition to the
     runtime host timed out. The row sat registering/unknown through the
     hostEpoch 43 restart. */
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "claude",
    cwd,
    "prompt": "Implement",
  });
  registry.failSpawn(begun.receipt.launchId, "runtime host request timed out");
  expect(journal.snapshot().sessions[0]).toMatchObject({ host: "registering", turn: "unknown" });

  await recoverPendingStructuredSpawns(registry, client);

  expect(journal.operationResult(begun.receipt.launchId)?.receipt.status).toBe("failed");
  expect(journal.snapshot().sessions[0]).toMatchObject({ host: "dead", turn: "idle", activeTurnId: null });

  /* The pass is idempotent across repeated startups. */
  await recoverPendingStructuredSpawns(registry, client);
  expect(journal.snapshot().sessions[0]).toMatchObject({ host: "dead", turn: "idle" });
  journal.close();
});

test("issue 367: a post-kill relaunch that exhausts admission never leaves a live queued placeholder", async () => {
  const killedId = crypto.randomUUID();
  const cwd = path.join(sandbox, `post-kill-relaunch-${killedId}`);
  fs.mkdirSync(cwd, { recursive: true });
  const killedPath = path.join(cwd, `${killedId}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);

  /* Production 2026-07-18: completed structured Fable #156 was killed through
     /api/conversation-host and its OS PID exited; the delivered kill must leave a dead/idle
     projection behind. */
  const killedConversation = registry.ensureConversation("claude", killedPath, "default");
  await client.append({
    scope: { type: "session", id: killedConversation.id },
    kind: "session-status",
    payload: {
      conversationId: killedConversation.id,
      sessionKey: { engine: "claude", sessionId: killedId },
      hostKind: "claude-broker",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-156",
      provenance: "structured",
      artifactPath: killedPath,
      capabilities: { steer: false, structuredAttention: true },
    },
  });
  await client.command({
    kind: "kill",
    operationId: `kill_${killedId}`,
    idempotencyKey: `kill_${killedId}`,
    conversationId: killedConversation.id,
    sessionKey: { engine: "claude", sessionId: killedId },
  });
  await client.transitionOperation(`kill_${killedId}`, "delivering");
  await client.transitionOperation(`kill_${killedId}`, "delivered");
  expect(journal.snapshot().sessions.find((session) => session.conversationId === killedConversation.id))
    .toMatchObject({ host: "dead", turn: "idle", activeTurnId: null });

  /* The next pipeline launch (78a584be shape) hit "runtime host request timed
     out" on every admission attempt. The durable receipt must converge to a
     terminal retry-safe failure — /api/files kept reporting it as live
     structured_spawn_queued with no PID, no session, and no transcript. */
  const launchProfile = emptyLaunchProfile({ cwd, permissionMode: "bypassPermissions" });
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, transport: "structured", launchProfile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  let admissionAttempts = 0;
  let clock = 0;
  const deadClient = {
    ...client,
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (command.kind === "kill") return client.command(command);
      admissionAttempts += 1;
      throw new RuntimeHostUnavailableError("runtime host request timed out");
    },
    transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => {
      if (args[1] === "failed") throw new RuntimeHostUnavailableError("runtime host request timed out");
      return client.transitionOperation(...args);
    },
  } as RuntimeHostClient;

  await expect(spawnStructuredConversation({
    engine: "claude",
    receipt: begun.receipt,
    spec: { command: "claude", cwd, windowName: "fable", engine: "claude", launchProfile },
    account: { engine: "claude", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "Implement the stage",
    registry,
    client: deadClient,
  }, {
    startHost: async () => { throw new Error("admission never reached host start"); },
    processIdentity: () => ({ pid: process.pid, startIdentity: "test-process" }),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  })).rejects.toThrow("runtime host request timed out");

  /* Admission retries until its deadline (#2058), then gives up. */
  expect(admissionAttempts).toBeGreaterThan(3);
  expect(clock).toBeLessThanOrEqual(ADMISSION_RETRY_DEADLINE_MS);
  const failed = registry.snapshot().receipts[begun.receipt.launchId];
  expect(failed).toMatchObject({ state: "failed", key: null, artifactPath: null });
  expect(failed?.error).toContain("structured spawn runtime host is unavailable");
  /* No placeholder session may survive for the failed launch: the admission
     command never landed, so the runtime snapshot must not show the
     conversation at all — and the replay reconciler reports the failure. */
  expect(journal.snapshot().sessions.find((session) => session.conversationId === begun.receipt.conversationId))
    .toBeUndefined();
  const reconciled = await reconcileStructuredSpawnReplay(begun.receipt.launchId, registry, client);
  expect(reconciled.initialMessage).toBe("failed");
  expect(reconciled.state).toBe("failed");
  journal.close();
});

/** A Claude child that exited terminally: the CLI printed its diagnostic and
    died before the broker could deliver anything (issue #1071). */
class TerminallyExitedClaudeHost extends RoundTripHost {
  diagnostic = "No conversation found with session ID: <redacted>";
  override async health(): Promise<HostState> {
    return { ...(await super.health()), status: "dead" };
  }

  terminalExitReason(): string | null {
    return terminalClaudeExitReason(this.diagnostic);
  }
}

test("issue 1071: a retried fresh launch keeps its pre-allocated id until the session exists", () => {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `never-created-${sessionId}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const launchProfile = emptyLaunchProfile({ cwd });
  const conversation = registry.ensureConversation("claude", artifactPath, "claude-subscription");
  const begun = beginLegacySpawnFixture(registry, {
    engine: "claude",
    cwd,
    transport: "structured",
    accountId: "claude-subscription",
    conversationId: conversation.id,
    purpose: "resume-successor",
    expectedArtifactPath: artifactPath,
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const spec: ResumeSpec = { command: "claude", cwd, windowName: "resume", engine: "claude", transcript: artifactPath, launchProfile };

  /* The first execution was lost, so the pre-allocated id names no session:
     the CLI never wrote a transcript for it. The retry re-runs the fresh form
     under the SAME id instead of resuming something the CLI would refuse. */
  expect(structuredClaudeLaunchForm({ receipt: begun.receipt, registry, spec }))
    .toEqual({ kind: "fresh", sessionId });

  /* A broker that opened and died inside the promote window leaves an event
     cursor on the registry row — its own idle emit, not proof that Claude
     created the session. A missing transcript still means a fresh launch. */
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key: { engine: "claude", sessionId },
    artifactPath,
    cwd,
    accountId: "claude-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 1,
      protocolVersion: null,
      writerClaimEpoch: 0,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  expect(structuredClaudeLaunchForm({ receipt: begun.receipt, registry, spec }))
    .toEqual({ kind: "fresh", sessionId });

  fs.writeFileSync(artifactPath, "");
  expect(structuredClaudeLaunchForm({ receipt: begun.receipt, registry, spec }))
    .toEqual({ kind: "resume", sessionId });
});

test.each([
  { diagnostic: "No conversation found with session ID: <redacted>", reason: "no conversation with this session id", suffix: "000000001071" },
  { diagnostic: "--dangerously-skip-permissions cannot be used with root/sudo privileges", reason: "the Claude CLI refused bypass permissions under root", suffix: "000000003205" },
])("a terminal CLI exit fails the launch receipt with its cause: $reason", async ({ diagnostic, reason, suffix }) => {
  const sessionId = `00000000-0000-4000-8000-${suffix}`;
  const cwd = path.join(sandbox, `terminal-exit-${sessionId}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd });
  const host = new TerminallyExitedClaudeHost("claude", artifactPath, sessionId);
  host.diagnostic = diagnostic;
  const begun = beginLegacySpawnFixture(registry, {
    engine: "claude",
    cwd,
    transport: "structured",
    accountId: "claude-subscription",
    launchProfile,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");

  try {
    await expect(spawnStructuredConversation({
      engine: "claude",
      receipt: begun.receipt,
      spec: { command: "claude", cwd, windowName: "terminal", engine: "claude", transcript: artifactPath, launchProfile },
      account: { engine: "claude", accountId: "claude-subscription", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "build the stage",
      registry,
      client,
    }, {
      startHost: async () => host,
      bindHost: async () => () => {},
      publishHost: async () => async () => {},
      deliverFirst: async () => {
        throw new StructuredInitialMessageTimeoutError(
          `structured initial message remained queued for ${INITIAL_MESSAGE_TIMEOUT_MS}ms`,
        );
      },
      processIdentity: () => ({ pid: process.pid, startIdentity: "terminal-exit-host" }),
    })).rejects.toThrow(reason);

    const failed = registry.snapshot().receipts[begun.receipt.launchId]!;
    expect(failed.state).toBe("failed");
    expect(failed.error).toContain(reason);
    /* The caller reads a terminal, retry-safe receipt and can resubmit. */
    expect(spawnResponseForReceipt(failed, failed.artifactPath, { structured: true }))
      .toMatchObject({ state: "failed", initialMessage: "failed", retrySafe: true });
    expect((await client.operationStatus(begun.receipt.launchId))?.receipt)
      .toMatchObject({ status: "failed", reason: expect.stringContaining(reason) });
  } finally {
    journal.close();
  }
});

test("issue 1071: startup fails a queued launch its replacement already superseded", async () => {
  const staleSessionId = crypto.randomUUID();
  const independentSessionId = crypto.randomUUID();
  const freshSessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `superseded-${staleSessionId}`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd });
  const structuredHost = (process: { pid: number; startIdentity: string } | null) => ({
    kind: "claude-broker" as const,
    endpoint: process ? "stdio:live" : "stdio:released",
    process,
    eventCursor: 0,
    protocolVersion: null,
    writerClaimEpoch: 0,
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
  });

  /* The launch the previous generation accepted: an identity was staged, the
     engine session was never created, and its runtime operation is queued. */
  const stale = beginLegacySpawnFixture(registry, {
    engine: "claude",
    cwd,
    transport: "structured",
    accountId: "claude-subscription",
    role: "builder",
    requestDigest: "digest-build-the-stage",
    launchProfile,
  });
  if (stale.kind !== "created") throw new Error("queued spawn receipt was unavailable");
  registry.stageStructuredSpawn(stale.receipt.launchId, {
    key: { engine: "claude", sessionId: staleSessionId },
    artifactPath: path.join(cwd, `${staleSessionId}.jsonl`),
    cwd,
    accountId: "claude-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: structuredHost(null),
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  await client.command({
    kind: "spawn",
    operationId: stale.receipt.launchId,
    idempotencyKey: stale.receipt.launchId,
    conversationId: stale.receipt.conversationId,
    engine: "claude",
    cwd,
    "prompt": "build the stage",
    accountId: "claude-subscription",
    parentConversationId: null,
  });
  expect((await client.operationStatus(stale.receipt.launchId))?.receipt.status).toBe("queued");

  /* An independent launch into the same worktree under the same role: its
     request identity differs, so it replaces nothing and must survive. */
  const independent = beginLegacySpawnFixture(registry, {
    engine: "claude",
    cwd,
    transport: "structured",
    accountId: "claude-subscription",
    role: "builder",
    requestDigest: "digest-review-the-stage",
    launchProfile,
  });
  if (independent.kind !== "created") throw new Error("independent spawn receipt was unavailable");
  registry.stageStructuredSpawn(independent.receipt.launchId, {
    key: { engine: "claude", sessionId: independentSessionId },
    artifactPath: path.join(cwd, `${independentSessionId}.jsonl`),
    cwd,
    accountId: "claude-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: structuredHost(null),
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });

  /* The operator's resubmission of the SAME launch under a fresh idempotency
     key — same request digest — now running. */
  const fresh = beginLegacySpawnFixture(registry, {
    engine: "claude",
    cwd,
    transport: "structured",
    accountId: "claude-subscription",
    role: "builder",
    requestDigest: "digest-build-the-stage",
    launchProfile,
  });
  if (fresh.kind !== "created") throw new Error("replacement spawn receipt was unavailable");
  registry.stageStructuredSpawn(fresh.receipt.launchId, {
    key: { engine: "claude", sessionId: freshSessionId },
    artifactPath: path.join(cwd, `${freshSessionId}.jsonl`),
    cwd,
    accountId: "claude-subscription",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: structuredHost({ pid: process.pid, startIdentity: "fresh-builder" }),
    claimEpoch: 1,
    claimOwner: "structured-claim:fresh-builder",
    pendingAction: "spawn",
  });
  expect(registry.finalizeStructuredSpawn(fresh.receipt.launchId).kind).toBe("settled");

  /* The stale receipt's admission owner is this very process, which is alive
     for the whole test: a promote overlaps the generations, so replacement
     evidence has to outrank a live owner or the duplicate survives (#1071). */
  expect(registry.snapshot().receipts[stale.receipt.launchId]!.admissionOwner?.pid).toBe(process.pid);

  try {
    await recoverPendingStructuredSpawns(registry, client);

    const superseded = registry.snapshot().receipts[stale.receipt.launchId]!;
    expect(superseded.state).toBe("failed");
    expect(superseded.error).toContain("superseded by a newer launch");
    expect((await client.operationStatus(stale.receipt.launchId))?.receipt)
      .toMatchObject({ status: "failed", reason: expect.stringContaining("superseded by a newer launch") });
    /* The running replacement is never touched by the re-validation pass. */
    expect(registry.snapshot().receipts[fresh.receipt.launchId]!.state).toBe("completed");
    /* Neither is the independent launch that merely shares the worktree. */
    const survivor = registry.snapshot().receipts[independent.receipt.launchId]!;
    expect(survivor.error ?? "").not.toContain("superseded");
    expect(survivor.state).not.toBe("failed");
  } finally {
    journal.close();
  }
});

test("issue 1071: a stage retry supersedes its queued predecessor even though its request digest differs", async () => {
  const attempt1SessionId = crypto.randomUUID();
  const attempt2SessionId = crypto.randomUUID();
  const independentSessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `stage-retry-${attempt1SessionId}`);
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd });
  const structuredHost = (process: { pid: number; startIdentity: string } | null) => ({
    kind: "claude-broker" as const,
    endpoint: process ? "stdio:live" : "stdio:released",
    process,
    eventCursor: 0,
    protocolVersion: null,
    writerClaimEpoch: 0,
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
  });

  /* Attempt 1: the stage launch the previous generation accepted, staged but
     never hosted, its runtime operation still queued. */
  const attempt1 = beginLegacySpawnFixture(registry, {
    engine: "claude",
    cwd,
    transport: "structured",
    accountId: "claude-subscription",
    role: "builder",
    requestDigest: "digest-stage-attempt-1",
    launchProfile,
  });
  if (attempt1.kind !== "created") throw new Error("attempt 1 receipt was unavailable");
  registry.stageStructuredSpawn(attempt1.receipt.launchId, {
    key: { engine: "claude", sessionId: attempt1SessionId },
    artifactPath: path.join(cwd, `${attempt1SessionId}.jsonl`),
    cwd,
    accountId: "claude-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: structuredHost(null),
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  await client.command({
    kind: "spawn",
    operationId: attempt1.receipt.launchId,
    idempotencyKey: attempt1.receipt.launchId,
    conversationId: attempt1.receipt.conversationId,
    engine: "claude",
    cwd,
    "prompt": "run the stage",
    accountId: "claude-subscription",
    parentConversationId: null,
  });
  expect((await client.operationStatus(attempt1.receipt.launchId))?.receipt.status).toBe("queued");

  /* An unrelated launch into the same worktree under the same role: it names
     no predecessor and shares no digest, so it must survive untouched. */
  const independent = beginLegacySpawnFixture(registry, {
    engine: "claude",
    cwd,
    transport: "structured",
    accountId: "claude-subscription",
    role: "builder",
    requestDigest: "digest-independent-stage",
    launchProfile,
  });
  if (independent.kind !== "created") throw new Error("independent receipt was unavailable");
  registry.stageStructuredSpawn(independent.receipt.launchId, {
    key: { engine: "claude", sessionId: independentSessionId },
    artifactPath: path.join(cwd, `${independentSessionId}.jsonl`),
    cwd,
    accountId: "claude-subscription",
    launchProfile,
    status: "dead",
    host: null,
    structuredHost: structuredHost(null),
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });

  /* Attempt 2: the stage retry. It names attempt 1 as the conversation it
     terminally retires, and because that name is folded into the launch shape
     its request digest is NOT attempt 1's — the explicit edge is the only
     evidence that links the two. */
  const attempt2 = beginLegacySpawnFixture(registry, {
    engine: "claude",
    cwd,
    transport: "structured",
    accountId: "claude-subscription",
    role: "builder",
    requestDigest: "digest-stage-attempt-2",
    supersedes: attempt1.receipt.conversationId,
    supersedesReason: "stage-retry",
    launchProfile,
  });
  if (attempt2.kind !== "created") throw new Error("attempt 2 receipt was unavailable");
  expect(attempt2.receipt.requestDigest).not.toBe(attempt1.receipt.requestDigest);
  expect(attempt2.receipt.supersedes?.conversationId).toBe(attempt1.receipt.conversationId);
  registry.stageStructuredSpawn(attempt2.receipt.launchId, {
    key: { engine: "claude", sessionId: attempt2SessionId },
    artifactPath: path.join(cwd, `${attempt2SessionId}.jsonl`),
    cwd,
    accountId: "claude-subscription",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: structuredHost({ pid: process.pid, startIdentity: "stage-retry-builder" }),
    claimEpoch: 1,
    claimOwner: "structured-claim:stage-retry-builder",
    pendingAction: "spawn",
  });
  expect(registry.finalizeStructuredSpawn(attempt2.receipt.launchId).kind).toBe("settled");

  try {
    await recoverPendingStructuredSpawns(registry, client);

    const retired = registry.snapshot().receipts[attempt1.receipt.launchId]!;
    expect(retired.state).toBe("failed");
    expect(retired.error).toContain("superseded by a newer launch");
    expect((await client.operationStatus(attempt1.receipt.launchId))?.receipt)
      .toMatchObject({ status: "failed", reason: expect.stringContaining("superseded by a newer launch") });
    expect(registry.snapshot().receipts[attempt2.receipt.launchId]!.state).toBe("completed");
    const survivor = registry.snapshot().receipts[independent.receipt.launchId]!;
    expect(survivor.error ?? "").not.toContain("superseded");
    expect(survivor.state).not.toBe("failed");
  } finally {
    journal.close();
  }
});


test.each(["healthy", "uncertain acknowledgement", "payload timeout", "missing project start link"] as const)("a recreated controller recovers durable identity without its continuation closure (%s)", async (fault) => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `durable-staged-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const host = new RoundTripHost("codex", artifactPath, id);
  const key = { engine: "codex" as const, sessionId: id };
  await bindStructuredDeliveryQueue([], { registry, client });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "work" });
  if (begun.kind !== "created") throw new Error("fixture reservation failed");
  let starts = 0;
  const stages = spyOn(registry, "stageStructuredSpawn");
  const response = await spawnStructuredConversation({
    engine: "codex", receipt: begun.receipt, registry, client, prompt: "recover this original first message",
    spec: { engine: "codex", command: "codex", cwd, windowName: "recovery" },
    account: { engine: "codex", accountId: "work", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
  }, {
    startHost: async () => { starts++; return host; },
    bindHost: async (store, target, running, owner, epoch) => {
      const state = await running.health();
      store.setStructuredHostClaimed(target, {
        kind: "codex-app-server", endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "recovered-test-host" },
        eventCursor: state.eventCursor, protocolVersion: state.protocolVersion, writerClaimEpoch: epoch,
        activeTurnRef: state.activeTurnRef, pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
      }, "idle", owner, epoch);
      return () => {};
    },
    publishHost: async () => { throw new RuntimeHostUnavailableError("runtime host request timed out"); },
  });
  expect(response).toMatchObject({ state: "path-pending", initialMessage: "queued" });
  expect(host.sent).toEqual([]);
  // Lose every launch-local closure, as a replaced Viewer does. The host here
  // stands for startup's adopted host of the SAME session; recovery cannot start one.
  (process as typeof process & { __llvStagedContinuations?: Map<string, unknown> }).__llvStagedContinuations?.delete(begun.receipt.launchId);
  const clientAttemptId = fault === "missing project start link" ? projectStartKey("seat", "7".repeat(64)) : null;
  if (clientAttemptId) {
    // On restart the launch ledger can retain a project-start key even when
    // the original MCP receipt is gone. Inject that evidence after staging so
    // the foreground admission check cannot settle the recovery fixture early.
    const retained = registry.snapshot();
    retained.receipts[begun.receipt.launchId]!.clientAttemptId = clientAttemptId;
    fs.writeFileSync(registry.filename, JSON.stringify(retained));
  }
  const reopened = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
  await bindStructuredDeliveryQueue([ { key, host } ], { registry: reopened, client });
  const { recoverStagedStructuredLaunch } = await import("./structuredSpawn");
  const originalCommand = client.command.bind(client);
  if (fault === "uncertain acknowledgement") {
    client.command = async (command) => {
      const accepted = await originalCommand(command);
      if (command.kind === "send") throw new RuntimeHostUnavailableError("runtime host request timed out");
      return accepted;
    };
  }
  if (fault === "payload timeout") {
    const readPayload = client.effectBatch.bind(client);
    let reads = 0;
    client.effectBatch = async (...args) => {
      if (reads++ === 0) throw new RuntimeHostUnavailableError("runtime host request timed out");
      return readPayload(...args);
    };
    await recoverStagedStructuredLaunch(begun.receipt.launchId, reopened, client);
    expect(host.sent).toEqual([]);
    expect(stagedLaunchRecovery(reopened.snapshot().receipts[begun.receipt.launchId])?.phase).toBe("unpublished");
    client.effectBatch = readPayload;
  }
  const firstRecovery = stagedLaunchRecovery(reopened.snapshot().receipts[begun.receipt.launchId])!;
  await recoverStagedStructuredLaunch(begun.receipt.launchId, reopened, client, { now: () => firstRecovery.nextTryAt });
  await kickStructuredDeliveryQueue();
  if (fault === "missing project start link") {
    try {
      expect(host.sent).toEqual([]);
      expect(await client.operationStatus(`spawn_message_${begun.receipt.launchId}`)).toBeNull();
      expect(reopened.spawnReceipt(begun.receipt.launchId)).toMatchObject({ state: "path-pending", clientAttemptId, key });
      expect(starts).toBe(1);
    } finally {
      await bindStructuredDeliveryQueue([]);
      journal.close();
    }
    return;
  }
  await waitFor(() => host.sent.length === 1);
  const recovery = stagedLaunchRecovery(reopened.snapshot().receipts[begun.receipt.launchId])!;
  await recoverStagedStructuredLaunch(begun.receipt.launchId, reopened, client, { now: () => recovery.nextTryAt });
  expect(reopened.snapshot().receipts[begun.receipt.launchId]).toMatchObject({ state: "completed", key });
  expect(starts).toBe(1);
  expect(stages).toHaveBeenCalledTimes(1);
  expect(Object.keys(reopened.snapshot().receipts)).toEqual([begun.receipt.launchId]);
  expect(host.sent.map((entry) => entry.id)).toEqual([`spawn_message_${begun.receipt.launchId}`]);
  expect(host.sent[0]?.text).toBe("recover this original first message");
  await bindStructuredDeliveryQueue([]);
  journal.close();
});

test.each(["missing seat", "eligible seat"] as const)("a recreated controller recovers a staged curator with durable admission (%s)", async seatState => {
  const id = crypto.randomUUID();
  const project = `repo-curator-stage-${id}`;
  const scope = roleScope(project, "builder");
  roleMemoryCollection(true)!.boundedPatch(20, tx => {
    const ruleId = newRuleId(tx);
    tx.put({ kind: "rule", id: ruleId, scope, rule: "Check the fixture project before applying memory changes.",
      why: "This active rule opens a real curation pass.", state: "active", hints: [],
      source: { project, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" },
      createdAt: new Date().toISOString(), changedAt: new Date().toISOString() });
    tx.put({ kind: "scope", scope, revision: 1, history: [], active: [ruleId] });
  });
  const pass = claimPass({ project, repoDir: sandbox, now: Date.now() })!;
  const cwd = path.join(sandbox, `durable-staged-curator-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const host = new RoundTripHost("codex", artifactPath, id);
  const key = { engine: "codex" as const, sessionId: id };
  await bindStructuredDeliveryQueue([], { registry, client });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "work",
    role: "curator", explicitProject: project, clientAttemptId: pass.id,
    launchProfile: { cwd, project, role: "curator" as never, title: "Role memory curation" } });
  if (begun.kind !== "created") throw new Error("curator staged receipt did not materialize");
  patchPass(pass.id, { state: "running", launchedAt: new Date().toISOString(), conversationId: begun.receipt.conversationId, launchId: begun.receipt.launchId });
  const response = await spawnStructuredConversation({
    engine: "codex", receipt: begun.receipt, registry, client, prompt: "recover this original curator message",
    spec: { engine: "codex", command: "codex", cwd, windowName: "curator-recovery" },
    account: { engine: "codex", accountId: "work", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
  }, {
    startHost: async () => host,
    bindHost: async (store, target, running, owner, epoch) => {
      const state = await running.health();
      store.setStructuredHostClaimed(target, {
        kind: "codex-app-server", endpoint: state.endpoint,
        process: { pid: process.pid, startIdentity: "recovered-test-host" },
        eventCursor: state.eventCursor, protocolVersion: state.protocolVersion, writerClaimEpoch: epoch,
        activeTurnRef: state.activeTurnRef, pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
      }, "idle", owner, epoch);
      return () => {};
    },
    publishHost: async () => { throw new RuntimeHostUnavailableError("runtime host request timed out"); },
  });
  expect(response).toMatchObject({ state: "path-pending", initialMessage: "queued" });
  (process as typeof process & { __llvStagedContinuations?: Map<string, unknown> }).__llvStagedContinuations?.delete(begun.receipt.launchId);
  const reopened = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
  await bindStructuredDeliveryQueue([{ key, host }], { registry: reopened, client });
  const now = Date.now();
  writeSeatTickState(project, { ...emptySeatTickState(), seatEpoch: 1, lastWakeAt: new Date(now - 60_000).toISOString() });
  const seatPath = path.join(cwd, "seat.jsonl"); fs.writeFileSync(seatPath, "");
  const seat = reopened.ensureConversation("codex", seatPath, "work");
  const sources = { ...defaultSeatTickSources(), now: () => now, registry: () => reopened,
    settings: () => defaultSeatTickSettings(project),
    seatFor: () => ({ active: seatState === "missing seat" ? null : { conversationId: seat.id, seatEpoch: 1,
      designatedAt: new Date(now - 24 * 60 * 60_000).toISOString(), path: seatPath }, pending: null, history: [] }) as never,
    liveness: async () => seatState === "missing seat" ? [] : [{ conversationId: seat.id,
      host: { state: "alive", pid: process.pid, kind: "structured" }, lifecycle: "waiting" }] as never };
  const { recoverStagedStructuredLaunch } = await import("./structuredSpawn");
  try {
    await recoverStagedStructuredLaunch(begun.receipt.launchId, reopened, client, { curationSources: sources as never });
    await kickStructuredDeliveryQueue();
    if (seatState === "missing seat") {
      expect(host.sent).toEqual([]);
      expect(readPass(pass.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("abandoned") });
      expect(stagedLaunchRecovery(reopened.snapshot().receipts[begun.receipt.launchId])?.stopped).toBe(true);
    } else {
      await waitFor(() => host.sent.length === 1);
      expect(readPass(pass.id)?.state).toBe("running");
      expect(host.sent[0]?.text).toBe("recover this original curator message");
    }
  } finally {
    if (!["failed", "succeeded"].includes(readPass(pass.id)?.state ?? "")) patchPass(pass.id, { state: "failed", failure: "fixture cleanup", endedAt: new Date().toISOString() });
    journal.close();
    await bindStructuredDeliveryQueue([]);
  }
});

/*
 * A launch that lands on an account other than the engine's routed one
 * (#2051). The project's account pool picks the account with the most room and
 * uses routing only to break a tie, so an unpinned spawn is routinely born on
 * a non-routed account. Its own first message used to trip the lazy "follow
 * the routed account" move, which holds the message behind a migration of a
 * conversation with no transcript yet, and that migration can never advance,
 * because it waits on the very turn the held message would start. Production
 * observed exactly this with LLV_MCP_TRANSPORT=http on, so both transports
 * run here: the production spawn path, the production Claude host, a real
 * child process that connects to the viewer server it was configured with
 * before its first turn.
 */
describe.each(["http", "stdio"] as const)("a Claude spawn born on a non-routed account (%s viewer transport)", (transport) => {
  /* `drain`: an engine-wide migration toward the routed account, as every
     automatic account switch leaves one for a while. It is either already
     running when the launch stages, which staging used to enroll the launch
     into, or committed after staging and before the first message, which the
     drain itself used to enroll. Both fenced the first message behind the
     same unfinishable migration. */
  test.each([
    ["no drain", "none"],
    ["a drain running before staging", "before-staging"],
    ["a drain committed after staging", "after-staging"],
  ] as const)("starts its first turn on that account and materializes its transcript (%s)", async (_label, drainMode) => {
    const drain = drainMode !== "none";
    const id = crypto.randomUUID();
    const root = path.join(sandbox, `non-routed-first-turn-${transport}-${drainMode}-${id}`);
    const cwd = path.join(root, "project");
    const home = path.join(root, "account-b");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const binary = path.join(root, "claude");
    const fixture = path.join(import.meta.dir, "fixtures", "claude-stream-json-transcript.ts");
    fs.writeFileSync(binary, `#!/bin/sh\nexec ${JSON.stringify(Bun.which("bun") ?? process.execPath)} ${JSON.stringify(fixture)} "$@"\n`, { mode: 0o755 });

    const capabilities: string[] = [];
    const endpoint = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        capabilities.push(request.headers.get("x-llv-spawn-capability") ?? "");
        const message = await request.json() as { id: number };
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "0" } },
        });
      },
    });
    const previous = Object.fromEntries(["LLV_MCP_TRANSPORT", "LLV_MCP_HTTP_URL", "LLV_TOKEN", "LLV_CLAUDE_BINARY", "LLV_AGENT_MEMORY", "DELEGATUS_AGENT_MEMORY"]
      .map((name) => [name, process.env[name]] as const));
    // The owned test runner contains this real child. Memory-scope admission
    // has its own host tests; this fixture exercises account routing.
    delete process.env.DELEGATUS_AGENT_MEMORY;
    process.env.LLV_AGENT_MEMORY = "off";
    if (transport === "http") {
      delete process.env.LLV_MCP_TRANSPORT;
      process.env.LLV_MCP_HTTP_URL = `http://127.0.0.1:${endpoint.port}/api/mcp`;
    } else process.env.LLV_MCP_TRANSPORT = "stdio";
    delete process.env.LLV_TOKEN;
    process.env.LLV_CLAUDE_BINARY = binary;

    const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeClient(journal);
    await bindStructuredDeliveryQueue([], { registry, client });
    try {
      /* Account A is routed; the pool placed this launch on account B. */
      registry.setEngineRouting("claude", "account-a");
      const commitDrain = () => {
        /* A drain with nothing to move completes at once; this one has work. */
        registry.reconcileConversations([{
          engine: "claude",
          path: path.join(root, "draining.jsonl"),
          accountId: "account-b",
          launchProfile: emptyLaunchProfile({ cwd }),
          turn: { state: "idle", source: "assistant", terminalAt: null },
          observedAt: new Date().toISOString(),
        }]);
        const intent = registry.commitMigrationIntent({
          engine: "claude",
          targetId: "account-a",
          origin: "manual",
          requestId: `drain-${id}`,
          expectedRevision: registry.engineRouting("claude").revision,
        });
        expect(intent.state).toBe("draining");
      };
      if (drainMode === "before-staging") commitDrain();
      const begun = beginLegacySpawnFixture(registry, {
        engine: "claude",
        cwd,
        transport: "structured",
        accountId: "account-b",
        accountPin: false,
        clientAttemptId: `non-routed-${id}`,
        launchProfile: emptyLaunchProfile({ cwd, permissionMode: "bypassPermissions", mcpServers: ["viewer"] }),
      });
      if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");

      const response = await spawnStructuredConversation({
        engine: "claude",
        receipt: begun.receipt,
        spec: { command: "claude", cwd, windowName: "non-routed", engine: "claude" },
        account: { engine: "claude", accountId: "account-b", kind: "managed", home, transcriptRoot: path.join(home, "projects"), env: { NODE_ENV: "test", PATH: process.env.PATH } },
        "prompt": "start on the account the pool chose",
        registry,
        client,
      }, {
        // This executable is a protocol fixture. The signal suite separately
        // qualifies the default native boundary without an inherited gate lease.
        startHost: async (input, capability) => {
          const { defaultStartHost } = await import("./structuredSpawn");
          return defaultStartHost(input, capability, { claude: { spawnProcess: (command, args, options) => spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }) } });
        },
        /* The production publication, with the switch landing in the window
           between staging and the first message. */
        publishHost: (key, host, ownsOperation) => {
          if (drainMode === "after-staging") commitDrain();
          return publishStructuredDeliveryHost({ key, host }, ownsOperation);
        },
      });

      const receipt = registry.snapshot().receipts[begun.receipt.launchId]!;
      const sessionId = receipt.key!.sessionId;
      const transcript = claudeTranscriptPath(cwd, sessionId, path.join(home, "projects"));
      expect(response).toMatchObject({ launched: true, initialMessage: "delivered", path: transcript });
      const seen = JSON.parse(fs.readFileSync(path.join(cwd, ".claude-fixture.json"), "utf8")) as {
        viewer: { type: string; status?: number } | null;
        turns: string[];
      };
      /* The launch went out with the transport under test, and the child
         reached its viewer server before its first turn, as Claude does. */
      if (transport === "http") {
        expect(seen.viewer).toEqual({ type: "http", status: 200 });
        expect(capabilities).toHaveLength(1);
        expect(capabilities[0]).toMatch(/^[A-Za-z0-9_-]{43}$/);
      } else {
        expect(seen.viewer?.type).toBe("stdio");
        expect(capabilities).toEqual([]);
      }
      expect(seen.turns).toEqual(["start on the account the pool chose"]);
      expect(fs.readFileSync(transcript, "utf8")).toContain("start on the account the pool chose");
      expect(receipt).toMatchObject({ state: "completed", accountId: "account-b" });
      /* The routed account did not overturn the pool's choice before the
         conversation's first turn. A running drain takes the conversation
         only once the launch settled with its first message delivered. */
      const conversation = registry.conversation(begun.receipt.conversationId)!;
      if (drain) expect(conversation.migration).toMatchObject({ targetId: "account-a" });
      else expect(conversation.migration).toBeNull();
      expect(conversation.generations.at(-1)?.accountId).toBe("account-b");
      expect(Object.values(registry.snapshot().heldDeliveries)
        .filter((delivery) => delivery.clientMessageId === `spawn_${begun.receipt.launchId}`))
        .toMatchObject([{ state: "delivered" }]);
    } finally {
      /* The published host owns the child; releasing it reaps the process. */
      const key = Object.values(registry.snapshot().receipts)[0]?.key;
      if (key) await releaseStructuredDeliveryHost(key);
      await bindStructuredDeliveryQueue([]);
      journal.close();
      endpoint.stop(true);
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, 30_000);
});

/* #2028: a builder's resume staged itself onto the row, hit "runtime host
   request timed out" before it published, and parked as staged recovery
   `unpublished`. The pipeline gate kept every generic probe away from it, a
   recovery that did run was only ever flagged, and the live process under
   the marker made every relay throw "structured recovery is synchronizing"
   for good. A parked resume past its publication bound is now settled failed
   and its host retired, at startup and wherever a relay meets the fence. */
async function parkedPipelineResume(label: string) {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `parked-resume-${label}-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "session_meta", payload: { id, cwd } })}\n`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd, readOnly: false });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  registry.rememberMembership(conversation.id, {
    kind: "pipeline", containerId: `pipeline-${id}`, role: "builder", slot: "build:1",
    stageId: "build", stageOrder: 0, round: 1, parentConversationId: null,
  });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex", cwd, transport: "structured", accountId: "codex-subscription",
    conversationId: conversation.id, purpose: "resume-successor", expectedArtifactPath: artifactPath, launchProfile,
  });
  if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
  const host = new RoundTripHost("codex", artifactPath, id);
  /* The staged host's own process: alive, and this test's to stop. */
  const staged = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
  const response = await spawnStructuredConversation({
    engine: "codex",
    receipt: begun.receipt,
    spec: { command: "codex", cwd, windowName: "resume", engine: "codex", transcript: artifactPath, launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
    "prompt": "",
    registry,
    client,
  }, {
    startHost: async () => host,
    bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
      const state = await runningHost.health();
      targetRegistry.setStructuredHostClaimed(key, {
        kind: "codex-app-server", endpoint: state.endpoint, process: staged, eventCursor: state.eventCursor,
        protocolVersion: state.protocolVersion, writerClaimEpoch: claimEpoch, activeTurnRef: state.activeTurnRef,
        pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
      }, "idle", claimOwner, claimEpoch);
      return () => {};
    },
    publishHost: async () => { throw new RuntimeHostUnavailableError("runtime host request timed out"); },
    processIdentity: () => staged,
  });
  expect(response).toMatchObject({ state: "path-pending", path: null });
  expect(stagedLaunchRecovery(registry.snapshot().receipts[begun.receipt.launchId])).toMatchObject({ phase: "unpublished" });
  expect(registry.snapshot().entries[`codex:${id}`]).toMatchObject({
    pendingAction: "spawn", structuredHostOperationId: begun.receipt.launchId, structuredHost: { process: staged },
  });
  return { id, cwd, artifactPath, registry, journal, client, conversation, launchId: begun.receipt.launchId, host };
}

test("startup settles a pipeline resume parked unpublished past its bound and retires its host", async () => {
  const parked = await parkedPipelineResume("startup");
  try {
    /* Inside the bound the launch is left to finish publishing. */
    await recoverPendingStructuredSpawns(parked.registry, parked.client);
    expect(parked.registry.snapshot().receipts[parked.launchId]?.state).toBe("path-pending");

    await recoverPendingStructuredSpawns(parked.registry, parked.client, { now: () => Date.now() + 61_000 });

    expect(parked.registry.snapshot().receipts[parked.launchId]).toMatchObject({
      state: "failed",
      error: expect.stringContaining("host resume did not publish within 60 s: runtime host request timed out"),
    });
    expect(parked.registry.snapshot().entries[`codex:${parked.id}`]).toMatchObject({
      status: "dead", pendingAction: null, claimOwner: null,
    });
    expect(parked.host.releaseCount).toBe(1);
    expect((await parked.client.operationStatus(parked.launchId))?.receipt.status).toBe("failed");
  } finally {
    parked.journal.close();
  }
});

test("a relay that meets a parked resume's fence settles it and resumes the conversation once", async () => {
  const parked = await parkedPipelineResume("relay");
  const spawned: string[] = [];
  const recover = (now: number) => recoverDeadStructuredConversation({ path: parked.artifactPath, conversationId: parked.conversation.id }, {
    registry: parked.registry,
    client: parked.client,
    transportAvailable: () => true,
    resolveAccount: () => ({ engine: "codex", accountId: "codex-subscription", kind: "managed", home: parked.cwd, transcriptRoot: parked.cwd, env: { NODE_ENV: "test" } }),
    spawn: async (input) => {
      spawned.push(input.receipt.launchId);
      return {
        ok: true, target: null, path: parked.artifactPath, launchId: input.receipt.launchId, conversationId: input.receipt.conversationId,
        launched: true, retrySafe: false, initialMessage: "delivered", state: "settled", transport: "structured",
      };
    },
    now: () => now,
    requestDeliveryDrain: () => {},
  });
  try {
    await expect(recover(Date.now())).rejects.toThrow("structured recovery is synchronizing while a live host owner remains");
    expect(spawned).toHaveLength(0);

    await expect(recover(Date.now() + 61_000)).resolves.toMatchObject({ spawned: true, path: parked.artifactPath });
    expect(parked.registry.snapshot().receipts[parked.launchId]).toMatchObject({
      state: "failed", error: expect.stringContaining("host resume did not publish within 60 s"),
    });
    expect(parked.host.releaseCount).toBe(1);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).not.toBe(parked.launchId);
  } finally {
    parked.journal.close();
  }
});

/* #2058: a structured launch about thirty seconds after a runtime-host
   handoff met calls slower than the client's three-second budget, and three
   quick retries turned that into a failed launch. The idempotent launch calls
   now ride out the handoff within a bounded deadline. The runtime answers
   "timed out" for the first eight seconds of an injected clock, before
   identity staging (the spawn command) and after it (the settling
   transition), and the launch still completes. */
test("a launch whose runtime calls time out through a handoff's warm-up still completes", async () => {
  const id = crypto.randomUUID();
  const cwd = path.join(sandbox, `handoff-warmup-${id}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  fs.writeFileSync(artifactPath, `${JSON.stringify({ type: "session_meta", payload: { id, cwd } })}\n`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  let clock = 0;
  const warmingUp = () => clock < 8_000;
  const calls = { command: 0, transition: 0 };
  const base = runtimeClient(journal);
  const client: RuntimeHostClient = {
    ...base,
    command: async (command) => {
      calls.command += 1;
      if (warmingUp()) throw new RuntimeHostUnavailableError("runtime host request timed out");
      return base.command(command);
    },
    transitionOperation: async (...args) => {
      calls.transition += 1;
      if (calls.transition <= 2) throw new RuntimeHostUnavailableError("runtime host request timed out");
      return base.transitionOperation(...args);
    },
  };
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex", cwd, transport: "structured", accountId: "codex-subscription", clientAttemptId: `handoff-${id}`,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const host = new RoundTripHost("codex", artifactPath, id);
  const owner = { pid: process.pid, startIdentity: "handoff-test-process" };
  try {
    const response = await spawnStructuredConversation({
      engine: "codex",
      receipt: begun.receipt,
      spec: { command: "codex", cwd, windowName: "handoff", engine: "codex", transcript: artifactPath },
      account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "",
      registry,
      client,
    }, {
      startHost: async () => host,
      bindHost: async (targetRegistry, key, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(key, {
          kind: "codex-app-server", endpoint: state.endpoint, process: owner, eventCursor: state.eventCursor,
          protocolVersion: state.protocolVersion, writerClaimEpoch: claimEpoch, activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      publishHost: async () => async () => {},
      processIdentity: () => owner,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });

    expect(response).toMatchObject({ launched: true, state: "settled" });
    expect(registry.snapshot().receipts[begun.receipt.launchId]?.state).toBe("completed");
    expect(calls.command).toBeGreaterThan(3);
    expect(calls.transition).toBe(3);
    expect(clock).toBeGreaterThanOrEqual(8_000);
    expect(clock).toBeLessThan(30_000);
  } finally {
    journal.close();
  }
});

test("default host launch carries the exact tier on fresh and resumed profiles", async () => {
  const { defaultStartHost } = await import("./structuredSpawn");
  for (const resumed of [false, true]) {
    const cwd = fs.mkdtempSync(path.join(sandbox, "tier-host-"));
    const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const launchProfile = emptyLaunchProfile({ cwd, readOnly: false, model: "gpt-6-astra", serviceTier: "ultrafast", fast: true });
    const sessionId = crypto.randomUUID();
    const transcript = resumed ? path.join(cwd, `rollout-${sessionId}.jsonl`) : null;
    if (transcript) fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id: sessionId } }) + "\n");
    const conversation = transcript ? registry.ensureConversation("codex", transcript, "account-a") : null;
    if (transcript) registry.upsert({ key: { engine: "codex", sessionId }, artifactPath: transcript, cwd, accountId: "account-a", launchProfile, status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", launchProfile, ...(transcript ? { purpose: "resume-successor", expectedArtifactPath: transcript, conversationId: conversation!.id } : {}) });
    if (begun.kind !== "created") throw new Error("tier fixture receipt missing");
    const seen: CodexAppServerHostOptions[] = [];
    const capture = async (options: CodexAppServerHostOptions) => { seen.push(options); throw new Error("captured tier host options"); };
    const start = spyOn(CodexAppServerHost, "start").mockImplementation(capture);
    const adopt = spyOn(CodexAppServerHost, "adopt").mockImplementation(async (_id, options) => capture(options));
    try {
      await expect(defaultStartHost({ engine: "codex", registry, receipt: begun.receipt, spec: { command: "codex", engine: "codex", cwd, windowName: "tier", transcript: transcript ?? undefined, launchProfile }, account: { engine: "codex", accountId: "account-a", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }, prompt: "", client: {} as RuntimeHostClient }, "fixture-capability")).rejects.toThrow("captured tier host options");
      expect(seen[0]?.serviceTier).toBe("ultrafast");
      expect(resumed ? adopt.mock.calls.length : start.mock.calls.length).toBe(1);
    } finally { start.mockRestore(); adopt.mockRestore(); }
  }
});

/* A reconfigure's owner may withdraw the account while the successor host is
   being admitted or set up. The fence travels into the launch itself, so the
   answer is read again before the host starts and before it is published. */
async function fencedResumeRecovery(
  engine: "codex" | "claude",
  revokeAt: "never" | "admission" | "setup" | "staged-publication" | "publication" | "staged-probe-publication",
  publication: "stub" | "controller" = "stub",
) {
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `fenced-resume-${engine}-${revokeAt}-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const accountId = `${engine}-subscription`;
  const conversation = registry.ensureConversation(engine, artifactPath, accountId);
  const key = { engine, sessionId } as const;
  registry.upsert({
    key,
    artifactPath,
    cwd,
    accountId,
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    status: "dead",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  let allowed = true;
  let admissionWithdrawn = false;
  let publishing = false;
  let busy = false;
  const counts = { start: 0, publish: 0 };
  const inner = runtimeClient(journal);
  const client = {
    ...inner,
    command: async (command) => {
      const result = await inner.command(command);
      if (command.kind === "spawn" && revokeAt === "admission" && !admissionWithdrawn) {
        allowed = false;
        admissionWithdrawn = true;
      }
      return result;
    },
    /* The registration's own journal read: the account is withdrawn while the
       controller is between its awaits, after every check the launch made. */
    producerCursor: async (producerKind, eventKeyPrefix) => {
      const cursor = await inner.producerCursor(producerKind, eventKeyPrefix);
      if (publishing && (revokeAt === "publication" || (revokeAt === "staged-probe-publication" && busy))) allowed = false;
      return cursor;
    },
  } as RuntimeHostClient;
  if (publication === "controller") await bindStructuredDeliveryQueue([], { registry, client });
  const host = new RoundTripHost(engine, artifactPath, sessionId);
  const owner = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
  const hostKind = engine === "codex" ? "codex-app-server" as const : "claude-broker" as const;
  const recover = () => recoverDeadStructuredConversation({ path: artifactPath, conversationId: conversation.id }, {
    registry,
    client,
    transportAvailable: () => true,
    resolveAccount: () => ({ engine, accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } }),
    ownership: {
      operationId: `pswitch-${sessionId}`,
      revision: 1,
      owns: async () => true,
      releaseHost: async () => true,
      authorizeAccount: () => {
        if (!allowed) throw new Error("the conversation's account is no longer allowed on this project; no host starts on it");
      },
    },
    spawn: (input) => spawnStructuredConversation(input, {
      startHost: async () => {
        counts.start += 1;
        if (revokeAt === "setup") allowed = false;
        return host;
      },
      bindHost: async (targetRegistry, targetKey, runningHost, claimOwner, claimEpoch) => {
        const state = await runningHost.health();
        targetRegistry.setStructuredHostClaimed(targetKey, {
          kind: hostKind,
          endpoint: state.endpoint,
          process: owner,
          eventCursor: state.eventCursor,
          protocolVersion: state.protocolVersion,
          writerClaimEpoch: claimEpoch,
          activeTurnRef: state.activeTurnRef,
          pendingAttention: state.pendingAttention,
          activeFlags: state.activeFlags,
        }, "idle", claimOwner, claimEpoch);
        return () => {};
      },
      publishHost: async (targetKey, runningHost, ownsOperation) => {
        if (revokeAt === "staged-publication" && counts.publish === 0 && allowed) {
          /* The first publication meets a busy runtime host and stages the
             launch; the account is withdrawn before the probe retries it. */
          allowed = false;
          throw Object.assign(new Error("runtime host is busy"), { code: "HOST_BUSY" });
        }
        if (publication === "controller") {
          if (revokeAt === "staged-probe-publication" && !busy) {
            busy = true;
            throw Object.assign(new Error("runtime host is busy"), { code: "HOST_BUSY" });
          }
          publishing = true;
          try {
            const unregister = await publishStructuredDeliveryHost({ key: targetKey, host: runningHost }, ownsOperation);
            if (hasStructuredDeliveryHost(targetKey)) counts.publish += 1;
            return unregister;
          } finally {
            publishing = false;
          }
        }
        counts.publish += 1;
        await bindStructuredDeliveryQueue([{ key: targetKey, host: runningHost }], { registry, client });
        return async () => {};
      },
      processIdentity: () => owner,
    }),
    processIdentity: () => owner,
    requestDeliveryDrain: () => {},
    sleep: async () => {},
  });
  const receipt = () => Object.values(registry.readOnlySnapshot().receipts)
    .find((item) => item.purpose === "resume-successor" && item.conversationId === conversation.id);
  const recovering = recover();
  const retry = () => { allowed = true; return recover(); };
  return { recovering, retry, counts, host, registry, journal, key, conversation, artifactPath, receipt };
}

for (const engine of ["claude", "codex"] as const) {
  test(`a ${engine} resume starts no host when its account is withdrawn during runtime admission`, async () => {
    const run = await fencedResumeRecovery(engine, "admission");
    await expect(run.recovering).rejects.toThrow("no longer allowed on this project");
    expect(run.counts).toEqual({ start: 0, publish: 0 });
    expect(run.receipt()).toMatchObject({ state: "failed", error: expect.stringContaining("no longer allowed") });
    expect(run.registry.snapshot().entries[`${engine}:${run.key.sessionId}`]).toMatchObject({
      status: "dead",
      host: null,
      claimOwner: null,
      claimEpoch: 1,
      structuredHost: {
        endpoint: "stdio:released",
        process: null,
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
    });
    expect(hasStructuredDeliveryHost(run.key)).toBe(false);
    expect(run.host.releaseCount).toBe(0);
    expect(run.journal.snapshot().sessions.find((session) => session.conversationId === run.conversation.id)?.host).not.toBe("hosted");
  });

  test(`a ${engine} resume can retry the released admission claim after its account is allowed again`, async () => {
    const run = await fencedResumeRecovery(engine, "admission");
    await expect(run.recovering).rejects.toThrow("no longer allowed on this project");
    const refused = run.receipt()!;
    expect(refused).toMatchObject({ state: "failed", error: expect.stringContaining("no longer allowed") });
    expect(run.counts).toEqual({ start: 0, publish: 0 });
    expect(run.registry.snapshot().entries[`${engine}:${run.key.sessionId}`]?.claimOwner).toBeNull();

    await expect(run.retry()).resolves.toMatchObject({ conversationId: run.conversation.id, path: run.artifactPath, spawned: true });
    expect(run.counts).toEqual({ start: 1, publish: 1 });
    expect(run.host.releaseCount).toBe(0);
    const snapshot = run.registry.snapshot();
    expect(snapshot.entries[`${engine}:${run.key.sessionId}`]).toMatchObject({
      claimEpoch: 2,
      structuredHost: { writerClaimEpoch: 2 },
    });
    expect(snapshot.entries[`${engine}:${run.key.sessionId}`]?.structuredHost?.process).not.toBeNull();
    const receipts = Object.values(snapshot.receipts)
      .filter((item) => item.purpose === "resume-successor" && item.conversationId === run.conversation.id);
    expect(receipts).toHaveLength(2);
    expect(receipts.find((item) => item.launchId === refused.launchId)).toMatchObject({ state: "failed" });
    expect(receipts.find((item) => item.launchId !== refused.launchId)).toMatchObject({ state: "completed" });
  });

  test(`a ${engine} resume publishes no host and retires the one it started when its account is withdrawn during setup`, async () => {
    const run = await fencedResumeRecovery(engine, "setup");
    await expect(run.recovering).rejects.toThrow("no longer allowed on this project");
    expect(run.counts).toEqual({ start: 1, publish: 0 });
    expect(run.host.releaseCount).toBe(1);
    expect(run.receipt()).toMatchObject({ state: "failed", error: expect.stringContaining("no longer allowed") });
    expect(run.journal.snapshot().sessions.find((session) => session.conversationId === run.conversation.id)?.host).not.toBe("hosted");
  });

  test(`a ${engine} staged resume is not published by its probe once its account is withdrawn`, async () => {
    const run = await fencedResumeRecovery(engine, "staged-publication");
    await expect(run.recovering).rejects.toThrow("no longer allowed on this project");
    expect(run.counts).toEqual({ start: 1, publish: 0 });
    expect(run.host.releaseCount).toBe(1);
    expect(run.receipt()).toMatchObject({ state: "failed" });
  });

  test(`a ${engine} resume whose account stays allowed starts and publishes one host`, async () => {
    const run = await fencedResumeRecovery(engine, "never");
    await expect(run.recovering).resolves.toMatchObject({ conversationId: run.conversation.id, path: run.artifactPath, spawned: true });
    expect(run.counts).toEqual({ start: 1, publish: 1 });
    expect(run.host.releaseCount).toBe(0);
    expect(run.receipt()).toMatchObject({ state: "completed" });
  });

  for (const revokeAt of ["publication", "staged-probe-publication"] as const) {
    test(`a ${engine} resume is not registered when its account is withdrawn inside the ${revokeAt === "publication" ? "host publication" : "staged probe's publication"}`, async () => {
      const run = await fencedResumeRecovery(engine, revokeAt, "controller");
      await expect(run.recovering).rejects.toThrow("no longer allowed on this project");
      expect(run.counts).toEqual({ start: 1, publish: 0 });
      expect(hasStructuredDeliveryHost(run.key)).toBe(false);
      expect(run.host.releaseCount).toBe(1);
      expect(run.receipt()).toMatchObject({ state: "failed", error: expect.stringContaining("no longer allowed") });
      expect(run.journal.snapshot().sessions.find((session) => session.conversationId === run.conversation.id)?.host).not.toBe("hosted");
    });
  }

  test(`a ${engine} resume whose account stays allowed is registered once by the delivery controller`, async () => {
    const run = await fencedResumeRecovery(engine, "never", "controller");
    await expect(run.recovering).resolves.toMatchObject({ conversationId: run.conversation.id, path: run.artifactPath, spawned: true });
    expect(run.counts).toEqual({ start: 1, publish: 1 });
    expect(hasStructuredDeliveryHost(run.key)).toBe(true);
    expect(run.host.releaseCount).toBe(0);
    expect(run.receipt()).toMatchObject({ state: "completed" });
  });
}

/* An account switch publishes its successor through the provider, which hands
   the migration's ownership question to the delivery controller. The account
   may be withdrawn while that registration awaits the journal, or right after
   it returns: either way nothing stays registered, the successor is released
   once and the switch fails with its cause, on the source account. */
async function fencedMigrationPublication(
  engine: "codex" | "claude",
  revokeAt: "never" | "registration" | "after-registration",
) {
  const sourceId = crypto.randomUUID();
  const successorId = crypto.randomUUID();
  const cwd = path.join(sandbox, `fenced-migration-${engine}-${revokeAt}-${sourceId}`);
  const sourcePath = path.join(cwd, `${sourceId}.jsonl`);
  const successorPath = path.join(cwd, `${successorId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(successorPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  registry.reconcileConversations([{
    engine,
    path: sourcePath,
    accountId: "account-a",
    launchProfile: emptyLaunchProfile({ cwd, readOnly: false }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-10-05T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(sourcePath)!;
  registry.requestConversationReseat(conversation.id, "account-b");
  let allowed = true;
  let registering = false;
  let cursorReads = 0;
  const inner = runtimeClient(journal);
  const client = {
    ...inner,
    producerCursor: async (producerKind, eventKeyPrefix) => {
      const cursor = await inner.producerCursor(producerKind, eventKeyPrefix);
      if (registering) {
        cursorReads += 1;
        if (revokeAt === "registration") allowed = false;
      }
      return cursor;
    },
  } as RuntimeHostClient;
  await bindStructuredDeliveryQueue([], { registry, client });
  const key = { engine, sessionId: successorId } as const;
  const host = new RoundTripHost(engine, successorPath, successorId);
  const owner = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
  const account = (accountId: string): AccountContext => ({ engine, accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } });
  /* The native adoption is the only part replaced: the fixture host is bound
     and registered through the real controller with the ownership it is given. */
  const publish = async (input: { receipt: ProviderReceipt; ownsOperation?: () => Promise<boolean> }) => {
    registry.upsert({
      key, artifactPath: input.receipt.path, cwd, accountId: "account-b",
      launchProfile: emptyLaunchProfile({ cwd, readOnly: false }), status: "unhosted", host: null, structuredHost: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null,
      structuredHostOperationId: `migration-operation-${sourceId}`,
    });
    registry.setStructuredHost(key, {
      kind: engine === "codex" ? "codex-app-server" : "claude-broker", endpoint: "stdio:pending", process: null,
      eventCursor: 0, protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [],
    }, "unhosted");
    const claimed = registry.claimStructuredHost(key, owner, { allowUnhosted: true });
    if (!claimed?.claimOwner) throw new Error("fixture successor claim is unavailable");
    const state = await host.health();
    registry.setStructuredHostClaimed(key, {
      kind: engine === "codex" ? "codex-app-server" : "claude-broker", endpoint: state.endpoint, process: owner,
      eventCursor: state.eventCursor, protocolVersion: state.protocolVersion, writerClaimEpoch: claimed.claimEpoch,
      activeTurnRef: state.activeTurnRef, pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
    }, "idle", claimed.claimOwner, claimed.claimEpoch);
    registering = true;
    let unregister: () => Promise<void>;
    try {
      unregister = await publishStructuredDeliveryHost({ key, host }, input.ownsOperation);
    } finally {
      registering = false;
    }
    if (revokeAt === "after-registration") allowed = false;
    return async () => { await unregister(); await host.release(); };
  };
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: (_engine: string, accountId: string) => account(accountId), resolveTranscriptOwner: () => account("account-a") },
    startCodex: async () => { throw new Error("unexpected Codex start"); },
    claudeStatus: async () => ({ loggedIn: true }),
    registry,
    publishCodexHost: publish,
    publishClaudeHost: publish,
    now: () => "2026-10-05T12:00:00.000Z",
  } as never);
  const successorProvider: SuccessorProviderPort = {
    virtualSource: true,
    async create(input) {
      input.recordContinuityPath(successorPath);
      return {
        operationId: input.operationId,
        nativeId: successorId,
        path: successorPath,
        continuityPaths: [],
        historyHash: successorId,
        host: engine === "codex"
          ? { kind: "codex-app-server", identity: successorId, epoch: 1, verifiedAt: "2026-10-05T12:00:00.000Z" }
          : { kind: "claude-fork", identity: successorId, epoch: 1, verifiedAt: "2026-10-05T12:00:00.000Z" },
      } as ProviderReceipt;
    },
    async verify() {},
    publishHost: (receipt, input) => provider.publishHost(receipt, input),
    cleanup: (receipt) => provider.cleanup(receipt),
  };
  const settled = await advanceConversationMigration(conversation.id, registry, successorProvider, {
    authorizeTarget: () => {
      if (!allowed) throw new Error("target account is no longer allowed on this project; the stage stays on its runtime");
    },
  });
  return { settled, host, key, cursorReads, registry, journal };
}

for (const engine of ["claude", "codex"] as const) {
  for (const revokeAt of ["registration", "after-registration"] as const) {
    test(`a ${engine} account switch registers no successor when its target account is withdrawn ${revokeAt === "registration" ? "inside the host registration" : "after the registration returned"}`, async () => {
      const run = await fencedMigrationPublication(engine, revokeAt);
      try {
        expect(run.cursorReads).toBe(1);
        expect(hasStructuredDeliveryHost(run.key)).toBe(false);
        expect(run.host.releaseCount).toBe(1);
        expect(run.settled.migration).toMatchObject({
          phase: "failed-recoverable",
          targetId: "account-b",
          errorCode: "target-account-unavailable",
          error: expect.stringContaining("no longer allowed"),
        });
        expect(run.settled.generations).toHaveLength(1);
        expect(run.settled.generations.at(-1)?.accountId).toBe("account-a");
      } finally {
        await releaseStructuredDeliveryHost(run.key);
        run.journal.close();
      }
    });
  }

  test(`a ${engine} account switch whose target stays allowed registers and commits one successor`, async () => {
    const run = await fencedMigrationPublication(engine, "never");
    try {
      expect(run.cursorReads).toBe(1);
      expect(hasStructuredDeliveryHost(run.key)).toBe(true);
      expect(run.host.releaseCount).toBe(0);
      expect(run.settled.migration).toMatchObject({ phase: "committed", targetId: "account-b" });
      expect(run.settled.generations.at(-1)).toMatchObject({ id: run.key.sessionId, accountId: "account-b" });
    } finally {
      await releaseStructuredDeliveryHost(run.key);
      run.journal.close();
    }
  });
}


test("owner relay cutoff after host publication releases its host before the first prompt", async () => {
  const id = crypto.randomUUID(), cwd = path.join(sandbox, `owner-cutoff-${crypto.randomUUID()}`);
  fs.mkdirSync(cwd, { recursive: true });
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const host = new RoundTripHost("claude", artifactPath, id);
  const launchProfile = emptyLaunchProfile({ cwd });
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, transport: "structured", accountId: "owner-fixture", launchProfile });
  if (begun.kind !== "created") throw Error("owner fixture receipt unavailable");
  let allowed = true;
  try {
    await expect(spawnStructuredConversation({ engine: "claude", receipt: begun.receipt,
      spec: { command: "claude", engine: "claude", cwd, windowName: "owner", transcript: artifactPath, launchProfile },
      account: { engine: "claude", accountId: "owner-fixture", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      ["prompt"]: "Owner instruction", registry, client,
      authorize: () => { if (!allowed) throw Error("owner relay revoked"); },
    }, { startHost: async () => host, bindHost: async () => () => {},
      publishHost: async () => { allowed = false; return async () => {}; },
      processIdentity: () => ({ pid: process.pid, startIdentity: "owner-fixture-host" }),
    })).rejects.toThrow("owner relay revoked");
    expect(host.sent).toEqual([]); expect(host.releaseCount).toBeGreaterThan(0);
    expect(registry.snapshot().receipts[begun.receipt.launchId]?.state).toBe("failed");
    expect(await client.operationStatus(`spawn_message_${begun.receipt.launchId}`)).toBeNull();
  } finally { await host.release(); journal.close(); }
});

function publicationLatch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe.each(["claude", "codex"] as const)("%s staged host publication", (engine) => {
  test.each(["lost append reply", "blocked file revision", "revoked during reconciliation", "writer replaced during reconciliation",
    "lost proof before retry", "proof unavailable through expiry", "budget expired during proof",
    "delayed append with successor projection", "late append after absent receipt",
    "deadline expires during prompt admission", "deadline expires at first prompt socket write",
    "eligibility withdrawn during first-command authorization",
    "eligibility withdrawn before deadline failure transaction"] as const)(
    "settles the original launch after %s", async (fault) => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ack-"));
      const sessionId = ["00000000", "0000", "4000", "8000", "000000000021"].join("-");
      const artifactPath = engine === "claude" ? claudeTranscriptPath(cwd, sessionId, cwd) : path.join(cwd, `${sessionId}.jsonl`);
      const launchProfile = emptyLaunchProfile({ cwd });
      const firstMessage = "Start the fixture turn";
      const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
      const journalPath = path.join(cwd, "journal.sqlite");
      let journal = new RuntimeJournal(journalPath, { structuredHosts: true });
      let runtime = new RuntimeHost(journal, undefined, undefined, true);
      const host = new RoundTripHost(engine, artifactPath, sessionId);
      const begun = beginLegacySpawnFixture(registry, {
        engine, cwd, transport: "structured", accountId: "account-fixture", clientAttemptId: "projection-fixture", launchProfile,
      });
      if (begun.kind !== "created") throw new Error("fixture admission failed");
      const { launchId, conversationId } = begun.receipt;
      // The isolated gate's absolute TMPDIR can exceed the Unix socket limit.
      const directory = process.platform === "linux" ? fs.openSync(cwd, "r") : null;
      const socket = process.platform === "win32" ? `\\\\.\\pipe\\delegatus-${path.basename(cwd)}`
        : path.join(directory === null ? cwd : `/proc/self/fd/${directory}`, "s");
      const invalidation = publicationLatch();
      const delayedAppend = publicationLatch();
      const allowDelayedAppend = publicationLatch();
      const lateAppendCommitted = publicationLatch();
      const deadlineAdmission = publicationLatch();
      const allowDeadlineAdmission = publicationLatch();
      const stagedCommandReceived = publicationLatch();
      const allowStagedCommand = publicationLatch();
      const deadlineFailureRead = publicationLatch();
      const allowDeadlineFailureRead = publicationLatch();
      let expireDuringAdmission = false;
      let recoveryAuthorizationCalls = 0;
      let projectionReady = false;
      let authorized = true;
      let committed = false;
      let initialAppends = 0;
      let fileWaits = 0;
      const replacementOwner = "replacement-writer-fixture";
      let replaced = false;
      let retrySessionReads = 0;
      let lateAppendHeld = false;
      let loseProof = fault === "lost proof before retry" || fault === "late append after absent receipt" || fault === "proof unavailable through expiry"
        || fault === "budget expired during proof" || fault === "deadline expires during prompt admission"
        || fault === "deadline expires at first prompt socket write" || fault === "eligibility withdrawn during first-command authorization";
      loseProof ||= fault === "eligibility withdrawn before deadline failure transaction";
      let recoveryTime = 0;
      let expireOnRead = 0;
      async function loseReply(signal: AbortSignal | undefined) {
        if (signal && !signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      const server = serveRuntimeHost(socket, {
        async handle(request, options) {
          if ((fault === "delayed append with successor projection" || fault === "late append after absent receipt")
            && request.method === "append-session-fenced"
            && (request.params?.event as { payload?: { host?: string; turn?: string } } | undefined)?.payload?.host === "hosted"
            && (request.params?.event as { payload?: { host?: string; turn?: string } } | undefined)?.payload?.turn === "idle"
            && (fault !== "late append after absent receipt" || (initialAppends === 0 && !lateAppendHeld))) {
            if (fault === "late append after absent receipt") lateAppendHeld = true;
            delayedAppend.resolve();
            await allowDelayedAppend.promise;
          }
          if (request.method === "files-revision" && fault === "blocked file revision") {
            fileWaits += 1;
            await invalidation.promise;
          }
          const response = await runtime.handle(request, options);
          const input = request.params?.event as { kind?: string; payload?: { host?: string; turn?: string } } | undefined;
          if ((request.method === "append" || request.method === "append-session-fenced")
            && input?.kind === "session-status" && input.payload?.host === "hosted"
            && input.payload.turn === "idle" && host.sent.length === 0) {
            initialAppends += 1;
            if (initialAppends === 1) {
              committed = journal.readSession({ conversationId })?.host === "hosted";
              if (fault === "late append after absent receipt") lateAppendCommitted.resolve();
              if (fault !== "blocked file revision") {
                await loseReply(options?.signal);
              }
            }
          }
          if (fault === "late append after absent receipt" && request.method === "session-read"
            && ++retrySessionReads === 3) {
            allowDelayedAppend.resolve();
            await lateAppendCommitted.promise;
          }
          if (committed && loseProof && fault !== "late append after absent receipt" && request.method === "session-read") await loseReply(options?.signal);
          if (expireOnRead && initialAppends > 1 && request.method === "session-read") recoveryTime = expireOnRead;
          if (committed && fault === "revoked during reconciliation" && request.method === "session-read") authorized = false;
          if (committed && !replaced && fault === "writer replaced during reconciliation" && request.method === "session-read") {
            replaced = true;
            const key = registry.spawnReceipt(launchId)!.key!;
            const entry = registry.hostEntry(key)!;
            const epoch = entry.claimEpoch + 1;
            registry.upsert({ ...entry, claimOwner: replacementOwner, claimEpoch: epoch,
              structuredHost: { ...entry.structuredHost!, writerClaimEpoch: epoch } });
            journal.append({
              scope: { type: "session", id: conversationId }, kind: "session-status",
              payload: { conversationId, sessionKey: key, host: "hosted", turn: "idle", writerClaim: `${replacementOwner}:${epoch}`, activeTurnId: null },
            });
          }
          return response;
        },
      });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("listening", resolve);
          server.once("error", reject);
        });
        const activeClient = new UnixRuntimeHostClient(socket, 250);
        await bindStructuredDeliveryQueue([], { registry, client: activeClient, deferStartupWork: true });
        const spawning = spawnStructuredConversation({
          engine, receipt: begun.receipt, registry, client: activeClient,
          spec: { command: engine, cwd, windowName: "fixture", engine, launchProfile },
          account: { engine, accountId: "account-fixture", kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
          ["prompt"]: firstMessage,
          authorize: async () => {
            if (!authorized) throw new Error("fixture launch authorization withdrawn");
            if (expireDuringAdmission && projectionReady && ++recoveryAuthorizationCalls === 2) {
              deadlineAdmission.resolve();
              await allowDeadlineAdmission.promise;
            }
          },
        }, {
          startHost: async () => host,
          publishHost: async (key, runningHost, ownsOperation, stagedLaunchId) => {
            const unregister = await publishStructuredDeliveryHost({ key, host: runningHost }, ownsOperation, undefined, stagedLaunchId);
            projectionReady = true;
            return unregister;
          },
          bindHost: async (store, key, runningHost, owner, epoch) => {
            const state = await runningHost.health();
            store.setStructuredHostClaimed(key, {
              kind: engine === "claude" ? "claude-broker" : "codex-app-server",
              endpoint: state.endpoint, process: captureProcessIdentity(process.pid),
              eventCursor: state.eventCursor, protocolVersion: state.protocolVersion,
              writerClaimEpoch: epoch, activeTurnRef: state.activeTurnRef,
              pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
            }, "idle", owner, epoch);
            host.setPersistenceFlush(async () => {});
            return () => {};
          },
        });
        if (fault === "delayed append with successor projection") {
          await delayedAppend.promise;
          const key = registry.spawnReceipt(launchId)!.key!;
          const entry = registry.hostEntry(key)!;
          const nextEpoch = entry.claimEpoch + 1;
          registry.upsert({ ...entry, claimOwner: replacementOwner, claimEpoch: nextEpoch,
            structuredHost: { ...entry.structuredHost!, writerClaimEpoch: nextEpoch } });
          journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
            conversationId, sessionKey: key, hostKind: engine === "claude" ? "claude-broker" : "codex-app-server",
            host: "hosted", turn: "idle", writerClaim: `${replacementOwner}:${nextEpoch}`, activeTurnId: null,
            accountId: "successor-account", artifactPath: "successor-projection",
          } });
          allowDelayedAppend.resolve();
          await expect(spawning).rejects.toThrow();
          expect(journal.readSession({ conversationId })).toMatchObject({
            writerClaim: `${replacementOwner}:${nextEpoch}`, accountId: "successor-account", artifactPath: "successor-projection",
          });
          expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
          expect(host.sent).toHaveLength(0);
        } else if (fault === "revoked during reconciliation") {
          await expect(spawning).rejects.toThrow("fixture launch authorization withdrawn");
          expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
          expect(journal.readSession({ conversationId })?.host).not.toBe("hosted");
          expect(registry.spawnReceipt(launchId)?.state).toBe("failed");
          expect(host.sent).toHaveLength(0);
        } else if (fault === "writer replaced during reconciliation") {
          await expect(spawning).rejects.toThrow("staged launch writer was replaced during publication");
          expect(registry.spawnReceipt(launchId)?.state).toBe("path-pending");
          expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
          expect(journal.readSession({ conversationId })?.writerClaim).toStartWith(replacementOwner);
          expect(host.sent).toHaveLength(0);
          expect(host.releaseCount).toBe(0);
        } else if (fault === "late append after absent receipt") {
          await expect(spawning).resolves.toMatchObject({ state: "path-pending", initialMessage: "queued" });
          expect(journal.readSession({ conversationId })).toMatchObject({ host: "registering" });
          expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
          const recovery = stagedLaunchRecovery(registry.spawnReceipt(launchId))!;
          recoveryTime = recovery.nextTryAt;
          await recoverStagedStructuredLaunch(launchId, registry, activeClient, { now: () => recoveryTime });
          await recoverStagedStructuredLaunch(launchId, registry, activeClient, { now: () => recoveryTime + 60_000 });
          expect(committed).toBeTrue();
          expect(initialAppends).toBe(2);
          expect(registry.spawnReceipt(launchId)).toMatchObject({ state: "completed" });
          expect(journal.operationResult(`spawn_message_${launchId}`)?.receipt.status).toBe("delivered");
          expect(host.sent.map((item) => item.id)).toEqual([`spawn_message_${launchId}`]);
        } else if (loseProof || fault === "deadline expires during prompt admission" || fault === "deadline expires at first prompt socket write") {
          await expect(spawning).resolves.toMatchObject({ state: "path-pending", initialMessage: "queued" });
          expect(committed).toBeTrue();
          expect(host.sent).toHaveLength(0);
          expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
          const recovery = stagedLaunchRecovery(registry.spawnReceipt(launchId))!;
          expect(recovery.reason).toBe("staged host projection reconciliation timed out");
          await bindStructuredDeliveryQueue([]);
          journal.close();
          journal = new RuntimeJournal(journalPath, { structuredHosts: true });
          runtime = new RuntimeHost(journal, undefined, undefined, true);
          expect(journal.readSession({ conversationId })?.host).toBe("hosted");
          loseProof = false;
          await bindStructuredDeliveryQueue([], { registry, client: activeClient, deferStartupWork: true });
          const expiresAt = recovery.startedAt + STAGED_RECOVERY_BUDGET_MS;
          recoveryTime = fault === "proof unavailable through expiry" ? expiresAt : recovery.nextTryAt;
          expireOnRead = fault === "budget expired during proof" ? expiresAt : 0;
          if (fault === "deadline expires at first prompt socket write") {
            const originalCommand = activeClient.command.bind(activeClient);
            activeClient.command = (command, authorizeBeforeWrite) => {
              if (command.operationId === `spawn_message_${launchId}`) recoveryTime = expiresAt;
              return originalCommand(command, authorizeBeforeWrite);
            };
            const recovering = recoverStagedStructuredLaunch(launchId, registry, activeClient, { now: () => recoveryTime });
            await recovering;
            expect(registry.spawnReceipt(launchId)).toMatchObject({
              state: "failed", error: expect.stringContaining("staged launch publication deadline expired before the first prompt"),
            });
            expect(journal.operationResult(launchId)?.receipt).toMatchObject({ status: "failed", reason: expect.stringContaining("publication deadline expired") });
            expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
            expect(Object.values(registry.readOnlySnapshot().heldDeliveries).find(delivery =>
              delivery.command.operationId === `spawn_message_${launchId}`)).toMatchObject({
              state: "failed", attempts: 1, error: expect.stringContaining("staged launch publication deadline expired"),
            });
            expect(host.sent).toHaveLength(0);
            expect(host.releaseCount).toBe(1);
            expect(journal.readSession({ conversationId })?.host).not.toBe("hosted");
          } else
          if (fault === "deadline expires during prompt admission") {
            expireDuringAdmission = true;
            const recovering = recoverStagedStructuredLaunch(launchId, registry, activeClient, { now: () => recoveryTime });
            await deadlineAdmission.promise;
            recoveryTime = expiresAt;
            allowDeadlineAdmission.resolve();
            await recovering;
            expect(registry.spawnReceipt(launchId)).toMatchObject({
              state: "failed", error: expect.stringContaining("staged launch publication deadline expired before the first prompt"),
            });
            expect(journal.operationResult(launchId)?.receipt).toMatchObject({ status: "failed", reason: expect.stringContaining("publication deadline expired") });
            expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
            expect(host.sent).toHaveLength(0);
            expect(journal.readSession({ conversationId })?.host).not.toBe("hosted");
          } else if (fault === "eligibility withdrawn during first-command authorization") {
            let attemptEligible = true;
            recoveryTime = expiresAt - 600_000;
            const originalCommand = activeClient.command.bind(activeClient);
            activeClient.command = (command, authorizeBeforeWrite, admissionDeadline) => {
              if (command.operationId !== `spawn_message_${launchId}`) return originalCommand(command, authorizeBeforeWrite, admissionDeadline);
              stagedCommandReceived.resolve();
              return allowStagedCommand.promise.then(() => originalCommand(command, authorizeBeforeWrite, admissionDeadline));
            };
            const recovering = recoverStagedStructuredLaunch(launchId, registry, activeClient, {
              now: () => recoveryTime, eligible: () => attemptEligible,
            });
            await stagedCommandReceived.promise;
            attemptEligible = false;
            allowStagedCommand.resolve();
            await recovering;
            expect(registry.spawnReceipt(launchId)).toMatchObject({ state: "path-pending" });
            expect(journal.operationResult(launchId)?.receipt.status).not.toBe("failed");
            expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
            expect(host.sent).toHaveLength(0);
          } else if (fault === "eligibility withdrawn before deadline failure transaction") {
            let attemptEligible = true;
            recoveryTime = recovery.nextTryAt;
            const originalCommand = activeClient.command.bind(activeClient);
            activeClient.command = (command, authorizeBeforeWrite, admissionDeadline) => {
              if (command.operationId === `spawn_message_${launchId}`) recoveryTime = expiresAt;
              return originalCommand(command, authorizeBeforeWrite, admissionDeadline);
            };
            const originalOperationStatus = activeClient.operationStatus.bind(activeClient);
            let launchStatusReads = 0;
            activeClient.operationStatus = async (operationId, options) => {
              if (operationId === launchId && ++launchStatusReads === 2) {
                deadlineFailureRead.resolve();
                await allowDeadlineFailureRead.promise;
              }
              return originalOperationStatus(operationId, options);
            };
            const recovering = recoverStagedStructuredLaunch(launchId, registry, activeClient, {
              now: () => recoveryTime, eligible: () => attemptEligible,
            });
            await deadlineFailureRead.promise;
            attemptEligible = false;
            allowDeadlineFailureRead.resolve();
            await recovering;
            expect(registry.spawnReceipt(launchId)).toMatchObject({ state: "path-pending" });
            expect(journal.operationResult(launchId)?.receipt.status).not.toBe("failed");
            expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
            expect(host.sent).toHaveLength(0);
          } else {
            await recoverStagedStructuredLaunch(launchId, registry, activeClient, { now: () => recoveryTime });
            await recoverStagedStructuredLaunch(launchId, registry, activeClient, { now: () => recoveryTime + 60_000 });
          }
          if (fault !== "deadline expires during prompt admission" && fault === "lost proof before retry") {
            expect(registry.spawnReceipt(launchId)).toMatchObject({ state: "completed" });
            expect(journal.operationResult(`spawn_message_${launchId}`)?.receipt).toMatchObject({ status: "delivered" });
            expect(host.sent.map((item) => item.id)).toEqual([`spawn_message_${launchId}`]);
            expect(journal.operationResult(`spawn_message_${launchId}`)?.receipt.status).toBe("delivered");
            expect(initialAppends).toBe(2);
          } else if (fault !== "deadline expires during prompt admission" && fault !== "deadline expires at first prompt socket write"
            && fault !== "eligibility withdrawn during first-command authorization"
            && fault !== "eligibility withdrawn before deadline failure transaction") {
            expect(registry.spawnReceipt(launchId)).toMatchObject({
              state: "failed", error: expect.stringContaining("staged host projection reconciliation timed out"),
            });
            expect(journal.operationResult(launchId)?.receipt.status).toBe("failed");
            expect(journal.operationResult(`spawn_message_${launchId}`)).toBeNull();
            expect(host.sent).toHaveLength(0);
            expect(journal.readSession({ conversationId })).toMatchObject({ writerClaim: null });
            expect(journal.readSession({ conversationId })?.host).not.toBe("hosted");
            expect(initialAppends).toBe(fault === "proof unavailable through expiry" ? 1 : 2);
          }
        } else {
          await expect(spawning).resolves.toMatchObject({ state: "settled", initialMessage: "delivered" });
          expect(journal.operationResult(`spawn_message_${launchId}`)?.receipt.status).toBe("delivered");
          expect(host.sent.map((item) => item.id)).toEqual([`spawn_message_${launchId}`]);
          expect(registry.spawnReceipt(launchId)?.state).toBe("completed");
          if (fault === "blocked file revision") expect(fileWaits).toBeGreaterThan(0);
        }
        expect(committed).toBeTrue();
        if (fault !== "lost proof before retry" && fault !== "late append after absent receipt" && fault !== "budget expired during proof") {
          expect(initialAppends).toBe(fault === "deadline expires during prompt admission"
            || fault === "deadline expires at first prompt socket write"
            || fault === "eligibility withdrawn during first-command authorization"
            || fault === "eligibility withdrawn before deadline failure transaction" ? 2 : 1);
        }
      } finally {
        invalidation.resolve();
        allowStagedCommand.resolve();
        allowDeadlineFailureRead.resolve();
        const key = registry.spawnReceipt(launchId)?.key;
        if (key) await releaseStructuredDeliveryHost(key, host);
        await host.release();
        await bindStructuredDeliveryQueue([]);
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (directory !== null) fs.closeSync(directory);
        journal.close();
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
});

async function publicationBoundary<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("publication fixture boundary timed out")), 5_000);
    })]);
  } finally { clearTimeout(timer); }
}

test.each(["off", "sqlite", "sqlite superseded"] as const)("startup recovery does not retire its live restart replacement from an obsolete pre-staging snapshot (%s)", async (scenario) => {
  const sqliteMode = scenario === "off" ? "off" : "sqlite";
  const cwd = fs.mkdtempSync(path.join(sandbox, "publication-race-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode });
  const journal = new RuntimeJournal(path.join(cwd, "journal.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const id = crypto.randomUUID();
  const artifactPath = path.join(cwd, `${id}.jsonl`);
  const profile = emptyLaunchProfile({ cwd });
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex", cwd, transport: "structured", accountId: "account-a",
    clientAttemptId: "pipeline_fixture_review_2", launchProfile: profile, requestDigest: "d".repeat(64),
  });
  if (begun.kind !== "created") throw new Error("fixture admission failed");
  const host = new RoundTripHost("codex", artifactPath, id);
  const starting = publicationLatch();
  const allowStart = publicationLatch();
  const recoveryRead = publicationLatch();
  const allowRecoveryRead = publicationLatch();
  const published = publicationLatch();
  const allowPublish = publicationLatch();
  let starts = 0;
  let publications = 0;
  await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true });
  const originalStatus = client.operationStatus;
  let trap = false;
  client.operationStatus = async (operationId) => {
    if (trap && operationId === begun.receipt.launchId) {
      trap = false;
      recoveryRead.resolve();
      await allowRecoveryRead.promise;
    }
    return originalStatus(operationId);
  };
  const spawning = spawnStructuredConversation({
    engine: "codex", receipt: begun.receipt, registry, client,
    "prompt": "Review the already published stage",
    spec: { command: "codex", cwd, windowName: "fixture", engine: "codex", launchProfile: profile },
    account: { engine: "codex", accountId: "account-a", kind: "managed", home: cwd,
      transcriptRoot: cwd, env: { NODE_ENV: "test" } },
  }, {
    startHost: async () => {
      starts += 1;
      starting.resolve();
      await allowStart.promise;
      return host;
    },
    bindHost: async (store, key, runningHost, owner, epoch) => {
      const state = await runningHost.health();
      store.setStructuredHostClaimed(key, {
        kind: "codex-app-server", endpoint: state.endpoint, process: captureProcessIdentity(process.pid),
        eventCursor: state.eventCursor, protocolVersion: state.protocolVersion, writerClaimEpoch: epoch,
        activeTurnRef: state.activeTurnRef, pendingAttention: state.pendingAttention, activeFlags: state.activeFlags,
      }, "idle", owner, epoch);
      return () => {};
    },
    publishHost: async (key, runningHost, owns) => {
      publications += 1;
      const detach = await publishStructuredDeliveryHost({ key, host: runningHost }, owns);
      published.resolve();
      await allowPublish.promise;
      return detach;
    },
    processIdentity: () => captureProcessIdentity(process.pid), durableSetupTimeoutMs: 10_000,
  }).then((response) => ({ response, error: null }), (error) => ({ response: null, error: String(error.message) }));
  let recovering: Promise<void> | undefined;
  try {
    await publicationBoundary(starting.promise);
    if (scenario === "sqlite superseded") {
      await new Promise((resolve) => setTimeout(resolve, 2));
      const replacement = beginLegacySpawnFixture(registry, {
        engine: "codex", cwd, transport: "structured", accountId: "account-a",
        clientAttemptId: "pipeline_fixture_review_3", launchProfile: profile,
        requestDigest: "d".repeat(64),
      });
      expect(replacement.kind).toBe("created");
    }
    trap = true;
    recovering = recoverPendingStructuredSpawns(registry, client);
    await publicationBoundary(Promise.race([recoveryRead.promise, recovering]));
    trap = false;
    allowStart.resolve();
    await publicationBoundary(published.promise);
    allowRecoveryRead.resolve();
    await publicationBoundary(recovering);
    allowPublish.resolve();
    const outcome = await publicationBoundary(spawning);
    if (outcome.error) {
      expect(outcome.error).toBe("staged launch was released before publication completed");
      expect(starts).toBe(1);
      expect(publications).toBe(1);
      expect(host.sent).toHaveLength(0);
    }
    expect(outcome.error).toBeNull();
    expect(outcome.response).toMatchObject({ state: "settled", initialMessage: "delivered" });
    expect(registry.readOnlySnapshot().receipts[begun.receipt.launchId]?.state).toBe("completed");
    expect(starts).toBe(1);
    expect(publications).toBe(1);
    expect(host.sent).toHaveLength(1);
    await recoverPendingStructuredSpawns(registry, client);
    await recoverPendingStructuredSpawns(registry, client);
    expect(starts).toBe(1);
    expect(publications).toBe(1);
    expect(host.sent).toHaveLength(1);
  } finally {
    allowStart.resolve();
    allowRecoveryRead.resolve();
    allowPublish.resolve();
    await spawning;
    await recovering?.catch(() => {});
    await host.release();
    await bindStructuredDeliveryQueue([]);
    journal.close();
  }
}, 15_000);

test("starting recovery respects the current admission owner and retains its stale deadline", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "starting-recovery-fence-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured",
    launchProfile: emptyLaunchProfile({ cwd }) });
  if (begun.kind !== "created") throw new Error("fixture admission failed");
  const createdAt = Date.parse(begun.receipt.createdAt);
  const reason = `structured spawn interrupted before identity staging: ${begun.receipt.launchId}`;
  expect((await registry.failStructuredSpawnOffLoop(begun.receipt.launchId, reason, {
    startingRecovery: { now: createdAt + 1, timeoutMs: STALE_STRUCTURED_SPAWN_TIMEOUT_MS },
  })).claimed).toBe(false);
  expect(registry.readOnlySnapshot().receipts[begun.receipt.launchId]!.state).toBe("starting");
  expect((await registry.failStructuredSpawnOffLoop(begun.receipt.launchId, reason, {
    startingRecovery: { now: createdAt + STALE_STRUCTURED_SPAWN_TIMEOUT_MS, timeoutMs: STALE_STRUCTURED_SPAWN_TIMEOUT_MS },
  })).claimed).toBe(true);
  expect(registry.readOnlySnapshot().receipts[begun.receipt.launchId]!.state).toBe("failed");
});


test("a capability write interruption before startHost retains prepublication recovery evidence", async () => {
  const { RegistryWriterBusyError } = await import("@/lib/agent/registry");
  const { setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const { defaultPipelinePorts } = await import("@/lib/pipelines/engine");
  const cwd = fs.mkdtempSync(path.join(sandbox, "capability-interruption-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const launchProfile = emptyLaunchProfile({ cwd });
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, transport: "structured", launchProfile });
  if (begun.kind !== "created") throw new Error("fixture admission failed");
  let starts = 0;
  const interrupted = spyOn(registry, "rotateSpawnCapabilityForReceipt").mockImplementation(() => {
    throw new RegistryWriterBusyError("registry.rotateSpawnCapabilityForReceipt", "fixture writer");
  });
  setAgentRegistryForTests(registry);
  try {
    await expect(spawnStructuredConversation({ engine: "claude", receipt: begun.receipt, registry, client,
      spec: { command: "claude", cwd, windowName: "fixture", engine: "claude", launchProfile },
      account: { engine: "claude", accountId: "default", kind: "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
      "prompt": "Review",
    }, { startHost: async () => { starts++; throw new Error("unexpected host start"); } }))
      .rejects.toThrow("registry.rotateSpawnCapabilityForReceipt");
    expect(starts).toBe(0);
    expect(registry.spawnReceipt(begun.receipt.launchId)).toMatchObject({ state: "failed", key: null,
      error: expect.stringContaining("structured spawn interrupted before identity staging:") });
    const ports = defaultPipelinePorts({ spawnRecoveryClient: () => client });
    expect(await ports.unpublishedLaunchRetrySafe!(begun.receipt.launchId)).toBe(true);
    journal.executeOperation({ kind: "send", operationId: `spawn_message_${begun.receipt.launchId}`,
      idempotencyKey: `spawn_${begun.receipt.launchId}`, conversationId: begun.receipt.conversationId,
      text: "Review", policy: "queue" });
    expect(await ports.unpublishedLaunchRetrySafe!(begun.receipt.launchId)).toBe(false);
    expect(starts).toBe(0);
  } finally { interrupted.mockRestore(); setAgentRegistryForTests(null); registry.close(); journal.close(); }
});

test.each(["pending", "expired", "withdrawn", "replaced", "superseded", "queue-expired", "queue-replaced", "queue-unknown", "queue-current"] as const)(
  "a staged seat releases its first message only under the committed designation (%s)", async scenario => {
    const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, failOrchestratorSeatIntent, orchestratorSeatFor } =
      await import("@/lib/orchestrator/seats");
    const { setAgentRegistryForTests } = await import("@/lib/agent/registry");
    const { setSeatCommandDependenciesForTests, productionSeatCommandDependencies } = await import("@/lib/orchestrator/seatCommand");
    const project = `seat-launch-${scenario}`;
    const cwd = path.join(sandbox, project);
    fs.mkdirSync(cwd, { recursive: true });
    const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeClient(journal);
    const id = ["00000000", "0000", "4000", "8000", String({ pending: 1, expired: 2, withdrawn: 3, replaced: 4, superseded: 5, "queue-expired": 6, "queue-replaced": 7, "queue-unknown": 8, "queue-current": 9 }[scenario]).padStart(12, "0")].join("-");
    const artifactPath = path.join(cwd, `session-${id}.jsonl`);
    const child = Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    const native = captureProcessIdentity(child.pid);
    const stopChild = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await child.exited;
    };
    const host = new class extends RoundTripHost {
      override async health(): Promise<HostState> {
        return { ...await super.health(), pid: native.pid, processStartIdentity: native.startIdentity };
      }
      override async release() {
        await stopChild();
        await super.release();
      }
    }("codex", artifactPath, id);
    const clientRequestId = `rotate-${scenario}`;
    const incumbent = `conversation_incumbent-${scenario}`;
    let now = Date.parse("2026-07-29T12:00:00Z");
    const at = () => new Date(now).toISOString();
    setAgentRegistryForTests(registry);
    setSeatCommandDependenciesForTests({ ...productionSeatCommandDependencies, now: at,
      startBoardReport: undefined, automaticReplacementHold: () => null });
    try {
      beginOrchestratorSeatIntent({ project, clientRequestId: project, mode: "existing", mandate: "Coordinate work.", now: at() });
      const old = completeOrchestratorSeatIntent({ project, clientRequestId: project, conversationId: incumbent, path: null, now: at() });
      if (old.kind !== "activated") throw new Error("expected an incumbent");
      const next = beginOrchestratorSeatIntent({ project, clientRequestId, mode: "spawn", engine: "codex", model: "gpt-5.6-luna",
        mandate: "Continue work.", automaticReplacement: { conversationId: incumbent, seatEpoch: old.seat.seatEpoch }, now: at() });
      if (next.kind !== "begun") throw new Error("expected a pending seat");
      const request = { engine: "codex" as const, cwd, transport: "structured" as const, accountId: "account-a",
        role: "orchestrator", explicitProject: project, clientAttemptId: clientRequestId,
        seatMandate: { project, seatEpoch: next.seat.seatEpoch, deadlineAt: now + 1000 } };
      const begun = beginLegacySpawnFixture(registry, request);
      if (begun.kind !== "created") throw new Error("expected a new reservation");
      const receipt = begun.receipt;
      const deliveries: string[] = [];
      const queued = scenario.startsWith("queue-");
      const key = { engine: "codex" as const, sessionId: id };
      const operationId = `spawn_message_${receipt.launchId}`;
      const launching = spawnStructuredConversation({
        engine: "codex", receipt, registry, client,
        spec: { command: "codex", cwd, windowName: "rotation", engine: "codex", transcript: artifactPath },
        account: { engine: "codex", accountId: request.accountId, kind: "managed", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
        ["prompt"]: next.seat.mandate,
      }, {
        now: () => now,
        startHost: async () => {
          if (scenario === "expired") now += 1000;
          if (scenario === "withdrawn") failOrchestratorSeatIntent(project, clientRequestId, "rotation cancelled", at());
          if (scenario === "replaced") completeOrchestratorSeatIntent({ project, clientRequestId, conversationId: "conversation_other",
            launchId: receipt.launchId, path: null, now: at() });
          return host;
        },
        bindHost: async (store, key, running, owner, epoch) => {
          const state = await running.health();
          store.setStructuredHostClaimed(key, { kind: "codex-app-server", endpoint: state.endpoint,
            process: native, eventCursor: state.eventCursor,
            protocolVersion: state.protocolVersion, writerClaimEpoch: epoch, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
          "idle", owner, epoch);
          return () => {};
        },
        publishHost: async () => async () => {},
        deliverFirst: async input => {
          if (scenario === "superseded") {
            beginOrchestratorSeatIntent({ project, clientRequestId: "next", mode: "existing", mandate: "Coordinate work.", now: at() });
            completeOrchestratorSeatIntent({ project, clientRequestId: "next", conversationId: "conversation_other", path: null, now: at() });
          }
          await input.firstMessageAdmissionGuard?.();
          if (queued) {
            await client.append({ scope: { type: "session", id: receipt.conversationId }, kind: "session-status",
              payload: { conversationId: receipt.conversationId, sessionKey: key, hostKind: "codex-app-server",
                host: "hosted", turn: "idle", provenance: "structured", accountId: request.accountId, cwd,
                artifactPath, capabilities: { steer: true, structuredAttention: true }, activeTurnId: null } });
            await client.command({ kind: "send", operationId, conversationId: receipt.conversationId,
              idempotencyKey: `spawn_${receipt.launchId}`, text: next.seat.mandate, policy: "queue" });
            throw new StructuredInitialMessageTimeoutError("first message still queued");
          }
          deliveries.push(orchestratorSeatFor(project).active!.conversationId!);
        },
        processIdentity: () => captureProcessIdentity(process.pid),
      });
      if (queued) {
        await launching;
        expect(registry.spawnReceipt(receipt.launchId)?.state).toBe("path-pending");
        expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");
        expect(registry.spawnReceipt(receipt.launchId)?.key).toEqual(key);
        expect(registry.conversation(receipt.conversationId)?.generations.at(-1)?.id).toBe(id);
        let paused = true;
        const batch = client.effectBatch.bind(client);
        client.effectBatch = async (...args) => paused ? [] : batch(...args);
        await bindStructuredDeliveryQueue([{ key, host }], { registry, client, now: () => now });
        expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");
        const { structuredDeliveryHostForConversation } = await import("./structuredDeliveryController");
        expect(structuredDeliveryHostForConversation(receipt.conversationId, registry)).toBe(host);
        expect((await host.health()).status).toBe("idle");
        if (scenario === "queue-replaced") {
          const newer = { project, clientRequestId: "next", conversationId: "conversation_other", now: at() };
          beginOrchestratorSeatIntent({ ...newer, mode: "existing", mandate: "Coordinate work." });
          completeOrchestratorSeatIntent({ ...newer, path: null });
        } else now += scenario === "queue-current" ? 999 : 1000;
        if (scenario !== "queue-unknown") {
          paused = false;
          await kickStructuredDeliveryQueue();
          await waitFor(() => ["failed", "delivered"].includes(journal.operationResult(operationId)?.receipt.status ?? ""));
          if (scenario === "queue-current") {
            expect(host.sent.map(entry => entry.text)).toEqual([next.seat.mandate]);
            expect(journal.operationResult(operationId)?.receipt.status).toBe("delivered");
            return;
          }
          expect(journal.operationResult(operationId)?.receipt.status).toBe("failed");
          if (scenario === "queue-expired") {
            const { SEAT_MANDATE_REFUSED } = await import("@/lib/orchestrator/seats");
            expect(journal.operationResult(operationId)?.receipt.reason).toBe(SEAT_MANDATE_REFUSED);
          }
        }
        const { recoverStagedStructuredLaunch } = await import("./structuredSpawn");
        const recovery = stagedLaunchRecovery(registry.spawnReceipt(receipt.launchId))!;
        for (let pass = 0; pass < 2; pass++) {
          await recoverStagedStructuredLaunch(receipt.launchId, registry, client, { now: () => recovery.nextTryAt + pass * 5000 });
        }
        expect(host.sent).toEqual([]);
        expect(registry.spawnReceipt(receipt.launchId)?.state).toBe(scenario === "queue-unknown" ? "path-pending" : "failed");
        expect(host.releaseCount).toBe(scenario === "queue-unknown" ? 0 : 1);
        expect(orchestratorSeatFor(project).active?.conversationId).toBe(scenario === "queue-replaced"
          ? "conversation_other" : scenario === "queue-unknown" ? receipt.conversationId : incumbent);
      } else if (scenario === "pending") {
        await launching;
        expect(deliveries).toEqual([receipt.conversationId]);
        expect(orchestratorSeatFor(project).active?.intent.launchId).toBe(receipt.launchId);
      } else {
        await expect(launching).rejects.toThrow(/seat|designation/);
        expect(deliveries).toEqual([]);
        expect(host.releaseCount).toBe(1);
        expect(child.signalCode).toBe("SIGTERM");
        expect(registry.spawnReceipt(receipt.launchId)?.state).toBe("failed");
        expect(orchestratorSeatFor(project).active?.conversationId).toBe(scenario === "replaced" || scenario === "superseded" ? "conversation_other" : incumbent);
      }
    } finally {
      if (scenario.startsWith("queue-")) await bindStructuredDeliveryQueue([], { registry, client: null });
      setSeatCommandDependenciesForTests(null);
      setAgentRegistryForTests(null);
      await stopChild();
      registry.close();
      journal.close();
    }
  });
