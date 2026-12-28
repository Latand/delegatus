import { afterEach, expect, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { emptyLaunchProfile, migrationSuccessorLaunchProfile, sameProviderReceiptOutcome, type NativeGeneration, type ProviderReceipt, type SuccessorProviderPort } from "./contracts";
import {
  captureCodexSourceAuthority,
  SourceOwnershipChangedError,
  preflightCodexSource,
  authorizeCodexForkRetry,
  persistedCodexOperationJournal,
  codexForkArtifacts,
  CodexForkOutcomeUnknownError,
  RegisteredSuccessorProvider,
  SuccessorPendingError,
  type ProviderDependencies,
} from "./provider";
import { CodexAppServerError, type CodexAppServerClient } from "@/lib/accounts/codexAppServer";
import { AgentRegistry, type ConversationObservation, type TmuxHostEvidence } from "@/lib/agent/registry";
import { sessionKey, sessionKeyId } from "@/lib/agent/sessionKey";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { ClaudeStreamBrokerHost } from "@/lib/runtime/claudeStreamBrokerHost";
import { CodexAppServerHost } from "@/lib/runtime/codexAppServerHost";
import { setCpuPortsForTests, type CpuContainment } from "@/lib/runtime/cpuPlacement";
import type { AgentMemoryCell } from "@/lib/runtime/agentMemory";

import { TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH, TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE } from "@/lib/runtime/telegramConnectorEnv";
import { setTelegramLaunchRepairForTests } from "@/lib/telegram/launchReadiness";
import { resetTeamStoreForTests, teamStore, teamStoreFile } from "@/lib/team/store";
import { clearTelegramConnection, deleteTelegramSession, saveTelegramSession, writeTelegramConnection, TELEGRAM_CONNECTOR_TOKEN_ENV } from "@/lib/telegram/sessionStore";
import * as structuredSpawn from "@/lib/runtime/structuredSpawn";
import { advanceConversationMigration, reconcileMigrationInventory } from "./coordinator";
import { accountManager } from "@/lib/accounts/manager";
import { fakeSpawn, FakeAppServer, MemoryEventStore } from "@/lib/runtime/codexAppServerHost.fixture";
import { setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import type { EngineHost, HostState } from "@/lib/runtime/engineHost";
import { StructuredDeliveryControllerUnavailableError } from "@/lib/runtime/structuredDeliveryController";

const roots: string[] = [];

for (const retireAt of ["cancel", "allowed"] as const) {
  test(`a reused legacy Claude receipt checks target authorization after retirement: ${retireAt}`, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-retirement-fence-"));
    roots.push(base);
    const source = accountRoot("claude", base, "source");
    const target = accountRoot("claude", base, "target");
    const registry = new AgentRegistry(path.join(base, "registry.json"));
    const sourcePath = path.join(source.transcriptRoot, "source.jsonl");
    const nativeId = crypto.randomUUID();
    const transcript = path.join(target.transcriptRoot, `${nativeId}.jsonl`);
    fs.writeFileSync(transcript, JSON.stringify({ sessionId: nativeId }) + "\n", { mode: 0o600 });
    const profile = emptyLaunchProfile({ cwd: base, title: "Retirement fence", model: "opus", effort: "high" });
    registry.reconcileConversations([{
      engine: "claude", path: sourcePath, accountId: "source", launchProfile: profile,
      turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: "2026-10-05T10:00:00.000Z",
    }]);
    const conversation = registry.conversationForPath(sourcePath)!;
    let migration = registry.requestConversationReseat(conversation.id, "target").migration!;
    migration = registry.transitionConversationMigration(conversation.id, migration.revision, [migration.phase], { phase: "successor-starting" }).migration!;
    const legacyHost = claudeHost("%47", 4747);
    const receipt: ProviderReceipt = {
      operationId: migration.operationId, nativeId, path: transcript, continuityPaths: [transcript], historyHash: "history",
      host: { kind: "claude-stream", identity: "%47:4747", epoch: 1, verifiedAt: "2026-10-05T10:00:00.000Z", tmuxHost: legacyHost },
    };
    registry.persistMigrationProviderReceipt(conversation.id, migration.revision, migration.operationId, receipt);
    // The running-stage reconfigure joins a migration that already holds its legacy receipt.
    registry.claimConversationReconfigure(conversation.id, {
      operationId: "stage-switch", revision: 1, accountId: "target", profile: { model: "opus", effort: "high", fast: null },
    });
    registry.requestConversationReseat(conversation.id, "target", { operationId: "stage-switch", revision: 1 });
    const before = registry.conversation(conversation.id)!.generations;
    let allowed = true;
    let cancellations = 0;
    let launches = 0;
    let registrations = 0;
    let releases = 0;
    const adopt = spyOn(ClaudeStreamBrokerHost, "adopt").mockImplementation(async () => {
      launches += 1;
      return {
        identity: { sessionId: nativeId }, setWriterFence() {},
        health: async () => ({ status: "idle", sessionKey: nativeId, endpoint: "stdio:retirement-fence", pid: process.pid, processStartIdentity: null,
          eventCursor: 0, protocolVersion: "test", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null }),
        onStateChange: () => () => {}, release: async () => { releases += 1; },
      } as unknown as ClaudeStreamBrokerHost;
    });
    const provider = new RegisteredSuccessorProvider({
      accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source }, registry,
      startCodex: async () => { throw new Error("unexpected Codex client"); }, claudeStatus: async () => ({ loggedIn: true }),
      verifyClaudeHost: async () => true,
      cancelClaude: async () => {
        cancellations += 1;
        await Promise.resolve();
        if (retireAt === "cancel") allowed = false;
        return "absent";
      },
      now: () => "2026-10-05T10:00:00.000Z",
    });
    const structuredFlag = process.env.LLV_STRUCTURED_HOSTS;
    process.env.LLV_STRUCTURED_HOSTS = "1";
    const controller = (process as typeof process & {
      __llvStructuredDeliveryController?: { registerActiveHost: ((item: unknown) => Promise<() => Promise<void>>) | null };
    }).__llvStructuredDeliveryController!;
    const originalRegister = controller.registerActiveHost;
    controller.registerActiveHost = async () => { registrations += 1; return async () => {}; };
    try {
      const result = await advanceConversationMigration(conversation.id, registry, provider, {
        reconfigureOperationId: "stage-switch", authorizeTarget: () => {
          if (!allowed) throw new Error("target account is no longer allowed on this project");
        },
      });
      if (retireAt === "allowed") {
        expect({ launches, registrations }).toEqual({ launches: 1, registrations: 1 });
        expect(result.migration?.phase).toBe("committed");
        expect(result.generations.at(-1)).toMatchObject({ id: nativeId, accountId: "target" });
      } else {
        expect({ launches, registrations }).toEqual({ launches: 0, registrations: 0 });
        expect(result.generations).toEqual(before);
        expect(result.migration).toMatchObject({ phase: "failed-recoverable", errorCode: "target-account-unavailable", error: expect.stringContaining("no longer allowed") });
        expect(registry.snapshot().pendingSuccessorCleanups).toEqual({});
        expect(registry.snapshot().entries[`claude:${nativeId}`]?.claimOwner ?? null).toBeNull();
        expect(cancellations).toBe(2); // Retirement and the coordinator's confirmed discarded-receipt cleanup.
      }
    } finally {
      await provider.cleanup(receipt);
      expect(releases).toBe(launches);
      controller.registerActiveHost = originalRegister;
      adopt.mockRestore();
      if (structuredFlag === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
      else process.env.LLV_STRUCTURED_HOSTS = structuredFlag;
    }
  });
}

function accountRoot(engine: "claude" | "codex", base: string, id: string) {
  const home = path.join(base, id);
  const transcriptRoot = path.join(home, engine === "claude" ? "projects" : "sessions");
  fs.mkdirSync(transcriptRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  fs.chmodSync(transcriptRoot, 0o700);
  return { engine, accountId: id, kind: "managed" as const, home, transcriptRoot, env: { ...process.env } };
}

function codexSessionMeta(id: string, forkedFromId?: string): string {
  return JSON.stringify({
    type: "session_meta",
    payload: { id, ...(forkedFromId ? { forked_from_id: forkedFromId } : {}) },
  }) + "\n";
}

function claudeHost(paneId: string, panePid: number, agentPid = panePid + 10_000): TmuxHostEvidence {
  return {
    kind: "tmux",
    endpoint: "/tmp",
    server: { pid: 700, startIdentity: "server-start" },
    paneId,
    panePid: { pid: panePid, startIdentity: `pane-${panePid}` },
    windowName: "claude-migration-successor",
    agent: { pid: agentPid, startIdentity: `agent-${agentPid}` },
    argv: ["claude"],
  };
}

function titledProviderSource(source: NativeGeneration): NativeGeneration {
  return {
    ...source,
    launchProfile: emptyLaunchProfile({
      ...source.launchProfile,
      cwd: path.dirname(source.path),
      sandbox: "restricted",
      title: source.launchProfile.title ?? "Migrate provider fixture",
    }),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("provider receipt identity ignores timestamp and object key order", () => {
  const tmux = claudeHost("%30", 3030);
  const left: ProviderReceipt = {
    operationId: "canonical-receipt",
    nativeId: "canonical-native",
    path: "/canonical.jsonl",
    continuityPaths: [],
    historyHash: "history",
    host: { kind: "claude-stream", identity: "%30:3030", epoch: 1, verifiedAt: "first", tmuxHost: tmux },
  };
  const right: ProviderReceipt = {
    historyHash: "history",
    continuityPaths: [],
    path: "/canonical.jsonl",
    nativeId: "canonical-native",
    operationId: "canonical-receipt",
    host: {
      verifiedAt: "second",
      epoch: 1,
      identity: "%30:3030",
      kind: "claude-stream",
      tmuxHost: {
        argv: [...tmux.argv],
        agent: { startIdentity: tmux.agent.startIdentity, pid: tmux.agent.pid },
        windowName: tmux.windowName,
        panePid: { startIdentity: tmux.panePid.startIdentity, pid: tmux.panePid.pid },
        paneId: tmux.paneId,
        server: { startIdentity: tmux.server.startIdentity, pid: tmux.server.pid },
        endpoint: tmux.endpoint,
        kind: "tmux",
      },
    },
  };

  expect(sameProviderReceiptOutcome(left, right)).toBeTrue();
});

test.each(["allowed", "revoked", "ownership-error", "cleanup-error"] as const)("publication retains exact cleanup across final authority: %s", async mode => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "publication-custody-"));
  const target = accountRoot("codex", base, "target");
  const registry = new AgentRegistry(path.join(base, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  let owned = true, checks = 0, publications = 0, cleanups = 0;
  const refusal = new Error("source custody revoked"), cleanupFailure = new Error("owned cleanup refused");
  const provider = new RegisteredSuccessorProvider({ registry,
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => target },
    startCodex: async () => { throw new Error("unexpected client"); }, claudeStatus: async () => ({ loggedIn: false }),
    publishCodexHost: async () => { publications++; return async () => {
      cleanups++;
      if (mode === "cleanup-error" && cleanups === 1) throw cleanupFailure;
    }; }, now: () => "2026-11-07T10:00:00.000Z",
  });
  const receipt: ProviderReceipt = { operationId: "publication-custody", nativeId: "successor", path: path.join(target.transcriptRoot, "successor.jsonl"),
    continuityPaths: [], historyHash: "fixture", host: { kind: "codex-app-server", identity: "successor", epoch: 1, verifiedAt: "2026-11-07T10:00:00.000Z" } };
  const input = { engine: "codex" as const, conversationId: "conversation_publication" as const, targetAccountId: "target", launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false }),
    ownsOperation: async () => {
      const answer = owned;
      if (++checks === 2 && mode !== "allowed") {
        owned = false;
        if (mode === "ownership-error") throw refusal;
      }
      return answer;
    }, assertCurrent: () => { if (!owned) throw refusal; },
  };
  try {
    let error: unknown;
    try { await provider.publishHost(receipt, input); } catch (caught) { error = caught; }
    expect(publications).toBe(1);
    if (mode === "allowed") expect(error).toBeUndefined();
    else if (mode === "cleanup-error") {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([refusal, cleanupFailure]);
      expect((error as Error).cause).toBe(refusal);
      owned = true;
      await expect(provider.publishHost(receipt, input)).rejects.toThrow("cleanup is pending");
    } else expect(error).toBe(refusal);
    await provider.cleanup(receipt);
    expect(cleanups).toBe(mode === "cleanup-error" ? 2 : 1);
    expect(publications).toBe(1);
  } finally { registry.close(); fs.rmSync(base, { recursive: true, force: true }); }
});

test("a change to the original reviewer invalidates migration authority even when custody is unchanged", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "migration-authority-"));
  roots.push(cwd);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  try {
    const id = ["aaaaaaaa", "aaaa", "4aaa", "8aaa", "aaaaaaaaaaaa"].join("-");
    const artifactPath = path.join(cwd, `rollout-${id}.jsonl`);
    const conversation = registry.ensureConversation("codex", artifactPath, "source");
    const source = conversation.generations.at(-1)!;
    const profile = emptyLaunchProfile({ cwd, sandbox: "restricted", allowSubagents: true, permissionMode: "on-request", codexApprovalsReviewer: "user" });
    const row = { key: { engine: "codex" as const, sessionId: source.id }, artifactPath, cwd, accountId: "source",
      launchProfile: profile, status: "dead" as const, host: null, claimEpoch: 0, claimOwner: null, pendingAction: null };
    registry.upsert(row);
    const assertCurrent = captureCodexSourceAuthority(registry, conversation.id, source);
    registry.upsert({ ...row, launchProfile: { ...profile, title: "Updated title" } });
    assertCurrent();
    registry.upsert({ ...row, launchProfile: { ...profile, codexApprovalsReviewer: "auto_review" } });
    expect(assertCurrent).toThrow(SourceOwnershipChangedError);
  } finally { registry.close(); }
});

