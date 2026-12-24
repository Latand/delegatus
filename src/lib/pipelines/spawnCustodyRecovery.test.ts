import { procBackend } from "@/lib/proc";
import { afterEach, beforeEach, setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";
import { claudeTranscriptPath } from "@/lib/agent/transcript";
import { captureStructuredSetupCleanupTree, settleFreshLaunchFailure, spawnStructuredConversation, type SpawnedStructuredHost } from "@/lib/runtime/structuredSpawn";
import { startRetainedCustodyProcess } from "@/lib/runtime/structuredSpawn.custody.fixture";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NextRequest } from "next/server";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { registryLockHolder, sqliteRegistryFixture } from "@/lib/agent/registryLockHolderFixture";
import { failedUnstagedLaunchSetup, REGISTRY_WRITER_BUSY, type SpawnReceipt } from "@/lib/agent/registry";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { RuntimeJournal } from "@/runtime-host/journal";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { expect, test, spyOn, crypto, path, harness, create, frozenWallClock, REMOTE_BRANCH,
  engineModule, patchPipeline, tickPipelines, loadPipelines, savePipelines, finishReported, fs,
  setAgentRegistryForTests, defaultPipelinePorts } from "./engine.fixture";

const FAILURE = `${REGISTRY_WRITER_BUSY} (spawn.setup-custody)`;
const KILLED_SETUP = `${FAILURE}; exit: signal SIGKILL; bwrap: setting up uid map`;
const EARLY_FAILURE = `${REGISTRY_WRITER_BUSY} (registry.setReceiptViewerMcpTransport); holder=migration.stop.sweep`;
const NOW = "2026-11-12T12:00:00.000Z";
beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());

function retainFirstMessage(journal: RuntimeJournal, launchId: string, conversationId: string, text: string) {
  journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "codex", sessionId: "uncertain-stage" },
    hostKind: "codex-app-server", host: "hosted", turn: "idle", provenance: "structured",
    capabilities: { steer: true, structuredAttention: true },
  } });
  const operationId = `spawn_message_${launchId}`;
  journal.executeOperation({ kind: "send", operationId, idempotencyKey: `spawn_${launchId}`,
    conversationId, text, policy: "queue" });
  journal.transitionOperation(operationId, "uncertain");
}

