import { runtimeJournalClient, structuredRestartFixture, projectHostedRestart, waitFor, recipientDispatchPipeline, openTurnRecords, recentTurnRecords, addStructuredRestartConversation, activeSeat } from "./startupRecipient.fixture";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { ownFixtureTree, stopFixtureTree } from "@/lib/testing/fixtureProcess";
import { Database } from "bun:sqlite";
import { readHostExit, recordHostStop } from "./hostExit";
import { afterEach, expect, setDefaultTimeout, setSystemTime, spyOn, test } from "bun:test";

// Durable startup fixtures yield between phases. Supervise their whole pass
// without leaving a five-second caller running into the next test's controller.
setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { SUPPORTED_CODEX_VERSIONS } from "@/lib/accounts/codexVersions";
import { drainHeldDeliveries } from "@/lib/accounts/migration/coordinator";
import { AgentRegistry, normalizeRegistry } from "@/lib/agent/registry";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import {
  activeOrchestratorSeats,
  beginOrchestratorSeatIntent,
  completeOrchestratorSeatIntent,
  type OrchestratorSeat,
} from "@/lib/orchestrator/seats";
import { procBackend } from "@/lib/proc";
import { buildPipeline, loadPipelinesForStartup, savePipelines, withPipelineMutation, PIPELINES_SCHEMA_VERSION } from "@/lib/pipelines/store";
import { captureProcessIdentity } from "@/lib/processIdentity";
import * as startupActivity from "@/lib/scanner/activity";
import { turnStateFromRecords } from "@/lib/scanner/activity";
import * as sqliteReads from "@/lib/sqliteReadAttribution";
import * as pipelineStore from "@/lib/pipelines/store";
import * as pipelineState from "@/lib/state/sqliteStateStore";
import { stateLockProcessKind } from "@/lib/state/lockWait";
import { RuntimeJournal } from "@/runtime-host/journal";
import { activateViewerRuntimeWhenCurrent, runStructuredHostStartup } from "@/lib/viewerInstrumentation";

import { RuntimeHostUnavailableError, type RuntimeHostClient } from "./client";
import * as darwinRuntime from "@/lib/proc/darwinIdentity";
import {
  bindStructuredDeliveryQueue,
  hasStructuredDeliveryHost,
  hasStructuredDeliveryController,
  publishStructuredDeliveryHost,
  releaseStructuredDeliveryHost,
  structuredDeliveryHostForConversation,
} from "./structuredDeliveryController";
import { STRUCTURED_STARTUP_PASS_DEADLINE_MS, StructuredStartupDeadlineError } from "./startupWork";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { STRUCTURED_DELIVERY_TIMING } from "./structuredDeliveryQueue";
import { createFakeDeliveryLedger, FakeEngineHost } from "./fixtures/fakeEngineHost";
import {
  adoptClaudeRegistryHosts,
  adoptCodexRegistryHosts,
  demoteSkippedStructuredRegistryHosts,
  type StructuredHostAdoptionFilter,
} from "./registry";
import { deliverHeldStructuredMessage, enqueueStructuredMessage } from "./structuredMessageDelivery";
import { didStructuredHostStartupFail, structuredStartupStatus } from "./startupStatus";
import * as startupStatus from "./startupStatus";
import { adoptStructuredHostsAtStartup, pipelineStartupTargetDeferred, prepareStructuredStartupRecipient, startupTelegramGrantCheck, structuredStartupDeferral, structuredStartupHosts, type StructuredStartupDependencies } from "./startup";
import { interruptionObligationDirectory, interruptionObligationStore, initializeRecipientInterruptionIndex } from "./interruptionObligations";
import { TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH } from "./telegramConnectorEnv";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import * as structuredRecovery from "./structuredRecovery";
import { CHECKOUT_MERGER_CAPTURE, CHECKOUT_MERGER_WINDOW_MS, type CheckoutMergerCut } from "./checkoutMergerRecovery";
import { ClaudeStreamBrokerHost } from "./claudeStreamBrokerHost";
import { CodexAppServerHost } from "./codexAppServerHost";
import { verifiedCodexSocketOwner } from "./codexSocketTransport";
import { orphanWriterTree } from "./fixtures/orphanWriterTree";
import { setTelegramLaunchRepairForTests } from "@/lib/telegram/launchReadiness";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { clearTelegramConnection, deleteTelegramSession, saveTelegramSession, writeTelegramConnection, TELEGRAM_CONNECTOR_TOKEN_ENV } from "@/lib/telegram/sessionStore";

class ObservedDeliveryHost extends FakeEngineHost {
  readonly sent = Promise.withResolvers<void>();
  override async send(entry: Parameters<FakeEngineHost["send"]>[0]) {
    const receipt = await super.send(entry);
    this.sent.resolve();
    return receipt;
  }
}

function runtimeClient(journal: RuntimeJournal): RuntimeHostClient {
  return {
    snapshot: async () => journal.snapshot(),
    events: async (after) => journal.replay(after),
    waitEvents: async (after) => journal.replay(after),
    append: async (event) => journal.append(event),
    operation: async (event) => journal.append(event),
    command: async (command) => journal.executeOperation(command),
    operationStatus: async (operationId) => journal.operationResult(operationId),
    retryOperation: async (operationId) => journal.retryOperation(operationId),
    effectBatch: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (operationId, status, details) => journal.transitionOperation(operationId, status, details),
  } as RuntimeHostClient;
}

for (const omitSkillsInstructions of [false, true])
test.each(["full", "restricted"] as const)(`startup replays durable Codex sandbox=%s and permission mode (skills omitted=${omitSkillsInstructions})`, async (sandbox) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-access-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const artifactPath = path.join(directory, "access-thread.jsonl");
  const key = { engine: "codex" as const, sessionId: "access-thread" };
  registry.upsert({ key, artifactPath, cwd: directory, accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: directory, sandbox, omitSkillsInstructions, readOnly: false, permissionMode: "on-request" }),
    status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  try {
    await adoptStructuredHostsAtStartup({ registry, client: null,
      refreshTranscriptState: async () => {}, orchestratorSeats: () => [],
      resolveCodexOwner: () => null,
      adopt: async (store, optionsFor) => {
        const options = await optionsFor(store.readOnlySnapshot().entries["codex:access-thread"]!);
        try {
          expect(options.omitSkillsInstructions).toBe(omitSkillsInstructions);
          expect(options).toMatchObject({ sandbox: sandbox === "full" ? "danger-full-access" : "workspace-write", approvalPolicy: "on-request", nativeMemoryEnabled: false });
        } finally { options.releaseCleanup?.(); }
        return [];
      }, adoptClaude: async () => [],
    });
  } finally {
    await bindStructuredDeliveryQueue([]);
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each([false, true])("startup socket adoption preserves skills policy (delegated=%s)", async (delegated) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-skills-"));
  const socket = path.join(directory, "rpc.sock");
  const server = net.createServer(connection => connection.end());
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  fs.chmodSync(directory, 0o700); fs.chmodSync(socket, 0o600);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const key = { engine: "codex" as const, sessionId: "skills-socket" };
  registry.upsert({ key, artifactPath: path.join(directory, "rollout.jsonl"), cwd: directory, accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: directory, omitSkillsInstructions: delegated, mcpServers: ["viewer"], plugins: [] }),
    status: "idle", host: null, claimEpoch: 1, claimOwner: null, pendingAction: null,
    structuredHost: { kind: "codex-app-server", endpoint: `codex-unix:${socket}`, process: captureProcessIdentity(process.pid)!,
      eventCursor: 0, protocolVersion: "fixture", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
  let observed = false;
  try {
    expect(verifiedCodexSocketOwner({ endpoint: `codex-unix:${socket}`, process: captureProcessIdentity(process.pid)! })).toBe(true);
    await adoptStructuredHostsAtStartup({ registry, client: null, orchestratorSeats: () => [],
      resolveCodexOwner: () => null, refreshTranscriptState: async () => {},
      adopt: async (store, optionsFor) => {
        const options = await optionsFor(store.readOnlySnapshot().entries["codex:skills-socket"]!);
        expect(options.omitSkillsInstructions).toBe(delegated);
        expect(options.mcpServers).toEqual(["viewer"]);
        expect(options.plugins).toEqual([]);
        observed = true;
        return [];
      }, adoptClaude: async () => [],
    });
    expect(observed).toBe(true);
  } finally {
    await bindStructuredDeliveryQueue([]);
    registry.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["codex", "claude"] as const)("legacy %s seat profiles receive the current orchestrator rules on boot", async (engine) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-startup-seat-memory-${engine}-`));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  const project = `seat-startup-${engine}`;
  const rule = "Read the latest transcript tail before calling a conversation stalled.";
  const { leaveSeatLessons } = await import("@/lib/memory/roleStore");
  leaveSeatLessons({
    source: { origin: "seat", project, roleId: "orchestrator", fixRound: false, conversationId: "conversation_legacy_seat" },
    lessons: [{ scope: "role", rule, why: "A status read reported a false stall." }],
  });
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const artifactPath = path.join(directory, `${engine}-legacy-seat.jsonl`);
  const sessionId = `${engine}-legacy-seat`;
  const conversation = registry.ensureConversation(engine, artifactPath, "managed");
  registry.upsert({
    key: { engine, sessionId }, artifactPath, cwd: directory, accountId: "managed",
    launchProfile: emptyLaunchProfile({ cwd: directory }),
    status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
  });
  registry.stampOrchestratorSeatIdentity({
    project, seatEpoch: 1, conversationId: conversation.id, predecessorConversationId: null,
    designatedAt: "2026-10-12T09:00:00.000Z", activatedAt: "2026-10-12T09:00:01.000Z",
  });
  let instructions: string | undefined;
  try {
    await adoptStructuredHostsAtStartup({
      registry,
      resolveCodexOwner: () => ({ home: directory, kind: "managed" }),
      resolveClaudeOwner: () => ({ home: directory, kind: "managed", transcriptRoot: directory, env: { NODE_ENV: "test", HOME: directory } }),
      adopt: async (_store, optionsFor) => {
        if (engine === "codex") {
          const options = await optionsFor(registry.snapshot().entries[`${engine}:${sessionId}`]!);
          instructions = (options as { developerInstructions?: string }).developerInstructions;
        }
        return [];
      },
      adoptClaude: async (_store, optionsFor) => {
        if (engine === "claude") {
          const options = await optionsFor(registry.snapshot().entries[`${engine}:${sessionId}`]!);
          instructions = (options as { appendSystemPrompt?: string }).appendSystemPrompt;
        }
        return [];
      },
    });
  } finally {
    await bindStructuredDeliveryQueue([]);
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
  expect(instructions).toContain(rule);
});

test.each(["codex", "claude"] as const)("a replacement %s boot host can cite the rule from its new instructions", async engine => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-legatus-"));
  const savedState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = ["12222222", "2222", "4222", "8222", "222222222222"].join("-");
  const key = { engine, sessionId };
  const project = "boot-memory-project";
  const instruction = "Consult the latest form before applying a retained review decision.";
  const { leaveSeatLessons } = await import("@/lib/memory/roleStore");
  const { legatusDecisionRule } = await import("@/lib/memory/legatusCitation");
  const { memoryDeliveries } = await import("@/lib/memory/deliveryLedger");
  const { conversation } = addStructuredRestartConversation(registry, directory, { engine, sessionId, status: "unhosted", turn: "busy" });
  const left = leaveSeatLessons({
    source: { origin: "seat", project, roleId: "legatus", fixRound: false, conversationId: conversation.id },
    lessons: [{ scope: "role", rule: instruction, why: "An answer revised the earlier choice." }],
    now: "2026-11-25T10:00:00.000Z",
  }).left[0]!;
  registry.upsert({ ...registry.hostEntry(key)!, pendingAction: "handoff",
    launchProfile: emptyLaunchProfile({ cwd: directory, learnedRules: { project, roleId: "legatus" } }) });
  const identity = captureProcessIdentity(process.pid);
  const host = new FakeEngineHost(createFakeDeliveryLedger());
  const state = await host.health();
  Object.assign(host, {
    health: async () => ({ ...state, pid: identity.pid, processStartIdentity: identity.startIdentity, sessionKey: sessionId }),
    setWriterFence: () => {}, onStateChange: () => () => {},
  });
  const opened: string[] = [];
  const open = async (text: string | undefined) => {
    expect(text).toContain(instruction);
    expect(memoryDeliveries().at(-1)?.delivery).toMatchObject({ conversationId: conversation.id, confirmed: false });
    expect(() => legatusDecisionRule(project, conversation.id, left.id)).toThrow("received or opened");
    opened.push(left.id);
    return host as never;
  };
  try {
    const adopted = await adoptStructuredHostsAtStartup({
      registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      resolveCodexOwner: () => ({ home: directory, kind: "managed" }),
      resolveClaudeOwner: () => ({ home: directory, kind: "managed", transcriptRoot: directory, env: { NODE_ENV: "test", HOME: directory } }),
      adopt: engine === "codex" ? (store, options, env, filter, processed, hooks) =>
        adoptCodexRegistryHosts(store, options, { ...env, NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" }, filter, processed, {
          ...hooks, adoptHost: (_id, opts) => open(opts.developerInstructions),
        }) : async () => [],
      adoptClaude: engine === "claude" ? (store, options, env, filter, processed, hooks) =>
        adoptClaudeRegistryHosts(store, options, { ...env, NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" }, filter, processed, {
          ...hooks, adoptHost: (_id, opts) => open(opts.appendSystemPrompt),
        }) : async () => [],
    });
    expect(adopted.map(item => item.key)).toEqual([key]);
    expect(opened).toEqual([left.id]);
    expect(legatusDecisionRule(project, conversation.id, left.id)?.ruleId).toBe(left.id);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    if (savedState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = savedState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["codex", "claude"] as const)("startup keeps an undesignated pipeline orchestrator clean on %s", async (engine) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-startup-pipeline-orchestrator-${engine}-`));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const selector = { project: "pipeline-project", roleId: "builder" };
  const begun = beginLegacySpawnFixture(registry, {
    engine, cwd: directory, role: "orchestrator", explicitProject: "pipeline-project",
    launchProfile: emptyLaunchProfile({ cwd: directory, cleanMemory: true, learnedRules: selector }),
    memberships: [{ kind: "pipeline", containerId: "pipeline-run", role: "orchestrator", slot: "review:1",
      stageId: "review", stageOrder: 1, round: 1, parentConversationId: null }],
  });
  if (begun.kind !== "created") throw new Error("fixture admission failed");
  const transcript = path.join(directory, `${engine}-pipeline-orchestrator.jsonl`);
  fs.writeFileSync(transcript, JSON.stringify(engine === "codex"
    ? { type: "session_meta", payload: { id: `${engine}-pipeline-orchestrator` } }
    : { sessionId: `${engine}-pipeline-orchestrator` }) + "\n");
  registry.completeSpawn(begun.receipt.launchId, {
    key: { engine, sessionId: `${engine}-pipeline-orchestrator` }, artifactPath: transcript,
    cwd: directory, accountId: "account", status: "dead", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null,
  });
  let options: { cleanMemory?: boolean; omitSkillsInstructions?: boolean; developerInstructions?: string; appendSystemPrompt?: string } | undefined;
  try {
    await adoptStructuredHostsAtStartup({
      registry, client: null, refreshTranscriptState: async () => {}, orchestratorSeats: () => [],
      resolveCodexOwner: () => null, resolveClaudeOwner: () => null,
      adopt: async (store, optionsFor) => {
        if (engine === "codex") options = await optionsFor(store.readOnlySnapshot().entries[`codex:${engine}-pipeline-orchestrator`]!) as { cleanMemory?: boolean; developerInstructions?: string; appendSystemPrompt?: string };
        return [];
      },
      adoptClaude: async (store, optionsFor) => {
        if (engine === "claude") options = await optionsFor(store.readOnlySnapshot().entries[`claude:${engine}-pipeline-orchestrator`]!) as { cleanMemory?: boolean; developerInstructions?: string; appendSystemPrompt?: string };
        return [];
      },
    });
  } finally {
    await bindStructuredDeliveryQueue([]);
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
  expect(options?.cleanMemory).toBe(true);
  if (engine === "codex") expect(options?.omitSkillsInstructions).toBe(true);
  expect(options?.developerInstructions ?? options?.appendSystemPrompt ?? "").not.toContain("Read the latest transcript tail");
});

test("startup publishes the structured controller before transcript refresh settles", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-early-controller-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  let refreshStarted!: () => void;
  const refreshStartedPromise = new Promise<void>((resolve) => { refreshStarted = resolve; });
  let releaseRefresh!: () => void;
  const refreshRelease = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  const startup = adoptStructuredHostsAtStartup({
    registry,
    client,
    refreshTranscriptState: async () => {
      refreshStarted();
      await refreshRelease;
    },
    adopt: async () => [],
    adoptClaude: async () => [],
  });
  await refreshStartedPromise;

  const sessionId = "early-controller-session";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd: directory,
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: directory }),
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:early-controller",
      process: null,
      eventCursor: 0,
      protocolVersion: "test",
      writerClaimEpoch: 0,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  const key = { engine: "codex" as const, sessionId };
  const host = Object.assign(new FakeEngineHost(createFakeDeliveryLedger()), { onStateChange: () => () => {} });
  const unregister = await publishStructuredDeliveryHost({ key, host });
  expect(hasStructuredDeliveryHost(key)).toBe(true);

  await unregister();
  releaseRefresh();
  await startup;
  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
});

test("startup retry preserves a host registered after the first attempt fails", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-controller-retry-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  let refreshAttempts = 0;
  const dependencies = {
    registry,
    client,
    refreshTranscriptState: async () => {
      refreshAttempts += 1;
      if (refreshAttempts === 1) throw new RuntimeHostUnavailableError("runtime host is unavailable");
    },
    adopt: async () => [],
    adoptClaude: async () => [],
  } satisfies StructuredStartupDependencies;

  await expect(adoptStructuredHostsAtStartup(dependencies)).rejects.toThrow("runtime host is unavailable");

  const key = { engine: "claude" as const, sessionId: "hosted-between-startup-attempts" };
  const host = Object.assign(new FakeEngineHost(createFakeDeliveryLedger()), { onStateChange: () => () => {} });
  const unregister = await publishStructuredDeliveryHost({ key, host });
  expect(hasStructuredDeliveryHost(key)).toBe(true);

  await adoptStructuredHostsAtStartup(dependencies);
  expect(hasStructuredDeliveryHost(key)).toBe(true);

  await unregister();
  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test.each([true, false])("Viewer startup retry requires current custody for a controller-published adapter (adopt=%s)", async adoptReplacement => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-controller-custody-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const key = { engine: "codex" as const, sessionId: "00000000-0000-0000-0000-000000000011" };
  const { conversation } = addStructuredRestartConversation(registry, directory, { sessionId: key.sessionId, status: "idle", turn: "idle" });
  const old = registry.hostEntry(key)!;
  registry.upsert({ ...old, pendingAction: "handoff", claimOwner: "predecessor", claimEpoch: 1,
    structuredHost: { ...old.structuredHost!, process: null, writerClaimEpoch: 1, endpoint: "fixture:predecessor" } });
  let detachments = 0, retiredSubscriptions = 0, successorSubscriptions = 0, adoptions = 0, refreshes = 0;
  const predecessor = Object.assign(new FakeEngineHost(createFakeDeliveryLedger()), {
    onStateChange: () => () => { retiredSubscriptions++; },
    detachAfterStartupCustodyLoss: () => { detachments++; },
  });
  const successor = Object.assign(new FakeEngineHost(createFakeDeliveryLedger()), {
    onStateChange: () => { successorSubscriptions++; return () => {}; },
  });
  const callbacks: Array<() => void> = [];
  const refused = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const dependencies: StructuredStartupDependencies = {
    registry,
    client: runtimeJournalClient(journal),
    refreshTranscriptState: async () => {
      if (++refreshes === 1) throw new StructuredStartupDeadlineError("structured startup read deadline exceeded");
    },
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
    orchestratorSeats: () => [],
    adopt: async (_registry, _options, _env, eligible, _progress, hooks) => {
      if (!eligible?.(registry.hostEntry(key)!) || !adoptReplacement) return [];
      adoptions++;
      const item = { key, host: successor as never };
      hooks?.onAdopted?.(item);
      return [item];
    },
    adoptClaude: async () => [],
    schedule: () => ({}),
  };
  try {
    await runStructuredHostStartup(async () => {
      try {
        await adoptStructuredHostsAtStartup(dependencies);
        ready.resolve();
      } catch (error) {
        if (!(error instanceof StructuredStartupDeadlineError)) expect(error).toMatchObject({ hostKey: `codex:${key.sessionId}` });
        throw error;
      }
    }, () => {}, {
      jitterRatio: 0,
      schedule: callback => {
        callbacks.push(callback);
        if (refreshes > 1) refused.resolve();
        return {};
      },
    });
    expect(structuredStartupStatus()).toMatchObject({ state: "failed", failurePhase: "refreshing transcripts" });
    await publishStructuredDeliveryHost({ key, host: predecessor });
    expect(structuredDeliveryHostForConversation(conversation.id, registry)).toBe(predecessor);
    const before = registry.hostEntry(key)!;
    registry.upsert({ ...before, claimOwner: "successor", claimEpoch: 2,
      structuredHost: { ...before.structuredHost!, writerClaimEpoch: 2, endpoint: "fixture:successor" } });
    callbacks.shift()!();
    await Promise.race([ready.promise, refused.promise]);
    if (adoptReplacement) {
      expect(structuredStartupStatus()?.state).toBe("ready");
      expect(structuredDeliveryHostForConversation(conversation.id, registry)).toBe(successor);
      expect([adoptions, detachments, retiredSubscriptions, successorSubscriptions]).toEqual([1, 1, 1, 1]);
      await adoptStructuredHostsAtStartup(dependencies);
      expect(adoptions).toBe(1);
    } else {
      expect(structuredStartupStatus()).toMatchObject({ state: "failed", hostKey: `codex:${key.sessionId}`, nextRetryAt: expect.any(String) });
      expect([adoptions, detachments, successorSubscriptions]).toEqual([0, 0, 0]);
    }
    expect(registry.hostEntry(key)).toMatchObject({ claimEpoch: 2, claimOwner: "successor",
      structuredHost: { writerClaimEpoch: 2, endpoint: "fixture:successor" } });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  { name: "explicit tier", fast: true, serviceTier: "ultrafast", expectedTier: "ultrafast" },
  { name: "legacy fast", fast: true, serviceTier: undefined, expectedTier: "priority" },
  { name: "unset", fast: null, serviceTier: undefined, expectedTier: undefined },
])("server startup delegates managed rows with file credentials and their launch profile ($name)", async ({ fast, serviceTier, expectedTier }) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-"));
  const stateDirectory = path.join(directory, "state");
  const previousStateDirectory = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = stateDirectory;
  const { recordLessonRequest, leaveLessons } = await import("@/lib/memory/roleStore");
  const source = { project: "startup-rules", pipelineId: "startup-rules", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_startup_rules" };
  const rule = "Check the current owner before replaying a persisted acknowledgement.";
  recordLessonRequest({ ...source, at: "2026-10-11T00:00:00.000Z" });
  leaveLessons({ request: source, source, lessons: [{ scope: "role", rule, why: "An acknowledgement was replayed with a different owner." }], none: null });
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const artifactPath = "/managed/sessions/startup-thread.jsonl";
  const conversation = registry.ensureConversation("codex", artifactPath, "managed");
  beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd: "/repo",
    conversationId: conversation.id,
    spawnCapabilityDigest: "a".repeat(64),
  });
  registry.upsert({
    key: { engine: "codex", sessionId: "startup-thread" },
    artifactPath,
    cwd: "/repo",
    accountId: "managed",
    launchProfile: {
      cwd: "/repo",
      model: "gpt-5.4-mini",
      effort: "high",
      fast,
      serviceTier,
      permissionMode: null,
      readOnly: true,
      allowSubagents: true,
      mcpServers: ["viewer"],
      plugins: [],
      title: null,
      project: null,
      parentConversationId: null,
      role: "worker",
      goal: null,
      plan: null,
      learnedRules: { project: source.project, roleId: source.roleId },
    },
    status: "dead",
    host: null,
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
  });
  let codexOptions: unknown;
  let claudeOptions: unknown;
  try {
    await adoptStructuredHostsAtStartup({
      registry,
      resolveCodexOwner: () => ({ home: "/managed", kind: "managed" }),
      resolveClaudeOwner: () => ({
        home: "/managed-claude",
        kind: "managed",
        transcriptRoot: "/managed-claude/projects",
        env: {
          NODE_ENV: "test",
          HOME: path.join(directory, "operator-home"),
          XDG_CONFIG_HOME: "/operator-config",
          CLAUDE_CONFIG_DIR: "/managed-claude",
        },
      }),
      adopt: async (received, optionsFor) => {
        expect(received).toBe(registry);
        codexOptions = await optionsFor(registry.snapshot().entries["codex:startup-thread"]!);
        return [];
      },
      adoptClaude: async (received, optionsFor) => {
        expect(received).toBe(registry);
        claudeOptions = await optionsFor(registry.snapshot().entries["codex:startup-thread"]!);
        return [];
      },
    });
  } finally {
    if (previousStateDirectory === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousStateDirectory;
  }
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const tempStore = new AttemptTempStore(path.join(stateDirectory, "attempt-temp.sqlite"));
  try {
    for (const options of [codexOptions, claudeOptions]) {
      expect(tempStore.has(path.dirname((options as { env: NodeJS.ProcessEnv }).env.TMPDIR!))).toBeTrue();
    }
  } finally { tempStore.close(); }
  const codexCleanup = (codexOptions as { releaseCleanup?: () => void }).releaseCleanup;
  const claudeCleanup = (claudeOptions as { releaseCleanup?: () => void }).releaseCleanup;
  expect((codexOptions as { serviceTier?: string }).serviceTier).toBe(expectedTier);
  expect((codexOptions as { developerInstructions?: string }).developerInstructions).toContain(rule);
  expect((claudeOptions as { appendSystemPrompt?: string }).appendSystemPrompt).toContain(rule);
  expect(codexOptions).toMatchObject({
    cwd: "/repo",
    codexHome: "/managed",
    fileAuthCredentials: true,
    model: "gpt-5.4-mini",
    effort: "high",
    permissionProfile: "llv-read-only-stage",
    forwardGitHubConfig: true,
    releaseCleanup: expect.any(Function),
    env: {
      HOME: process.env.HOME,
      TMPDIR: expect.stringContaining(path.join(stateDirectory, "scratch", "llv-read-only-stage-")),
      LLV_SPAWN_CAPABILITY: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    },
  });
  expect(claudeOptions).toMatchObject({
    cwd: "/repo",
    claudeConfigDir: "/managed-claude",
    claudeProjectsDir: "/managed-claude/projects",
    env: {
      HOME: path.join(directory, "operator-home"),
      XDG_CONFIG_HOME: "/operator-config",
      CLAUDE_CONFIG_DIR: "/managed-claude",
    },
    model: "gpt-5.4-mini",
    effort: "high",
    allowSubagents: true,
    readOnly: true,
    permissionMode: "plan",
    forwardGitHubConfig: true,
    releaseCleanup: expect.any(Function),
  });
  expect(claudeOptions).toMatchObject({
    env: {
      TMPDIR: expect.stringContaining(path.join(stateDirectory, "scratch", "llv-read-only-stage-")),
      LLV_SPAWN_CAPABILITY: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    },
  });
  codexCleanup?.();
  claudeCleanup?.();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("server startup resumes a legacy-owned Claude row against its own home and MCP state (#1732)", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-legacy-"));
  const stateDirectory = path.join(directory, "state");
  const previousStateDirectory = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = stateDirectory;
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  /* The legacy home is `<root>/.claude`; the state that registers its MCP
     servers sits beside it rather than inside it. */
  const operatorRoot = path.join(directory, "operator");
  const accountHome = path.join(operatorRoot, ".claude");
  const sessionId = "legacy-startup-thread";
  registry.upsert({
    key: { engine: "claude", sessionId },
    artifactPath: `${accountHome}/projects/-repo/${sessionId}.jsonl`,
    cwd: "/repo",
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", mcpServers: ["viewer"] }),
    status: "dead",
    host: null,
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
  });
  let claudeOptions: unknown;
  try {
    await adoptStructuredHostsAtStartup({
      registry,
      client: null,
      orchestratorSeats: () => [],
      refreshTranscriptState: async () => {},
      resolveCodexOwner: () => null,
      resolveClaudeOwner: () => ({
        home: accountHome,
        kind: "legacy",
        transcriptRoot: path.join(accountHome, "projects"),
        env: { NODE_ENV: "test", HOME: operatorRoot },
      }),
      adopt: async () => [],
      adoptClaude: async (received, optionsFor) => {
        claudeOptions = await optionsFor(received.snapshot().entries[`claude:${sessionId}`]!);
        return [];
      },
    });
  } finally {
    if (previousStateDirectory === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousStateDirectory;
  }
  /* A legacy owner answers the same launch paths a fresh spawn of that account
     would: without them the resumed CLI is handed a bare `--strict-mcp-config`
     and the seat loses every viewer tool on its next turn. */
  expect(claudeOptions).toMatchObject({
    cwd: "/repo",
    claudeConfigDir: accountHome,
    claudeProjectsDir: path.join(accountHome, "projects"),
    mcpStatePath: path.join(operatorRoot, ".claude.json"),
    mcpServers: ["viewer"],
    spawnPolicyBaseSettingsPath: null,
    env: { HOME: operatorRoot },
  });
  (claudeOptions as { releaseCleanup?: () => void }).releaseCleanup?.();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("server startup says so when a Claude row no account owns loses its MCP grant (#1732)", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-ownerless-"));
  const stateDirectory = path.join(directory, "state");
  const previousStateDirectory = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = stateDirectory;
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "ownerless-startup-thread";
  registry.upsert({
    key: { engine: "claude", sessionId },
    artifactPath: `${directory}/retired/projects/-repo/${sessionId}.jsonl`,
    cwd: "/repo",
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", mcpServers: ["viewer"] }),
    status: "dead",
    host: null,
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
  });
  const logged: unknown[][] = [];
  const errors = spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args); });
  let claudeOptions: unknown;
  try {
    await adoptStructuredHostsAtStartup({
      registry,
      client: null,
      orchestratorSeats: () => [],
      refreshTranscriptState: async () => {},
      resolveCodexOwner: () => null,
      /* A retired account's rows: `listClaudeAccounts` no longer returns the
         owner, so nothing answers for the transcript. */
      resolveClaudeOwner: () => null,
      adopt: async () => [],
      adoptClaude: async (received, optionsFor) => {
        claudeOptions = await optionsFor(received.snapshot().entries[`claude:${sessionId}`]!);
        return [];
      },
    });
  } finally {
    errors.mockRestore();
    if (previousStateDirectory === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousStateDirectory;
  }
  /* The launch still happens — a failed adoption is worse than a degraded one,
     and no home is invented for a transcript nothing owns — but the drop is on
     the record instead of surfacing a turn later as a retracted toolset. */
  expect(claudeOptions).toMatchObject({ claudeConfigDir: undefined, mcpStatePath: undefined, mcpServers: ["viewer"] });
  const dropped = logged.filter((args) =>
    typeof args[0] === "string" && args[0].includes("without the MCP grant it carries"));
  expect(dropped).toHaveLength(1);
  expect(dropped[0]![1]).toMatchObject({ host: `claude:${sessionId}`, mcpServers: ["viewer"] });
  (claudeOptions as { releaseCleanup?: () => void }).releaseCleanup?.();
  fs.rmSync(directory, { recursive: true, force: true });
});

test.each(["codex", "claude"] as const)("failed %s restart adoption recovers structured ownership before delivery", async (engine) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-dead-${engine}-`));
  const { artifactPath, conversation, registry, sessionId } = structuredRestartFixture(directory, engine);
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);

  await adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async () => [],
    adoptClaude: async () => [],
  });

  expect(journal.snapshot().sessions).toMatchObject([{
    conversationId: conversation.id,
    sessionKey: { engine, sessionId },
    hostKind: engine === "codex" ? "codex-app-server" : "claude-broker",
    host: "dead",
    artifactPath,
  }]);
  let legacyCalls = 0;
  let recoveryCalls = 0;
  const delivery = await enqueueStructuredMessage({
    path: artifactPath,
    text: "must stay structured",
    clientMessageId: `failed-${engine}-restart-message`,
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => {
      recoveryCalls += 1;
      projectHostedRestart(journal, engine, conversation.id, sessionId, directory, artifactPath);
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
  });
  if (delivery === null) legacyCalls += 1;
  expect(delivery).toMatchObject({
    ok: true,
    structured: true,
    target: null,
    spawned: true,
    outcome: "queued",
    receipt: { status: "queued" },
  });
  expect(recoveryCalls).toBe(1);
  expect(legacyCalls).toBe(0);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("failed restart adoption replaces a stale projection and recovers before delivery", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-stale-hosted-"));
  const { artifactPath, conversation, registry, sessionId } = structuredRestartFixture(directory, "codex");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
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

  await adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async () => [],
    adoptClaude: async () => [],
  });

  expect(journal.snapshot().sessions).toMatchObject([{
    conversationId: conversation.id,
    hostKind: "codex-app-server",
    host: "dead",
  }]);
  const delivery = await enqueueStructuredMessage({
    path: artifactPath,
    text: "recover stale hosted delivery",
    clientMessageId: "failed-stale-restart-message",
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    recover: async () => {
      projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
      return { target: null, path: artifactPath, conversationId: conversation.id, spawned: true };
    },
  });
  expect(delivery).toMatchObject({
    ok: true,
    structured: true,
    target: null,
    spawned: true,
    outcome: "queued",
    receipt: { status: "queued" },
  });

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test.each(["codex", "claude"] as const)("successful %s restart adoption publishes hosted ownership and delivers through EngineHost", async (engine) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-hosted-${engine}-`));
  const { artifactPath, conversation, registry, sessionId } = structuredRestartFixture(directory, engine, "unhosted");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  const key = { engine, sessionId } as const;
  const adoptHost = (received: AgentRegistry) => {
    const processIdentity = { pid: process.pid, startIdentity: `hosted-${engine}-process` };
    const claimed = received.claimStructuredHost(key, processIdentity, { allowUnhosted: true });
    if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("hosted restart claim was unavailable");
    const persisted = received.setStructuredHostClaimed(key, {
      ...claimed.structuredHost,
      endpoint: `fake:hosted-${engine}`,
      process: processIdentity,
    }, "live", claimed.claimOwner, claimed.claimEpoch);
    if (!persisted) throw new Error("hosted restart claim was lost");
    return [{ key, host: host as never }];
  };

  await adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async (received) => engine === "codex" ? adoptHost(received) as never : [],
    adoptClaude: async (received) => engine === "claude" ? adoptHost(received) as never : [],
  });

  expect(journal.snapshot().sessions).toMatchObject([{
    conversationId: conversation.id,
    sessionKey: key,
    hostKind: engine === "codex" ? "codex-app-server" : "claude-broker",
    host: "hosted",
    artifactPath,
  }]);
  let legacyCalls = 0;
  const delivery = await enqueueStructuredMessage({
    path: artifactPath,
    text: `deliver through ${engine}`,
    clientMessageId: `hosted-${engine}-restart-message`,
    hasImages: false,
  }, {
    enabled: () => true,
    client: () => client,
    registry: () => registry,
  });
  if (delivery === null) legacyCalls += 1;
  expect(delivery).toMatchObject({ ok: true, structured: true, outcome: "queued" });
  await waitFor(() => ledger.writes.length === 1);
  expect(ledger.writes).toEqual([expect.objectContaining({ text: `deliver through ${engine}` })]);
  expect(legacyCalls).toBe(0);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup socket recovery retains a partially adopted host and drains its held send once", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-partial-adoption-"));
  const { conversation, registry, sessionId } = structuredRestartFixture(directory, "codex", "unhosted");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const key = { engine: "codex" as const, sessionId };
  const operationId = "operation-partial-adoption-held-send";
  const held = registry.holdDelivery(
    conversation.id,
    "deliver after partial startup adoption",
    "partial-adoption-held-send",
    "text",
    [],
    null,
    { operationId, kind: "send", policy: "queue", turnId: null },
  );
  const ledger = createFakeDeliveryLedger();
  const listeners = new Set<() => void>();
  const processIdentity = captureProcessIdentity(process.pid);
  const host = Object.assign(new ObservedDeliveryHost(ledger, {
    status: "idle", sessionKey: sessionId, endpoint: "fake:partial-adoption", pid: processIdentity.pid,
    processStartIdentity: processIdentity.startIdentity, eventCursor: 0, protocolVersion: "fixture",
    activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
  }), {
    onStateChange: () => {
      const listener = () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  const scheduled: Array<() => void> = [];
  let adoptedProcesses = 0;
  let effectCalls = 0;
  let socketFailures = 0;
  const startupClient = {
    ...client,
    producerCursor: async (producerKind: string, eventKeyPrefix: string) =>
      journal.producerCursor(producerKind, eventKeyPrefix),
    effectBatch: async (kinds?: readonly string[], afterEventSeq?: number) => {
      effectCalls += 1;
      if (effectCalls === 2) {
        socketFailures += 1;
        throw new RuntimeHostUnavailableError("runtime socket failed after host adoption");
      }
      return journal.effectBatch(100, kinds, afterEventSeq);
    },
  } as RuntimeHostClient;
  const dependencies: StructuredStartupDependencies = {
    registry,
    client: startupClient,
    adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
      const entry = received.snapshot().entries[`codex:${sessionId}`];
      if (!entry || !shouldAdopt(entry) || adoptedProcesses > 0) return [];
      const claimed = received.claimStructuredHost(key, processIdentity, { allowUnhosted: true });
      if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("partial adoption claim was unavailable");
      const persisted = received.setStructuredHostClaimed(key, {
        ...claimed.structuredHost,
        endpoint: "fake:partial-adoption",
        process: processIdentity,
      }, "idle", claimed.claimOwner, claimed.claimEpoch);
      if (!persisted) throw new Error("partial adoption writer claim was lost");
      adoptedProcesses += 1;
      return [{ key, host: host as never }];
    },
    adoptClaude: async () => [],
  };

  let now = Date.now();
  const previousQueueNow = STRUCTURED_DELIVERY_TIMING.now;
  STRUCTURED_DELIVERY_TIMING.now = () => now;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    await runStructuredHostStartup(
      () => adoptStructuredHostsAtStartup(dependencies),
      () => {},
      {
        schedule: (callback, delayMs) => {
          // Firing the timer must also elapse the delivery queue's retry deadline.
          scheduled.push(() => { now += delayMs; callback(); });
          return { unref() {} };
        },
      },
    );

    expect(adoptedProcesses).toBe(1);
    expect(socketFailures).toBe(1);
    expect(scheduled).toEqual([]);
    expect(didStructuredHostStartupFail()).toBe(false);
    expect(ledger.writes).toEqual([]);
    // The queue owns the socket retry; elapse its one-second listing backoff.
    now += 1000;
    await kickStructuredDeliveryQueue();
    expect(effectCalls).toBeGreaterThan(2);
    await waitFor(() => !didStructuredHostStartupFail());
    expect(hasStructuredDeliveryHost(key)).toBe(true);

    await drainHeldDeliveries(conversation.id, {
      deliver: async ({ delivery, path: deliveryPath, clientMessageId }) =>
        await deliverHeldStructuredMessage({
          conversationId: conversation.id,
          path: deliveryPath,
          deliveryId: delivery.id,
          clientMessageId,
          text: delivery.text,
          command: delivery.command,
        }, {
          enabled: () => true,
          client: () => startupClient,
          registry: () => registry,
        }) ?? "delivery-uncertain",
    }, registry);
    await drainHeldDeliveries(conversation.id, {
      deliver: async () => { throw new Error("delivered hold must not drain twice"); },
    }, registry);

    // The queue can finish the held send asynchronously under load.
    await host.sent.promise;
    expect(structuredStartupHosts()).toMatchObject([{ key, host }]);
    expect(ledger.writes).toEqual([expect.objectContaining({
      id: operationId,
      text: "deliver after partial startup adoption",
      expectedTurnId: null,
    })]);
    expect(registry.snapshot().heldDeliveries[held.id]).toMatchObject({ state: "delivered", text: "" });
    expect(listeners.size).toBe(1);
    expect(adoptedProcesses).toBe(1);
    expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
      claimOwner: expect.any(String),
      structuredHost: {
        process: processIdentity,
        writerClaimEpoch: expect.any(Number),
      },
    });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    clock.mockRestore();
    STRUCTURED_DELIVERY_TIMING.now = previousQueueNow;
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const { fence, phase } of [
  { fence: "none", phase: "census" },
  { fence: "none", phase: "restart-cut" },
  { fence: "none", phase: "pipeline evidence" },
  { fence: "none", phase: "adoption" },
  { fence: "cut", phase: "adoption" },
  { fence: "pipeline", phase: "adoption" },
  { fence: "none", phase: "refresh" },
] as const) test(`an explicit send recovers its recipient while unrelated startup ${phase} is still pending (${fence})`, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-recipient-recovery-"));
  const { artifactPath, conversation, registry, sessionId } = structuredRestartFixture(directory, "codex", "unhosted");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  const key = { engine: "codex" as const, sessionId };
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new ObservedDeliveryHost(ledger), { onStateChange: () => () => {} });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { holdRestartCutRow, releaseRestartCutRow } = await import("./restartCutHold");
  const hostKey = `codex:${sessionId}`;
  const oldStateDir = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = directory;
  savePipelines([]); // Legitimate fenced initialization precedes the cold reader.
  const prepare = registry.prepareReadOnlySnapshot.bind(registry);
  let censusReads = 0;
  const census = spyOn(registry,"prepareReadOnlySnapshot").mockImplementation(async signal => {
    if (++censusReads === 1 && phase === "census") { entered.resolve(); await release.promise; }
    return prepare(signal);
  });
  const readEvidence = pipelineState.readCompactPipelineEvidence;
  let evidenceReads = 0;
  const pipelineRead = spyOn(pipelineState,"readCompactPipelineEvidence").mockImplementation(async (...args) => {
    const result = await readEvidence(...args);
    if (++evidenceReads === 1 && phase === "pipeline evidence") { entered.resolve(); await release.promise; }
    return result;
  });
  const unrelated = phase === "restart-cut" ? addStructuredRestartConversation(registry,directory,{
    sessionId:"cccccccc-cccc-0ccc-0ccc-cccccccccccc",status:"live",turn:"busy",
    transcriptRecords:[{type:"event_msg",timestamp:"2026-10-22T00:00:00Z",payload:{type:"task_complete",turn_id:"unrelated-turn"}}],
  }) : undefined;
  const readTail=startupActivity.readStableTailRecords;
  const tail=spyOn(startupActivity,"readStableTailRecords").mockImplementation(async (file,...args) => {
    if (file === unrelated?.artifactPath) { entered.resolve(); await release.promise; }
    return readTail(file,...args);
  });
  let recoveries = 0;
  let startupFinished = false;
  let startup: Promise<unknown> | undefined;
  try {
    await bindStructuredDeliveryQueue([], {
      registry, client, deferStartupWork: true,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0,
      recover: async request => {
        recoveries += 1;
        const entry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
        registry.upsert({ ...entry, status: "idle", claimOwner: "fixture",
          structuredHost: { ...entry.structuredHost!, endpoint: "fake:recovered" } });
        request.admissionGuard?.(key);
        await publishStructuredDeliveryHost({ key, host });
        return { target: null, path: entry.artifactPath, conversationId: conversation.id, spawned: true,
          ...(request.admissionGuard ? { admissionGuard: request.admissionGuard } : {}) };
      },
    });
    startup = adoptStructuredHostsAtStartup({
      registry, client, orchestratorSeats: () => [], refreshTranscriptState: async () => {
        if (phase === "refresh") { entered.resolve(); await release.promise; }
      },
      pipelineEvidence: () => {
        return { settled: new Set(), deferred: new Set(fence === "pipeline" ? [conversation.id] : []) };
      },
      schedule: () => ({ unref() {} }),
      adopt: async () => {
        if (fence === "cut") holdRestartCutRow(hostKey);
        if (phase === "adoption") { entered.resolve(); await release.promise; }
        return [];
      },
      adoptClaude: async () => [],
    }).then(() => { startupFinished = true; });
    await entered.promise;
    journal.executeOperation({ kind: "send", operationId: "startup-recipient-send",
      idempotencyKey: "startup-recipient-send", conversationId: conversation.id,
      text: "receive this before unrelated recovery finishes", policy: "queue" });
    const { kickStructuredDeliveryQueue } = await import("./structuredDeliverySignal");
    await kickStructuredDeliveryQueue();
    if (fence === "pipeline") {
      expect(recoveries).toBe(0);
      expect(ledger.writes).toHaveLength(0);
      expect(journal.operationResult("startup-recipient-send")?.receipt.status).toBe("queued");
      return;
    }
    if (fence === "cut") {
      expect(recoveries).toBe(0);
      expect(ledger.writes).toHaveLength(0);
      releaseRestartCutRow(hostKey);
      await kickStructuredDeliveryQueue();
    }
    await Promise.race([host.sent.promise, Bun.sleep(1_000)]);
    expect(startupFinished).toBeFalse();
    expect(recoveries).toBe(1);
    expect(ledger.writes).toHaveLength(1);
    expect(journal.operationResult("startup-recipient-send")?.receipt.status).toBe("delivered");
    await kickStructuredDeliveryQueue();
    expect(ledger.writes).toHaveLength(1);
  } finally {
    census.mockRestore(); pipelineRead.mockRestore(); tail.mockRestore();
    releaseRestartCutRow(hostKey);
    release.resolve();
    await startup;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    if (oldStateDir === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = oldStateDir;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const scope of ["unrelated", "target", "uninitialized"] as const) test(`recipient preparation requires complete ${scope} cut evidence without global reads`, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "recipient-cuts-"));
  const oldState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = directory;
  savePipelines([]);
  const { registry, conversation, sessionId, artifactPath } = structuredRestartFixture(directory, "codex", "unhosted");
  const cutDirectory = interruptionObligationDirectory(registry.filename);
  const cut = interruptionObligationStore(cutDirectory).record({
    conversationId: scope === "target" ? conversation.id : "conversation_unrelated",
    engine: "codex", hostKey: scope === "target" ? `codex:${sessionId}` : "codex:unrelated", path: artifactPath,
    owner: null, claimEpoch: 1, turnRef: "cut-turn", boundary: "cut-boundary", reason: "viewer-release",
    checkpoint: { lastEventKind: "tool-call", lastEventAt: null }, seat: null,
  }).obligation;
  if (scope !== "uninitialized") await initializeRecipientInterruptionIndex(cutDirectory);
  let cutReads = 0;
  const read = pipelineState.SqliteStateCollection.prototype.interruptionRecipients;
  const reader = spyOn(pipelineState.SqliteStateCollection.prototype, "interruptionRecipients").mockImplementation(function (this: pipelineState.SqliteStateCollection<unknown>, ids, limit) {
    const records = read.call(this, ids, limit);
    if (records.some(record => (record as { id: string }).id === cut.id)) {
      cutReads++;
      throw Object.assign(new Error("fixture cut is unreadable"), { code: "EACCES" });
    }
    return records;
  });
  const bulk = spyOn(registry, "prepareReadOnlySnapshot").mockImplementation(async () => {
    throw new Error("recipient attempted a global census");
  });
  try {
    const attempt = prepareStructuredStartupRecipient(registry, conversation.id, { orchestratorSeats: () => [] });
    if (scope === "unrelated") {
      const authority = await attempt;
      authority.admissionGuard();
      expect(cutReads).toBe(0);
    } else await expect(attempt).rejects.toThrow("recipient interruption evidence");
    expect(bulk).not.toHaveBeenCalled();
    expect(registry.conversation(conversation.id)?.generations).toHaveLength(1);
    expect(fs.readFileSync(artifactPath, "utf8")).toBe("");
  } finally {
    reader.mockRestore(); bulk.mockRestore(); registry.close();
    if (oldState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = oldState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("recipient preparation holds a seated busy turn whose restart evidence is unreadable", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "recipient-seat-cut-"));
  const oldState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = directory;
  savePipelines([]);
  const registry = new AgentRegistry(path.join(directory, "registry.json"));
  const { conversation, artifactPath } = addStructuredRestartConversation(registry, directory, {
    sessionId: "cccccccc-cccc-0ccc-0ccc-cccccccccccc", status: "live", turn: "busy", transcriptRecords: [],
  });
  await initializeRecipientInterruptionIndex(interruptionObligationDirectory(registry.filename));
  try {
    await expect(prepareStructuredStartupRecipient(registry, conversation.id, {
      orchestratorSeats: () => [activeSeat("recipient-seat-cut", 1, conversation.id, artifactPath)],
      liveness: { readTranscript: async () => ({ lastEventAt: null, kind: null, lastWriteAt: null, turn: "unknown" }) },
    })).rejects.toThrow("recipient startup seat evidence is undecided");
    expect(interruptionObligationStore(interruptionObligationDirectory(registry.filename)).list()).toEqual([]);
    expect(fs.readFileSync(artifactPath, "utf8")).toBe("");
  } finally {
    registry.close();
    if (oldState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = oldState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("recipient preparation coalesces its operation and fences late cut reads after cancel", async () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"recipient-deadline-"));
  const oldState=process.env.LLV_STATE_DIR;process.env.LLV_STATE_DIR=directory;savePipelines([]);
  const registry=new AgentRegistry(path.join(directory,"registry.json"));
  await initializeRecipientInterruptionIndex(interruptionObligationDirectory(registry.filename));
  const {conversation,artifactPath}=addStructuredRestartConversation(registry,directory,{
    sessionId:"cccccccc-cccc-0ccc-0ccc-cccccccccccc",status:"live",turn:"busy",
    transcriptRecords:[{type:"event_msg",timestamp:"2026-10-22T00:00:00Z",payload:{type:"task_complete",turn_id:"completed-turn"}}],
  });
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const abort=new AbortController();
  const originalTail=startupActivity.readStableTailRecords;
  let reads=0;
  const tail=spyOn(startupActivity,"readStableTailRecords").mockImplementation(async (...args) => {
    reads++;
    if (reads === 1) { entered.resolve(); await release.promise; }
    return originalTail(...args);
  });
  const dependencies={orchestratorSeats:() => [],signal:abort.signal};
  const first=prepareStructuredStartupRecipient(registry,conversation.id,dependencies,"original-operation").catch(error => error);
  const second=prepareStructuredStartupRecipient(registry,conversation.id,dependencies,"original-operation").catch(error => error);
  try {
    await entered.promise;
    expect(reads).toBe(1);
    abort.abort(new Error("recipient attempt cancelled"));
    for(const result of await Promise.all([first,second])) expect(result.message).toContain("cancelled");
    const retry=await prepareStructuredStartupRecipient(registry,conversation.id,dependencies,"original-operation").catch(error => error);
    expect(retry.message).toContain("cancelled");expect(reads).toBe(1);
    await adoptStructuredHostsAtStartup({ registry, client: null, orchestratorSeats: () => [],
      pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }), refreshTranscriptState: async () => {},
      adopt: async () => [], adoptClaude: async () => [], schedule: () => ({ unref() {} }),
    });
    const afterStartup = reads;
    const retained = await prepareStructuredStartupRecipient(registry, conversation.id, { orchestratorSeats: () => [] }, "original-operation")
      .catch(error => error);
    expect(retained.message).toContain("cancelled");
    expect(reads).toBe(afterStartup);
    release.resolve();
    await originalTail(artifactPath); // Let the refused read finish under its revoked proof.
    expect(interruptionObligationStore(interruptionObligationDirectory(registry.filename)).list()).toEqual([]);
    expect(registry.conversation(conversation.id)?.generations).toHaveLength(1);
  } finally {
    release.resolve();await Promise.all([first,second]);tail.mockRestore();registry.close();
    if(oldState===undefined) delete process.env.LLV_STATE_DIR;else process.env.LLV_STATE_DIR=oldState;
    fs.rmSync(directory,{recursive:true,force:true});
  }
});

test("recipient preparation coalesces its operation and fences late cut reads after deadline", async () => {
  if (process.env.LLV_RECIPIENT_DEADLINE_CHILD !== "1") {
    // This observer's clock and release channel are independent of the reader.
    // A disabled product deadline must time out here with the read still held.
    const child = ownFixtureTree(spawn(process.execPath, ["test", "--timeout=60000", import.meta.filename,
      "-t", "recipient preparation coalesces its operation and fences late cut reads after deadline"], {
      env: { ...process.env, LLV_RECIPIENT_DEADLINE_CHILD: "1" }, stdio: ["pipe", "pipe", "pipe"],
    }));
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += String(chunk); });
    const phases = ["held", "refused", "settled"] as const;
    const reports = new Map(phases.map(phase => [phase, Promise.withResolvers<Record<string, unknown>>()]));
    const { createInterface } = await import("node:readline");
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", line => {
      if (!line.startsWith('{"phase":')) return;
      const report = JSON.parse(line) as { phase: typeof phases[number] };
      reports.get(report.phase)?.resolve(report);
    });
    child.on("error", error => { for (const report of reports.values()) report.reject(error); });
    const exited = new Promise<number | null>(resolve => child.once("exit", code => {
      resolve(code);
      for (const report of reports.values()) report.reject(new Error(`deadline fixture exited ${code}: ${stderr}`));
    }));
    // All report promises are observed, including those skipped by a refusal.
    for (const report of reports.values()) void report.promise.catch(() => {});
    const observe = async (phase: typeof phases[number]) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([reports.get(phase)!.promise, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`deadline fixture did not report ${phase} while its read remained held: ${stderr}`)), 20_000);
        })]);
      } finally { clearTimeout(timer); }
    };
    try {
      expect(await observe("held")).toMatchObject({ reads: 1, operationId: "original-operation" });
      expect(await observe("refused")).toMatchObject({ reads: 1, refusals: 3, released: false,
        operationId: "original-operation", claims: 0, recoveries: 0, writes: 0, published: false, status: "queued" });
      child.stdin!.write("release\n");
      expect(await observe("settled")).toMatchObject({ reads: 1, claims: 0, recoveries: 0, writes: 0, published: false, status: "queued" });
      child.stdin!.end();
      expect(await exited).toBe(0);
    } finally { lines.close(); await stopFixtureTree(child); }
    return;
  }

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "recipient-deadline-child-"));
  const oldState = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR = directory;
  const registry = new AgentRegistry(path.join(directory, "registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(), readFinished = Promise.withResolvers<void>();
  const releaseFromParent = Promise.withResolvers<void>();
  const onRelease = (chunk: Buffer) => { if (String(chunk).trim() === "release") releaseFromParent.resolve(); };
  process.stdin.on("data", onRelease);
  const originalTail = startupActivity.readStableTailRecords;
  let reads = 0, recoveries = 0;
  const tail = spyOn(startupActivity, "readStableTailRecords").mockImplementation(async (...args) => {
    reads++; entered.resolve(); await release.promise;
    try { return await originalTail(...args); } finally { readFinished.resolve(); }
  });
  const claim = spyOn(registry, "claimStructuredHost");
  let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
  let drain: ReturnType<typeof kickStructuredDeliveryQueue> = undefined;
  try {
    savePipelines([]);
    await initializeRecipientInterruptionIndex(interruptionObligationDirectory(registry.filename));
    const { conversation, artifactPath } = addStructuredRestartConversation(registry, directory, {
      sessionId: "cccccccc-cccc-0ccc-0ccc-cccccccccccc", status: "live", turn: "busy",
      transcriptRecords: [{ type: "event_msg", timestamp: "2026-10-22T00:00:00Z", payload: { type: "task_complete", turn_id: "completed-turn" } }],
    });
    const key = { engine: "codex" as const, sessionId: conversation.generations.at(-1)!.id };
    const client = runtimeJournalClient(journal);
    projectHostedRestart(journal, "codex", conversation.id, key.sessionId, directory, artifactPath);
    await bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true,
      watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0,
      recover: async () => { recoveries++; throw new Error("expired preparation reached recovery"); },
    });
    journal.executeOperation({ kind: "send", operationId: "original-operation", idempotencyKey: "original-operation",
      conversationId: conversation.id, text: "retain this original message", policy: "queue" });
    const dependencies = { orchestratorSeats: () => [] };
    const attempt = () => prepareStructuredStartupRecipient(registry, conversation.id, dependencies, "original-operation").then(
      () => "accepted", error => error.message);
    first = attempt(); second = attempt();
    drain = kickStructuredDeliveryQueue();
    await entered.promise;
    console.log(JSON.stringify({ phase: "held", reads, operationId: "original-operation" }));
    const results = await Promise.all([first, second]);
    results.push(await attempt());
    for (const result of results) expect(result).toContain("deadline exceeded");
    await drain;
    const report = (phase: string, extra = {}) => console.log(JSON.stringify({ phase, reads, claims: claim.mock.calls.length, recoveries,
      writes: fs.readFileSync(artifactPath, "utf8").includes("retain this original message") ? 1 : 0, published: hasStructuredDeliveryHost(key),
      status: journal.operationResult("original-operation")?.receipt.status, ...extra }));
    expect(reads).toBe(1);
    report("refused", { refusals: results.length, released: false, operationId: "original-operation" });
    await releaseFromParent.promise;
    release.resolve(); await readFinished.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(interruptionObligationStore(interruptionObligationDirectory(registry.filename)).list()).toEqual([]);
    expect(registry.conversation(conversation.id)?.generations).toHaveLength(1);
    expect(claim).not.toHaveBeenCalled(); expect(recoveries).toBe(0);
    expect(hasStructuredDeliveryHost(key)).toBeFalse();
    expect(journal.operationResult("original-operation")?.receipt.status).toBe("queued");
    expect(fs.readFileSync(artifactPath, "utf8")).not.toContain("retain this original message");
    report("settled");
  } finally {
    release.resolve(); await Promise.allSettled([first, second, drain]);
    process.stdin.off("data", onRelease);
    await bindStructuredDeliveryQueue([], { registry, client: null });
    claim.mockRestore(); tail.mockRestore(); journal.close(); registry.close();
    if (oldState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = oldState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const field of ["owner", "epoch", "writer", "generation", "seat", "pipeline", "index", "cut", "cut-index", "cut-source"] as const) test(`recipient preparation refuses a changed ${field} after its awaited evidence read`, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),"recipient-authority-"));
  const oldState = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR=directory;
  savePipelines([]);
  const {registry,conversation,sessionId,artifactPath} = structuredRestartFixture(directory,"codex","unhosted");
  await initializeRecipientInterruptionIndex(interruptionObligationDirectory(registry.filename));
  const key = {engine:"codex" as const,sessionId};
  let seats = [activeSeat("recipient-authority",1,conversation.id,artifactPath)];
  const read = pipelineState.readRecipientPipelineEvidence;
  let changed = false;
  const original = registry.startupHostSnapshot(key).entries[`codex:${sessionId}`]!;
  const reader = spyOn(pipelineState,"readRecipientPipelineEvidence").mockImplementation((...args) => {
    const result = read(...args);
    if (!changed) {
      changed=true;
      queueMicrotask(() => {
        if (field === "seat") seats=[];
        else if (field === "cut-index") {
          const db = new Database(path.join(directory, "state.sqlite"));
          try { db.exec("DROP INDEX state_rows_interruption_recipient_v3"); } finally { db.close(); }
        } else if (field === "cut-source") {
          const source = interruptionObligationDirectory(registry.filename);
          fs.writeFileSync(source, JSON.stringify({ ...JSON.parse(fs.readFileSync(source, "utf8")), epoch: "replacement-source" }));
        }
        else if (field === "cut") interruptionObligationStore(interruptionObligationDirectory(registry.filename)).record({
          conversationId: conversation.id, engine: "codex", hostKey: `codex:${sessionId}`, path: artifactPath,
          owner: null, claimEpoch: original.claimEpoch, turnRef: "replacement-turn", boundary: "replacement-cut", reason: "viewer-release",
          checkpoint: { lastEventKind: "tool-call", lastEventAt: null }, seat: null,
        });
        else if (field === "pipeline") savePipelines([recipientDispatchPipeline(conversation.id)]);
        else if (field === "index") {
          const db = new Database(path.join(directory,"state.sqlite"));
          try { db.exec("DELETE FROM pipeline_ref_archive_complete"); } finally { db.close(); }
        } else if (field === "generation") {
          const successor=registry.ensureConversation("codex",path.join(directory,"replacement.jsonl"),null);
          registry.recordSupersedence(conversation.id,successor.id,"recovery-spawn");
        } else registry.upsert({...original,
          claimOwner:field === "owner" ? "replacement-writer" : original.claimOwner,
          claimEpoch:original.claimEpoch+(field === "epoch" ? 1 : 0),
          structuredHost:{...original.structuredHost!,writerClaimEpoch:original.structuredHost!.writerClaimEpoch+(field === "writer" ? 1 : 0)},
        });
      });
    }
    return result;
  });
  try {
    await expect(prepareStructuredStartupRecipient(registry,conversation.id,{orchestratorSeats:() => seats}))
      .rejects.toThrow(field === "cut-index" ? "recipient interruption evidence" : field === "cut" || field === "cut-source" ? "recipient interruption authority changed" : "recipient startup authority changed");
    expect(changed).toBe(true);
    if (field === "owner") expect(registry.startupHostSnapshot(key).entries[`codex:${sessionId}`]!.claimOwner).toBe("replacement-writer");
    if (field === "epoch") expect(registry.startupHostSnapshot(key).entries[`codex:${sessionId}`]!.claimEpoch).toBe(original.claimEpoch+1);
    expect(fs.readFileSync(artifactPath,"utf8")).toBe("");
  } finally {
    reader.mockRestore();registry.close();
    if (oldState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR=oldState;
    fs.rmSync(directory,{recursive:true,force:true});
  }
});

for (const earlierPublicationPending of [false, true]) test(`a ready adopted host receives messages while another host is still being adopted (earlier publication pending: ${earlierPublicationPending})`, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-ready-host-"));
  const { artifactPath, conversation, registry, sessionId } = structuredRestartFixture(directory, "codex", "unhosted");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  const key = { engine: "codex" as const, sessionId };
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new ObservedDeliveryHost(ledger), { onStateChange: () => () => {} });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const earlierKey = { engine: "codex" as const, sessionId: "cccccccc-cccc-0ccc-0ccc-cccccccccccc" };
  const cursorEntered = Promise.withResolvers<void>();
  if (earlierPublicationPending) {
    const earlierPath = path.join(directory, `${earlierKey.sessionId}.jsonl`);
    fs.writeFileSync(earlierPath, "");
    const earlier = registry.ensureConversation("codex", earlierPath, null);
    registry.upsert({ ...registry.readOnlySnapshot().entries[`codex:${sessionId}`]!, key: earlierKey, artifactPath: earlierPath });
    projectHostedRestart(journal, "codex", earlier.id, earlierKey.sessionId, directory, earlierPath);
    client.producerCursor = async (_kind, prefix) => {
      if (prefix === `engine-host:codex:${earlierKey.sessionId}:`) {
        cursorEntered.resolve();
        await release.promise;
      }
      return 0;
    };
  }
  let finished = false;
  let startup: Promise<unknown> | undefined;
  try {
    startup = adoptStructuredHostsAtStartup({
      registry, client, orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
      adopt: async (_registry, _options, _env, _filter, _progress, hooks) => {
        if (earlierPublicationPending) {
          const earlier = registry.readOnlySnapshot().entries[`codex:${earlierKey.sessionId}`]!;
          registry.upsert({ ...earlier, status: "idle", claimOwner: "fixture",
            structuredHost: { ...earlier.structuredHost!, endpoint: "fake:adopted" } });
          hooks?.onAdopted?.({ key: earlierKey, host: Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} }) as never });
        }
        const entry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
        registry.upsert({ ...entry, status: "idle", claimOwner: "fixture",
          structuredHost: { ...entry.structuredHost!, endpoint: "fake:adopted" } });
        hooks?.onAdopted?.({ key, host: host as never });
        entered.resolve(); await release.promise;
        return [{ key, host: host as never }];
      },
      adoptClaude: async () => [],
    }).then(() => { finished = true; });
    await entered.promise;
    if (earlierPublicationPending) await cursorEntered.promise;
    journal.executeOperation({ kind: "send", operationId: "ready-host-send", idempotencyKey: "ready-host-send",
      conversationId: conversation.id, text: "reach the ready host", policy: "queue" });
    const { kickStructuredDeliveryQueue } = await import("./structuredDeliverySignal");
    await kickStructuredDeliveryQueue();
    await Promise.race([host.sent.promise, Bun.sleep(1_000)]);
    expect(finished).toBeFalse();
    expect(ledger.writes).toHaveLength(1);
    expect(journal.operationResult("ready-host-send")?.receipt.status).toBe("delivered");
  } finally {
    release.resolve(); await startup;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close(); fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const engine of ["codex", "claude"] as const) test(`startup retains each ${engine} host when a later row fails within the same adoption batch`, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-batch-"));
  const { registry, sessionId, conversation } = structuredRestartFixture(directory, engine, "unhosted");
  const firstKey = { engine, sessionId };
  const secondKey = { engine, sessionId: "cccccccc-cccc-0ccc-0ccc-cccccccccccc" };
  const secondPath = path.join(directory, `${secondKey.sessionId}.jsonl`);
  fs.writeFileSync(secondPath, "");
  const second = registry.ensureConversation(engine, secondPath, null);
  registry.upsert({ ...registry.snapshot().entries[`${engine}:${sessionId}`]!, key: secondKey, artifactPath: secondPath });
  const firstDelivery = registry.holdDelivery(conversation.id, "first pending message", "first-batch-send");
  const secondDelivery = registry.holdDelivery(second.id, "second pending message", "second-batch-send");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const created: string[] = [];
  const ledger = createFakeDeliveryLedger();
  const identity = captureProcessIdentity(process.pid);
  const makeHost = async (id: string) => {
    created.push(id);
    const host = new FakeEngineHost(ledger);
    const state = await host.health();
    return Object.assign(host, {
      health: async () => ({ ...state, pid: identity.pid, processStartIdentity: identity.startIdentity, sessionKey: id }),
      setWriterFence: () => {},
      onStateChange: () => () => {},
    }) as never;
  };
  const claim = registry.claimStructuredHost.bind(registry);
  let failSecond = true;
  const claimSpy = spyOn(registry, "claimStructuredHost").mockImplementation((key, owner, options) => {
    if (key.sessionId === secondKey.sessionId && failSecond) throw new Error("injected later-row storage failure");
    return claim(key, owner, options);
  });
  const dependencies: StructuredStartupDependencies = {
    registry, client, refreshTranscriptState: async () => {}, orchestratorSeats: () => [],
    adopt: engine === "codex"
      ? (registry, options, env, filter, processed, hooks) => adoptCodexRegistryHosts(registry, options, { ...process.env, ...env, LLV_STRUCTURED_HOSTS: "1" }, filter, processed, { ...hooks, adoptHost: makeHost })
      : async () => [],
    adoptClaude: engine === "claude"
      ? (registry, options, env, filter, processed, hooks) => adoptClaudeRegistryHosts(registry, options, { ...process.env, ...env, LLV_STRUCTURED_HOSTS: "1" }, filter, processed, { ...hooks, adoptHost: makeHost })
      : async () => [],
  };
  try {
    await expect(adoptStructuredHostsAtStartup(dependencies)).rejects.toThrow("injected later-row storage failure");
    expect(created).toEqual([sessionId]);
    failSecond = false;
    await adoptStructuredHostsAtStartup(dependencies);
    expect(hasStructuredDeliveryHost(firstKey)).toBe(true);
    expect(hasStructuredDeliveryHost(secondKey)).toBe(true);
    expect(created).toEqual([sessionId, secondKey.sessionId]);
    expect(structuredStartupHosts().map(item => item.key)).toEqual([firstKey, secondKey]);
    for (const target of [conversation, second]) {
      await drainHeldDeliveries(target.id, {
        deliver: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
          conversationId: target.id, path, deliveryId: delivery.id, clientMessageId,
          text: delivery.text, command: delivery.command,
        }, { enabled: () => true, client: () => client, registry: () => registry }) ?? "delivery-uncertain",
      }, registry);
      await drainHeldDeliveries(target.id, {
        deliver: async () => { throw new Error("a settled message must not be resent"); },
      }, registry);
    }
    expect(ledger.writes.map(write => write.id)).toEqual([firstDelivery.command.operationId, secondDelivery.command.operationId]);
  } finally {
    claimSpy.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    registry.close(); journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("scheduled startup retry continues through the retained Codex host", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-retained-continuation-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "00000000-0000-0000-0000-000000000000";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-interrupted-before-continuation-admission",
    transcriptRecords: [{ timestamp: "2026-07-20T11:47:00.000Z", payload: { type: "task_started" } }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  journal.executeOperation({
    kind: "send",
    operationId: "queued-draft-before-retained-retry",
    idempotencyKey: "queued-draft-before-retained-retry",
    conversationId: conversation.id,
    text: "keep this draft ahead of continuation",
    policy: "queue",
    turnId: null,
  });
  const baseClient = runtimeJournalClient(journal);
  let continuationAdmissions = 0;
  const continuationOrigins: unknown[] = [];
  const client = {
    ...baseClient,
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (command.kind === "send" && command.text === "Continue the interrupted turn from the transcript.") {
        continuationAdmissions += 1;
        continuationOrigins.push(command.origin);
        if (continuationAdmissions === 1) {
          throw new RuntimeHostUnavailableError("runtime socket failed before continuation admission");
        }
      }
      return journal.executeOperation(command);
    },
  } as RuntimeHostClient;
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  const key = { engine: "codex" as const, sessionId };
  const scheduled: Array<() => void> = [];
  let adoptedProcesses = 0;
  const dependencies: StructuredStartupDependencies = {
    registry,
    client,
    adopt: async (received) => {
      const entry = received.snapshot().entries[`codex:${sessionId}`];
      if (!entry || adoptedProcesses > 0) return [];
      const processIdentity = { pid: process.pid, startIdentity: "retained-continuation-process" };
      const claimed = received.claimStructuredHost(key, processIdentity, { allowUnhosted: true });
      if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("continuation adoption claim was unavailable");
      const persisted = received.setStructuredHostClaimed(key, {
        ...claimed.structuredHost,
        endpoint: "fake:retained-continuation",
        process: processIdentity,
      }, "idle", claimed.claimOwner, claimed.claimEpoch);
      if (!persisted) throw new Error("continuation adoption writer claim was lost");
      adoptedProcesses += 1;
      return [{ key, host: host as never }];
    },
    adoptClaude: async () => [],
  };

  try {
    await runStructuredHostStartup(
      () => adoptStructuredHostsAtStartup(dependencies),
      () => {},
      {
        schedule: (callback) => {
          scheduled.push(callback);
          return { unref() {} };
        },
      },
    );

    const retainedEpoch = registry.snapshot().entries[`codex:${sessionId}`]!.claimEpoch;
    expect(didStructuredHostStartupFail()).toBe(true);
    expect(scheduled).toHaveLength(1);
    expect(ledger.writes.map(({ text }) => text)).toEqual(["keep this draft ahead of continuation"]);

    scheduled.shift()!();
    await waitFor(() => !didStructuredHostStartupFail() && ledger.writes.length === 2);

    const continuationOperationId = `recovery-continuation-${sessionId}-${retainedEpoch}`;
    expect(structuredStartupHosts()).toMatchObject([{ key, host }]);
    expect(adoptedProcesses).toBe(1);
    expect(continuationAdmissions).toBe(2);
    /* Startup recovery is attributed to the recipient's project on every admission. */
    expect(continuationOrigins).toEqual([
      { kind: "agent", role: "startup-recovery", project: path.basename(directory) },
      { kind: "agent", role: "startup-recovery", project: path.basename(directory) },
    ]);
    expect(registry.snapshot().entries[`codex:${sessionId}`]!.claimEpoch).toBe(retainedEpoch);
    expect(ledger.writes.map(({ id, text }) => ({ id, text }))).toEqual([
      { id: "queued-draft-before-retained-retry", text: "keep this draft ahead of continuation" },
      { id: continuationOperationId, text: "Continue the interrupted turn from the transcript." },
    ]);
    expect(journal.operationResult("queued-draft-before-retained-retry")?.receipt.status).toBe("delivered");
    expect(journal.operationResult(continuationOperationId)?.receipt).toMatchObject({
      idempotencyKey: continuationOperationId,
      status: "delivered",
    });
    expect(journal.snapshot().recentOperations
      .filter((receipt) => receipt.operationId === continuationOperationId)).toHaveLength(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  ["between passes", "replacement"],
  ["between passes", "endpoint"],
  ["during registration", "writer"],
  ["during registration", "process"],
  ["after final custody read", "endpoint"],
] as const)(
  "Viewer releases the old adapter when the same session changes custody %s (%s)", async (boundary, movement) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-changed-custody-"));
    const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
    const self = captureProcessIdentity(process.pid);
    const key = { engine: "codex" as const, sessionId: "00000000-0000-0000-0000-000000000000" };
    const id = `codex:${key.sessionId}`;
    const inspected = new Error("replacement eligibility was inspected");
    let clock = 0, releases = 0, cursorReads = 0;
    const eligibility: boolean[] = [];
    const attachedEndpoints: string[] = [];
    let projectedHost = false;
    const time = spyOn(performance, "now").mockImplementation(() => clock);
    setSystemTime(new Date("2026-10-16T00:00:00Z"));
    try {
      addStructuredRestartConversation(registry, root, { sessionId: key.sessionId, status: "idle", turn: "idle" });
      const row = () => registry.readOnlySnapshot().entries[id]!;
      const retainedEndpoint = row().structuredHost!.endpoint;
      registry.upsert({ ...row(), pendingAction: "handoff", claimOwner: `structured-host:${JSON.stringify(self)}` });
      const replace = () => {
        const before = row();
        const epoch = before.claimEpoch + 1;
        registry.upsert({
          ...before,
          ...(movement === "replacement" ? { claimEpoch: epoch, claimOwner: null } : {}),
          structuredHost: {
            ...before.structuredHost!,
            ...(movement === "replacement" || movement === "endpoint" ? { endpoint: "stdio:replacement" } : {}),
            ...(movement === "replacement" || movement === "writer" ? { writerClaimEpoch: epoch } : {}),
            ...(movement === "process" ? { process: self } : {}),
          },
        });
      };
      const fake = new FakeEngineHost();
      const health = fake.health.bind(fake);
      const host = Object.assign(fake, {
        health: async () => {
          if (boundary === "during registration") replace();
          return health();
        },
        release: async () => { releases++; },
        onStateChange: () => {
          attachedEndpoints.push(row().structuredHost!.endpoint);
          return () => {};
        },
      });
      const baseClient = runtimeJournalClient(journal);
      const client = {
        ...baseClient,
        append: async (event: Parameters<RuntimeHostClient["append"]>[0]) => {
          const result = await baseClient.append(event);
          if (boundary === "after final custody read" && event.producer?.eventKey?.startsWith("structured-host:")) {
            projectedHost = true;
          }
          return result;
        },
        producerCursor: async () => { cursorReads++; return 0; },
      };
      const options: NonNullable<Parameters<typeof adoptStructuredHostsAtStartup>[0]> = {
        registry, client, refreshTranscriptState: async () => {},
        orchestratorSeats: () => {
          if (projectedHost) {
            projectedHost = false;
            // Change custody on the next microtask after publication reads it.
            queueMicrotask(replace);
          }
          return [];
        },
        pipelineEvidence: () => ({ settled: new Set<string>(), deferred: new Set<string>() }),
        adopt: async (_registry, _options, _env, eligible, _progress, hooks) => {
          eligibility.push(eligible!(row()));
          if (eligibility.length > 1) throw inspected;
          const item = { key, host: host as never };
          if (boundary !== "between passes") return [item];
          hooks!.onAdopted!(item);
          clock += STRUCTURED_STARTUP_PASS_DEADLINE_MS;
          return [];
        },
        adoptClaude: async () => [], schedule: () => ({}),
      };
      if (boundary === "between passes") {
        await expect(adoptStructuredHostsAtStartup(options)).rejects.toThrow("deadline exceeded");
        replace();
      } else {
        await expect(adoptStructuredHostsAtStartup(options)).rejects.toMatchObject({ hostKey: id, message: "structured startup host custody changed" });
      }
      await expect(adoptStructuredHostsAtStartup(options)).rejects.toBe(inspected);
      expect(eligibility).toEqual([true, true]);
      expect(releases).toBe(1);
      expect(cursorReads).toBe(boundary === "after final custody read" ? 1 : 0);
      expect(attachedEndpoints).toEqual(boundary === "after final custody read" ? [retainedEndpoint] : []);
      expect(hasStructuredDeliveryHost(key)).toBe(false);
      if (movement === "replacement" || movement === "endpoint") expect(row().structuredHost?.endpoint).toBe("stdio:replacement");
    } finally {
      time.mockRestore();
      setSystemTime();
      await bindStructuredDeliveryQueue([], { registry, client: null });
      journal.close();
      registry.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each(["terminal", "demoted-superseded", "new-generation", "superseded-during-signals"] as const)(
  "scheduled startup retry releases a %s retained host",
  async (condition) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-discarded-retained-host-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "00000000-0000-0000-0000-000000000000";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-interrupted-before-supersedence",
    transcriptRecords: [{
      timestamp: "2026-07-20T11:47:00.000Z",
      payload: { type: "task_started", turn_id: "turn-interrupted-before-supersedence" },
    }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const baseClient = runtimeJournalClient(journal);
  let continuationAdmissions = 0;
  let failStartupSignalsAfterDiscard = false;
  let supersedeDuringEffectBatch = false;
  let supersedenceDuringSignals = 0;
  const client = {
    ...baseClient,
    readSession: async (identity: Parameters<NonNullable<RuntimeHostClient["readSession"]>>[0]) => {
      if (failStartupSignalsAfterDiscard) {
        failStartupSignalsAfterDiscard = false;
        throw new RuntimeHostUnavailableError("runtime socket failed after retained host discard");
      }
      return baseClient.readSession!(identity);
    },
    snapshot: async () => {
      if (failStartupSignalsAfterDiscard) {
        failStartupSignalsAfterDiscard = false;
        throw new RuntimeHostUnavailableError("runtime socket failed after retained host discard");
      }
      return baseClient.snapshot();
    },
    effectBatch: async (...args: Parameters<RuntimeHostClient["effectBatch"]>) => {
      // Signals read no session for a demoted row, but always page the effects.
      // Startup includes spawns; a concurrent delivery drain must not consume its fault.
      if (failStartupSignalsAfterDiscard && args[0]?.includes("runtime.spawn")) {
        failStartupSignalsAfterDiscard = false;
        throw new RuntimeHostUnavailableError("runtime socket failed after retained host discard");
      }
      const batch = await baseClient.effectBatch(...args);
      if (supersedeDuringEffectBatch) {
        supersedeDuringEffectBatch = false;
        supersedenceDuringSignals += 1;
        const staleEntry = registry.snapshot().entries[`codex:${sessionId}`]!;
        await demoteSkippedStructuredRegistryHosts(registry, () => false);
        const successor = registry.ensureConversation("codex", path.join(directory, "signal-successor.jsonl"), null);
        registry.recordSupersedence(conversation.id, successor.id, "recovery-spawn");
        registry.upsert({ ...staleEntry, status: "live" });
      }
      return batch;
    },
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (command.kind === "send" && command.text === "Continue the interrupted turn from the transcript.") {
        continuationAdmissions += 1;
        if (continuationAdmissions === 1) {
          throw new RuntimeHostUnavailableError("runtime socket failed after retained host publication");
        }
      }
      return journal.executeOperation(command);
    },
  } as RuntimeHostClient;
  const ledger = createFakeDeliveryLedger();
  let releaseCalls = 0;
  const exitProcess = { pid: 2147482790, startIdentity: `retained-startup-exit-${condition}`, bootEpoch: "fixture-boot" };
  const host = Object.assign(new FakeEngineHost(ledger), {
    onStateChange: () => () => {},
    release: async () => {
      recordHostStop(exitProcess, "EOF", "fixture-startup-release");
      releaseCalls += 1;
    },
  });
  const key = { engine: "codex" as const, sessionId };
  const scheduled: Array<() => void> = [];
  let adoptedProcesses = 0;
  const dependencies: StructuredStartupDependencies = {
    registry,
    client,
    adopt: async (received) => {
      const entry = received.snapshot().entries[`codex:${sessionId}`];
      if (!entry || adoptedProcesses > 0) return [];
      const processIdentity = { pid: process.pid, startIdentity: "discarded-retained-process" };
      const claimed = received.claimStructuredHost(key, processIdentity, { allowUnhosted: true });
      if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("discarded host claim was unavailable");
      const persisted = received.setStructuredHostClaimed(key, {
        ...claimed.structuredHost,
        endpoint: "fake:discarded-retained",
        process: processIdentity,
      }, "live", claimed.claimOwner, claimed.claimEpoch);
      if (!persisted) throw new Error("discarded host writer claim was lost");
      adoptedProcesses += 1;
      return [{ key, host: host as never }];
    },
    adoptClaude: async () => [],
  };

  try {
    await runStructuredHostStartup(
      () => adoptStructuredHostsAtStartup(dependencies),
      () => {},
      {
        schedule: (callback) => {
          scheduled.push(callback);
          return { unref() {} };
        },
      },
    );

    expect(didStructuredHostStartupFail()).toBe(true);
    expect(scheduled).toHaveLength(1);
    expect(ledger.writes).toEqual([]);

    if (condition === "terminal") {
      fs.appendFileSync(artifactPath, `\n${JSON.stringify({
        timestamp: "2026-07-20T11:48:00.000Z",
        payload: { type: "task_complete", turn_id: "turn-interrupted-before-supersedence" },
      })}\n`);
    } else if (condition === "demoted-superseded") {
      await demoteSkippedStructuredRegistryHosts(registry, () => false);
      const successor = registry.ensureConversation("codex", path.join(directory, "successor.jsonl"), null);
      registry.recordSupersedence(conversation.id, successor.id, "recovery-spawn");
      failStartupSignalsAfterDiscard = true;
    } else if (condition === "new-generation") {
      const successorId = "synthetic-current-generation";
      const successorPath = path.join(directory, "current-generation.jsonl");
      fs.writeFileSync(successorPath, "");
      const operationId = "advance-current-generation";
      const receipt = {
        operationId,
        nativeId: successorId,
        path: successorPath,
        continuityPaths: [successorPath],
        historyHash: "synthetic-current-generation-history",
        host: {
          kind: "codex-app-server" as const,
          identity: successorId,
          epoch: 1,
          verifiedAt: "2026-07-20T11:48:00.000Z",
        },
      };
      registry.setConversationMigration(conversation.id, {
        intentId: "advance-current-generation-intent",
        phase: "verifying",
        targetId: "successor-account",
        revision: 1,
        operationId,
        providerReceipt: receipt,
        error: null,
        updatedAt: "2026-07-20T11:48:00.000Z",
      });
      registry.commitSuccessor(conversation.id, {
        id: successorId,
        path: successorPath,
        accountId: "successor-account",
      }, 1, operationId, receipt);
    } else {
      supersedeDuringEffectBatch = true;
    }

    scheduled.shift()!();
    if (condition === "demoted-superseded") {
      await waitFor(() => didStructuredHostStartupFail() && scheduled.length === 1);
      expect(releaseCalls).toBe(1);
      scheduled.shift()!();
    }
    await waitFor(() => !didStructuredHostStartupFail());

    expect(structuredStartupHosts()).toEqual([]);
    expect(adoptedProcesses).toBe(1);
    expect(continuationAdmissions).toBe(1);
    expect(ledger.writes).toEqual([]);
    expect(releaseCalls).toBe(1);
    expect(readHostExit(exitProcess)?.stop).toMatchObject({ path: "startup-retained-host-release", operationId: `codex:${sessionId}` });
    expect(journal.snapshot().recentOperations.filter((receipt) =>
      receipt.operationId.startsWith(`recovery-continuation-${sessionId}-`))).toEqual([]);

    if (condition === "superseded-during-signals") {
      expect(supersedenceDuringSignals).toBe(1);
      await adoptStructuredHostsAtStartup(dependencies);
      expect(structuredStartupHosts()).toEqual([]);
      expect(ledger.writes).toEqual([]);
      expect(releaseCalls).toBe(1);
      expect(journal.snapshot().recentOperations.filter((receipt) =>
        receipt.operationId.startsWith(`recovery-continuation-${sessionId}-`))).toEqual([]);
    }
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  },
);

test("terminal structured row with a cleared ownership marker stays outside startup adoption", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-terminal-"));
  const { registry } = structuredRestartFixture(directory, "codex", "dead", false);
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);

  await adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async () => [],
    adoptClaude: async () => [],
  });

  expect(journal.snapshot().sessions).toEqual([]);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

/**
 * Which rows a startup pass would adopt.
 *
 * The pass runs with a runtime client because adoption itself does: a pass with
 * no client launches nothing at all, since nothing would claim what it started
 * (#1282). The client is a journal of its own, so what these cases exercise is
 * the adoption filter against the registry, with no runtime signals in it.
 */
async function startupAdoptionAttempts(
  registry: AgentRegistry,
  client?: RuntimeHostClient,
  extra: Partial<StructuredStartupDependencies> = {},
): Promise<string[]> {
  const attempts: string[] = [];
  const select = (
    engine: "codex" | "claude",
    received: AgentRegistry,
    shouldAdopt: StructuredHostAdoptionFilter,
  ) => {
    for (const entry of Object.values(received.snapshot().entries)) {
      if (entry.key.engine === engine
        && entry.structuredHost
        && shouldAdopt(entry)) attempts.push(`${entry.key.engine}:${entry.key.sessionId}`);
    }
  };
  const directory = client ? null : fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-attempts-"));
  const journal = directory ? new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true }) : null;
  try {
    await adoptStructuredHostsAtStartup({
      registry,
      client: client ?? runtimeJournalClient(journal!),
      ...extra,
      /* A row held for its restart cut evidence schedules a re-probe; this
         helper tears its registry down, so none may reach a real timer. */
      schedule: () => ({ unref() {} }),
      adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
        select("codex", received, shouldAdopt);
        return [];
      },
      adoptClaude: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
        select("claude", received, shouldAdopt);
        return [];
      },
    });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal?.close();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }
  return attempts;
}

test.skipIf(process.platform === "win32").each(["terminal", "busy"] as const)("startup retains a native callback owner with a %s transcript without a restart nudge", async turn => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-"));
  fs.chmodSync(directory, 0o700);
  const socket = path.join(directory, "rpc.sock");
  const server = net.createServer(connection => { connection.on("error", () => {}); connection.end(); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  fs.chmodSync(socket, 0o600);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sessionId = "22222222-2222-0222-0222-222222222222";
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId, status: "live", turn,
    transcriptRecords: turn === "terminal" ? [{ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: "turn" } }] : recentTurnRecords("codex"),
  });
  const stored = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({ ...stored, structuredHost: { ...stored.structuredHost!, endpoint: `codex-unix:${socket}`, process: captureProcessIdentity(process.pid), pendingAttention: ["callback"] } });
  try {
    expect(await startupAdoptionAttempts(registry)).toEqual([`codex:${sessionId}`]);
    expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32").each(["current", "previous", "missing-socket"] as const)("startup reconnects only a current idle seat with a surviving native socket (%s)", async scenario => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "seat-reconnect-"));
  fs.chmodSync(directory, 0o700);
  const socket = path.join(directory, "rpc.sock");
  const server = net.createServer(connection => { connection.on("error", () => {}); connection.end(); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  fs.chmodSync(socket, 0o600);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sessionId = "22222222-3333-0333-0333-333333333333";
  const { conversation, artifactPath } = addStructuredRestartConversation(registry, directory, {
    sessionId, status: "idle", turn: "terminal",
    transcriptRecords: [{ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: "turn" } }],
  });
  const stored = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({ ...stored, structuredHost: { ...stored.structuredHost!,
    endpoint: scenario === "missing-socket" ? "stdio:released" : `codex-unix:${socket}`,
    process: captureProcessIdentity(process.pid), pendingAttention: [] } });
  const seat = activeSeat("seat-reconnect", 1, scenario === "previous" ? "conversation_other" : conversation.id, artifactPath);
  try {
    expect(await startupAdoptionAttempts(registry, undefined, { orchestratorSeats: () => [seat] }))
      .toEqual(scenario === "current" ? [`codex:${sessionId}`] : []);
    expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32").each(["current", "rotated", "paused", "finalization", "adapter-health", "post-publication"] as const)("startup keeps an adopted idle seat through final reconciliation only while designated (%s)", async scenario => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "seat-retain-"));
  fs.chmodSync(directory, 0o700);
  const socket = path.join(directory, "rpc.sock");
  const server = net.createServer(connection => { connection.on("error", () => {}); connection.end(); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  fs.chmodSync(socket, 0o600);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sessionId: string = randomUUID();
  const key = { engine: "codex" as const, sessionId };
  const { conversation, artifactPath } = addStructuredRestartConversation(registry, directory, {
    sessionId, status: "idle", turn: "terminal",
    transcriptRecords: [{ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: "turn" } }],
  });
  const stored = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  const identity = captureProcessIdentity(process.pid)!;
  registry.upsert({ ...stored, structuredHost: { ...stored.structuredHost!, endpoint: `codex-unix:${socket}`, process: identity, pendingAttention: [] } });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  let seats = [activeSeat("seat-retain", 1, conversation.id, artifactPath)];
  let released = false;
  let finalizing = false;
  const progress = startupStatus.markStructuredHostStartupProgress;
  const progressSpy = spyOn(startupStatus, "markStructuredHostStartupProgress").mockImplementation(value => {
    progress(value);
    if (value.phase === "finalizing structured delivery") {
      finalizing = true;
      if (scenario === "finalization") seats = [];
    }
    if (scenario === "post-publication" && value.phase === "recovering pending spawns") seats = [];
  });
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger, {
    status: "idle", sessionKey: sessionId, endpoint: `codex-unix:${socket}`, pid: process.pid,
    processStartIdentity: identity.startIdentity, eventCursor: 0, protocolVersion: "fake-v1",
    activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
  }), { onStateChange: () => () => {}, release: async () => { released = true; } });
  const health = host.health.bind(host);
  host.health = async () => {
    if (scenario === "adapter-health" && finalizing) seats = [];
    return health();
  };
  try {
    const adopted = await adoptStructuredHostsAtStartup({ registry, client, orchestratorSeats: () => seats,
      schedule: () => ({ unref() {} }),
      adopt: async (received, _options, _env, shouldAdopt = () => true, _progress, hooks) => {
        expect(shouldAdopt(received.readOnlySnapshot().entries[`codex:${sessionId}`]!)).toBe(true);
        const claimed = received.claimStructuredHost(key, identity, { allowUnhosted: true,
          reconnectCodex: { endpoint: `codex-unix:${socket}`, process: identity } });
        expect(claimed).not.toBeNull();
        const item = { key, host: host as never };
        if (scenario !== "adapter-health") hooks?.onAdopted?.(item);
        return [item];
      },
      adoptClaude: async () => {
        if (scenario === "rotated") seats = [activeSeat("seat-retain", 2, "conversation_successor", artifactPath)];
        if (scenario === "paused") seats = [];
        return [];
      },
    });
    expect(released).toBe(scenario !== "current");
    expect(adopted.some(item => item.key.sessionId === sessionId)).toBe(scenario === "current");
    expect(hasStructuredDeliveryHost(key)).toBe(scenario === "current");
    expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");
    expect(ledger.writes).toEqual([]);
    expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
  } finally {
    progressSpy.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    await new Promise<void>(resolve => server.close(() => resolve()));
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("startup rechecks retained seats after another host release", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "seat-retain-"));
  fs.chmodSync(directory, 0o700);
  const socket = path.join(directory, "rpc.sock");
  const server = net.createServer(connection => { connection.on("error", () => {}); connection.end(); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  fs.chmodSync(socket, 0o600);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sessionId: string = randomUUID();
  const key = { engine: "codex" as const, sessionId };
  const { conversation, artifactPath } = addStructuredRestartConversation(registry, directory, {
    sessionId, status: "idle", turn: "terminal",
    transcriptRecords: [{ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: "turn" } }],
  });
  const stored = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  const identity = captureProcessIdentity(process.pid)!;
  registry.upsert({ ...stored, structuredHost: { ...stored.structuredHost!, endpoint: `codex-unix:${socket}`, process: identity, pendingAttention: [] } });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  let seats = [activeSeat("seat-retain", 1, conversation.id, artifactPath)];
  const secondId: string = randomUUID();
  const second = addStructuredRestartConversation(registry, directory, {sessionId: secondId, status: "idle", turn: "terminal", transcriptRecords: [{type:"event_msg", timestamp:new Date().toISOString(),payload:{type:"task_complete",turn_id:"turn"}}]});
  const secondEntry = registry.readOnlySnapshot().entries[`codex:${secondId}`]!;
  registry.upsert({...secondEntry,structuredHost:{...secondEntry.structuredHost!,endpoint:`codex-unix:${socket}`,process:identity,pendingAttention:[]}});
  seats.push(activeSeat("second-seat", 1, second.conversation.id, second.artifactPath));
  let secondReleased = false;
  const secondHost = Object.assign(new FakeEngineHost(createFakeDeliveryLedger(), {status:"idle",sessionKey:secondId,endpoint:`codex-unix:${socket}`,pid:process.pid,processStartIdentity:identity.startIdentity,eventCursor:0,protocolVersion:"fake-v1",activeTurnRef:null,pendingAttention:[],activeFlags:[],account:null}), {onStateChange:()=>()=>{},setWriterFence:()=>{},release:async()=>{secondReleased=true;await Promise.resolve();seats=[];}});
  const opened: string[] = [];
  let released = false;
  let mutationObserved = false;
  const oldHealth = FakeEngineHost.prototype.health;
  const phaseFor = "recovering pending spawns";
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger, {
    status: "idle", sessionKey: sessionId, endpoint: `codex-unix:${socket}`, pid: process.pid,
    processStartIdentity: identity.startIdentity, eventCursor: 0, protocolVersion: "fake-v1",
    activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
  }), { onStateChange: () => () => {}, setWriterFence: () => {}, release: async () => { released = true; },
    health: async function() {
      const result = await oldHealth.call(this);
      return result;
    } });
  try {
    const adopted = await adoptStructuredHostsAtStartup({ registry, client, orchestratorSeats: () => seats,
      assertActive: () => {
        if (opened.length > 0 && !mutationObserved && structuredStartupStatus()?.phase === phaseFor) {
          seats = seats.filter(row => row.conversationId === conversation.id); mutationObserved = true;
        }
      },
      schedule: () => ({ unref() {} }),
      resolveCodexOwner: () => null,
      adoptCodexHost: async (nativeId, options) => {
        opened.push(nativeId);
        expect([sessionId,secondId]).toContain(nativeId);
        expect(options.socketOwner?.endpoint).toBe(`codex-unix:${socket}`);
        return (nativeId === sessionId ? host : secondHost) as never;
      },
      adoptClaude: async () => {
        return [];
      },
    });
    expect(opened).toHaveLength(2);
    expect(secondReleased).toBe(true);
    expect(hasStructuredDeliveryHost(key)).toBe(false);
    expect(released).toBe(true);
    expect(adopted.some(item => item.key.sessionId === sessionId)).toBe(false);
    expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");
    expect(ledger.writes).toEqual([]);
    expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    await new Promise<void>(resolve => server.close(() => resolve()));
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test.skipIf(process.platform === "win32")("startup retirement cannot reuse another adapter release", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "seat-retain-"));
  fs.chmodSync(directory, 0o700);
  const socket = path.join(directory, "rpc.sock");
  const server = net.createServer(connection => { connection.on("error", () => {}); connection.end(); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  fs.chmodSync(socket, 0o600);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sessionId: string = randomUUID();
  const key = { engine: "codex" as const, sessionId };
  const { conversation, artifactPath } = addStructuredRestartConversation(registry, directory, {
    sessionId, status: "idle", turn: "terminal",
    transcriptRecords: [{ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: "turn" } }],
  });
  const stored = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  const identity = captureProcessIdentity(process.pid)!;
  registry.upsert({ ...stored, structuredHost: { ...stored.structuredHost!, endpoint: `codex-unix:${socket}`, process: identity, pendingAttention: [] } });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  let seats = [activeSeat("seat-retain", 1, conversation.id, artifactPath)];
  const opened: string[] = [];
  let released = false;
  let mutationObserved = false;
  const oldHealth = FakeEngineHost.prototype.health;
  const phaseFor = "recovering pending spawns";
  const olderReleaseGate = Promise.withResolvers<void>();
  const releases = await import("./structuredDeliveryController");
  const olderHost = Object.assign(new FakeEngineHost(createFakeDeliveryLedger()), { onStateChange: () => () => {} });
  let olderRelease: Promise<boolean> | undefined;
  let forgetOlder: (() => void) | undefined;
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger, {
    status: "idle", sessionKey: sessionId, endpoint: `codex-unix:${socket}`, pid: process.pid,
    processStartIdentity: identity.startIdentity, eventCursor: 0, protocolVersion: "fake-v1",
    activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
  }), { onStateChange: () => () => {}, setWriterFence: () => {}, release: async () => { released = true; },
    health: async function() {
      const result = await oldHealth.call(this);
      return result;
    } });
  try {
    const adopted = await adoptStructuredHostsAtStartup({ registry, client, orchestratorSeats: () => {
        if (olderRelease) queueMicrotask(() => olderReleaseGate.resolve());
        return seats;
      },
      assertActive: () => {
        if (opened.length > 0 && !mutationObserved && structuredStartupStatus()?.phase === phaseFor) {
          seats = []; mutationObserved = true;
          forgetOlder = releases.retainUnpublishedStructuredLaunchHost({key, host: olderHost, registry, release: async () => { await olderReleaseGate.promise; }});
          olderRelease = releases.releaseStructuredDeliveryHost(key, olderHost);
        }
      },
      schedule: () => ({ unref() {} }),
      resolveCodexOwner: () => null,
      adoptCodexHost: async (nativeId, options) => {
        opened.push(nativeId);
        expect(nativeId).toBe(sessionId);
        expect(options.socketOwner?.endpoint).toBe(`codex-unix:${socket}`);
        return host as never;
      },
      adoptClaude: async () => {
        return [];
      },
    });
    expect(opened).toHaveLength(1);
    expect(hasStructuredDeliveryHost(key)).toBe(false);
    expect(released).toBe(true);
    expect(adopted.some(item => item.key.sessionId === sessionId)).toBe(false);
    expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");
    expect(ledger.writes).toEqual([]);
    expect(registry.pendingDeliveries(conversation.id)).toEqual([]);
  } finally {
    olderReleaseGate.resolve(); await olderRelease; forgetOlder?.();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    await new Promise<void>(resolve => server.close(() => resolve()));
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});



/** One Viewer whose passes and scheduled re-probes a restart cut case drives
    itself: the rows each pass would adopt, and the probes it scheduled. */
function restartCutStartup(registry: AgentRegistry, directory: string, extra: Partial<StructuredStartupDependencies> = {}) {
  const attempts: string[] = [];
  const scheduled: Array<() => void> = [];
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const select = (engine: "codex" | "claude", received: AgentRegistry, shouldAdopt: StructuredHostAdoptionFilter) => {
    for (const entry of Object.values(received.snapshot().entries)) {
      if (entry.key.engine === engine && entry.structuredHost && shouldAdopt(entry)) attempts.push(`${engine}:${entry.key.sessionId}`);
    }
    return [];
  };
  const dependencies: StructuredStartupDependencies = {
    registry,
    client: runtimeJournalClient(journal),
    schedule: (callback) => {
      scheduled.push(callback);
      return { unref() {} };
    },
    adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => select("codex", received, shouldAdopt),
    adoptClaude: async (received, _optionsFor, _env, shouldAdopt = () => true) => select("claude", received, shouldAdopt),
    ...extra,
  };
  return {
    attempts,
    scheduled,
    boot: () => adoptStructuredHostsAtStartup(dependencies),
    cuts: () => interruptionObligationStore(interruptionObligationDirectory(registry.filename)).list(),
    close: async () => {
      await bindStructuredDeliveryQueue([], { registry, client: null });
      journal.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function restartCutSettled(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

test.each((["codex", "claude"] as const).flatMap(engine =>
  (["interrupted", "legacy", "unlocked", "release-record", "release-uncertain", "quiet", "finished", "stopped", "stopped-before-capture", "live", "unverified", "expired"] as const).map(mode => [engine, mode] as const)))(
  "%s checkout standalone merger custody: %s", async (engine, mode) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-checkout-merger-"));
  const filename = path.join(directory, "agent-registry.json");
  let registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
  const sessionId = ["c3000000", "0000", "4000", "8000", "000000000001"].join("-");
  const key = { engine, sessionId };
  const hostKey = `${engine}:${sessionId}`;
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const started = Date.now();
  const capturedAt = new Date(started - (mode === "expired" ? CHECKOUT_MERGER_WINDOW_MS + 5_000 : 5_000)).toISOString();
  const at = new Date(started - (mode === "quiet" || mode === "stopped-before-capture" ? 6_000 : 4_000)).toISOString();
  // The old engine had time to report the tool interruption before exiting.
  const final = engine === "codex"
    ? [
      { type: "response_item", timestamp: at, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Gate process exited 143." }] } },
      { type: "event_msg", timestamp: at, payload: { type: "task_complete", turn_id: "merger-turn" } },
    ]
    : [{ type: "assistant", timestamp: at, message: { content: [{ type: "text", text: "Gate process exited 143." }], stop_reason: "end_turn" } }];
  fs.writeFileSync(artifactPath, [...openTurnRecords(engine), ...final].map(value => JSON.stringify(value)).join("\n") + "\n");
  const launch = beginLegacySpawnFixture(registry, { engine, cwd: directory, role: "merger" });
  if (launch.kind !== "created") throw new Error("merger launch reservation refused");
  const conversationId = launch.receipt.conversationId;
  const processIdentity = mode === "live" ? captureProcessIdentity(process.pid)
    : mode === "unverified" ? { ...captureProcessIdentity(process.pid), bootEpoch: null }
      : { pid: 2_000_000_001, startIdentity: "fixture-ended-native" };
  const writer = { pid: 2_000_000_002, startIdentity: "fixture-ended-viewer" };
  const columns = { kind: engine === "codex" ? "codex-app-server" as const : "claude-broker" as const,
    endpoint: "stdio:retained", process: processIdentity, eventCursor: 4, protocolVersion: "fixture",
    writerClaimEpoch: 2, activeTurnRef: "merger-turn", pendingAttention: [], activeFlags: [] };
  const entry = registry.completeSpawn(launch.receipt.launchId, { key, artifactPath, cwd: directory, accountId: null,
    launchProfile: launch.receipt.launchProfile, status: "live", host: null, claimEpoch: 2,
    claimOwner: `structured-host:${JSON.stringify(writer)}`, structuredHost: columns, pendingAction: null });
  registry.upsert({ ...entry, status: "dead", structuredHost: null, hostExitProcess: processIdentity, claimOwner: null,
    structuredHostOperationId: launch.receipt.launchId });
  if (mode === "legacy" || mode === "release-uncertain") {
    const persisted = structuredClone(registry.readOnlySnapshot());
    delete (persisted.conversations[conversationId] as { deliveryEvidenceTracked?: boolean }).deliveryEvidenceTracked;
    registry.close();
    fs.writeFileSync(filename, JSON.stringify(persisted));
    registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
  }
  const tmp = path.join(directory, "tmp");
  fs.mkdirSync(tmp);
  const state = { version: 3, branch: `merge-batch/${sessionId}`, landed: mode === "finished",
    gated: null, published: null, rows: [{ status: "merged", detail: "closed" }] };
  const stateFile = path.join(tmp, "merge-batch.json");
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const lockRetained = mode !== "quiet" && mode !== "unlocked";
  if (lockRetained) fs.mkdirSync(stateFile + ".lock");
  const stat = fs.statSync(directory);
  const cut: CheckoutMergerCut = { engine, sessionId, conversationId, path: artifactPath, claimEpoch: 2, process: processIdentity,
    writer, capturedAt, boundary: `checkout-merger:${"a".repeat(32)}`, admissionProof: "fresh-cut-v1",
    batch: { directory, identity: `${stat.dev}:${stat.ino}`, branch: state.branch } };
  fs.writeFileSync(path.join(directory, CHECKOUT_MERGER_CAPTURE), JSON.stringify([cut]));
  const interruptions = interruptionObligationStore(interruptionObligationDirectory(filename));
  const release = mode === "release-record" || mode === "release-uncertain" ? interruptions.record({
    conversationId, engine, hostKey, path: artifactPath, owner: processIdentity, claimEpoch: 2, turnRef: "merger-turn",
    boundary: "ordinary-release", reason: "viewer-release", recordedAt: at, checkpoint: { lastEventKind: null, lastEventAt: null }, seat: null,
  }).obligation : null;
  if (mode === "release-uncertain" && release) interruptions.update(release.id, { attempts: 1 });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true,
    ...(mode === "stopped-before-capture" ? { now: () => Date.parse(at) } : {}) });
  const client = runtimeJournalClient(journal);
  if (mode === "stopped-before-capture" || mode === "stopped") {
    const effects = client.effectBatch;
    client.effectBatch = async (kinds, cursor, options) => kinds?.includes("runtime.stop-boundary")
      ? [{ id: "operator-stop-effect", kind: "runtime.stop-boundary", eventSeq: 1, payload: {
        conversationId, operationId: "operator-stop", admittedAt: at, origin: "operator", originAuthenticated: true,
      } }] : effects(kinds, cursor, options);
    if (mode === "stopped-before-capture") client.operationStatus = async () => ({ receipt: { status: "queued" } } as never);
  }
  if (mode === "stopped-before-capture") {
    const { hasRuntimeSwitchKill } = await import("@/lib/pipelines/runtimeSwitch");
    expect(await hasRuntimeSwitchKill(client, conversationId, capturedAt, [], true, true)).toBe(true);
  }
  const ledger = createFakeDeliveryLedger();
  const processOwner = captureProcessIdentity(process.pid);
  const host = new ObservedDeliveryHost(ledger, {
    status: "idle", sessionKey: sessionId, endpoint: "fake:recovered-merger", pid: processOwner.pid,
    processStartIdentity: processOwner.startIdentity, eventCursor: 4, protocolVersion: "fixture",
    activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
  });
  Object.assign(host, { onStateChange: () => () => {} });
  const recovery = spyOn(structuredRecovery, "recoverDeadStructuredConversation").mockImplementation(async request => {
    expect(request.conversationId).toBe(conversationId);
    expect(request.path).toBe(artifactPath);
    request.authorityGuard?.();
    const claimed = registry.claimStructuredHost(key, processOwner, { allowUnhosted: true, setupHost: { ...columns, process: null } });
    if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("replacement merger claim unavailable");
    registry.setStructuredHostClaimed(key, { ...claimed.structuredHost, endpoint: "fake:recovered-merger",
      process: processOwner, activeTurnRef: null }, "idle", claimed.claimOwner, claimed.claimEpoch);
    projectHostedRestart(journal, engine, conversationId, sessionId, directory, artifactPath);
    await publishStructuredDeliveryHost({ key, host: host as never });
    return { target: null, path: artifactPath, conversationId, spawned: true };
  });
  const scheduled: (() => void | Promise<void>)[] = [];
  const deps: StructuredStartupDependencies = { registry, client, orchestratorSeats: () => [],
    schedule: callback => { scheduled.push(callback); return { unref() {} }; },
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
  };
  try {
    await adoptStructuredHostsAtStartup(deps);
    await kickStructuredDeliveryQueue();
    const readCuts = () => interruptions.list().filter(obligation => obligation.boundary === cut.boundary);
    if (mode !== "interrupted" && mode !== "legacy" && mode !== "unlocked" && mode !== "release-record") {
      expect(recovery).not.toHaveBeenCalled();
      expect(ledger.writes).toEqual([]);
      expect(registry.readOnlySnapshot().entries[hostKey]?.claimEpoch).toBe(2);
      if (mode === "expired") {
        expect(readCuts()).toEqual([]);
        expect(interruptions.list().filter(row => row.reason === "viewer-restart"
          && row.conversationId === conversationId)).toEqual([]);
      } else if (mode === "unverified" || mode === "live") {
        expect(readCuts()).toEqual([]);
        expect(structuredStartupDeferral()?.hostKeys).toContain(hostKey);
      } else if (mode === "release-uncertain") {
        expect(readCuts()).toEqual([]);
        expect(ledger.writes).toEqual([]);
        expect(structuredStartupDeferral()?.hostKeys).toContain(hostKey);
      } else {
        expect(readCuts()).toMatchObject([{ boundary: cut.boundary, state: "discharged",
          resolution: mode === "stopped" || mode === "stopped-before-capture" ? "the merger was explicitly stopped" : "the captured merger turn settled" }]);
      }
      return;
    }
    expect(recovery).toHaveBeenCalledTimes(1);
    await drainHeldDeliveries(conversationId, {
      deliver: async ({ delivery, path: deliveryPath, clientMessageId }) =>
        await deliverHeldStructuredMessage({ conversationId, path: deliveryPath, deliveryId: delivery.id,
          clientMessageId, text: delivery.text, command: delivery.command,
        }, { enabled: () => true, client: () => client, registry: () => registry }) ?? "delivery-uncertain",
    }, registry);
    await kickStructuredDeliveryQueue();
    await restartCutSettled(() => ledger.writes.length === 1, "merger recovery delivery");
    expect(ledger.writes).toEqual([expect.objectContaining({ text: expect.stringContaining("missing receipt grants no pass") })]);
    expect(registry.conversation(conversationId)?.agentRole).toBe("merger");
    expect(registry.readOnlySnapshot().entries[hostKey]?.claimEpoch).toBe(3);
    for (const callback of scheduled.splice(0)) await callback();
    await restartCutSettled(() => readCuts()[0]?.state === "delivered", "merger recovery receipt");
    if (release) expect(interruptions.list().find(row => row.id === release.id)?.state).toBe("discharged");
    expect(Date.now() - Date.parse(capturedAt)).toBeLessThan(CHECKOUT_MERGER_WINDOW_MS);
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8"))).toEqual(state);
    expect(fs.existsSync(stateFile + ".lock")).toBe(lockRetained);
    expect(ledger.writes).toHaveLength(1);
    console.info(`checkout merger ${engine}: same-conversation continuation delivered after ${Date.now() - started} ms in the successor`);
  } finally {
    recovery.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function recentClaudeRecords(end: "tool-call" | "end-turn"): Record<string, unknown>[] {
  const at = (offset: number) => new Date(Date.now() - 60_000 + offset * 1_000).toISOString();
  return [
    { type: "user", timestamp: at(0), message: { role: "user", content: "run the suite" } },
    end === "tool-call"
      ? { type: "assistant", timestamp: at(1), message: { role: "assistant", content: [{ type: "tool_use", id: "tool-cut", name: "Bash" }] } }
      : { type: "assistant", timestamp: at(1), message: { role: "assistant", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
  ];
}

test("an undecided predecessor row is held out of adoption, listed by the deferral, and decided and adopted by the re-probe once its evidence reads whole", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-undecided-cut-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  /* Assembled so no id-shaped literal is published. */
  const sessionId = ["f1000000", "0000", "4000", "8000", "000000000001"].join("-");
  const hostKey = `claude:${sessionId}`;
  const records = recentClaudeRecords("tool-call");
  const { artifactPath } = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId, status: "live", turn: "busy", activeTurnRef: "active-claude",
    transcriptRecords: records, transcriptSuffix: "\n{\"type\":\"assist",
  });
  const viewer = restartCutStartup(registry, directory);
  try {
    await viewer.boot();
    expect(viewer.attempts).toEqual([]);
    expect(viewer.cuts()).toEqual([]);
    expect(structuredStartupDeferral()).toMatchObject({
      hostKeys: [hostKey], message: `restart cut evidence is unresolved; holding 1 host(s): ${hostKey}`,
    });
    expect(registry.snapshot().entries[hostKey]).toMatchObject({ status: "live", structuredHost: { activeTurnRef: "active-claude" } });

    /* The record is finished. The re-probe decides the row before the pass it
       starts adopts it: the cut is recorded, and its record is what adopts. */
    fs.writeFileSync(artifactPath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
    viewer.scheduled.shift()!();
    await restartCutSettled(() => viewer.attempts.length > 0, "the re-probe pass");
    expect(viewer.attempts).toContain(hostKey);
    expect(viewer.cuts()).toMatchObject([{ reason: "viewer-restart", hostKey, turnRef: "active-claude", state: "owed" }]);
    await restartCutSettled(() => structuredStartupDeferral() === null, "the deferral to clear");
  } finally {
    await viewer.close();
  }
});

test("a surviving held engine is probed without a full registry or pipeline census", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-held-live-probe-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = ["f3000000", "0000", "4000", "8000", "000000000001"].join("-");
  const hostKey = `claude:${sessionId}`;
  const records = recentClaudeRecords("tool-call");
  const { artifactPath } = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId, status: "live", turn: "busy", activeTurnRef: "surviving-turn",
    transcriptRecords: records, transcriptSuffix: "\n{\"type\":\"assist",
  });
  const entry = registry.snapshot().entries[hostKey]!;
  registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(process.pid) } });
  let pipelineReads = 0;
  const viewer = restartCutStartup(registry, directory, {
    pipelineEvidence: () => { pipelineReads++; return { settled: new Set(), deferred: new Set() }; },
  });
  let bulkRead: { mockRestore(): void } | undefined;
  try {
    await viewer.boot();
    expect(viewer.attempts).toEqual([]);
    fs.writeFileSync(artifactPath, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
    pipelineReads = 0;
    bulkRead = spyOn(registry, "prepareReadOnlySnapshot").mockImplementation(() => { throw new Error("unexpected bulk probe"); });
    const probe = viewer.scheduled.shift()!;
    const waiting = viewer.scheduled.length;
    probe();
    await restartCutSettled(() => viewer.scheduled.length > waiting, "the next bounded probe");
    expect(bulkRead).not.toHaveBeenCalled();
    expect(pipelineReads).toBe(0);
    expect(viewer.attempts).toEqual([]);
    expect(viewer.cuts()).toEqual([]);
    expect(structuredStartupDeferral()?.hostKeys).toEqual([hostKey]);
  } finally {
    bulkRead?.mockRestore();
    await viewer.close();
  }
});

test("a row whose evidence moved after the pass decided it is neither adopted nor demoted, and the re-probe decides it again", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-moved-stamp-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  /* Assembled so no id-shaped literal is published. */
  const sessionId = ["f2000000", "0000", "4000", "8000", "000000000001"].join("-");
  const hostKey = `claude:${sessionId}`;
  const { artifactPath } = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId, status: "live", turn: "busy", activeTurnRef: "stale-claude",
    transcriptRecords: recentClaudeRecords("end-turn"),
  });
  fs.appendFileSync(artifactPath, "\n");
  let moved = false;
  const viewer = restartCutStartup(registry, directory, {
    /* Runs after the pass decided the ended turn "no cut": the engine, which
       outlived its Viewer, takes a new prompt. */
    refreshTranscriptState: async () => {
      if (moved) return;
      moved = true;
      fs.appendFileSync(artifactPath, `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: "next" } })}\n`);
    },
  });
  try {
    await viewer.boot();
    expect(viewer.attempts).toEqual([]);
    expect(viewer.cuts()).toEqual([]);
    expect(registry.snapshot().entries[hostKey]).toMatchObject({ status: "live", structuredHost: { activeTurnRef: "stale-claude" } });
    expect(structuredStartupDeferral()?.hostKeys).toEqual([hostKey]);

    viewer.scheduled.shift()!();
    await restartCutSettled(() => viewer.attempts.length > 0, "the re-probe pass");
    expect(viewer.cuts()).toMatchObject([{ reason: "viewer-restart", hostKey, turnRef: "stale-claude" }]);
  } finally {
    await viewer.close();
  }
});

test("startup defers hosts belonging to a preserved future pipeline and still admits healthy members", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-future-pipeline-"));
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = directory;
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const unknownId = "aaaaaaaa-1111-0111-0111-aaaaaaaaaaaa";
    const healthyId = "bbbbbbbb-2222-0222-0222-bbbbbbbbbbbb";
    const unknown = addStructuredRestartConversation(registry, directory, { sessionId: unknownId, status: "live", turn: "busy" });
    const healthy = addStructuredRestartConversation(registry, directory, { sessionId: healthyId, status: "live", turn: "busy" });
    const pipelines = ["future", "healthy"].map((id) => buildPipeline({ id, task: "Startup compatibility", project: "fixture", repoDir: directory,
      stages: [{ id: "build", kind: "run", prompt: "Build", next: null, effectiveRole: { roleId: null, engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-write", promptScaffold: null } }],
      srcPath: null, srcConversationId: null, now: "2026-10-02T00:00:00.000Z" }));
    (pipelines[0]!.stages[0] as unknown as { kind: string }).kind = "future-kind";
    for (const [index, conversation] of [unknown.conversation, healthy.conversation].entries()) {
      registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: pipelines[index]!.id,
        role: "builder", slot: "build:1", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
    }
    const historical = addStructuredRestartConversation(registry, directory, {
      sessionId: "cccccccc-3333-0333-0333-cccccccccccc", status: "dead", turn: "terminal",
    });
    registry.rememberMembership(historical.conversation.id, { kind: "pipeline", containerId: pipelines[0]!.id,
      role: "builder", slot: "build:2", stageId: "build", stageOrder: 0, round: 2, parentConversationId: null });
    expect(registry.archiveInactiveRows()).toBe(1);
    const bytes = JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION, pipelines });
    fs.writeFileSync(path.join(directory, "pipelines.json"), bytes);
    expect(await startupAdoptionAttempts(registry)).toEqual([`codex:${healthyId}`]);
    expect(await pipelineStartupTargetDeferred(registry, historical.conversation.id)).toBe(true);
    expect(await pipelineStartupTargetDeferred(registry, healthy.conversation.id)).toBe(false);
    expect(fs.readFileSync(path.join(directory, "pipelines.json"), "utf8")).toBe(bytes);
  } finally {
    registry.close();
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite startup releases a dead completed-stage claim and drains pending work through one replacement", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-dead-stage-owner-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, {
    sqliteMode: "sqlite",
  });
  const sessionId = "aaaaaaaa-2222-0222-0222-aaaaaaaaaaaa";
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "idle",
    turn: "terminal",
  });
  const stored = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({
    key: stored.key,
    artifactPath: stored.artifactPath,
    cwd: stored.cwd,
    accountId: stored.accountId,
    launchProfile: stored.launchProfile,
    status: stored.status,
    host: stored.host,
    structuredHost: {
      ...stored.structuredHost!,
      endpoint: "stdio:dead-stage-host",
      process: { pid: 2_000_000_000, startIdentity: "dead-stage-host" },
    },
    claimEpoch: stored.claimEpoch,
    claimOwner: `structured-host:${JSON.stringify({ pid: 2_000_000_001, startIdentity: "dead-stage-viewer" })}`,
    pendingAction: stored.pendingAction,
  });
  const delivery = registry.holdDelivery(conversation.id, "deliver after dead stage recovery", "dead-stage-pending");

  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const identity = captureProcessIdentity(process.pid);
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger, {
    status: "idle", sessionKey: sessionId, endpoint: "fake:replacement-stage-host", pid: identity.pid,
    processStartIdentity: identity.startIdentity, eventCursor: 0, protocolVersion: "fixture",
    activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
  }), { onStateChange: () => () => {} });
  let replacements = 0;
  const selected: string[] = [];
  const dependencies: StructuredStartupDependencies = {
    registry, client, schedule: () => ({ unref() {} }),
    adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
      const entry = received.readOnlySnapshot().entries[`codex:${sessionId}`];
      if (entry?.structuredHost && shouldAdopt(entry)) selected.push(sessionId);
      return [];
    },
    adoptClaude: async () => [],
  };
  const deliveryPorts: NonNullable<Parameters<typeof deliverHeldStructuredMessage>[1]> = {
    enabled: () => true, client: () => client, registry: () => registry,
    recover: async request => {
      expect(request.conversationId).toBe(conversation.id);
      expect(request.path).toBe(stored.artifactPath);
      const claimed = registry.claimStructuredHost(stored.key, identity, {
        allowUnhosted: true, setupHost: { ...stored.structuredHost!, process: null },
      });
      if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("replacement host claim unavailable");
      expect(registry.setStructuredHostClaimed(stored.key, { ...claimed.structuredHost,
        endpoint: "fake:replacement-stage-host", process: identity,
      }, "idle", claimed.claimOwner, claimed.claimEpoch)).toBeTruthy();
      await publishStructuredDeliveryHost({ key: stored.key, host: host as never });
      replacements += 1;
      return { target: null, path: stored.artifactPath, conversationId: conversation.id, spawned: true };
    },
  };
  const drain = () => drainHeldDeliveries(conversation.id, {
    deliver: async ({ delivery: held, path: deliveryPath, clientMessageId }) =>
      await deliverHeldStructuredMessage({ conversationId: conversation.id, path: deliveryPath,
        deliveryId: held.id, clientMessageId, text: held.text, command: held.command,
      }, deliveryPorts) ?? "delivery-uncertain",
  }, registry);
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    expect(selected).toEqual([]);
    expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toMatchObject({
      status: "dead", structuredHost: null, claimOwner: null,
    });
    expect(registry.pendingDeliveries(conversation.id)).toMatchObject([{ id: delivery.id, state: "assigned" }]);
    // Reclaiming the dead row publishes the replacement; the next drain admits its held message.
    await drain();
    expect(replacements).toBe(1);
    await drain();
    await kickStructuredDeliveryQueue();
    await waitFor(() => ledger.writes.length === 1);
    expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toMatchObject({
      status: "idle", structuredHost: { process: identity, endpoint: "fake:replacement-stage-host" },
      claimOwner: expect.any(String),
    });
    expect(registry.readOnlySnapshot().heldDeliveries[delivery.id]).toMatchObject({ state: "delivered", text: "" });
    expect(ledger.writes).toEqual([expect.objectContaining({ text: "deliver after dead stage recovery" })]);
    await adoptStructuredHostsAtStartup(dependencies);
    await kickStructuredDeliveryQueue();
    await drainHeldDeliveries(conversation.id, { deliver: async () => { throw new Error("delivered hold must not drain twice"); } }, registry);
    expect(replacements).toBe(1);
    expect(ledger.writes).toHaveLength(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("startup adoption replaces an incumbent owner whose boot epoch is dead", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-dead-boot-owner-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "aaaaaaaa-3333-0333-0333-aaaaaaaaaaaa";
  addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "interrupted-turn",
    transcriptRecords: openTurnRecords("codex"),
    transcriptSuffix: "\n",
  });
  const key = { engine: "codex" as const, sessionId };
  const stored = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  const current = captureProcessIdentity(process.pid);
  expect(current.startIdentity).not.toBeNull();
  expect(current.bootEpoch).not.toBeNull();
  // A different PID namespace on the same Linux boot cannot prove exit.
  const incumbent = { ...current, bootEpoch: current.bootEpoch?.startsWith("linux:")
    ? current.bootEpoch.replace(/^linux:[^:]+:/, "linux:earlier-boot:")
    : `${current.bootEpoch}:earlier` };
  registry.upsert({
    key,
    artifactPath: stored.artifactPath,
    cwd: stored.cwd,
    accountId: stored.accountId,
    launchProfile: stored.launchProfile,
    status: "live",
    host: null,
    structuredHost: {
      ...stored.structuredHost!,
      endpoint: "stdio:incumbent",
      process: incumbent,
    },
    claimEpoch: stored.claimEpoch,
    claimOwner: `structured-host:${JSON.stringify(incumbent)}`,
    pendingAction: null,
  });
  const state = {
    status: "idle" as const,
    sessionKey: sessionId,
    endpoint: "stdio:replacement",
    pid: process.pid,
    processStartIdentity: current.startIdentity,
    eventCursor: 9,
    protocolVersion: "test",
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
    account: null,
  };
  const host = Object.assign(new FakeEngineHost(createFakeDeliveryLedger(), state), {
    setWriterFence: () => {},
    onStateChange: () => () => {},
  });

  const adopted = await adoptCodexRegistryHosts(
    registry,
    () => ({ cwd: directory }),
    { ...process.env, LLV_STRUCTURED_HOSTS: "1" },
    () => true,
    undefined,
    { adoptHost: async () => host as never },
  );

  expect(adopted).toMatchObject([{ key }]);
  expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "idle",
    structuredHost: { process: current },
    claimOwner: `structured-host:${JSON.stringify(current)}`,
  });
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup durably drains held work addressed to a dead superseded session", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-drain-superseded-held-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const predecessor = addStructuredRestartConversation(registry, directory, {
    sessionId: "aaaaaaaa-4444-0444-0444-aaaaaaaaaaaa",
    status: "unhosted",
    turn: "terminal",
    endpoint: "stdio:released",
  }).conversation;
  const successor = addStructuredRestartConversation(registry, directory, {
    sessionId: "aaaaaaaa-5555-0555-0555-aaaaaaaaaaaa",
    status: "dead",
    turn: "terminal",
  }).conversation;
  const delivery = registry.holdDelivery(predecessor.id, "stale stage message", "superseded-held");
  const beforeHold = registry.snapshot();
  const held = structuredClone(beforeHold);
  Object.assign(held.heldDeliveries[delivery.id]!, {
    state: "held",
    generationId: null,
    assignedAt: null,
  });
  registry.restoreSnapshot(beforeHold, held);
  registry.recordSupersedence(predecessor.id, successor.id, "stage-retry");
  const beforeStartup = registry.snapshot();
  expect(beforeStartup.heldDeliveries[delivery.id]).toMatchObject({ state: "held", error: null });
  expect(beforeStartup.entries["codex:aaaaaaaa-4444-0444-0444-aaaaaaaaaaaa"]).toMatchObject({
    status: "unhosted",
    structuredHost: { endpoint: "stdio:released", process: null },
  });

  const dependencies: StructuredStartupDependencies = {
    registry,
    client,
    refreshTranscriptState: async () => {},
    adopt: async () => [],
    adoptClaude: async () => [],
  };
  await adoptStructuredHostsAtStartup(dependencies);

  const drained = registry.snapshot();
  expect(drained.heldDeliveries[delivery.id]).toMatchObject({
    state: "failed",
    text: "",
    generationId: null,
    assignedAt: null,
    error: "delivery expired because its superseded target session is dead",
  });
  expect(drained.deliveryOperationOwners[delivery.command.operationId]).toMatchObject({
    terminalState: "failed",
    terminalDisposition: "lost",
    terminalReason: "delivery expired because its superseded target session is dead",
    settledAt: expect.any(String),
  });
  const settled = JSON.stringify(drained.heldDeliveries[delivery.id]);

  await adoptStructuredHostsAtStartup(dependencies);
  expect(JSON.stringify(registry.snapshot().heldDeliveries[delivery.id])).toBe(settled);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("held work for a superseded session with a live verified process stays pending", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-keep-live-superseded-held-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const predecessorSessionId = "aaaaaaaa-6666-0666-0666-aaaaaaaaaaaa";
  const predecessor = addStructuredRestartConversation(registry, directory, {
    sessionId: predecessorSessionId,
    status: "idle",
    turn: "terminal",
  }).conversation;
  const successor = addStructuredRestartConversation(registry, directory, {
    sessionId: "aaaaaaaa-7777-0777-0777-aaaaaaaaaaaa",
    status: "dead",
    turn: "terminal",
  }).conversation;
  const identity = captureProcessIdentity(process.pid);
  const stored = registry.readOnlySnapshot().entries[`codex:${predecessorSessionId}`]!;
  registry.upsert({
    key: stored.key,
    artifactPath: stored.artifactPath,
    cwd: stored.cwd,
    accountId: stored.accountId,
    launchProfile: stored.launchProfile,
    status: "idle",
    host: null,
    structuredHost: { ...stored.structuredHost!, process: identity },
    claimEpoch: stored.claimEpoch,
    claimOwner: `structured-host:${JSON.stringify(identity)}`,
    pendingAction: null,
  });
  const delivery = registry.holdDelivery(predecessor.id, "still owned", "live-superseded-held");
  const beforeHold = registry.snapshot();
  const held = structuredClone(beforeHold);
  Object.assign(held.heldDeliveries[delivery.id]!, { state: "held", generationId: null, assignedAt: null });
  registry.restoreSnapshot(beforeHold, held);
  registry.recordSupersedence(predecessor.id, successor.id, "stage-retry");

  expect(registry.drainDeadSupersededHeldDeliveries()).toEqual([]);
  expect(registry.snapshot().heldDeliveries[delivery.id]).toMatchObject({
    state: "held",
    text: "still owned",
    error: null,
  });
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup publishes per-host progress across the serial provider adoption loops", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-progress-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  addStructuredRestartConversation(registry, directory, {
    engine: "codex",
    sessionId: crypto.randomUUID(),
    status: "live",
    turn: "busy",
  });
  addStructuredRestartConversation(registry, directory, {
    engine: "claude",
    sessionId: crypto.randomUUID(),
    status: "live",
    turn: "busy",
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const progress: unknown[] = [];
  const capture = () => {
    progress.push(structuredStartupStatus({ LLV_STRUCTURED_HOSTS: "1" }));
  };
  try {
    await adoptStructuredHostsAtStartup({
      registry,
      client: runtimeJournalClient(journal),
      refreshTranscriptState: async () => undefined,
      adopt: async (received, _optionsFor, _env, shouldAdopt = () => true, processed) => {
        for (const entry of Object.values(received.snapshot().entries)) {
          if (entry.key.engine !== "codex" || !shouldAdopt(entry)) continue;
          processed?.(entry);
          capture();
        }
        return [];
      },
      adoptClaude: async (received, _optionsFor, _env, shouldAdopt = () => true, processed) => {
        for (const entry of Object.values(received.snapshot().entries)) {
          if (entry.key.engine !== "claude" || !shouldAdopt(entry)) continue;
          processed?.(entry);
          capture();
        }
        return [];
      },
    });

    expect(progress).toEqual([
      expect.objectContaining({
        state: "pending",
        phase: "adopting Codex hosts",
        completedHosts: 1,
        totalHosts: 2,
      }),
      expect.objectContaining({
        state: "pending",
        phase: "adopting Claude hosts",
        completedHosts: 2,
        totalHosts: 2,
      }),
    ]);
    expect(structuredStartupStatus({ LLV_STRUCTURED_HOSTS: "1" })).toMatchObject({
      phase: "recovering pending spawns",
      completedHosts: 2,
      totalHosts: 2,
    });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function claudeTerminalRecord() {
  return {
    type: "assistant",
    timestamp: "2026-07-15T10:00:00.000Z",
    message: { role: "assistant", content: [], stop_reason: "end_turn" },
  };
}

test("startup adoption boots one live unfinished host across terminal history", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-adoption-gate-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const liveSessionId = "11111111-1111-0111-0111-111111111111";
  addStructuredRestartConversation(registry, directory, {
    sessionId: liveSessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-live",
  });
  for (let index = 2; index <= 8; index += 1) {
    const digit = String(index);
    addStructuredRestartConversation(registry, directory, {
      sessionId: `${digit.repeat(8)}-${digit.repeat(4)}-0${digit.repeat(3)}-0${digit.repeat(3)}-${digit.repeat(12)}`,
      status: "live",
      turn: "terminal",
      activeTurnRef: `stale-turn-${digit}`,
    });
  }

  expect(await startupAdoptionAttempts(registry)).toEqual([`codex:${liveSessionId}`]);

  fs.rmSync(directory, { recursive: true, force: true });
});

test.each([
  [undefined, 72, false],
  [undefined, 1, true],
  ["2", 3, false],
  ["4", 3, true],
  ["invalid", 72, false],
] as const)("turn-claim adoption requires a recent real event (window %s, age %sh)", async (windowHours, ageHours, expected) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-turn-age-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const previous = process.env.LLV_HOST_ADOPTION_MAX_TURN_AGE_HOURS;
  if (windowHours === undefined) delete process.env.LLV_HOST_ADOPTION_MAX_TURN_AGE_HOURS;
  else process.env.LLV_HOST_ADOPTION_MAX_TURN_AGE_HOURS = windowHours;
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const sessionId = crypto.randomUUID();
    addStructuredRestartConversation(registry, directory, {
      engine: "claude", sessionId, status: "live", turn: "busy", activeTurnRef: "inherited-turn",
      transcriptRecords: [
        { type: "assistant", timestamp: new Date(Date.now() - ageHours * 3_600_000).toISOString(), message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } },
        { type: "mode", timestamp: new Date().toISOString(), mode: "default" },
        { type: "last-prompt", lastPrompt: "resume" },
      ],
    });
    expect(await startupAdoptionAttempts(registry)).toEqual(expected ? [`claude:${sessionId}`] : []);
    if (!expected) expect(log.mock.calls).toContainEqual([
      "[structured hosts] refusing stale turn-claim adoption",
      expect.objectContaining({ ageMs: expect.any(Number), maxAgeMs: expect.any(Number) }),
    ]);
  } finally {
    log.mockRestore();
    if (previous === undefined) delete process.env.LLV_HOST_ADOPTION_MAX_TURN_AGE_HOURS;
    else process.env.LLV_HOST_ADOPTION_MAX_TURN_AGE_HOURS = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["delivery", "operation", "handoff"] as const)("old turn with owed %s still qualifies for adoption", async (owed) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-old-owed-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  try {
    const sessionId = crypto.randomUUID();
    const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
      engine: "claude", sessionId, status: "live", turn: "busy", transcriptRecords: openTurnRecords("claude"),
    });
    if (owed === "delivery") registry.holdDelivery(conversation.id, "owed work", "old-held-work");
    if (owed === "handoff") {
      const entry = registry.readOnlySnapshot().entries[`claude:${sessionId}`]!;
      registry.upsert({ ...entry, pendingAction: "handoff" });
    }
    if (owed === "operation") {
      projectHostedRestart(journal, "claude", conversation.id, sessionId, directory, artifactPath, "running");
      const operation = journal.executeOperation({
        kind: "send", operationId: "old-pending-work", idempotencyKey: "old-pending-work", conversationId: conversation.id,
        text: "owed work", policy: "queue", turnId: null,
      });
      expect(operation.receipt.status).toBe("queued");
    }
    expect(await startupAdoptionAttempts(registry, runtimeJournalClient(journal))).toEqual([`claude:${sessionId}`]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/* #1501: the pipeline record outranks a row's unfinished-turn claim. A
   conversation whose stage attempt has settled is not re-hosted for that
   claim alone; work owed to it still is. */
test("startup adoption does not re-host a settled stage attempt on its unfinished-turn claim alone (#1501)", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-settled-stage-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const settledSessionId = "11111111-1111-0111-0111-111111111111";
  const drivenSessionId = "22222222-2222-0222-0222-222222222222";
  const owedSessionId = "33333333-3333-0333-0333-333333333333";
  const settled = addStructuredRestartConversation(registry, directory, { engine: "claude", sessionId: settledSessionId, status: "live", turn: "busy", activeTurnRef: "turn-settled" });
  addStructuredRestartConversation(registry, directory, { engine: "claude", sessionId: drivenSessionId, status: "live", turn: "busy", activeTurnRef: "turn-driven" });
  const owed = addStructuredRestartConversation(registry, directory, { engine: "claude", sessionId: owedSessionId, status: "live", turn: "busy", activeTurnRef: "turn-owed" });
  registry.holdDelivery(owed.conversation.id, "answer this when you are back", "owed-held-send", "text", [], null, { operationId: "owed-held-send-op", kind: "send", policy: "queue", turnId: null });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const attempts: string[] = [];

  await adoptStructuredHostsAtStartup({
    registry,
    client,
    pipelineEvidence: () => ({ settled: new Set([settled.conversation.id, owed.conversation.id]), deferred: new Set() }),
    adopt: async () => [],
    adoptClaude: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
      for (const entry of Object.values(received.snapshot().entries)) {
        if (entry.key.engine === "claude" && entry.structuredHost && shouldAdopt(entry)) attempts.push(entry.key.sessionId);
      }
      return [];
    },
  });

  expect(attempts.sort()).toEqual([drivenSessionId, owedSessionId].sort());
  /* The skipped settled row is demoted like any other row adoption refused. */
  expect(registry.readOnlySnapshot().entries[`claude:${settledSessionId}`]).toMatchObject({ status: "dead" });

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("unknown Codex durable state continues when the structured host retains an active turn", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-codex-unknown-active-turn-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "00000000-0000-0000-0000-000000000000";
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "unknown",
    activeTurnRef: "turn-retained-through-unknown-state",
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });

  await adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
    adoptClaude: async () => [],
  });

  expect(registry.conversation(conversation.id)?.turn.state).toBe("unknown");
  expect(ledger.writes).toEqual([expect.objectContaining({
    id: `recovery-continuation-${sessionId}-3`,
    text: "Continue the interrupted turn from the transcript.",
  })]);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("unknown Codex durable state continues from runtime-running evidence", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-codex-unknown-running-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "00000000-0000-0000-0000-000000000000";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "unknown",
    activeTurnRef: null,
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath, "running");
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });

  await adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
    adoptClaude: async () => [],
  });

  expect(ledger.writes).toEqual([expect.objectContaining({
    id: `recovery-continuation-${sessionId}-3`,
  })]);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("a live Codex row whose transcript cannot be read launches nothing and is told nothing", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-codex-corrupt-live-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "00000000-0000-0000-0000-000000000001";
  /* The live row the two cases above continue from, with one fact changed: the
     transcript ends on a record cut off mid-write, so the tail read is
     `uncertain` and this boot observes nothing about the turn. Everything still
     arguing for a continuation — the `busy` word, the retained active turn —
     was written by whoever touched the row last and says exactly the same thing
     for a turn that ended hours ago (#1281). */
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-retained-through-corrupt-tail",
    transcriptRecords: [
      { timestamp: "2026-07-15T05:59:00.000Z", payload: { type: "user_message" } },
      { timestamp: "2026-07-15T05:59:30.000Z", payload: { type: "function_call", call_id: "c1" } },
    ],
    transcriptSuffix: '\n{"timestamp":"2026-07-15T05:59:4',
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  const selected: string[] = [];

  try {
    await adoptStructuredHostsAtStartup({
      registry,
      client,
      /* The host is handed over whether or not the filter asked for it, so the
         second assertion is about the continuation itself rather than about
         there being nothing to send through. */
      adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
        const entry = received.snapshot().entries[`codex:${sessionId}`]!;
        if (shouldAdopt(entry)) selected.push(`codex:${sessionId}`);
        return [{ key: { engine: "codex", sessionId }, host: host as never }];
      },
      adoptClaude: async () => [],
      hostClaimed: () => true,
    });

    expect(selected).toEqual([]);
    expect(ledger.writes).toEqual([]);
    expect(journal.snapshot().recentOperations.filter((receipt) =>
      receipt.idempotencyKey.startsWith("recovery-continuation-"))).toEqual([]);
    /* The row keeps its turn word and its host metadata: unreadable evidence
       settles nothing in either direction. */
    expect(registry.conversation(conversation.id)?.turn.state).toBe("busy");
    expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
      status: "live",
      structuredHost: { activeTurnRef: "turn-retained-through-corrupt-tail" },
    });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a stale runtime-running projection cannot revive an idle registry host", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-stale-running-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "10000000-0000-0000-0000-000000000001";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "idle",
    turn: "busy",
    activeTurnRef: null,
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath, "running");

  expect(await startupAdoptionAttempts(registry, runtimeJournalClient(journal))).toEqual([]);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("viewer boot re-hosts the orchestrator seats whose own turn was severed and nudges each once", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-orchestrator-recovery-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const ledgers = new Map<string, ReturnType<typeof createFakeDeliveryLedger>>();
  const adoptionAttempts: string[] = [];

  const addSeat = (
    project: string,
    engine: "codex" | "claude",
    sessionId: string,
    status: "live" | "idle" | "dead",
    turn: "busy" | "terminal" = "terminal",
  ) => {
    const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status,
      turn,
      ...(turn === "busy" ? { transcriptRecords: openTurnRecords(engine), transcriptSuffix: "\n" } : {}),
    });
    if (status !== "dead") {
      const entry = registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]!;
      registry.upsert({
        ...entry,
        structuredHost: {
          ...entry.structuredHost!,
          process: { pid: engine === "codex" ? 2_000_000_001 : 2_000_000_002, startIdentity: `pre-restart-${sessionId}` },
        },
      });
    }
    const requestId = `seat_${project}`;
    beginOrchestratorSeatIntent({ project, mandate: "run the checkpoint loop", clientRequestId: requestId, mode: "existing" });
    completeOrchestratorSeatIntent({
      project,
      clientRequestId: requestId,
      conversationId: conversation.id,
      path: artifactPath,
    });
    return conversation;
  };

  const codexSessionId = "25300000-0000-0000-0000-000000000001";
  const claudeSessionId = "25300000-0000-0000-0000-000000000002";
  const deadSeatSessionId = "25300000-0000-0000-0000-000000000003";
  const ordinarySessionId = "25300000-0000-0000-0000-000000000004";
  const idleSeatSessionId = "25300000-0000-0000-0000-000000000007";
  const { codexSeat, claudeSeat, deadSeat, idleSeat, durableSeats } = (() => {
    const isolatedEnvironment = {
      HOME: path.join(directory, "home"),
      XDG_CONFIG_HOME: path.join(directory, "config"),
      LLV_STATE_DIR: path.join(directory, "state"),
      TMPDIR: path.join(directory, "tmp"),
    };
    const previousEnvironment = Object.fromEntries(
      Object.keys(isolatedEnvironment).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, isolatedEnvironment);
    for (const value of Object.values(isolatedEnvironment)) fs.mkdirSync(value, { recursive: true });
    try {
      const codexSeat = addSeat("seat-codex", "codex", codexSessionId, "idle", "busy");
      const claudeSeat = addSeat("seat-claude", "claude", claudeSessionId, "live", "busy");
      const deadSeat = addSeat("seat-dead", "codex", deadSeatSessionId, "dead");
      /* Nothing was in flight here when the restart severed the host, so there
         is no turn to resume: this seat must get no message and no process
         (#1276), whatever its registry row happens to say. */
      const idleSeat = addSeat("seat-idle", "codex", idleSeatSessionId, "live", "terminal");
      return { codexSeat, claudeSeat, deadSeat, idleSeat, durableSeats: activeOrchestratorSeats() };
    } finally {
      for (const [key, value] of Object.entries(previousEnvironment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  })();
  addStructuredRestartConversation(registry, directory, {
    engine: "claude",
    sessionId: ordinarySessionId,
    status: "idle",
    turn: "terminal",
  });

  const adopt = async (
    engine: "codex" | "claude",
    received: AgentRegistry,
    shouldAdopt: StructuredHostAdoptionFilter,
  ) => Object.values(received.readOnlySnapshot().entries).flatMap((entry) => {
    if (entry.key.engine !== engine || !entry.structuredHost || !shouldAdopt(entry)) return [];
    const keyId = `${engine}:${entry.key.sessionId}`;
    adoptionAttempts.push(keyId);
    const processIdentity = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
    const claimed = received.claimStructuredHost(entry.key, processIdentity, { allowUnhosted: true });
    if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error(`seat host claim was unavailable: ${keyId}`);
    const persisted = received.setStructuredHostClaimed(entry.key, {
      ...claimed.structuredHost,
      endpoint: `fake:recovered-${keyId}`,
      process: processIdentity,
    }, "idle", claimed.claimOwner, claimed.claimEpoch);
    if (!persisted) throw new Error(`seat host claim was lost: ${keyId}`);
    const ledger = createFakeDeliveryLedger();
    ledgers.set(keyId, ledger);
    const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
    return [{ key: entry.key, host: host as never }];
  });

  try {
    const dependencies: StructuredStartupDependencies = {
      registry,
      client,
      orchestratorSeats: () => durableSeats,
      adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) =>
        adopt("codex", received, shouldAdopt) as never,
      adoptClaude: async (received, _optionsFor, _env, shouldAdopt = () => true) =>
        adopt("claude", received, shouldAdopt) as never,
    };

    expect(durableSeats.map((seat) => seat.conversationId)).toEqual([
      codexSeat.id,
      claudeSeat.id,
      deadSeat.id,
      idleSeat.id,
    ]);
    await adoptStructuredHostsAtStartup(dependencies);
    expect(adoptionAttempts).toEqual([`codex:${codexSessionId}`, `claude:${claudeSessionId}`]);
    await waitFor(() => [...ledgers.values()].reduce((total, ledger) => total + ledger.writes.length, 0) >= 2, 500);
    expect(journal.snapshot().sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ conversationId: codexSeat.id, host: "hosted" }),
      expect.objectContaining({ conversationId: claudeSeat.id, host: "hosted" }),
    ]));
    expect(registry.readOnlySnapshot().entries).toMatchObject({
      [`codex:${codexSessionId}`]: { status: "idle", structuredHost: { process: { pid: process.pid } } },
      [`claude:${claudeSessionId}`]: { status: "idle", structuredHost: { process: { pid: process.pid } } },
    });

    const writes = [...ledgers.values()].flatMap((ledger) => ledger.writes);
    expect(writes).toHaveLength(2);
    expect(writes.map((entry) => entry.text)).toEqual([
      expect.stringContaining("Viewer restarted"),
      expect.stringContaining("Viewer restarted"),
    ]);
    expect(new Set(writes.map((entry) => entry.id)).size).toBe(2);
    const recoveredSessions = journal.snapshot().sessions.filter((session) =>
      session.conversationId === codexSeat.id || session.conversationId === claudeSeat.id);
    for (const session of recoveredSessions) {
      const receipt = session.recentReceipts.find((candidate) =>
        candidate.idempotencyKey.startsWith("interruption-continuation-"));
      expect(receipt).toBeDefined();
      const conversation = registry.conversation(session.conversationId as `conversation_${string}`)!;
      const replay = await enqueueStructuredMessage({
        path: conversation.generations.at(-1)!.path,
        conversationId: session.conversationId,
        clientMessageId: receipt!.idempotencyKey,
        /* Both notices can share the entire preview. Replay the exact operation. */
        text: writes.find(entry => entry.id === receipt!.operationId)?.text ?? "",
        images: [],
      }, {
        enabled: () => true,
        client: () => client,
        registry: () => registry,
      });
      expect(replay).toMatchObject({ ok: true, outcome: "delivered" });
    }
    expect([...ledgers.values()].flatMap((ledger) => ledger.writes)).toHaveLength(2);
    expect(adoptionAttempts).not.toContain(`codex:${deadSeatSessionId}`);
    expect(adoptionAttempts).not.toContain(`claude:${ordinarySessionId}`);
    expect(adoptionAttempts).not.toContain(`codex:${idleSeatSessionId}`);
    expect(journal.snapshot().sessions.filter((session) => session.conversationId === idleSeat.id))
      .toEqual([]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an adopted host the delivery controller never claimed fails the pass instead of being left stranded", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-unclaimed-host-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const sessionId = "25300000-0000-0000-0000-000000000041";
  addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "restart-interrupted-turn",
  });
  const key = { engine: "codex" as const, sessionId };
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  let adoptions = 0;
  let claimed = false;
  const dependencies: StructuredStartupDependencies = {
    registry,
    client,
    refreshTranscriptState: async () => {},
    hostClaimed: () => claimed,
    adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
      const entry = received.readOnlySnapshot().entries[`codex:${sessionId}`]!;
      if (adoptions > 0 || !shouldAdopt(entry)) return [];
      adoptions += 1;
      return [{ key, host: host as never }];
    },
    adoptClaude: async () => [],
  };

  try {
    /* Silence here is what left a host in `epoll_wait` for half an hour: the
       process is up, nothing can write a turn into it, and the pass reports
       success. */
    await expect(adoptStructuredHostsAtStartup(dependencies)).rejects.toThrow(
      `structured delivery controller did not claim 1 adopted host(s): codex:${sessionId}`,
    );
    expect(adoptions).toBe(1);

    /* The host stays in the retry set, so the next pass makes the publication
       good rather than starting a second process over the same session. */
    claimed = true;
    expect(await adoptStructuredHostsAtStartup(dependencies)).toMatchObject([{ key }]);
    expect(adoptions).toBe(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the surviving restart nudge names the turn that was severed", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-orchestrator-named-turn-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const sessionId = "25300000-0000-0000-0000-000000000031";
  const severedAt = "2026-08-29T03:24:05.000Z";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    engine: "claude",
    sessionId,
    status: "live",
    turn: "busy",
    transcriptRecords: [
      { type: "assistant", timestamp: "2026-08-29T03:24:00.000Z", message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } },
      { type: "user", timestamp: severedAt, message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } },
    ],
    transcriptSuffix: "\n",
  });
  const originalEntry = registry.readOnlySnapshot().entries[`claude:${sessionId}`]!;
  registry.upsert({
    ...originalEntry,
    structuredHost: {
      ...originalEntry.structuredHost!,
      process: { pid: 2_000_000_031, startIdentity: "pre-restart-seat" },
    },
  });
  const seat = activeSeat("seat-named-turn", 31, conversation.id, artifactPath);
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });

  try {
    await adoptStructuredHostsAtStartup({
      registry,
      client,
      orchestratorSeats: () => [seat],
      refreshTranscriptState: async () => {},
      adopt: async () => [],
      adoptClaude: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
        const entry = received.readOnlySnapshot().entries[`claude:${sessionId}`]!;
        if (!shouldAdopt(entry)) return [];
        const processIdentity = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
        const claimed = received.claimStructuredHost(entry.key, processIdentity, { allowUnhosted: true });
        if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("seat host claim was unavailable");
        const persisted = received.setStructuredHostClaimed(entry.key, {
          ...claimed.structuredHost,
          endpoint: "fake:named-turn-seat",
          process: processIdentity,
        }, "idle", claimed.claimOwner, claimed.claimEpoch);
        if (!persisted) throw new Error("seat host claim was lost");
        return [{ key: entry.key, host: host as never }];
      },
    });

    await waitFor(() => ledger.writes.length === 1, 500);
    const [message] = ledger.writes;
    expect(message?.text).toContain("severed your structured host mid-turn");
    /* The turn it is talking about, named by the evidence that identifies it. */
    expect(message?.text).toContain("tool-result");
    expect(message?.text).toContain(severedAt);
    /* #1276: the Viewer owns the clock now, so the seat is no longer asked to
       arm a schedule it has no lever for. */
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a seat whose host is still working through a long step is left alone at boot", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-orchestrator-working-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const sessionId = "25300000-0000-0000-0000-000000000032";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    transcriptRecords: [{ payload: { type: "function_call", call_id: "c1" }, timestamp: new Date(Date.now() - 10 * 60_000).toISOString() }],
    transcriptSuffix: "\n",
  });
  const originalEntry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  /* This process stands in for a host that is still running: it exists, and the
     transcript was written after it launched — a ten-minute tool call still in
     flight. */
  registry.upsert({
    ...originalEntry,
    structuredHost: {
      ...originalEntry.structuredHost!,
      process: { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) },
    },
  });
  const seat = activeSeat("seat-working", 32, conversation.id, artifactPath);
  const ledger = createFakeDeliveryLedger();

  try {
    await adoptStructuredHostsAtStartup({
      registry,
      client,
      orchestratorSeats: () => [seat],
      refreshTranscriptState: async () => {},
      adopt: async () => [],
      adoptClaude: async () => [],
    });

    expect(ledger.writes).toEqual([]);
    expect(journal.snapshot().sessions.flatMap((session) => session.recentReceipts)
      .filter((receipt) => receipt.idempotencyKey.startsWith("interruption-continuation-"))).toEqual([]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an incumbent state write cannot acknowledge its own release hand-off", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-handoff-fence-"));
  const liveIdentities = new Set(["viewer:101", "engine:102", "viewer:103", "engine:104"]);
  const registry = new AgentRegistry(
    path.join(directory, "agent-registry.json"),
    (identity) => identity.startIdentity !== null && liveIdentities.has(identity.startIdentity),
    undefined,
    { sqliteMode: "off" },
  );
  const sessionId = "25300000-0000-0000-0000-000000000038";
  const key = { engine: "codex", sessionId } as const;
  const incumbentViewer = { pid: 101, startIdentity: "viewer:101" };
  const incumbentEngine = { pid: 102, startIdentity: "engine:102" };
  const candidateViewer = { pid: 103, startIdentity: "viewer:103" };
  const replacementEngine = { pid: 104, startIdentity: "engine:104" };

  try {
    addStructuredRestartConversation(registry, directory, {
      sessionId,
      status: "live",
      turn: "busy",
      transcriptRecords: openTurnRecords("codex"),
      transcriptSuffix: "\n",
    });
    const claimed = registry.claimStructuredHost(key, incumbentViewer, { allowUnhosted: true });
    if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("incumbent claim was unavailable");
    expect(registry.setStructuredHostClaimed(key, {
      ...claimed.structuredHost,
      process: incumbentEngine,
    }, "live", claimed.claimOwner, claimed.claimEpoch)).not.toBeNull();
    expect(registry.markStructuredHostHandoff(key, incumbentEngine)).toBe(true);

    const delayedIncumbentWrite = registry.setStructuredHostClaimed(key, {
      ...claimed.structuredHost,
      process: incumbentEngine,
      eventCursor: claimed.structuredHost.eventCursor + 1,
    }, "live", claimed.claimOwner, claimed.claimEpoch);

    expect(delayedIncumbentWrite?.pendingAction).toBe("handoff");
    expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]!.pendingAction).toBe("handoff");

    const released = registry.setStructuredHostClaimed(key, {
      ...delayedIncumbentWrite!.structuredHost!,
      endpoint: "stdio:released",
      process: null,
    }, "unhosted", claimed.claimOwner, claimed.claimEpoch, true);
    expect(released).toMatchObject({ pendingAction: "handoff", claimOwner: null });
    const replacementClaim = registry.claimStructuredHost(key, candidateViewer, { allowUnhosted: true });
    if (!replacementClaim?.structuredHost || !replacementClaim.claimOwner) {
      throw new Error("replacement claim was unavailable");
    }
    const replacement = registry.setStructuredHostClaimed(key, {
      ...replacementClaim.structuredHost,
      endpoint: "stdio:replacement",
      process: replacementEngine,
    }, "idle", replacementClaim.claimOwner, replacementClaim.claimEpoch);
    expect(replacement).toMatchObject({ pendingAction: null, structuredHost: { process: replacementEngine } });
    expect(replacement?.structuredHost?.releaseHandoffClaimEpoch).toBeUndefined();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["codex", "claude"] as const)(
  "legacy target-first demotion strands the distinct incumbent %s engine at the Viewer exit boundary",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-legacy-handover-"));
    const registryPath = path.join(directory, "agent-registry.json");
    const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeJournalClient(journal);
    const targetPath = path.join(directory, "viewer-target");
    const demotionGate = path.join(directory, "allow-incumbent-demotion");
    const readyPath = path.join(directory, "incumbent-ready.json");
    fs.writeFileSync(targetPath, "incumbent");
    const sessionId = engine === "codex"
      ? "25300000-0000-0000-0000-000000000036"
      : "25300000-0000-0000-0000-000000000037";
    addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      transcriptRecords: recentTurnRecords(engine),
      transcriptSuffix: "\n",
    });
    const incumbent = Bun.spawn({
      cmd: [process.execPath, path.join(import.meta.dir, "fixtures", "releaseHandoverIncumbent.ts")],
      cwd: process.cwd(),
      env: {
        ...process.env,
        LLV_HANDOVER_REGISTRY: registryPath,
        LLV_HANDOVER_JOURNAL: path.join(directory, "incumbent-runtime.sqlite"),
        LLV_HANDOVER_TARGET: targetPath,
        LLV_HANDOVER_DEMOTION_GATE: demotionGate,
        LLV_HANDOVER_READY: readyPath,
        LLV_HANDOVER_SKIP_HOST_RELEASE: "1",
        LLV_HANDOVER_ENGINE: engine,
        LLV_HANDOVER_SESSION_ID: sessionId,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let engineIdentity: { pid: number; startIdentity: string | null } | null = null;

    try {
      await waitFor(() => fs.existsSync(readyPath), 5_000);
      const identities = JSON.parse(fs.readFileSync(readyPath, "utf8")) as {
        viewer: { pid: number; startIdentity: string | null };
        engine: { pid: number; startIdentity: string | null };
      };
      engineIdentity = identities.engine;
      expect(new Set([process.pid, identities.viewer.pid, identities.engine.pid]).size).toBe(3);

      fs.writeFileSync(targetPath, "candidate");
      let activations = 0;
      await expect(activateViewerRuntimeWhenCurrent(async () => {
        activations += 1;
        await adoptStructuredHostsAtStartup({
          registry,
          client,
          orchestratorSeats: () => [],
          refreshTranscriptState: async () => {},
          schedule: () => ({ unref() {} }),
          resolveCodexOwner: () => null,
          resolveClaudeOwner: () => null,
          ...(engine === "codex" ? { adoptClaude: async () => [] } : { adopt: async () => [] }),
        });
      }, () => fs.readFileSync(targetPath, "utf8").trim() === "candidate", {
        schedule: () => ({ unref() {} }),
      })).resolves.toBeUndefined();
      expect(activations).toBe(1);
      expect(procBackend.pidAlive(identities.engine.pid)).toBe(true);

      fs.writeFileSync(demotionGate, "1");
      expect(await incumbent.exited).toBe(0);
      expect(procBackend.pidAlive(identities.viewer.pid)).toBe(false);
      expect(procBackend.pidAlive(identities.engine.pid)).toBe(true);
      expect(registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]).toMatchObject({
        status: "live",
        structuredHost: { process: identities.engine },
      });
    } finally {
      await bindStructuredDeliveryQueue([], { registry, client: null });
      if (procBackend.pidAlive(incumbent.pid)) incumbent.kill("SIGKILL");
      await incumbent.exited;
      if (engineIdentity
        && engineIdentity.startIdentity !== null
        && procBackend.processIdentity(engineIdentity.pid) === engineIdentity.startIdentity) {
        try { process.kill(engineIdentity.pid, "SIGKILL"); } catch { /* fixture process already exited */ }
        await waitFor(() => !procBackend.pidAlive(engineIdentity!.pid), 5_000);
      }
      journal.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.each(["codex", "claude"] as const)(
  "a target-first hand-over releases the incumbent %s engine before one bounded adoption retry",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-incumbent-claim-"));
    const registryPath = path.join(directory, "agent-registry.json");
    const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeJournalClient(journal);
    const targetPath = path.join(directory, "viewer-target");
    const demotionGate = path.join(directory, "allow-incumbent-demotion");
    const readyPath = path.join(directory, "incumbent-ready.json");
    fs.writeFileSync(targetPath, "incumbent");
    const sessionId = engine === "codex"
      ? "25300000-0000-0000-0000-000000000034"
      : "25300000-0000-0000-0000-000000000035";
    const { conversation } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      transcriptRecords: recentTurnRecords(engine),
      transcriptSuffix: "\n",
    });
    registry.rememberMembership(conversation.id, {
      kind: "pipeline",
      containerId: "pipeline_handoff",
      role: "builder",
      slot: "build:1",
      stageId: "build",
      stageOrder: 0,
      round: 1,
      parentConversationId: null,
    });
    const incumbent = Bun.spawn({
      cmd: [process.execPath, path.join(import.meta.dir, "fixtures", "releaseHandoverIncumbent.ts")],
      cwd: process.cwd(),
      env: {
        ...process.env,
        LLV_HANDOVER_REGISTRY: registryPath,
        LLV_HANDOVER_JOURNAL: path.join(directory, "incumbent-runtime.sqlite"),
        LLV_HANDOVER_TARGET: targetPath,
        LLV_HANDOVER_DEMOTION_GATE: demotionGate,
        LLV_HANDOVER_READY: readyPath,
        LLV_HANDOVER_ENGINE: engine,
        LLV_HANDOVER_SESSION_ID: sessionId,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const replacements: Array<ReturnType<typeof Bun.spawn>> = [];
    const replacementLedger = createFakeDeliveryLedger();
    let replacementAttempts = 0;
    const adoptReplacement = async () => {
      replacementAttempts += 1;
      const replacement = Bun.spawn({ cmd: ["/usr/bin/sleep", "60"], stdout: "ignore", stderr: "ignore" });
      replacements.push(replacement);
      const state = {
        status: "idle" as const,
        sessionKey: sessionId,
        endpoint: `stdio:${replacement.pid}`,
        pid: replacement.pid,
        processStartIdentity: procBackend.processIdentity(replacement.pid),
        eventCursor: 0,
        protocolVersion: "handover-replacement",
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
        account: null,
      };
      let released = false;
      return Object.assign(new FakeEngineHost(replacementLedger, state), {
        setWriterFence: () => {},
        onStateChange: (listener: (value: typeof state) => void) => {
          listener(state);
          return () => {};
        },
        release: async () => {
          if (released) return;
          released = true;
          replacement.kill("SIGTERM");
          await replacement.exited;
        },
      });
    };
    const adoptCodexReplacement: NonNullable<StructuredStartupDependencies["adopt"]> = (
      received,
      optionsFor,
      env,
      shouldAdopt,
      processed,
    ) => adoptCodexRegistryHosts(
      received,
      optionsFor,
      env,
      shouldAdopt,
      processed,
      { adoptHost: adoptReplacement as never },
    );
    const adoptClaudeReplacement: NonNullable<StructuredStartupDependencies["adoptClaude"]> = (
      received,
      optionsFor,
      env,
      shouldAdopt,
      processed,
    ) => adoptClaudeRegistryHosts(
      received,
      optionsFor,
      env,
      shouldAdopt,
      processed,
      { adoptHost: adoptReplacement as never },
    );
    const dependencies: StructuredStartupDependencies = {
      registry,
      client,
      orchestratorSeats: () => [],
      refreshTranscriptState: async () => {},
      resolveCodexOwner: () => null,
      resolveClaudeOwner: () => null,
      ...(engine === "codex" ? { adoptClaude: async () => [] } : { adopt: async () => [] }),
    };
    const scheduledRetries: Array<() => void> = [];
    const scheduledRetryDelays: number[] = [];
    const startupLogs: unknown[][] = [];
    let restoreClock = () => {};
    let engineIdentity: { pid: number; startIdentity: string | null } | null = null;
    dependencies.schedule = (callback, delayMs) => {
      scheduledRetries.push(callback); scheduledRetryDelays.push(delayMs);
      return { unref() {} };
    };

    try {
      await waitFor(() => fs.existsSync(readyPath), 5_000);
      const identities = JSON.parse(fs.readFileSync(readyPath, "utf8")) as {
        viewer: { pid: number; startIdentity: string | null };
        engine: { pid: number; startIdentity: string | null };
      };
      engineIdentity = identities.engine;
      expect(new Set([process.pid, identities.viewer.pid, identities.engine.pid]).size).toBe(3);
      expect(procBackend.processIdentity(identities.viewer.pid)).toBe(identities.viewer.startIdentity);
      expect(procBackend.processIdentity(identities.engine.pid)).toBe(identities.engine.startIdentity);
      expect(registry.markStructuredHostHandoff({ engine, sessionId }, {
        pid: identities.engine.pid,
        startIdentity: `${identities.engine.startIdentity}:replacement`,
      })).toBe(false);
      expect(registry.markStructuredHostHandoff({ engine, sessionId }, {
        pid: identities.engine.pid + 1,
        startIdentity: identities.engine.startIdentity,
      })).toBe(false);
      expect(registry.markStructuredHostHandoff({ engine, sessionId }, {
        pid: identities.engine.pid,
        startIdentity: null,
      })).toBe(false);
      expect(registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]!.pendingAction).toBeNull();

      /* The durable target changes before the incumbent observes demotion.
         This is the production interleaving: candidate activation reaches the
         real adopter while both the incumbent Viewer and its detached engine
         child are still alive. The engine guard refuses before the distinct
         writer claim is considered. */
      fs.writeFileSync(targetPath, "candidate");
      let activations = 0;
      await activateViewerRuntimeWhenCurrent(async () => {
        activations += 1;
        await runStructuredHostStartup(
          () => adoptStructuredHostsAtStartup(dependencies),
          (...args) => { startupLogs.push(args); },
          {
            initialRetryMs: 100,
            jitterRatio: 0,
            schedule: (callback, delayMs) => {
              scheduledRetries.push(callback);
              scheduledRetryDelays.push(delayMs);
              return { unref() {} };
            },
          },
        );
      }, () => fs.readFileSync(targetPath, "utf8").trim() === "candidate", {
        schedule: () => ({ unref() {} }),
      });
      expect(activations).toBe(1);
      expect(didStructuredHostStartupFail()).toBe(false);
      expect(scheduledRetries).toHaveLength(1);
      expect(scheduledRetryDelays).toEqual([1000]);
      expect(replacementAttempts).toBe(0);
      expect(startupLogs).toEqual([["[structured hosts] startup adoption recovered", { attempts: 1 }]]);
      const refused = registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]!;
      expect(refused.structuredHost?.process).toEqual(identities.engine);
      expect(refused.claimOwner).toBe(`structured-host:${JSON.stringify(identities.viewer)}`);
      expect(procBackend.pidAlive(identities.engine.pid)).toBe(true);

      if (engine === "claude") {
        projectHostedRestart(journal, engine, conversation.id, sessionId, directory,
          registry.hostEntry({ engine, sessionId })!.artifactPath, "running");
        registry.holdDelivery(conversation.id, "continue after handover", "handover-pending", "text", [], null,
          { operationId: "handover-pending", kind: "send", policy: "queue" });
        expect(journal.executeOperation({ kind: "send", operationId: "handover-pending", idempotencyKey: "handover-pending",
          conversationId: conversation.id, text: "continue after handover", policy: "queue" }).receipt.status).toBe("queued");
      }
      fs.writeFileSync(demotionGate, "1");
      expect(await incumbent.exited).toBe(0);
      expect(fs.existsSync(path.join(directory, "incumbent-checkpointed"))).toBe(true);
      expect(procBackend.pidAlive(identities.viewer.pid)).toBe(false);
      expect(procBackend.pidAlive(identities.engine.pid)).toBe(false);
      expect(registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]).toMatchObject({
        status: "unhosted",
        claimOwner: null,
        structuredHost: { endpoint: "stdio:released", process: null },
      });

      /* Boot is ready while the incumbent owns this row. Its isolated timer
         retries after the hand-over, using the production claim checks. */
      if (engine === "codex") dependencies.adopt = adoptCodexReplacement;
      else dependencies.adoptClaude = adoptClaudeReplacement;
      const retry = scheduledRetries.shift();
      if (!retry) throw new Error("structured startup retry was not scheduled");
      const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
      restoreClock = () => clock.mockRestore();
      retry();
      await waitFor(() => hasStructuredDeliveryHost({ engine, sessionId }) && replacementAttempts === 1, 1000);
      await adoptStructuredHostsAtStartup(dependencies);
      restoreClock();

      expect(scheduledRetries).toEqual([]);
      expect(replacementAttempts).toBe(1);
      expect(replacements).toHaveLength(1);
      expect(hasStructuredDeliveryHost({ engine, sessionId })).toBe(true);
      if (engine === "claude") {
        await waitFor(() => replacementLedger.writes.length > 0, 1000);
        expect(replacementLedger.writes.map(write => write.text)).toEqual(["continue after handover"]);
      }
      expect(structuredStartupHosts().filter(
        ({ key }) => key.engine === engine && key.sessionId === sessionId,
      )).toHaveLength(1);
      expect(registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]).toMatchObject({
        status: "idle",
        structuredHost: { process: { pid: replacements[0]!.pid } },
      });
    } finally {
      restoreClock();
      await releaseStructuredDeliveryHost({ engine, sessionId });
      await bindStructuredDeliveryQueue([], { registry, client: null });
      if (procBackend.pidAlive(incumbent.pid)) incumbent.kill("SIGKILL");
      await incumbent.exited;
      if (engineIdentity
        && engineIdentity.startIdentity !== null
        && procBackend.processIdentity(engineIdentity.pid) === engineIdentity.startIdentity) {
        try { process.kill(engineIdentity.pid, "SIGKILL"); } catch { /* fixture process already exited */ }
        await waitFor(() => !procBackend.pidAlive(engineIdentity!.pid), 5_000);
      }
      for (const replacement of replacements) {
        if (procBackend.pidAlive(replacement.pid)) replacement.kill("SIGKILL");
        await replacement.exited;
      }
      journal.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.each(["codex", "claude"] as const)(
  "an eligible %s row with pending work and no live engine process completes the pass for on-demand hosting (#1364)",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-abandoned-row-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeJournalClient(journal);
    const sessionId = engine === "codex"
      ? "25300000-0000-0000-0000-000000000044"
      : "25300000-0000-0000-0000-000000000045";
    const { conversation } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "dead",
      turn: "terminal",
    });
    const stored = registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]!;
    /* The production shape this guards: a session long dead, its endpoint
       released, a held delivery keeping it adoption-eligible forever, and a
       writer claim adoption cannot take. The claim owner here is this test
       process, so the real adopter's claim is refused without launching
       anything — the row ends the pass unresolved with no process to wait
       for. Before the fix this failed the pass and startup replayed it every
       minute without end. */
    registry.upsert({
      key: stored.key,
      artifactPath: stored.artifactPath,
      cwd: stored.cwd,
      accountId: stored.accountId,
      launchProfile: stored.launchProfile,
      status: "dead",
      host: stored.host,
      structuredHost: {
        ...stored.structuredHost!,
        endpoint: "stdio:released",
        process: null,
      },
      claimEpoch: stored.claimEpoch,
      claimOwner: `structured-host:${JSON.stringify({
        pid: process.pid,
        startIdentity: procBackend.processIdentity(process.pid),
      })}`,
      pendingAction: stored.pendingAction,
    });
    const delivery = registry.holdDelivery(conversation.id, "deliver once something can host this again", "abandoned-row-pending");
    const dependencies: StructuredStartupDependencies = {
      registry,
      client,
      orchestratorSeats: () => [],
      refreshTranscriptState: async () => {},
      resolveCodexOwner: () => null,
      resolveClaudeOwner: () => null,
      ...(engine === "codex" ? { adoptClaude: async () => [] } : { adopt: async () => [] }),
    };

    try {
      await adoptStructuredHostsAtStartup(dependencies);
      expect(registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]).toMatchObject({
        structuredHost: { endpoint: "stdio:released", process: null },
      });
      expect(registry.pendingDeliveries(conversation.id).map((item) => item.id)).toContain(delivery.id);
    } finally {
      await bindStructuredDeliveryQueue([], { registry, client: null });
      journal.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("a seat whose row reads busy is owed no nudge when its transcript cannot be read", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-orchestrator-unreadable-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const sessionId = "25300000-0000-0000-0000-000000000033";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "idle",
    turn: "busy",
    /* A record cut off mid-object: the tail read is `uncertain`, so there is no
       last event, no kind and no turn to be had from the transcript. */
    transcriptRecords: [],
    transcriptSuffix: '{"payload":{"type":"function_call","call_id":"c',
  });
  const originalEntry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({
    ...originalEntry,
    structuredHost: {
      ...originalEntry.structuredHost!,
      process: { pid: 2_000_000_033, startIdentity: "pre-restart-seat" },
    },
  });
  const seat = activeSeat("seat-unreadable", 33, conversation.id, artifactPath);
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  /* An idle row is adopted only because a severed seat is owed a host, so a
     launch here means a recovery target was produced. */
  let launches = 0;

  try {
    await adoptStructuredHostsAtStartup({
      registry,
      client,
      orchestratorSeats: () => [seat],
      refreshTranscriptState: async () => {},
      adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
        const entry = received.readOnlySnapshot().entries[`codex:${sessionId}`]!;
        if (!shouldAdopt(entry)) return [];
        launches += 1;
        const processIdentity = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
        const claimed = received.claimStructuredHost(entry.key, processIdentity, { allowUnhosted: true });
        if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("seat host claim was unavailable");
        const persisted = received.setStructuredHostClaimed(entry.key, {
          ...claimed.structuredHost,
          endpoint: "fake:unreadable-seat",
          process: processIdentity,
        }, "idle", claimed.claimOwner, claimed.claimEpoch);
        if (!persisted) throw new Error("seat host claim was lost");
        return [{ key: entry.key, host: host as never }];
      },
      adoptClaude: async () => [],
    });

    /* The row says a turn is in flight and the process that owned it is gone.
       That word is not evidence of a turn (#1281), and a nudge is a paid turn:
       nothing here knows what to tell this seat to resume, so no host is started
       for it and no message is sent. `busy` is the only word that discriminates
       here — a stale `terminal` settled the turn before this change too, and a
       settled turn was never owed a nudge. */
    expect(launches).toBe(0);
    expect(ledger.writes).toEqual([]);
    expect(registry.pendingDeliveries(conversation.id).filter((delivery) =>
      delivery.clientMessageId?.startsWith("interruption-continuation-") === true)).toHaveLength(0);
    expect(journal.snapshot().recentOperations.filter((receipt) =>
      receipt.idempotencyKey.startsWith("interruption-continuation-"))).toEqual([]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("viewer boot launches no host it cannot hand to a delivery controller, and adopts one once it can (#1282)", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-unclaimable-adoption-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const sessionId = "25300000-0000-0000-0000-000000000005";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "idle",
    turn: "busy",
    transcriptRecords: openTurnRecords("codex"),
    transcriptSuffix: "\n",
  });
  const originalEntry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({
    ...originalEntry,
    structuredHost: {
      ...originalEntry.structuredHost!,
      process: { pid: 2_000_000_005, startIdentity: "pre-restart-seat" },
    },
  });
  const seat = activeSeat("seat-held-recovery", 5, conversation.id, artifactPath);
  const key = { engine: "codex" as const, sessionId };
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  let launches = 0;
  const adopt: StructuredStartupDependencies["adopt"] = async (received, _optionsFor, _env, shouldAdopt = () => true) => {
    const entry = received.readOnlySnapshot().entries[`codex:${sessionId}`]!;
    if (!shouldAdopt(entry)) return [];
    /* Standing in for starting the CLI: what must not happen while nothing can
       claim the result. */
    launches += 1;
    const processIdentity = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
    const claimed = received.claimStructuredHost(entry.key, processIdentity, { allowUnhosted: true });
    if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("seat host claim was unavailable");
    const persisted = received.setStructuredHostClaimed(entry.key, {
      ...claimed.structuredHost,
      endpoint: "fake:held-recovery-seat",
      process: processIdentity,
    }, "idle", claimed.claimOwner, claimed.claimEpoch);
    if (!persisted) throw new Error("seat host claim was lost");
    return [{ key, host: host as never }];
  };

  try {
    /* A pass with no runtime client has no publication to claim what it starts,
       and the claim assertion that would have caught an unclaimed host is behind
       the same condition — so the pass defers instead of adopting. */
    await expect(adoptStructuredHostsAtStartup({
      registry,
      client: null,
      orchestratorSeats: () => [seat],
      refreshTranscriptState: async () => {},
      adopt,
      adoptClaude: async () => [],
    })).rejects.toThrow("structured delivery controller is unavailable");

    expect(launches).toBe(0);
    expect(hasStructuredDeliveryHost(key)).toBe(false);
    expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]).toMatchObject({
      claimOwner: null,
      structuredHost: { endpoint: "stdio:retained", process: { pid: 2_000_000_005 } },
    });
    /* Nothing is owed a message either: the nudge belongs to a seat this boot
       actually re-hosted. */
    expect(registry.pendingDeliveries(conversation.id).filter((delivery) =>
      delivery.clientMessageId?.startsWith("interruption-continuation-") === true)).toHaveLength(0);
    expect(ledger.writes).toEqual([]);

    /* The retry the startup loop runs once a client exists: one launch, claimed
       by the controller, and the severed seat's single nudge. */
    const adopted = await adoptStructuredHostsAtStartup({
      registry,
      client,
      orchestratorSeats: () => [seat],
      refreshTranscriptState: async () => {},
      adopt,
      adoptClaude: async () => [],
    });

    expect(launches).toBe(1);
    expect(adopted).toMatchObject([{ key, host }]);
    expect(hasStructuredDeliveryHost(key)).toBe(true);
    await waitFor(() => ledger.writes.length === 1, 500);
    expect(ledger.writes).toEqual([expect.objectContaining({
      text: expect.stringContaining("Viewer restarted"),
    })]);
    expect(journal.snapshot().recentOperations.filter((receipt) =>
      receipt.idempotencyKey.startsWith("interruption-continuation-"))).toHaveLength(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("startup retry admits one orchestrator recovery nudge after the first runtime admission fails", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-orchestrator-recovery-retry-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const baseClient = runtimeJournalClient(journal);
  const sessionId = "25300000-0000-0000-0000-000000000006";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "idle",
    turn: "busy",
    transcriptRecords: openTurnRecords("codex"),
    transcriptSuffix: "\n",
  });
  const originalEntry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({
    ...originalEntry,
    structuredHost: {
      ...originalEntry.structuredHost!,
      process: { pid: 2_000_000_006, startIdentity: "pre-restart-seat" },
    },
  });
  const seat = activeSeat("seat-recovery-retry", 6, conversation.id, artifactPath);
  const key = { engine: "codex" as const, sessionId };
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  const recoveryAdmissionKeys: string[] = [];
  const recoveryOperationIds: string[] = [];
  const client = {
    ...baseClient,
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (command.kind === "send" && command.text.startsWith("Viewer restarted")) {
        if (!command.operationId) throw new Error("recovery admission requires an operation id");
        recoveryAdmissionKeys.push(command.idempotencyKey);
        recoveryOperationIds.push(command.operationId);
        if (recoveryAdmissionKeys.length === 1) {
          throw new RuntimeHostUnavailableError("runtime socket failed before recovery admission");
        }
      }
      return baseClient.command(command);
    },
  } as RuntimeHostClient;
  const scheduled: Array<() => void> = [];
  let adoptionAttempts = 0;
  const dependencies: StructuredStartupDependencies = {
    registry,
    client,
    orchestratorSeats: () => [seat],
    refreshTranscriptState: async () => {},
    adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
      const entry = received.readOnlySnapshot().entries[`codex:${sessionId}`]!;
      if (!shouldAdopt(entry)) return [];
      adoptionAttempts += 1;
      const processIdentity = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
      const claimed = received.claimStructuredHost(entry.key, processIdentity, { allowUnhosted: true });
      if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("seat host claim was unavailable");
      const persisted = received.setStructuredHostClaimed(entry.key, {
        ...claimed.structuredHost,
        endpoint: "fake:retried-recovery-seat",
        process: processIdentity,
      }, "idle", claimed.claimOwner, claimed.claimEpoch);
      if (!persisted) throw new Error("seat host claim was lost");
      return [{ key, host: host as never }];
    },
    adoptClaude: async () => [],
  };

  try {
    await runStructuredHostStartup(
      () => adoptStructuredHostsAtStartup(dependencies),
      () => {},
      {
        schedule: (callback) => {
          scheduled.push(callback);
          return { unref() {} };
        },
      },
    );

    expect(didStructuredHostStartupFail()).toBe(true);
    expect(scheduled).toHaveLength(1);
    expect(adoptionAttempts).toBe(1);
    expect(recoveryAdmissionKeys).toHaveLength(1);
    expect(ledger.writes).toEqual([]);

    scheduled.shift()!();
    await waitFor(() => !didStructuredHostStartupFail() && ledger.writes.length === 1, 500);

    expect(adoptionAttempts).toBe(1);
    expect(new Set(recoveryAdmissionKeys).size).toBe(1);
    expect(recoveryAdmissionKeys).toHaveLength(2);
    expect(new Set(recoveryOperationIds).size).toBe(1);
    expect(ledger.writes).toEqual([expect.objectContaining({
      id: recoveryOperationIds[0],
      text: expect.stringContaining("Viewer restarted"),
    })]);
    expect(journal.operationResult(recoveryOperationIds[0]!)?.receipt).toMatchObject({
      idempotencyKey: recoveryAdmissionKeys[0],
      status: "delivered",
    });
    expect(journal.snapshot().recentOperations.filter((receipt) =>
      receipt.idempotencyKey.startsWith("interruption-continuation-"))).toHaveLength(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["dead", "unhosted", "rotated"] as const)(
  "viewer boot skips an orchestrator seat that becomes %s during startup",
  async (transition) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-orchestrator-${transition}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeJournalClient(journal);
    const sessionId = "25300000-0000-0000-0000-000000000011";
    const replacementSessionId = "25300000-0000-0000-0000-000000000012";
    /* Idle row, open turn: a seat the restart severed mid-turn, which nothing
       but the recovery target itself would adopt — so a skipped target is what
       the assertions below are actually reading. */
    const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
      sessionId,
      status: "idle",
      turn: "busy",
      transcriptRecords: openTurnRecords("codex"),
      transcriptSuffix: "\n",
    });
    const originalEntry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
    registry.upsert({
      ...originalEntry,
      structuredHost: {
        ...originalEntry.structuredHost!,
        process: { pid: 2_000_000_011, startIdentity: "pre-restart-seat" },
      },
    });
    const replacement = addStructuredRestartConversation(registry, directory, {
      sessionId: replacementSessionId,
      status: "dead",
      turn: "terminal",
    }).conversation;
    const seat = activeSeat("seat-race", 11, conversation.id, artifactPath);
    let seats: OrchestratorSeat[] = [seat];
    const adoptionAttempts: string[] = [];
    const ledger = createFakeDeliveryLedger();

    try {
      await adoptStructuredHostsAtStartup({
        registry,
        client,
        orchestratorSeats: () => seats,
        refreshTranscriptState: async () => {
          if (transition === "rotated") {
            seats = [activeSeat(
              seat.project,
              seat.seatEpoch + 1,
              replacement.id,
              replacement.generations.at(-1)!.path,
              conversation.id,
            )];
            return;
          }
          const current = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
          registry.upsert({ ...current, status: transition });
        },
        adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
          const entry = received.readOnlySnapshot().entries[`codex:${sessionId}`]!;
          if (!shouldAdopt(entry)) return [];
          adoptionAttempts.push(`codex:${sessionId}`);
          const processIdentity = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
          const claimed = received.claimStructuredHost(entry.key, processIdentity, { allowUnhosted: true });
          if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("seat host claim was unavailable");
          const persisted = received.setStructuredHostClaimed(entry.key, {
            ...claimed.structuredHost,
            endpoint: "fake:invalidated-seat",
            process: processIdentity,
          }, "idle", claimed.claimOwner, claimed.claimEpoch);
          if (!persisted) throw new Error("seat host claim was lost");
          const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
          return [{ key: entry.key, host: host as never }];
        },
        adoptClaude: async () => [],
      });

      expect(adoptionAttempts).toEqual([]);
      expect(ledger.writes).toEqual([]);
      expect(journal.snapshot().sessions.flatMap((session) => session.recentReceipts)
        .filter((receipt) => receipt.idempotencyKey.startsWith("interruption-continuation-"))).toEqual([]);
    } finally {
      await bindStructuredDeliveryQueue([], { registry, client: null });
      journal.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.each(["busy", "terminal"] as const)(
  "startup retry keeps a %s host eligible on its own terms after seat rotation",
  async (turn) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-orchestrator-retry-rotation-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const sessionId = "25300000-0000-0000-0000-000000000021";
  const replacementSessionId = "25300000-0000-0000-0000-000000000022";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn,
    activeTurnRef: turn === "busy" ? "restart-interrupted-turn" : null,
  });
  const replacement = addStructuredRestartConversation(registry, directory, {
    sessionId: replacementSessionId,
    status: "dead",
    turn: "terminal",
  }).conversation;
  const seat = activeSeat("seat-retry-race", 21, conversation.id, artifactPath);
  let seats = [seat];
  let adoptionAttempts = 0;
  let releaseCalls = 0;
  let failClaudeAdoption = true;
  const ledger = createFakeDeliveryLedger();
  const key = { engine: "codex" as const, sessionId };
  const host = Object.assign(new FakeEngineHost(ledger), {
    onStateChange: () => () => {},
    release: async () => { releaseCalls += 1; },
  });
  const dependencies: StructuredStartupDependencies = {
    registry,
    client,
    orchestratorSeats: () => seats,
    refreshTranscriptState: async () => {},
    adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
      const entry = received.readOnlySnapshot().entries[`codex:${sessionId}`]!;
      if (!shouldAdopt(entry)) return [];
      adoptionAttempts += 1;
      const processIdentity = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
      const claimed = received.claimStructuredHost(entry.key, processIdentity, { allowUnhosted: true });
      if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error("seat host claim was unavailable");
      const persisted = received.setStructuredHostClaimed(entry.key, {
        ...claimed.structuredHost,
        endpoint: "fake:retained-orchestrator",
        process: processIdentity,
      }, "live", claimed.claimOwner, claimed.claimEpoch);
      if (!persisted) throw new Error("seat host claim was lost");
      return [{ key: entry.key, host: host as never }];
    },
    adoptClaude: async () => {
      if (!failClaudeAdoption) return [];
      failClaudeAdoption = false;
      throw new RuntimeHostUnavailableError("runtime failed after orchestrator adoption");
    },
  };

  try {
    await expect(adoptStructuredHostsAtStartup(dependencies)).rejects.toThrow(
      "runtime failed after orchestrator adoption",
    );
    expect(adoptionAttempts).toBe(turn === "busy" ? 1 : 0);
    seats = [activeSeat(
      seat.project,
      seat.seatEpoch + 1,
      replacement.id,
      replacement.generations.at(-1)!.path,
      conversation.id,
    )];

    const retryResult = await adoptStructuredHostsAtStartup(dependencies);
    expect(adoptionAttempts).toBe(turn === "busy" ? 1 : 0);
    if (turn === "busy") {
      expect(retryResult).toMatchObject([{ key, host }]);
      expect(releaseCalls).toBe(0);
      await waitFor(() => ledger.writes.length === 1);
      expect(ledger.writes.map(({ text }) => text)).toEqual([
        "Continue the interrupted turn from the transcript.",
      ]);
    } else {
      /* A settled seat is not resurrected at boot at all (#1276), so there is
         no host to carry through the rotation and nothing to release. */
      expect(retryResult).toEqual([]);
      expect(releaseCalls).toBe(0);
      expect(ledger.writes).toEqual([]);
    }
    expect(journal.snapshot().sessions.flatMap((session) => session.recentReceipts)
      .filter((receipt) => receipt.idempotencyKey.startsWith("interruption-continuation-"))).toEqual([]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
},
);

test.each(["terminal", "superseded"] as const)(
  "%s Codex conversation stays outside startup continuation",
  async (condition) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-codex-${condition}-continuation-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = "00000000-0000-0000-0000-000000000000";
    const { conversation } = addStructuredRestartConversation(registry, directory, {
      sessionId,
      status: condition === "superseded" ? "dead" : "live",
      turn: condition === "terminal" ? "terminal" : "unknown",
      activeTurnRef: "stale-predecessor-turn",
    });
    if (condition === "superseded") {
      const successor = registry.ensureConversation("codex", path.join(directory, "successor.jsonl"), null);
      registry.recordSupersedence(conversation.id, successor.id, "recovery-spawn");
      const entry = registry.snapshot().entries[`codex:${sessionId}`]!;
      registry.upsert({ ...entry, status: "live" });
    }
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    const client = runtimeJournalClient(journal);
    const ledger = createFakeDeliveryLedger();
    const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });

    await adoptStructuredHostsAtStartup({
      registry,
      client,
      adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
      adoptClaude: async () => [],
    });

    expect(ledger.writes).toEqual([]);

    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  },
);

test("a busy Codex turn advances after container replacement without operator messaging", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-codex-continuation-"));
  let registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "11111111-2222-0222-0222-111111111111";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-interrupted-by-promotion",
    transcriptRecords: [{ timestamp: new Date(Date.now() - 60_000).toISOString(), payload: { type: "task_started" } }],
    /* The host below appends to this file, so it has to end on a record
       boundary: without the newline the appended record lands on the same line
       as the first, and the transcript this case is about becomes one nothing
       can parse. */
    transcriptSuffix: "\n",
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const ledger = createFakeDeliveryLedger();
  const baseHost = new FakeEngineHost(ledger);
  let host = Object.assign(baseHost, {
    onStateChange: () => () => {},
    send: async (entry: Parameters<FakeEngineHost["send"]>[0]) => {
      const receipt = await FakeEngineHost.prototype.send.call(baseHost, entry);
      /* The continuation arrives after the cut was recorded, and starts the
         turn the next replacement cuts. */
      fs.appendFileSync(artifactPath, `${JSON.stringify({
        timestamp: new Date().toISOString(),
        payload: { type: "user_message", text: entry.text },
      })}\n`);
      return receipt;
    },
  });
  const before = fs.statSync(artifactPath).size;

  const startup = () => adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
      const entry = received.snapshot().entries[`codex:${sessionId}`];
      return entry?.structuredHost && shouldAdopt(entry)
        ? [{ key: { engine: "codex", sessionId }, host: host as never }]
        : [];
    },
    adoptClaude: async () => [],
  });
  await startup();

  /* The boot records the cut it found and continues it under that record. */
  await waitFor(() => ledger.writes.length === 1);
  expect(ledger.writes).toEqual([expect.objectContaining({
    text: expect.stringMatching(/^Viewer restarted and severed your structured host mid-turn\./),
  })]);
  const cuts = () => interruptionObligationStore(interruptionObligationDirectory(registry.filename)).list();
  expect(cuts()).toHaveLength(1);
  const firstCut = cuts()[0]!;
  expect(firstCut).toMatchObject({
    reason: "viewer-restart", conversationId: conversation.id, operationId: ledger.writes[0]!.id,
  });
  expect(fs.statSync(artifactPath).size).toBeGreaterThan(before);
  expect(registry.conversation(conversation.id)?.id).toBe(conversation.id);
  const advanced = fs.statSync(artifactPath).size;

  await startup();
  expect(ledger.writes).toHaveLength(1);
  expect(cuts().map((cut) => cut.id)).toEqual([firstCut.id]);
  expect(fs.statSync(artifactPath).size).toBe(advanced);

  const nextLedger = createFakeDeliveryLedger();
  const nextBaseHost = new FakeEngineHost(nextLedger);
  host = Object.assign(nextBaseHost, {
    onStateChange: () => () => {},
    send: async (entry: Parameters<FakeEngineHost["send"]>[0]) => {
      const receipt = await FakeEngineHost.prototype.send.call(nextBaseHost, entry);
      fs.appendFileSync(artifactPath, `${JSON.stringify({
        timestamp: new Date(Date.now() - 60_000).toISOString(),
        payload: { type: "user_message", text: entry.text },
      })}\n`);
      return receipt;
    },
  });
  const entry = registry.snapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({
    ...entry,
    claimEpoch: 4,
    structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 4 },
  });

  // A replacement Viewer constructs a fresh registry; reconnects in the
  // existing boot above must keep its completed startup pass.
  await bindStructuredDeliveryQueue([], { registry, client: null });
  registry = new AgentRegistry(registry.filename);
  await startup();
  await waitFor(() => nextLedger.writes.length === 1);
  expect(nextLedger.writes).toEqual([expect.objectContaining({
    text: expect.stringMatching(/^Viewer restarted and severed your structured host mid-turn\./),
  })]);
  expect(nextLedger.writes[0]!.text).not.toBe(ledger.writes[0]!.text);
  expect(cuts()).toHaveLength(2);
  const nextCut = cuts().find((cut) => cut.id !== firstCut.id)!;
  expect(nextCut).toMatchObject({
    reason: "viewer-restart", conversationId: conversation.id, operationId: nextLedger.writes[0]!.id,
  });
  expect(fs.statSync(artifactPath).size).toBeGreaterThan(advanced);
  await startup();
  expect(nextLedger.writes).toHaveLength(1);
  expect(cuts()).toHaveLength(2);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("a repeated promotion reuses one pending Codex continuation", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-codex-pending-continuation-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "11111111-3333-0333-0333-111111111111";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-interrupted-before-retry",
    transcriptRecords: [{ timestamp: "2026-07-20T11:47:00.000Z", payload: { type: "task_started" } }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  const pendingOperationId = `recovery-continuation-${sessionId}-3`;
  journal.executeOperation({
    kind: "send",
    operationId: pendingOperationId,
    idempotencyKey: pendingOperationId,
    conversationId: conversation.id,
    text: "Continue the interrupted turn from the transcript.",
    policy: "queue",
    turnId: null,
  });
  const entry = registry.snapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({
    ...entry,
    claimEpoch: 5,
    structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 5 },
  });
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });

  await adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
    adoptClaude: async () => [],
  });

  expect(ledger.writes).toEqual([expect.objectContaining({ id: pendingOperationId })]);
  expect(journal.operationResult(`recovery-continuation-${sessionId}-5`)).toBeNull();

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup retries a failed Codex continuation once through the published successor", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-codex-continuation-retry-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "11111111-4444-0444-0444-111111111111";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-interrupted-before-failed-continuation",
    transcriptRecords: [{ timestamp: "2026-07-20T11:47:00.000Z", payload: { type: "task_started" } }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  const failedOperationId = `recovery-continuation-${sessionId}-3`;
  journal.executeOperation({
    kind: "send",
    operationId: failedOperationId,
    idempotencyKey: failedOperationId,
    conversationId: conversation.id,
    text: "Continue the interrupted turn from the transcript.",
    policy: "queue",
    turnId: null,
  });
  journal.transitionOperation(failedOperationId, "delivering");
  journal.transitionOperation(failedOperationId, "failed", { reason: "successor socket closed" });
  const entry = registry.snapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({
    ...entry,
    claimEpoch: 4,
    structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 4 },
  });
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  const startup = () => adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
    adoptClaude: async () => [],
  });

  await startup();

  expect(journal.currentRetryResult(failedOperationId)?.receipt).toMatchObject({
    retryOfOperationId: failedOperationId,
    status: "delivered",
  });
  expect(journal.operationResult(`recovery-continuation-${sessionId}-4`)).toBeNull();
  expect(ledger.writes).toHaveLength(1);

  await startup();
  expect(ledger.writes).toHaveLength(1);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup retries one failed same-epoch Codex continuation after a lost admission response", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-codex-same-epoch-retry-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "00000000-0000-0000-0000-000000000000";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-interrupted-after-admission",
    transcriptRecords: [{ timestamp: "2026-07-20T11:47:00.000Z", payload: { type: "task_started" } }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  const failedOperationId = `recovery-continuation-${sessionId}-3`;
  journal.executeOperation({
    kind: "send",
    operationId: failedOperationId,
    idempotencyKey: failedOperationId,
    conversationId: conversation.id,
    text: "Continue the interrupted turn from the transcript.",
    policy: "queue",
    turnId: null,
  });
  journal.transitionOperation(failedOperationId, "delivering");
  journal.transitionOperation(failedOperationId, "failed", { reason: "response lost after durable admission" });
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  const startup = () => adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
    adoptClaude: async () => [],
  });

  await startup();

  expect(journal.currentRetryResult(failedOperationId)?.receipt).toMatchObject({
    retryOfOperationId: failedOperationId,
    idempotencyKey: `${failedOperationId}-retry-1`,
    status: "delivered",
  });
  expect(ledger.writes).toHaveLength(1);
  expect(registry.snapshot().entries[`codex:${sessionId}`]!.claimEpoch).toBe(3);

  await startup();
  expect(ledger.writes).toHaveLength(1);
  expect(journal.snapshot().recentOperations.filter((receipt) =>
    receipt.retryOfOperationId === failedOperationId)).toHaveLength(1);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup preserves a queued user draft before the Codex continuation", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-codex-draft-order-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "11111111-5555-0555-0555-111111111111";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-interrupted-with-queued-draft",
    transcriptRecords: [{ timestamp: "2026-07-20T11:47:00.000Z", payload: { type: "task_started" } }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  journal.executeOperation({
    kind: "send",
    operationId: "queued-user-draft-before-promotion",
    idempotencyKey: "queued-user-draft-before-promotion",
    conversationId: conversation.id,
    text: "keep this queued draft lossless",
    policy: "queue",
    turnId: null,
  });
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });

  await adoptStructuredHostsAtStartup({
    registry,
    client,
    adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
    adoptClaude: async () => [],
  });

  expect(ledger.writes.map(({ id, text }) => ({ id, text }))).toEqual([
    { id: "queued-user-draft-before-promotion", text: "keep this queued draft lossless" },
    {
      id: `recovery-continuation-${sessionId}-3`,
      text: "Continue the interrupted turn from the transcript.",
    },
  ]);
  expect(journal.operationResult("queued-user-draft-before-promotion")?.receipt).toMatchObject({
    status: "delivered",
    text: "keep this queued draft lossless",
  });

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup adoption reads terminal transcripts before booting production-shaped stale registry rows", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-transcript-gate-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const activeSessionId = "11111111-aaaa-0111-0111-111111111111";
  addStructuredRestartConversation(registry, directory, {
    sessionId: activeSessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-active",
    transcriptRecords: [{ timestamp: new Date(Date.now() - 60_000).toISOString(), payload: { type: "task_started" } }],
  });
  for (const engine of ["codex", "claude"] as const) {
    for (let index = 0; index < 10; index += 1) {
      const sessionId = `${engine === "codex" ? "2" : "3"}0000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      addStructuredRestartConversation(registry, directory, {
        engine,
        sessionId,
        status: "live",
        turn: "busy",
        activeTurnRef: `stale-${engine}-${index}`,
        transcriptRecords: engine === "codex"
          ? [{ timestamp: new Date(Date.now() - 60_000).toISOString(), payload: { type: "task_complete" } }]
          : [claudeTerminalRecord()],
      });
    }
  }

  // Only the open turn is booted; the twenty terminal transcripts are read and left alone.
  expect(await startupAdoptionAttempts(registry)).toEqual([`codex:${activeSessionId}`]);

  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup transcript refresh skips historical structured hosts", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-historical-refresh-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const live = addStructuredRestartConversation(registry, directory, {
    sessionId: "41000000-0000-\x34000-8000-000000000010",
    status: "live",
    turn: "busy",
    activeTurnRef: "live-turn",
    transcriptRecords: [
      { timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_started", turn_id: "live-turn" } },
      { timestamp: "2026-07-15T10:00:01.000Z", payload: { type: "task_complete", turn_id: "live-turn" } },
    ],
  });
  const historical = (["dead", "unhosted"] as const).flatMap((status, statusIndex) =>
    Array.from({ length: 32 }, (_, index) => addStructuredRestartConversation(registry, directory, {
      sessionId: `5${statusIndex}${String(index).padStart(6, "0")}-0000-4000-8000-000000000010`,
      status,
      turn: "busy",
      activeTurnRef: `historical-${status}-${index}`,
      transcriptRecords: [
        { timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_started", turn_id: `historical-${index}` } },
        { timestamp: "2026-07-15T10:00:01.000Z", payload: { type: "task_complete", turn_id: `historical-${index}` } },
      ],
    }).conversation));

  try {
    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    expect(registry.conversation(live.conversation.id)?.turn.state).toBe("terminal");
    expect(historical.every((conversation) => registry.conversation(conversation.id)?.turn.state === "busy")).toBeTrue();
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  // Seeding and reconciling 65 durable rows takes over five seconds under the
  // gate's CPU quota. This bounds the workload without ending its caller early.
}, 60_000);

test("startup refreshes a reused idle selection after a peer makes its host live", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-peer-live-"));
  const filename = path.join(directory, "agent-registry.json");
  const sqliteFilename = path.join(directory, "registry.sqlite");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite", sqliteFilename });
  const sessionId = "22222222-2222-0222-0222-222222222222";
  const { artifactPath } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "idle",
    turn: "busy",
  });
  const entry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: { pid: 990001, startIdentity: "fixture", bootEpoch: "fixture" } } });
  const expectedHost = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!.structuredHost;
  const peer = new SqliteAgentRegistryStore(sqliteFilename, {
    initialSnapshot: () => { throw new Error("startup fixture is already imported"); },
    normalize: normalizeRegistry,
  });
  const open = fs.promises.open.bind(fs.promises);
  const transcriptReads: string[] = [];
  const observedReads = spyOn(fs.promises, "open").mockImplementation((...args) => {
    if (args[0] === artifactPath) transcriptReads.push(artifactPath);
    return open(...args);
  });
  const prepare = registry.prepareReadOnlySnapshot.bind(registry);
  let peerUpdated = false;
  const observed = spyOn(registry, "prepareReadOnlySnapshot").mockImplementation(async (...args) => {
    const snapshot = await prepare(...args);
    if (!peerUpdated) {
      peerUpdated = true;
      peer.mutate((file) => { file.entries[`codex:${sessionId}`]!.status = "live"; }, false);
      fs.unlinkSync(artifactPath);
    }
    return snapshot;
  });
  try {
    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    const current = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
    expect(peerUpdated).toBe(true);
    expect(transcriptReads).toEqual([artifactPath]);
    expect(current.status).toBe("live");
    expect(current.structuredHost).toEqual(expectedHost);
  } finally {
    observedReads.mockRestore();
    observed.mockRestore();
    peer.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["codex", "claude"] as const)(
  "startup adopts a persisted terminal %s conversation whose transcript starts a new turn before restart",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-reopened-${engine}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = `${engine === "codex" ? "2" : "3"}1000000-0000-0000-0000-000000000001`;
    const { conversation } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "terminal",
      activeTurnRef: `fresh-${engine}-turn`,
      transcriptRecords: engine === "codex"
        ? [{ timestamp: new Date(Date.now() - 60_000).toISOString(), payload: { type: "task_started" } }]
        : [{ type: "user", timestamp: new Date(Date.now() - 60_000).toISOString(), message: { role: "user", content: [] } }],
    });

    expect(await startupAdoptionAttempts(registry)).toEqual([`${engine}:${sessionId}`]);
    expect(registry.conversation(conversation.id)?.turn.state).toBe("busy");

    fs.rmSync(directory, { recursive: true, force: true });
  },
);

/* An account pick applies at once on a conversation the registry holds as
   terminal, so the turn this pass writes decides whether a host that is still
   retrying is moved off its account. Codex closes a turn on a lifecycle record
   only and held before the Claude rule was shared; it is here as the control. */
test.each([
  ["claude", "a server_error API error", { isApiErrorMessage: true, error: "server_error" }],
  ["claude", "an unknown API error", { isApiErrorMessage: true, error: "unknown" }],
  ["claude", "a synthetic record that is no API error", {}],
  ["codex", "an error event", {}],
] as const)(
  "startup keeps a live %s turn open when its transcript ends on %s",
  async (engine, _shape, extra) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-open-error-${engine}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = `${engine === "codex" ? "6" : "7"}1000000-0000-0000-0000-000000000001`;
    const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString();
    const { conversation } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      activeTurnRef: "turn-retrying",
      transcriptRecords: engine === "codex"
        ? [
            { timestamp: at(60), payload: { type: "task_started", turn_id: "turn-retrying" } },
            { timestamp: at(59), payload: { type: "error", message: "fixture: server error" } },
          ]
        : [
            { type: "user", timestamp: at(60), message: { role: "user", content: [{ type: "text", text: "go" }] } },
            {
              type: "assistant",
              timestamp: at(59),
              ...extra,
              message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", stop_sequence: "", content: [{ type: "text", text: "API Error: fixture" }] },
            },
          ],
    });

    await startupAdoptionAttempts(registry);
    expect(registry.conversation(conversation.id)?.turn.state).toBe("busy");

    fs.rmSync(directory, { recursive: true, force: true });
  },
);

test("startup accepts the next Codex request after a completion beyond an unmatched tool call", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-cutoff-tool-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "41000000-0000-0000-0000-000000000001";
  const transcriptRecords = [
    { timestamp: new Date(Date.now() - 60_000).toISOString(), payload: { type: "task_started", turn_id: "turn-1" } },
    {
      timestamp: new Date(Date.now() - 60_000).toISOString(),
      payload: { type: "function_call", call_id: "tool-before-cutoff", arguments: "x".repeat(128 * 1024) },
    },
    { timestamp: new Date(Date.now() - 60_000).toISOString(), payload: { type: "task_complete", turn_id: "turn-1" } },
  ];
  expect(turnStateFromRecords(transcriptRecords, "codex")).toBe("done");
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "turn-1",
    transcriptRecords,
  });
  registry.holdDelivery(conversation.id, "next request after completion", "after-codex-completion");

  expect(await startupAdoptionAttempts(registry)).toEqual([`codex:${sessionId}`]);

  fs.rmSync(directory, { recursive: true, force: true });
});

test.each(["codex", "claude"] as const)(
  "a clean terminal %s transcript stays retired across repeated startup",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-repeat-terminal-${engine}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = `${engine === "codex" ? "f" : "1"}0000000-0000-0000-0000-000000000001`;
    const { conversation } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      activeTurnRef: `stale-${engine}`,
      transcriptRecords: engine === "codex"
        ? [
            { timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_started", turn_id: "turn-1" } },
            { timestamp: "2026-07-15T10:00:01.000Z", payload: { type: "function_call", call_id: "tool-1" } },
            { timestamp: "2026-07-15T10:00:02.000Z", payload: { type: "function_call_output", call_id: "tool-1" } },
            { timestamp: "2026-07-15T10:00:03.000Z", payload: { type: "task_complete", turn_id: "turn-1" } },
          ]
        : [claudeTerminalRecord()],
    });

    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");
    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");

    fs.rmSync(directory, { recursive: true, force: true });
  },
);

test("a production-shaped Claude broker transcript ending in end_turn stays retired across repeated startup", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-repeat-broker-terminal-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "10000000-0000-0000-0000-000000000002";
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    engine: "claude",
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "stale-claude-broker-turn",
    transcriptRecords: [
      {
        type: "user",
        uuid: "20000000-0000-0000-0000-000000000001",
        parentUuid: null,
        sessionId,
        timestamp: "2026-07-15T10:00:00.000Z",
        message: { role: "user", content: [] },
      },
      {
        type: "assistant",
        uuid: "20000000-0000-0000-0000-000000000002",
        parentUuid: "20000000-0000-0000-0000-000000000001",
        sessionId,
        timestamp: "2026-07-15T10:00:01.000Z",
        message: { role: "assistant", content: [], stop_reason: "end_turn" },
      },
    ],
  });

  expect(await startupAdoptionAttempts(registry)).toEqual([]);
  expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");
  expect(await startupAdoptionAttempts(registry)).toEqual([]);
  expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");

  fs.rmSync(directory, { recursive: true, force: true });
});

test.each(["codex", "claude"] as const)(
  "a 128 KiB-aligned terminal %s transcript stays retired across repeated startup",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-repeat-aligned-terminal-${engine}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = `${engine === "codex" ? "4" : "5"}0000000-0000-4000-8000-000000000001`;
    const { conversation } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      activeTurnRef: `stale-${engine}`,
      transcriptRecords: engine === "codex"
        ? [
            { timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_started", turn_id: "turn-1" } },
            { timestamp: "2026-07-15T10:00:01.000Z", payload: { type: "function_call", call_id: "tool-1" } },
            { timestamp: "2026-07-15T10:00:02.000Z", payload: { type: "function_call_output", call_id: "tool-1" } },
            { timestamp: "2026-07-15T10:00:03.000Z", payload: { type: "task_complete", turn_id: "turn-1" } },
          ]
        : [claudeTerminalRecord()],
      alignFirstRecordToTailBoundary: true,
    });

    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");
    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    expect(registry.conversation(conversation.id)?.turn.state).toBe("terminal");

    fs.rmSync(directory, { recursive: true, force: true });
  },
);

test.each(["codex", "claude"] as const)(
  "startup launches no %s host when malformed JSON follows a terminal marker",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-corrupt-tail-${engine}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = `${engine === "codex" ? "7" : "8"}0000000-0000-4000-8000-000000000000`;
    addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      activeTurnRef: `active-${engine}`,
      transcriptRecords: engine === "codex"
        ? [{ timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_complete" } }]
        : [claudeTerminalRecord()],
      transcriptSuffix: "\n{corrupt",
    });

    /* The tail read comes back `uncertain`, so this boot has made no
       observation of this turn at all. What is left saying a turn is in flight
       is the word on the row and the active-turn ref beside it, both inherited
       from whoever wrote them last — and starting a CLI process on them resumes
       a turn that may have ended hours ago, which for Codex also spends a paid
       continuation saying so (#1281). Nothing is retired either: the row is
       held out of the skipped-host demotion, so the next boot that can read the
       artifact still finds it exactly as it is. */
    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    expect(registry.snapshot().entries[`${engine}:${sessionId}`]).toMatchObject({
      status: "live",
      structuredHost: { activeTurnRef: `active-${engine}` },
    });

    fs.rmSync(directory, { recursive: true, force: true });
  },
);

test.each(["codex", "claude"] as const)(
  "startup launches no %s host when a truncated record follows a terminal marker",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-truncated-tail-${engine}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = `${engine === "codex" ? "9" : "a"}0000000-0000-4000-8000-000000000000`;
    addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      activeTurnRef: `active-${engine}`,
      transcriptRecords: engine === "codex"
        ? [{ timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_complete" } }]
        : [claudeTerminalRecord()],
      transcriptSuffix: '\n{"next_turn":',
    });

    /* The tail read comes back `uncertain`, so this boot has made no
       observation of this turn at all. What is left saying a turn is in flight
       is the word on the row and the active-turn ref beside it, both inherited
       from whoever wrote them last — and starting a CLI process on them resumes
       a turn that may have ended hours ago, which for Codex also spends a paid
       continuation saying so (#1281). Nothing is retired either: the row is
       held out of the skipped-host demotion, so the next boot that can read the
       artifact still finds it exactly as it is. */
    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    expect(registry.snapshot().entries[`${engine}:${sessionId}`]).toMatchObject({ status: "live" });

    fs.rmSync(directory, { recursive: true, force: true });
  },
);

test.each(["codex", "claude"] as const)(
  "startup launches no %s host while its transcript grows during the tail read",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-growing-tail-${engine}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = `${engine === "codex" ? "b" : "c"}0000000-0000-4000-8000-000000000000`;
    const { artifactPath } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      activeTurnRef: `active-${engine}`,
      transcriptRecords: engine === "codex"
        ? [{ timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_complete" } }]
        : [claudeTerminalRecord()],
    });
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (String(args[0]) !== artifactPath) return handle;
      const realRead = handle.read.bind(handle);
      let appended = false;
      handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
        const result = await realRead(...readArgs);
        if (!appended) {
          appended = true;
          fs.appendFileSync(artifactPath, '\n{"type":"user"}');
        }
        return result;
      }) as typeof handle.read;
      return handle;
    });

    try {
    /* The tail read comes back `uncertain`, so this boot has made no
       observation of this turn at all. What is left saying a turn is in flight
       is the word on the row and the active-turn ref beside it, both inherited
       from whoever wrote them last — and starting a CLI process on them resumes
       a turn that may have ended hours ago, which for Codex also spends a paid
       continuation saying so (#1281). Nothing is retired either: the row is
       held out of the skipped-host demotion, so the next boot that can read the
       artifact still finds it exactly as it is. */
      expect(await startupAdoptionAttempts(registry)).toEqual([]);
      expect(registry.snapshot().entries[`${engine}:${sessionId}`]).toMatchObject({ status: "live" });
    } finally {
      open.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.each([
  ["codex", "missing"],
  ["codex", "unreadable"],
  ["claude", "missing"],
  ["claude", "unreadable"],
] as const)(
  "startup launches no %s host when its transcript path is %s",
  async (engine, condition) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-${condition}-${engine}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = `${engine === "codex" ? "d" : "e"}0000000-0000-4000-8000-000000000000`;
    const { artifactPath } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      activeTurnRef: `active-${engine}`,
      transcriptRecords: engine === "codex"
        ? [{ timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_complete" } }]
        : [claudeTerminalRecord()],
    });
    if (condition === "missing") fs.rmSync(artifactPath);
    else fs.chmodSync(artifactPath, 0o000);

    /* The tail read comes back `uncertain`, so this boot has made no
       observation of this turn at all. What is left saying a turn is in flight
       is the word on the row and the active-turn ref beside it, both inherited
       from whoever wrote them last — and starting a CLI process on them resumes
       a turn that may have ended hours ago, which for Codex also spends a paid
       continuation saying so (#1281). Nothing is retired either: the row is
       held out of the skipped-host demotion, so the next boot that can read the
       artifact still finds it exactly as it is. */
    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    expect(registry.snapshot().entries[`${engine}:${sessionId}`]).toMatchObject({ status: "live" });

    if (condition === "unreadable") fs.chmodSync(artifactPath, 0o600);
    fs.rmSync(directory, { recursive: true, force: true });
  },
);

test("an explicit terminal transcript outranks a stale running runtime projection", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-terminal-runtime-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "60000000-0000-0000-0000-000000000000";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "live",
    turn: "busy",
    activeTurnRef: "stale-running-turn",
    transcriptRecords: [{ timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_complete" } }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  journal.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: { engine: "codex", sessionId },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      activeTurnId: "stale-running-turn",
      provenance: "structured",
      artifactPath,
      capabilities: { steer: true, structuredAttention: true },
    },
  });

  expect(await startupAdoptionAttempts(registry, runtimeJournalClient(journal))).toEqual([]);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup adoption boots a terminal host with a pending delivery", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-pending-delivery-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "99999999-9999-0999-0999-999999999999";
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "dead",
    turn: "terminal",
  });
  registry.holdDelivery(conversation.id, "deliver after restart", "pending-at-restart");

  expect(await startupAdoptionAttempts(registry)).toEqual([`codex:${sessionId}`]);

  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup adoption never revives a superseded round, even with pending work (#383)", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-superseded-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "38338383-8383-0383-0383-838383838383";
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "dead",
    turn: "terminal",
  });
  /* Pending work alone would adopt this host (test above) — the terminal
     supersedence edge must outrank it: the successor owns the work now. */
  registry.holdDelivery(conversation.id, "deliver after restart", "pending-superseded");
  const successor = registry.ensureConversation("codex", path.join(directory, "successor.jsonl"), null);
  registry.recordSupersedence(conversation.id, successor.id, "recovery-spawn");

  expect(await startupAdoptionAttempts(registry)).toEqual([]);

  fs.rmSync(directory, { recursive: true, force: true });
});

test.each(["text", "ephemeral-images"] as const)(
  "startup adoption leaves a terminal host dead when its %s delivery has failed",
  async (payloadKind) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-failed-${payloadKind}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = payloadKind === "text"
      ? "dddddddd-1111-0111-0111-dddddddddddd"
      : "eeeeeeee-1111-0111-0111-eeeeeeeeeeee";
    const { conversation } = addStructuredRestartConversation(registry, directory, {
      sessionId,
      status: "dead",
      turn: "terminal",
    });
    const delivery = registry.holdDelivery(
      conversation.id,
      payloadKind === "text" ? "failed before restart" : "",
      `failed-${payloadKind}`,
      payloadKind,
    );
    registry.recordDeliveryOutcome(delivery.id, "failed", "delivery failed before restart");

    expect(await startupAdoptionAttempts(registry)).toEqual([]);
    expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
      status: "dead",
      claimOwner: null,
      structuredHost: {
        endpoint: "stdio:released",
        process: null,
        activeTurnRef: null,
      },
    });

    fs.rmSync(directory, { recursive: true, force: true });
  },
);

test("startup adoption keeps the PID-only claim targeted by a queued runtime send", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-queued-operation-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "bbbbbbbb-1111-0111-0111-bbbbbbbbbbbb";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "dead",
    turn: "terminal",
  });
  addStructuredRestartConversation(registry, directory, {
    sessionId: "cccccccc-1111-0111-0111-cccccccccccc",
    status: "dead",
    turn: "terminal",
  });
  const key = { engine: "codex" as const, sessionId };
  const entry = registry.snapshot().entries[`codex:${sessionId}`]!;
  const claimOwner = `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: null })}`;
  registry.upsert({
    ...entry,
    claimEpoch: entry.claimEpoch + 1,
    claimOwner,
    structuredHost: {
      ...entry.structuredHost!,
      writerClaimEpoch: entry.claimEpoch + 1,
    },
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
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
  const queued = journal.executeOperation({
    kind: "send",
    operationId: "queued-at-restart",
    idempotencyKey: "queued-at-restart",
    conversationId: conversation.id,
    text: "continue queued work",
    policy: "queue",
  });
  expect(queued.receipt.status).toBe("queued");

  expect(await startupAdoptionAttempts(registry, runtimeJournalClient(journal)))
    .toEqual([`codex:${sessionId}`]);
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    key,
    status: "dead",
    claimOwner,
    structuredHost: { process: null },
  });

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test.each(["codex", "claude"] as const)(
  "startup drains a queued %s terminal kill without adopting its host across repeated restarts",
  async (engine) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-startup-terminal-kill-${engine}-`));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = `${engine === "codex" ? "4" : "5"}0000000-0000-4000-8000-000000000000`;
    const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
      engine,
      sessionId,
      status: "live",
      turn: "busy",
      activeTurnRef: "stale-terminal-turn",
      transcriptRecords: engine === "codex"
        ? [{ timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_complete" } }]
        : [claudeTerminalRecord()],
    });
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    journal.append({
      scope: { type: "session", id: conversation.id },
      kind: "session-status",
      payload: {
        conversationId: conversation.id,
        sessionKey: { engine, sessionId },
        hostKind: engine === "codex" ? "codex-app-server" : "claude-broker",
        host: "hosted",
        turn: "idle",
        provenance: "structured",
        artifactPath,
        capabilities: { steer: engine === "codex", structuredAttention: true },
      },
    });
    journal.executeOperation({
      kind: "kill",
      operationId: `terminal-kill-${engine}`,
      idempotencyKey: `terminal-kill-${engine}`,
      conversationId: conversation.id,
      sessionKey: { engine, sessionId },
    });
    const client = runtimeJournalClient(journal);

    expect(await startupAdoptionAttempts(registry, client)).toEqual([]);
    expect(journal.operationResult(`terminal-kill-${engine}`)?.receipt.status).toBe("delivered");
    expect(registry.snapshot().entries[`${engine}:${sessionId}`]).toMatchObject({
      status: "dead",
      structuredHost: null,
      claimOwner: null,
    });
    expect(await startupAdoptionAttempts(registry, client)).toEqual([]);

    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  },
);

test("terminal retained structured metadata stays dead and projects its finished conversation", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-terminal-retained-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "aaaaaaaa-1111-0111-0111-aaaaaaaaaaaa";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId,
    status: "dead",
    turn: "terminal",
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });

  expect(await startupAdoptionAttempts(registry, runtimeJournalClient(journal))).toEqual([]);
  expect(registry.conversation(conversation.id)?.turn).toMatchObject({ state: "terminal" });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "dead",
    claimOwner: null,
    structuredHost: {
      endpoint: "stdio:released",
      process: null,
      activeTurnRef: null,
    },
  });
  expect(journal.snapshot().sessions).toMatchObject([{
    conversationId: conversation.id,
    sessionKey: { engine: "codex", sessionId },
    hostKind: "codex-app-server",
    host: "dead",
    turn: "unknown",
    artifactPath,
    activeTurnId: null,
  }]);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup keeps a failed spawn host dead while reconciling its receipt", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-failed-spawn-"));
  const sessionId = crypto.randomUUID();
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const profile = emptyLaunchProfile({ cwd: directory, title: "Recover a failed spawn host" });
  const begun = registry.beginSpawnRequest({ engine: "codex", cwd: directory, accountId: "managed", launchProfile: profile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "codex",
    cwd: directory,
    ["prompt"]: "recover after failed adoption",
    accountId: "managed",
    parentConversationId: null,
  });
  const key = { engine: "codex" as const, sessionId };
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd: directory,
    accountId: "managed",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:staged",
      process: null,
      eventCursor: 0,
      protocolVersion: "test-v1",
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
  await client.transitionOperation(begun.receipt.launchId, "failed", { reason: "engine process could not resume" });

  let failedAdoptions = 0;
  const dependencies: StructuredStartupDependencies = {
    registry,
    client,
    adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
      const entry = received.snapshot().entries[`codex:${sessionId}`];
      if (entry?.structuredHost && shouldAdopt(entry)) {
        failedAdoptions += 1;
        received.setStructuredHost(key, {
          ...entry.structuredHost,
          endpoint: "stdio:released",
          process: null,
          activeTurnRef: null,
          pendingAttention: [],
          activeFlags: [],
        }, "dead");
      }
      return [];
    },
    adoptClaude: async () => [],
  };

  expect(await adoptStructuredHostsAtStartup(dependencies)).toEqual([]);
  expect(await adoptStructuredHostsAtStartup(dependencies)).toEqual([]);

  expect(failedAdoptions).toBe(0);
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "failed",
    error: "engine process could not resume",
  });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "dead",
    structuredHost: null,
    claimOwner: null,
    pendingAction: null,
  });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt).toMatchObject({
    status: "failed",
    reason: "engine process could not resume",
  });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === begun.receipt.conversationId)).toMatchObject({
    host: "dead",
    activeTurnId: null,
  });
  expect((await client.events(0)).events).toContainEqual(expect.objectContaining({
    kind: "session-status",
    payload: expect.objectContaining({
      conversationId: begun.receipt.conversationId,
      host: "dead",
      artifactPath,
    }),
  }));

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup keeps a delivered spawn host dead while settling its receipt", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-delivered-spawn-"));
  const sessionId = crypto.randomUUID();
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, `${JSON.stringify(openTurnRecords("codex")[0])}\n`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const profile = emptyLaunchProfile({ cwd: directory, title: "Settle a delivered spawn host" });
  const begun = registry.beginSpawnRequest({ engine: "codex", cwd: directory, accountId: "managed", launchProfile: profile });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "codex",
    cwd: directory,
    ["prompt"]: "already delivered prompt",
    accountId: "managed",
    parentConversationId: null,
  });
  const key = { engine: "codex" as const, sessionId };
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd: directory,
    accountId: "managed",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:staged",
      process: null,
      eventCursor: 0,
      protocolVersion: "test-v1",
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
  await client.transitionOperation(begun.receipt.launchId, "delivered");

  let failedAdoptions = 0;
  let recoverySendCommands = 0;
  const startupClient = {
    ...client,
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      if (command.kind === "send" || command.kind === "steer") recoverySendCommands += 1;
      return client.command(command);
    },
  } as RuntimeHostClient;
  const dependencies: StructuredStartupDependencies = {
    registry,
    client: startupClient,
    adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => {
      const entry = received.snapshot().entries[`codex:${sessionId}`];
      if (entry?.structuredHost && shouldAdopt(entry)) {
        failedAdoptions += 1;
        received.setStructuredHost(key, {
          ...entry.structuredHost,
          endpoint: "stdio:released",
          process: null,
          activeTurnRef: null,
          pendingAttention: [],
          activeFlags: [],
        }, "dead");
      }
      return [];
    },
    adoptClaude: async () => [],
  };

  expect(await adoptStructuredHostsAtStartup(dependencies)).toEqual([]);
  expect(await adoptStructuredHostsAtStartup(dependencies)).toEqual([]);

  expect(failedAdoptions).toBe(0);
  expect(registry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "completed",
    artifactPath,
    completionMode: "route-recovered",
  });
  expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
    status: "dead",
    structuredHost: null,
    claimOwner: null,
    pendingAction: null,
  });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt).toMatchObject({
    status: "delivered",
    reason: null,
  });
  const receiptBeforeRetry = await client.operationStatus(begun.receipt.launchId);
  const effectsBeforeRetry = await client.effectBatch(["runtime.spawn", "runtime.send", "runtime.steer"]);
  /* Spawn is never retryable through delivery retry. The journal checks that
     command kind before status, so this refusal must preserve settlement. */
  await expect(client.retryOperation(begun.receipt.launchId)).rejects.toThrow(/^runtime operation does not support retry$/);
  expect(await client.operationStatus(begun.receipt.launchId)).toEqual(receiptBeforeRetry);
  expect(await client.effectBatch(["runtime.spawn", "runtime.send", "runtime.steer"])).toEqual(effectsBeforeRetry);
  expect(journal.snapshot().sessions.find((session) => session.conversationId === begun.receipt.conversationId)).toMatchObject({
    host: "dead",
    activeTurnId: null,
  });
  expect(recoverySendCommands).toBe(0);
  expect(await client.effectBatch(["runtime.send", "runtime.steer"])).toEqual([]);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup terminalizes a delivered Claude spawn whose unverifiable host claim survived reboot", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-delivered-claude-reboot-"));
  const sessionId = crypto.randomUUID();
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const transcript = `${JSON.stringify(claudeTerminalRecord())}\n`;
  fs.writeFileSync(artifactPath, transcript);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const profile = emptyLaunchProfile({ cwd: directory, model: "claude-opus-4-8", title: "Reconcile a delivered Claude spawn" });
  const begun = registry.beginSpawnRequest({
    engine: "claude",
    cwd: directory,
    transport: "structured",
    accountId: "managed",
    launchProfile: profile,
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: begun.receipt.launchId,
    idempotencyKey: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId,
    engine: "claude",
    cwd: directory,
    ["prompt"]: "already delivered Claude prompt",
    accountId: "managed",
    parentConversationId: null,
  });
  const key = { engine: "claude" as const, sessionId };
  const staged = registry.stageStructuredSpawn(begun.receipt.launchId, {
    key,
    artifactPath,
    cwd: directory,
    accountId: "managed",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 128,
      protocolVersion: null,
      writerClaimEpoch: 3,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 3,
    claimOwner: `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: null })}`,
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("spawn identity was unavailable");
  await client.transitionOperation(begun.receipt.launchId, "delivered");
  const receiptIds = Object.keys(registry.snapshot().receipts);

  // The old producer has exited; no admission custody survives the simulated reboot.
  for (const receipt of Object.values(registry.snapshot().receipts)) {
    if (receipt.admissionOwner) expect(registry.releaseStructuredSpawnAdmissionOwner(receipt.launchId, receipt.admissionOwner).released).toBe(true);
  }
  const dependencies: StructuredStartupDependencies = {
    registry,
    client,
    adopt: async () => [],
    adoptClaude: async () => [],
  };
  expect(await adoptStructuredHostsAtStartup(dependencies)).toEqual([]);
  expect(await adoptStructuredHostsAtStartup(dependencies)).toEqual([]);

  const snapshot = registry.snapshot();
  expect(Object.keys(snapshot.receipts)).toEqual(receiptIds);
  expect(snapshot.receipts[begun.receipt.launchId]).toMatchObject({
    state: "completed",
    artifactPath,
    completionMode: "route-recovered",
    error: null,
  });
  expect(snapshot.entries[`claude:${sessionId}`]).toMatchObject({
    artifactPath,
    status: "dead",
    host: null,
    structuredHost: null,
    claimOwner: null,
    pendingAction: null,
  });
  expect((await client.operationStatus(begun.receipt.launchId))?.receipt).toMatchObject({
    status: "delivered",
    reason: null,
  });
  expect(fs.readFileSync(artifactPath, "utf8")).toBe(transcript);
  expect(journal.snapshot().sessions).toMatchObject([{
    conversationId: begun.receipt.conversationId,
    sessionKey: key,
    host: "dead",
    artifactPath,
  }]);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("startup settles a delivered pipeline retry and collapses its rebooted predecessor exactly once", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-delivered-pipeline-reboot-"));
  const predecessorSessionId = crypto.randomUUID();
  const successorSessionId = crypto.randomUUID();
  const predecessorPath = path.join(directory, `${predecessorSessionId}.jsonl`);
  const successorPath = path.join(directory, `${successorSessionId}.jsonl`);
  const predecessorTranscript = `${JSON.stringify({
    timestamp: "2026-07-20T11:47:00.000Z",
    payload: { type: "task_complete", turn_id: "pipeline-round-1" },
  })}\n`;
  const successorTranscript = `${JSON.stringify({
    timestamp: "2026-07-20T11:52:00.000Z",
    payload: { type: "task_complete", turn_id: "pipeline-round-2" },
  })}\n`;
  fs.writeFileSync(predecessorPath, predecessorTranscript);
  fs.writeFileSync(successorPath, successorTranscript);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeClient(journal);
  const profile = emptyLaunchProfile({ cwd: directory, model: "gpt-5.6-sol", title: "Reconcile a delivered pipeline retry" });
  const staleClaimOwner = `structured-host:${JSON.stringify({ pid: process.pid, startIdentity: null })}`;
  const predecessor = registry.beginSpawnRequest({
    engine: "codex",
    cwd: directory,
    transport: "structured",
    accountId: "managed",
    launchProfile: profile,
    memberships: [{
      kind: "pipeline",
      containerId: "pipeline_reboot",
      role: "builder",
      slot: "build:1",
      stageId: "build",
      stageOrder: 0,
      round: 1,
      parentConversationId: null,
    }],
  });
  if (predecessor.kind !== "created") throw new Error("predecessor receipt was unavailable");
  const predecessorKey = { engine: "codex" as const, sessionId: predecessorSessionId };
  const predecessorSettlement = registry.settleSpawn(predecessor.receipt.launchId, {
    key: predecessorKey,
    artifactPath: predecessorPath,
    cwd: directory,
    accountId: "managed",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 64,
      protocolVersion: null,
      writerClaimEpoch: 2,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 2,
    claimOwner: staleClaimOwner,
    pendingAction: null,
  });
  if (predecessorSettlement.kind !== "settled") throw new Error("predecessor settlement was unavailable");

  const successor = registry.beginSpawnRequest({
    engine: "codex",
    cwd: directory,
    transport: "structured",
    accountId: "managed",
    launchProfile: profile,
    supersedes: predecessor.receipt.conversationId,
    supersedesReason: "stage-retry",
    memberships: [{
      kind: "pipeline",
      containerId: "pipeline_reboot",
      role: "builder",
      slot: "build:2",
      stageId: "build",
      stageOrder: 0,
      round: 2,
      parentConversationId: null,
    }],
  });
  if (successor.kind !== "created") throw new Error("successor receipt was unavailable");
  await client.command({
    kind: "spawn",
    operationId: successor.receipt.launchId,
    idempotencyKey: successor.receipt.launchId,
    conversationId: successor.receipt.conversationId,
    engine: "codex",
    cwd: directory,
    ["prompt"]: "already delivered pipeline retry",
    accountId: "managed",
    parentConversationId: null,
  });
  const successorKey = { engine: "codex" as const, sessionId: successorSessionId };
  const staged = registry.stageStructuredSpawn(successor.receipt.launchId, {
    key: successorKey,
    artifactPath: successorPath,
    cwd: directory,
    accountId: "managed",
    launchProfile: profile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "stdio:released",
      process: null,
      eventCursor: 96,
      protocolVersion: null,
      writerClaimEpoch: 3,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 3,
    claimOwner: staleClaimOwner,
    pendingAction: "spawn",
  });
  if (staged.kind !== "settled") throw new Error("successor identity was unavailable");
  await client.transitionOperation(successor.receipt.launchId, "delivered");
  const before = registry.snapshot();
  const receiptIds = Object.keys(before.receipts).sort();
  const conversationIds = Object.keys(before.conversations).sort();
  expect(before.conversations[predecessor.receipt.conversationId]?.supersededBy).toBeNull();

  // The old producer has exited; no admission custody survives the simulated reboot.
  for (const receipt of Object.values(registry.snapshot().receipts)) {
    if (receipt.admissionOwner) expect(registry.releaseStructuredSpawnAdmissionOwner(receipt.launchId, receipt.admissionOwner).released).toBe(true);
  }
  const dependencies: StructuredStartupDependencies = {
    registry,
    client,
    adopt: async () => [],
    adoptClaude: async () => [],
  };
  expect(await adoptStructuredHostsAtStartup(dependencies)).toEqual([]);
  expect(await adoptStructuredHostsAtStartup(dependencies)).toEqual([]);

  const snapshot = registry.snapshot();
  expect(Object.keys(snapshot.receipts).sort()).toEqual(receiptIds);
  expect(Object.keys(snapshot.conversations).sort()).toEqual(conversationIds);
  expect(snapshot.receipts[predecessor.receipt.launchId]).toMatchObject({
    state: "completed",
    conversationId: predecessor.receipt.conversationId,
    artifactPath: predecessorPath,
    error: null,
  });
  expect(snapshot.receipts[successor.receipt.launchId]).toMatchObject({
    state: "completed",
    conversationId: successor.receipt.conversationId,
    artifactPath: successorPath,
    completionMode: "route-recovered",
    error: null,
  });
  expect(snapshot.conversations[predecessor.receipt.conversationId]?.supersededBy).toMatchObject({
    conversationId: successor.receipt.conversationId,
    reason: "stage-retry",
  });
  expect(snapshot.conversations[successor.receipt.conversationId]?.supersededBy).toBeNull();
  expect(Object.values(snapshot.conversations)
    .filter((conversation) => conversation.supersededBy?.conversationId === successor.receipt.conversationId))
    .toHaveLength(1);
  expect(snapshot.pendingSupersedence).toEqual({});
  expect(snapshot.memberships[predecessor.receipt.conversationId]).toMatchObject([{ round: 1, slot: "build:1" }]);
  expect(snapshot.memberships[successor.receipt.conversationId]).toMatchObject([{ round: 2, slot: "build:2" }]);
  expect(snapshot.entries[`codex:${predecessorSessionId}`]).toMatchObject({
    status: "dead",
    structuredHost: {
      endpoint: "stdio:released",
      process: null,
      eventCursor: 64,
    },
    claimOwner: null,
  });
  expect(snapshot.entries[`codex:${successorSessionId}`]).toMatchObject({
    status: "dead",
    structuredHost: null,
    claimOwner: null,
  });
  expect(fs.readFileSync(predecessorPath, "utf8")).toBe(predecessorTranscript);
  expect(fs.readFileSync(successorPath, "utf8")).toBe(successorTranscript);

  await bindStructuredDeliveryQueue([], { registry, client: null });
  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});


test("deferred pipeline evidence completes the pass with both engines retained, reconciles pending spawns outside the fence, and re-probes only the evidence until it moves (#1501)", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-pipeline-deferred-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const blocked = ["claude", "codex"].map((engine, index) => addStructuredRestartConversation(registry, directory, {
    engine: engine as "claude" | "codex", sessionId: `00000000-0000-0000-0000-00000000000${index + 1}`,
    status: "live", turn: "busy", activeTurnRef: "unfinished",
  }));
  const unrelated = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId: "00000000-0000-0000-0000-000000000003", status: "live", turn: "busy", activeTurnRef: "unfinished",
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  /* Two launches accepted before this boot and never carried to a host: one
     reserved for a fenced pipeline conversation, one for nobody in particular. */
  const receiptFor = (title: string) => {
    const begun = registry.beginSpawnRequest({ engine: "claude", cwd: directory, transport: "structured", accountId: null, launchProfile: { title } });
    if (begun.kind !== "created") throw new Error(`${title} receipt was unavailable`);
    expect(registry.releaseSpawnActuation(begun.receipt.launchId, begun.receipt.admissionOwner!).released).toBe(true);
    return begun.receipt.launchId;
  };
  const fencedLaunch = receiptFor("fenced pending launch");
  const freeLaunch = receiptFor("unrelated pending launch");
  const receiptState = (launchId: string) => registry.readOnlySnapshot().receipts[launchId]!.state;
  const fencedConversationId = registry.readOnlySnapshot().receipts[fencedLaunch]!.conversationId;
  let deferred = new Set([...blocked.map((item) => item.conversation.id), fencedConversationId]);
  const selected: string[] = [];
  const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
  const adopt: NonNullable<Parameters<typeof adoptStructuredHostsAtStartup>[0]>["adopt"] = async (received, _options, _env, filter = () => true) => {
    for (const entry of Object.values(received.readOnlySnapshot().entries)) {
      if (entry.structuredHost && filter(entry)) selected.push(entry.key.sessionId);
    }
    return [];
  };
  const dependencies = {
    registry, client, refreshTranscriptState: async () => new Set<string>(),
    pipelineEvidence: () => ({ settled: new Set<string>(), deferred }),
    adopt, adoptClaude: adopt as never,
    schedule: (callback: () => void, delayMs: number) => { scheduled.push({ callback, delayMs }); return { unref() {} }; },
  };
  const until = async (predicate: () => boolean, what: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (predicate()) return;
      await Bun.sleep(5);
    }
    throw new Error(`${what} did not settle`);
  };
  const retainedRows = () => {
    for (const item of blocked) {
      expect(registry.conversation(item.conversation.id)?.turn.state).toBe("busy");
      const generation = item.conversation.generations.at(-1)!;
      expect(registry.readOnlySnapshot().entries[`${item.conversation.engine}:${generation.id}`]!.status).toBe("live");
    }
  };
  try {
    /* The pass completes: unrelated work proceeds, the fenced rows are
       retained, and a fenced launch receipt holds the whole recovery back. */
    await adoptStructuredHostsAtStartup(dependencies);
    expect(new Set(selected)).toEqual(new Set([unrelated.conversation.generations.at(-1)!.id]));
    retainedRows();
    expect(structuredStartupDeferral()).toEqual({
      hostKeys: blocked.map((item) => `${item.conversation.engine}:${item.conversation.generations.at(-1)!.id}`),
      fencedReceipts: 1,
      message: "pipeline startup evidence is unresolved; deferred 2 host(s) and 1 pending launch receipt(s)",
      nextProbeMs: 1_000,
    });
    expect(receiptState(fencedLaunch)).toBe("starting");
    expect(receiptState(freeLaunch)).toBe("starting");
    expect(scheduled.map((item) => item.delayMs)).toEqual([1_000]);

    /* Unchanged evidence: the probe backs off and no pass runs. */
    selected.length = 0;
    scheduled.shift()!.callback();
    expect(selected).toEqual([]);
    expect(scheduled.map((item) => item.delayMs)).toEqual([2_000]);
    expect(structuredStartupDeferral()?.nextProbeMs).toBe(2_000);
    retainedRows();

    /* The fenced launch's pipeline is released while the survivors remain:
       the evidence moved, so one pass runs, recovery settles both receipts,
       the two rows stay retained and the cadence starts over for them. */
    deferred = new Set(blocked.map((item) => item.conversation.id));
    scheduled.shift()!.callback();
    await until(() => structuredStartupDeferral()?.fencedReceipts === 0, "the re-probe pass");
    expect(selected).toEqual([]); // No unrelated adoption during deferred recovery.
    retainedRows();
    expect(receiptState(fencedLaunch)).toBe("failed");
    expect(receiptState(freeLaunch)).toBe("failed");
    expect(structuredStartupDeferral()).toMatchObject({
      message: "pipeline startup evidence is unresolved; deferred 2 host(s)",
      nextProbeMs: 1_000,
    });
    expect(scheduled.map((item) => item.delayMs)).toEqual([1_000]);

    /* Positive death: the pass admits every row and the probe ends. */
    deferred = new Set();
    selected.length = 0;
    scheduled.shift()!.callback();
    await until(() => structuredStartupDeferral() === null, "the admitting pass");
    expect(new Set(selected).size).toBe(2);
    expect(scheduled).toEqual([]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test.each(["settled", "deferred"] as const)("startup skips a newly %s host under a short claim lease and reaches ready", async (changed) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-claim-race-"));
  const { registry, conversation } = structuredRestartFixture(directory, "codex", "unhosted");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  let fenced = false;
  let claimAttempted = false;
  const before = structuredClone(registry.readOnlySnapshot().entries);
  try {
    await runStructuredHostStartup(() => adoptStructuredHostsAtStartup({
      registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
      refreshTranscriptState: async () => {},
      pipelineEvidence: () => ({ settled: new Set(changed === "settled" && fenced ? [conversation.id] : []), deferred: new Set(changed === "deferred" && fenced ? [conversation.id] : []) }),
      adopt: async (received, _options, _env, _filter, _processed, hooks) => {
        // A close records its survivor after selection, before the writer claim.
        fenced = true;
        claimAttempted = true;
        const entry = Object.values(received.readOnlySnapshot().entries)[0]!;
        expect(await hooks!.claimHost!(entry, { pid: process.pid, startIdentity: "fixture-owner" })).toBeNull();
        expect(_filter!(entry)).toBe(false);
        return [];
      },
      adoptClaude: async () => [],
      schedule: () => ({ unref() {} }),
    }), () => {}, { schedule: () => ({ unref() {} }) });
    expect(claimAttempted).toBe(true);
    expect(structuredStartupStatus()?.state).toBe("ready");
    expect(registry.readOnlySnapshot().entries).toEqual(before);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["dead", "live"] as const)("settled archived Codex handoff with a %s entry completes its first startup pass", async (status) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-settled-handoff-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = directory;
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = "aaaaaaaa-1111-0111-0111-aaaaaaaaaaaa";
  const { conversation } = addStructuredRestartConversation(registry, directory, { sessionId, status, turn: "idle" });
  const entry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  // Read-only incident shape: settled archived attempt, structured entry and
  // a handoff. Selection allows owed work before checking stage settlement.
  registry.upsert({ ...entry, pendingAction: "handoff" });
  const healthyId = "bbbbbbbb-2222-0222-0222-bbbbbbbbbbbb";
  addStructuredRestartConversation(registry, directory, { sessionId: healthyId, status: "live", turn: "busy" });
  const role = { roleId: null, engine: "codex" as const, model: "gpt-5.6-sol", effort: "high" as const, access: "read-write" as const, promptScaffold: null };
  const pipeline = buildPipeline({ id: "fixture-archived", task: "settled handoff", project: "fixture", repoDir: directory,
    stages: [{ id: "build", kind: "run", prompt: "build", next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: "2026-08-30T00:00:00.000Z" });
  pipeline.state = "closed";
  pipeline.cursor = null;
  pipeline.closedAt = "2026-08-30T01:00:00.000Z";
  pipeline.runs[0]!.attempts.push({ n: 1, state: "passed", effectiveRole: role, launchId: null,
    conversationId: conversation.id, sessionId, agentPath: entry.artifactPath, paneId: null, flowId: null,
    startedAt: pipeline.createdAt, completedAt: pipeline.closedAt, input: null, activatedBy: null, output: null, verdict: null, error: null });
  fs.writeFileSync(path.join(directory, "pipelines.json"), JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION, pipelines: [] }));
  fs.writeFileSync(path.join(directory, "pipelines-archive.json"), JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION, pipelines: [pipeline] }));
  expect(loadPipelinesForStartup()).toHaveLength(1);
  const launched: string[] = [];
  const failures: string[] = [];
  let retries = 0;
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [], refreshTranscriptState: async () => {},
    resolveCodexOwner: () => null, adoptClaude: async () => [],
    adopt: (received, options, env, filter, processed, hooks) => adoptCodexRegistryHosts(received, options, env, filter, processed, {
      ...hooks,
      adoptHost: (async (id: string) => {
        launched.push(id);
        return Object.assign(new FakeEngineHost(createFakeDeliveryLedger(), {
          status: "idle", sessionKey: id, endpoint: "fake:startup", pid: null, processStartIdentity: null,
          eventCursor: 0, protocolVersion: "fixture", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
        }), { setWriterFence: () => {}, onStateChange: () => () => {} });
      }) as never,
    }),
  };
  try {
    await runStructuredHostStartup(() => adoptStructuredHostsAtStartup(dependencies).catch((error) => {
      failures.push(error.message);
      throw error;
    }), () => {}, {
      schedule: () => { retries += 1; return { unref() {} }; },
    });
    expect(failures).toEqual([]);
    expect(retries).toBe(0);
    expect(structuredStartupStatus()?.state).toBe("ready");
    expect(launched).toEqual([sessionId, healthyId]);
    await adoptStructuredHostsAtStartup(dependencies);
    expect(launched).toHaveLength(2);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("startup retry logs the error and host key and exposes its failure category", async () => {
  const logged: unknown[][] = [];
  const failure = Object.assign(new RuntimeHostUnavailableError("host claim dependency unavailable"), { hostKey: "codex:fixture-host" });
  await runStructuredHostStartup(async () => { throw failure; }, (...args) => { logged.push(args); }, {
    jitterRatio: 0, schedule: () => ({ unref() {} }),
  });
  expect(logged[0]?.[1]).toMatchObject({ message: failure.message, hostKey: failure.hostKey, category: "runtime-host-unavailable" });
  expect(structuredStartupStatus()).toMatchObject({ state: "failed", failureCategory: "runtime-host-unavailable" });
  await runStructuredHostStartup(async () => {});
  expect(structuredStartupStatus()?.failureCategory).toBeNull();
});

test("Viewer startup reports each failure at the phase of its own attempt", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-retry-phase-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const generation = Promise.withResolvers<string>();
  const probing = Promise.withResolvers<void>();
  const firstRetry = Promise.withResolvers<() => void>();
  const secondRetry = Promise.withResolvers<() => void>();
  const abort = new AbortController();
  const started = Date.parse("2026-11-01T10:00:00Z");
  let attempts = 0, clock = 0;
  const time = spyOn(performance, "now").mockImplementation(() => clock);
  setSystemTime(started);
  const client = {
    ...runtimeJournalClient(journal),
    startupGeneration: async () => {
      if (attempts === 2) {
        probing.resolve();
        return await generation.promise;
      }
      return "fixture-generation";
    },
  };
  const dependencies: StructuredStartupDependencies = {
    registry, client, signal: abort.signal,
    refreshTranscriptState: async () => {
      if (attempts === 1) throw new StructuredStartupDeadlineError("structured startup read deadline exceeded");
    },
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
    adopt: async () => [],
    adoptClaude: async () => [],
  };
  const completion = runStructuredHostStartup(() => {
    attempts++;
    return adoptStructuredHostsAtStartup(dependencies);
  }, () => {}, {
    signal: abort.signal, waitUntilReady: true, initialRetryMs: 1000, jitterRatio: 0,
    schedule: callback => {
      if (attempts === 1) firstRetry.resolve(callback);
      if (attempts === 2) secondRetry.resolve(callback);
      return {};
    },
  });
  void completion.catch(() => {});
  try {
    const retryGeneration = await firstRetry.promise;
    expect(structuredStartupStatus()).toMatchObject({ state: "failed", failurePhase: "refreshing transcripts",
      deadline: "structured startup read deadline exceeded", nextRetryAt: new Date(started + 1000).toISOString() });
    setSystemTime(started + 1000);
    retryGeneration();
    await probing.promise;
    expect(structuredStartupStatus()).toMatchObject({ state: "failed", phase: "probing runtime host generation",
      failurePhase: "refreshing transcripts", deadline: "structured startup read deadline exceeded", nextRetryAt: null });
    clock += STRUCTURED_STARTUP_PASS_DEADLINE_MS;
    generation.resolve("fixture-generation");
    const retry = await secondRetry.promise;
    expect(structuredStartupStatus()).toMatchObject({ state: "failed", phase: "probing runtime host generation",
      failurePhase: "probing runtime host generation", deadline: "structured startup pass deadline exceeded",
      completedHosts: 0, totalHosts: null, hostKey: null, nextRetryAt: new Date(started + 3000).toISOString() });
    setSystemTime(started + 3000);
    retry();
    await completion;
    expect(structuredStartupStatus()).toMatchObject({ state: "ready", failurePhase: null, deadline: null, nextRetryAt: null });
  } finally {
    generation.resolve("fixture-generation");
    abort.abort();
    await completion.catch(() => {});
    time.mockRestore();
    setSystemTime();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["codex", "claude"] as const)("production %s claim failures retain their host key in the startup retry log", async (engine) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-claim-diagnostic-"));
  const { registry, sessionId } = structuredRestartFixture(directory, engine, "unhosted");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const claim = spyOn(registry, "claimStructuredHost").mockImplementation(() => {
    throw new RuntimeHostUnavailableError("claim authority unavailable");
  });
  const logged: unknown[][] = [];
  try {
    await runStructuredHostStartup(() => adoptStructuredHostsAtStartup({
      registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [], refreshTranscriptState: async () => {},
    }), (...args) => { logged.push(args); }, { schedule: () => ({ unref() {} }) });
    expect(logged[0]?.[1]).toMatchObject({ message: "claim authority unavailable", hostKey: `${engine}:${sessionId}` });
  } finally {
    claim.mockRestore();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a host deferred during reconciliation is retained while startup reaches ready", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-reconciliation-fence-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId: "cccccccc-3333-0333-0333-cccccccccccc", engine: "claude", status: "live", turn: "terminal",
  });
  const before = structuredClone(registry.readOnlySnapshot().entries);
  let deferred = false;
  try {
    await runStructuredHostStartup(() => adoptStructuredHostsAtStartup({
      registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      pipelineEvidence: () => ({ settled: new Set<string>(), deferred: new Set(deferred ? [conversation.id] : []) }),
      adopt: async () => [], adoptClaude: async () => { deferred = true; return []; },
      schedule: () => ({ unref() {} }),
    }), () => {}, { schedule: () => ({ unref() {} }) });
    expect(structuredStartupStatus()?.state).toBe("ready");
    expect(registry.readOnlySnapshot().entries).toEqual(before);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a host raised at start reads its Telegram grant again before the token is handed over", () => {
  const key = { engine: "claude" as const, sessionId: "telegram-grant-recheck" };
  const granted = { key, launchProfile: { mcpServers: ["viewer", "telegram"] } } as never as Parameters<typeof startupTelegramGrantCheck>[1];
  let current: unknown = granted;
  const registry = { readOnlySnapshot: () => ({ entries: current ? { [`${key.engine}:${key.sessionId}`]: current } : {} }) } as never as Parameters<typeof startupTelegramGrantCheck>[0];
  const check = startupTelegramGrantCheck(registry, granted)!;
  expect(() => check()).not.toThrow();
  /* Withdrawn while the launch waited for the connection. */
  current = { key, launchProfile: { mcpServers: ["viewer"] } };
  expect(() => check()).toThrow(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
  current = null;
  expect(() => check()).toThrow(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
  /* A host that holds no grant has nothing to re-read. */
  expect(startupTelegramGrantCheck(registry, { key, launchProfile: { mcpServers: ["viewer"] } } as never)).toBeUndefined();
});

for (const engine of ["claude", "codex"] as const) for (const change of ["the grant is withdrawn", "a teammate writes", "the owner writes"] as const) test(`a ${engine} host raised at start re-reads who may use Telegram: ${change} while it reconnects`, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-telegram-"));
  const previousStateDirectory = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  resetTeamStoreForTests();
  const registryPath = path.join(directory, "agent-registry.json");
  const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
  const home = path.join(directory, "account");
  const transcriptRoot = path.join(home, engine === "claude" ? "projects" : "sessions");
  fs.mkdirSync(transcriptRoot, { recursive: true });
  const sessionId = crypto.randomUUID();
  const artifactPath = path.join(transcriptRoot, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, JSON.stringify({ sessionId }) + "\n");
  /* A seat the operator started: the grant on its row is a real one. */
  const begun = beginLegacySpawnFixture(registry, { engine, cwd: directory, role: "orchestrator",
    origin: { kind: "operator" }, launchProfile: { mcpServers: ["viewer", "telegram"] } });
  if (begun.kind !== "created") throw new Error("seat reservation failed");
  if (registry.settleSpawn(begun.receipt.launchId, { key: { engine, sessionId }, artifactPath, cwd: directory,
    accountId: "account", status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
  }).kind !== "settled") throw new Error("seat settlement failed");
  const entryId = `${engine}:${sessionId}`;
  expect(registry.readOnlySnapshot().entries[entryId]?.launchProfile?.mcpServers).toEqual(["viewer", "telegram"]);
  const withdraw = () => {
    const file = JSON.parse(fs.readFileSync(registryPath, "utf8")) as {
      entries: Record<string, { launchProfile: { mcpServers: string[] } }>;
      conversations: Record<string, { generations: { launchProfile: { mcpServers: string[] } }[] }> };
    file.entries[entryId]!.launchProfile.mcpServers = ["viewer"];
    file.conversations[begun.receipt.conversationId]!.generations.at(-1)!.launchProfile.mcpServers = ["viewer"];
    fs.writeFileSync(registryPath, JSON.stringify(file));
  };
  /* A credential is stored and the last health check failed. The check the
     start waits for brings the connection back, and the grant is withdrawn
     while it runs. */
  const session = saveTelegramSession("placeholder-session-for-telegram-startup-test");
  const record = (status: "connected" | "error") => writeTelegramConnection({ version: 1, status,
    credentialRef: session.credentialRef, identity: null, lastHealthCheckAt: null,
    errorCode: status === "error" ? "connector_failed" : null, identityIdUpgradedAt: null });
  record("error");
  const repair = { checks: 0 };
  setTelegramLaunchRepairForTests({
    healthCheck: async () => {
      repair.checks += 1;
      if (change === "the grant is withdrawn") withdraw();
      else {
        for (const role of ["owner", "member"] as const) teamStore().insertMember({ id: `m_${role}`, name: role, role, status: "active",
          color: "teal", telegram: null, createdAt: "2026-01-01T00:00:00.000Z", createdBy: "claim", revokedAt: null });
        teamStore().admitConversationMember(begun.receipt.conversationId, change === "a teammate writes" ? "m_member" : "m_owner");
      }
      record("connected");
    },
    waitMs: 2_000,
    cooldownMs: 0,
  });
  const reached = { engine: false, tokenPresent: false };
  const spawnProcess = (_binary: string, _args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    reached.engine = true;
    reached.tokenPresent = Boolean(options.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV]);
    throw new Error("synthetic engine stopped after launch capture");
  };
  let refusal = "";
  /* The options are the ones the start builds for this row; only the engine
     process behind the real host is synthetic. */
  const raise = async (start: () => Promise<unknown>) => {
    try { await start(); } catch (error) { refusal = error instanceof Error ? error.message : String(error); }
    return [];
  };
  try {
    await adoptStructuredHostsAtStartup({
      registry,
      client: null,
      orchestratorSeats: () => [],
      refreshTranscriptState: async () => {},
      resolveCodexOwner: () => ({ home, kind: "managed" }),
      resolveClaudeOwner: () => ({ home, kind: "managed", transcriptRoot, env: { NODE_ENV: "test", HOME: directory } }),
      adopt: async (received, optionsFor) => engine !== "codex" ? [] : raise(async () => CodexAppServerHost.adopt(sessionId, {
        ...await optionsFor(received.readOnlySnapshot().entries[`codex:${sessionId}`]!),
        readProtocolVersion: () => SUPPORTED_CODEX_VERSIONS[0]!,
        spawnProcess: spawnProcess as never,
      })),
      adoptClaude: async (received, optionsFor) => engine !== "claude" ? [] : raise(async () => ClaudeStreamBrokerHost.adopt(sessionId, {
        ...await optionsFor(received.readOnlySnapshot().entries[`claude:${sessionId}`]!),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: spawnProcess as never,
      })),
    });
  } finally {
    setTelegramLaunchRepairForTests(null);
    deleteTelegramSession();
    clearTelegramConnection();
    resetTeamStoreForTests();
    if (previousStateDirectory === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousStateDirectory;
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  expect(repair.checks).toBe(1);
  if (change === "the grant is withdrawn") {
    expect(refusal).toBe(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
    expect(reached).toEqual({ engine: false, tokenPresent: false });
  } else {
    expect(refusal).toBe("synthetic engine stopped after launch capture");
    expect(reached).toEqual({ engine: true, tokenPresent: change === "the owner writes" });
  }
});

/* docs/design/delivery-progress-and-drain.md, P19 and B2: startup's
   continuations are accepted sends like any other. Each is reserved and
   recorded before its command leaves the process, a retry has its row and
   record before the retry command, and one host's admission never waits for
   another's. */
async function withProgressStore<T>(directory: string, now: () => number, run: (store: InstanceType<typeof import("./deliveryProgress").DeliveryProgressStore>) => Promise<T>): Promise<T> {
  const { DeliveryProgressStore, setDeliveryProgressStoreForTests } = await import("./deliveryProgress");
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  const store = new DeliveryProgressStore(null, now);
  setDeliveryProgressStoreForTests(store);
  try {
    return await run(store);
  } finally {
    setDeliveryProgressStoreForTests(null);
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
  }
}

test("a continuation whose admission reply is lost is recorded at once, stalls within the bound, recovers under its original key and reaches the host once", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-continuation-lost-reply-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "11111111-5555-0555-0555-111111111111";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId, status: "live", turn: "busy", activeTurnRef: "turn-cut-before-lost-reply",
    transcriptRecords: [{ timestamp: "2026-07-20T11:47:00.000Z", payload: { type: "task_started" } }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  let clock = Date.now();
  let unavailable = false;
  let lostReplies = 0;
  const refuse = () => { throw new RuntimeHostUnavailableError("runtime host is unavailable"); };
  const base = runtimeJournalClient(journal);
  const client = {
    ...base,
    command: async (command: Parameters<RuntimeJournal["executeOperation"]>[0]) => {
      const result = journal.executeOperation(command);
      if (command.operationId?.startsWith("recovery-continuation-") && lostReplies === 0) {
        lostReplies += 1;
        unavailable = true;
        return refuse();
      }
      return result;
    },
    operationStatus: async (operationId: string, options?: { currentRetryLeaf?: boolean }) => unavailable ? refuse() : base.operationStatus(operationId, options),
    effectBatch: async (kinds: Parameters<RuntimeJournal["effectBatch"]>[1], afterEventSeq?: number) => unavailable ? refuse() : journal.effectBatch(100, kinds, afterEventSeq),
  } as RuntimeHostClient;
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  const startup = () => adoptStructuredHostsAtStartup({
    registry, client,
    adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
    adoptClaude: async () => [],
  });
  try {
    await withProgressStore(directory, () => clock, async (progress) => {
      await startup().catch(() => {});
      const operationId = `recovery-continuation-${sessionId}-${registry.snapshot().entries[`codex:${sessionId}`]!.claimEpoch}`;
      expect(lostReplies).toBe(1);
      expect(journal.operationResult(operationId)?.receipt.status).toBe("queued");
      /* Reserved, owned and recorded under the original key from the start. */
      expect(registry.snapshot().deliveryOperationOwners[operationId]).toMatchObject({ clientMessageId: operationId, terminalState: null });
      const record = progress.get(operationId)!;
      /* The turn it continues was running, so its deadline is the in-turn ceiling. */
      expect(record).toMatchObject({ originalKey: operationId, waitReason: "evidence-unreadable", attempt: 1, terminal: null, deadlinePolicy: "in-turn-ceiling" });
      expect(record.deadlineAt).not.toBeNull();
      expect(ledger.writes).toEqual([]);

      /* The stall shows within the bound while the journal stays unreadable. */
      const { StructuredDeliveryQueue } = await import("./structuredDeliveryQueue");
      const watchdog = new StructuredDeliveryQueue({ effects: async () => refuse(), transition: async () => {}, progress },
        () => null, undefined, undefined, undefined, undefined, undefined, undefined, { stallMs: 4_000, now: () => clock });
      clock += 4_000;
      await watchdog.tick();
      expect(progress.get(operationId)!.stalledSince).not.toBeNull();

      /* Reads return: the next pass finds the operation, sends nothing new,
         and the queue hands it over once under the original key. */
      unavailable = false;
      clock = Date.now();
      await startup();
      /* The queue's own backoff after the failed listings decides when. */
      await waitFor(() => ledger.writes.length === 1, 20_000);
      await startup();
      await Bun.sleep(50);
      expect(ledger.writes.map((write) => write.id)).toEqual([operationId]);
    });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

test("one host's unanswered continuation admission holds no other host's", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-continuation-lanes-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessions = ["11111111-6666-0666-0666-111111111111", "11111111-7777-0777-0777-111111111111"];
  for (const sessionId of sessions) {
    const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
      sessionId, status: "live", turn: "busy", activeTurnRef: `turn-cut-${sessionId}`,
      transcriptRecords: [{ timestamp: "2026-07-20T11:47:00.000Z", payload: { type: "task_started" } }],
    });
    projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  }
  const firstEntered = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  let pass: ReturnType<typeof adoptStructuredHostsAtStartup> | undefined;
  const base = runtimeJournalClient(journal);
  const client = {
    ...base,
    command: async (command: Parameters<RuntimeJournal["executeOperation"]>[0]) => {
      if (command.operationId?.includes(sessions[0]!)) {
        firstEntered.resolve();
        await firstRelease.promise;
      }
      const result = journal.executeOperation(command);
      if (command.operationId?.includes(sessions[1]!)) secondEntered.resolve();
      return result;
    },
  } as RuntimeHostClient;
  const ledgers = sessions.map(() => createFakeDeliveryLedger());
  const hosts = ledgers.map((ledger) => Object.assign(new ObservedDeliveryHost(ledger), { onStateChange: () => () => {} }));
  try {
    pass = adoptStructuredHostsAtStartup({
      registry, client,
      adopt: async () => sessions.map((sessionId, index) => ({ key: { engine: "codex" as const, sessionId }, host: hosts[index] as never })),
      adoptClaude: async () => [],
    });
    // Both admissions must be observed while the first answer is still held.
    // A serialized implementation cannot reach the second handshake.
    await Promise.race([
      Promise.all([firstEntered.promise, secondEntered.promise]),
      pass.then(() => { throw new Error("startup ended before both admissions"); }),
    ]);
    firstRelease.resolve();
    await pass;
    await Promise.all(hosts.map(host => host.sent.promise));
    expect(ledgers.map(ledger => ledger.writes.length)).toEqual([1, 1]);
  } finally {
    firstRelease.resolve();
    // Finish the caller before retiring the controller or closing its journal,
    // including when an assertion failed while the first answer was held.
    await pass?.catch(() => {});
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

test("a continuation retry has its row and record before the retry command, even for a continuation older code left in the journal only, and a lost retry reply converges on the same leaf once", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-continuation-retry-row-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "11111111-8888-0888-0888-111111111111";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId, status: "live", turn: "busy", activeTurnRef: "turn-cut-before-retry-row",
    transcriptRecords: [{ timestamp: "2026-07-20T11:47:00.000Z", payload: { type: "task_started" } }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  /* The shape older code left: admitted to the journal only, then failed. */
  const failedOperationId = `recovery-continuation-${sessionId}-3`;
  journal.executeOperation({
    kind: "send", operationId: failedOperationId, idempotencyKey: failedOperationId, conversationId: conversation.id,
    text: "Continue the interrupted turn from the transcript.", policy: "queue", turnId: null,
  });
  journal.transitionOperation(failedOperationId, "delivering");
  journal.transitionOperation(failedOperationId, "failed", { reason: "successor socket closed" });
  expect(registry.snapshot().deliveryOperationOwners[failedOperationId]).toBeUndefined();
  const { terminalRetryOperationId } = await import("./contracts");
  const retryOperationId = terminalRetryOperationId(failedOperationId);
  const seenBeforeRetry: { row: boolean; record: boolean }[] = [];
  let lost = 0;
  const base = runtimeJournalClient(journal);
  let progressRef: { get(operationId: string): unknown } | null = null;
  const client = {
    ...base,
    retryOperation: async (operationId: string, key?: string, options?: Parameters<RuntimeJournal["retryOperation"]>[2]) => {
      seenBeforeRetry.push({
        row: Boolean(registry.snapshot().deliveryOperationOwners[retryOperationId]),
        record: Boolean(progressRef?.get(retryOperationId)),
      });
      const result = journal.retryOperation(operationId, key, options);
      if (lost === 0) { lost += 1; throw new RuntimeHostUnavailableError("runtime host is unavailable"); }
      return result;
    },
  } as RuntimeHostClient;
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  const startup = () => adoptStructuredHostsAtStartup({
    registry, client,
    adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
    adoptClaude: async () => [],
  });
  try {
    await withProgressStore(directory, Date.now, async (progress) => {
      progressRef = progress;
      await startup().catch(() => {});
      expect(seenBeforeRetry).toEqual([{ row: true, record: true }]);
      expect(registry.snapshot().deliveryOperationOwners[retryOperationId]).toMatchObject({
        retryOfOperationId: failedOperationId, clientMessageId: failedOperationId,
      });
      /* The journal had admitted it: the queue continued the same record. */
      expect(progress.get(retryOperationId)).toMatchObject({ originalKey: failedOperationId, deadlinePolicy: "in-turn-ceiling" });
      await startup();
      await waitFor(() => ledger.writes.length === 1, 500);
      await startup();
      await Bun.sleep(50);
      expect(seenBeforeRetry).toHaveLength(1);
      expect(ledger.writes.map((write) => write.id)).toEqual([retryOperationId]);
      expect(journal.snapshot().recentOperations.filter((receipt) => receipt.retryOfOperationId === failedOperationId)).toHaveLength(1);
    });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("one seat's unanswered interruption continuation holds no other seat's", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-obligation-lanes-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const ledgers = new Map<string, ReturnType<typeof createFakeDeliveryLedger>>();
  const delivered: Promise<void>[] = [];
  const isolatedEnvironment = {
    HOME: path.join(directory, "home"),
    XDG_CONFIG_HOME: path.join(directory, "config"),
    LLV_STATE_DIR: path.join(directory, "state"),
    TMPDIR: path.join(directory, "tmp"),
  };
  const previousEnvironment = Object.fromEntries(Object.keys(isolatedEnvironment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, isolatedEnvironment);
  for (const value of Object.values(isolatedEnvironment)) fs.mkdirSync(value, { recursive: true });
  const addSeat = (project: string, sessionId: string) => {
    const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
      engine: "codex", sessionId, status: "live", turn: "busy",
      transcriptRecords: openTurnRecords("codex"), transcriptSuffix: "\n",
    });
    const entry = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
    registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: { pid: 2_000_000_011, startIdentity: `pre-restart-${sessionId}` } } });
    const requestId = `seat_${project}`;
    beginOrchestratorSeatIntent({ project, mandate: "run the checkpoint loop", clientRequestId: requestId, mode: "existing" });
    completeOrchestratorSeatIntent({ project, clientRequestId: requestId, conversationId: conversation.id, path: artifactPath });
    return conversation;
  };
  const firstEntered = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  let pass: ReturnType<typeof adoptStructuredHostsAtStartup> | undefined;
  try {
    const first = addSeat("seat-hung", "25400000-0000-0000-0000-000000000001");
    const second = addSeat("seat-free", "25400000-0000-0000-0000-000000000002");
    const durableSeats = activeOrchestratorSeats();
    const base = runtimeJournalClient(journal);
    const client = {
      ...base,
      command: async (command: Parameters<RuntimeJournal["executeOperation"]>[0]) => {
        if (command.conversationId === first.id && command.idempotencyKey.startsWith("interruption-continuation-")) {
          firstEntered.resolve();
          await firstRelease.promise;
        }
        const result = journal.executeOperation(command);
        if (command.conversationId === second.id && command.idempotencyKey.startsWith("interruption-continuation-")) secondEntered.resolve();
        return result;
      },
    } as RuntimeHostClient;
    const adopt = async (received: AgentRegistry, shouldAdopt: StructuredHostAdoptionFilter) =>
      Object.values(received.readOnlySnapshot().entries).flatMap((entry) => {
        if (entry.key.engine !== "codex" || !entry.structuredHost || !shouldAdopt(entry)) return [];
        const keyId = `codex:${entry.key.sessionId}`;
        const processIdentity = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
        const claimed = received.claimStructuredHost(entry.key, processIdentity, { allowUnhosted: true });
        if (!claimed?.structuredHost || !claimed.claimOwner) throw new Error(`seat host claim was unavailable: ${keyId}`);
        received.setStructuredHostClaimed(entry.key, { ...claimed.structuredHost, endpoint: `fake:recovered-${keyId}`, process: processIdentity },
          "idle", claimed.claimOwner, claimed.claimEpoch);
        const ledger = createFakeDeliveryLedger();
        ledgers.set(keyId, ledger);
        const host = Object.assign(new ObservedDeliveryHost(ledger), { onStateChange: () => () => {} });
        delivered.push(host.sent.promise);
        return [{ key: entry.key, host: host as never }];
      });
    pass = adoptStructuredHostsAtStartup({
      registry, client,
      orchestratorSeats: () => durableSeats,
      adopt: async (received, _optionsFor, _env, shouldAdopt = () => true) => adopt(received, shouldAdopt) as never,
      adoptClaude: async () => [],
    });
    // Both admissions must be observed while the first answer is still held.
    // A serialized implementation cannot reach the second handshake.
    await Promise.race([
      Promise.all([firstEntered.promise, secondEntered.promise]),
      pass.then(() => { throw new Error("startup ended before both admissions"); }),
    ]);
    firstRelease.resolve();
    await pass;
    expect(delivered).toHaveLength(2);
    await Promise.all(delivered);
    expect([...ledgers.values()].flatMap((ledger) => ledger.writes)).toHaveLength(2);
  } finally {
    firstRelease.resolve();
    // Finish the caller before retiring the controller or closing its journal,
    // including when an assertion failed while the first answer was held.
    await pass?.catch(() => {});
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

/* docs/design/delivery-progress-and-drain.md, P19b and A2, rule (a) step 4:
   a later startup pass that finds the retry's row already written carries on
   the record a startup pass wrote, and leaves one the queue leads as it
   stands, its phase, clocks and stall included. */
test("a repeated startup retry leaves the record the queue leads as it stands before its retry command, and the retry reaches the host once", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-startup-retry-queue-led-"));
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const sessionId = "11111111-8899-0899-0899-111111111111";
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    sessionId, status: "live", turn: "busy", activeTurnRef: "turn-cut-before-queue-led-retry",
    transcriptRecords: [{ timestamp: "2026-07-20T11:47:00.000Z", payload: { type: "task_started" } }],
  });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  projectHostedRestart(journal, "codex", conversation.id, sessionId, directory, artifactPath);
  const failedOperationId = `recovery-continuation-${sessionId}-3`;
  journal.executeOperation({
    kind: "send", operationId: failedOperationId, idempotencyKey: failedOperationId, conversationId: conversation.id,
    text: "Continue the interrupted turn from the transcript.", policy: "queue", turnId: null,
  });
  journal.transitionOperation(failedOperationId, "delivering");
  journal.transitionOperation(failedOperationId, "failed", { reason: "successor socket closed" });
  const { terminalRetryOperationId } = await import("./contracts");
  const retryOperationId = terminalRetryOperationId(failedOperationId);
  let clock = Date.now();
  let progressRef: InstanceType<typeof import("./deliveryProgress").DeliveryProgressStore> | null = null;
  const atRetry: unknown[] = [];
  let reachJournal = false;
  const base = runtimeJournalClient(journal);
  const client = {
    ...base,
    retryOperation: async (operationId: string, key?: string, options?: Parameters<RuntimeJournal["retryOperation"]>[2]) => {
      atRetry.push(structuredClone(progressRef?.get(retryOperationId) ?? null));
      /* The first reply is lost before the journal saw the retry. */
      if (!reachJournal) throw new RuntimeHostUnavailableError("runtime host is unavailable");
      return journal.retryOperation(operationId, key, options);
    },
  } as RuntimeHostClient;
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  const startup = () => adoptStructuredHostsAtStartup({
    registry, client,
    adopt: async () => [{ key: { engine: "codex", sessionId }, host: host as never }],
    adoptClaude: async () => [],
  });
  try {
    await withProgressStore(directory, () => clock, async (progress) => {
      progressRef = progress;
      await startup().catch(() => {});
      const own = structuredClone(progress.get(retryOperationId)!);
      expect(own).toMatchObject({ waitReason: "evidence-unreadable", executorId: null, terminal: null });
      /* A second pass carries on its own record without restarting its clocks. */
      clock += 2_000;
      await startup().catch(() => {});
      expect(progress.get(retryOperationId)).toMatchObject({ waitReason: "evidence-unreadable", phaseSince: own.phaseSince, attempt: own.attempt + 1 });
      /* Now a queue leads it, and its hand-over outlived the bound. */
      progress.note(retryOperationId, conversation.id, { waitReason: "dispatching", detail: "handing the message to the host", executorId: "queue-executor", nextWakeMs: 30_000 });
      clock += 5_000;
      progress.stalled(retryOperationId);
      const led = structuredClone(progress.get(retryOperationId)!);
      expect(led.stalledSince).not.toBeNull();
      clock += 2_000;
      reachJournal = true;
      await startup();
      expect(atRetry.at(-1)).toEqual(led);
      await waitFor(() => ledger.writes.length === 1, 500);
      await startup();
      await Bun.sleep(50);
      expect(ledger.writes.map((write) => write.id)).toEqual([retryOperationId]);
      expect(journal.snapshot().recentOperations.filter((receipt) => receipt.retryOfOperationId === failedOperationId)).toHaveLength(1);
    });
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test("D1 records the seat cut before reaping a proven-dead Claude host's surviving tool", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-before-reap-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = ["f2000000", "0000", "4000", "8000", "000000000001"].join("-");
  const key = { engine: "claude" as const, sessionId };
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId, status: "live", turn: "busy", activeTurnRef: "tool-turn",
    transcriptRecords: recentClaudeRecords("tool-call"), transcriptSuffix: "\n",
  });
  projectHostedRestart(journal, "claude", conversation.id, sessionId, directory, artifactPath, "running");
  const operatorOperationId = "pre-capture-message";
  const operatorDelivery = registry.holdDelivery(conversation.id, "pre-capture-message", operatorOperationId, "text", [], null,
    { operationId: operatorOperationId, kind: "send", policy: "queue" });
  expect(journal.executeOperation({ kind: "send", operationId: operatorOperationId, idempotencyKey: operatorOperationId,
    conversationId: conversation.id, text: operatorDelivery.text, policy: "queue" }).receipt.status).toBe("queued");
  const native = await orphanWriterTree();
  const nativeIdentity = native.engine;
  const entry = registry.readOnlySnapshot().entries[`claude:${sessionId}`]!;
  registry.upsert({ ...entry, claimOwner: `structured-host:${JSON.stringify({ pid: 2_000_000_001, startIdentity: "dead-viewer" })}`,
    structuredHost: { ...entry.structuredHost!, process: nativeIdentity } });
  expect(registry.recordStructuredTerminationSurvivors(key, nativeIdentity, [native.tool])).toBeTrue();
  native.child.kill("SIGTERM");
  await waitFor(() => !native.engineAlive(), 5_000);
  expect(native.toolAlive()).toBeTrue();
  const seat = { project: "pre-reap-seat", state: "active", conversationId: conversation.id, path: artifactPath, seatEpoch: 7 } as OrchestratorSeat;
  const cuts = () => interruptionObligationStore(interruptionObligationDirectory(registry.filename)).list();
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {}, setWriterFence: () => {}, onEvent: () => () => {} });
  const reaping: { cuts: ReturnType<typeof cuts> | null } = { cuts: null };
  const deps: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [seat],
    adopt: async () => [], resolveClaudeOwner: () => null,
    adoptClaude: (store, optionsFor, env, shouldAdopt, processed, hooks) => adoptClaudeRegistryHosts(store, optionsFor,
      { ...env, NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" }, shouldAdopt, processed, {
        ...hooks,
        orphanStop: { signal: (identity, signal) => {
          reaping.cuts ??= cuts();
          process.kill(identity, signal);
        } },
        adoptHost: async () => host as never,
      }),
  };
  try {
    await adoptStructuredHostsAtStartup(deps);
    expect(native.toolAlive()).toBeFalse();
    expect(await native.stillWriting()).toBeFalse();
    expect(registry.hostEntry(key)?.structuredTerminationSurvivors).toBeUndefined();
    expect(reaping.cuts).toEqual([expect.objectContaining({ state: "owed", owner: expect.objectContaining({ pid: nativeIdentity.pid }),
      claimEpoch: 3, seat: { project: seat.project, seatEpoch: 7 }, turnRef: "tool-turn" })]);
    await waitFor(() => ledger.writes.some(write => write.id === operatorOperationId));
    expect(ledger.writes.filter(write => write.id === operatorOperationId)).toHaveLength(1);
    expect(journal.operationResult(operatorOperationId)?.receipt.status).toBe("delivered");
    expect(journal.snapshot().recentOperations.filter(receipt =>
      receipt.idempotencyKey.startsWith("interruption-continuation-"))).toHaveLength(0);
    await adoptStructuredHostsAtStartup(deps);
    expect(ledger.writes.map(write => write.id)).toEqual([operatorOperationId]);
    expect(cuts()).toEqual([expect.objectContaining({ state: "discharged",
      resolution: "a newer message already resumed the conversation" })]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    await native.stop();
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test.each(["queued", "delivering", "uncertain", "failed-unknown", "failed", "delivered", "turn-started", "steered"] as const)(
  "REVIEW D2 newer %s send settles the cut only with delivery evidence", async (status) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-pending-cut-"));
  const filename = path.join(directory, "registry.json");
  let registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = ["f2000000", "0000", "4000", "8000", "000000000002"].join("-");
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId, status: status === "failed" ? "dead" : "live", turn: "busy", activeTurnRef: "cut-turn",
    transcriptRecords: recentClaudeRecords("tool-call"), transcriptSuffix: "\n",
  });
  const seat = { project: "pending-cut-seat", state: "active", conversationId: conversation.id, path: artifactPath, seatEpoch: 8 } as OrchestratorSeat;
  const store = interruptionObligationStore(interruptionObligationDirectory(filename));
  const { obligation } = store.record({ conversationId: conversation.id, engine: "claude", hostKey: `claude:${sessionId}`,
    path: artifactPath, owner: null, claimEpoch: 3, turnRef: "cut-turn", boundary: "release-cut", reason: "viewer-release",
    recordedAt: new Date(Date.now() - 2_000).toISOString(), checkpoint: { lastEventKind: "tool-call", lastEventAt: Date.now() - 60_000 },
    seat: { project: seat.project, seatEpoch: 8 } });
  projectHostedRestart(journal, "claude", conversation.id, sessionId, directory, artifactPath);
  const operationId = "newer-seat-message";
  const newer = registry.holdDelivery(conversation.id, "operator follow-up", operationId, "text", [], null, { operationId, kind: "send", policy: "queue" });
  journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId,
    conversationId: conversation.id, text: "operator follow-up", policy: "queue" });
  if (status !== "queued") journal.transitionOperation(operationId, "delivering");
  if (status === "failed-unknown") journal.transitionOperation(operationId, "failed", { reason: "socket closed after dispatch" });
  if (status === "uncertain") journal.transitionOperation(operationId, "uncertain", { reason: "delivery acknowledgement lost" });
  if (status === "failed") {
    journal.transitionOperation(operationId, "failed", { reason: "fenced before execution" });
    registry.recordDeliveryOutcome(newer.id, "failed", "fenced before execution", "lost");
  }
  if (status === "delivered") journal.transitionOperation(operationId, "delivered", { turnId: "newer-turn" });
  if (status === "turn-started" || status === "steered") journal.completeOperation(operationId, status, { turnId: "newer-turn" });
  const ledger = createFakeDeliveryLedger();
  const host = Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {} });
  let allowHost = status === "failed" || status === "delivered" || status === "turn-started" || status === "steered";
  const scheduled: Array<() => void> = [];
  const boot = () => adoptStructuredHostsAtStartup({ registry, client: runtimeJournalClient(journal),
    interruptions: store, orchestratorSeats: () => [seat], schedule: callback => { scheduled.push(callback); return { unref() {} }; },
    adopt: async () => [], adoptClaude: async (_store, _optionsFor, _env, shouldAdopt = () => true) => {
      const entry = registry.readOnlySnapshot().entries[`claude:${sessionId}`]!;
      if (!allowHost || !shouldAdopt(entry)) return [];
      registry.upsert({ ...entry, status: "idle" });
      return [{ key: { engine: "claude", sessionId }, host: host as never }];
    },
  });
  try {
    await boot();
    if (status === "delivered" || status === "turn-started" || status === "steered") {
      expect(store.list().find(item => item.id === obligation.id)?.state).toBe("discharged");
      expect(ledger.writes.filter(item => item.id !== operationId)).toHaveLength(0);
    } else if (status === "failed") {
      await waitFor(() => ledger.writes.some(item => item.id !== operationId));
      expect(store.list().find(item => item.id === obligation.id)?.state).not.toBe("discharged");
    } else {
      expect(store.list().find(item => item.id === obligation.id)?.state).toBe("owed");
      // A fresh registry models another Viewer boot; admission alone must
      // still leave the original durable obligation and key intact.
      await bindStructuredDeliveryQueue([], { registry, client: null });
      registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
      await boot();
      expect(store.list().find(item => item.id === obligation.id)?.state).toBe("owed");
      expect(ledger.writes.filter(item => item.id !== operationId)).toHaveLength(0);
      if (status !== "uncertain" && status !== "failed-unknown") {
        journal.transitionOperation(operationId, "failed", { reason: "fenced before execution" });
        registry.recordDeliveryOutcome(newer.id, "failed", "fenced before execution", "lost");
        allowHost = true;
        scheduled.at(-1)!();
        await waitFor(() => ledger.writes.some(item => item.id !== operationId), 2_000);
        await boot();
        expect(ledger.writes.filter(item => item.id !== operationId)).toHaveLength(1);
        expect(store.list().find(item => item.id === obligation.id)?.operationId).toBe(ledger.writes.find(item => item.id !== operationId)!.id);
      }
    }
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); fs.rmSync(directory, { recursive: true, force: true });
  }
});


test.each(["live-owner", "unknown-owner", "rotated-seat", "new-claim", "superseded-generation"])(
  "D1 an open Claude seat with %s evidence cannot create a stale cut", async boundary => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-cut-fences-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = ["f2000000", "0000", "4000", "8000", "000000000003"].join("-");
  const { artifactPath, conversation } = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId, status: "live", turn: "busy", activeTurnRef: "open-tool-turn",
    transcriptRecords: recentClaudeRecords("tool-call"), transcriptSuffix: "\n",
  });
  const owner = boundary === "live-owner" ? captureProcessIdentity(process.pid)
    : boundary === "unknown-owner" ? { pid: process.pid, startIdentity: null }
    : { pid: 2_000_000_001, startIdentity: "dead-viewer" };
  const entry = registry.readOnlySnapshot().entries[`claude:${sessionId}`]!;
  registry.upsert({ ...entry, claimOwner: `structured-host:${JSON.stringify(owner)}`,
    structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(process.pid) } });
  const seat = { project: "cut-fence-seat", state: "active", conversationId: conversation.id, path: artifactPath, seatEpoch: 9 } as OrchestratorSeat;
  const { readTranscriptEvidence } = await import("./liveness");
  let read = false;
  try {
    await adoptStructuredHostsAtStartup({ registry, client: runtimeJournalClient(journal),
      orchestratorSeats: () => [seat], adopt: async () => [], adoptClaude: async () => [],
      liveness: { readTranscript: async (...args) => {
        const evidence = await readTranscriptEvidence(...args);
        if (!read) {
          read = true;
          if (boundary === "rotated-seat") seat.seatEpoch += 1;
          if (boundary === "new-claim") registry.upsert({ ...registry.readOnlySnapshot().entries[`claude:${sessionId}`]!, claimEpoch: 4 });
          if (boundary === "superseded-generation") {
            const successor = registry.ensureConversation("claude", path.join(directory, "successor-generation.jsonl"), null);
            registry.upsert({ ...registry.readOnlySnapshot().entries[`claude:${sessionId}`]!, status: "dead",
              structuredHost: { ...entry.structuredHost!, process: null } });
            registry.recordSupersedence(conversation.id, successor.id, "recovery-spawn");
          }
        }
        return evidence;
      } },
    });
    expect(read).toBe(true);
    expect(interruptionObligationStore(interruptionObligationDirectory(registry.filename)).list()).toEqual([]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("REVIEW D1 stale owner capture is discarded before its durable write", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-stale-durable-cut-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  const registryPath = path.join(directory, "registry.json");
  let registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionA = ["f2000000", "0000", "4000", "8000", "000000000004"].join("-");
  const sessionB = ["f2000000", "0000", "4000", "8000", "000000000005"].join("-");
  const native = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "pipe" });
  const nativeIdentity = captureProcessIdentity(native.pid);
  const a = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId: sessionA, status: "live", turn: "busy", activeTurnRef: "stale-capture-a",
    transcriptRecords: recentClaudeRecords("tool-call"), transcriptSuffix: "\n",
  });
  const b = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId: sessionB, status: "live", turn: "terminal", activeTurnRef: null,
    transcriptRecords: recentClaudeRecords("end-turn"), transcriptSuffix: "\n",
  });
  for (const sessionId of [sessionA, sessionB]) {
    const entry = registry.readOnlySnapshot().entries[`claude:${sessionId}`]!;
    registry.upsert({ ...entry, claimOwner: `structured-host:${JSON.stringify({ pid: 2_000_000_001, startIdentity: "old-viewer" })}`,
      ...(sessionId === sessionA ? { structuredHost: { ...entry.structuredHost!, process: nativeIdentity } } : {}) });
  }
  const seats = [
    { project: "seat-a", state: "active", conversationId: a.conversation.id, path: a.artifactPath, seatEpoch: 10 },
    { project: "seat-b", state: "active", conversationId: b.conversation.id, path: b.artifactPath, seatEpoch: 11 },
  ] as OrchestratorSeat[];
  const store = interruptionObligationStore(interruptionObligationDirectory(registryPath));
  const { readTranscriptEvidence } = await import("./liveness");
  let transcriptReads = 0;
  const dependencies = {
    registry,
    client: runtimeClient(journal),
    orchestratorSeats: () => seats,
    adopt: async () => [],
    adoptClaude: async () => [],
    liveness: {
      readTranscript: async (...args: Parameters<typeof readTranscriptEvidence>) => {
        const evidence = await readTranscriptEvidence(...args);
        transcriptReads += 1;
        if (transcriptReads === 2) {
          const current = registry.readOnlySnapshot().entries[`claude:${sessionA}`]!;
          registry.upsert({ ...current, claimEpoch: current.claimEpoch + 1,
            claimOwner: `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}` });
        }
        return evidence;
      },
    },
  } satisfies Partial<StructuredStartupDependencies> as StructuredStartupDependencies;
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    expect(transcriptReads).toBe(2);
    expect(store.list().filter(item => item.conversationId === a.conversation.id)).toEqual([]);

    fs.writeFileSync(a.artifactPath, recentClaudeRecords("end-turn").map(record => JSON.stringify(record)).join("\n") + "\n");
    await bindStructuredDeliveryQueue([], { registry, client: null });
    registry.close();
    registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
    await adoptStructuredHostsAtStartup({
      registry,
      client: runtimeClient(journal),
      orchestratorSeats: () => seats,
      adopt: async () => [],
      adoptClaude: async () => [],
    });
    expect(store.list().filter(item => item.conversationId === a.conversation.id)).toEqual([]);
    expect(journal.snapshot().recentOperations.filter(receipt => receipt.idempotencyKey.startsWith("interruption-continuation-"))).toEqual([]);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    if (procBackend.pidAlive(native.pid)) native.kill("SIGKILL");
    await native.exited;
    journal.close();
    registry.close();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["codex", "claude"] as const)("%s boot adoption rechecks ownership after asynchronous memory preparation", async engine => {
  const { adoptCodexRegistryHosts, adoptClaudeRegistryHosts } = await import("./registry");
  for (const change of ["stable", "writer", "account", "successor"]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-memory-adoption-"));
    const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const artifactPath = path.join(directory, "session.jsonl");
    const conversation = registry.ensureConversation(engine, artifactPath, null);
    const key = { engine, sessionId: conversation.generations.at(-1)!.id };
    registry.upsert({ key, artifactPath, cwd: directory, accountId: null,
      launchProfile: emptyLaunchProfile({ cwd: directory, cleanMemory: true }), status: "dead", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null,
      structuredHost: { kind: engine === "codex" ? "codex-app-server" : "claude-broker", endpoint: "stdio:old", process: null,
        eventCursor: 0, protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
    let opened = 0;
    const adopt = engine === "codex" ? adoptCodexRegistryHosts : adoptClaudeRegistryHosts;
    try {
      await adopt(registry, async entry => {
        await Promise.resolve();
        if (change === "account") registry.reconcileConversations([{ engine, path: artifactPath, accountId: "replacement",
          launchProfile: emptyLaunchProfile({ cwd: directory }), observedAt: "2026-12-29T11:00:00.000Z",
          turn: { state: "idle", source: "lifecycle", terminalAt: null } }]);
        if (change === "successor") {
          const next = registry.ensureConversation(engine, path.join(directory, "next.jsonl"), null);
          registry.recordSupersedence(conversation.id, next.id, "recovery-spawn");
        }
        if (change === "writer") registry.releaseStructuredHostClaim(key, entry.claimOwner!, entry.claimEpoch);
        return { cwd: directory, cleanMemory: true };
      }, { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" }, () => true, undefined, {
        adoptHost: async () => { opened++; throw Error("fixture engine refused"); },
      });
      expect(opened).toBe(change === "stable" ? 1 : 0);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});


test.each(["codex", "claude"] as const)("a contended pipeline authority adopts its %s member in the same startup pass", async engine => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-authority-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = directory;
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const sessionId = engine === "codex" ? "aaaaaaaa-1111-0111-0111-aaaaaaaaaaaa" : "bbbbbbbb-2222-0222-0222-bbbbbbbbbbbb";
  const { conversation } = addStructuredRestartConversation(registry, directory, { engine, sessionId, status: "unhosted", turn: "busy" });
  registry.upsert({ ...registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]!, pendingAction: "handoff" });
  const role = { roleId: null, engine, model: null, effort: null, access: "read-write" as const, promptScaffold: null };
  const pipeline = buildPipeline({ id: "authority-owner", task: "Pipeline authority", project: "fixture", repoDir: directory,
    stages: [{ id: "build", kind: "run", prompt: "build", next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: "2026-10-19T00:00:00.000Z" });
  registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: pipeline.id, role: "builder",
    slot: "build:1", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
  savePipelines([pipeline]);
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const writer = withPipelineMutation(async (records, persist) => {
    ready.resolve(); await release.promise;
    await persist(records.map(row => ({ ...row, spec: "Current pipeline authority" })));
  });
  await ready.promise;
  const { stateLockWaitsInFlight } = await import("@/lib/state/lockWait");
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args) => { errors.push(args); };
  const created: string[] = [];
  const identity = captureProcessIdentity(process.pid);
  const ledger = createFakeDeliveryLedger();
  const makeHost = async (id: string) => {
    created.push(id);
    const host = new FakeEngineHost(ledger), state = await host.health();
    return Object.assign(host, {
      health: async () => ({ ...state, pid: identity.pid, processStartIdentity: identity.startIdentity, sessionKey: id }),
      setWriterFence: () => {}, onStateChange: () => () => {},
    }) as never;
  };
  const dependencies: StructuredStartupDependencies = {
    registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [], refreshTranscriptState: async () => {},
    resolveCodexOwner: () => null, resolveClaudeOwner: () => null, schedule: () => ({ unref() {} }),
    adopt: engine === "codex"
      ? (store, options, env, filter, processed, hooks) => adoptCodexRegistryHosts(store, options, { ...process.env, ...env, LLV_STRUCTURED_HOSTS: "1" }, filter, processed, { ...hooks, adoptHost: makeHost })
      : async () => [],
    adoptClaude: engine === "claude"
      ? (store, options, env, filter, processed, hooks) => adoptClaudeRegistryHosts(store, options, { ...process.env, ...env, LLV_STRUCTURED_HOSTS: "1" }, filter, processed, { ...hooks, adoptHost: makeHost })
      : async () => [],
  };
  const adoption = adoptStructuredHostsAtStartup(dependencies);
  const result = adoption.then(value => ({ value, error: null }), error => ({ value: null, error }));
  try {
    const deadline = performance.now() + 5000;
    while (!stateLockWaitsInFlight().some(wait => ["pipelines.startup-admission", "state.lease"].includes(wait.callSite) && wait.attempts > 1)) {
      if (performance.now() >= deadline) throw new Error("startup never reached pipeline contention");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(created).toEqual([]);
    release.resolve(); await writer;
    const outcome = await result;
    if (outcome.error) throw outcome.error;
    expect(outcome.value?.map(item => item.key)).toEqual([{ engine, sessionId }]);
    expect(created).toEqual([sessionId]);
    expect(hasStructuredDeliveryHost({ engine, sessionId })).toBeTrue();
    expect(errors.filter(args => String(args[0]).includes("pipeline registry unreadable"))).toEqual([]);
    expect(structuredStartupDeferral()).toBeNull();
  } finally {
    release.resolve(); await Promise.allSettled([writer, result]);
    console.error = originalError;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test("a refused pass logs its process once, preserves pipeline members and adopts them after repair", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-authority-repair-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = directory;
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const pipeline = buildPipeline({ id: "repair-owner", task: "Repair pipeline evidence", project: "fixture", repoDir: directory,
    stages: [{ id: "build", kind: "run", prompt: "build", next: null, effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2026-10-19T00:00:00.000Z" });
  const pipelineKeys: string[] = [];
  for (const [index, engine] of ["codex", "claude", "codex", "claude"].entries()) {
    const sessionId = `00000000-1111-0111-0111-00000000000${index + 1}`;
    const { conversation } = addStructuredRestartConversation(registry, directory, { engine: engine as "codex" | "claude", sessionId, status: "unhosted", turn: "busy" });
    registry.upsert({ ...registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]!, pendingAction: "handoff" });
    if (index < 2) {
      pipelineKeys.push(`${engine}:${sessionId}`);
      registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: pipeline.id, role: "builder",
        slot: "build:1", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
    }
  }
  savePipelines([pipeline]);
  const { Database } = await import("bun:sqlite");
  const db = new Database(path.join(directory, "state.sqlite"));
  const original = db.query("SELECT value_json FROM state_rows WHERE collection='pipelines'").get() as { value_json: string };
  db.query("UPDATE state_rows SET value_json='{broken' WHERE collection='pipelines'").run();
  const selected: string[] = [], scheduled: Array<() => void> = [], errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args) => { errors.push(args); };
  const select = (engine: "codex" | "claude") => async (store: AgentRegistry, _options: unknown, _env?: NodeJS.ProcessEnv, filter: StructuredHostAdoptionFilter = () => true): Promise<[]> => {
    for (const entry of store.structuredHostEntries()) if (entry.key.engine === engine && filter(entry)) selected.push(`${entry.key.engine}:${entry.key.sessionId}`);
    return [];
  };
  const dependencies = { registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [], refreshTranscriptState: async () => {},
    adopt: select("codex"), adoptClaude: select("claude"),
    schedule: (callback: () => void) => { scheduled.push(callback); return { unref() {} }; } };
  try {
    await adoptStructuredHostsAtStartup(dependencies);
    const warnings = errors.filter(args => String(args[0]).includes("pipeline registry unreadable"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toHaveLength(1);
    const warning = String(warnings[0]![0]);
    expect(warning).not.toMatch(/[\r\n]/);
    expect(warning.startsWith("[structured hosts] pipeline registry unreadable; deferring pipeline adoption ")).toBeTrue();
    expect(JSON.parse(warning.slice("[structured hosts] pipeline registry unreadable; deferring pipeline adoption ".length)))
      .toMatchObject({ pid: process.pid, role: process.env.LLV_STATE_OWNER ?? stateLockProcessKind(), error: expect.stringContaining("corrupt pipelines") });
    expect(selected.some(key => pipelineKeys.includes(key))).toBeFalse();
    expect(new Set(structuredStartupDeferral()?.hostKeys)).toEqual(new Set(pipelineKeys));
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines'").run(original.value_json);
    expect(scheduled).toHaveLength(1);
    scheduled.shift()!();
    const deadline = performance.now() + 5000;
    while (structuredStartupDeferral() !== null) {
      if (performance.now() >= deadline) throw new Error("repaired pipeline adoption did not finish");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    for (const key of pipelineKeys) expect(selected.filter(item => item === key)).toHaveLength(1);
  } finally {
    console.error = originalError;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    db.close(); journal.close(); registry.close();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


/* A pipeline recovery reserving its successor while startup reads the
   membership selection used to fail the whole pass, which then repeated every
   phase before it. Only the selection is read again now. */
test("a membership written while startup reads its selection is read again without failing the pass", async () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"startup-membership-reselect-"));
  const previous=process.env.LLV_STATE_DIR;process.env.LLV_STATE_DIR=directory;
  const {registry}=structuredRestartFixture(directory,"codex","unhosted");
  const journal=new RuntimeJournal(path.join(directory,"runtime.sqlite"),{structuredHosts:true});
  const prepare=registry.prepareReadOnlySnapshot.bind(registry);
  let refreshed=false,writes=0,adopted=false;
  // Each write lands at the first yield after a preparation the selection reads.
  registry.prepareReadOnlySnapshot=(async (...args:Parameters<typeof prepare>)=>{
    const prepared=await prepare(...args);
    if(refreshed&&writes<3){
      const index=++writes;
      setImmediate(()=>{
        const recovered=registry.ensureConversation("codex",path.join(directory,`recovered-${index}.jsonl`),null);
        registry.rememberMembership(recovered.id,{kind:"pipeline",containerId:`recovering-${index}`,role:"builder",slot:"build",stageId:"build",stageOrder:0,round:1,parentConversationId:null});
      });
    }
    return prepared;
  }) as typeof registry.prepareReadOnlySnapshot;
  try {
    await adoptStructuredHostsAtStartup({registry,client:runtimeJournalClient(journal),orchestratorSeats:()=>[],
      refreshTranscriptState:async()=>{refreshed=true;},
      adopt:async()=>{adopted=true;return [];},adoptClaude:async()=>[],schedule:()=>({unref(){}})});
    expect(writes).toBe(3);expect(adopted).toBe(true);
    expect(Object.values(registry.readOnlySnapshot().memberships).flat().map(item=>item.containerId).sort())
      .toEqual(["recovering-1","recovering-2","recovering-3"]);
  } finally {
    registry.prepareReadOnlySnapshot=prepare;
    await bindStructuredDeliveryQueue([],{registry,client:null});journal.close();registry.close();
    if(previous===undefined)delete process.env.LLV_STATE_DIR;else process.env.LLV_STATE_DIR=previous;
    fs.rmSync(directory,{recursive:true,force:true});
  }
});

test("a membership moved while waiting for the registry writer refuses the startup claim", async () => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"startup-membership-write-race-"));
  const previous=process.env.LLV_STATE_DIR;process.env.LLV_STATE_DIR=directory;
  const {registry,conversation}=structuredRestartFixture(directory,"codex","unhosted");
  const journal=new RuntimeJournal(path.join(directory,"runtime.sqlite"),{structuredHosts:true});
  const pipeline=buildPipeline({id:"future-claim-owner",task:"future ownership",project:"fixture",repoDir:directory,
    stages:[{id:"build",kind:"run",prompt:"build",next:null,effectiveRole:{roleId:null,engine:"codex",model:"gpt-5.6-sol",effort:"high",access:"read-write",promptScaffold:null}}],
    srcPath:null,srcConversationId:null,now:"2026-10-22T00:00:00.000Z"});
  savePipelines([pipeline]);
  const db=new (await import("bun:sqlite")).Database(path.join(directory,"state.sqlite"));
  db.run("UPDATE state_rows SET value_json=json_set(value_json,'$.state','future-owner') WHERE collection='pipelines'");db.close();
  registry.holdDelivery(conversation.id,"owed fixture","membership-race-key","text",[],null,{operationId:"membership-race-operation",kind:"send",policy:"queue",turnId:null});
  const write=registry.deliveryWriteOrBusy.bind(registry);
  let moved=false,attempted=false;
  registry.deliveryWriteOrBusy=async (correlation,operation)=>{
    if(correlation.label==="registry.claimStructuredHost"&&!moved){
      await Promise.resolve();
      registry.rememberMembership(conversation.id,{kind:"pipeline",containerId:pipeline.id,role:"builder",slot:"build",stageId:"build",stageOrder:0,round:1,parentConversationId:null});
      moved=true;
    }
    return write(correlation,operation);
  };
  try {
    await adoptStructuredHostsAtStartup({registry,client:runtimeJournalClient(journal),orchestratorSeats:()=>[],refreshTranscriptState:async()=>{},
      adopt:async(received,_options,_env,_filter,_processed,hooks)=>{
        const entry=Object.values(received.readOnlySnapshot().entries)[0]!;attempted=true;
        expect(await hooks!.claimHost!(entry,captureProcessIdentity(process.pid))).toBeNull();
        return [];
      },adoptClaude:async()=>[],schedule:()=>({unref(){}})});
    expect(attempted).toBe(true);expect(moved).toBe(true);
    expect(registry.readOnlySnapshot().entries[`codex:${"aaaaaaaa-aaaa-0aaa-0aaa-aaaaaaaaaaaa"}`]!.claimOwner).toBeNull();
  } finally {
    registry.deliveryWriteOrBusy=write;
    await bindStructuredDeliveryQueue([],{registry,client:null});journal.close();registry.close();
    if(previous===undefined)delete process.env.LLV_STATE_DIR;else process.env.LLV_STATE_DIR=previous;
    fs.rmSync(directory,{recursive:true,force:true});
  }
});

test("startup publishes fresh launch admission before a held registry census", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-early-bind-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const prepare = registry.prepareReadOnlySnapshot.bind(registry);
  const census = spyOn(registry, "prepareReadOnlySnapshot").mockImplementation(async (...args) => {
    entered.resolve();
    await release.promise;
    return prepare(...args);
  });
  let startup: Promise<unknown> | undefined;
  try {
    await bindStructuredDeliveryQueue([], { client: null });
    startup = adoptStructuredHostsAtStartup({ registry, client: runtimeClient(journal),
      orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
      adopt: async () => [], adoptClaude: async () => [],
    });
    await entered.promise;
    expect(hasStructuredDeliveryController(registry)).toBe(true);
  } finally {
    release.resolve();
    try { await startup; }
    finally {
      census.mockRestore();
      await bindStructuredDeliveryQueue([], { client: null });
      journal.close(); registry.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test.each(["cancel", "retire", "runtime"] as const)("startup %s during generation lookup cannot publish launch admission", async change => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-bind-fence-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const abort = new AbortController();
  let active = true, compatible = true, startup: Promise<unknown> | undefined;
  const requirement = darwinRuntime.assertDarwinStructuredRuntime;
  const runtimeGuard = change === "runtime" ? spyOn(darwinRuntime, "assertDarwinStructuredRuntime").mockImplementation(() => {
    if (!compatible) throw new Error("fixture runtime unsupported");
    requirement();
  }) : undefined;
  const client = runtimeClient(journal);
  client.startupGeneration = async () => { entered.resolve(); await release.promise; return "fixture-generation"; };
  try {
    await bindStructuredDeliveryQueue([], { client: null });
    startup = adoptStructuredHostsAtStartup({ registry, client, signal: abort.signal,
      assertActive: () => { if (!active) throw new Error("fixture release retired"); },
      orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
      adopt: async () => [], adoptClaude: async () => [],
    });
    const refused = startup.then(() => null, error => error as Error);
    await entered.promise;
    if (change === "cancel") abort.abort(new Error("fixture startup cancelled"));
    else if (change === "retire") active = false;
    else compatible = false;
    release.resolve();
    const reason = await refused;
    expect(reason).toBeInstanceOf(Error);
    expect(reason?.message).toBe(change === "cancel" ? "fixture startup cancelled"
      : change === "retire" ? "fixture release retired" : "fixture runtime unsupported");
    expect(hasStructuredDeliveryController(registry)).toBe(false);
  } finally {
    release.resolve();
    await startup?.catch(() => {});
    runtimeGuard?.mockRestore();
    await bindStructuredDeliveryQueue([], { client: null });
    journal.close(); registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test.each([false, true])("fresh work from a proven live engine closes its restart-cut hold only within the observed runtime generation (replaced=%s)", async replaced => {
  const cutAt = Date.parse("2026-11-17T12:00:00Z");
  setSystemTime(cutAt);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-continuing-engine-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"));
  const sessionId = ["f4000000", "0000", "4000", "8000", "000000000001"].join("-");
  const hostKey = `claude:${sessionId}`;
  const records = recentClaudeRecords("tool-call");
  const { artifactPath } = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId, status: "live", turn: "busy", activeTurnRef: "continuing-turn",
    transcriptRecords: records, transcriptSuffix: "\n{\"type\":\"assist",
  });
  const entry = registry.readOnlySnapshot().entries[hostKey]!;
  registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(process.pid) } });
  let runtimeGeneration = "first-runtime";
  const journal = new RuntimeJournal(path.join(directory, "generation-runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  client.startupGeneration = async () => runtimeGeneration;
  const viewer = restartCutStartup(registry, directory, { client });
  const { restartCutEvidenceUnresolved } = await import("./restartCutHold");
  try {
    await viewer.boot();
    expect(restartCutEvidenceUnresolved(hostKey)).toBe(true);
    const working = registry.readOnlySnapshot().entries[hostKey]!;
    registry.upsert({ ...working, structuredHost: { ...working.structuredHost!, eventCursor: working.structuredHost!.eventCursor + 1 } });
    setSystemTime(cutAt + 1000);
    const afterCut = { type: "assistant", timestamp: new Date(cutAt + 1000).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "Still working on the same turn." }] } };
    fs.writeFileSync(artifactPath, [...records, afterCut].map(record => JSON.stringify(record)).join("\n") + "\n");
    if (replaced) {
      runtimeGeneration = "successor-runtime";
      await viewer.boot();
      expect(viewer.cuts()).toContainEqual(expect.objectContaining({ hostKey, reason: "viewer-restart", state: "owed" }));
      return;
    }
    await (viewer.scheduled.shift()!() as unknown as Promise<void>);
    expect(restartCutEvidenceUnresolved(hostKey)).toBe(false);
    expect(viewer.cuts()).toEqual([]);
    expect(viewer.attempts).toEqual([]);
    expect(registry.readOnlySnapshot().entries[hostKey]?.structuredHost?.process).toEqual(captureProcessIdentity(process.pid));
  } finally { journal.close(); await viewer.close(); }
});

test("work published before restart cannot disprove its cut", async () => {
  const checkpoint = Date.parse("2026-11-17T12:00:00Z");
  setSystemTime(checkpoint);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-precut-work-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"));
  const sessionId = ["f5000000", "0000", "4000", "8000", "000000000001"].join("-");
  const hostKey = `claude:${sessionId}`;
  const { artifactPath } = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId, status: "live", turn: "busy", activeTurnRef: "precut-turn",
    transcriptRecords: [],
  });
  const entry = registry.readOnlySnapshot().entries[hostKey]!;
  registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(process.pid) } });
  const workAt = checkpoint + 1000;
  fs.writeFileSync(artifactPath, [
    { type: "user", uuid: "precut-user", timestamp: new Date(workAt).toISOString(), message: { role: "user", content: "work" } },
    { type: "assistant", uuid: "precut-tool", timestamp: new Date(workAt).toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "tool", name: "Bash", input: {} }] } },
  ].map(record => JSON.stringify(record)).join("\n") + "\n");
  setSystemTime(checkpoint + 60_000);
  const viewer = restartCutStartup(registry, directory, {
    readHostTurnRecord: () => ({ state: "absent" }),
  });
  try {
    await viewer.boot();
    expect(viewer.cuts()).toContainEqual(expect.objectContaining({ hostKey, reason: "viewer-restart", state: "owed" }));
  } finally { await viewer.close(); }
});


test("a replaced transcript cannot prove that its predecessor turn survived startup", async () => {
  const cutAt = Date.parse("2026-11-17T13:00:00Z");
  setSystemTime(cutAt);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-replaced-transcript-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"));
  const sessionId = ["f6000000", "0000", "4000", "8000", "000000000001"].join("-");
  const hostKey = `claude:${sessionId}`;
  const records = recentClaudeRecords("tool-call");
  const { artifactPath } = addStructuredRestartConversation(registry, directory, {
    engine: "claude", sessionId, status: "live", turn: "busy", activeTurnRef: "predecessor-turn",
    transcriptRecords: records, transcriptSuffix: "\n{\"type\":\"assist",
  });
  const entry = registry.readOnlySnapshot().entries[hostKey]!;
  registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(process.pid) } });
  const viewer = restartCutStartup(registry, directory);
  const { restartCutEvidenceUnresolved } = await import("./restartCutHold");
  try {
    await viewer.boot();
    expect(restartCutEvidenceUnresolved(hostKey)).toBe(true);
    setSystemTime(cutAt + 1000);
    const replacement = `${artifactPath}.replacement`;
    fs.writeFileSync(replacement, [...records, { type: "assistant", timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "Work from a replacement file." }] } }]
      .map(record => JSON.stringify(record)).join("\n") + "\n");
    fs.renameSync(replacement, artifactPath);
    await (viewer.scheduled.shift()!() as unknown as Promise<void>);
    expect(restartCutEvidenceUnresolved(hostKey)).toBe(true);
    expect(viewer.attempts).toEqual([]);
  } finally { await viewer.close(); }
});

test.each(["dead", "unhosted"] as const)("deployment census includes the busy %s generation recognized by startup", async status => {
  setSystemTime(Date.parse("2026-11-17T13:00:00Z"));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-deploy-cut-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"));
  const sessionId = ["f7000000", "0000", "4000", "8000", "000000000001"].join("-");
  const active = addStructuredRestartConversation(registry, directory, { engine: "claude",
    sessionId, status, turn: "busy", activeTurnRef: "released-turn", transcriptRecords: recentClaudeRecords("tool-call") });
  addStructuredRestartConversation(registry, directory, { engine: "claude", sessionId: sessionId.slice(0, -1) + "2",
    status: "dead", turn: "terminal", transcriptRecords: recentClaudeRecords("end-turn") });
  const viewer = restartCutStartup(registry, directory);
  try {
    expect(registry.deploymentHostTurns().map(row => row.conversationId)).toEqual([active.conversation.id]);
    await viewer.boot();
    expect(viewer.cuts()).toMatchObject([{ conversationId: active.conversation.id, hostKey: `claude:${sessionId}`,
      turnRef: "released-turn", reason: "viewer-restart" }]);
  } finally { await viewer.close(); registry.close(); }
});

test("one startup pass reaches ready under steady sends, launches and kills", async () => {
  const priorJournal = process.env.LLV_RUNTIME_JOURNAL;
  const previous = process.env.LLV_STATE_DIR;
  const run = async (loaded: boolean | "admission") => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-stream-"));
    process.env.LLV_STATE_DIR = directory;
    const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    let ticks = 0, pages = 0, reads = 0, passes = 0;
    process.env.LLV_RUNTIME_JOURNAL = path.join(directory, "runtime.sqlite");
    let admissions = 0, claims = 0, keys = 0;
    const ledgers: Database[] = [];
    const observe = sqliteReads.observeSqlite;
    const openings = spyOn(sqliteReads, "observeSqlite").mockImplementation(<T extends Database>(db: T, reader: string) => {
      if (reader === "deployment-ledger") ledgers.push(db);
      return observe(db, reader);
    });
    const launch = (n: number) => {
      const sessionId = `cccccccc-cccc-0ccc-0ccc-${String(n).padStart(12, "0")}`;
      addStructuredRestartConversation(registry, directory, { sessionId, status: "idle", turn: "idle" });
      registry.markUnhosted({ engine: "codex", sessionId });
    };
    const original = pipelineStore.withPipelineStartupAdmission;
    const admission = spyOn(pipelineStore, "withPipelineStartupAdmission").mockImplementation((admit, phase, ...args) =>
      original(async (available, refusal) => {
        if (phase === "reading startup signals") {
          if (++admissions > 12) throw new Error("startup kept restarting membership admission");
          if (loaded) {
            launch(100 + admissions);
            const begun = registry.beginSpawnRequest({ engine: "codex", cwd: directory, accountId: null,
              transport: "structured", launchProfile: { title: "unrelated" }, conversationId: `conversation_new_launch_${admissions}` });
            expect(begun.kind).toBe("created");
          }
        }
        return admit(available, refusal);
      }, phase, ...args));
    try {
      projectHostedRestart(journal, "codex", "conversation_traffic_sender", "sender", directory, path.join(directory, "sender.jsonl"));
      savePipelines([]);
      for (let i = 0; i < 12; i++) addStructuredRestartConversation(registry, directory, {
        sessionId: `aaaaaaaa-aaaa-0aaa-0aaa-${String(i).padStart(12, "0")}`, status: "dead", turn: "terminal",
      });
      const targets = registry.structuredHostEntries().slice(0, 3);
      for (const entry of targets) registry.upsert({ ...entry, pendingAction: "handoff" });
      // One journal mutation every 200 ms of simulated transport time.
      // Settle each operation so the queue never has to act on synthetic work.
      const client: RuntimeHostClient = {
        ...runtimeJournalClient(journal), startupListenerIdentity: () => "fixture",
        startupSessionEvidence: async (ids, options) => {
          if (options?.includeEvidence) reads++;
          else keys += ids.length;
          if (options?.pendingOperationsAfter && ++pages > 12) throw new Error("startup kept restarting the operation scan");
          ticks++;
          if (loaded === true) {
            if (options?.pendingOperationsAfter) launch(ticks);
            const operationId = `traffic-${ticks}`;
            const command = { operationId, idempotencyKey: operationId, conversationId: ticks % 3 ? `conversation_traffic_${ticks}` : "conversation_traffic_sender" };
            const before = journal.startupSessionEvidence([]).effectsVersion;
            if (ticks % 3 === 1) journal.executeOperation({ ...command, kind: "spawn", cwd: directory, engine: "codex",
              ["prompt"]: "work", accountId: null, parentConversationId: null });
            else if (ticks % 3 === 2) journal.executeOperation({ ...command, kind: "kill", sessionKey: { engine: "codex", sessionId: operationId } });
            else journal.executeOperation({ ...command, kind: "send", text: "work" });
            journal.transitionOperation(operationId, "failed", { reason: "fixture settled" });
            expect(journal.startupSessionEvidence([]).effectsVersion).not.toBe(before);
          }
          return journal.startupSessionEvidence(ids, options?.includeEvidence, options?.pendingOperationsAfter);
        },
      };
      const start = performance.now();
      await runStructuredHostStartup(() => adoptStructuredHostsAtStartup({
        registry, client, refreshTranscriptState: async () => { passes++; }, orchestratorSeats: () => [],
        adopt: async (_registry, _options, _env, filter, _processed, hooks) => {
          const beforeClaims = journal.effectPageVersion();
          for (const target of targets) {
            const entry = registry.hostEntry(target.key)!;
            expect(filter!(entry)).toBeTrue();
            const claim = await hooks!.claimHost!(entry, captureProcessIdentity(process.pid));
            expect(claim).toBeTruthy();
            claims++;
            registry.releaseStructuredHostClaim(entry.key, claim!.claimOwner!, claim!.claimEpoch);
          }
          expect(journal.effectPageVersion()).toBe(beforeClaims);
          return [];
        }, adoptClaude: async () => [],
      }), console.log, { schedule: () => ({ unref() {} }) });
      const state = structuredStartupStatus()?.state;
      // The observed read-only connection also counts prepare and close.
      const localReads = ledgers.reduce((n, db) => n + sqliteReads.sqliteReadCounters(db)!.calls - 2, 0);
      console.log("startup stream", { loaded, elapsedMs: Math.round(performance.now() - start), simulatedMs: ticks * 200, reads, pages, admissions, state, claims, keys, opens: ledgers.length, localReads });
      expect(state).toBe("ready");
      expect(passes).toBe(1);
      expect(admissions).toBe(1);
      expect(reads).toBe(12);
      expect(claims).toBe(3);
      if (!loaded) {
        expect(ledgers.length).toBeLessThanOrEqual(1);
        expect(keys + localReads).toBeLessThanOrEqual(15);
      }
      expect(pages).toBeLessThanOrEqual(2);
      return ticks * 200;
    } finally {
      openings.mockRestore();
      if (priorJournal === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
      else process.env.LLV_RUNTIME_JOURNAL = priorJournal;
      admission.mockRestore();
      await bindStructuredDeliveryQueue([], { registry, client: null });
      journal.close();
      registry.close();
      if (previous === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previous;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };
  const quiet = await run(false);
  expect(await run("admission")).toBeLessThan(quiet * 2);
  expect(await run(true)).toBeLessThan(quiet * 2);
});

test("operation pages that straddle a write are replaced together and only changed owners are rechecked", async () => {
  const { structuredStartupSignals } = await import("./startup");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-pages-"));
  const previous = process.env.LLV_RUNTIME_JOURNAL;
  process.env.LLV_RUNTIME_JOURNAL = path.join(directory, "journal.sqlite");
  const { registry, conversation } = structuredRestartFixture(directory, "codex");
  const journal = new RuntimeJournal(process.env.LLV_RUNTIME_JOURNAL, { structuredHosts: true });
  try {
    const other = "conversation_stream";
    projectHostedRestart(journal, "codex", other, "sender", directory, path.join(directory, "sender.jsonl"));
    for (let i = 0; i < 102; i++) {
      const operationId = `page-${i}`;
      journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId, conversationId: other, text: "work" });
    }
    let pages = 0;
    const client: RuntimeHostClient = {
      ...runtimeJournalClient(journal), startupListenerIdentity: () => "fixture",
      startupSessionEvidence: async (ids, options) => {
        if (options?.pendingOperationsAfter) {
          if (++pages > 6) throw new Error("operation pages never converged");
          if (pages === 2 && options.pendingOperationsAfter.rowId) journal.transitionOperation("page-0", "failed");
        }
        return journal.startupSessionEvidence(ids, options?.includeEvidence, options?.pendingOperationsAfter);
      },
    };
    const signals = await structuredStartupSignals(registry, client, new Set(), null, undefined, { adoption: {} });
    expect(pages).toBe(2);
    const candidates = new Set([conversation.id, other]);
    expect(await signals.changedForAdoption!(candidates)).toEqual(new Set());
    journal.transitionOperation("page-1", "failed");
    expect(await signals.changedForAdoption!(candidates)).toEqual(new Set([other]));
  } finally {
    journal.close();
    registry.close();
    if (previous === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
    else process.env.LLV_RUNTIME_JOURNAL = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["timeout", "listener", "finalization", "full startup"] as const)("deferred startup limits reads to released rows and resumes after %s", async boundary => {
  const { StructuredStartupDeadlineError } = await import("./startupWork");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "deferred-rows-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const scheduled: (() => void)[] = [];
  let active = false, interrupt = true, generation = "original", probes = 0, claims = 0, fallback = 0;
  let revision = 0;
  const details: string[] = [];
  try {
    const rows = Array.from({ length: 14 }, (_, i) => addStructuredRestartConversation(registry, directory, {
      engine: "claude", sessionId: `bbbbbbbb-bbbb-0bbb-0bbb-${String(i).padStart(12, "0")}`,
      status: i < 2 ? "live" : "dead", turn: i < 2 ? "busy" : "terminal", activeTurnRef: i < 2 ? "unfinished" : null,
    }));
    const ids = rows.slice(0, 2).map(row => row.conversation.id);
    const deferred = new Set<string>(ids);
    const client: RuntimeHostClient = {
      ...runtimeJournalClient(journal), startupGeneration: async () => generation,
      readSession: async request => {
        if (active) fallback++;
        return journal.readSession(request);
      },
      startupSessionEvidence: async (keys, options) => {
        if (active) {
          const op = `background-${++revision}`;
          journal.executeOperation({ kind: "kill", conversationId: `conversation_load_${revision}`, operationId: op,
            idempotencyKey: op, sessionKey: { engine: "codex", sessionId: op } });
          journal.transitionOperation(op, "failed");
          // Continuations require a separate fresh read after adoption.
          if (options?.includeEvidence && !claims) details.push(...keys);
          if (interrupt && options?.pendingOperationsAfter && (boundary === "timeout" || boundary === "listener")) {
            interrupt = false;
            throw new StructuredStartupDeadlineError("structured startup read deadline exceeded");
          }
        }
        return { ...journal.startupSessionEvidence(keys, options?.includeEvidence, options?.pendingOperationsAfter), generation };
      },
    };
    const dependencies: StructuredStartupDependencies = {
      registry, client, orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      schedule: callback => { scheduled.push(callback); return { unref() {} }; },
      pipelineEvidence: () => ({ settled: new Set<string>(), deferred }),
      adopt: async () => [], adoptClaude: async () => { if (active) claims++; return []; },
    };
    const open = registry.openSpawnReceipts.bind(registry);
    registry.openSpawnReceipts = () => {
      if (active && claims && interrupt && (boundary === "finalization" || boundary === "full startup")) {
        interrupt = false;
        throw new StructuredStartupDeadlineError("structured startup pass deadline exceeded");
      }
      return open();
    };
    await adoptStructuredHostsAtStartup(dependencies);
    expect(structuredStartupDeferral()?.hostKeys).toHaveLength(2);
    deferred.clear();
    active = true;
    const run = async () => {
      expect(scheduled).toHaveLength(1);
      probes++;
      await scheduled.shift()!();
    };
    await run();
    expect(interrupt).toBeFalse();
    expect(structuredStartupDeferral()?.hostKeys).toHaveLength(2);
    const first = details.splice(0);
    if (boundary === "full startup") {
      const stale = scheduled.shift()!;
      generation = "replacement";
      await adoptStructuredHostsAtStartup(dependencies);
      expect(structuredStartupDeferral()).toBeNull();
      const before = { revision, claims, fallback };
      await stale();
      expect({ revision, claims, fallback }).toEqual(before);
      return;
    }
    if (boundary === "listener") generation = "successor";
    if (boundary === "timeout") projectHostedRestart(journal, "claude", ids[0]!, rows[0]!.conversation.generations.at(-1)!.id,
      directory, rows[0]!.artifactPath);
    await run();
    console.log("deferred evidence", { boundary, probes, first: first.length, reread: details.length, fallback, claims, revision });
    expect(structuredStartupDeferral()).toBeNull();
    expect(first.sort()).toEqual([...ids].sort());
    expect(details.sort()).toEqual(boundary === "listener" ? [...ids].sort() : boundary === "timeout" ? [ids[0]!] : []);
    expect(claims).toBe(1);
    if (boundary !== "listener") expect(fallback).toBeLessThanOrEqual(2);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    registry.close();
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

test("adoption detects a candidate going idle during the last operation scan", async () => {
  const { structuredStartupSignals } = await import("./startup");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-late-stamp-"));
  const { registry, conversation, sessionId, artifactPath } = structuredRestartFixture(directory, "codex");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const id = conversation.id;
  const traffic = (operationId: string) => {
    journal.executeOperation({ kind: "kill", conversationId: "conversation_background", operationId,
      idempotencyKey: operationId, sessionKey: { engine: "codex", sessionId: operationId } });
    journal.transitionOperation(operationId, "failed");
  };
  let scans = 0;
  try {
    projectHostedRestart(journal, "codex", id, sessionId, directory, artifactPath, "running");
    const client: RuntimeHostClient = {
      ...runtimeJournalClient(journal),
      startupSessionEvidence: async (keys, options) => {
        if (options?.pendingOperationsAfter && ++scans === 2) {
          journal.append({ scope: { type: "session", id }, kind: "session-status", payload: { turn: "idle" } });
          traffic("late");
        }
        return journal.startupSessionEvidence(keys, options?.includeEvidence, options?.pendingOperationsAfter);
      },
    };
    const signals = await structuredStartupSignals(registry, client, new Set([id]), null, undefined, { adoption: {} });
    expect(signals.hostedRunningConversationIds.has(id)).toBeTrue();
    traffic("early");
    const changed = await signals.changedForAdoption!(new Set([id]));
    expect(scans).toBe(2);
    expect(changed.has(id)).toBeTrue();
  } finally {
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["stamp", "supersedence", "account", "unchanged"])("startup rechecks a queued send at writer admission (%s)", async change => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-claim-"));
  const { registry, conversation, sessionId, artifactPath } = structuredRestartFixture(directory, "codex", "unhosted");
  const previous = process.env.LLV_RUNTIME_JOURNAL;
  process.env.LLV_RUNTIME_JOURNAL = path.join(directory, "runtime.sqlite");
  const journal = new RuntimeJournal(process.env.LLV_RUNTIME_JOURNAL, { structuredHosts: true });
  const id = conversation.id;
  const write = registry.deliveryWriteOrBusy.bind(registry);
  let attempted = false;
  try {
    projectHostedRestart(journal, "codex", id, sessionId, directory, artifactPath, "running");
    journal.executeOperation({ kind: "send", conversationId: id, operationId: "owed", idempotencyKey: "owed", text: "work", policy: "queue" });
    const client: RuntimeHostClient = {
      ...runtimeJournalClient(journal), startupListenerIdentity: () => "fixture",
      startupSessionEvidence: async (keys, options) =>
        journal.startupSessionEvidence(keys, options?.includeEvidence, options?.pendingOperationsAfter),
    };
    registry.deliveryWriteOrBusy = async (correlation, operation) => {
      if (correlation.label === "registry.claimStructuredHost") {
        attempted = true;
        await Promise.resolve();
        if (change === "stamp") journal.append({ scope: { type: "session", id }, kind: "session-status", payload: { turn: "idle" } });
        if (change === "account") {
          registry.reconcileConversations([{ engine: "codex", path: artifactPath, accountId: "replacement",
            launchProfile: emptyLaunchProfile({ cwd: directory }), observedAt: "2026-12-29T11:00:00.000Z",
            turn: { state: "idle", source: "lifecycle", terminalAt: null } }]);
          expect(registry.conversation(id)?.generations.at(-1)).toMatchObject({ accountId: "replacement", id: sessionId });
        }
        if (change === "supersedence") {
          const next = registry.ensureConversation("codex", path.join(directory, "successor.jsonl"), null);
          registry.recordSupersedence(id, next.id, "recovery-spawn");
        }
      }
      return write(correlation, operation);
    };
    await adoptStructuredHostsAtStartup({
      registry, client, orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      pipelineEvidence: () => ({ deferred: new Set(), settled: new Set() }),
      adopt: async (received, _options, _env, filter, _processed, hooks) => {
        const entry = received.hostEntry({ engine: "codex", sessionId })!;
        expect(filter!(entry)).toBeTrue();
        const claim = await hooks!.claimHost!(entry, captureProcessIdentity(process.pid));
        expect(Boolean(claim)).toBe(change === "unchanged");
        if (claim) registry.releaseStructuredHostClaim(entry.key, claim.claimOwner!, claim.claimEpoch);
        return [];
      }, adoptClaude: async () => [], schedule: () => ({ unref() {} }),
    });
    expect(attempted).toBeTrue();
    expect(registry.hostEntry({ engine: "codex", sessionId })!.claimOwner).toBeNull();
  } finally {
    registry.deliveryWriteOrBusy = write;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    if (previous === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
    else process.env.LLV_RUNTIME_JOURNAL = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["full", "during health", "deferred"])("%s registration waits again if the pipeline fence returns during backoff", async mode => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-late-survivor-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const key = { engine: "claude" as const, sessionId: "aaaaaaaa-aaaa-0aaa-0aaa-123456789112" };
  const { conversation } = addStructuredRestartConversation(registry, directory, {
    ...key, status: "live", turn: "busy", activeTurnRef: "unfinished",
  });
  const host = Object.assign(new FakeEngineHost(createFakeDeliveryLedger()), { onStateChange: () => () => {} });
  const scheduled: (() => void)[] = [];
  let fenced = mode === "deferred", interrupt = true, claims = 0, restoreOnHealth = false;
  const health = host.health.bind(host);
  host.health = async () => {
    if (interrupt) {
      interrupt = false;
      throw new StructuredStartupDeadlineError("structured startup read deadline exceeded");
    }
    if (restoreOnHealth) fenced = true;
    return health();
  };
  try {
    const client = runtimeJournalClient(journal);
    const boot = () => adoptStructuredHostsAtStartup({
      registry, client, orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      schedule: callback => { scheduled.push(callback); return { unref() {} }; },
      pipelineEvidence: () => ({ settled: new Set(), deferred: new Set(fenced ? [conversation.id] : []) }),
      adopt: async () => [],
      adoptClaude: async (_registry, _options, _env, filter) => {
        if (!filter!(registry.hostEntry(key)!)) return [];
        claims++;
        return [{ key, host: host as never }];
      },
    });
    if (mode !== "deferred") await expect(boot()).rejects.toThrow("deadline");
    else {
      await boot();
      expect(scheduled).toHaveLength(1);
      fenced = false;
      await scheduled.shift()!();
    }
    expect(interrupt).toBeFalse();
    expect(hasStructuredDeliveryHost(key)).toBeFalse();
    restoreOnHealth = mode === "during health";
    fenced = !restoreOnHealth;
    if (mode !== "deferred") await expect(boot()).rejects.toThrow("membership revision changed");
    else await scheduled.shift()!();
    expect(hasStructuredDeliveryHost(key)).toBeFalse();
    restoreOnHealth = false;
    fenced = false;
    if (mode !== "deferred") await boot();
    else await scheduled.shift()!();
    expect(hasStructuredDeliveryHost(key)).toBeTrue();
    expect(claims).toBe(1);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