test("a terminal scan with no launch evidence refuses account migration before any native client or publication", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "migration-observation-"));
  roots.push(cwd);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const source = accountRoot("codex", cwd, "source");
  const target = accountRoot("codex", cwd, "target");
  const id = ["bbbbbbbb", "bbbb", "4bbb", "8bbb", "bbbbbbbbbbbb"].join("-");
  const file = path.join(source.transcriptRoot, `rollout-${id}.jsonl`);
  const owner = spyOn(accountManager, "resolveTranscriptOwner").mockReturnValue(source);
  const calls: string[] = [];
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source }, registry,
    startCodex: async () => { calls.push("native"); throw new Error("unexpected native client"); },
    publishCodexHost: async () => { calls.push("publish"); throw new Error("unexpected publication"); },
    claudeStatus: async () => ({ loggedIn: false }), now: () => "2026-10-30T00:00:00Z",
  });
  try {
    fs.writeFileSync(file, [
      { type: "session_meta", payload: { id, cwd } },
      { type: "turn_context", payload: { cwd, sandbox_policy: { type: "read-only" }, approval_policy: "on-request" } },
      { type: "event_msg", payload: { type: "task_complete" } },
    ].map(row => JSON.stringify({ timestamp: "2026-10-30T00:00:00Z", ...row })).join("\n") + "\n");
    const stat = fs.statSync(file);
    const snapshot = await reconcileMigrationInventory(registry, [{ engine: "codex", path: file, cwd, model: null,
      size: stat.size, mtime: stat.mtimeMs / 1000, parent: null, project: "fixture" } as import("@/lib/types").FileEntry], { deferBoardRepair: true });
    const conversation = Object.values(snapshot.conversations)[0]!;
    expect(snapshot.entries).toEqual({});
    expect(snapshot.receipts).toEqual({});
    registry.commitMigrationIntent({ engine: "codex", targetId: "target", origin: "manual", requestId: "scan",
      scope: "all", expectedRevision: registry.engineRouting("codex").revision });
    const result = await advanceConversationMigration(conversation.id, registry, provider);
    expect(result.migration).toMatchObject({ phase: "failed-recoverable", errorCode: "codex-launch-access",
      error: expect.stringContaining("original access settings") });
    expect(result.generations).toHaveLength(1);
    const receipt: ProviderReceipt = { operationId: "retry", nativeId: id, path: file, historyHash: "fixture", continuityPaths: [],
      host: { kind: "codex-app-server", identity: id, epoch: 1, verifiedAt: "2026-10-30T00:00:00Z" } };
    const retry = { engine: "codex" as const, conversationId: conversation.id, launchProfile: result.generations[0]!.launchProfile, targetAccountId: "target" };
    await expect(provider.verify(receipt, retry)).rejects.toThrow("original access settings");
    await expect(provider.publishHost(receipt, retry)).rejects.toThrow("original access settings");
    expect(calls).toEqual([]);
  } finally { owner.mockRestore(); registry.close(); }
});

for (const sandbox of ["full", "restricted"] as const)
test.each(["operator", "profile", "legacy-role"] as const)(`Codex published migration keeps ${sandbox} access and skills policy: %s`, async (kind) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "migration-skills-"));
  roots.push(base);
  const target = accountRoot("codex", base, "target");
  const registry = new AgentRegistry(path.join(base, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: base,
    role: kind === "legacy-role" ? "builder" : null, origin: { kind: "operator" } });
  if (begun.kind !== "created") throw new Error("skills fixture admission failed");
  const nativeId = ["22222222", "2222", "4222", "8222", "222222222222"].join("-");
  const transcript = path.join(target.transcriptRoot, `${nativeId}.jsonl`);
  fs.writeFileSync(transcript, codexSessionMeta(nativeId));
  const sourceId = ["11111111", "1111", "4111", "8111", "111111111111"].join("-");
  const sourcePath = path.join(target.transcriptRoot, `${sourceId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId));
  registry.completeSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId: sourceId }, artifactPath: sourcePath,
    cwd: base, accountId: target.accountId, status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  let omitted: boolean | undefined;
  const reviewer = sandbox === "restricted" ? "user" : "auto_review";
  fs.writeFileSync(path.join(target.home, "config.toml"), `approvals_reviewer="${reviewer === "user" ? "auto_review" : "user"}"`);
  const originalAdopt = CodexAppServerHost.adopt.bind(CodexAppServerHost);
  const restore = setCodexFeatureReaderForTest(() => []);
  const server = new FakeAppServer(nativeId);
  server.threadResponseExtra = kind === "operator" ? {} : { approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } };
  const adopt = spyOn(CodexAppServerHost, "adopt").mockImplementation(async (_id, options) => {
    expect(options).toMatchObject({ approvalPolicy: "on-request", serviceTier: "default",
      ...(sandbox === "full" ? { sandbox: "danger-full-access" } : { permissionProfile: "llv-stage", sandbox: "workspace-write" }) });
    if (sandbox === "full") expect(options.permissionProfile).toBeUndefined();
    omitted = options.omitSkillsInstructions === true;
    return originalAdopt(_id, { ...options, eventStore: new MemoryEventStore(), readProtocolVersion: () => "0.180.0",
      spawnProcess: fakeSpawn(server) });
  });
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => target }, registry,
    startCodex: async () => { throw new Error("unexpected metadata client"); },
    claudeStatus: async () => ({ loggedIn: false }), now: () => "2026-11-11T00:00:00.000Z",
  });
  const receipt = { operationId: `skills-${kind}`, nativeId, path: transcript, continuityPaths: [], historyHash: "history",
    host: { kind: "codex-app-server", identity: nativeId, epoch: 1, verifiedAt: "2026-11-11T00:00:00.000Z" } } as ProviderReceipt;
  try {
    await expect(provider.publishHost(receipt, { engine: "codex", conversationId: begun.receipt.conversationId,
      targetAccountId: target.accountId, launchProfile: emptyLaunchProfile({ cwd: base, sandbox, permissionMode: "on-request", allowSubagents: true, codexApprovalsReviewer: reviewer, serviceTier: "default", omitSkillsInstructions: kind === "profile" }) }))
      .rejects.toThrow("access settings could not be verified");
    expect(omitted).toBe(kind !== "operator");
    expect(server.requests.find(r => r.method === "thread/resume")?.params).toMatchObject({ approvalsReviewer: reviewer,
      approvalPolicy: "on-request", ...(sandbox === "full" ? { sandbox: "danger-full-access" } : { permissions: "llv-stage" }) });
    expect(server.requests.filter(r => r.method === "turn/start" || r.method === "thread/queue/start")).toHaveLength(0);
  } finally { restore(); adopt.mockRestore(); registry.close(); }
});

test("Codex successor host publication is single-owner and cleanup releases that owner", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-published-host-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  let publications = 0;
  let cleanups = 0;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    publishCodexHost: async () => {
      publications += 1;
      await Promise.resolve();
      return async () => { cleanups += 1; };
    },
    now: () => "2026-07-13T12:00:00.000Z",
  });
  const receipt: ProviderReceipt = {
    operationId: "publish-operation",
    nativeId: "22222222-2222-\x34222-8222-222222222222",
    path: path.join(target.transcriptRoot, "22222222-2222-\x34222-8222-222222222222.jsonl"),
    continuityPaths: [],
    historyHash: "history",
    host: {
      kind: "codex-app-server",
      identity: "22222222-2222-\x34222-8222-222222222222",
      epoch: 1,
      verifiedAt: "2026-07-13T12:00:00.000Z",
    },
  };
  const input = {
    engine: "codex" as const,
    conversationId: "conversation_published_host" as const,
    targetAccountId: "target",
    launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false }),
  };

  await Promise.all([provider.publishHost(receipt, input), provider.publishHost(receipt, input)]);
  expect(publications).toBe(1);
  await provider.cleanup(receipt);
  expect(cleanups).toBe(1);
});

test.each(["codex", "claude"] as const)("%s account migration refreshes an adopted seat's memory selector", async (engine) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `llv-provider-seat-memory-${engine}-`));
  roots.push(base);
  const target = accountRoot(engine, base, "target");
  const registry = new AgentRegistry(path.join(base, "provider-registry.json"));
  const nativeId = crypto.randomUUID();
  const transcript = path.join(target.transcriptRoot, `${nativeId}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ sessionId: nativeId }) + "\n", { mode: 0o600 });
  const conversation = registry.ensureConversation(engine, transcript, target.accountId);
  const project = `migration-seat-${engine}`;
  registry.stampOrchestratorSeatIdentity({
    project, seatEpoch: 1, conversationId: conversation.id, predecessorConversationId: null,
    designatedAt: "2026-10-12T09:00:00.000Z", activatedAt: "2026-10-12T09:00:01.000Z",
  });
  let receivedProfile: import("./contracts").LaunchProfile | undefined;
  const capture = async (input: { profile: import("./contracts").LaunchProfile }) => {
    receivedProfile = input.profile;
    return async () => {};
  };
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => target },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    registry,
    ...(engine === "codex" ? { publishCodexHost: capture } : { publishClaudeHost: capture }),
    now: () => "2026-10-12T09:00:02.000Z",
  });
  const receipt: ProviderReceipt = {
    operationId: `seat-migration-${engine}`, nativeId, path: transcript, continuityPaths: [], historyHash: "history",
    host: engine === "codex"
      ? { kind: "codex-app-server", identity: nativeId, epoch: 1, verifiedAt: "2026-10-12T09:00:02.000Z" }
      : { kind: "claude-fork", identity: nativeId, epoch: 1, verifiedAt: "2026-10-12T09:00:02.000Z" },
  };
  await provider.publishHost(receipt, {
    engine, conversationId: conversation.id, targetAccountId: target.accountId,
    launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false, cleanMemory: true, learnedRules: { project: "former-stage-project", roleId: "reviewer" } }),
  });
  expect(receivedProfile?.cleanMemory).toBe(false);
  expect(receivedProfile?.learnedRules).toEqual({ project, roleId: "orchestrator" });
});