async function fixture(trigger: "resume" | "takeover" | "retry-stage" | "following-stage" = "resume", outcome?: "first-message" | "second-refusal" | "native-turn" | "older-native-turn" | "completed-turn-then-failure" | "status-running-then-failure" | "status-running-then-failure-compacted" | "unrelated-volume" | "cleanup-write-refused" | "cleanup-incomplete" | "failure-write-refused" | "both-writes-refused" | "tree-unverified", shortWriterDeadline = false) {
  let sequence = 0;
  const ids = spyOn(crypto, "randomUUID").mockImplementation(() =>
    `00007000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`);
  const h = harness();
  h.ports.now = () => NOW;
  const advance = frozenWallClock(h);
  const storage = sqliteRegistryFixture("spawn-custody", shortWriterDeadline || outcome === "both-writes-refused"
    ? { sqliteWriterDeadlineMs: 100 } : {});
  const registry = storage.registry;
  setAgentRegistryForTests(registry);
  const holder = registryLockHolder(storage.sqliteFilename, "migration.stop.sweep");
  let retainedWaiter: Bun.Subprocess | null = null;
  let retainedDescendant: ReturnType<typeof captureProcessIdentity> | null = null;
  const journal = new RuntimeJournal(path.join(storage.root, "runtime.sqlite"),
    { structuredHosts: true, now: () => Date.parse(h.ports.now()) });
  const client = {
    operationStatus: async (id: string) => journal.operationResult(id),
    launchDispatchEvidence: async (conversationId: string, launchId: string, messageId: string) =>
      journal.launchDispatchEvidence(conversationId, launchId, messageId),
    readSession: async (identity: Parameters<RuntimeJournal["readSession"]>[0]) => journal.readSession(identity),
    snapshot: async () => journal.snapshot(), events: async (after: number) => journal.replay(after),
  } as RuntimeHostClient;
  const production = defaultPipelinePorts({ spawnRecoveryClient: () => client });
  h.ports.spawnReceipt = production.spawnReceipt;
  h.ports.claimSpawnRetry = production.claimSpawnRetry;
  h.ports.stopStageAgent = production.stopStageAgent;
  h.ports.failStoppedStageLaunch = production.failStoppedStageLaunch;
  h.ports.unpublishedLaunchRetrySafe = production.unpublishedLaunchRetrySafe;
  h.ports.retireInterruptedStageLaunch = production.retireInterruptedStageLaunch;
  const close = async () => {
    if (retainedWaiter && retainedWaiter.exitCode === null && retainedWaiter.signalCode === null) {
      retainedWaiter.kill("SIGKILL"); await retainedWaiter.exited;
    }
    if (retainedDescendant && processIdentityStatus(retainedDescendant) === "alive") {
      process.kill(retainedDescendant.pid, "SIGKILL");
    }
    await holder.close(); journal.close(); registry.close(); setAgentRegistryForTests(null);
    storage.cleanup(); ids.mockRestore();
  };
  try {
    const lane = await create(h.ports, [{ id: "plan", kind: "run", role: { roleId: "architect" },
      engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-only", prompt: "Review", next: trigger === "following-stage" ? "build" : null,
    }, ...trigger === "following-stage" ? [{ id: "build", kind: "run", role: { roleId: "builder" },
      engine: "claude", model: "opus", access: "read-only", prompt: "Inspect fixture", next: null,
    }] : []] as never, REMOTE_BRANCH);
    // Provisioning can make a stage runnable in the same pass. Hold its
    // first admission until the failure seam and control action are in place.
    if (trigger !== "retry-stage") h.ports.drainHold = () => ({ id: "fixture-drain", target: "a".repeat(40),
      since: NOW, until: Date.parse(NOW) + 60_000 });
    await tickPipelines([], h.ports);
    if (trigger !== "retry-stage") {
      expect(loadPipelines()[0]).toMatchObject({ state: "running", cursor: { state: "pending" } });
      expect(h.spawnInputs).toHaveLength(0);
      delete h.ports.drainHold;
    }
    if (trigger === "retry-stage") {
      await tickPipelines([], h.ports);
      await engineModule.drainStageActivations(h.ports);
      const parked = loadPipelines()[0]!;
      const prior = parked.runs[0]!.attempts[0]!;
      expect(prior.state).toBe("running");
      prior.state = "failed";
      prior.paneId = null;
      prior.completedAt = NOW;
      prior.verdict = { status: "fail", findings: [] };
      prior.error = "previous attempt failed";
      parked.state = "needs_decision";
      savePipelines([parked]);
      const host = Bun.spawn([process.execPath, "-e", 'console.log("ready"); setInterval(() => {}, 1000)'],
        { stdout: "pipe", stderr: "ignore" });
      const reader = host.stdout.getReader();
      try {
        const line = await reader.read();
        expect(new TextDecoder().decode(line.value)).toBe("ready\n");
        const hostProcess = h.ports.conversationHostProcess;
        h.ports.conversationHostProcess = async conversationId => {
          return conversationId === prior.conversationId
            ? { state: host.exitCode === null && host.signalCode === null ? "alive" : "gone", pid: host.pid }
            : await hostProcess?.(conversationId) ?? { state: "unknown", pid: null };
        };
        // The fixture cannot prove whose writer this is, so the retry stops nothing and refuses.
        expect(await patchPipeline(parked.id, { action: "retry-stage" }, h.ports))
          .toMatchObject({ status: 409, error: expect.stringContaining("delivery evidence changed; retry was cancelled") });
        expect(host.exitCode === null && host.signalCode === null).toBe(true);
        host.kill();
        await host.exited;
        expect(await patchPipeline(parked.id, { action: "retry-stage" }, h.ports)).not.toHaveProperty("error");
        advance(9 * 60_000);
      } finally {
        await reader.cancel();
        if (host.exitCode === null && host.signalCode === null) host.kill();
        await host.exited;
      }
    }
    let tries = 0;
    const spawn = h.ports.spawnAgent;
    let failedLaunch = "";
    h.ports.spawnAgent = async (input, reserved, ...rest) => {
      if (++tries > (outcome === "second-refusal" ? 2 : 1)) return spawn(input, reserved, ...rest);
      const begun = beginLegacySpawnFixture(registry, {
        engine: input.role.engine, cwd: input.cwd, transport: "structured", clientAttemptId: input.clientAttemptId,
        memberships: [input.membership],
      });
      expect(begun.kind).toBe("created");
      const receipt = begun.receipt;
      failedLaunch = receipt.launchId;
      await reserved(receipt);
      journal.executeOperation({ kind: "spawn", operationId: receipt.launchId, idempotencyKey: receipt.launchId,
        conversationId: receipt.conversationId, engine: receipt.engine, cwd: input.cwd, prompt: input.prompt });
      registry.beginStructuredHostSetup(receipt.launchId, receipt.admissionOwner!, Date.parse(h.ports.now()));
      let withheldIdentity: ReturnType<typeof captureProcessIdentity> | null = null;
      let waiter: Bun.Subprocess | null = null;
      if (outcome === "cleanup-write-refused" || outcome === "cleanup-incomplete") {
        waiter = outcome === "cleanup-incomplete"
          ? Bun.spawn([process.execPath, "-e", "const child=Bun.spawn([process.execPath,'-e','setInterval(() => {}, 1000)']); console.log(child.pid); setInterval(() => {}, 1000)"], { stdout: "pipe" })
          : Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
        if (outcome === "cleanup-incomplete") {
          const stdout = waiter.stdout;
          if (!stdout || typeof stdout === "number") throw new Error("the retained waiter has no readable stdout");
          const reader = stdout.getReader();
          const line = await reader.read();
          retainedDescendant = captureProcessIdentity(Number(new TextDecoder().decode(line.value).trim()));
          await reader.cancel();
        }
        if (outcome === "cleanup-incomplete") retainedWaiter = waiter;
        withheldIdentity = captureProcessIdentity(waiter.pid);
        registry.recordStructuredHostSetupWaiter(receipt.launchId, receipt.admissionOwner!, withheldIdentity);
      }
      await holder.hold();
      let failure: unknown;
      try { registry.recordStructuredHostSetup(receipt.launchId, receipt.admissionOwner!); }
      catch (error) { failure = error; }
      finally {
        if (waiter && outcome !== "cleanup-incomplete") { waiter.kill("SIGKILL"); await waiter.exited; }
        await holder.release();
      }
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toStartWith(`${FAILURE}; holder=migration.stop.sweep pid=`);
      const cleanupEvidence = { refused: withheldIdentity ? [{ identity: withheldIdentity, engine: false }] : [],
        startWithheld: withheldIdentity ? [withheldIdentity] : [],
        ...(outcome === "cleanup-incomplete" ? captureStructuredSetupCleanupTree([withheldIdentity!]) : {}),
        ...(outcome === "cleanup-incomplete" ? { cleanupIncomplete: true as const } : {}),
        ...(outcome === "tree-unverified" ? { cleanupIncomplete: true as const, cleanupTreeUnverified: true as const } : {}) };
      if (outcome === "cleanup-write-refused" || outcome === "both-writes-refused") {
        await holder.hold();
        await expect(registry.deliveryWriteOrBusy({ label: "spawn.setup-cleanup", operationId: receipt.launchId,
          waitDeadlineAt: Date.now() + 10 }, () => registry.confirmStructuredHostSetupCleanup(
          receipt.launchId, receipt.admissionOwner!, cleanupEvidence))).rejects.toThrow("spawn.setup-cleanup");
        await holder.release();
      } else if (outcome === "cleanup-incomplete") {
        expect(registry.confirmStructuredHostSetupCleanup(receipt.launchId, receipt.admissionOwner!, cleanupEvidence)).toBe(false);
      } else {
        registry.confirmStructuredHostSetupCleanup(receipt.launchId, receipt.admissionOwner!);
      }
      const reason = trigger === "retry-stage" ? `${FAILURE}; holder=migration.stop.sweep`
        : outcome === "native-turn" ? `${FAILURE}; stderr: setup diagnostic` : FAILURE;
      const appendNativeTurn = () => {
        const turn = journal.append({ scope: { type: "session", id: receipt.conversationId }, kind: "turn-started",
          payload: { conversationId: receipt.conversationId, turnId: "retained-auto-turn" } });
        journal.append({ scope: { type: "session", id: receipt.conversationId }, kind: "turn-ended",
          payload: { conversationId: receipt.conversationId, turnId: "retained-auto-turn" } });
        if (outcome === "older-native-turn") {
          for (let n = 0; n < 4_097; n++) journal.append({ scope: { type: "operation", id: "unrelated-retained-event" },
            kind: "fixture-marker", payload: { n } });
          const snapshot = journal.snapshot();
          expect(turn.seq).toBeLessThan(snapshot.snapshotSeq - 4_096);
          expect(turn.seq).toBeGreaterThan(snapshot.retentionFloorSeq);
        }
      };
      if (outcome === "completed-turn-then-failure") {
        appendNativeTurn();
        journal.append({ scope: { type: "session", id: receipt.conversationId }, kind: "session-status",
          payload: { conversationId: receipt.conversationId, host: "dead", turn: "idle", nativeTurnSeen: false } });
        for (let n = 0; n < 4_097; n++) journal.append({ scope: { type: "operation", id: "failure-projection-compaction" },
          kind: "fixture-marker", payload: { n } });
        journal.compact(1, 0);
      }
      if (outcome === "status-running-then-failure" || outcome === "status-running-then-failure-compacted") {
        // Codex thread/status/changed active projects a running turn with no
        // turn-started event; the failure projection then reports dead/idle.
        const session = { type: "session" as const, id: receipt.conversationId };
        journal.append({ scope: session, kind: "session-status", payload: { conversationId: receipt.conversationId,
          host: "hosted", turn: "running", activeTurnId: "status-turn" } });
        journal.append({ scope: session, kind: "session-status", payload: { conversationId: receipt.conversationId,
          host: "dead", turn: "idle", activeTurnId: null } });
        if (outcome === "status-running-then-failure-compacted") {
          for (let n = 0; n < 4_097; n++) journal.append({ scope: { type: "operation", id: "status-turn-compaction" },
            kind: "fixture-marker", payload: { n } });
          journal.compact(1, 0);
        }
      }
      journal.transitionOperation(receipt.launchId, "failed", { reason });
      if (outcome === "first-message") retainFirstMessage(journal, receipt.launchId, receipt.conversationId, input.prompt);
      if (outcome === "native-turn" || outcome === "older-native-turn") appendNativeTurn();
      if (outcome === "unrelated-volume") {
        for (let n = 0; n < 8_601; n++) journal.append({ scope: { type: "operation", id: "unrelated-retained-event" },
          kind: "fixture-marker", payload: { n } });
        journal.compact(1, 0);
        expect(journal.snapshot().retentionFloorSeq).toBeGreaterThan(0);
      }
      if (outcome === "both-writes-refused") {
        await holder.hold();
        const refused = await registry.failStructuredSpawnOffLoop(receipt.launchId, reason, {
          releaseSetupOwner: receipt.admissionOwner!, setupCleanupEvidence: cleanupEvidence,
        });
        expect(refused.claimed).toBe(false);
        const release = setTimeout(() => { void holder.release(); }, 100);
        try {
          expect(await settleFreshLaunchFailure(registry, receipt.launchId, reason, receipt.admissionOwner!, cleanupEvidence)).toBe(true);
        } finally { clearTimeout(release); await holder.release(); }
      } else if (outcome === "failure-write-refused") {
        const fail = registry.failStructuredSpawnOffLoop.bind(registry);
        const refused = spyOn(registry, "failStructuredSpawnOffLoop").mockResolvedValueOnce({
          claimed: false, receipt: registry.spawnReceipt(receipt.launchId)!, cleanup: null,
        });
        refused.mockImplementation((...args) => fail(...args));
        expect(await settleFreshLaunchFailure(registry, receipt.launchId, reason, receipt.admissionOwner!, cleanupEvidence)).toBe(true);
        refused.mockRestore();
      } else {
        await registry.failStructuredSpawnOffLoop(receipt.launchId, reason, outcome === "cleanup-write-refused" || outcome === "cleanup-incomplete" || outcome === "tree-unverified" ? {
          releaseSetupOwner: receipt.admissionOwner!, setupCleanupEvidence: cleanupEvidence,
        } : {});
      }
      if (outcome !== "cleanup-write-refused" && outcome !== "cleanup-incomplete"
        && outcome !== "failure-write-refused" && outcome !== "both-writes-refused" && outcome !== "tree-unverified") {
        registry.releaseStructuredSpawnAdmissionOwner(receipt.launchId, receipt.admissionOwner!);
      }
      // The production adapter invalidates its pass projection when launch
      // returns. This fixture writes the receipt without running that adapter.
      h.ports.spawnReceipt = defaultPipelinePorts({ spawnRecoveryClient: () => client }).spawnReceipt;
      throw reason === FAILURE ? failure : new Error(reason);
    };
    if (trigger === "resume") {
      expect(await patchPipeline(lane.id, { action: "pause" }, h.ports)).not.toHaveProperty("error");
      expect(await patchPipeline(lane.id, { action: "resume" }, h.ports)).not.toHaveProperty("error");
    } else if (trigger === "takeover") {
      const target = loadPipelines()[0]!.delivery!;
      expect(await patchPipeline(lane.id, { action: "takeover", expectedOwner: target.ownerId!,
        expectedEpoch: target.epoch, reason: "Recover delivery ownership" }, h.ports)).not.toHaveProperty("error");
      expect(loadPipelines()[0]!.delivery!.epoch).toBe(target.epoch + 1);
    }
    const row = () => loadPipelines()[0]!;
    return { h, registry, journal, client, production, advance, row, holder, storage, spawn, tries: () => tries,
      launch: () => failedLaunch,
      retainedDescendant: () => retainedDescendant,
      async launchOnce() {
        await tickPipelines([], h.ports);
        await engineModule.drainStageActivations(h.ports);
        expect(tries, JSON.stringify({ state: row().state, detail: row().stateDetail, cursor: row().cursor?.state })).toBe(1);
      },
      async stopRetainedWaiter() {
        if (retainedWaiter && retainedWaiter.exitCode === null && retainedWaiter.signalCode === null) {
          retainedWaiter.kill("SIGKILL"); await retainedWaiter.exited;
        }
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}

test.each(["resume", "takeover", "retry-stage"] as const)("setup write lock after %s retries without a decision", async trigger => {
  const f = await fixture(trigger);
  try {
    await f.launchOnce();
    expect(await f.client.launchDispatchEvidence!(f.registry.spawnReceipt(f.launch())!.conversationId,
      f.launch(), `spawn_message_${f.launch()}`)).toMatchObject({ complete: true, messageSeen: false, nativeTurnSeen: false,
      sessionPresent: true, admissionProducerKind: "viewer-command" });
    const attempt = f.row().runs[0]!.attempts.at(-1)!;
    expect(f.row().state, f.row().stateDetail ?? "").toBe("running");
    expect(attempt.state).toBe("pending");
    expect(attempt.retiredLaunches).toMatchObject([{ launchId: f.launch(), error: expect.stringContaining(FAILURE) }]);
    expect(f.registry.conversation(f.registry.spawnReceipt(f.launch())!.conversationId)).toBeNull();
    expect(f.journal.operationResult(`spawn_message_${f.launch()}`)).toBeNull();
    const delay = Date.parse(attempt.controllerWait!.retryAfter) - Date.parse(f.h.ports.now());
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(30_000);
    await tickPipelines([], f.h.ports);
    expect(f.tries()).toBe(1);
    f.advance(delay);
    await tickPipelines([], f.h.ports);
    await tickPipelines([], f.h.ports);
    expect(f.tries()).toBe(2);
    expect(f.row()).toMatchObject({ state: "running", cursor: { state: "running" } });
    expect(f.row().runs[0]!.attempts).toHaveLength(trigger === "retry-stage" ? 2 : 1);
  } finally { await f.close(); }
});

test("the failure write recovers custody when the setup cleanup write times out", async () => {
  const f = await fixture("resume", "cleanup-write-refused");
  try {
    await f.launchOnce();
    const original = f.registry.spawnReceipt(f.launch())!;
    expect(original).toMatchObject({ state: "failed", admissionOwner: null,
      hostSetup: { cleanupConfirmed: true, startWithheld: [expect.any(Object)] } });
    expect(f.row().state, f.row().stateDetail ?? "").toBe("running");
    const attempt = f.row().runs[0]!.attempts.at(-1)!;
    expect(attempt.state).toBe("pending");
    expect(attempt.retiredLaunches).toMatchObject([{ launchId: f.launch(), error: expect.stringContaining(FAILURE) }]);
    const delay = Date.parse(attempt.controllerWait!.retryAfter) - Date.parse(f.h.ports.now());
    f.advance(delay);
    await tickPipelines([], f.h.ports);
    await tickPipelines([], f.h.ports);
    expect(f.tries()).toBe(2);
    expect(f.row().runs[0]!.attempts.at(-1)).toMatchObject({ state: "running", launchId: expect.any(String) });
  } finally { await f.close(); }
});

test("incomplete setup cleanup is persisted and custody releases only after its survivor exits", async () => {
  const f = await fixture("resume", "cleanup-incomplete");
  try {
    await f.launchOnce();
    const receipt = f.registry.spawnReceipt(f.launch())!;
    expect(receipt).toMatchObject({ state: "failed", hostSetup: { cleanupIncomplete: true } });
    expect(receipt.hostSetup?.cleanupConfirmed).toBeUndefined();
    expect(receipt.admissionOwner).not.toBeNull();
    const descendant = f.retainedDescendant();
    if (!descendant) throw new Error("the retained descendant was not captured");
    expect(receipt.hostSetup?.cleanupSurvivors).toContainEqual(descendant);
    expect(processIdentityStatus(descendant)).toBe("alive");
    expect(failedUnstagedLaunchSetup(receipt)).toBe(false);
    expect(await f.production.unpublishedLaunchRetrySafe!(f.launch())).toBe(false);
    await f.stopRetainedWaiter();
    await f.registry.reconcileFailedLaunchSetup(Date.now() + 1_000);
    expect(f.registry.spawnReceipt(f.launch())?.admissionOwner).not.toBeNull();
    expect(f.registry.spawnReceipt(f.launch())?.hostSetup?.cleanupConfirmed).toBeUndefined();
    if (descendant && processIdentityStatus(descendant) === "alive") {
      process.kill(descendant.pid, "SIGKILL");
      const deadline = Date.now() + 2_000;
      while (processIdentityStatus(descendant) !== "dead" && Date.now() < deadline) await Bun.sleep(10);
      expect(processIdentityStatus(descendant)).toBe("dead");
    }
    for (let pass = 0; pass < 64 && f.registry.spawnReceipt(f.launch())?.admissionOwner; pass++) {
      await f.registry.reconcileFailedLaunchSetup(Date.now() + 1_000);
    }
    const reconciled = f.registry.spawnReceipt(f.launch())!;
    expect(reconciled).toMatchObject({ admissionOwner: null, hostSetup: { cleanupConfirmed: true } });
    expect(reconciled.hostSetup?.cleanupIncomplete).toBeUndefined();
    expect(failedUnstagedLaunchSetup(reconciled)).toBe(true);
  } finally { await f.close(); }
});

test("an unverified process tree keeps the failed launch fenced", async () => {
  const f = await fixture("resume", "tree-unverified");
  try {
    await f.launchOnce();
    const receipt = f.registry.spawnReceipt(f.launch())!;
    expect(receipt).toMatchObject({ state: "failed", admissionOwner: expect.any(Object),
      hostSetup: { cleanupTreeUnverified: true } });
    expect(failedUnstagedLaunchSetup(receipt)).toBe(false);
    expect(await f.production.unpublishedLaunchRetrySafe!(f.launch())).toBe(false);
  } finally { await f.close(); }
});

test.each(["failure-write-refused", "both-writes-refused"] as const)("a %s replays the fenced settlement with retained setup evidence", async outcome => {
  const f = await fixture("resume", outcome);
  try {
    await f.launchOnce();
    const launchId = f.launch();
    expect(f.registry.spawnReceipt(launchId)).toMatchObject({ state: "failed", hostSetup: { cleanupConfirmed: true }, admissionOwner: null });
    expect(failedUnstagedLaunchSetup(f.registry.spawnReceipt(launchId)!)).toBe(true);
  } finally { await f.close(); }
});

test("a setup writer refusal with a journaled first message retains the original launch", async () => {
  const f = await fixture("resume", "first-message");
  try {
    await f.launchOnce();
    const launchId = f.launch();
    expect(f.journal.operationResult(`spawn_message_${launchId}`)?.receipt.status).toBe("uncertain");
    expect(f.row().state).toBe("needs_decision");
    expect(f.row().stateDetail).toContain("retry-stage with the original launch ID");
    f.advance(30_000);
    await tickPipelines([], f.h.ports);
    expect(f.tries()).toBe(1);
    expect(f.row().runs[0]!.attempts.at(-1)?.launchId).toBe(launchId);
    expect(f.registry.spawnReceipt(launchId)?.retryClaim).toBeUndefined();
  } finally { await f.close(); }
});

test("automatic setup retry retains a launch with native turn evidence", async () => {
  const f = await fixture("resume", "native-turn");
  try {
    await f.launchOnce();
    const launchId = f.launch();
    expect(f.row().state).toBe("needs_decision");
    expect(f.row().stateDetail).toContain("retry-stage with the original launch ID");
    expect(f.registry.spawnReceipt(launchId)?.retryClaim).toBeUndefined();
    f.advance(60_000);
    await tickPipelines([], f.h.ports);
    expect(f.tries()).toBe(1);
    expect(f.row().runs[0]!.attempts.at(-1)?.launchId).toBe(launchId);
  } finally { await f.close(); }
});

test("a retained native turn older than the recent journal window blocks setup retry", async () => {
  const f = await fixture("resume", "older-native-turn");
  try {
    await f.launchOnce();
    const launchId = f.launch();
    expect(f.row().state).toBe("needs_decision");
    expect(f.row().stateDetail).toContain("retry-stage with the original launch ID");
    expect(f.registry.spawnReceipt(launchId)?.retryClaim).toBeUndefined();
    f.advance(60_000);
    await tickPipelines([], f.h.ports);
    expect(f.tries()).toBe(1);
    expect(f.row().runs[0]!.attempts.at(-1)?.launchId).toBe(launchId);
  } finally { await f.close(); }
});

test("regression: completed turn followed by failure projection keeps the original launch", async () => {
  const f = await fixture("resume", "completed-turn-then-failure");
  try {
    await f.launchOnce();
    const launchId = f.launch();
    expect(await f.client.launchDispatchEvidence!(f.registry.spawnReceipt(launchId)!.conversationId,
      launchId, `spawn_message_${launchId}`)).toMatchObject({ complete: true, nativeTurnSeen: true });
    expect(f.row().state).toBe("needs_decision");
    expect(f.registry.spawnReceipt(launchId)?.retryClaim).toBeUndefined();
    expect(f.tries()).toBe(1);
  } finally { await f.close(); }
});

for (const outcome of ["status-running-then-failure", "status-running-then-failure-compacted"] as const) {
  test(`regression: a running session status followed by a failure projection keeps the original launch (${outcome})`, async () => {
    const f = await fixture("resume", outcome);
    try {
      await f.launchOnce();
      const launchId = f.launch();
      expect(await f.client.launchDispatchEvidence!(f.registry.spawnReceipt(launchId)!.conversationId,
        launchId, `spawn_message_${launchId}`)).toMatchObject({ nativeTurnSeen: true });
      f.advance(60_000);
      await tickPipelines([], f.h.ports);
      expect(f.row().state).toBe("needs_decision");
      expect(f.tries()).toBe(1);
      expect(f.row().runs[0]!.attempts.at(-1)?.launchId).toBe(launchId);
      expect(f.registry.spawnReceipt(launchId)?.retryClaim).toBeUndefined();
    } finally { await f.close(); }
  });
}

for (const seat of ["engine", "health"] as const) {
  test.skipIf(process.platform !== "linux")(`regression: a root already dead before cleanup capture leaves setup fenced (seat=${seat})`, async () => {
    const f = await followingStage({ seat, socket: true, probeDetached: true, exitBeforeCapture: true });
    try {
      const launchId = f.launch();
      const survivor = f.detached();
      expect(f.exitTriggered()).toBe(true);
      expect(processIdentityStatus(survivor!)).toBe("alive");
      await f.registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
      if (f.build().state === "pending") { f.advanceRetry(); await f.tick(); }
      const receipt = f.registry.spawnReceipt(launchId)!;
      expect(processIdentityStatus(survivor!)).toBe("alive");
      expect(f.launches).toHaveLength(1);
      expect(f.counts().sends).toBe(0);
      expect(receipt.hostSetup?.cleanupConfirmed).toBeUndefined();
      expect(receipt.hostSetup?.cleanupTreeUnverified).toBe(true);
      expect(receipt.admissionOwner).not.toBeNull();
      expect(failedUnstagedLaunchSetup(receipt)).toBe(false);
      const sdk = await connect(f, "build");
      try {
        for (const explicit of [false, true]) {
          expect((await sdk.retry(explicit, `dead-root-${seat}-${explicit}`)).isError).toBe(true);
        }
      } finally { await sdk.close(); }
      expect(f.launches).toHaveLength(1);
      expect(f.build().launchId).toBe(launchId);
    } finally { await f.close(); }
  }, 45_000);
}

test("regression: root exit during process-tree capture leaves setup fenced", async () => {
  const f = await followingStage({ seat: "engine", socket: true, probeDetached: true, exitDuringCapture: true });
  try {
    expect(f.exitTriggered()).toBe(true);
    const launchId = f.launch();
    const survivor = f.detached();
    expect(survivor?.startIdentity).toBeTruthy();
    expect(processIdentityStatus(survivor!)).toBe("alive");
    await f.registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
    if (f.build().state === "pending") { f.advanceRetry(); await f.tick(); }
    const receipt = f.registry.spawnReceipt(launchId)!;
    expect(processIdentityStatus(survivor!)).toBe("alive");
    expect(f.launches).toHaveLength(1);
    expect(f.counts().sends).toBe(0);
    expect(receipt.hostSetup?.cleanupConfirmed).toBeUndefined();
    expect(receipt.hostSetup?.cleanupTreeUnverified).toBe(true);
    expect(receipt.admissionOwner).not.toBeNull();
    expect(f.build().launchId).toBe(launchId);
    const sdk = await connect(f, "build");
    try {
      for (const explicit of [false, true]) {
        expect((await sdk.retry(explicit, `capture-race-${explicit}`)).isError).toBe(true);
      }
    } finally { await sdk.close(); }
    expect(f.launches).toHaveLength(1);
    expect(f.registry.spawnReceipt(launchId)?.admissionOwner).toEqual(receipt.admissionOwner);
  } finally { await f.close(); }
}, 30_000);

test("unrelated compacted journal history does not park a clean setup refusal", async () => {
  const f = await fixture("resume", "unrelated-volume");
  try {
    await f.launchOnce();
    expect(f.row().state, f.row().stateDetail ?? "").toBe("running");
    expect(f.row().runs[0]!.attempts.at(-1)?.retiredLaunches).toHaveLength(1);
    expect(f.tries()).toBe(1);
  } finally { await f.close(); }
});

test("a second setup writer refusal keeps the replacement and spends no further launch", async () => {
  const f = await fixture("resume", "second-refusal");
  try {
    await f.launchOnce();
    const first = f.launch();
    const attempt = f.row().runs[0]!.attempts.at(-1)!;
    expect(attempt.spawnWriterRetried).toBe(true);
    f.advance(Date.parse(attempt.controllerWait!.retryAfter) - Date.parse(f.h.ports.now()));
    await tickPipelines([], f.h.ports);
    await engineModule.drainStageActivations(f.h.ports);
    expect(f.tries()).toBe(2);
    expect(f.launch()).not.toBe(first);
    f.advance(30_000);
    await tickPipelines([], f.h.ports);
    expect(f.tries()).toBe(2);
    expect(f.row()).toMatchObject({ state: "needs_decision",
      stateDetail: expect.stringContaining("one automatic writer retry") });
    expect(f.registry.spawnReceipt(f.launch())?.retryClaim).toBeUndefined();
  } finally { await f.close(); }
});

async function connect(f: Pick<Awaited<ReturnType<typeof fixture>>, "h" | "row" | "launch">, stageId = "plan") {
  const { productionDomainDependencies, viewerMcpBindings, viewerMcpToolPolicy } = await import("@/lib/mcp/bindings");
  const { createMcpToolService, MemoryMcpReceiptStore } = await import("@/lib/mcp/server");
  const { setMcpHttpDependenciesForTests } = await import("@/lib/mcp/http");
  const { POST } = await import("@/app/api/mcp/route");
  let calls = 0;
  const dependencies = { ...productionDomainDependencies,
    callerAttribution: () => ({ kind: "manager" as const, conversationId: "conversation_seat", role: "orchestrator" }),
    patchPipeline: (...args: Parameters<typeof engineModule.patchPipeline>) => {
      calls++;
      return engineModule.patchPipeline(args[0], args[1], f.h.ports, args[3]);
    },
  };
  const service = createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies),
    new MemoryMcpReceiptStore(), viewerMcpToolPolicy(dependencies));
  const capability = "c".repeat(43);
  setMcpHttpDependenciesForTests({ service: async () => service,
    conversationForCapability: value => value === capability ? "conversation_seat" : null });
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => POST(new NextRequest(request)) });
  const client = new Client({ name: "spawn-custody", version: "1" });
  const close = async () => {
    try { await client.close(); }
    finally { listener.stop(true); setMcpHttpDependenciesForTests(null); }
  };
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", listener.url), {
      requestInit: { headers: { "x-llv-spawn-capability": capability } },
    }));
  } catch (error) { await close(); throw error; }
  return { calls: () => calls,
    retry: (explicit: boolean, requestId = "custody-retry") => client.callTool({ name: "pipeline_action", arguments: {
      pipelineId: f.row().id, action: "retry-stage", clientRequestId: requestId,
      ...(explicit ? { stageId, launchId: f.launch() } : {}),
    } }),
    close,
  };
}

