import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgentRegistry, REGISTRY_WRITER_BUSY } from "@/lib/agent/registry";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { recoverConversationDeliveries } from "@/lib/accounts/migration/manualSwitch";
import type { LaunchProfile, SuccessorProviderPort, ViewerConversationId } from "@/lib/accounts/migration/contracts";

import { applyStructuredReconfigure } from "./structuredReconfigure";
import type { StructuredReconfigureEffect } from "./structuredDeliveryQueue";
import { recoverDeadStructuredConversation } from "./structuredRecovery";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { copilotLaunchArgs } from "./copilotAcpHost";
import { copilotHostOptions } from "./structuredSpawn";

import { accountManager } from "@/lib/accounts/manager";
import type { AccountContext } from "@/lib/accounts/contracts";

const sourceAccounts = new Map<string, AccountContext>();
const sourceOwner = spyOn(accountManager, "resolveTranscriptOwner").mockImplementation((_engine, pathname) => sourceAccounts.get(pathname) ?? null);

const roots: string[] = [];
afterAll(() => sourceOwner.mockRestore());
afterEach(() => {
  sourceAccounts.clear();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(
  profile: Partial<LaunchProfile> = {},
  engine: "claude" | "codex" | "copilot" = "codex",
  storage: { sqliteWriterDeadlineMs?: number } | null = null,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-reconfigure-"));
  roots.push(root);
  const sqliteFilename = path.join(root, "registry.sqlite");
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined,
    storage ? { sqliteMode: "sqlite", sqliteFilename, ...storage } : { sqliteMode: "off" });
  const sessionId = crypto.randomUUID();
  const transcript = path.join(root, `rollout-${sessionId}.jsonl`);
  fs.writeFileSync(transcript, engine === "codex"
    ? JSON.stringify({ type: "session_meta", payload: { id: sessionId } }) + "\n" : "{}\n", { mode: 0o600 });
  if (engine === "codex") sourceAccounts.set(transcript, { engine, accountId: "source", kind: "managed", home: root, transcriptRoot: root, env: { NODE_ENV: "test" } });
  const begun = beginLegacySpawnFixture(registry, {
    engine,
    cwd: root,
    accountId: "source",
    transport: "structured",
    launchProfile: { model: engine === "claude" ? "opus" : engine === "copilot" ? "gpt-5.4" : "gpt-5.5", effort: "medium", fast: false, ...profile },
  });
  if (begun.kind !== "created") throw new Error("fixture spawn was unavailable");
  const settled = registry.settleSpawn(begun.receipt.launchId, {
    key: { engine, sessionId },
    artifactPath: transcript,
    cwd: root,
    accountId: "source",
    status: "idle",
    host: null,
    structuredHost: {
      kind: engine === "claude" ? "claude-broker" : engine === "copilot" ? "copilot-acp" : "codex-app-server",
      endpoint: "test:host",
      process: { pid: process.pid, startIdentity: "test" },
      eventCursor: 1,
      protocolVersion: "test",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:test",
    pendingAction: null,
    launchProfile: begun.receipt.launchProfile,
  });
  if (settled.kind !== "settled") throw new Error("fixture settlement failed");
  return { registry, conversationId: begun.receipt.conversationId, transcript, cwd: root, sqliteFilename };
}

function effect(overrides: Partial<StructuredReconfigureEffect> = {}): StructuredReconfigureEffect {
  return {
    kind: "reconfigure",
    operationId: "switch-one",
    conversationId: "conversation_fixture",
    model: "gpt-5.6-sol",
    effort: "high",
    fast: true,
    eventSeq: 1,
    ...overrides,
  };
}

test("idle model reconfigure restarts the same generation with the updated launch profile", async () => {
  const target = fixture();
  const generationId = target.registry.conversation(target.conversationId)!.generations.at(-1)!.id;
  const released: string[] = [];
  const recoveredProfiles: unknown[] = [];

  const outcome = await applyStructuredReconfigure(effect({ conversationId: target.conversationId }), {
    registry: target.registry,
    releaseHost: async (key) => { released.push(`${key.engine}:${key.sessionId}`); return true; },
    recover: async (request) => {
      recoveredProfiles.push(target.registry.conversation(request.conversationId as ViewerConversationId)?.generations.at(-1)?.launchProfile);
      return { target: null, path: target.transcript, conversationId: target.conversationId, spawned: true };
    },
  });

  expect(outcome).toBe("applied");
  expect(released).toEqual([`codex:${generationId}`]);
  expect(recoveredProfiles).toEqual([expect.objectContaining({ model: "gpt-5.6-sol", effort: "high", fast: true })]);
  expect(target.registry.conversation(target.conversationId)!.generations).toHaveLength(1);
});

test("a limit observed during manual account preflight preserves the current generation", async () => {
  const target = fixture();
  const before = target.registry.conversation(target.conversationId)!;
  let releases = 0;
  await expect(applyStructuredReconfigure(effect({ conversationId: target.conversationId, accountId: "target" }), {
    registry: target.registry,
    validateAccount: async () => {
      const now = new Date();
      target.registry.recordQuotaObservation({ engine: "codex", accountId: "target", authenticated: true,
        authCheckedAt: now.toISOString(), observedAt: now.toISOString(), bootId: "fixture",
        provenance: { source: "live", reason: null, staleSince: null },
        limits: { session: null, weekly: { usedPercent: 100, resetsAt: Math.floor(now.getTime() / 1000) + 3600 },
          plan: "pro", capturedAt: now.getTime() / 1000 } });
    },
    resolveAccount: () => ({}) as never,
    releaseHost: async () => { releases++; return true; },
  })).rejects.toThrow("no available capacity");
  expect(target.registry.conversation(target.conversationId)?.generations).toEqual(before.generations);
  expect(releases).toBe(0);
});

test("unauthenticated account reconfigure leaves profile and host ownership untouched", async () => {
  const target = fixture();
  const before = target.registry.conversation(target.conversationId)!;
  const generationId = before.generations.at(-1)!.id;
  let releases = 0;

  await expect(applyStructuredReconfigure(effect({
    conversationId: target.conversationId,
    accountId: "signed-out",
  }), {
    registry: target.registry,
    validateAccount: async () => { throw new Error("target codex account is not authenticated"); },
    resolveAccount: () => ({}) as never,
    migrate: async () => target.registry.conversation(target.conversationId)!,
    releaseHost: async () => { releases += 1; return true; },
  })).rejects.toThrow("target codex account is not authenticated");

  const after = target.registry.conversation(target.conversationId)!;
  expect(after.generations.at(-1)?.launchProfile).toEqual(before.generations.at(-1)?.launchProfile);
  expect(after.generations.at(-1)?.accountId).toBe("source");
  expect(target.registry.snapshot().entries[`codex:${generationId}`]?.structuredHost?.process).not.toBeNull();
  expect(releases).toBe(0);
});

test("Copilot model and effort reconfigure releases the host and recovers the patched profile", async () => {
  const target = fixture({ model: "gpt-5.4", effort: "xhigh", fast: null }, "copilot");
  const generationId = target.registry.conversation(target.conversationId)!.generations.at(-1)!.id;
  const released: string[] = [];
  const recovered: Array<{ profile: unknown; args: string[] }> = [];

  const outcome = await applyStructuredReconfigure(effect({
    conversationId: target.conversationId,
    model: "claude-sonnet-5",
    effort: "low",
    fast: null,
  }), {
    registry: target.registry,
    releaseHost: async (key) => { released.push(`${key.engine}:${key.sessionId}`); return true; },
    recover: async (request) => {
      const profile = target.registry.conversation(request.conversationId as ViewerConversationId)?.generations.at(-1)?.launchProfile ?? undefined;
      const options = copilotHostOptions(
        {
          spec: { cwd: target.cwd, launchProfile: profile } as never,
          account: { accountId: "source", home: "copilot-home-fixture" } as never,
        },
        { env: {}, host: {} } as never,
      );
      recovered.push({
        profile,
        args: copilotLaunchArgs(options, null),
      });
      return { target: null, path: target.transcript, conversationId: target.conversationId, spawned: true };
    },
  });

  expect(outcome).toBe("applied");
  expect(released).toEqual([`copilot:${generationId}`]);
  expect(recovered[0]?.profile).toEqual(expect.objectContaining({ model: "claude-sonnet-5", effort: "low", fast: null }));
  expect(recovered[0]?.args).toContain("--model");
  expect(recovered[0]?.args).toContain("claude-sonnet-5");
  expect(recovered[0]?.args).toContain("--reasoning-effort");
  expect(recovered[0]?.args).toContain("low");
});

test("Copilot account reconfigure is refused with the account-home boundary", async () => {
  const target = fixture({ model: "gpt-5.4", effort: "medium", fast: null }, "copilot");
  let releases = 0;
  await expect(applyStructuredReconfigure(effect({
    conversationId: target.conversationId,
    accountId: "another-account",
    fast: null,
  }), {
    registry: target.registry,
    releaseHost: async () => { releases += 1; return true; },
  })).rejects.toThrow("a Copilot session stays in its account's COPILOT_HOME");
  expect(releases).toBe(0);
  expect(target.registry.conversation(target.conversationId)!.generations.at(-1)?.accountId).toBe("source");
});

test("failed account preflight supersedes an applying predecessor and restores its stable host", async () => {
  const target = fixture({ model: null, effort: null, fast: null });
  const generation = target.registry.conversation(target.conversationId)!.generations.at(-1)!;
  const root = path.dirname(target.transcript);
  target.registry.claimConversationReconfigure(target.conversationId, {
    operationId: "preflight-predecessor",
    revision: 10,
    profile: { model: "gpt-5.6-sol", effort: "high", fast: false },
    accountId: "pending-target",
  });
  target.registry.requestConversationReseat(target.conversationId, "pending-target", {
    operationId: "preflight-predecessor",
    revision: 10,
  });
  target.registry.terminateStructuredHost({ engine: "codex", sessionId: generation.id });
  const publishedProfiles: unknown[] = [];
  let accountResolutions = 0;
  const recover: typeof recoverDeadStructuredConversation = (request, dependencies) =>
    recoverDeadStructuredConversation(request, {
      ...dependencies,
      client: {} as never,
      transportAvailable: () => true,
      resolveAccount: () => ({
        engine: "codex",
        accountId: "source",
        kind: "managed",
        home: path.join(root, "account"),
        transcriptRoot: root,
        env: { NODE_ENV: "test" },
      }),
      spawn: async (input) => {
        const launchProfile = input.spec.launchProfile;
        if (!launchProfile) throw new Error("recovery spawn profile is unavailable");
        publishedProfiles.push(launchProfile);
        const settled = target.registry.settleSpawn(input.receipt.launchId, {
          key: { engine: "codex", sessionId: generation.id },
          artifactPath: target.transcript,
          cwd: root,
          accountId: "source",
          status: "idle",
          host: null,
          structuredHost: {
            kind: "codex-app-server",
            endpoint: "test:failed-account-preflight",
            process: { pid: process.pid, startIdentity: null },
            eventCursor: 1,
            protocolVersion: "test",
            writerClaimEpoch: 1,
            activeTurnRef: null,
            pendingAttention: [],
            activeFlags: [],
          },
          claimEpoch: 1,
          claimOwner: `structured-host:${input.receipt.launchId}`,
          pendingAction: null,
          launchProfile,
        });
        if (settled.kind !== "settled") throw new Error("recovery spawn did not publish");
        return {
          ok: true,
          target: null,
          path: target.transcript,
          launchId: input.receipt.launchId,
          conversationId: target.conversationId,
          launched: true,
          retrySafe: false,
          initialMessage: "delivered" as const,
          state: "settled" as const,
        };
      },
    });

  await expect(applyStructuredReconfigure(effect({
    operationId: "expired-account-preflight",
    conversationId: target.conversationId,
    accountId: "expired",
    model: "gpt-5.6-terra",
    effort: "xhigh",
    fast: true,
    previousProfile: { model: "gpt-5.6-sol", effort: "high", fast: false },
    eventSeq: 11,
  }), {
    registry: target.registry,
    validateAccount: async () => {
      expect(target.registry.conversation(target.conversationId)?.migration?.phase).toBe("rolled-back");
      throw new Error("target account session expired");
    },
    resolveAccount: () => { accountResolutions += 1; return {} as never; },
    releaseHost: async () => true,
    recover,
  })).rejects.toThrow("target account session expired");

  const reopened = new AgentRegistry(target.registry.filename, undefined, undefined, { sqliteMode: "off" });
  expect(reopened.conversation(target.conversationId)?.reconfigure).toMatchObject({
    operationId: "expired-account-preflight",
    revision: 11,
    status: "failed",
    previousProfile: { model: null, effort: null, fast: null },
    error: "target account session expired",
  });
  expect(reopened.conversation(target.conversationId)?.generations.at(-1)?.launchProfile).toMatchObject({
    model: null,
    effort: null,
    fast: null,
  });
  expect(reopened.conversation(target.conversationId)?.migration).toMatchObject({
    targetId: "pending-target",
    phase: "rolled-back",
  });
  expect(reopened.snapshot().entries[`codex:${generation.id}`]).toMatchObject({
    status: "idle",
    launchProfile: { model: null, effort: null, fast: null },
    structuredHost: { process: { pid: process.pid } },
  });
  expect(publishedProfiles).toEqual([
    expect.objectContaining({ model: null, effort: null, fast: null }),
  ]);
  expect(accountResolutions).toBe(0);
});

test("account reconfigure stays pending until the durable successor commits", async () => {
  const target = fixture();
  let releases = 0;
  const outcome = await applyStructuredReconfigure(effect({
    conversationId: target.conversationId,
    accountId: "target",
  }), {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    migrate: async () => target.registry.conversation(target.conversationId)!,
    releaseHost: async () => { releases += 1; return true; },
  });

  expect(outcome).toBe("pending");
  expect(releases).toBe(0);
  expect(target.registry.conversation(target.conversationId)!.generations).toHaveLength(1);
});

test("an account switch's reseat waits for the registry lock off the loop under its operation, and a refused reseat changes nothing for the next pass", async () => {
  const { registryLockHolder, whileRegistryWriterHeld } = await import("@/lib/agent/registryLockHolderFixture");
  const { blockingWaitDiagnostics, resetBlockingWaitsForTests } = await import("@/lib/blockingWaits");
  for (const refused of [false, true]) {
    const target = fixture({}, "codex", refused ? { sqliteWriterDeadlineMs: 20 } : {});
    const holder = registryLockHolder(target.sqliteFilename);
    resetBlockingWaitsForTests(() => {});
    try {
      const held = target.registry.holdDelivery(target.conversationId, "held behind the switch", "reseat-held-key");
      const apply = () => applyStructuredReconfigure(effect({ conversationId: target.conversationId, accountId: "target" }), {
        registry: target.registry,
        /* Another process takes the registry's lock just before the reseat is written. */
        validateAccount: async () => { await holder.hold(refused ? 800 : 600); },
        resolveAccount: () => ({}) as never,
        migrate: async () => target.registry.conversation(target.conversationId)!,
        releaseHost: async () => true,
      });
      if (!refused) {
        const { value: outcome } = await whileRegistryWriterHeld(holder, apply, { alreadyHeld: false });
        expect(outcome).toBe("pending");

        expect(blockingWaitDiagnostics().longest.some((sample) => sample.label === "delivery.reseat" && sample.operationId === "switch-one")).toBe(true);
        expect(target.registry.conversation(target.conversationId)!.migration?.targetId).toBe("target");
        continue;
      }
      await expect(apply()).rejects.toThrow(REGISTRY_WRITER_BUSY);
      const after = target.registry.conversation(target.conversationId)!;
      expect(after.migration ?? null).toBeNull();
      expect(after.reconfigure).toMatchObject({ operationId: "switch-one", status: "applying" });
      expect(target.registry.readOnlySnapshot().heldDeliveries[held.id]).toMatchObject({ state: held.state, generationId: held.generationId });
      await holder.release();
      /* The next pass repeats the claim and the reseat under the same operation. */
      const outcome = await applyStructuredReconfigure(effect({ conversationId: target.conversationId, accountId: "target" }), {
        registry: target.registry,
        validateAccount: async () => {},
        resolveAccount: () => ({}) as never,
        migrate: async () => target.registry.conversation(target.conversationId)!,
        releaseHost: async () => true,
      });
      expect(outcome).toBe("pending");
      expect(target.registry.conversation(target.conversationId)!.migration?.targetId).toBe("target");
    } finally {
      await holder.close();
      target.registry.close();
    }
  }
});

test("reconfigure preserves replacement host custody published while termination waits for admission", async () => {
  const { registryLockHolder } = await import("@/lib/agent/registryLockHolderFixture");
  const target = fixture({}, "codex", { sqliteWriterDeadlineMs: 500 });
  const peer = new AgentRegistry(target.registry.filename, undefined, undefined, {
    sqliteMode: "sqlite", sqliteFilename: target.sqliteFilename,
  });
  const holder = registryLockHolder(target.sqliteFilename);
  const original = target.registry.readOnlySnapshot().entries[`codex:${target.registry.conversation(target.conversationId)!.generations.at(-1)!.id}`]!;
  const originalWithWriter = SqliteAgentRegistryStore.prototype.withWriter;
  const withWriter = spyOn(SqliteAgentRegistryStore.prototype, "withWriter").mockImplementation((async function (
    this: SqliteAgentRegistryStore,
    ...args: Parameters<SqliteAgentRegistryStore["withWriter"]>
  ) {
    const [operation, options] = args;
    return originalWithWriter.call(this, operation, { ...options, probeMs: 50 });
  }) as typeof originalWithWriter);
  try {
    const outcome = await applyStructuredReconfigure(effect({ conversationId: target.conversationId }), {
      registry: target.registry,
      releaseHost: async () => {
        await holder.hold(200);
        await new Promise<void>(resolve => setTimeout(resolve, 10));
        await holder.release();
        peer.upsert({
          key: { engine: "codex", sessionId: target.registry.conversation(target.conversationId)!.generations.at(-1)!.id },
          artifactPath: target.transcript,
          cwd: target.cwd,
          accountId: "source",
          status: "idle",
          host: null,
          structuredHost: {
            ...original.structuredHost!,
            endpoint: "test:replacement",
            process: { pid: process.pid + 100_000, startIdentity: "replacement" },
            writerClaimEpoch: original.claimEpoch + 1,
          },
          claimEpoch: original.claimEpoch + 1,
          claimOwner: "structured-host:replacement",
          pendingAction: null,
        });
        return true;
      },
      recover: async () => ({ target: null, path: target.transcript, conversationId: target.conversationId, spawned: true }),
    });

    expect(outcome).toBe("applied");
    expect(target.registry.readOnlySnapshot().entries[`codex:${target.registry.conversation(target.conversationId)!.generations.at(-1)!.id}`])
      .toMatchObject({
        claimEpoch: original.claimEpoch + 1,
        claimOwner: "structured-host:replacement",
        status: "idle",
        structuredHost: { endpoint: "test:replacement", process: { startIdentity: "replacement" } },
      });
  } finally {
    withWriter.mockRestore();
    await holder.close();
    peer.close();
    target.registry.close();
  }
});

test("account reconfigure restores the admitted profile after a pending attempt later fails", async () => {
  const target = fixture();
  let releases = 0;
  const request = effect({
    conversationId: target.conversationId,
    accountId: "target",
    previousProfile: { model: "gpt-5.5", effort: "medium", fast: false },
  } as never);
  const pending = await applyStructuredReconfigure(request, {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    migrate: async () => target.registry.conversation(target.conversationId)!,
    releaseHost: async () => { releases += 1; return true; },
  });
  expect(pending).toBe("pending");
  expect(target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile).toMatchObject({
    model: "gpt-5.6-sol",
    effort: "high",
    fast: true,
  });

  await expect(applyStructuredReconfigure(request, {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    migrate: async () => ({
      ...target.registry.conversation(target.conversationId)!,
      migration: { phase: "failed-recoverable", error: "successor authentication expired" },
    }) as never,
    releaseHost: async () => { releases += 1; return true; },
  })).rejects.toThrow("successor authentication expired");
  expect(releases).toBe(0);
  expect(target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile).toMatchObject({
    model: "gpt-5.5",
    effort: "medium",
    fast: false,
  });
});

test("a stale failed apply cannot roll its profile back over a newer reconfigure", async () => {
  const target = fixture();
  let releaseOldRecovery!: () => void;
  let oldRecoveryStarted!: () => void;
  const oldRecoveryGate = new Promise<void>((resolve) => { releaseOldRecovery = resolve; });
  const oldRecoveryEntered = new Promise<void>((resolve) => { oldRecoveryStarted = resolve; });
  let oldRecoveryAttempts = 0;
  const oldApply = applyStructuredReconfigure(effect({
    operationId: "switch-old",
    conversationId: target.conversationId,
    model: "gpt-5.6-sol",
    effort: "high",
    fast: false,
    previousProfile: { model: "gpt-5.5", effort: "medium", fast: false },
    eventSeq: 10,
  }), {
    registry: target.registry,
    releaseHost: async () => true,
    recover: async () => {
      oldRecoveryAttempts += 1;
      if (oldRecoveryAttempts === 1) {
        oldRecoveryStarted();
        await oldRecoveryGate;
        throw new Error("old target failed to start");
      }
      return { target: null, path: target.transcript, conversationId: target.conversationId, spawned: true };
    },
  });
  await oldRecoveryEntered;

  await applyStructuredReconfigure(effect({
    operationId: "switch-new",
    conversationId: target.conversationId,
    model: "gpt-5.6-terra",
    effort: "xhigh",
    fast: true,
    previousProfile: { model: "gpt-5.6-sol", effort: "high", fast: false },
    eventSeq: 11,
  }), {
    registry: target.registry,
    releaseHost: async () => true,
    recover: async () => ({ target: null, path: target.transcript, conversationId: target.conversationId, spawned: true }),
  });
  releaseOldRecovery();
  await expect(oldApply).rejects.toThrow();

  expect(target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile).toMatchObject({
    model: "gpt-5.6-terra",
    effort: "xhigh",
    fast: true,
  });
});

test("a newer profile reconfigure cannot join a superseded conversation recovery", async () => {
  const target = fixture();
  const generation = target.registry.conversation(target.conversationId)!.generations.at(-1)!;
  const root = path.dirname(target.transcript);
  let releaseFirstSpawn!: () => void;
  let firstSpawnStarted!: () => void;
  let secondRecoveryStarted!: () => void;
  const firstSpawnGate = new Promise<void>((resolve) => { releaseFirstSpawn = resolve; });
  const firstSpawnEntered = new Promise<void>((resolve) => { firstSpawnStarted = resolve; });
  const secondRecoveryEntered = new Promise<void>((resolve) => { secondRecoveryStarted = resolve; });
  const publishedProfiles: unknown[] = [];
  let recoveryCalls = 0;
  const recover: typeof recoverDeadStructuredConversation = (request, dependencies) => {
    const pending = recoverDeadStructuredConversation(request, {
      ...dependencies,
      client: {} as never,
      transportAvailable: () => true,
      resolveAccount: () => ({
        engine: "codex",
        accountId: "source",
        kind: "managed",
        home: path.join(root, "account"),
        transcriptRoot: root,
        env: { NODE_ENV: "test" },
      }),
      spawn: async (input) => {
        const launchProfile = input.spec.launchProfile;
        if (!launchProfile) throw new Error("recovery spawn profile is unavailable");
        publishedProfiles.push(launchProfile);
        firstSpawnStarted();
        await firstSpawnGate;
        const settled = target.registry.settleSpawn(input.receipt.launchId, {
          key: { engine: "codex", sessionId: generation.id },
          artifactPath: target.transcript,
          cwd: root,
          accountId: "source",
          status: "idle",
          host: null,
          structuredHost: {
            kind: "codex-app-server",
            endpoint: `test:reconfigure:${launchProfile.model}`,
            process: { pid: process.pid, startIdentity: null },
            eventCursor: 1,
            protocolVersion: "test",
            writerClaimEpoch: 1,
            activeTurnRef: null,
            pendingAttention: [],
            activeFlags: [],
          },
          claimEpoch: 1,
          claimOwner: `structured-host:${input.receipt.launchId}`,
          pendingAction: null,
          launchProfile,
        });
        if (settled.kind !== "settled") throw new Error("recovery spawn did not publish");
        return {
          ok: true,
          target: null,
          path: target.transcript,
          launchId: input.receipt.launchId,
          conversationId: target.conversationId,
          launched: true,
          retrySafe: false,
          initialMessage: "delivered" as const,
          state: "settled" as const,
        };
      },
    });
    recoveryCalls += 1;
    if (recoveryCalls === 2) secondRecoveryStarted();
    return pending;
  };
  const common = {
    registry: target.registry,
    releaseHost: async () => true,
    recover,
  };

  const first = applyStructuredReconfigure(effect({
    operationId: "coalesced-profile-10",
    conversationId: target.conversationId,
    model: "gpt-5.6-sol",
    effort: "high",
    fast: false,
    eventSeq: 10,
  }), common);
  await firstSpawnEntered;

  const second = applyStructuredReconfigure(effect({
    operationId: "coalesced-profile-11",
    conversationId: target.conversationId,
    model: "gpt-5.6-terra",
    effort: "xhigh",
    fast: true,
    eventSeq: 11,
  }), common);
  await secondRecoveryEntered;
  releaseFirstSpawn();

  await expect(first).rejects.toThrow("superseded");
  expect(await second).toBe("applied");
  expect(publishedProfiles).toEqual([
    expect.objectContaining({ model: "gpt-5.6-sol", effort: "high", fast: false }),
    expect.objectContaining({ model: "gpt-5.6-terra", effort: "xhigh", fast: true }),
  ]);
  expect(target.registry.snapshot().entries[`codex:${generation.id}`]?.launchProfile).toMatchObject({
    model: "gpt-5.6-terra",
    effort: "xhigh",
    fast: true,
  });
  expect(target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile).toMatchObject({
    model: "gpt-5.6-terra",
    effort: "xhigh",
    fast: true,
  });
});

test("a failed LWW reconfigure restores the last stable profile across an applying predecessor", () => {
  const target = fixture({ model: "gpt-5.5", effort: "medium", fast: false });
  const first = target.registry.claimConversationReconfigure(target.conversationId, {
    operationId: "optimistic-a",
    revision: 10,
    profile: { model: "gpt-5.6-sol", effort: "high", fast: false },
  });
  expect(first.kind).toBe("claimed");
  expect(target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile).toMatchObject({
    model: "gpt-5.6-sol",
    effort: "high",
    fast: false,
  });

  const second = target.registry.claimConversationReconfigure(target.conversationId, {
    operationId: "optimistic-b",
    revision: 11,
    profile: { model: "gpt-5.6-terra", effort: "xhigh", fast: true },
  });
  expect(second.kind).toBe("claimed");
  if (!second.state) throw new Error("second reconfigure claim did not persist ownership");
  expect(second.state.previousProfile).toEqual({ model: "gpt-5.5", effort: "medium", fast: false, serviceTier: null });

  target.registry.settleConversationReconfigure(
    target.conversationId,
    "optimistic-b",
    11,
    "failed",
    "replacement failed",
  );
  const reopened = new AgentRegistry(target.registry.filename, undefined, undefined, { sqliteMode: "off" });
  expect(reopened.conversation(target.conversationId)?.generations.at(-1)?.launchProfile).toMatchObject({
    model: "gpt-5.5",
    effort: "medium",
    fast: false,
  });
});

test("a newer account reconfigure supersedes an in-flight conversation migration", async () => {
  const target = fixture();
  let releaseMigrationB!: () => void;
  let migrationBStarted!: () => void;
  const migrationBGate = new Promise<void>((resolve) => { releaseMigrationB = resolve; });
  const migrationBEntered = new Promise<void>((resolve) => { migrationBStarted = resolve; });
  const common = {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    releaseHost: async () => true,
  };
  const switchToB = applyStructuredReconfigure(effect({
    operationId: "switch-account-b",
    conversationId: target.conversationId,
    accountId: "b",
    eventSeq: 20,
  }), {
    ...common,
    migrate: async (conversationId, accountId, registry) => {
      registry.requestConversationReseat(conversationId, accountId);
      migrationBStarted();
      await migrationBGate;
      return registry.conversation(conversationId)!;
    },
  });
  await migrationBEntered;

  const switchToC = await applyStructuredReconfigure(effect({
    operationId: "switch-account-c",
    conversationId: target.conversationId,
    accountId: "c",
    model: "gpt-5.6-terra",
    effort: "xhigh",
    eventSeq: 21,
  }), {
    ...common,
    migrate: async (conversationId, accountId, registry) => {
      registry.requestConversationReseat(conversationId, accountId);
      return registry.conversation(conversationId)!;
    },
  });
  releaseMigrationB();
  await expect(switchToB).rejects.toThrow("superseded");

  expect(switchToC).toBe("pending");
  expect(target.registry.conversation(target.conversationId)?.migration).toMatchObject({ targetId: "c" });
  expect(Object.values(target.registry.snapshot().conversations)).toHaveLength(1);
});

test("post-commit supersedence still releases the captured predecessor generation", async () => {
  const target = fixture();
  const predecessor = target.registry.conversation(target.conversationId)!.generations.at(-1)!;
  const successorPath = path.join(path.dirname(target.transcript), "post-commit-superseded.jsonl");
  fs.writeFileSync(successorPath, "{}\n");
  let migrationCommitted!: () => void;
  let releaseMigrationReturn!: () => void;
  const committed = new Promise<void>((resolve) => { migrationCommitted = resolve; });
  const migrationReturnGate = new Promise<void>((resolve) => { releaseMigrationReturn = resolve; });
  let activeOperation = "post-commit-old";
  const released: string[] = [];

  const oldApply = applyStructuredReconfigure(effect({
    operationId: "post-commit-old",
    conversationId: target.conversationId,
    accountId: "target",
    eventSeq: 22,
  }), {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    ownsOperation: async () => activeOperation === "post-commit-old",
    releaseHost: async (key) => { released.push(key.sessionId); return true; },
    migrate: async (conversationId, accountId, registry) => {
      let migration = registry.conversation(conversationId)!.migration!;
      if (migration.phase === "waiting-turn") {
        migration = registry.transitionConversationMigration(conversationId, migration.revision, ["waiting-turn"], { phase: "requested" }).migration!;
      }
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["requested"], { phase: "preparing" }).migration!;
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["preparing"], { phase: "successor-starting" }).migration!;
      const receipt = {
        operationId: migration.operationId,
        nativeId: "thread-post-commit-successor",
        path: successorPath,
        continuityPaths: [successorPath],
        historyHash: "post-commit-successor-history",
        host: { kind: "codex-app-server" as const, identity: "post-commit-successor-host", epoch: 1, verifiedAt: "2026-07-20T12:00:00.000Z" },
      };
      registry.persistMigrationProviderReceipt(conversationId, migration.revision, migration.operationId, receipt);
      const result = registry.commitSuccessor(conversationId, {
        id: receipt.nativeId,
        path: receipt.path,
        accountId,
        historyHash: receipt.historyHash,
        host: receipt.host,
      }, migration.revision, migration.operationId, receipt);
      migrationCommitted();
      await migrationReturnGate;
      return result;
    },
  });
  await committed;

  activeOperation = "post-commit-new";
  target.registry.claimConversationReconfigure(target.conversationId, {
    operationId: "post-commit-new",
    revision: 23,
    profile: { model: "gpt-5.6-terra", effort: "xhigh", fast: true },
    accountId: "target",
  });
  releaseMigrationReturn();

  await expect(oldApply).rejects.toThrow("superseded");
  expect(released).toEqual([predecessor.id]);
  expect(target.registry.snapshot().entries[`codex:${predecessor.id}`]?.structuredHost).toBeNull();
  expect(target.registry.conversation(target.conversationId)?.generations.at(-1)?.id).toBe("thread-post-commit-successor");
});