test.each(["codex", "claude"] as const)("%s migration keeps an undesignated pipeline orchestrator's memory fence", async (engine) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `llv-provider-pipeline-orchestrator-${engine}-`));
  roots.push(base);
  const target = accountRoot(engine, base, "target");
  const registry = new AgentRegistry(path.join(base, "provider-registry.json"));
  const begun = beginLegacySpawnFixture(registry, {
    engine, cwd: base, role: "orchestrator", explicitProject: "pipeline-project",
    launchProfile: { readOnly: false, cleanMemory: true, learnedRules: { project: "pipeline-project", roleId: "builder" } },
    memberships: [{ kind: "pipeline", containerId: "pipeline-run", role: "orchestrator", slot: "review:1",
      stageId: "review", stageOrder: 1, round: 1, parentConversationId: null }],
  });
  if (begun.kind !== "created") throw new Error("fixture admission failed");
  const nativeId = crypto.randomUUID();
  const transcript = path.join(target.transcriptRoot, `${nativeId}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ sessionId: nativeId }) + "\n", { mode: 0o600 });
  let receivedProfile: import("./contracts").LaunchProfile | undefined;
  const capture = async (input: { profile: import("./contracts").LaunchProfile }) => { receivedProfile = input.profile; return async () => {}; };
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => target },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }), registry,
    ...(engine === "codex" ? { publishCodexHost: capture } : { publishClaudeHost: capture }),
    now: () => "2026-10-12T09:00:02.000Z",
  });
  const receipt: ProviderReceipt = {
    operationId: `pipeline-migration-${engine}`, nativeId, path: transcript, continuityPaths: [], historyHash: "history",
    host: engine === "codex"
      ? { kind: "codex-app-server", identity: nativeId, epoch: 1, verifiedAt: "2026-10-12T09:00:02.000Z" }
      : { kind: "claude-fork", identity: nativeId, epoch: 1, verifiedAt: "2026-10-12T09:00:02.000Z" },
  };
  await provider.publishHost(receipt, {
    engine, conversationId: begun.receipt.conversationId, targetAccountId: target.accountId,
    launchProfile: begun.receipt.launchProfile,
  });
  expect(receivedProfile).toMatchObject({ cleanMemory: true, learnedRules: { project: "pipeline-project", roleId: "builder" } });
  const { learnedRulesForLaunchProfile } = await import("@/lib/memory/roleLaunch");
  expect(await learnedRulesForLaunchProfile(receivedProfile)).toBeUndefined();
});

test("Claude successor cleanup releases its published broker owner", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-published-claude-host-"));
  roots.push(base);
  const source = accountRoot("claude", base, "source");
  const target = accountRoot("claude", base, "target");
  let publications = 0;
  let cleanups = 0;
  let legacyCancellations = 0;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    cancelClaude: async () => { legacyCancellations += 1; return true; },
    publishClaudeHost: async () => {
      publications += 1;
      return async () => { cleanups += 1; };
    },
    now: () => "2026-07-13T12:00:00.000Z",
  });
  const tmux = claudeHost("%45", 4545);
  const receipt: ProviderReceipt = {
    operationId: "publish-claude-operation",
    nativeId: "45454545-4545-\x34545-8545-454545454545",
    path: path.join(target.transcriptRoot, "45454545-4545-\x34545-8545-454545454545.jsonl"),
    continuityPaths: [],
    historyHash: "history",
    host: {
      kind: "claude-stream",
      identity: "%45:4545",
      epoch: 1,
      verifiedAt: "2026-07-13T12:00:00.000Z",
      tmuxHost: tmux,
    },
  };
  await provider.publishHost(receipt, {
    engine: "claude",
    conversationId: "conversation_published_claude_host",
    targetAccountId: "target",
    launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false }),
  });
  await provider.cleanup(receipt);

  expect(publications).toBe(1);
  expect(cleanups).toBe(1);
  expect(legacyCancellations).toBe(0);
});

test("Claude publication waits for controller startup before replacing its verified successor", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-claude-controller-startup-"));
  roots.push(base);
  const source = accountRoot("claude", base, "source");
  const target = accountRoot("claude", base, "target");
  const registry = new AgentRegistry(path.join(base, "provider-registry.json"));
  const nativeId = "47474747-4747-\x34474-8747-474747474747";
  const transcript = path.join(target.transcriptRoot, `${nativeId}.jsonl`);
  fs.writeFileSync(transcript, JSON.stringify({ sessionId: nativeId }) + "\n", { mode: 0o600 });
  const tmux = claudeHost("%47", 4747);
  let tmuxLive = true;
  let cancellations = 0;
  let adoptions = 0;
  let releases = 0;
  const state: HostState = {
    status: "idle",
    sessionKey: nativeId,
    endpoint: "stdio:claude-controller-startup",
    pid: process.pid,
    processStartIdentity: null,
    eventCursor: 0,
    protocolVersion: "test-v1",
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
    account: null,
  };
  let stateListener: ((state: HostState) => void) | null = null;
  const fakeHost = {
    identity: { sessionId: nativeId },
    setWriterFence() {},
    health: async () => state,
    onStateChange(listener: (next: HostState) => void) {
      stateListener = listener;
      return () => { stateListener = null; };
    },
    release: async () => {
      releases += 1;
      stateListener?.({ ...state, status: "dead", endpoint: "stdio:released", pid: null });
    },
  } as unknown as ClaudeStreamBrokerHost & EngineHost;
  const adoptOptions: Array<Record<string, unknown>> = [];
  const adopt = spyOn(ClaudeStreamBrokerHost, "adopt").mockImplementation(async (_sessionId, options) => {
    adoptions += 1;
    adoptOptions.push(options as unknown as Record<string, unknown>);
    return fakeHost;
  });
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    verifyClaudeHost: async () => tmuxLive,
    cancelClaude: async () => {
      if (!tmuxLive) return "absent";
      cancellations += 1;
      tmuxLive = false;
      return true;
    },
    registry,
    now: () => "2026-07-22T09:00:00.000Z",
  });
  const receipt: ProviderReceipt = {
    operationId: "claude-controller-startup",
    nativeId,
    path: transcript,
    continuityPaths: [transcript],
    historyHash: "claude-controller-startup-history",
    host: {
      kind: "claude-stream",
      identity: "%47:4747",
      epoch: 1,
      verifiedAt: "2026-07-22T09:00:00.000Z",
      tmuxHost: tmux,
    },
  };
  const input = {
    engine: "claude" as const,
    conversationId: "conversation_claude_controller_startup" as const,
    targetAccountId: "target",
    /* A row granted more than the default: the successor must carry the grant
       the conversation already holds, not a fresh default (#1732). */
    launchProfile: emptyLaunchProfile({ cwd: base, mcpServers: ["viewer", "telegram"] }),
  };
  const structuredFlag = process.env.LLV_STRUCTURED_HOSTS;
  process.env.LLV_STRUCTURED_HOSTS = "1";
  const controller = (process as typeof process & {
    __llvStructuredDeliveryController?: { registerActiveHost: ((item: unknown) => Promise<() => Promise<void>>) | null };
  }).__llvStructuredDeliveryController!;
  const originalRegister = controller.registerActiveHost;
  controller.registerActiveHost = null;
  try {
    await provider.verify(receipt, { engine: "claude", targetAccountId: "target", launchProfile: input.launchProfile });
    await expect(provider.publishHost(receipt, input)).rejects.toThrow("controller is unavailable");
    expect({ tmuxLive, cancellations, adoptions, releases }).toEqual({
      tmuxLive: true,
      cancellations: 0,
      adoptions: 0,
      releases: 0,
    });

    controller.registerActiveHost = async () => {
      controller.registerActiveHost = null;
      throw new StructuredDeliveryControllerUnavailableError();
    };
    await expect(provider.publishHost(receipt, input)).rejects.toThrow("controller is unavailable");
    expect({ tmuxLive, cancellations, adoptions, releases }).toEqual({
      tmuxLive: false,
      cancellations: 1,
      adoptions: 1,
      releases: 1,
    });

    controller.registerActiveHost = async () => async () => {};
    await provider.verify(receipt, { engine: "claude", targetAccountId: "target", launchProfile: input.launchProfile });
    await provider.publishHost(receipt, input);
    await provider.cleanup(receipt);
    expect({ tmuxLive, cancellations, adoptions, releases }).toEqual({
      tmuxLive: false,
      cancellations: 1,
      adoptions: 2,
      releases: 2,
    });
    /* Every successor launch reads the target account's own configuration and
       replays the row's grant, so the connector survives the migration the
       same way it survives a boot re-host (#1732). */
    expect(adoptOptions).toHaveLength(2);
    for (const options of adoptOptions) {
      expect(options).toMatchObject({
        claudeConfigDir: target.home,
        mcpStatePath: path.join(target.home, ".claude.json"),
        mcpServers: ["viewer", "telegram"],
      });
    }
  } finally {
    controller.registerActiveHost = originalRegister;
    adopt.mockRestore();
    if (structuredFlag === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
    else process.env.LLV_STRUCTURED_HOSTS = structuredFlag;
  }
});

/** A conversation that holds the Telegram tool, and the migrated successor of
    it, driven to the engine through the real host builder. Only the engine
    process is synthetic: it records what it was started with and stops. */
async function publishTelegramSuccessor(base: string, grant: "held" | "withdrawn" | "withdrawn while reconnecting" | "teammate writes" | "owner writes") {
  const source = accountRoot("claude", base, "source");
  const target = accountRoot("claude", base, "target");
  const registryPath = path.join(base, "provider-registry.json");
  const seeded = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(seeded, { engine: "claude", cwd: base, role: "orchestrator",
    origin: { kind: "operator" }, launchProfile: { mcpServers: ["viewer", "telegram"] } });
  if (begun.kind !== "created") throw new Error("conversation reservation failed");
  const sourceId = crypto.randomUUID();
  const sourceTranscript = path.join(source.transcriptRoot, `${sourceId}.jsonl`);
  fs.writeFileSync(sourceTranscript, JSON.stringify({ sessionId: sourceId }) + "\n", { mode: 0o600 });
  const settled = seeded.settleSpawn(begun.receipt.launchId, { key: { engine: "claude", sessionId: sourceId },
    artifactPath: sourceTranscript, cwd: base, accountId: "source", status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error("conversation settlement failed");
  const conversationId = settled.conversation.id;
  /* The profile the migration recorded for its successor while the grant stood. */
  const successorProfile = migrationSuccessorLaunchProfile(seeded.conversation(conversationId)!.generations.at(-1)!.launchProfile);
  expect(successorProfile.mcpServers).toEqual(["viewer", "telegram"]);
  seeded.close();
  const withdraw = () => {
    const file = JSON.parse(fs.readFileSync(registryPath, "utf8")) as {
      conversations: Record<string, { generations: { launchProfile: { mcpServers: string[] } }[] }> };
    file.conversations[conversationId]!.generations.at(-1)!.launchProfile.mcpServers = ["viewer"];
    fs.writeFileSync(registryPath, JSON.stringify(file));
  };
  if (grant === "withdrawn") withdraw();
  const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
  const nativeId = crypto.randomUUID();
  const transcript = path.join(target.transcriptRoot, `${nativeId}.jsonl`);
  fs.writeFileSync(transcript, JSON.stringify({ sessionId: nativeId }) + "\n", { mode: 0o600 });
  const engine = { reached: false, tokenPresent: true, telegramDefinition: null as unknown, notice: null as string | null };
  const adoptHost = ClaudeStreamBrokerHost.adopt.bind(ClaudeStreamBrokerHost);
  const adopt = spyOn(ClaudeStreamBrokerHost, "adopt").mockImplementation((sessionId, options) => adoptHost(sessionId, {
    ...options,
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    spawnProcess: (_binary, args, spawnOptions) => {
      engine.reached = true;
      engine.tokenPresent = Boolean(spawnOptions.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV]);
      const noticeAt = args.indexOf("--append-system-prompt");
      engine.notice = noticeAt >= 0 ? args[noticeAt + 1] ?? null : null;
      const configAt = args.indexOf("--mcp-config");
      engine.telegramDefinition = configAt >= 0
        ? (JSON.parse(fs.readFileSync(args[configAt + 1]!, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers.telegram ?? null
        : null;
      throw new Error("synthetic Claude protocol stopped after launch capture");
    },
  }));
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    verifyClaudeHost: async () => true,
    cancelClaude: async () => "absent",
    registry,
    now: () => "2026-07-22T09:00:00.000Z",
  });
  const receipt = {
    operationId: `claude-telegram-successor-${grant}`,
    nativeId,
    path: transcript,
    continuityPaths: [transcript],
    historyHash: "claude-telegram-successor-history",
    host: { kind: "claude-fork", identity: nativeId, epoch: 1, verifiedAt: "2026-07-22T09:00:00.000Z" },
  } as ProviderReceipt;
  const structuredFlag = process.env.LLV_STRUCTURED_HOSTS;
  process.env.LLV_STRUCTURED_HOSTS = "1";
  const controller = (process as typeof process & {
    __llvStructuredDeliveryController?: { registerActiveHost: ((item: unknown) => Promise<() => Promise<void>>) | null };
  }).__llvStructuredDeliveryController!;
  const originalRegister = controller.registerActiveHost;
  controller.registerActiveHost = async () => async () => {};
  clearTelegramConnection();
  const repair = { checks: 0 };
  if (grant === "teammate writes" || grant === "owner writes") {
    for (const role of ["owner", "member"] as const) teamStore().insertMember({ id: `m_${role}`, name: role, role, status: "active",
      color: "teal", telegram: null, createdAt: "2026-01-01T00:00:00.000Z", createdBy: "claim", revokedAt: null });
    teamStore().admitConversationMember(conversationId, grant === "teammate writes" ? "m_member" : "m_owner");
    const session = saveTelegramSession("placeholder-session-for-telegram-successor-test");
    writeTelegramConnection({ version: 1, status: "connected", credentialRef: session.credentialRef, identity: null,
      lastHealthCheckAt: null, errorCode: null, identityIdUpgradedAt: null });
  }
  if (grant === "withdrawn while reconnecting") {
    /* A credential is stored and the last health check failed. The check the
       launch waits for brings the connection back, and the grant is withdrawn
       while it runs. */
    const session = saveTelegramSession("placeholder-session-for-telegram-successor-test");
    const record = (status: "connected" | "error") => writeTelegramConnection({ version: 1, status,
      credentialRef: session.credentialRef, identity: null, lastHealthCheckAt: null,
      errorCode: status === "error" ? "connector_failed" : null, identityIdUpgradedAt: null });
    record("error");
    setTelegramLaunchRepairForTests({
      healthCheck: async () => { repair.checks += 1; withdraw(); record("connected"); },
      waitMs: 2_000,
      cooldownMs: 0,
    });
  }
  let refusal = "";
  try {
    await provider.publishHost(receipt, { engine: "claude", conversationId, targetAccountId: "target", launchProfile: successorProfile });
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
  } finally {
    if (grant.endsWith("writes")) {
      resetTeamStoreForTests();
      fs.rmSync(path.dirname(teamStoreFile()), { recursive: true, force: true });
    }
    if (grant !== "held" && grant !== "withdrawn") {
      setTelegramLaunchRepairForTests(null);
      deleteTelegramSession();
      clearTelegramConnection();
    }
    controller.registerActiveHost = originalRegister;
    adopt.mockRestore();
    if (structuredFlag === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
    else process.env.LLV_STRUCTURED_HOSTS = structuredFlag;
  }
  const stored = registry.conversation(conversationId)!.generations.at(-1)!.launchProfile.mcpServers;
  registry.close();
  return { engine, refusal, stored, repair };
}

test("a migrated Claude successor of a conversation that holds Telegram starts without the tool while Telegram is disconnected", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-telegram-successor-"));
  roots.push(base);
  const { engine, refusal, stored } = await publishTelegramSuccessor(base, "held");
  /* The launch reaches the engine; the synthetic protocol is what stops it. */
  expect(refusal).toBe("synthetic Claude protocol stopped after launch capture");
  expect(engine).toEqual({ reached: true, tokenPresent: false, telegramDefinition: null, notice: TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE });
  /* This run went without the tool; the conversation's record still holds it. */
  expect(stored).toEqual(["viewer", "telegram"]);
});

test("a migrated Claude successor whose Telegram grant was withdrawn is refused before the engine starts", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-telegram-successor-withdrawn-"));
  roots.push(base);
  const { engine, refusal } = await publishTelegramSuccessor(base, "withdrawn");
  expect(refusal).toBe(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
  expect(engine.reached).toBe(false);
});

test("a migrated Claude successor whose Telegram grant is withdrawn while Telegram reconnects is refused before the engine starts", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-telegram-successor-reconnecting-"));
  roots.push(base);
  const { engine, refusal, repair } = await publishTelegramSuccessor(base, "withdrawn while reconnecting");
  expect(repair.checks).toBe(1);
  expect(refusal).toBe(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
  expect(engine.reached).toBe(false);
  expect(engine.telegramDefinition).toBeNull();
});

test("a migrated Claude successor carries Telegram only while the owner drives the conversation", async () => {
  for (const [grant, held] of [["teammate writes", false], ["owner writes", true]] as const) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-telegram-successor-team-"));
    roots.push(base);
    const { engine, refusal, stored } = await publishTelegramSuccessor(base, grant);
    expect(refusal).toBe("synthetic Claude protocol stopped after launch capture");
    expect({ token: engine.tokenPresent, server: engine.telegramDefinition !== null }).toEqual({ token: held, server: held });
    expect(stored).toEqual(["viewer", "telegram"]);
  }
});

test.each([false, true])("a migrated Claude successor preserves predecessor identity through publication and discard (restart: %s)", async (restart) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-successor-capability-"));
  roots.push(base);
  const source = accountRoot("claude", base, "source");
  const target = accountRoot("claude", base, "target");
  const registry = new AgentRegistry(path.join(base, "provider-registry.json"));
  const nativeId = "48484848-4848-\x34848-8848-484848484848";
  const transcript = path.join(target.transcriptRoot, `${nativeId}.jsonl`);
  fs.writeFileSync(transcript, JSON.stringify({ sessionId: nativeId }) + "\n", { mode: 0o600 });
  /* The migrated conversation owns the successor's transcript, as it does once
     the migration has recorded the successor generation. */
  const launch = registry.beginSpawn("claude", base, { cwd: base, title: "Migrated conversation" });
  registry.settleSpawn(launch.launchId, {
    key: { engine: "claude", sessionId: nativeId }, artifactPath: transcript, cwd: base, accountId: "target",
    status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
  });
  const before = registry.rotateSpawnCapabilityForReceipt(launch.launchId);
  const fakeHost = {
    identity: { sessionId: nativeId },
    setWriterFence() {},
    health: async () => ({
      status: "idle", sessionKey: nativeId, endpoint: "stdio:successor", pid: process.pid, processStartIdentity: null,
      eventCursor: 0, protocolVersion: "test-v1", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
    }),
    onStateChange: () => () => {},
    release: async () => {},
  } as unknown as ClaudeStreamBrokerHost & EngineHost;
  const adoptOptions: Array<{ env?: NodeJS.ProcessEnv }> = [];
  const adopt = spyOn(ClaudeStreamBrokerHost, "adopt").mockImplementation(async (_sessionId, options) => {
    adoptOptions.push(options as { env?: NodeJS.ProcessEnv });
    return fakeHost;
  });
  const dependencies: ProviderDependencies = {
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    verifyClaudeHost: async () => true,
    cancelClaude: async () => "absent",
    registry,
    now: () => "2026-07-22T09:00:00.000Z",
  };
  const provider = new RegisteredSuccessorProvider(dependencies);
  const receipt: ProviderReceipt = {
    operationId: "claude-successor-capability",
    nativeId,
    path: transcript,
    continuityPaths: [transcript],
    historyHash: "claude-successor-capability-history",
    host: { kind: "claude-fork", identity: nativeId, epoch: 1, verifiedAt: "2026-07-22T09:00:00.000Z" },
  } as ProviderReceipt;
  const input = {
    engine: "claude" as const,
    conversationId: launch.conversationId,
    targetAccountId: "target",
    launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false }),
  };
  const structuredFlag = process.env.LLV_STRUCTURED_HOSTS;
  process.env.LLV_STRUCTURED_HOSTS = "1";
  const controller = (process as typeof process & {
    __llvStructuredDeliveryController?: { registerActiveHost: ((item: unknown) => Promise<() => Promise<void>>) | null };
  }).__llvStructuredDeliveryController!;
  const originalRegister = controller.registerActiveHost;
  controller.registerActiveHost = async () => async () => {};
  try {
    await provider.publishHost(receipt, input);
    expect(adoptOptions).toHaveLength(1);
    const capability = adoptOptions[0]!.env?.LLV_SPAWN_CAPABILITY ?? "";
    /* Both hosts can make HTTP calls until the successor commits. */
    expect(capability).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(capability))).toBe(launch.conversationId);
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(before))).toBe(launch.conversationId);

    /* The predecessor serves until the migration commits. A discarded
       successor hands its identity back. */
    const cleanupProvider = restart
      ? new RegisteredSuccessorProvider({ ...dependencies, registry: new AgentRegistry(registry.filename) })
      : provider;
    await cleanupProvider.cleanup(receipt);
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(before))).toBe(launch.conversationId);
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(capability))).toBeNull();

    /* So does a successor that never started. */
    adopt.mockImplementation(async () => { throw new Error("successor adoption failed"); });
    const attempt = (n: number): ProviderReceipt => {
      const id = ["48484848", "4848", "4848", "8848", `48484848484${n}`].join("-");
      return { ...receipt, operationId: `claude-successor-capability-${n}`, nativeId: id, host: { ...receipt.host, identity: id } } as ProviderReceipt;
    };
    await expect(provider.publishHost(attempt(2), input)).rejects.toThrow("successor adoption failed");
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(before))).toBe(launch.conversationId);

    /* A later launch that rotated again owns the identity: a discard does not
       take it back. */
    adopt.mockImplementation(async (_sessionId, options) => {
      adoptOptions.push(options as { env?: NodeJS.ProcessEnv });
      return fakeHost;
    });
    const third = attempt(3);
    await provider.publishHost(third, input);
    const relaunched = registry.rotateSpawnCapabilityForReceipt(launch.launchId);
    await provider.cleanup(third);
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(relaunched))).toBe(launch.conversationId);
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(before))).toBeNull();
  } finally {
    controller.registerActiveHost = originalRegister;
    adopt.mockRestore();
    if (structuredFlag === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
    else process.env.LLV_STRUCTURED_HOSTS = structuredFlag;
  }
});

test("a second provider instance that republishes a successor discards its pending identity when it releases the host", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-successor-republish-"));
  roots.push(base);
  const source = accountRoot("claude", base, "source");
  const target = accountRoot("claude", base, "target");
  const registry = new AgentRegistry(path.join(base, "provider-registry.json"));
  const nativeId = "49494949-4949-\x34949-8949-494949494949";
  const transcript = path.join(target.transcriptRoot, `${nativeId}.jsonl`);
  fs.writeFileSync(transcript, JSON.stringify({ sessionId: nativeId }) + "\n", { mode: 0o600 });
  const launch = registry.beginSpawn("claude", base, { cwd: base, title: "Migrated conversation" });
  registry.settleSpawn(launch.launchId, {
    key: { engine: "claude", sessionId: nativeId }, artifactPath: transcript, cwd: base, accountId: "target",
    status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
  });
  const before = registry.rotateSpawnCapabilityForReceipt(launch.launchId);
  const fakeHost = {
    identity: { sessionId: nativeId },
    setWriterFence() {},
    health: async () => ({
      status: "idle", sessionKey: nativeId, endpoint: "stdio:successor", pid: process.pid, processStartIdentity: null,
      eventCursor: 0, protocolVersion: "test-v1", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
    }),
    onStateChange: () => () => {},
    release: async () => {},
  } as unknown as ClaudeStreamBrokerHost & EngineHost;
  const adoptOptions: Array<{ env?: NodeJS.ProcessEnv }> = [];
  const adopt = spyOn(ClaudeStreamBrokerHost, "adopt").mockImplementation(async (_sessionId, options) => {
    adoptOptions.push(options as { env?: NodeJS.ProcessEnv });
    return fakeHost;
  });
  const dependencies: ProviderDependencies = {
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    verifyClaudeHost: async () => true,
    cancelClaude: async () => "absent",
    registry,
    now: () => "2026-07-22T09:00:00.000Z",
  };
  const receipt: ProviderReceipt = {
    operationId: "claude-successor-republish",
    nativeId,
    path: transcript,
    continuityPaths: [transcript],
    historyHash: "claude-successor-republish-history",
    host: { kind: "claude-fork", identity: nativeId, epoch: 1, verifiedAt: "2026-07-22T09:00:00.000Z" },
  } as ProviderReceipt;
  const input = {
    engine: "claude" as const,
    conversationId: launch.conversationId,
    targetAccountId: "target",
    launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false }),
  };
  const structuredFlag = process.env.LLV_STRUCTURED_HOSTS;
  process.env.LLV_STRUCTURED_HOSTS = "1";
  const controller = (process as typeof process & {
    __llvStructuredDeliveryController?: {
      registerActiveHost: ((item: unknown) => Promise<() => Promise<void>>) | null;
      activeHosts: Map<string, EngineHost> | null;
      releaseActiveHost: ((key: unknown) => Promise<boolean>) | null;
    };
  }).__llvStructuredDeliveryController!;
  const originalRegister = controller.registerActiveHost;
  const originalHosts = controller.activeHosts;
  const originalRelease = controller.releaseActiveHost;
  const hosts = new Map<string, EngineHost>();
  const id = sessionKeyId(sessionKey("claude", nativeId)!);
  controller.registerActiveHost = async () => { hosts.set(id, fakeHost); return async () => { hosts.delete(id); }; };
  controller.activeHosts = hosts;
  controller.releaseActiveHost = async () => hosts.delete(id);
  try {
    /* Instance A starts the successor and stages its identity. */
    await new RegisteredSuccessorProvider(dependencies).publishHost(receipt, input);
    expect(adoptOptions).toHaveLength(1);
    const capability = adoptOptions[0]!.env?.LLV_SPAWN_CAPABILITY ?? "";
    const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(capability))).toBe(launch.conversationId);

    /* A later pass builds instance B, which finds the host already held and
       adopts nothing; when ownership is lost it releases the host, and the
       identity staged for that host goes with it. */
    const second = new RegisteredSuccessorProvider(dependencies);
    await second.publishHost(receipt, input);
    expect(adoptOptions).toHaveLength(1);
    await second.cleanup(receipt);
    expect(hosts.size).toBe(0);
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(before))).toBe(launch.conversationId);
    expect(registry.conversationIdForSpawnCapabilityDigest(digest(capability))).toBeNull();
  } finally {
    controller.registerActiveHost = originalRegister;
    controller.activeHosts = originalHosts;
    controller.releaseActiveHost = originalRelease;
    adopt.mockRestore();
    if (structuredFlag === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
    else process.env.LLV_STRUCTURED_HOSTS = structuredFlag;
  }
});

test.each(["codex", "claude"] as const)("a %s migration successor confirms its memory delivery and runs in the conversation's CPU cell", async (engine) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `llv-provider-${engine}-successor-cpu-`));
  roots.push(base);
  const source = accountRoot(engine, base, "source");
  const target = accountRoot(engine, base, "target");
  const registry = new AgentRegistry(path.join(base, "provider-registry.json"));
  if (engine === "codex") {
    fs.writeFileSync(path.join(target.home, "config.toml"), "[features]\nmemories = true\n");
    fs.mkdirSync(path.join(target.home, "memories"), { recursive: true });
    fs.writeFileSync(path.join(target.home, "memories", "memory_summary.md"), "The migration successor is launched with native memories disabled.");
  }
  const { recordLessonRequest, leaveLessons } = await import("@/lib/memory/roleStore");
  const { deliveredRuleToConversation, memoryDeliveries } = await import("@/lib/memory/deliveryLedger");
  const lessonSource = { project: `successor-rules-${engine}`, pipelineId: `successor-rules-${engine}`, stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_successor_rules" };
  const rule = "Check the current owner before replaying a persisted acknowledgement.";
  const hash = crypto.createHash("sha256").update(rule).digest("hex");
  recordLessonRequest({ ...lessonSource, at: "2026-10-11T00:00:00.000Z" });
  const id = leaveLessons({ request: lessonSource, source: lessonSource, lessons: [{ scope: "role", rule, why: "An acknowledgement was replayed with a different owner." }], none: null }).left[0]!.id;
  const fakeHost = {
    setWriterFence() {},
    health: async () => ({ status: "idle", sessionKey: "successor", endpoint: "stdio:successor", pid: process.pid, processStartIdentity: null,
      eventCursor: 0, protocolVersion: "test-v1", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null }),
    onStateChange: () => () => {},
    release: async () => {},
  };
  const cells: Array<AgentMemoryCell | null> = [];
  const capture = async (sessionId: string, options: { memoryCell?: AgentMemoryCell | null; developerInstructions?: string; appendSystemPrompt?: string; nativeMemoryEnabled?: boolean; omitSkillsInstructions?: boolean }) => {
    cells.push(options.memoryCell ?? null);
    expect(engine === "codex" ? options.developerInstructions : options.appendSystemPrompt).toContain(rule);
    if (engine === "codex") {
      expect(options.nativeMemoryEnabled).toBe(false);
      expect(options.omitSkillsInstructions).toBe(true);
    }
    return { ...fakeHost, identity: engine === "codex" ? { threadId: sessionId } : { sessionId } };
  };
  const adopt = engine === "codex"
    ? spyOn(CodexAppServerHost, "adopt").mockImplementation(capture as unknown as typeof CodexAppServerHost.adopt)
    : spyOn(ClaudeStreamBrokerHost, "adopt").mockImplementation(capture as unknown as typeof ClaudeStreamBrokerHost.adopt);
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    verifyClaudeHost: async () => true,
    cancelClaude: async () => "absent",
    registry,
    now: () => "2026-10-07T09:00:00.000Z",
  });
  const launch = (member: "pipeline" | null) => {
    const begun = registry.beginSpawn(engine, base, { cwd: base, title: "Migrated conversation" });
    if (member) registry.rememberMembership(begun.conversationId, { kind: member, containerId: "pipeline_successor", role: "builder", slot: "build:1",
      stageId: null, stageOrder: null, round: null, parentConversationId: null });
    return begun.conversationId;
  };
  let attempt = 0;
  const publishedConversations: string[] = [];
  const publish = (conversationId: string) => {
    publishedConversations.push(conversationId);
    attempt += 1;
    const nativeId = ["50505050", "5050", "4050", "8050", `50505050505${attempt}`].join("-");
    const transcript = path.join(target.transcriptRoot, `${nativeId}.jsonl`);
    fs.writeFileSync(transcript, JSON.stringify({ sessionId: nativeId }) + "\n", { mode: 0o600 });
    const receipt = { operationId: `${engine}-successor-cpu-${attempt}`, nativeId, path: transcript, continuityPaths: [transcript], historyHash: `history-${attempt}`,
      host: engine === "codex"
        ? { kind: "codex-app-server", identity: nativeId, epoch: 1, verifiedAt: "2026-10-07T09:00:00.000Z" }
        : { kind: "claude-fork", identity: nativeId, epoch: 1, verifiedAt: "2026-10-07T09:00:00.000Z" } } as ProviderReceipt;
    return provider.publishHost(receipt, { engine, conversationId: conversationId as `conversation_${string}`, targetAccountId: "target", launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false, allowSubagents: true, ...(engine === "codex" ? { omitSkillsInstructions: true } : {}), learnedRules: { project: lessonSource.project, roleId: lessonSource.roleId } }) });
  };
  const saved = { structured: process.env.LLV_STRUCTURED_HOSTS, cpu: process.env.LLV_AGENT_CPU, memory: process.env.LLV_AGENT_MEMORY };
  Object.assign(process.env, { LLV_STRUCTURED_HOSTS: "1", LLV_AGENT_CPU: "auto", LLV_AGENT_MEMORY: "off" });
  const controller = (process as typeof process & {
    __llvStructuredDeliveryController?: { registerActiveHost: ((item: unknown) => Promise<() => Promise<void>>) | null };
  }).__llvStructuredDeliveryController!;
  const originalRegister = controller.registerActiveHost;
  controller.registerActiveHost = async () => {
    expect(deliveredRuleToConversation(publishedConversations.at(-1)!, id, hash)).toBe(true);
    return async () => {};
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    setCpuPortsForTests({ probe: () => ({ kind: "available", systemdVersion: 255 }), cpus: 24, agentSlice: "test-agents.slice", workSlice: "test-agents-work.slice", runner: () => "" });
    await publish(launch("pipeline"));
    await publish(launch(null));
    expect(cells.map((cell) => cell?.plan.cpu)).toMatchObject([
      { workload: "work", slice: "test-agents-work.slice", weight: 100, quotaPercent: 300 },
      { workload: "operator", slice: "test-agents.slice", weight: 1000, quotaPercent: null },
    ]);
    for (const conversationId of publishedConversations) {
      const delivery = memoryDeliveries().find(row => row.delivery.conversationId === conversationId)?.delivery;
      expect(delivery?.rules).toEqual(expect.arrayContaining([expect.objectContaining({ id, hash })]));
      expect(deliveredRuleToConversation(conversationId, id, hash)).toBe(true);
      if (engine === "codex") expect(delivery?.engineMemory).toEqual([]);
    }
    const reason = "the kernel applied no CPU controls to a scope in test-agents.slice; the cpu controller is off on one of its ancestors";
    setCpuPortsForTests({ probe: (): CpuContainment => ({ kind: "missing", reason }), runner: () => "" });
    await expect(publish(launch("pipeline"))).rejects.toThrow(`CPU containment for agent work is unavailable: ${reason}`);
    expect(cells).toHaveLength(2);
  } finally {
    warn.mockRestore();
    setCpuPortsForTests(null);
    controller.registerActiveHost = originalRegister;
    adopt.mockRestore();
    for (const [key, value] of [["LLV_STRUCTURED_HOSTS", saved.structured], ["LLV_AGENT_CPU", saved.cpu], ["LLV_AGENT_MEMORY", saved.memory]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("a Codex successor whose launch environment cannot be built hands the predecessor its capability back", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-successor-capability-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const registry = new AgentRegistry(path.join(base, "provider-registry.json"));
  const launch = registry.beginSpawn("codex", base, { cwd: base, title: "Migrated Codex conversation" });
  const before = registry.rotateSpawnCapabilityForReceipt(launch.launchId);
  const nativeId = ["49494949", "4949", "4949", "8949", "494949494949"].join("-");
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    registry,
    now: () => "2026-07-22T09:00:00.000Z",
  });
  const receipt: ProviderReceipt = {
    operationId: "codex-successor-capability",
    nativeId,
    path: path.join(target.transcriptRoot, `${nativeId}.jsonl`),
    continuityPaths: [],
    historyHash: "codex-successor-capability-history",
    host: { kind: "codex-app-server", identity: nativeId, epoch: 1, verifiedAt: "2026-07-22T09:00:00.000Z" },
  };
  const structuredFlag = process.env.LLV_STRUCTURED_HOSTS;
  process.env.LLV_STRUCTURED_HOSTS = "1";
  const materialize = spyOn(structuredSpawn, "materializeStructuredHostAccess").mockImplementation(() => {
    throw new Error("scratch directory unavailable");
  });
  try {
    await expect(provider.publishHost(receipt, {
      engine: "codex",
      conversationId: launch.conversationId,
      targetAccountId: "target",
      launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false }),
    })).rejects.toThrow("scratch directory unavailable");
    expect(materialize).toHaveBeenCalledTimes(1);
    const digest = crypto.createHash("sha256").update(before).digest("hex");
    expect(registry.conversationIdForSpawnCapabilityDigest(digest)).toBe(launch.conversationId);
    /* Nothing was started, so the host claim is released as well. */
    const entry = registry.readOnlySnapshot().entries[`codex:${nativeId}`];
    expect(entry?.claimOwner ?? null).toBeNull();
  } finally {
    materialize.mockRestore();
    if (structuredFlag === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
    else process.env.LLV_STRUCTURED_HOSTS = structuredFlag;
  }
});

test("a fenced Claude publication keeps receipt cleanup available", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-fenced-claude-publication-"));
  roots.push(base);
  const source = accountRoot("claude", base, "source");
  const target = accountRoot("claude", base, "target");
  let ownershipChecks = 0;
  const cancelled: string[] = [];
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    cancelClaude: async (host) => { cancelled.push(host.paneId); return true; },
    publishClaudeHost: async (input) => {
      if (input.ownsOperation && !await input.ownsOperation()) return async () => {};
      throw new Error("stale publication unexpectedly retained ownership");
    },
    now: () => "2026-07-20T12:00:00.000Z",
  });
  const tmux = claudeHost("%46", 4646);
  const receipt: ProviderReceipt = {
    operationId: "fenced-claude-publication",
    nativeId: "46464646-4646-\x34646-8646-464646464646",
    path: path.join(target.transcriptRoot, "46464646-4646-\x34646-8646-464646464646.jsonl"),
    continuityPaths: [],
    historyHash: "history",
    host: {
      kind: "claude-stream",
      identity: "%46:4646",
      epoch: 1,
      verifiedAt: "2026-07-20T12:00:00.000Z",
      tmuxHost: tmux,
    },
  };

  await provider.publishHost(receipt, {
    engine: "claude",
    conversationId: "conversation_fenced_claude_publication",
    targetAccountId: "target",
    launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false }),
    ownsOperation: async () => {
      ownershipChecks += 1;
      return ownershipChecks === 1;
    },
  });
  await provider.cleanup(receipt);

  expect(ownershipChecks).toBeGreaterThanOrEqual(2);
  expect(cancelled).toEqual(["%46"]);
});

const FORK_SOURCE_ID = "019f423a-d6e9-\x34903-b597-3e676b6ff3d4";
const FORK_OPERATION_ID = "7d1c2b3a-4e5f-\x34a6b-8c7d-9e0f1a2b3c4d";

function claudeForkFixture(base: string) {
  const source = accountRoot("claude", base, "source");
  const target = accountRoot("claude", base, "target");
  const sourcePath = path.join(source.transcriptRoot, "-repo", `${FORK_SOURCE_ID}.jsonl`);
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true, mode: 0o700 });
  const quoted = `"sessionId":"${FORK_SOURCE_ID}"`;
  fs.writeFileSync(sourcePath, [
    JSON.stringify({ type: "user", sessionId: FORK_SOURCE_ID, cwd: "/repo", message: { role: "user", content: "Привіт, почнімо ✅" } }),
    JSON.stringify({ type: "summary", leafUuid: "leaf", summary: "carries no session field" }),
    JSON.stringify({ type: "assistant", sessionId: FORK_SOURCE_ID, message: { role: "assistant", content: [{ type: "text", text: `a quoted ${quoted} inside a value` }] } }),
  ].join("\n") + "\n", { mode: 0o600 });
  const sourceGeneration: NativeGeneration = {
    id: FORK_SOURCE_ID,
    path: sourcePath,
    accountId: "source",
    launchProfile: migrationSuccessorLaunchProfile(emptyLaunchProfile({ cwd: "/repo", model: "fable", title: "Claude session" })),
    historyHash: null,
    host: null,
    createdAt: "2026-07-10T11:00:00.000Z",
    archivedAt: null,
  };
  const dependencies = {
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    registry: new AgentRegistry(path.join(base, "provider-registry.json")),
    claudeJournalRoot: path.join(base, "claude-operations"),
    now: () => "2026-07-10T12:00:00.000Z",
  } satisfies ProviderDependencies;
  const input = {
    engine: "claude" as const,
    operationId: FORK_OPERATION_ID,
    conversationId: "conversation_fork_test" as const,
    targetAccountId: "target",
    source: sourceGeneration,
    recordContinuityPath() {},
  };
  const successorPath = path.join(target.transcriptRoot, "-repo", `${FORK_OPERATION_ID}.jsonl`);
  return { source, target, sourcePath, sourceGeneration, dependencies, input, successorPath };
}

for (const engine of ["claude", "codex"] as const) test(`a ${engine} migration rejects an owned writable transcript root inside a private home`, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-root-safety-"));
  roots.push(base);
  const fixture = claudeForkFixture(base);
  const target = accountRoot(engine, base, "unsafe-target");
  const source = accountRoot(engine, base, "owned-source");
  const sourcePath = path.join(source.transcriptRoot, "source.jsonl");
  fs.writeFileSync(sourcePath, "", { mode: 0o600 });
  fs.chmodSync(target.home, 0o700);
  fs.chmodSync(target.transcriptRoot, 0o775);
  const provider = new RegisteredSuccessorProvider({ ...fixture.dependencies,
    accounts: { resolveTranscriptOwner: () => source, resolveSpawn: () => target } });
  await expect(provider.create({ ...fixture.input, engine, source: { ...fixture.input.source, path: sourcePath,
    launchProfile: { ...fixture.input.source.launchProfile, readOnly: false } }, targetAccountId: "unsafe-target" }))
    .rejects.toThrow("target transcript root failed safety checks");
  expect(fs.statSync(target.home).mode & 0o777).toBe(0o700);
  expect(fs.statSync(target.transcriptRoot).mode & 0o777).toBe(0o775);
  expect(Object.values(fixture.dependencies.registry.readOnlySnapshot().receipts)).toHaveLength(0);
});

test("Claude successor is a fork the viewer writes into the target root, with no launch", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-claude-fork-"));
  roots.push(base);
  const fixture = claudeForkFixture(base);
  const recorded: string[] = [];
  const provider = new RegisteredSuccessorProvider(fixture.dependencies);

  const receipt = await provider.create({ ...fixture.input, recordContinuityPath(pathname) { recorded.push(pathname); } });

  expect(receipt).toEqual({
    operationId: FORK_OPERATION_ID,
    nativeId: FORK_OPERATION_ID,
    path: fixture.successorPath,
    continuityPaths: [fixture.successorPath],
    historyHash: expect.any(String),
    host: { kind: "claude-fork", identity: FORK_OPERATION_ID, epoch: 1, verifiedAt: "2026-07-10T12:00:00.000Z" },
  });
  expect(recorded).toEqual([fixture.successorPath]);
  const forked = fs.readFileSync(fixture.successorPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(forked.map((record) => record.sessionId)).toEqual([FORK_OPERATION_ID, undefined, FORK_OPERATION_ID]);
  expect((forked[0]!.message as { content: string }).content).toBe("Привіт, почнімо ✅");
  /* A mention inside a value is text, not identity: it stays as written. */
  expect(JSON.stringify(forked[2])).toContain(FORK_SOURCE_ID);
  expect(fs.statSync(fixture.successorPath).mode & 0o777).toBe(0o600);
  expect(Object.values(fixture.dependencies.registry.snapshot().receipts)).toHaveLength(0);
  await expect(provider.verify(receipt, { engine: "claude", targetAccountId: "target", launchProfile: fixture.sourceGeneration.launchProfile }))
    .resolves.toBeUndefined();
});

test("Claude successor verification rejects a fork that is no longer durable", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-claude-fork-missing-"));
  roots.push(base);
  const fixture = claudeForkFixture(base);
  const provider = new RegisteredSuccessorProvider(fixture.dependencies);
  const receipt = await provider.create(fixture.input);
  fs.rmSync(receipt.path);

  await expect(provider.verify(receipt, { engine: "claude", targetAccountId: "target", launchProfile: fixture.sourceGeneration.launchProfile }))
    .rejects.toThrow("durable");
});

test("a legacy tmux successor receipt still verifies pane liveness", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-claude-legacy-pane-"));
  roots.push(base);
  const source = accountRoot("claude", base, "source");
  const target = accountRoot("claude", base, "target");
  let verifiedHost: TmuxHostEvidence | null = null;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    verifyClaudeHost: async (host) => { verifiedHost = host; return false; },
    registry: new AgentRegistry(path.join(base, "provider-registry.json")),
    now: () => "2026-07-10T12:00:00.000Z",
  });
  const transcript = path.join(target.transcriptRoot, "legacy-pane.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({ sessionId: "legacy-pane" }) + "\n", { mode: 0o600 });
  const receipt: ProviderReceipt = {
    operationId: "legacy-pane",
    nativeId: "legacy-pane",
    path: transcript,
    continuityPaths: [],
    historyHash: "history",
    host: { kind: "claude-stream", identity: "%12:1212", epoch: 1, verifiedAt: "2026-07-10T12:00:00.000Z", tmuxHost: claudeHost("%12", 1212) },
  };

  await expect(provider.verify(receipt, { engine: "claude", targetAccountId: "target", launchProfile: emptyLaunchProfile({ cwd: "/repo" }) }))
    .rejects.toThrow("host is not live");
  expect(verifiedHost).toMatchObject({ paneId: "%12", panePid: { pid: 1212 } });
});

test("Claude cleanup cancels only the pane PID recorded by the losing receipt", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-claude-cleanup-fence-"));
  roots.push(base);
  const source = accountRoot("claude", base, "source");
  const target = accountRoot("claude", base, "target");
  const cancelled: Array<[string, number]> = [];
  let observedPid = 999;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    cancelClaude: async (host) => {
      if (observedPid !== host.panePid.pid) return false;
      cancelled.push([host.paneId, host.panePid.pid]);
      return true;
    },
    registry: new AgentRegistry(path.join(base, "provider-registry.json")),
    claudeJournalRoot: path.join(base, "claude-operations"),
    now: () => "2026-07-10T12:00:00.000Z",
  });
  const receipt = {
    operationId: "cleanup-fence",
    nativeId: "cleanup-fence",
    path: path.join(target.transcriptRoot, "cleanup-fence.jsonl"),
    continuityPaths: [],
    historyHash: "history",
    host: { kind: "claude-stream" as const, identity: "%7:77", epoch: 1, verifiedAt: "2026-07-10T12:00:00.000Z", tmuxHost: claudeHost("%7", 77) },
  };

  const structuredFlag = process.env.LLV_STRUCTURED_HOSTS;
  process.env.LLV_STRUCTURED_HOSTS = "0";
  try {
    await provider.publishHost(receipt, {
      engine: "claude",
      conversationId: "conversation_cleanup_fence",
      targetAccountId: "target",
      launchProfile: emptyLaunchProfile({ cwd: base, readOnly: false }),
    });
  } finally {
    if (structuredFlag === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
    else process.env.LLV_STRUCTURED_HOSTS = structuredFlag;
  }
  await expect(provider.cleanup(receipt)).rejects.toThrow("cleanup is still pending");
  expect(cancelled).toEqual([]);
  observedPid = 77;
  await provider.cleanup(receipt);
  expect(cancelled).toEqual([["%7", 77]]);

  const providerWithoutCleanup = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    now: () => "2026-07-10T12:00:00.000Z",
  });
  await expect(providerWithoutCleanup.cleanup(receipt)).rejects.toThrow("cleanup is still pending");

  const absentProvider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    cancelClaude: async () => "absent",
    now: () => "2026-07-10T12:00:00.000Z",
  });
  await absentProvider.cleanup(receipt);

  const unverifiableProvider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => { throw new Error("unexpected Codex client"); },
    claudeStatus: async () => ({ loggedIn: true }),
    cancelClaude: async () => "unverifiable",
    now: () => "2026-07-10T12:00:00.000Z",
  });
  await expect(unverifiableProvider.cleanup(receipt)).rejects.toThrow("cleanup is still pending");
});

test("concurrent Claude creates publish one fork and return one receipt", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-claude-fork-concurrent-"));
  roots.push(base);
  const fixture = claudeForkFixture(base);
  const provider = new RegisteredSuccessorProvider(fixture.dependencies);

  const receipts = await Promise.all([provider.create(fixture.input), provider.create(fixture.input)]);

  expect(receipts[0]).toEqual(receipts[1]);
  expect(fs.readdirSync(path.dirname(fixture.successorPath)).sort()).toEqual([
    `${FORK_OPERATION_ID}.jsonl`,
    `${FORK_OPERATION_ID}.jsonl.llv-receipt.json`,
  ]);
  expect(Object.values(fixture.dependencies.registry.snapshot().receipts)).toHaveLength(0);
});

test("Claude create writes no fork when continuity persistence fails", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-claude-fork-continuity-failure-"));
  roots.push(base);
  const fixture = claudeForkFixture(base);

  await expect(new RegisteredSuccessorProvider(fixture.dependencies).create({
    ...fixture.input,
    recordContinuityPath() { throw new Error("registry unavailable"); },
  })).rejects.toThrow("registry unavailable");

  expect(fs.existsSync(path.dirname(fixture.successorPath))).toBeFalse();
});

test("Claude replay after a crash between the fork and its receipt reuses the fork", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-claude-fork-replay-"));
  roots.push(base);
  const fixture = claudeForkFixture(base);

  await expect(new RegisteredSuccessorProvider({
    ...fixture.dependencies,
    afterClaudeForked() { throw new Error("simulated crash after fork"); },
  }).create(fixture.input)).rejects.toThrow("simulated crash after fork");
  const written = fs.statSync(fixture.successorPath);

  const receipt = await new RegisteredSuccessorProvider(fixture.dependencies).create(fixture.input);

  expect(receipt.path).toBe(fixture.successorPath);
  const reused = fs.statSync(fixture.successorPath);
  expect([reused.ino, reused.mtimeMs, reused.size]).toEqual([written.ino, written.mtimeMs, written.size]);
});

test("Claude fork receipt cleanup owns no pane", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-claude-fork-cleanup-"));
  roots.push(base);
  const fixture = claudeForkFixture(base);
  const provider = new RegisteredSuccessorProvider({
    ...fixture.dependencies,
    cancelClaude: async () => { throw new Error("a fork has no pane to cancel"); },
  });
  const receipt = await provider.create(fixture.input);

  await expect(provider.cleanup(receipt)).resolves.toBeUndefined();
});

test.each([0, 2, -2])("Codex cross-account successor stages paginated history with %i older ancestors (negative means cycle)", async (ancestorCount) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-paginated-lineage-"));
  roots.push(base);
  const source = accountRoot("codex", base, "origin");
  const target = accountRoot("codex", base, "successor");
  const sourceId = "11111111-1111-\x34111-8111-111111111111";
  const forkId = "22222222-2222-\x34222-8222-222222222222";
  const relativeSourcePath = path.join("2026", "08", "31", `rollout-${sourceId}.jsonl`);
  const sourcePath = path.join(source.transcriptRoot, relativeSourcePath);
  const forkPath = path.join(source.transcriptRoot, "2026", "08", "31", `rollout-${forkId}.jsonl`);
  const stagedSourcePath = path.join(target.transcriptRoot, relativeSourcePath);
  const ancestors = Array.from({ length: Math.abs(ancestorCount) }, (_, index) => {
    const id = `${index + 3}3333333-3333-4333-8333-333333333333`;
    return { id, relative: path.join("2026", "08", "30", `rollout-${id}.jsonl`) };
  });
  const fullSourceHistory = codexSessionMeta(sourceId, ancestors[0]?.id)
    + JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: "first turn" } }) + "\n"
    + JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: "full answer" } }) + "\n";
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(sourcePath, fullSourceHistory, { mode: 0o600 });
  for (const [index, ancestor] of ancestors.entries()) {
    const pathname = path.join(source.transcriptRoot, ancestor.relative);
    fs.mkdirSync(path.dirname(pathname), { recursive: true, mode: 0o700 });
    fs.writeFileSync(pathname, codexSessionMeta(ancestor.id, ancestors[index + 1]?.id ?? (ancestorCount < 0 ? sourceId : undefined)) + JSON.stringify({ turn: index }) + "\n", { mode: 0o600 });
  }
  const continuityPaths: string[] = [];
  let historySeenBySuccessor: string | null = null;
  const client = (home: string) => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      fs.writeFileSync(forkPath, codexSessionMeta(forkId, sourceId), { mode: 0o600 });
      return { id: forkId, path: forkPath };
    },
    async resumeThread(id: string, options: { path: string }) {
      if (home !== target.home) throw new Error("source account unexpectedly resumed the successor");
      if (!fs.existsSync(stagedSourcePath)) {
        throw new Error(`invalid paginated history lineage for ${id}: missing source rollout`);
      }
      historySeenBySuccessor = fs.readFileSync(stagedSourcePath, "utf8");
      for (const ancestor of ancestors) {
        expect(fs.readFileSync(path.join(target.transcriptRoot, ancestor.relative), "utf8"))
          .toBe(fs.readFileSync(path.join(source.transcriptRoot, ancestor.relative), "utf8"));
      }
      expect(fs.readFileSync(options.path, "utf8")).toContain(`\"forked_from_id\":\"${sourceId}\"`);
      return { id, path: options.path };
    },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    async setThreadGoal() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async (home) => client(home),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot: path.join(base, "migration-journal"),
    now: () => "2026-08-31T20:13:00.000Z",
  });

  const creation = provider.create({
    engine: "codex",
    operationId: "cross-account-paginated-lineage",
    conversationId: "conversation_paginated_lineage",
    targetAccountId: target.accountId,
    source: {
      id: sourceId,
      path: sourcePath,
      accountId: source.accountId,
      launchProfile: migrationSuccessorLaunchProfile(emptyLaunchProfile({ cwd: base, readOnly: false, title: "History fixture" })),
      historyHash: null,
      host: null,
      createdAt: "2026-08-31T19:00:00.000Z",
      archivedAt: null,
    },
    recordContinuityPath(pathname) { continuityPaths.push(pathname); },
  });

  if (ancestorCount < 0) {
    await expect(creation).rejects.toMatchObject({ code: "unsafe-source" });
    expect(historySeenBySuccessor).toBeNull();
    return;
  }
  const receipt = await creation;

  expect(historySeenBySuccessor as string | null).toBe(fullSourceHistory);
  expect(fs.readFileSync(stagedSourcePath, "utf8")).toBe(fullSourceHistory);
  expect(receipt.continuityPaths).toEqual([forkPath, stagedSourcePath, ...ancestors.map(ancestor => path.join(target.transcriptRoot, ancestor.relative)), receipt.path]);
  expect(continuityPaths).toEqual(receipt.continuityPaths);
});