async function interruptSetupOwner(f: Awaited<ReturnType<typeof fixture>>, receipt: SpawnReceipt, leaveSetupRunning: boolean) {
  const { launchId, admissionOwner } = receipt;
  expect(f.registry.releaseStartingStructuredSpawn(launchId, admissionOwner!).released).toBe(true);
  const owner = Bun.spawn([process.execPath, "-e", `
    const { AgentRegistry } = await import(process.argv[1]);
    const registry = new AgentRegistry(process.argv[2], undefined, undefined,
      { sqliteMode: "sqlite", sqliteFilename: process.argv[3] });
    if (!registry.claimStartingStructuredSpawn(process.argv[4]).claimed) process.exit(1);
    process.stdout.write("claimed");
    setInterval(() => {}, 1000);
  `, new URL("../agent/registry.ts", import.meta.url).href, path.join(f.storage.root, "registry.json"), f.storage.sqliteFilename, launchId],
  { stdout: "pipe", stderr: "inherit" });
  let helper: Bun.Subprocess | undefined;
  let handoff = false;
  try {
    const reader = owner.stdout.getReader();
    try { expect(new TextDecoder().decode((await reader.read()).value)).toBe("claimed"); }
    finally { reader.releaseLock(); }
    const identity = f.registry.spawnReceipt(launchId)!.admissionOwner!;
    expect(identity.pid).toBe(owner.pid);
    f.registry.beginStructuredHostSetup(launchId, identity, Date.parse(f.h.ports.now()));
    helper = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
    f.registry.recordStructuredHostSetupWaiter(launchId, identity, captureProcessIdentity(helper.pid));
    await f.holder.hold();
    try {
      expect(() => f.registry.recordStructuredHostSetup(launchId, identity)).toThrow(FAILURE);
      if (!leaveSetupRunning) helper.kill("SIGKILL");
      owner.kill("SIGKILL");
      await owner.exited;
      if (!leaveSetupRunning) {
        await helper.exited;
        expect(helper.signalCode).toBe("SIGKILL");
      }
    } finally { await f.holder.release(); }
    expect(owner.signalCode).toBe("SIGKILL");
    expect(processIdentityStatus(identity)).toBe("dead");
    handoff = leaveSetupRunning;
    return handoff ? helper : undefined;
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await owner.exited;
    if (helper && !handoff) {
      if (helper.exitCode === null && helper.signalCode === null) helper.kill("SIGKILL");
      await helper.exited;
    }
  }
}