test("a profile-only reconfigure retires its superseded account migration before reconciliation", async () => {
  const target = fixture();
  const successorPath = path.join(path.dirname(target.transcript), "profile-only-superseded.jsonl");
  fs.writeFileSync(successorPath, "{}\n");
  const receipt = {
    operationId: "pending",
    nativeId: "thread-profile-only-superseded",
    path: successorPath,
    continuityPaths: [successorPath],
    historyHash: "profile-only-superseded-history",
    host: { kind: "codex-app-server" as const, identity: "profile-only-superseded-host", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
  };

  const pending = await applyStructuredReconfigure(effect({
    operationId: "switch-account-before-profile",
    conversationId: target.conversationId,
    accountId: "target",
    eventSeq: 40,
  }), {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    migrate: async (conversationId, _accountId, registry) => {
      let migration = registry.conversation(conversationId)!.migration!;
      if (migration.phase === "waiting-turn") {
        migration = registry.transitionConversationMigration(conversationId, migration.revision, ["waiting-turn"], { phase: "requested" }).migration!;
      }
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["requested"], { phase: "preparing" }).migration!;
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["preparing"], { phase: "successor-starting" }).migration!;
      receipt.operationId = migration.operationId;
      return registry.persistMigrationProviderReceipt(conversationId, migration.revision, migration.operationId, receipt);
    },
  });
  expect(pending).toBe("pending");
  expect(target.registry.conversation(target.conversationId)?.migration?.phase).toBe("verifying");

  await applyStructuredReconfigure(effect({
    operationId: "profile-wins",
    conversationId: target.conversationId,
    model: "gpt-5.6-terra",
    effort: "xhigh",
    eventSeq: 41,
  }), {
    registry: target.registry,
    releaseHost: async () => true,
    recover: async () => ({ target: null, path: target.transcript, conversationId: target.conversationId, spawned: true }),
  });

  const calls = { create: 0, verify: 0, publish: 0, cleanup: 0 };
  const provider: SuccessorProviderPort = {
    virtualSource: true,
    async create() { calls.create += 1; return receipt; },
    async verify() { calls.verify += 1; },
    async publishHost() { calls.publish += 1; },
    async cleanup() { calls.cleanup += 1; },
  };
  const delivery = { async deliver() { return "delivered" as const; } };
  await recoverConversationDeliveries(provider, delivery, target.registry);
  await recoverConversationDeliveries(provider, delivery, target.registry);

  expect(target.registry.conversation(target.conversationId)?.migration?.phase).toBe("rolled-back");
  expect(calls).toEqual({ create: 0, verify: 0, publish: 0, cleanup: 1 });
});