for (const [sandbox, expected] of [["full", "danger-full-access"], ["restricted", "workspace-write"], [null, "read-only"]] as const)
test.each([false, true])(`Codex successor validates ${expected} access on authenticated roots (delegated=%s)`, async (delegated) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  for (const directory of [source.home, source.transcriptRoot, target.home, target.transcriptRoot]) fs.chmodSync(directory, 0o755);
  const sourceId = "019f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, "2026", "07", "10", `rollout-${sourceId}.jsonl`);
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o644 });
  const forkId = "019f423a-d6e9-\x34903-8597-3e676b6ff3d4";
  const forkPath = path.join(source.transcriptRoot, "2026", "07", "10", `rollout-${forkId}.jsonl`);
  const calls: string[] = [];
  let resumeOptions: unknown = null;
  let forkOptions: unknown = null;
  let goalOptions: unknown = null;
  let threadName: string | null = null;
  let targetAuthenticated = false;
  const client = (home: string) => ({
    async readAccount() {
      calls.push(`${path.basename(home)}:account`);
      return { account: home === target.home && !targetAuthenticated ? null : { type: "chatgpt" }, requiresOpenaiAuth: true };
    },
    async forkThread(_id: string, options: unknown) { forkOptions = options; calls.push("source:fork"); fs.writeFileSync(forkPath, codexSessionMeta(forkId, sourceId), { mode: 0o644 }); return { id: forkId, path: forkPath }; },
    async resumeThread(id: string, options: unknown) { calls.push("target:resume"); resumeOptions = options; return { id, path: null }; },
    async readThread(id: string) { calls.push("target:read"); return { id, path: null }; },
    async setThreadName(_id: string, title: string) { calls.push("target:name"); threadName = title; },
    async setThreadGoal(_id: string, objective: string, status: string) { calls.push("target:goal"); goalOptions = { objective, status }; },
    close() { calls.push(`${path.basename(home)}:close`); },
  }) as unknown as CodexAppServerClient;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async (home) => client(home),
    claudeStatus: async () => ({ loggedIn: false }),
    now: () => "2026-07-10T12:00:00.000Z",
    journalRoot: path.join(base, "provider-journal"),
  });
  const profile = migrationSuccessorLaunchProfile(emptyLaunchProfile({ omitSkillsInstructions: delegated, cwd: "/repo", model: "gpt-5.6-terra", effort: "high", fast: true, serviceTier: "ultrafast", sandbox, readOnly: sandbox === null, title: "Codex", goal: { objective: "Ship", status: "active", tokensUsed: null, timeUsedSeconds: null } }));
  const recorded: string[] = [];
  const input = {
    engine: "codex",
    operationId: "operation-codex",
    conversationId: "conversation_test",
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: profile, historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath(pathname: string) { recorded.push(pathname); },
  } as Parameters<SuccessorProviderPort["create"]>[0] & { recordContinuityPath(pathname: string): void };
  await expect(provider.create({ ...input, source: { ...input.source, launchProfile: emptyLaunchProfile() } }))
    .rejects.toThrow("original access settings are missing or invalid");
  expect(recorded).toEqual([]);
  await expect(provider.create(input)).rejects.toThrow("target Codex account is not authenticated");
  const stagedSourcePath = path.join(target.transcriptRoot, "2026", "07", "10", `rollout-${sourceId}.jsonl`);
  const failedTargetCopy = path.join(target.transcriptRoot, "2026", "07", "10", `rollout-${forkId}.jsonl`);
  expect(recorded).toEqual([forkPath, stagedSourcePath, failedTargetCopy]);

  targetAuthenticated = true;
  const receipt = await provider.create(input);
  expect(receipt.nativeId).toBe(forkId);
  expect(receipt.path.startsWith(target.transcriptRoot + path.sep)).toBeTrue();
  expect(receipt.continuityPaths).toEqual([forkPath, stagedSourcePath, receipt.path]);
  expect(fs.readFileSync(receipt.path, "utf8")).toContain("session_meta");
  expect(calls).toContain("source:fork");
  expect(calls).toContain("target:resume");
  expect(calls).toContain("target:name");
  expect(calls).toContain("target:goal");
  expect(threadName as string | null).toBe("migration successor · Ship");
  expect(forkOptions).toEqual(delegated ? { omitSkillsInstructions: true } : {});
  expect(resumeOptions).toEqual({ ...(delegated ? { omitSkillsInstructions: true } : {}), assertCurrent: expect.any(Function), path: receipt.path, cwd: "/repo", model: "gpt-5.6-terra", effort: "high", fast: true, serviceTier: "ultrafast", approvalPolicy: "never", approvalsReviewer: "user", verifyAccess: expect.any(Function), sandbox: expected });
  expect(goalOptions).toEqual({ objective: "Ship", status: "active" });
  await provider.verify(receipt, { engine: "codex", targetAccountId: "target", launchProfile: profile });
  expect(calls.filter((call) => call === "target:read").length).toBeGreaterThanOrEqual(2);
  targetAuthenticated = false;
  await expect(provider.verify(receipt, { engine: "codex", targetAccountId: "target", launchProfile: profile }))
    .rejects.toThrow("target Codex account is not authenticated");
});