test.each([
  ...[false, true].flatMap(explicit => ["absent", "uncertain", "journal-down", "owner-change",
    "pre-host-writer", "waiter-refused", "waiter-permitted", "waiter-unconfirmed", "native-turn", "compacted-prehost",
    "compacted-executing-setup"].map(delivery => ({ explicit, delivery, cut: "setup" }))),
  { explicit: true, delivery: "absent", cut: "before-admission" },
  { explicit: true, delivery: "absent", cut: "killed-setup" },
  { explicit: true, delivery: "uncertain", cut: "before-admission" },
  { explicit: true, delivery: "uncertain", cut: "killed-setup" },
  { explicit: true, delivery: "cleanup-unproven", cut: "killed-setup" },
  { explicit: true, delivery: "compacted", cut: "before-admission" },
  { explicit: true, delivery: "native-session", cut: "killed-setup" },
  { explicit: true, delivery: "pending-reservation", cut: "before-admission" },
  { explicit: false, delivery: "unbound-reservation", cut: "before-admission" },
  { explicit: true, delivery: "killed-owner", cut: "killed-setup" },
  { explicit: true, delivery: "killed-owner-starting", cut: "killed-setup" },
  { explicit: true, delivery: "retirement-interrupted", cut: "killed-setup" },
  { explicit: true, delivery: "release-interrupted", cut: "killed-setup" },
  { explicit: true, delivery: "live-setup-process", cut: "killed-setup" },
  { explicit: true, delivery: "setup-owner-change", cut: "killed-setup" },
  { explicit: true, delivery: "different-journal-failure", cut: "killed-setup" },
  { explicit: true, delivery: "waiter-permitted", cut: "killed-setup" },
  { explicit: true, delivery: "legacy-waiter", cut: "killed-setup" },
  { explicit: true, delivery: "late-first-message", cut: "killed-setup" },
  // The runtime journal keeps a bounded tail. A launch killed during setup
  // must stay retryable after its launch operation ages out, while any
  // retained session, turn or first-message evidence still refuses.
  { explicit: true, delivery: "compacted", cut: "killed-setup" },
  { explicit: false, delivery: "compacted", cut: "killed-setup" },
  { explicit: true, delivery: "killed-owner-compacted", cut: "killed-setup" },
  { explicit: true, delivery: "killed-owner-compacted-turn", cut: "killed-setup" },
  { explicit: true, delivery: "killed-owner-compacted-message", cut: "killed-setup" },
  // One busy writer refused the setup record and then the launch's failure, so
  // the receipt still says "starting" under the Viewer that is retrying it.
  { explicit: true, delivery: "writer-cut", cut: "setup" },
  { explicit: false, delivery: "writer-cut-after-refusal", cut: "setup" },
  { explicit: true, delivery: "writer-cut-failed", cut: "setup" },
  { explicit: true, delivery: "writer-cut-compaction-race", cut: "setup" },
  { explicit: true, delivery: "writer-cut-compaction-lost", cut: "setup" },
  { explicit: true, delivery: "writer-cut-dispatch", cut: "setup" },
  { explicit: true, delivery: "writer-cut-late-permit", cut: "setup" },
  { explicit: true, delivery: "writer-cut-live-waiter", cut: "setup" },
])
("MCP retry-stage reconciles a stuck replacement: %j", async ({ explicit, delivery, cut }) => {
  const writerCut = delivery.startsWith("writer-cut");
  const f = await fixture("resume", undefined, writerCut);
  let sdk: Awaited<ReturnType<typeof connect>> | undefined;
  let liveSetup: Bun.Subprocess | undefined;
  let setupCleanupProof: ReturnType<typeof captureStructuredSetupCleanupTree> | undefined;
  try {
    // Preserve the old controller's exact park, before automatic retirement.
    f.h.ports.unpublishedLaunchRetrySafe = async () => false;
    if (delivery.startsWith("writer-cut-compaction")) {
      f.journal.append({ scope: { type: "operation", id: "compaction-prefix" }, kind: "fixture-marker", payload: {} });
    }
    await f.launchOnce();
    const lane = f.row();
    const first = lane.runs[0]!.attempts[0]!;
    const attempt = structuredClone(first);
    Object.assign(first, { state: "failed", completedAt: NOW });
    Object.assign(attempt, { n: 2, state: "needs_decision", completedAt: null, error: FAILURE,
      restartContext: { previousAttempt: 1, transcriptPath: null },
      accounting: { ...attempt.accounting, repeatReason: "unknown" } });
    // The original reservation must belong to this second attempt, as in the incident.
    const receipt = f.registry.spawnReceipt(f.launch())!;
    const key = `pipeline_${lane.id}_plan_2`;
    // Reserve through the real writer with the replacement's original request key.
    const replacement = beginLegacySpawnFixture(f.registry, { engine: "codex", cwd: lane.worktreeDir!,
      transport: "structured", clientAttemptId: key,
      memberships: [{ kind: "pipeline", containerId: lane.id, stageId: "plan", slot: "plan:2",
        round: 2, role: "architect", stageOrder: 0, parentConversationId: null }] });
    const active = replacement.receipt;
    const interruptedRetirement = delivery === "retirement-interrupted" || delivery === "release-interrupted";
    const interruptedOwner = interruptedRetirement
      || ["killed-owner", "killed-owner-starting", "killed-owner-compacted", "killed-owner-compacted-turn",
        "killed-owner-compacted-message", "legacy-waiter", "live-setup-process", "setup-owner-change"].includes(delivery);
    const ownerIdentity = active.admissionOwner!;
    const preHost = ["pre-host-writer", "compacted-prehost", "native-turn"].includes(delivery);
    const failure = cut === "before-admission" ? `structured spawn interrupted before runtime admission: ${active.launchId}`
      : cut === "killed-setup" ? KILLED_SETUP : preHost ? EARLY_FAILURE : FAILURE;
    if (cut !== "before-admission") {
      f.journal.executeOperation({ kind: "spawn", operationId: active.launchId, idempotencyKey: active.launchId,
        conversationId: active.conversationId, engine: "codex", cwd: lane.worktreeDir!, prompt: "Review" });
      if (interruptedOwner) {
        liveSetup = await interruptSetupOwner(f, active, delivery === "live-setup-process");
        if (delivery === "legacy-waiter") f.registry.agentStateWrite(file => {
          file.receipts[active.launchId]!.hostSetup!.phase = "executing";
        });
      } else if (!preHost) {
        f.registry.beginStructuredHostSetup(active.launchId, ownerIdentity, Date.parse(f.h.ports.now()));
      }
      if (cut === "killed-setup" && !interruptedOwner || delivery.startsWith("waiter-")) {
        // Only the waiter is recorded, even when the engine was permitted.
        const helper = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
        try {
          f.registry.recordStructuredHostSetupWaiter(active.launchId, ownerIdentity, captureProcessIdentity(helper.pid));
          if (delivery === "waiter-permitted") f.registry.recordStructuredHostSetup(active.launchId, ownerIdentity);
        }
        finally { helper.kill("SIGKILL"); await helper.exited; }
        expect(helper.signalCode).toBe("SIGKILL");
      }
      if (delivery === "compacted-executing-setup") {
        const waiter = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
        const engine = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
        try {
          const roots = [captureProcessIdentity(waiter.pid), captureProcessIdentity(engine.pid)];
          f.registry.recordStructuredHostSetupWaiter(active.launchId, ownerIdentity, roots[0]!);
          f.registry.recordStructuredHostSetup(active.launchId, ownerIdentity, roots[1]!);
          // Older releases persisted both identities before recording the exec bit.
          f.registry.agentStateWrite(file => { delete file.receipts[active.launchId]!.hostSetup!.execProcessRecorded; });
          // The owner snapshots both live roots before its own stop: positive proof.
          setupCleanupProof = captureStructuredSetupCleanupTree(roots);
          expect(setupCleanupProof.cleanupCovered).toEqual(roots);
        } finally {
          waiter.kill("SIGKILL");
          engine.kill("SIGKILL");
          await Promise.all([waiter.exited, engine.exited]);
        }
      }
      if (delivery === "writer-cut-live-waiter") {
        liveSetup = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
        f.registry.recordStructuredHostSetupWaiter(active.launchId, ownerIdentity, captureProcessIdentity(liveSetup.pid));
      }
      if (writerCut) await f.holder.hold();
      try {
        if (writerCut) expect(() => f.registry.recordStructuredHostSetup(active.launchId, ownerIdentity)).toThrow(FAILURE);
        f.journal.transitionOperation(active.launchId, "failed", {
          reason: delivery === "different-journal-failure" ? "native session setup failed" : failure,
        });
        if (writerCut) expect(await f.registry.failStructuredSpawnOffLoop(active.launchId, failure)).toMatchObject({ claimed: false,
          receipt: { state: "starting", hostSetup: { phase: "preparing" } } });
      } finally { if (writerCut) await f.holder.release(); }
      if (!preHost && !writerCut && !["cleanup-unproven", "waiter-unconfirmed"].includes(delivery) && !interruptedOwner) {
        expect(f.registry.confirmStructuredHostSetupCleanup(active.launchId, ownerIdentity, setupCleanupProof))
          .toBe(delivery !== "waiter-permitted");
      }
    }
    const starting = interruptedRetirement || writerCut && delivery !== "writer-cut-failed" || ["pending-reservation", "unbound-reservation", "killed-owner-starting"].includes(delivery);
    if (!starting) await f.registry.failStructuredSpawnOffLoop(active.launchId, failure);
    if (!interruptedOwner && !writerCut && delivery !== "cleanup-unproven") f.registry.releaseStructuredSpawnAdmissionOwner(active.launchId, ownerIdentity);
    Object.assign(attempt, { launchId: active.launchId, conversationId: active.conversationId, spawnCalls: 1, error: failure });
    if (writerCut) attempt.error = delivery === "writer-cut-after-refusal"
      ? "stage launch recovery cannot prove no dispatch began: a reserved receipt is not recorded on the attempt as safely retired"
      : `${failure}; original launch and first-message journal evidence do not prove a safe replacement; use retry-stage with the original launch ID after registry and journal reads recover`;
    if (delivery === "unbound-reservation") Object.assign(attempt, { launchId: null, conversationId: null });
    lane.runs[0]!.attempts.push(attempt);
    delete lane.stages[0]!.effort; // Taken from the role table, not named.
    lane.state = "needs_decision"; lane.stateDetail = writerCut ? attempt.error : failure; lane.cursor!.state = "spawning";
    savePipelines([lane]);
    expect(f.registry.conversation(active.conversationId)).toBeNull();
    expect(f.registry.spawnReceipt(active.launchId)).toMatchObject({ key: null, artifactPath: null });
    if (cut === "before-admission") {
      expect(f.journal.operationResult(active.launchId)).toBeNull();
      expect(f.journal.readSession({ conversationId: active.conversationId })).toBeNull();
    }
    expect(receipt.state).toBe("failed");
    const compactedKilledSetup = cut === "killed-setup" && delivery.includes("compacted");
    if (delivery === "compacted" || delivery === "compacted-executing-setup" || compactedKilledSetup) {
      for (let n = 0; n < 4; n++) f.journal.append({ scope: { type: "operation", id: "compaction-fixture" },
        kind: "fixture-marker", payload: { n } });
      f.journal.compact(1, 0);
      expect(f.journal.snapshot().retentionFloorSeq).toBeGreaterThan(0);
      expect(f.journal.operationResult(active.launchId)).toBeNull();
    }
    if (delivery === "killed-owner-compacted-turn") {
      f.journal.append({ scope: { type: "session", id: active.conversationId }, kind: "turn-started",
        payload: { conversationId: active.conversationId, turnId: "retained-turn" } });
    }
    if (["uncertain", "killed-owner-compacted-message", "writer-cut-dispatch"].includes(delivery)) {
      retainFirstMessage(f.journal, active.launchId, active.conversationId, "Review");
      expect(f.journal.operationResult(`spawn_message_${active.launchId}`)?.receipt.status).toBe("uncertain");
    }
    if (delivery === "compacted-prehost") f.client.operationStatus = async () => null;
    if (delivery === "native-turn") {
      f.journal.append({ scope: { type: "session", id: active.conversationId }, kind: "turn-started",
        payload: { conversationId: active.conversationId, turnId: "retained-turn" } });
      f.journal.append({ scope: { type: "session", id: active.conversationId }, kind: "turn-ended",
        payload: { conversationId: active.conversationId, turnId: "retained-turn" } });
    }

    if (delivery === "native-session") {
      f.journal.append({ scope: { type: "session", id: active.conversationId }, kind: "session-status", payload: {
        conversationId: active.conversationId, sessionKey: { engine: "codex", sessionId: "uncertain-stage" },
        hostKind: "codex-app-server", host: "hosted", turn: "idle", provenance: "structured",
        capabilities: { steer: true, structuredAttention: true },
      } });
    }
    if (delivery === "owner-change" || delivery === "setup-owner-change") {
      const evidence = f.client.launchDispatchEvidence;
      f.client.launchDispatchEvidence = async (...args) => {
        const replay = await evidence!(...args);
        f.registry.claimFailedSpawnForRetry(active.launchId, "replacement-owner");
        return replay;
      };
    }
    if (delivery === "late-first-message") {
      const evidence = f.client.launchDispatchEvidence;
      f.client.launchDispatchEvidence = async (...args) => {
        const replay = await evidence!(...args);
        retainFirstMessage(f.journal, active.launchId, active.conversationId, "Review");
        return replay;
      };
    }
    if (delivery === "writer-cut-late-permit") {
      const events = f.client.events;
      f.client.events = async (...args) => {
        const replay = await events(...args);
        f.registry.recordStructuredHostSetup(active.launchId, ownerIdentity);
        return replay;
      };
    }
    if (delivery.startsWith("writer-cut-compaction")) {
      const events = f.client.events;
      let compactions = 0;
      f.client.events = async (...args) => {
        if (compactions++ === 0) {
          const { snapshotSeq, retentionFloorSeq } = f.journal.snapshot();
          const admission = f.journal.replay(retentionFloorSeq).events.find(event => event.scope.type === "operation"
            && event.scope.id === active.launchId && event.producer.kind === "viewer-command")!;
          const floor = delivery === "writer-cut-compaction-lost" ? admission.seq : retentionFloorSeq + 1;
          f.journal.compact(snapshotSeq - floor);
          expect(f.journal.snapshot().retentionFloorSeq).toBe(floor);
        }
        return events(...args);
      };
    }
    const production = defaultPipelinePorts({ spawnRecoveryClient: () => delivery === "journal-down" ? null : f.client });
    f.h.ports.spawnReceipt = production.spawnReceipt;
    f.h.ports.failStoppedStageLaunch = production.failStoppedStageLaunch;
    f.h.ports.unpublishedLaunchRetrySafe = production.unpublishedLaunchRetrySafe;
    // The SDK uses the current launch, including its explicit receipt selector.
    expect(f.h.ports.spawnReceipt(active.launchId)).toMatchObject(starting
      ? { state: "starting", error: null } : { state: "failed", error: failure });
    if (cut === "killed-setup" && delivery === "waiter-permitted") {
      expect(f.registry.spawnReceipt(active.launchId)?.hostSetup?.execPermitGranted).toBe(true);
    }
    if (!["uncertain", "killed-owner-compacted-message", "writer-cut-dispatch"].includes(delivery)) {
      expect(f.journal.operationResult(`spawn_message_${active.launchId}`)).toBeNull();
    }
    if (["waiter-permitted", "waiter-unconfirmed"].includes(delivery)) {
      expect(await f.h.ports.unpublishedLaunchRetrySafe!(active.launchId)).toBe(false);
    }
    const current = { ...f, launch: () => active.launchId };
    sdk = await connect(current);
    if (interruptedRetirement) {
      const checkpoint = delivery === "retirement-interrupted"
        ? spyOn(f.registry, "confirmStructuredHostSetupCleanup").mockImplementationOnce(() => { throw new Error("fixture interruption before setup cleanup"); })
        : spyOn(f.registry, "releaseStructuredSpawnAdmissionOwner").mockImplementationOnce(() => { throw new Error("fixture interruption before owner release"); });
      try {
        expect((await sdk.retry(explicit)).isError).toBe(true);
        expect(f.registry.spawnReceipt(active.launchId)).toMatchObject({
          state: "failed", error: failure, hostSetup: { phase: "preparing" },
        });
        expect(f.registry.spawnReceipt(active.launchId)?.hostSetup?.cleanupConfirmed)
          .toBe(delivery === "release-interrupted" ? true : undefined);
        expect(f.registry.spawnReceipt(active.launchId)?.admissionOwner).not.toBeNull();
        expect(f.row().runs[0]!.attempts).toHaveLength(2);
        expect(f.tries()).toBe(1);
      } finally { checkpoint.mockRestore(); }
    }
    const requestId = interruptedRetirement ? "retirement-resume" : "custody-retry";
    const retryCalls = interruptedRetirement ? 2 : 1;
    const answer = await sdk.retry(explicit, requestId);
    expect(sdk.calls()).toBe(retryCalls);
    if (interruptedRetirement || ["absent", "pending-reservation", "unbound-reservation", "killed-owner", "killed-owner-starting",
      "killed-owner-compacted", "pre-host-writer", "compacted-prehost", "compacted-executing-setup", "waiter-refused",
      "writer-cut", "writer-cut-after-refusal", "writer-cut-failed", "writer-cut-compaction-race"].includes(delivery)
      || cut === "killed-setup" && delivery === "compacted") {
      expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
      expect(f.row().cursor!.state).toBe("pending");
      expect(f.row().runs[0]!.attempts[1]).toMatchObject({ n: 2, state: "failed", launchId: active.launchId });
      if (cut !== "setup") expect(f.row().runs[0]!.attempts.at(-1)).toMatchObject({ n: 3, state: "pending", launchId: null });
      expect(f.registry.spawnReceipt(active.launchId)?.retryClaim?.claimId).toBe(`${lane.id}:plan:${active.launchId}`);
      if (interruptedOwner || writerCut) expect(f.registry.spawnReceipt(active.launchId)).toMatchObject({
        state: "failed", admissionOwner: null, hostSetup: { cleanupConfirmed: true },
      });
      // The setup that lost its writer can no longer start an engine.
      if (writerCut) expect(() => f.registry.recordStructuredHostSetup(active.launchId, ownerIdentity)).toThrow();
      expect((await sdk.retry(explicit, requestId)).isError).not.toBe(true);
      expect(sdk.calls()).toBe(retryCalls);
      if (explicit && cut !== "setup") {
        expect((await sdk.retry(true, "custody-stale-launch")).isError).toBe(true);
        expect(f.row().runs[0]!.attempts).toHaveLength(3);
      }
      /* Nothing of the cut launch ran, so its retry is a fresh start: it reads the role table. */
      const planned = f.h.ports.roleLookup!;
      f.h.ports.roleLookup = (...args) => ({ ...planned(...args)!, effort: "low" });
      await tickPipelines([], f.h.ports);
      await tickPipelines([], f.h.ports);
      expect(f.row().runs[0]!.attempts.at(-1)).toMatchObject({ n: 3, state: "running", effectiveRole: { effort: "low" } });
      expect(f.tries()).toBe(2);
    } else {
      expect(answer.isError).toBe(true);
      expect(f.row().cursor!.state).toBe("spawning");
      expect(f.row().runs[0]!.attempts.at(-1)).toMatchObject({ launchId: active.launchId, verdict: null });
      if (delivery === "owner-change" || delivery === "setup-owner-change") {
        expect(f.registry.spawnReceipt(active.launchId)?.retryClaim?.claimId).toBe("replacement-owner");
      } else expect(f.registry.spawnReceipt(active.launchId)?.retryClaim).toBeUndefined();
      expect(f.tries()).toBe(1);
      if (delivery === "waiter-permitted") {
        if (cut === "killed-setup") expect(JSON.stringify(answer)).toContain("admission owner");
        expect(f.registry.spawnReceipt(active.launchId)?.hostSetup?.cleanupConfirmed).toBeUndefined();
        expect(f.registry.spawnReceipt(active.launchId)?.admissionOwner).toEqual(ownerIdentity);
      }
      if (writerCut) expect(f.registry.spawnReceipt(active.launchId)?.state).toBe("starting");
      if (delivery === "writer-cut-dispatch" || delivery === "writer-cut-compaction-lost") expect(JSON.stringify(answer)).toContain("never started");
      if (delivery === "writer-cut-late-permit") expect(f.registry.spawnReceipt(active.launchId)?.hostSetup?.execPermitGranted).toBe(true);
      if (delivery === "writer-cut-live-waiter") expect(JSON.stringify(answer)).toContain("native setup process cleanup is unconfirmed");
      if (delivery === "legacy-waiter") {
        expect(JSON.stringify(answer)).toContain("native setup process cleanup is unconfirmed");
        expect(f.registry.spawnReceipt(active.launchId)?.hostSetup?.cleanupConfirmed).toBeUndefined();
        expect(f.registry.spawnReceipt(active.launchId)?.admissionOwner).not.toBeNull();
      }
      if (delivery === "cleanup-unproven") expect(JSON.stringify(answer)).toContain("admission owner");
      if (delivery === "live-setup-process") {
        expect(JSON.stringify(answer)).toContain("native setup process cleanup is unconfirmed");
        expect(f.registry.spawnReceipt(active.launchId)?.hostSetup?.cleanupConfirmed).toBeUndefined();
        liveSetup!.kill("SIGKILL");
        await liveSetup!.exited;
        expect((await sdk.retry(explicit, "setup-process-exited")).isError).not.toBe(true);
        expect(f.row().runs[0]!.attempts.at(-1)).toMatchObject({ n: 3, state: "pending", launchId: null });
      }
      if (delivery === "different-journal-failure") expect(JSON.stringify(answer)).toContain("first-message journal");
      if (delivery === "killed-owner-compacted-turn" || delivery === "killed-owner-compacted-message") {
        expect(JSON.stringify(answer)).toContain("never started");
        expect(f.registry.spawnReceipt(active.launchId)?.admissionOwner).not.toBeNull();
      }
      if (delivery === "late-first-message") {
        expect(f.journal.operationResult(`spawn_message_${active.launchId}`)?.receipt.status).toBe("uncertain");
        expect(JSON.stringify(answer)).toContain("first-message journal");
      }
      if (delivery === "journal-down") {
        const restored = defaultPipelinePorts({ spawnRecoveryClient: () => f.client });
        f.h.ports.spawnReceipt = restored.spawnReceipt;
        f.h.ports.unpublishedLaunchRetrySafe = restored.unpublishedLaunchRetrySafe;
        expect((await sdk.retry(explicit, "custody-restored")).isError).not.toBe(true);
        expect(sdk.calls()).toBe(2);
        expect(f.row().cursor!.state).toBe("pending");
      }
    }
  } finally {
    if (liveSetup) {
      if (liveSetup.exitCode === null && liveSetup.signalCode === null) liveSetup.kill("SIGKILL");
      await liveSetup.exited;
    }
    await sdk?.close(); await f.close();
  }
});