test("an explicit return to the source account retires the superseded migration", async () => {
  const target = fixture();
  const pending = await applyStructuredReconfigure(effect({
    operationId: "switch-away-before-return",
    conversationId: target.conversationId,
    accountId: "target",
    eventSeq: 45,
  }), {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    migrate: async (conversationId, _accountId, registry) => registry.conversation(conversationId)!,
  });
  expect(pending).toBe("pending");
  expect(target.registry.conversation(target.conversationId)?.migration).toMatchObject({
    targetId: "target",
    phase: "waiting-turn",
  });

  const returned = await applyStructuredReconfigure(effect({
    operationId: "return-to-source",
    conversationId: target.conversationId,
    accountId: "source",
    model: "gpt-5.6-terra",
    effort: "xhigh",
    eventSeq: 46,
  }), {
    registry: target.registry,
    releaseHost: async () => true,
    recover: async () => ({ target: null, path: target.transcript, conversationId: target.conversationId, spawned: true }),
  });
  expect(returned).toBe("applied");

  let creates = 0;
  await recoverConversationDeliveries({
    virtualSource: true,
    async create() { creates += 1; throw new Error("superseded target must stay retired"); },
    async verify() {},
  }, { async deliver() { return "delivered" as const; } }, target.registry);

  expect(creates).toBe(0);
  expect(target.registry.conversation(target.conversationId)?.migration).toMatchObject({
    targetId: "target",
    phase: "rolled-back",
  });
  expect(target.registry.conversation(target.conversationId)?.reconfigure).toMatchObject({
    operationId: "return-to-source",
    status: "applied",
    accountId: "source",
  });
});