test("a definite Codex fork rejection can retry the same operation", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-definite-retry-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const sourceId = "039f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const forkId = "039f423a-d6e9-\x34903-8597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  const forkPath = path.join(source.transcriptRoot, `rollout-${forkId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  let forkCalls = 0;
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      if (forkCalls === 1) throw new Error("request rejected before dispatch");
      fs.writeFileSync(forkPath, codexSessionMeta(forkId, sourceId), { mode: 0o600 });
      return { id: forkId, path: forkPath };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(), claudeStatus: async () => ({ loggedIn: false }),
    now: () => "2026-07-10T12:00:00.000Z", journalRoot: path.join(base, "journal"),
  });
  const input = { engine: "codex" as const, operationId: "definite-fork-retry", conversationId: "conversation_definite" as const, targetAccountId: "target", source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null }, recordContinuityPath() {} };
  await expect(provider.create(input)).rejects.toThrow("request rejected before dispatch");
  await expect(provider.create(input)).resolves.toMatchObject({ nativeId: forkId });
  expect(forkCalls).toBe(2);
});

test("concurrent Codex creates publish one successor for the same operation", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-concurrent-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "119f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  let forkCalls = 0;
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      const call = forkCalls;
      await new Promise((resolve) => setTimeout(resolve, 10));
      const id = `119f423a-d6e9-4903-8597-${String(call).padStart(12, "0")}`;
      const forkPath = path.join(source.transcriptRoot, `rollout-${id}.jsonl`);
      fs.writeFileSync(forkPath, codexSessionMeta(id, sourceId), { mode: 0o600 });
      return { id, path: forkPath };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot,
    now: () => "2026-07-10T12:00:00.000Z",
  });
  const input = {
    engine: "codex" as const,
    operationId: "concurrent-operation",
    conversationId: "conversation_test" as const,
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath() {},
  };

  const results = await Promise.all([provider.create(input), provider.create(input)]);

  expect(forkCalls).toBe(1);
  expect(results[0]).toEqual(results[1]);
});

test("a fresh 51-conversation Codex drain skips recovery history scans", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-mass-drain-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const sourceId = "219f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  let forkCalls = 0;
  let scanCalls = 0;
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      const id = `219f423a-d6e9-4903-8597-${String(forkCalls).padStart(12, "0")}`;
      const forkPath = path.join(source.transcriptRoot, `rollout-${id}.jsonl`);
      fs.writeFileSync(forkPath, codexSessionMeta(id, sourceId), { mode: 0o600 });
      return { id, path: forkPath };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot: path.join(base, "provider-journal"),
    scanCodexForkArtifacts() { scanCalls += 1; return []; },
    now: () => "2026-07-10T12:00:00.000Z",
  });
  const generation = { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null };

  for (let index = 0; index < 51; index += 1) {
    await provider.create({
      engine: "codex",
      operationId: `mass-drain-${index}`,
      conversationId: `conversation_mass_${index}`,
      targetAccountId: "target",
      source: generation,
      recordContinuityPath() {},
    });
  }

  expect(forkCalls).toBe(51);
  expect(scanCalls).toBe(0);
});

test("first Codex operation fsyncs every newly created journal directory entry", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-journal-fsync-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const sourceId = "319f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const forkId = "319f423a-d6e9-\x34903-8597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  const forkPath = path.join(source.transcriptRoot, `rollout-${forkId}.jsonl`);
  const journalParent = path.join(base, "new-state");
  const journalRoot = path.join(journalParent, "provider-journal");
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      fs.writeFileSync(forkPath, codexSessionMeta(forkId, sourceId), { mode: 0o600 });
      return { id: forkId, path: forkPath };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot,
    now: () => "2026-07-10T12:00:00.000Z",
  });
  const syncedDirectories: string[] = [];
  const fsync = fs.fsyncSync.bind(fs);
  fs.fsyncSync = ((descriptor: number) => {
    try {
      const pathname = fs.readlinkSync(`/proc/self/fd/${descriptor}`);
      if (fs.fstatSync(descriptor).isDirectory()) syncedDirectories.push(pathname);
    } catch { /* descriptor observability is platform-dependent */ }
    return fsync(descriptor);
  }) as typeof fs.fsyncSync;
  try {
    await provider.create({
      engine: "codex",
      operationId: "journal-first-operation",
      conversationId: "conversation_journal_fsync",
      targetAccountId: "target",
      source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
      recordContinuityPath() {},
    });
  } finally {
    fs.fsyncSync = fsync;
  }

  expect(syncedDirectories).toContain(base);
  expect(syncedDirectories).toContain(journalParent);
});

test("Codex successor provider recovers a validated fork created before exact receipt persistence", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-fork-recovery-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "019f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const forkId = "019f423a-d6e9-\x34903-8597-3e676b6ff3d4";
  const ambiguousId = "019f423a-d6e9-\x34903-8597-3e676b6ff3ff";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  const forkPath = path.join(source.transcriptRoot, `rollout-${forkId}.jsonl`);
  const ambiguousPath = path.join(source.transcriptRoot, `rollout-${ambiguousId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  let forkCalls = 0;
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      fs.writeFileSync(forkPath, codexSessionMeta(forkId, sourceId), { mode: 0o600 });
      return { id: forkId, path: forkPath };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const dependencies = {
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    now: () => "2026-07-10T12:00:00.000Z",
    journalRoot,
    scanCodexForkArtifacts: () => [
      { id: forkId, path: forkPath },
      { id: ambiguousId, path: ambiguousPath },
    ].filter((artifact) => fs.existsSync(artifact.path)),
  } as ProviderDependencies & { journalRoot: string; afterCodexForkReturned?: () => void };
  const registry = new AgentRegistry(path.join(base, "registry.json"));
  const conversation = registry.ensureConversation("codex", sourcePath, "source");
  registry.setConversationMigration(conversation.id, {
    intentId: "fork-recovery",
    phase: "successor-starting",
    targetId: "target",
    revision: 1,
    error: null,
    updatedAt: "2026-07-10T12:00:00.000Z",
  });
  const input = {
    engine: "codex" as const,
    operationId: "operation-fork-recovery",
    conversationId: conversation.id,
    targetAccountId: "target",
    source: titledProviderSource(conversation.generations[0]!),
    recordContinuityPath(pathname: string) { registry.recordConversationContinuityPath(conversation.id, pathname); },
  };
  const crashed = new RegisteredSuccessorProvider({
    ...dependencies,
    afterCodexForkReturned() { throw new Error("simulated crash before exact fork receipt"); },
  } as ProviderDependencies);

  await expect(crashed.create(input)).rejects.toThrow("simulated crash before exact fork receipt");
  expect(forkCalls).toBe(1);

  /* A second artifact of the same source used to be an impasse. The retry keeps
     this operation's identity, so the impasse was permanent; it now resolves the
     way the cross-operation path does — newest adopted, older kept as history. */
  fs.writeFileSync(ambiguousPath, codexSessionMeta(ambiguousId, sourceId), { mode: 0o600 });
  const olderThanTheFork = new Date(fs.statSync(forkPath).mtimeMs - 60_000);
  fs.utimesSync(ambiguousPath, olderThanTheFork, olderThanTheFork);

  const receipt = await new RegisteredSuccessorProvider(dependencies).create(input);
  expect(fs.existsSync(ambiguousPath)).toBeTrue();
  expect(registry.conversation(conversation.id)?.continuityPaths).toContain(ambiguousPath);
  const observation = (pathname: string, accountId: string): ConversationObservation => ({
    engine: "codex",
    path: pathname,
    accountId,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, project: "repo" }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-10T12:01:00.000Z",
  });
  registry.reconcileConversations([
    observation(forkPath, "source"),
    observation(receipt.path, "target"),
  ]);

  expect(forkCalls).toBe(1);
  expect(receipt.nativeId).toBe(forkId);
  expect(Object.values(registry.snapshot().conversations)).toHaveLength(1);
  expect(registry.conversationForPath(forkPath)?.id).toBe(conversation.id);
  expect(registry.conversationForPath(receipt.path)?.id).toBe(conversation.id);
});