type CustodySeat = "waiter" | "gate" | "engine" | "health";

async function followingStage({
  seat = "health", socket = false, refusals = 1, evidence, probeDetached = false, exitDuringCapture = false, exitBeforeCapture = false,
  exhaustSettlement = false,
}: {
  seat?: CustodySeat; socket?: boolean; refusals?: number; evidence?: "first-message" | "turn" | "live"; probeDetached?: boolean;
  exitDuringCapture?: boolean; exitBeforeCapture?: boolean; exhaustSettlement?: boolean;
} = {}) {
  const f = await fixture("following-stage", undefined, exhaustSettlement);
  const { registry, storage, h, journal, holder } = f;
  const { root, sqliteFilename } = storage;
  let processes: ReturnType<typeof captureProcessIdentity>[] = [];
  const closeHosts: Array<() => Promise<void>> = [];
  const launches: string[] = [];
  const delays: number[] = [];
  let writeRefusals = 0;
  let beforeWriterRelease: SpawnReceipt | null = null;
  let settlementObservationError: unknown;
  const fail = registry.failStructuredSpawnOffLoop.bind(registry);
  const failureWrites = exhaustSettlement ? spyOn(registry, "failStructuredSpawnOffLoop").mockImplementation(async (...args) => {
    const result = await fail(...args);
    if (writer && args[0] === launches[0]) {
      expect(result.claimed).toBe(false);
      writeRefusals++;
      // Drive the foreground deadline with six real SQLite refusals.
      setSystemTime(new Date(Date.parse(NOW) + writeRefusals * 5_000));
    }
    return result;
  }) : undefined;
  const detachedMarker = path.join(root, "detached-probe-pid");
  let detachedIdentity: ReturnType<typeof captureProcessIdentity> | undefined;
  // Make the engine root exit inside the Codex transport's own tree census, so
  // its detached descendant is reparented before the walk can name it.
  const exitMarker = path.join(root, "exit-during-capture");
  let engineAtRefusal: ReturnType<typeof captureProcessIdentity> | undefined;
  let exitTriggered = false;
  const census = procBackend.ppidMap.bind(procBackend);
  const censusSpy = exitDuringCapture ? spyOn(procBackend, "ppidMap").mockImplementation(() => {
    if (!exitTriggered && detachedIdentity && engineAtRefusal
      && new Error().stack?.includes("captureCodexSocketSetupCleanupEvidence")) {
      expect(processIdentityStatus(engineAtRefusal)).toBe("alive");
      expect(processIdentityStatus(detachedIdentity)).toBe("alive");
      fs.writeFileSync(exitMarker, "");
      const latch = new Int32Array(new SharedArrayBuffer(4));
      const deadline = performance.now() + 2_000;
      while (processIdentityStatus(engineAtRefusal) === "alive" && performance.now() < deadline) Atomics.wait(latch, 0, 0, 5);
      expect(processIdentityStatus(engineAtRefusal)).toBe("dead");
      expect(processIdentityStatus(detachedIdentity)).toBe("alive");
      exitTriggered = true;
    }
    return census();
  }) : undefined;
  // Make the engine root exit on its own, leaving its detached descendant,
  // before the launch owner's cleanup census can see the root alive.
  async function exitEngineNow(engine: ReturnType<typeof captureProcessIdentity>) {
    if (exitTriggered || !detachedIdentity) return;
    expect(processIdentityStatus(engine)).toBe("alive");
    fs.writeFileSync(exitMarker, "");
    const deadline = performance.now() + 2_000;
    while (processIdentityStatus(engine) === "alive" && performance.now() < deadline) await Bun.sleep(5);
    expect(processIdentityStatus(engine)).toBe("dead");
    expect(processIdentityStatus(detachedIdentity)).toBe("alive");
    exitTriggered = true;
  }
  async function observeDetached() {
    const deadline = performance.now() + 2_000;
    while (!fs.existsSync(detachedMarker) && performance.now() < deadline) await Bun.sleep(5);
    if (fs.existsSync(detachedMarker)) detachedIdentity ??= captureProcessIdentity(Number(fs.readFileSync(detachedMarker, "utf8")));
  }
  let starts = 0, sends = 0, waiterSeen = false;
  let writer: Database | undefined;
  function takeWriter() {
    writer = new Database(sqliteFilename);
    writer.exec("BEGIN IMMEDIATE");
  }
  function releaseWriter() {
    if (!writer) return;
    try { writer.exec("ROLLBACK"); } finally { writer.close(); writer = undefined; }
  }
  const contended = () => launches.length > 0 && launches.length <= refusals;
  const recordWaiter = registry.recordStructuredHostSetupWaiter.bind(registry);
  const waiters = spyOn(registry, "recordStructuredHostSetupWaiter").mockImplementation((id, owner, waiter) => {
    if (!waiterSeen) {
      waiterSeen = true;
      processes.push(waiter);
      if (contended() && seat === "waiter") takeWriter();
    }
    return recordWaiter(id, owner, waiter);
  });
  const record = registry.recordStructuredHostSetup.bind(registry);
  let hit = false;
  const permits = spyOn(registry, "recordStructuredHostSetup").mockImplementation((id, owner, native) => {
    if (!hit && contended() && waiterSeen && (seat === "gate" && !native || seat === "engine" && native)) {
      hit = true;
      if (native) {
        engineAtRefusal = native;
        const waiter = processes[0]!;
        // The base may lose the native handle at this refusal. Clean up the
        // fixture's exact identities after observing the receipt and retry.
        closeHosts.push(async () => {
          if (processIdentityStatus(native) === "alive") process.kill(native.pid, "SIGKILL");
          const deadline = performance.now() + 2_000;
          while ([waiter, native].some(identity => processIdentityStatus(identity) === "alive") && performance.now() < deadline) {
            await Bun.sleep(10);
          }
        });
      }
      takeWriter();
    }
    return record(id, owner, native);
  });
  const close = async () => {
    failureWrites?.mockRestore();
    censusSpy?.mockRestore();
    permits.mockRestore();
    waiters.mockRestore();
    releaseWriter();
    try {
      if (probeDetached) {
        if (!detachedIdentity && fs.existsSync(detachedMarker)) await observeDetached();
        if (detachedIdentity && processIdentityStatus(detachedIdentity) === "alive") {
          process.kill(detachedIdentity.pid, "SIGKILL");
          const deadline = performance.now() + 2_000;
          while (processIdentityStatus(detachedIdentity) === "alive" && performance.now() < deadline) await Bun.sleep(5);
        }
      }
      for (const stop of closeHosts.reverse()) await stop();
    }
    finally { await f.close(); }
  };
  h.ports.spawnAgent = async (input, reserved) => {
    if (input.membership.stageId === "plan") return f.spawn(input, reserved);
    const { receipt } = beginLegacySpawnFixture(registry, {
      engine: "claude", cwd: input.cwd, transport: "structured", clientAttemptId: input.clientAttemptId,
      accountId: "fixture", memberships: [input.membership],
    });
    await reserved({ launchId: receipt.launchId, conversationId: receipt.conversationId, accountId: "fixture" });
    launches.push(receipt.launchId);
    waiterSeen = hit = false;
    processes = [];
    let clock = Date.parse(h.ports.now());
    const client = {
      ...f.client, command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => journal.executeOperation(command),
      transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => journal.transitionOperation(...args),
      filesRevision: async () => journal.snapshot().filesRevision,
      append: async (event: Parameters<RuntimeHostClient["append"]>[0]) => journal.append(event),
    } as RuntimeHostClient;
    try {
      const result = await spawnStructuredConversation({
        engine: "claude", registry, receipt, client, prompt: input.prompt, setupCustodyRetryMs: 40,
        account: { engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env } },
        spec: { engine: "claude", command: "fixture", cwd: input.cwd, windowName: "Inspect fixture" },
      }, {
        now: () => clock,
        sleep: async delay => {
          if (probeDetached && contended()) await observeDetached();
          if (exitBeforeCapture && seat === "engine" && contended() && engineAtRefusal) await exitEngineNow(engineAtRefusal);
          delays.push(delay); clock += delay;
        },
        startHost: async () => {
          let retained: Awaited<ReturnType<typeof startRetainedCustodyProcess>>;
          try { retained = await startRetainedCustodyProcess({ socket, managedSocket: true, root, env: { ...process.env,
            ...(probeDetached && contended() ? { CUSTODY_DETACHED_MARKER: detachedMarker } : {}),
            ...((exitDuringCapture || exitBeforeCapture) && contended() ? { CUSTODY_EXIT_MARKER: exitMarker } : {}) },
            launchId: receipt.launchId, nativeProcesses: processes }); }
          catch (error) { if (!exhaustSettlement) releaseWriter(); throw error; }
          const identity = captureProcessIdentity(retained.child.pid!);
          processes.push(identity);
          closeHosts.push(retained.close);
          starts++;
          if (exitBeforeCapture && seat === "health" && contended()) { await observeDetached(); await exitEngineNow(identity); }
          if (contended() && seat === "health") await holder.hold();
          const artifact = claudeTranscriptPath(input.cwd, receipt.launchId, root);
          fs.mkdirSync(path.dirname(artifact), { recursive: true });
          fs.writeFileSync(artifact, JSON.stringify({ type: "user", message: { role: "user", content: "Fixture" } }) + "\n");
          return { engine: "claude", identity: { sessionId: receipt.launchId },
            health: async () => ({ status: "idle", pid: identity.pid, endpoint: "fixture:stdio", eventCursor: 0,
              processStartIdentity: identity.startIdentity, protocolVersion: "fixture", activeTurnRef: null,
              pendingAttention: [], activeFlags: [] }),
            release: async () => {
              await holder.release();
              // The fixture's own close asserts every recorded process exited;
              // the regression keeps a detached survivor alive on purpose.
              if (evidence !== "live" && !(exitBeforeCapture && exitTriggered)) await retained.close();
            }, onStateChange: () => () => {},
          } as unknown as SpawnedStructuredHost;
        },
        bindHost: async (store, key, host, claimOwner, claimEpoch) => {
          const state = await host.health();
          store.setStructuredHostClaimed(key, { kind: "claude-broker", endpoint: state.endpoint,
            process: captureProcessIdentity(state.pid!), eventCursor: 0, protocolVersion: "fixture",
            writerClaimEpoch: claimEpoch, activeTurnRef: null, pendingAttention: [], activeFlags: [] }, "idle", claimOwner, claimEpoch);
          return () => {};
        },
        publishHost: async () => async () => {},
        deliverFirst: async () => { sends++; },
      });
      const completed = registry.spawnReceipt(receipt.launchId)!;
      return { launchId: receipt.launchId, conversationId: receipt.conversationId, sessionId: completed.key?.sessionId ?? null,
        "transcript": result.path, paneId: null, accountId: "fixture" };
    } catch (error) {
      if (exhaustSettlement && contended()) {
        try {
          expect(String(error)).toContain(FAILURE);
          expect(writer?.inTransaction).toBe(true);
          expect(writeRefusals).toBe(6);
          beforeWriterRelease = registry.spawnReceipt(receipt.launchId);
          expect(beforeWriterRelease).toMatchObject({ state: "starting", admissionOwner: receipt.admissionOwner,
            hostSetup: { processes: [] } });
          expect(beforeWriterRelease!.hostSetup?.cleanupConfirmed).toBeUndefined();
          expect(beforeWriterRelease!.hostSetup?.startWithheld).toBeUndefined();
          expect(processes).toHaveLength(1);
          expect(processIdentityStatus(processes[0]!)).toBe("dead");
        } catch (observationError) {
          settlementObservationError = observationError;
        } finally {
          releaseWriter();
          setSystemTime(new Date(NOW));
        }
      }
      if (evidence === "first-message") retainFirstMessage(journal, receipt.launchId, receipt.conversationId, input.prompt);
      if (evidence === "turn") journal.append({ scope: { type: "session", id: receipt.conversationId }, kind: "turn-started",
        payload: { conversationId: receipt.conversationId, turnId: "fixture-turn" } });
      throw error;
    } finally {
      // Match the production adapter's projection invalidation on success and failure.
      h.ports.spawnReceipt = defaultPipelinePorts({ spawnRecoveryClient: () => f.client }).spawnReceipt;
    }
  };
  const tick = async () => { await tickPipelines([], h.ports); await engineModule.drainStageActivations(h.ports); };
  const build = () => f.row().runs.find(run => run.stageId === "build")!.attempts.at(-1)!;
  try {
    await tick();
    const plan = f.row().runs.find(run => run.stageId === "plan")!.attempts.at(-1)!;
    expect(plan.state).toBe("running");
    h.setPaneAlive(false);
    h.setConversationActive(false);
    expect(await engineModule.reportStageCompletion({ verdict: "pass" },
      { kind: "agent", conversationId: plan.conversationId!, role: "architect" }, h.ports))
      .toMatchObject({ report: { verdict: { status: "pass" } } });
    await tickPipelines([finishReported(h, plan.agentPath!, "pass", "Plan ready")], h.ports);
    for (let n = 0; n < 4 && launches.length === 0; n++) await tick();
    expect(f.row().runs[0]!.attempts[0]!.state, JSON.stringify({ detail: f.row().stateDetail, cursor: f.row().cursor })).toBe("passed");
    expect(launches).toHaveLength(1);
    if (settlementObservationError) throw settlementObservationError;
    return { ...f, close, tick, build, delays, launches, launch: () => launches.at(-1)!, detached: () => detachedIdentity, exitTriggered: () => exitTriggered,
      beforeWriterRelease: () => beforeWriterRelease!, refusedWaiter: () => processes[0]!,
      counts: () => ({ starts, sends }), advanceRetry: () => {
        const retryAfter = build().controllerWait?.retryAfter;
        expect(retryAfter, f.row().stateDetail ?? "").toBeDefined();
        f.advance(Date.parse(retryAfter!) - Date.parse(h.ports.now()));
      },
    };
  } catch (error) { await close(); throw error; }
}