test("a profile-only reconfigure retires a migration after a newer same-target account claim", async () => {
  const target = fixture();
  const successorPath = path.join(path.dirname(target.transcript), "same-target-superseded.jsonl");
  fs.writeFileSync(successorPath, "{}\n");
  const receipt = {
    operationId: "pending",
    nativeId: "thread-same-target-superseded",
    path: successorPath,
    continuityPaths: [successorPath],
    historyHash: "same-target-superseded-history",
    host: { kind: "codex-app-server" as const, identity: "same-target-superseded-host", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
  };
  const common = {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
  };

  const first = await applyStructuredReconfigure(effect({
    operationId: "same-target-first",
    conversationId: target.conversationId,
    accountId: "target",
    eventSeq: 50,
  }), {
    ...common,
    migrate: async (conversationId, _accountId, registry) => {
      let migration = registry.conversation(conversationId)!.migration!;
      if (migration.phase === "waiting-turn") {
        migration = registry.transitionConversationMigration(conversationId, migration.revision, ["waiting-turn"], { phase: "requested" }).migration!;
      }
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["requested"], { phase: "preparing" }).migration!;
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["preparing"], { phase: "successor-starting" }).migration!;
      receipt.operationId = migration.operationId;
      return registry.persistMigrationProviderReceipt(conversationId, migration.revision, migration.operationId, receipt);
    },
  });
  expect(first).toBe("pending");

  const second = await applyStructuredReconfigure(effect({
    operationId: "same-target-second",
    conversationId: target.conversationId,
    accountId: "target",
    model: "gpt-5.6-terra",
    effort: "xhigh",
    eventSeq: 51,
  }), {
    ...common,
    migrate: async (conversationId, _accountId, registry) => registry.conversation(conversationId)!,
  });
  expect(second).toBe("pending");
  expect(target.registry.conversation(target.conversationId)?.reconfigure).toMatchObject({
    operationId: "same-target-second",
    revision: 51,
    status: "applying",
  });
  const migrationIntentId = target.registry.conversation(target.conversationId)!.migration!.intentId;
  expect(target.registry.snapshot().migrationIntents[migrationIntentId]?.requestIds).toEqual([
    "reconfigure:same-target-second:51",
  ]);

  await applyStructuredReconfigure(effect({
    operationId: "same-target-profile-wins",
    conversationId: target.conversationId,
    model: "gpt-5.6-sol",
    effort: "ultra",
    eventSeq: 52,
  }), {
    registry: target.registry,
    releaseHost: async () => true,
    recover: async () => ({ target: null, path: target.transcript, conversationId: target.conversationId, spawned: true }),
  });

  const calls = { create: 0, verify: 0, publish: 0, cleanup: 0 };
  const provider: SuccessorProviderPort = {
    virtualSource: true,
    async create() { calls.create += 1; return receipt; },
    async verify() { calls.verify += 1; },
    async publishHost() { calls.publish += 1; },
    async cleanup() { calls.cleanup += 1; },
  };
  const delivery = { async deliver() { return "delivered" as const; } };
  await recoverConversationDeliveries(provider, delivery, target.registry);
  await recoverConversationDeliveries(provider, delivery, target.registry);

  expect(target.registry.conversation(target.conversationId)?.migration?.phase).toBe("rolled-back");
  expect(calls).toEqual({ create: 0, verify: 0, publish: 0, cleanup: 1 });
});