test("Codex successor provider reuses one published copy after a crash", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-copy-recovery-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "029f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const forkId = "029f423a-d6e9-\x34903-8597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  const forkPath = path.join(source.transcriptRoot, `rollout-${forkId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  let forkCalls = 0;
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      fs.writeFileSync(forkPath, codexSessionMeta(forkId, sourceId), { mode: 0o600 });
      return { id: forkId, path: forkPath };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const dependencies = {
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    now: () => "2026-07-10T12:00:00.000Z",
    journalRoot,
  } as ProviderDependencies & { journalRoot: string; afterCodexCopyPublished?: () => void };
  const registry = new AgentRegistry(path.join(base, "registry.json"));
  const conversation = registry.ensureConversation("codex", sourcePath, "source");
  registry.setConversationMigration(conversation.id, {
    intentId: "copy-recovery",
    phase: "successor-starting",
    targetId: "target",
    revision: 1,
    error: null,
    updatedAt: "2026-07-10T12:00:00.000Z",
  });
  const input = {
    engine: "codex" as const,
    operationId: "operation-copy-recovery",
    conversationId: conversation.id,
    targetAccountId: "target",
    source: titledProviderSource(conversation.generations[0]!),
    recordContinuityPath(pathname: string) { registry.recordConversationContinuityPath(conversation.id, pathname); },
  };
  const crashed = new RegisteredSuccessorProvider({
    ...dependencies,
    afterCodexCopyPublished() { throw new Error("simulated crash after copy"); },
  } as ProviderDependencies);

  await expect(crashed.create(input)).rejects.toThrow("simulated crash after copy");
  const copiedPath = path.join(target.transcriptRoot, path.basename(forkPath));
  const published = fs.statSync(copiedPath);
  expect(forkCalls).toBe(1);

  const receipt = await new RegisteredSuccessorProvider(dependencies).create(input);
  registry.reconcileConversations([
    {
      engine: "codex",
      path: forkPath,
      accountId: "source",
      launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, project: "repo" }),
      turn: { state: "idle", source: "empty", terminalAt: null },
      observedAt: "2026-07-10T12:01:00.000Z",
    },
    {
      engine: "codex",
      path: receipt.path,
      accountId: "target",
      launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, project: "repo" }),
      turn: { state: "idle", source: "empty", terminalAt: null },
      observedAt: "2026-07-10T12:01:00.000Z",
    },
  ]);

  expect(forkCalls).toBe(1);
  expect(receipt.path).toBe(copiedPath);
  expect(fs.statSync(receipt.path).ino).toBe(published.ino);
  expect(fs.readdirSync(source.transcriptRoot).filter((name) => name.endsWith(".jsonl"))).toHaveLength(2);
  expect(fs.readdirSync(target.transcriptRoot).filter((name) => name.endsWith(".jsonl"))).toHaveLength(2);
  expect(Object.values(registry.snapshot().conversations)).toHaveLength(1);
});

test("Codex successor provider rejects an unregistered fork path before recording ownership", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-foreign-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const sourcePath = path.join(source.transcriptRoot, "rollout-source.jsonl");
  const foreignPath = path.join(base, "foreign-rollout.jsonl");
  fs.writeFileSync(sourcePath, "{}\n", { mode: 0o600 });
  fs.writeFileSync(foreignPath, "{}\n", { mode: 0o600 });
  const client = {
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() { return { id: "019f423a-d6e9-\x34903-8597-3e676b6ff3d4", path: foreignPath }; },
    async setThreadName() {},
    close() {},
  } as unknown as CodexAppServerClient;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client,
    claudeStatus: async () => ({ loggedIn: false }),
    now: () => "2026-07-10T12:00:00.000Z",
    journalRoot: path.join(base, "provider-journal"),
  });
  const recorded: string[] = [];

  await expect(provider.create({
    engine: "codex",
    operationId: "foreign-fork",
    conversationId: "conversation_test",
    targetAccountId: "target",
    source: { id: "source", path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath(pathname) { recorded.push(pathname); },
  })).rejects.toThrow("unsafe-source");
  expect(recorded).toEqual([]);
});

test("a retry under a fresh operation identity recovers the fork the failed attempt left behind", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-cross-operation-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "419f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  let forkCalls = 0;
  let targetAuthenticated = false;
  const client = (home: string) => ({
    async readAccount() {
      return home === target.home && !targetAuthenticated
        ? { account: null, requiresOpenaiAuth: true }
        : { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
    },
    async forkThread() {
      forkCalls += 1;
      const id = `419f423a-d6e9-4903-8597-${String(forkCalls).padStart(12, "0")}`;
      const forkPath = path.join(source.transcriptRoot, `rollout-${id}.jsonl`);
      fs.writeFileSync(forkPath, codexSessionMeta(id, sourceId), { mode: 0o600 });
      return { id, path: forkPath };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async (home) => client(home),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot,
    now: () => "2026-07-10T12:00:00.000Z",
  });
  const recorded: string[] = [];
  const attempt = (operationId: string) => ({
    engine: "codex" as const,
    operationId,
    conversationId: "conversation_cross_operation" as const,
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath(pathname: string) { recorded.push(pathname); },
  });

  /* The incident: the post-fork step fails, and the retry arrives with a new
     operation identity, so the journal it prepares is fresh. */
  await expect(provider.create(attempt("attempt-one"))).rejects.toThrow("target Codex account is not authenticated");
  expect(forkCalls).toBe(1);

  targetAuthenticated = true;
  const receipt = await provider.create(attempt("attempt-two"));

  expect(forkCalls).toBe(1);
  expect(receipt.nativeId).toBe("419f423a-d6e9-\x34903-8597-000000000001");
  expect(fs.readdirSync(source.transcriptRoot).filter((name) => name !== path.basename(sourcePath))).toHaveLength(1);
});

test("orphan forks whose provenance died with their journals are re-forked once and all kept as history", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-orphan-forks-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "519f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  const conversationId = "conversation_orphan_forks";
  const orphanIds = ["519f423a-d6e9-\x34903-8597-000000000001", "519f423a-d6e9-\x34903-8597-000000000002"];
  const orphanPath = (id: string) => path.join(source.transcriptRoot, `rollout-${id}.jsonl`);
  /* The state the operator's machine was found in: several attempts at one move
     each left a full-history fork, and each of their journals died before it
     could record which fork it had made. */
  fs.mkdirSync(journalRoot, { recursive: true, mode: 0o700 });
  orphanIds.forEach((id, index) => {
    fs.writeFileSync(orphanPath(id), codexSessionMeta(id, sourceId), { mode: 0o600 });
    const when = new Date(1_760_000_000_000 + (index + 1) * 60_000);
    fs.utimesSync(orphanPath(id), when, when);
    const journalName = `${crypto.createHash("sha256").update(`orphan-${index}`).digest("hex")}.json`;
    fs.writeFileSync(path.join(journalRoot, journalName), JSON.stringify({
      version: 1,
      operationId: `orphan-${index}`,
      conversationId,
      sourceNativeId: sourceId,
      sourceRoot: fs.realpathSync(source.transcriptRoot),
      targetRoot: fs.realpathSync(target.transcriptRoot),
      createdAtMs: when.getTime() - 1_000,
      forkRequestedAtMs: when.getTime() - 500,
      fork: null,
    }), { mode: 0o600 });
  });
  let forkCalls = 0;
  const freshForkId = "519f423a-d6e9-\x34903-8597-000000000009";
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      fs.writeFileSync(orphanPath(freshForkId), codexSessionMeta(freshForkId, sourceId), { mode: 0o600 });
      return { id: freshForkId, path: orphanPath(freshForkId) };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const recorded: string[] = [];
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot,
    now: () => "2026-07-10T12:00:00.000Z",
  });

  const receipt = await provider.create({
    engine: "codex",
    operationId: "orphan-recovery",
    conversationId,
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath(pathname: string) { recorded.push(pathname); },
  });

  /* Recovery FINDS both orphans — that is the point of the scan — but it cannot
     find out what either was forked FROM, because the journals that would have
     said died first. An unprovable fork is treated as a possibly stale one: the
     source may have gained turns since, and seating the successor on an older
     snapshot would drop them silently and permanently. So one fresh fork is
     taken from the source as it stands now. */
  expect(forkCalls).toBe(1);
  expect(receipt.nativeId).toBe(freshForkId);
  /* And nothing recovered is thrown away. Both orphans are handed back as the
     conversation's history, which is what makes the re-fork safe rather than
     merely cautious: no work becomes unreachable. */
  expect(recorded).toContain(orphanPath(orphanIds[0]!));
  expect(recorded).toContain(orphanPath(orphanIds[1]!));
  expect(fs.existsSync(orphanPath(orphanIds[0]!))).toBeTrue();
  expect(fs.existsSync(orphanPath(orphanIds[1]!))).toBeTrue();

  /* A replay adopts the fork this operation just made — its provenance IS
     recorded now — so the fail-safe fires exactly once and a retry loop cannot
     fork the source over and over. */
  recorded.length = 0;
  const replayed = await provider.create({
    engine: "codex",
    operationId: "orphan-recovery",
    conversationId,
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath(pathname: string) { recorded.push(pathname); },
  });

  expect(forkCalls).toBe(1);
  expect(replayed.nativeId).toBe(freshForkId);
  expect(recorded).toContain(orphanPath(orphanIds[0]!));
  expect(recorded).toContain(orphanPath(orphanIds[1]!));
});

test("orphan forks recorded by journals that predate conversation identity are still recovered", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-legacy-journals-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "619f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  const orphanIds = ["619f423a-d6e9-\x34903-8597-000000000001", "619f423a-d6e9-\x34903-8597-000000000002"];
  const orphanPath = (id: string) => path.join(source.transcriptRoot, `rollout-${id}.jsonl`);
  /* The journals the operator's disk actually holds: every one of them was
     written before a journal carried a conversation identity at all, so the only
     thing tying them to this move is the source thread and the two roots. */
  fs.mkdirSync(journalRoot, { recursive: true, mode: 0o700 });
  const journalName = (operationId: string) => `${crypto.createHash("sha256").update(operationId).digest("hex")}.json`;
  orphanIds.forEach((id, index) => {
    fs.writeFileSync(orphanPath(id), codexSessionMeta(id, sourceId), { mode: 0o600 });
    const when = new Date(1_760_000_000_000 + (index + 1) * 60_000);
    fs.utimesSync(orphanPath(id), when, when);
    fs.writeFileSync(path.join(journalRoot, journalName(`legacy-${index}`)), JSON.stringify({
      version: 1,
      operationId: `legacy-${index}`,
      conversationId: null,
      sourceNativeId: sourceId,
      sourceRoot: fs.realpathSync(source.transcriptRoot),
      targetRoot: fs.realpathSync(target.transcriptRoot),
      createdAtMs: when.getTime() - 1_000,
      forkRequestedAtMs: when.getTime() - 500,
      fork: null,
    }), { mode: 0o600 });
  });
  let forkCalls = 0;
  const freshForkId = "619f423a-d6e9-\x34903-8597-000000000009";
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      fs.writeFileSync(orphanPath(freshForkId), codexSessionMeta(freshForkId, sourceId), { mode: 0o600 });
      return { id: freshForkId, path: orphanPath(freshForkId) };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const recorded: string[] = [];
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot,
    now: () => "2026-07-10T12:00:00.000Z",
  });

  const receipt = await provider.create({
    engine: "codex",
    operationId: "legacy-recovery",
    conversationId: "conversation_legacy_journals",
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath(pathname: string) { recorded.push(pathname); },
  });

  /* A journal old enough to predate conversation identity also predates any
     record of what its fork was taken from, so recovery reaches these the same
     way it reaches any other unprovable fork: adopt nothing, fork once from the
     source as it stands, keep everything found as history. Recovery still did
     its job — the orphans are attached to this conversation instead of being
     stranded, which is the whole reason to scan legacy journals at all. */
  expect(forkCalls).toBe(1);
  expect(receipt.nativeId).toBe(freshForkId);
  expect(recorded).toContain(orphanPath(orphanIds[0]!));
  expect(recorded).toContain(orphanPath(orphanIds[1]!));
  expect(fs.existsSync(orphanPath(orphanIds[0]!))).toBeTrue();
  expect(fs.existsSync(orphanPath(orphanIds[1]!))).toBeTrue();
  /* Reading a legacy journal names it, so the next scan matches it exactly. */
  expect(persistedCodexOperationJournal(journalRoot, "legacy-0")?.conversationId).toBe("conversation_legacy_journals");
});

test("two forks inside one operation's own window resolve to the newest", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-same-operation-ambiguity-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "719f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  const forkIds = ["719f423a-d6e9-\x34903-8597-000000000001", "719f423a-d6e9-\x34903-8597-000000000002"];
  const forkPath = (id: string) => path.join(source.transcriptRoot, `rollout-${id}.jsonl`);
  let forkCalls = 0;
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      /* One request, two artifacts on disk — the outcome this operation's own
         journal cannot disambiguate, because it died before recording a fork. */
      const stamped = Date.now();
      forkIds.forEach((id, index) => {
        fs.writeFileSync(forkPath(id), codexSessionMeta(id, sourceId), { mode: 0o600 });
        const when = new Date(stamped + (index + 1) * 60_000);
        fs.utimesSync(forkPath(id), when, when);
      });
      throw new CodexAppServerError("fork outcome is unknown", "unknown");
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const recorded: string[] = [];
  const dependencies = {
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot,
    now: () => "2026-07-10T12:00:00.000Z",
  } as ProviderDependencies & { journalRoot: string };
  const input = {
    engine: "codex" as const,
    operationId: "same-operation-ambiguity",
    conversationId: "conversation_same_operation" as const,
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath(pathname: string) { recorded.push(pathname); },
  };

  await expect(new RegisteredSuccessorProvider(dependencies).create(input)).rejects.toBeInstanceOf(CodexForkOutcomeUnknownError);
  expect(forkCalls).toBe(1);

  /* The retry keeps the same operation identity, so an impasse here would be
     permanent. It resolves the same way the cross-operation path does. */
  const receipt = await new RegisteredSuccessorProvider(dependencies).create(input);

  expect(forkCalls).toBe(1);
  expect(receipt.nativeId).toBe(forkIds[1]);
  expect(recorded).toContain(forkPath(forkIds[0]!));
  expect(fs.existsSync(forkPath(forkIds[0]!))).toBeTrue();
  expect(fs.existsSync(forkPath(forkIds[1]!))).toBeTrue();
});

test("an explicit retry reauthorizes one fork after an unknown outcome produced no artifact", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-empty-unknown-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "729f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const forkId = "729f423a-d6e9-\x34903-8597-000000000001";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  const forkPath = path.join(source.transcriptRoot, `rollout-${forkId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  let forkCalls = 0;
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      if (forkCalls === 1) throw new CodexAppServerError("fork outcome is unknown", "unknown");
      fs.writeFileSync(forkPath, codexSessionMeta(forkId, sourceId), { mode: 0o600 });
      return { id: forkId, path: forkPath };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const dependencies = {
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot,
    now: () => "2026-07-10T12:00:00.000Z",
  } as ProviderDependencies & { journalRoot: string };
  const provider = new RegisteredSuccessorProvider(dependencies);
  const input = {
    engine: "codex" as const,
    operationId: "empty-unknown-operation",
    conversationId: "conversation_empty_unknown" as const,
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath() {},
  };

  await expect(provider.create(input)).rejects.toBeInstanceOf(CodexForkOutcomeUnknownError);
  await expect(provider.create(input)).rejects.toBeInstanceOf(CodexForkOutcomeUnknownError);
  expect(forkCalls).toBe(1);

  expect(await authorizeCodexForkRetry(
    input.operationId,
    input.conversationId,
    journalRoot,
    () => [{ id: forkId, path: path.join(source.transcriptRoot, "vanished-fork.jsonl") }],
  )).toBe("reauthorized");

  const receipt = await provider.create(input);
  expect(forkCalls).toBe(2);
  expect(receipt.nativeId).toBe(forkId);
  expect(fs.existsSync(receipt.path)).toBeTrue();
  const journal = persistedCodexOperationJournal(journalRoot, input.operationId)!;
  expect(journal.forkRecoveryFloorMs).toBeNumber();
  expect(journal.forkRequestedAtMs).toBeNumber();
});

test("a late artifact from the first uncertain attempt is adopted after an operator retry", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-late-fork-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "739f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const lateForkId = "739f423a-d6e9-\x34903-8597-000000000001";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  const lateForkPath = path.join(source.transcriptRoot, `rollout-${lateForkId}.jsonl`);
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId), { mode: 0o600 });
  let forkCalls = 0;
  const client = () => ({
    async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
    async forkThread() {
      forkCalls += 1;
      throw new CodexAppServerError("fork outcome is unknown", "unknown");
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const dependencies = {
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async () => client(),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot,
    now: () => "2026-07-10T12:00:00.000Z",
  } as ProviderDependencies & { journalRoot: string };
  const provider = new RegisteredSuccessorProvider(dependencies);
  const input = {
    engine: "codex" as const,
    operationId: "late-fork-operation",
    conversationId: "conversation_late_fork" as const,
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath() {},
  };

  await expect(provider.create(input)).rejects.toBeInstanceOf(CodexForkOutcomeUnknownError);
  expect(forkCalls).toBe(1);
  expect(await authorizeCodexForkRetry(input.operationId, input.conversationId, journalRoot, () => [])).toBe("reauthorized");
  fs.writeFileSync(lateForkPath, codexSessionMeta(lateForkId, sourceId), { mode: 0o600 });

  const receipt = await provider.create(input);
  expect(forkCalls).toBe(1);
  expect(receipt.nativeId).toBe(lateForkId);
});

test("a legacy journal backfills its first recovery floor before retry authorization clears the request", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-legacy-floor-"));
  roots.push(base);
  const journalRoot = path.join(base, "provider-journal");
  fs.mkdirSync(journalRoot, { recursive: true, mode: 0o700 });
  const operationId = "legacy-floor-operation";
  const conversationId = "conversation_legacy_floor";
  const requestedAt = 1_700_000_000_000;
  const filename = path.join(
    journalRoot,
    `${crypto.createHash("sha256").update(operationId).digest("hex")}.json`,
  );
  fs.writeFileSync(filename, JSON.stringify({
    version: 1,
    operationId,
    conversationId,
    sourceNativeId: "749f423a-d6e9-\x37903-b597-3e676b6ff3d4",
    sourceRoot: path.join(base, "source"),
    targetRoot: path.join(base, "target"),
    createdAtMs: requestedAt - 5_000,
    forkRequestedAtMs: requestedAt,
    fork: null,
    forkSource: null,
    supersededForks: [],
  }, null, 2));

  expect(await authorizeCodexForkRetry(operationId, conversationId, journalRoot, () => [])).toBe("reauthorized");
  const after = persistedCodexOperationJournal(journalRoot, operationId)!;
  expect(after.forkRecoveryFloorMs).toBe(requestedAt);
  expect(after.forkRequestedAtMs).toBe(null);
  expect(await authorizeCodexForkRetry(operationId, conversationId, journalRoot, () => [])).toBe("not-needed");
  expect(persistedCodexOperationJournal(journalRoot, operationId)!.forkRecoveryFloorMs).toBe(requestedAt);
});