async function recoverExhaustedSettlement(f: Awaited<ReturnType<typeof followingStage>>) {
  const recovery = Bun.spawn([process.execPath, "-e", `
    const { AgentRegistry } = await import(process.argv[1]);
    const { RuntimeJournal } = await import(process.argv[2]);
    const { terminalizeStaleStructuredSpawns } = await import(process.argv[3]);
    const [registryPath, sqliteFilename, journalPath, now] = process.argv.slice(4);
    const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "sqlite", sqliteFilename });
    const journal = new RuntimeJournal(journalPath, { structuredHosts: true, now: () => Number(now) });
    try {
      await terminalizeStaleStructuredSpawns(registry, {
        operationStatus: async id => journal.operationResult(id),
        readSession: async identity => journal.readSession(identity),
        snapshot: async () => journal.snapshot(),
      }, { now: () => Number(now), repairFailures: false });
    } finally { journal.close(); registry.close(); }
  `, new URL("../agent/registry.ts", import.meta.url).href, new URL("../../runtime-host/journal.ts", import.meta.url).href,
  new URL("../runtime/structuredSpawn.ts", import.meta.url).href, f.registry.filename, f.storage.sqliteFilename,
  path.join(f.storage.root, "runtime.sqlite"), String(Date.parse(NOW) + 600_000)], { stdout: "ignore", stderr: "pipe" });
  const stderr = await new Response(recovery.stderr).text();
  expect(await recovery.exited, stderr).toBe(0);
  return f.registry.spawnReceipt(f.launch());
}