test("a failed apply durably restores a sparse profile with its operation fence", async () => {
  const target = fixture({ model: null, effort: null, fast: null });
  const request = effect({
    operationId: "sparse-profile-failure",
    conversationId: target.conversationId,
    previousProfile: { model: null, effort: null, fast: null },
    eventSeq: 30,
  });

  await expect(applyStructuredReconfigure(request, {
    registry: target.registry,
    releaseHost: async () => true,
    recover: async () => { throw new Error("replacement host failed"); },
  })).rejects.toThrow("replacement host failed");

  const reopened = new AgentRegistry(target.registry.filename, undefined, undefined, { sqliteMode: "off" });
  const persisted = reopened.conversation(target.conversationId)!;
  expect(persisted.generations.at(-1)?.launchProfile).toMatchObject({ model: null, effort: null, fast: null });
  expect(persisted.reconfigure).toMatchObject({
    operationId: "sparse-profile-failure",
    revision: 30,
    status: "failed",
    previousProfile: { model: null, effort: null, fast: null },
    error: "replacement host failed",
  });
});

test("a host release failure durably restores a sparse profile", async () => {
  const target = fixture({ model: null, effort: null, fast: null });
  const request = effect({
    operationId: "sparse-profile-release-failure",
    conversationId: target.conversationId,
    previousProfile: { model: null, effort: null, fast: null },
    eventSeq: 31,
  });
  const recoveredProfiles: unknown[] = [];

  await expect(applyStructuredReconfigure(request, {
    registry: target.registry,
    releaseHost: async () => { throw new Error("host release failed"); },
    recover: async () => {
      recoveredProfiles.push(target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile);
      return { target: null, path: target.transcript, conversationId: target.conversationId, spawned: true };
    },
  })).rejects.toThrow("host release failed");

  const reopened = new AgentRegistry(target.registry.filename, undefined, undefined, { sqliteMode: "off" });
  expect(recoveredProfiles).toEqual([expect.objectContaining({ model: null, effort: null, fast: null })]);
  expect(reopened.conversation(target.conversationId)?.generations.at(-1)?.launchProfile).toMatchObject({
    model: null,
    effort: null,
    fast: null,
  });
  expect(reopened.conversation(target.conversationId)?.reconfigure).toMatchObject({
    operationId: request.operationId,
    revision: request.eventSeq,
    status: "failed",
    previousProfile: { model: null, effort: null, fast: null },
    error: "host release failed",
  });
});