test("a retry re-forks when the source gained turns while the migration was parked", async () => {
  /* A `failed-recoverable` migration stays parked, and `deliveryFence` keeps
     letting the operator talk to the source while it is. So the source advances
     under a fork that was already taken, and adopting that fork would seat the
     successor on the older snapshot and drop every turn added since. */
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-parked-advance-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  const target = accountRoot("codex", base, "target");
  const journalRoot = path.join(base, "provider-journal");
  const sourceId = "819f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const sourcePath = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
  const turn = (text: string) => JSON.stringify({ type: "turn", payload: { text } }) + "\n";
  fs.writeFileSync(sourcePath, codexSessionMeta(sourceId) + turn("before the migration"), { mode: 0o600 });
  let forkCalls = 0;
  let targetAuthenticated = false;
  const forkIdFor = (call: number) => `819f423a-d6e9-4903-8597-${String(call).padStart(12, "0")}`;
  const forkPathFor = (id: string) => path.join(source.transcriptRoot, `rollout-${id}.jsonl`);
  const client = (home: string) => ({
    async readAccount() {
      return home === target.home && !targetAuthenticated
        ? { account: null, requiresOpenaiAuth: true }
        : { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
    },
    async forkThread() {
      forkCalls += 1;
      const id = forkIdFor(forkCalls);
      /* What a real fork is: this thread's own header over a copy of the
         source's turns as they stand right now. */
      const turns = fs.readFileSync(sourcePath, "utf8").split("\n").slice(1).join("\n");
      fs.writeFileSync(forkPathFor(id), codexSessionMeta(id, sourceId) + turns, { mode: 0o600 });
      return { id, path: forkPathFor(id) };
    },
    async resumeThread(id: string) { return { id, path: null }; },
    async readThread(id: string) { return { id, path: null }; },
    async setThreadName() {},
    close() {},
  }) as unknown as CodexAppServerClient;
  const provider = new RegisteredSuccessorProvider({
    accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => source },
    startCodex: async (home) => client(home),
    claudeStatus: async () => ({ loggedIn: false }),
    journalRoot,
    now: () => "2026-07-10T12:00:00.000Z",
  });
  const recorded: string[] = [];
  const attempt = (operationId: string) => ({
    engine: "codex" as const,
    operationId,
    conversationId: "conversation_parked_advance" as const,
    targetAccountId: "target",
    source: { id: sourceId, path: sourcePath, accountId: "source", launchProfile: emptyLaunchProfile({ cwd: "/repo", readOnly: false, title: "Migrate provider fixture" }), historyHash: null, host: null, createdAt: "now", archivedAt: null },
    recordContinuityPath(pathname: string) { recorded.push(pathname); },
  });

  await expect(provider.create(attempt("parked-attempt-one"))).rejects.toThrow("target Codex account is not authenticated");
  expect(forkCalls).toBe(1);

  /* The parked window: the operator keeps working, and the source gains a turn
     the first attempt's fork has never seen. */
  fs.appendFileSync(sourcePath, turn("said while the migration was parked"));
  targetAuthenticated = true;
  recorded.length = 0;
  const receipt = await provider.create(attempt("parked-attempt-two"));

  expect(forkCalls).toBe(2);
  expect(receipt.nativeId).toBe(forkIdFor(2));
  const successor = fs.readFileSync(receipt.path, "utf8");
  expect(successor).toContain("said while the migration was parked");
  expect(successor).toContain("before the migration");
  /* The stale fork is never removed — it is handed back as recorded continuity. */
  expect(recorded).toContain(forkPathFor(forkIdFor(1)));
  expect(fs.existsSync(forkPathFor(forkIdFor(1)))).toBeTrue();
  expect(fs.existsSync(forkPathFor(forkIdFor(2)))).toBeTrue();

  /* And a replay of the same attempt against an unchanged source changes
     nothing: no third fork, the same successor, the same continuity. */
  const retryContinuity = [...recorded].sort();
  recorded.length = 0;
  const replayed = await provider.create(attempt("parked-attempt-two"));

  expect(forkCalls).toBe(2);
  expect(replayed.nativeId).toBe(forkIdFor(2));
  expect([...recorded].sort()).toEqual(retryContinuity);
});