for (const explicit of [false, true]) {
  test(`foreground settlement exhaustion recovers before retry-stage (explicit=${explicit})`, async () => {
    const f = await followingStage({ seat: "waiter", exhaustSettlement: true });
    try {
      const original = f.beforeWriterRelease();
      expect(f.counts()).toEqual({ starts: 0, sends: 0 });
      expect(await recoverExhaustedSettlement(f)).toMatchObject({
        launchId: original.launchId, state: "failed", error: expect.stringContaining(FAILURE), admissionOwner: null,
        hostSetup: { cleanupConfirmed: true, processes: [f.refusedWaiter()], startWithheld: [f.refusedWaiter()] },
      });
      expect(f.journal.operationResult(`spawn_message_${original.launchId}`)).toBeNull();
      const sdk = await connect({ ...f, launch: () => original.launchId }, "build");
      try {
        const answer = await sdk.retry(explicit);
        expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
        await f.tick();
        expect(f.launches).toHaveLength(2);
        expect(f.registry.spawnReceipt(f.launch())?.state).toBe("completed");
        expect(f.counts()).toEqual({ starts: 1, sends: 1 });
        expect((await sdk.retry(explicit)).isError).not.toBe(true);
        expect(sdk.calls()).toBe(1);
        await f.tick();
        expect(f.launches).toHaveLength(2);
        expect(f.counts()).toEqual({ starts: 1, sends: 1 });
      } finally { await sdk.close(); }
    } finally { await f.close(); }
  }, 30_000);
}