test("an account-switch release failure durably restores a sparse profile", async () => {
  const target = fixture({ model: null, effort: null, fast: null });
  const sourceGenerationId = target.registry.conversation(target.conversationId)!.generations.at(-1)!.id;
  const successorPath = path.join(path.dirname(target.transcript), "successor-release-failure.jsonl");
  fs.writeFileSync(successorPath, "{}\n");
  const request = effect({
    operationId: "sparse-account-release-failure",
    conversationId: target.conversationId,
    accountId: "target",
    previousProfile: { model: null, effort: null, fast: null },
    eventSeq: 32,
  });
  const released: string[] = [];
  let liveSuccessorProfile: unknown = null;

  await expect(applyStructuredReconfigure(request, {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    releaseHost: async (key) => {
      released.push(key.sessionId);
      if (key.sessionId === sourceGenerationId) throw new Error("source host release failed");
      return true;
    },
    recover: async () => {
      liveSuccessorProfile = target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile;
      return { target: null, path: successorPath, conversationId: target.conversationId, spawned: true };
    },
    migrate: async (conversationId, accountId, registry) => {
      let migration = registry.conversation(conversationId)!.migration!;
      if (migration.phase === "waiting-turn") {
        migration = registry.transitionConversationMigration(conversationId, migration.revision, ["waiting-turn"], { phase: "requested" }).migration!;
      }
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["requested"], { phase: "preparing" }).migration!;
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["preparing"], { phase: "successor-starting" }).migration!;
      const receipt = {
        operationId: migration.operationId,
        nativeId: "thread-successor-release-failure",
        path: successorPath,
        continuityPaths: [successorPath],
        historyHash: "successor-release-failure-history",
        host: { kind: "codex-app-server" as const, identity: "successor-release-failure-host", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
      };
      registry.persistMigrationProviderReceipt(conversationId, migration.revision, migration.operationId, receipt);
      const committed = registry.commitSuccessor(conversationId, {
        id: receipt.nativeId,
        path: receipt.path,
        accountId,
        historyHash: receipt.historyHash,
        host: receipt.host,
      }, migration.revision, migration.operationId, receipt);
      liveSuccessorProfile = committed.generations.at(-1)?.launchProfile;
      return committed;
    },
  })).rejects.toThrow("source host release failed");

  const reopened = new AgentRegistry(target.registry.filename, undefined, undefined, { sqliteMode: "off" });
  const persisted = reopened.conversation(target.conversationId)!;
  expect(persisted.generations.at(-1)).toMatchObject({
    id: "thread-successor-release-failure",
    accountId: "target",
    launchProfile: { model: null, effort: null, fast: null },
  });
  expect(persisted.reconfigure).toMatchObject({
    operationId: request.operationId,
    revision: request.eventSeq,
    status: "failed",
    previousProfile: { model: null, effort: null, fast: null },
    error: "source host release failed",
  });
  expect(released).toEqual([sourceGenerationId, "thread-successor-release-failure"]);
  expect(liveSuccessorProfile).toMatchObject({ model: null, effort: null, fast: null });
});

test("a same-account reconfigure restarts the committed successor with the newest profile", async () => {
  const target = fixture({ model: null, effort: null, fast: null });
  const predecessorId = target.registry.conversation(target.conversationId)!.generations.at(-1)!.id;
  const successorPath = path.join(path.dirname(target.transcript), "successor-same-account-profile.jsonl");
  fs.writeFileSync(successorPath, "{}\n");
  let migration = target.registry.requestConversationReseat(target.conversationId, "target").migration!;
  if (migration.phase === "waiting-turn") {
    migration = target.registry.transitionConversationMigration(target.conversationId, migration.revision, ["waiting-turn"], { phase: "requested" }).migration!;
  }
  migration = target.registry.transitionConversationMigration(target.conversationId, migration.revision, ["requested"], { phase: "preparing" }).migration!;
  migration = target.registry.transitionConversationMigration(target.conversationId, migration.revision, ["preparing"], { phase: "successor-starting" }).migration!;
  const receipt = {
    operationId: migration.operationId,
    nativeId: "thread-successor-same-account-profile",
    path: successorPath,
    continuityPaths: [successorPath],
    historyHash: "successor-same-account-profile-history",
    host: { kind: "codex-app-server" as const, identity: "successor-same-account-profile-host", epoch: 1, verifiedAt: "2026-07-20T12:00:00.000Z" },
  };
  target.registry.persistMigrationProviderReceipt(target.conversationId, migration.revision, migration.operationId, receipt);
  target.registry.commitSuccessor(target.conversationId, {
    id: receipt.nativeId,
    path: receipt.path,
    accountId: "target",
    historyHash: receipt.historyHash,
    host: receipt.host,
  }, migration.revision, migration.operationId, receipt);
  const released: string[] = [];
  const recoveredProfiles: unknown[] = [];

  const outcome = await applyStructuredReconfigure(effect({
    operationId: "same-account-successor-profile",
    conversationId: target.conversationId,
    accountId: "target",
    model: "gpt-5.6-terra",
    effort: "xhigh",
    fast: true,
    previousProfile: { model: null, effort: null, fast: null },
    eventSeq: 34,
  }), {
    registry: target.registry,
    releaseHost: async (key) => { released.push(key.sessionId); return true; },
    recover: async () => {
      recoveredProfiles.push(target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile);
      return { target: null, path: successorPath, conversationId: target.conversationId, spawned: true };
    },
  });

  expect(outcome).toBe("applied");
  expect(released).toEqual([predecessorId, receipt.nativeId]);
  expect(recoveredProfiles).toHaveLength(1);
  expect(recoveredProfiles[0]).toMatchObject({ model: "gpt-5.6-terra", effort: "xhigh", fast: true });
});