test("a truncated fork scan says so, and only transcripts draw on its bound", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-codex-scan-bound-"));
  roots.push(base);
  const sessions = path.join(base, "sessions");
  fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const sourceId = "919f423a-d6e9-\x37903-b597-3e676b6ff3d4";
  const forkIds = ["919f423a-d6e9-\x34903-8597-000000000001", "919f423a-d6e9-\x34903-8597-000000000002"];
  for (const id of forkIds) {
    fs.writeFileSync(path.join(sessions, `rollout-${id}.jsonl`), codexSessionMeta(id, sourceId), { mode: 0o600 });
  }
  /* Receipts, locks and whatever else shares the session tree. None of them can
     ever be a fork, so none of them may cost the scan a slot. */
  for (let index = 0; index < 50; index += 1) {
    fs.writeFileSync(path.join(sessions, `rollout-noise-${index}.llv-receipt.json`), "{}", { mode: 0o600 });
  }
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const found = codexForkArtifacts(sessions, sourceId, 0, forkIds.length);

    expect(found.map((artifact) => artifact.id).sort()).toEqual([...forkIds].sort());
    expect(warnings).not.toHaveBeenCalled();

    /* One transcript past the bound: the scan runs short, and a caller that
       forks again because of it now has a log line saying why. */
    const extraId = "919f423a-d6e9-\x34903-8597-000000000003";
    fs.writeFileSync(path.join(sessions, `rollout-${extraId}.jsonl`), codexSessionMeta(extraId, sourceId), { mode: 0o600 });
    const truncated = codexForkArtifacts(sessions, sourceId, 0, forkIds.length);

    expect(truncated.length).toBeLessThan(3);
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(warnings.mock.calls[0]![0]).toBe("[account-migration] Codex fork recovery scan hit its bound");
    expect(warnings.mock.calls[0]![1]).toMatchObject({ root: sessions, limit: forkIds.length });
  } finally {
    warnings.mockRestore();
  }
});


test("an indeterminate Claude auth probe defers migration and can retry the same fork", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-auth-pending-"));
  roots.push(base);
  const fixture = claudeForkFixture(base);
  let pending = true;
  const provider = new RegisteredSuccessorProvider({ ...fixture.dependencies,
    claudeStatus: async () => pending ? { loggedIn: false, indeterminate: true } : { loggedIn: true },
  });
  await expect(provider.create(fixture.input)).rejects.toBeInstanceOf(SuccessorPendingError);
  expect(fs.existsSync(fixture.successorPath)).toBe(false);
  pending = false;
  const receipt = await provider.create(fixture.input);
  pending = true;
  await expect(provider.verify(receipt, { engine: "claude", targetAccountId: "target", launchProfile: fixture.sourceGeneration.launchProfile })).rejects.toBeInstanceOf(SuccessorPendingError);
  pending = false;
  await expect(provider.verify(receipt, { engine: "claude", targetAccountId: "target", launchProfile: fixture.sourceGeneration.launchProfile })).resolves.toBeUndefined();
});


test.each([0, 1, 127, 128])("read-only source preflight bounds %i older ancestors", async (older) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-ancestor-bound-"));
  roots.push(base);
  const source = accountRoot("codex", base, "source");
  for (let index = 0; index <= older; index++) {
    fs.writeFileSync(path.join(source.transcriptRoot, `rollout-hop-${index}.jsonl`),
      codexSessionMeta(`hop-${index}`, index < older ? `hop-${index + 1}` : undefined), { mode: 0o600 });
  }
  const check = preflightCodexSource({ id: "hop-0", path: path.join(source.transcriptRoot, "rollout-hop-0.jsonl"), accountId: "source" },
    { resolveTranscriptOwner: () => source });
  if (older === 128) await expect(check).rejects.toMatchObject({ code: "unsafe-source" });
  else await expect(check).resolves.toBeUndefined();
});

test.each(["missing", "cycle", "identity", "malformed", "depth", "symlink", "unreadable", "entries", "owner"] as const)(
  "read-only source preflight classifies %s without writes", async (mode) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "llv-ancestor-check-"));
    roots.push(base);
    const source = accountRoot("codex", base, "source");
    const sourcePath = path.join(source.transcriptRoot, "rollout-source.jsonl");
    const parentPath = path.join(source.transcriptRoot, "rollout-parent.jsonl");
    fs.writeFileSync(sourcePath, codexSessionMeta("source", "parent"), { mode: 0o600 });
    if (mode === "cycle" || mode === "identity") fs.writeFileSync(parentPath,
      codexSessionMeta(mode === "identity" ? "different" : "parent", "source"), { mode: 0o600 });
    if (mode === "malformed") fs.writeFileSync(sourcePath,
      JSON.stringify({ type: "session_meta", payload: { id: "source", forked_from_id: { untrusted: true } } }) + "\n");
    if (mode === "depth") fs.mkdirSync(path.join(source.transcriptRoot, ...Array(7).fill("nested")), { recursive: true, mode: 0o700 });
    if (mode === "symlink") fs.symlinkSync(sourcePath, parentPath);
    let displaced = false;
    const original = fs.promises.opendir;
    const open = spyOn(fs.promises, "opendir").mockImplementation(async (...args: Parameters<typeof original>) => {
      if (mode === "unreadable") throw new Error("fixture filesystem detail must stay private");
      if (mode === "entries") return {
        async *[Symbol.asyncIterator]() {
          for (let index = 0; index <= 20_000; index++) yield {
            name: `entry-${index}`, isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true,
          };
        },
      } as unknown as fs.Dir;
      const directory = await original(...args);
      if (mode === "owner") displaced = true;
      return directory;
    });
    try {
      await expect(preflightCodexSource({ id: "source", path: sourcePath, accountId: "source" },
        { resolveTranscriptOwner: () => displaced ? null : source })).rejects.toMatchObject({
        code: mode === "missing" ? "source-ancestor-missing" : mode === "entries" ? "history-too-large" : "unsafe-source",
      });
      expect(fs.readdirSync(base).sort()).toEqual(["source"]);
    } finally { open.mockRestore(); }
  });