for (const authority of ["foreign", "revoked"] as const) {
  test(`foreground settlement exhaustion cannot confirm cleanup with ${authority} authority`, async () => {
    const f = await followingStage({ seat: "waiter", exhaustSettlement: true });
    try {
      const original = f.beforeWriterRelease();
      const owner = authority === "foreign" ? { ...original.admissionOwner!, startIdentity: "different-start" } : null;
      f.registry.agentStateWrite(file => { file.receipts[original.launchId]!.admissionOwner = owner; });
      const after = await recoverExhaustedSettlement(f);
      expect(after?.admissionOwner).toEqual(owner);
      expect(after?.hostSetup).toEqual(original.hostSetup);
      expect(f.launches).toHaveLength(1);
      expect(f.counts()).toEqual({ starts: 0, sends: 0 });
    } finally { await f.close(); }
  }, 30_000);
}

for (const socket of [false, true]) {
  for (const seat of ["waiter", "gate", "engine", "health"] as const) {
    test.skipIf(socket && process.platform !== "linux")(`stage custody failure after settlement retries at ${seat} (socket=${socket})`, async () => {
      const f = await followingStage({ seat, socket });
      try {
        const original = f.registry.spawnReceipt(f.launch())!;
        expect(original).toMatchObject({ state: "failed", error: expect.stringContaining(FAILURE), key: null,
          admissionOwner: null, hostSetup: { cleanupConfirmed: true } });
        const setup = original.hostSetup!;
        expect(setup.processes.map(process => processIdentityStatus(process)))
          .toEqual(seat === "waiter" || seat === "gate" ? ["dead"] : ["dead", "dead"]);
        if (seat === "waiter" || seat === "gate") expect(setup).toMatchObject({ startWithheld: setup.processes });
        else expect(setup.execProcessRecorded).toBe(true);
        expect(f.registry.conversation(original.conversationId)).toBeNull();
        expect(f.journal.operationResult(`spawn_message_${original.launchId}`)).toBeNull();
        expect(f.delays).toEqual([25, 15]);
        expect(f.build()).toMatchObject({ state: "pending", spawnWriterRetried: true,
          retiredLaunches: [{ launchId: original.launchId }] });
        f.advanceRetry();
        await f.tick();
        expect(f.launches).toHaveLength(2);
        expect(f.build()).toMatchObject({ n: 1, state: "running" });
        expect(f.registry.spawnReceipt(f.launch())?.state).toBe("completed");
        expect(f.counts()).toEqual({ starts: seat === "health" ? 2 : 1, sends: 1 });
      } finally { await f.close(); }
    }, 30_000);
  }
}

for (const [explicit, compacted] of [[false, false], [true, false], [true, true]] as const) {
  test(`retry-stage starts a fresh custody attempt (explicit=${explicit}, compacted=${compacted})`, async () => {
    const f = await followingStage({ refusals: 2 });
    try {
      f.advanceRetry();
      await f.tick();
      expect(f.launches).toHaveLength(2);
      expect(f.row()).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("one automatic writer retry") });
      const original = f.launch();
      if (compacted) {
        for (let n = 0; n < 4_097; n++) f.journal.append({ scope: { type: "operation", id: "fixture-compaction" },
          kind: "fixture-marker", payload: { n } });
        f.journal.compact(1, 0);
        expect(f.journal.operationResult(original)).toBeNull();
      }
      const sdk = await connect(f, "build");
      try {
        const answer = await sdk.retry(explicit);
        expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
        expect(f.build()).toMatchObject({ n: 2, state: "pending", launchId: null });
        await f.tick();
        expect(f.launches).toHaveLength(3);
        expect(f.build()).toMatchObject({ n: 2, state: "running" });
        expect(f.counts()).toEqual({ starts: 3, sends: 1 });
      } finally { await sdk.close(); }
    } finally { await f.close(); }
  }, 30_000);
}

for (const evidence of ["first-message", "turn", "live"] as const) {
  test(`retry-stage retains a custody failure with ${evidence} evidence`, async () => {
    const f = await followingStage({ evidence });
    try {
      const original = f.launch();
      expect(f.row().state).toBe("needs_decision");
      if (evidence === "live") {
        const receipt = f.registry.spawnReceipt(original)!;
        expect(receipt.state).toBe("failed");
        expect(receipt.admissionOwner).not.toBeNull();
        expect(receipt.hostSetup?.cleanupConfirmed).toBeUndefined();
        expect(receipt.hostSetup?.processes.some(process => processIdentityStatus(process) === "alive")).toBe(true);
      }
      const sdk = await connect(f, "build");
      try {
        for (const explicit of [false, true]) expect((await sdk.retry(explicit, `custody-guard-${explicit}`)).isError).toBe(true);
      } finally { await sdk.close(); }
      expect(f.build().launchId).toBe(original);
      expect(f.launches).toHaveLength(1);
      expect(f.counts()).toEqual({ starts: 1, sends: 0 });
    } finally { await f.close(); }
  }, 30_000);
}