test("a committed account-switch replay restores the live successor profile after predecessor cleanup fails", async () => {
  const target = fixture({ model: null, effort: null, fast: null });
  const predecessorId = target.registry.conversation(target.conversationId)!.generations.at(-1)!.id;
  const successorPath = path.join(path.dirname(target.transcript), "successor-replay-release-failure.jsonl");
  fs.writeFileSync(successorPath, "{}\n");
  let migration = target.registry.requestConversationReseat(target.conversationId, "target").migration!;
  if (migration.phase === "waiting-turn") {
    migration = target.registry.transitionConversationMigration(target.conversationId, migration.revision, ["waiting-turn"], { phase: "requested" }).migration!;
  }
  migration = target.registry.transitionConversationMigration(target.conversationId, migration.revision, ["requested"], { phase: "preparing" }).migration!;
  migration = target.registry.transitionConversationMigration(target.conversationId, migration.revision, ["preparing"], { phase: "successor-starting" }).migration!;
  const receipt = {
    operationId: migration.operationId,
    nativeId: "thread-successor-replay-release-failure",
    path: successorPath,
    continuityPaths: [successorPath],
    historyHash: "successor-replay-release-failure-history",
    host: { kind: "codex-app-server" as const, identity: "successor-replay-release-failure-host", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
  };
  target.registry.persistMigrationProviderReceipt(target.conversationId, migration.revision, migration.operationId, receipt);
  target.registry.commitSuccessor(target.conversationId, {
    id: receipt.nativeId,
    path: receipt.path,
    accountId: "target",
    historyHash: receipt.historyHash,
    host: receipt.host,
  }, migration.revision, migration.operationId, receipt);
  const released: string[] = [];
  let liveSuccessorProfile: unknown = null;

  await expect(applyStructuredReconfigure(effect({
    operationId: "committed-replay-release-failure",
    conversationId: target.conversationId,
    accountId: "target",
    previousProfile: { model: null, effort: null, fast: null },
    eventSeq: 33,
  }), {
    registry: target.registry,
    releaseHost: async (key) => {
      released.push(key.sessionId);
      if (key.sessionId === predecessorId) {
        liveSuccessorProfile = target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile;
        throw new Error("predecessor cleanup failed");
      }
      return true;
    },
    recover: async () => {
      liveSuccessorProfile = target.registry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile;
      return { target: null, path: successorPath, conversationId: target.conversationId, spawned: true };
    },
  })).rejects.toThrow("predecessor cleanup failed");

  expect(released).toEqual([predecessorId, receipt.nativeId]);
  expect(liveSuccessorProfile).toMatchObject({ model: null, effort: null, fast: null });
});

test("an applying reconfigure resumes from its durable operation after registry recovery", async () => {
  const target = fixture({ model: null, effort: null, fast: null });
  const request = effect({
    operationId: "recover-applying-profile",
    conversationId: target.conversationId,
    previousProfile: { model: null, effort: null, fast: null },
    eventSeq: 31,
  });
  target.registry.claimConversationReconfigure(target.conversationId, {
    operationId: request.operationId,
    revision: request.eventSeq,
    profile: { model: request.model, effort: request.effort, fast: request.fast },
    previousProfile: request.previousProfile,
  });

  const recoveredRegistry = new AgentRegistry(target.registry.filename, undefined, undefined, { sqliteMode: "off" });
  const recoveredProfiles: unknown[] = [];
  const outcome = await applyStructuredReconfigure(request, {
    registry: recoveredRegistry,
    releaseHost: async () => true,
    recover: async () => {
      recoveredProfiles.push(recoveredRegistry.conversation(target.conversationId)?.generations.at(-1)?.launchProfile);
      return { target: null, path: target.transcript, conversationId: target.conversationId, spawned: true };
    },
  });

  expect(outcome).toBe("applied");
  expect(recoveredProfiles).toEqual([expect.objectContaining({ model: request.model, effort: request.effort, fast: request.fast })]);
  expect(recoveredRegistry.conversation(target.conversationId)?.reconfigure).toMatchObject({
    operationId: request.operationId,
    revision: request.eventSeq,
    status: "applied",
  });
});

test("account migration preserves conversation continuity without a duplicate card", async () => {
  const target = fixture();
  const successorPath = path.join(path.dirname(target.transcript), "successor-c.jsonl");
  fs.writeFileSync(successorPath, "{}\n");

  const outcome = await applyStructuredReconfigure(effect({
    operationId: "switch-with-continuity",
    conversationId: target.conversationId,
    accountId: "c",
    model: "gpt-5.6-terra",
    effort: "xhigh",
    eventSeq: 40,
  }), {
    registry: target.registry,
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    releaseHost: async () => true,
    migrate: async (conversationId, accountId, registry) => {
      let migration = registry.conversation(conversationId)!.migration!;
      if (migration.phase === "waiting-turn") {
        migration = registry.transitionConversationMigration(conversationId, migration.revision, ["waiting-turn"], { phase: "requested" }).migration!;
      }
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["requested"], { phase: "preparing" }).migration!;
      migration = registry.transitionConversationMigration(conversationId, migration.revision, ["preparing"], { phase: "successor-starting" }).migration!;
      const receipt = {
        operationId: migration.operationId,
        nativeId: "thread-successor-c",
        path: successorPath,
        continuityPaths: [successorPath],
        historyHash: "successor-c-history",
        host: { kind: "codex-app-server" as const, identity: "successor-c-host", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
      };
      registry.recordConversationContinuityPath(conversationId, successorPath);
      registry.persistMigrationProviderReceipt(conversationId, migration.revision, migration.operationId, receipt);
      return registry.commitSuccessor(conversationId, {
        id: receipt.nativeId,
        path: receipt.path,
        accountId,
        historyHash: receipt.historyHash,
        host: receipt.host,
      }, migration.revision, migration.operationId, receipt);
    },
  });

  const settled = target.registry.conversation(target.conversationId)!;
  expect(outcome).toBe("applied");
  expect(settled.generations).toHaveLength(2);
  expect(settled.generations.at(-1)).toMatchObject({ id: "thread-successor-c", accountId: "c", path: successorPath });
  expect(target.registry.conversationForPath(target.transcript)?.id).toBe(target.conversationId);
  expect(target.registry.conversationForPath(successorPath)?.id).toBe(target.conversationId);
  expect(target.registry.canonicalPath(target.transcript)).toBe(successorPath);
  expect(Object.values(target.registry.snapshot().conversations)).toHaveLength(1);
});

for (const serviceTier of ["ultrafast", null]) {
  test(`failed reconfigure restores exact stable service tier ${serviceTier ?? "none"}`, async () => {
    const target = fixture({ fast: !!serviceTier, serviceTier });
    await expect(applyStructuredReconfigure(effect({ conversationId: target.conversationId, fast: false }), {
      registry: target.registry,
      releaseHost: async () => true,
      recover: async () => { throw new Error("fixture replacement failed"); },
    })).rejects.toThrow("fixture replacement failed");
    const restored = target.registry.conversation(target.conversationId)!;
    expect(restored.generations.at(-1)!.launchProfile.serviceTier ?? null).toBe(serviceTier);
    expect(restored.reconfigure!.previousProfile.serviceTier).toBe(serviceTier);
  });

  test(`cancelled reconfigure restores exact stable service tier ${serviceTier ?? "none"} after persistence`, () => {
    const target = fixture({ fast: !!serviceTier, serviceTier });
    target.registry.claimConversationReconfigure(target.conversationId, {
      operationId: "tier-switch", revision: 20,
      profile: { model: "gpt-5.5", effort: "high", fast: false }, accountId: "pending-target",
    });
    expect(target.registry.conversation(target.conversationId)!.generations.at(-1)!.launchProfile.serviceTier ?? null).toBeNull();
    target.registry.requestConversationReseat(target.conversationId, "pending-target", { operationId: "tier-switch", revision: 20 });
    const migration = target.registry.conversation(target.conversationId)!.migration!;
    expect(target.registry.cancelConversationSwitch(target.conversationId, migration.revision).kind).toBe("cancelled");
    const restored = target.registry.conversation(target.conversationId)!;
    expect(restored.reconfigure!.status).toBe("cancelled");
    expect(restored.reconfigure!.previousProfile.serviceTier).toBe(serviceTier);
    expect(restored.generations.at(-1)!.launchProfile.serviceTier ?? null).toBe(serviceTier);
  });
}

test("the shared profile writer retains an equal speed and clears a different speed", () => {
  const target = fixture({ fast: true, serviceTier: "ultrafast" });
  target.registry.updateConversationLaunchProfile(target.conversationId, { model: "gpt-5.5", effort: "high", fast: true });
  expect(target.registry.conversation(target.conversationId)!.generations.at(-1)!.launchProfile.serviceTier).toBe("ultrafast");
  target.registry.updateConversationLaunchProfile(target.conversationId, { model: "gpt-5.5", effort: "high", fast: false });
  expect(target.registry.conversation(target.conversationId)!.generations.at(-1)!.launchProfile.serviceTier ?? null).toBeNull();
});

test("an effort edit from the pill keeps ultrafast after thread settings scroll out of the tail", async () => {
  const { agentRegistry } = await import("@/lib/agent/registry");
  const { entryServiceTier } = await import("@/lib/scanner/effort");
  const { defaults } = await import("@/components/runtimeProfile");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-scrolled-tier-reconfigure-"));
  roots.push(root);
  const transcript = path.join(root, `rollout-${crypto.randomUUID()}.jsonl`);
  fs.writeFileSync(transcript, JSON.stringify({
    type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier: "ultrafast" } },
  }) + "\n" + Array.from({ length: 200 }, () => JSON.stringify({
    type: "event_msg", payload: { type: "agent_message", message: "x".repeat(1024) },
  })).join("\n") + "\n");
  const registry = agentRegistry();
  const conversation = registry.ensureConversation("codex", transcript, null);
  registry.updateConversationLaunchProfile(conversation.id, {
    model: "gpt-6-astra", effort: "high", fast: true, serviceTier: "ultrafast",
  });
  const file: import("@/lib/types").FileEntry = {
    path: transcript, root: "codex-sessions", name: path.basename(transcript), project: "fixture", title: "agent",
    engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1, size: fs.statSync(transcript).size,
    activity: "idle", proc: null, pid: null, model: "gpt-6-astra", effort: "high", pendingQuestion: null, waitingInput: null,
  };
  file.serviceTier = entryServiceTier(file);
  file.fast = file.serviceTier === null ? null : file.serviceTier !== "default";
  expect(file.serviceTier).toBe("ultrafast");
  let recoveredTier: string | null | undefined;
  expect(await applyStructuredReconfigure(effect({
    operationId: "scrolled-tier-effort", conversationId: conversation.id,
    model: "gpt-6-astra", effort: "xhigh", fast: defaults(file).fast,
  }), {
    registry,
    releaseHost: async () => true,
    recover: async () => {
      recoveredTier = registry.launchProfileForPath(transcript)?.serviceTier;
      return { target: null, path: transcript, conversationId: conversation.id, spawned: true };
    },
  })).toBe("applied");
  expect(recoveredTier).toBe("ultrafast");
  expect(registry.launchProfileForPath(transcript)).toMatchObject({ effort: "xhigh", fast: true, serviceTier: "ultrafast" });
});

for (const engine of ["claude", "codex"] as const) for (const sandbox of ["full", "restricted"] as const) {
  test(`${engine}/${sandbox} runtime reconfigure preserves stage access and sandbox through account fork`, async () => {
    const target = fixture({ readOnly: true, sandbox, permissionMode: "never", mcpServers: ["viewer"], plugins: [] }, engine);
    const predecessor = target.registry.conversation(target.conversationId)!.generations.at(-1)!;
    const successorPath = path.join(target.cwd, "successor.jsonl"); fs.writeFileSync(successorPath, "{}\n");
    const released: string[] = [];
    const request = effect({ conversationId: target.conversationId, accountId: "target", model: engine === "claude" ? "fable" : "gpt-6.1-sol", fast: engine === "codex" });
    const outcome = await applyStructuredReconfigure(request, {
      registry: target.registry, validateAccount: async () => {}, resolveAccount: () => ({ accountId: "target" }) as never,
      releaseHost: async key => { released.push(key.sessionId); return true; },
      migrate: async (conversationId, accountId, registry) => {
        let migration = registry.conversation(conversationId)!.migration!;
        if (migration.phase === "waiting-turn") migration = registry.transitionConversationMigration(conversationId, migration.revision, ["waiting-turn"], { phase: "requested" }).migration!;
        migration = registry.transitionConversationMigration(conversationId, migration.revision, ["requested"], { phase: "preparing" }).migration!;
        migration = registry.transitionConversationMigration(conversationId, migration.revision, ["preparing"], { phase: "successor-starting" }).migration!;
        const receipt = { operationId: migration.operationId, nativeId: "native-successor", path: successorPath, continuityPaths: [successorPath], historyHash: "history", host: { kind: engine === "claude" ? "claude-fork" as const : "codex-app-server" as const, identity: "successor-host", epoch: 1, verifiedAt: "2026-10-02T10:00:00.000Z" } };
        registry.persistMigrationProviderReceipt(conversationId, migration.revision, migration.operationId, receipt);
        return registry.commitSuccessor(conversationId, { id: receipt.nativeId, path: receipt.path, accountId, historyHash: receipt.historyHash, host: receipt.host }, migration.revision, migration.operationId, receipt);
      },
    });
    expect(outcome).toBe("applied"); expect(released).toEqual([predecessor.id]);
    const conversation = target.registry.conversation(target.conversationId)!;
    expect(conversation.generations).toHaveLength(2);
    expect(conversation.generations.at(-1)).toMatchObject({ accountId: "target", launchProfile: { model: request.model, effort: "high", readOnly: true, sandbox, permissionMode: "never", mcpServers: ["viewer"], plugins: [] } });
    expect(target.registry.snapshot().entries[`${engine}:${predecessor.id}`]?.structuredHost).toBeNull();
    const replay = await applyStructuredReconfigure(request, { registry: target.registry, releaseHost: async () => { throw new Error("replay cannot release twice"); } });
    expect(replay).toBe("applied"); expect(target.registry.conversation(target.conversationId)!.generations).toHaveLength(2);
  });
}

/* A pipeline's runtime switch reaches this executor as an ordinary reconfigure.
   The switch record it came from is what fences it: the project's allowed
   accounts are asked again here, long after admission. */
test("a pipeline switch whose project dropped the target account launches nothing and fails in words", async () => {
  const target = fixture();
  const sourceGeneration = target.registry.conversation(target.conversationId)!.generations.at(-1)!;
  let allowed = true;
  let releases = 0;
  let migrations = 0;
  const forwarded: Array<(() => void | Promise<void>) | undefined> = [];
  const dependencies = {
    registry: target.registry,
    pipelineSwitch: () => ({ serviceTier: "priority", authorize: () => { if (!allowed) throw new Error("target account is no longer allowed on this project; the stage stays on its runtime"); } }),
    validateAccount: async () => {},
    resolveAccount: () => ({}) as never,
    releaseHost: async () => { releases += 1; return true; },
    migrate: async (conversationId: ViewerConversationId, _accountId: string, registry: AgentRegistry, _owns: () => Promise<boolean>, _operationId?: string, authorizeTarget?: () => void | Promise<void>) => {
      migrations += 1;
      forwarded.push(authorizeTarget);
      return registry.conversation(conversationId)!;
    },
  };

  allowed = false;
  await expect(applyStructuredReconfigure(effect({ operationId: "pswitch-revoked", conversationId: target.conversationId, accountId: "target" }), dependencies))
    .rejects.toThrow("target account is no longer allowed on this project");
  expect(migrations).toBe(0);
  expect(releases).toBe(0);
  const refused = target.registry.conversation(target.conversationId)!;
  expect(refused.reconfigure).toMatchObject({ status: "failed", error: expect.stringContaining("no longer allowed") });
  expect(refused.migration ?? null).toBeNull();
  expect(refused.generations).toHaveLength(1);
  expect(refused.generations.at(-1)).toMatchObject({ id: sourceGeneration.id, accountId: "source" });
  /* The same effect after a restart is still the failed one. */
  await expect(applyStructuredReconfigure(effect({ operationId: "pswitch-revoked", conversationId: target.conversationId, accountId: "target" }), dependencies))
    .rejects.toThrow("no longer allowed");
  expect(migrations).toBe(0);

  /* Allowed at the preflight: the migration is handed the same question for creation and publication. */
  allowed = true;
  await applyStructuredReconfigure(effect({ operationId: "pswitch-allowed", conversationId: target.conversationId, accountId: "target", eventSeq: 2 }), dependencies);
  expect(migrations).toBe(1);
  allowed = false;
  expect(() => forwarded[0]!()).toThrow("no longer allowed");
});

for (const [name, before, tier, fast, after] of [
  ["Standard to Priority", { fast: false, serviceTier: null }, "priority", true, { fast: true, serviceTier: "priority" }],
  ["Ultrafast to Priority", { fast: true, serviceTier: "ultrafast" }, "priority", true, { fast: true, serviceTier: "priority" }],
  ["Ultrafast to Standard", { fast: true, serviceTier: "ultrafast" }, null, false, { fast: false, serviceTier: null }],
] as const) {
  test(`a pipeline switch writes the exact speed it names: ${name}`, async () => {
    const target = fixture({ ...before });
    const request = effect({ operationId: "pswitch-tier", conversationId: target.conversationId, fast });
    const dependencies = {
      registry: target.registry,
      pipelineSwitch: () => ({ serviceTier: tier, authorize: () => {} }),
      releaseHost: async () => true,
      recover: async () => ({ target: null, path: target.transcript, conversationId: target.conversationId, spawned: true }),
    };
    /* A profile keeps no tier key for the standard speed. */
    const speed = () => { const profile = target.registry.launchProfileForPath(target.transcript)!; return { fast: profile.fast, serviceTier: profile.serviceTier ?? null }; };
    expect(await applyStructuredReconfigure(request, dependencies)).toBe("applied");
    expect(speed()).toEqual(after);
    /* A replay of the settled operation changes nothing and starts nothing. */
    expect(await applyStructuredReconfigure(request, { ...dependencies, releaseHost: async () => { throw new Error("a replay releases nothing"); } })).toBe("applied");
    expect(speed()).toEqual(after);
    expect(target.registry.conversation(target.conversationId)!.generations).toHaveLength(1);
  });
}

test("a conversation's own reconfigure reads no pipeline record and keeps its tier rule", async () => {
  const target = fixture({ fast: true, serviceTier: "ultrafast" });
  expect(await applyStructuredReconfigure(effect({ conversationId: target.conversationId, fast: true }), {
    registry: target.registry,
    releaseHost: async () => true,
    recover: async () => ({ target: null, path: target.transcript, conversationId: target.conversationId, spawned: true }),
  })).toBe("applied");
  expect(target.registry.launchProfileForPath(target.transcript)).toMatchObject({ fast: true, serviceTier: "ultrafast" });
});

/* A profile-only switch keeps its account, so nothing migrates and the host is
   restarted through recovery, which resumes a recorded account by continuity
   and asks no project pool. The pipeline is asked there too. */
for (const engine of ["claude", "codex"] as const) {
  test(`a ${engine} profile-only pipeline switch starts no host on an account the project dropped during release`, async () => {
    const target = fixture({}, engine);
    const generation = target.registry.conversation(target.conversationId)!.generations.at(-1)!;
    let allowed = true;
    let spawns = 0;
    const asked: Array<string | null | undefined> = [];
    const recover: typeof recoverDeadStructuredConversation = (request, dependencies) =>
      recoverDeadStructuredConversation(request, {
        ...dependencies,
        client: {} as never,
        transportAvailable: () => true,
        resolveAccount: () => ({ engine, accountId: "source", kind: "managed", home: path.join(target.cwd, "account"), transcriptRoot: target.cwd, env: { NODE_ENV: "test" } }),
        spawn: async (input) => {
          spawns += 1;
          return { ok: true, target: null, path: target.transcript, launchId: input.receipt.launchId, conversationId: target.conversationId,
            launched: true, retrySafe: false, initialMessage: "delivered" as const, state: "settled" as const };
        },
      });
    const request = effect({ operationId: "pswitch-profile-only", conversationId: target.conversationId, accountId: "source", model: engine === "claude" ? "sonnet" : "gpt-5.6-sol" });
    const dependencies = {
      registry: target.registry,
      pipelineSwitch: () => ({ authorize: (accountId?: string | null) => {
        asked.push(accountId);
        if (!allowed) throw new Error("the conversation's account is no longer allowed on this project; no host starts on it");
      } }),
      releaseHost: async () => { allowed = false; return true; },
      recover,
    };

    await expect(applyStructuredReconfigure(request, dependencies)).rejects.toThrow("no longer allowed on this project");
    expect(spawns).toBe(0);
    /* The preflight asked about the target; both recoveries, the one that applies and the one that restores, asked about the account itself. */
    expect(asked).toEqual([undefined, "source", "source"]);
    const refused = target.registry.conversation(target.conversationId)!;
    expect(refused.reconfigure).toMatchObject({ status: "failed", error: expect.stringContaining("no longer allowed") });
    expect(refused.generations).toHaveLength(1);
    expect(target.registry.snapshot().entries[`${engine}:${generation.id}`]?.structuredHost).toBeNull();
    /* The same effect after a restart is still the failed one and still starts nothing. */
    await expect(applyStructuredReconfigure(request, dependencies)).rejects.toThrow("no longer allowed");
    expect(spawns).toBe(0);
  });
}
