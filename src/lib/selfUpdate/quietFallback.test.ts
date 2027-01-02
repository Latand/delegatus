/* Real controller fallback + RuntimeJournal, with the production liveness reader. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AgentRegistry, RegistryWriterBusyError, setAgentRegistryForTests, type StructuredSetupCleanupEvidence } from "@/lib/agent/registry";
import { registryLockHolder } from "@/lib/agent/registryLockHolderFixture";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import { agentLivenessSnapshot, productionLivenessSources, livenessRecordIsLive } from "@/lib/lifecycle/liveness";
import { bindStructuredDeliveryQueue, settleHostlessSessionProjections } from "@/lib/runtime/structuredDeliveryController";
import { FakeEngineHost } from "@/lib/runtime/fixtures/fakeEngineHost";
import { spawnManagedEngine } from "@/lib/runtime/agentSignalSandbox";
import { CodexSocketTransport } from "@/lib/runtime/codexSocketTransport";
import { withStructuredSetupCustody } from "@/lib/runtime/structuredSetupCustody";
import { captureStructuredSetupCleanupTree, mergeStructuredSetupCleanupEvidence } from "@/lib/runtime/structuredSpawn";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import type { RuntimeEventInput, RuntimeHostAxis, RuntimeSession, RuntimeTurnAxis } from "@/lib/runtime/contracts";
import type { Pipeline, PipelineCursorState } from "@/lib/pipelines/types";
import type { Flow } from "@/lib/flows/types";
import { RuntimeJournal } from "../../runtime-host/journal";
import type { SessionHostMetadata } from "../../runtime-host/journalSessionMetadata";
import { ownerCensusReader, productionDeps } from "./instance";
import { probeQuiet, type QuietPorts } from "./quiet";
import { launchSetupRefusal } from "./service";
import type { Snapshot } from "./types";

const snapshot = { busy: null, processes: { web: { state: "healthy" }, runtimeHost: { state: "healthy" } } } as Snapshot;
const previousCodexHome = process.env.LLV_CODEX_HOME;
let f: ReturnType<typeof fixture>;
let child: ReturnType<typeof Bun.spawn>;

function ports(journal: RuntimeJournal): QuietPorts {
  return { ...productionDeps().quiet!, runtimeSnapshot: async () => journal.snapshot(),
    owners: ownerCensusReader(productionLivenessSources, { readEvents: async (after) => f.journal.replay(after), readSession: (query) => f.client.readSession!(query) }),
    pipelines: () => [], flows: () => [], seats: () => [], presence: () => [],
    registryHealth: () => [], controllerBusyReason: async () => null, memoryAvailableMb: () => 8_192 };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "quiet-fallback-"));
  process.env.LLV_CODEX_HOME = join(dir, "codex");
  const transcriptDir = join(process.env.LLV_CODEX_HOME, "sessions", "2026", "01", "01");
  mkdirSync(transcriptDir, { recursive: true });
  const id = randomUUID(), at = new Date().toISOString();
  const file = join(transcriptDir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  writeFileSync(file, [
    { timestamp: at, type: "session_meta", payload: { id, cwd: dir } },
    { timestamp: at, type: "event_msg", payload: { type: "task_started" } },
    { timestamp: at, type: "event_msg", payload: { type: "user_message", message: "Run the task" } },
  ].map(record => JSON.stringify(record)).join("\n") + "\n");
  const registry = new AgentRegistry(join(dir, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  const conversation = registry.ensureConversation("codex", file, "fixture");
  const key = { engine: "codex" as const, sessionId: conversation.generations[0]!.id };
  const journal = new RuntimeJournal(join(dir, "runtime.sqlite"), { structuredHosts: true });
  const client = {
    snapshot: async () => journal.snapshot(),
    readSession: async (query: Parameters<RuntimeJournal["readSession"]>[0]) => journal.readSession(query),
    append: async (event: RuntimeEventInput) => journal.append(event),
    appendSessionFenced: async (event: RuntimeEventInput & { expectedSessionRevision: number }) => {
      if (typeof event.scope !== "object" || journal.readSession({ conversationId: event.scope.id })?.revision !== event.expectedSessionRevision) {
        throw new Error("session revision changed");
      }
      return journal.append(event);
    },
    operationStatus: async () => null,
    effectBatch: async () => [],
  } as unknown as RuntimeHostClient;
  return { dir, registry, conversation, key, file, journal, client };
}

beforeEach(() => {
  f = fixture();
  child = Bun.spawn(["sleep", "60"]);
  const identity = captureProcessIdentity(child.pid);
  if (!identity) throw new Error("fixture process identity unavailable");
  f.registry.upsert({ key: f.key, artifactPath: f.file, cwd: f.dir, accountId: "fixture", status: "live", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null,
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:fixture", process: identity,
      eventCursor: 0, protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: "running-turn", pendingAttention: [], activeFlags: [] } });
});

afterEach(async () => {
  await bindStructuredDeliveryQueue([], { registry: f.registry, client: null });
  setAgentRegistryForTests(null);
  if (child.exitCode === null) child.kill();
  await child.exited;
  f.journal.close();
  rmSync(f.dir, { recursive: true, force: true });
  if (previousCodexHome === undefined) delete process.env.LLV_CODEX_HOME;
  else process.env.LLV_CODEX_HOME = previousCodexHome;
});

function journalRow(overrides: Partial<RuntimeSession> = {}) {
  f.journal.append({ scope: { type: "session", id: f.conversation.id }, kind: "session-status",
    producer: { kind: "codex-app-server", eventKey: randomUUID() },
    payload: { sessionKey: f.key, hostKind: "codex-app-server", host: "hosted", turn: "running", provenance: "structured",
      artifactPath: f.file, cwd: f.dir, accountId: "fixture", activeTurnId: "running-turn",
      // A host's own publication carries its writer's fence, at the epoch the fixture entry records.
      writerClaim: "fixture:0", ...overrides } });
}

test.each(["live", "unverified", "unrecorded", "cancelled", "missing-boot-epoch", "other-pid-namespace"] as const)("automatic self-update waits for failed launch setup (%s)", async (kind) => {
  if (kind === "other-pid-namespace" && process.platform !== "linux") return;
  await fallback("dead");
  child.kill();
  await child.exited;

  const begun = beginLegacySpawnFixture(f.registry, { engine: "codex", cwd: f.dir, transport: "structured" });
  const { launchId, admissionOwner, conversationId } = begun.receipt;
  f.registry.beginStructuredHostSetup(launchId, admissionOwner!, Date.now());
  const helper = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
  try {
    let cleanup: StructuredSetupCleanupEvidence | undefined;
    if (kind === "cancelled") f.registry.recordStructuredHostSetupWaiter(launchId, admissionOwner!, captureProcessIdentity(helper.pid));
    else {
      const identity = captureProcessIdentity(helper.pid, undefined, kind === "unverified" ? null : undefined);
      if (kind === "missing-boot-epoch") delete identity.bootEpoch;
      if (kind === "other-pid-namespace") identity.bootEpoch = identity.bootEpoch!.replace(/:pidns:.+$/, ":pidns:other");
      f.registry.recordStructuredHostSetup(launchId, admissionOwner!, kind === "unrecorded" ? undefined : identity);
      if (kind === "live" || kind === "unverified") cleanup = captureStructuredSetupCleanupTree([identity]);
    }
    f.registry.failStructuredSpawn(launchId, kind === "cancelled" ? "stage activation cancelled before dispatch" : "launch setup interrupted", {
      announce: false,
      ...(cleanup ? { releaseSetupOwner: admissionOwner!, setupCleanupEvidence: cleanup } : {}),
    });
    const p = ports(f.journal);
    p.pipelines = () => [stage({ launchId, conversationId }, "needs_decision", "spawning")];
    await p.reconcileLaunchSetup!(Date.now() + 1_000);
    expect(p.launchSetupBlocker!()).toBe(launchId);
    expect(f.registry.spawnReceipt(launchId)!.hostSetup!.cleanupConfirmed).toBeUndefined();
    expect(await probeQuiet(snapshot, p, Date.now(), true, "live")).toMatchObject({
      quiet: false, blockers: { launchSetup: true },
    });
    helper.kill("SIGKILL");
    await helper.exited;
    await p.reconcileLaunchSetup!(Date.now() + 1_000);
    const unconfirmed = ["unverified", "unrecorded", "missing-boot-epoch", "other-pid-namespace"].includes(kind);
    expect(p.launchSetupBlocker!()).toBe(unconfirmed ? launchId : null);
    expect(f.registry.spawnReceipt(launchId)!.hostSetup!.cleanupConfirmed).toBe(unconfirmed ? undefined : true);
    expect(await probeQuiet(snapshot, p, Date.now(), true, "live")).toMatchObject({ quiet: !unconfirmed });
  } finally {
    if (helper.exitCode === null && helper.signalCode === null) helper.kill("SIGKILL");
    await helper.exited;
  }
});

test("preparing without recorded process evidence leaves terminal setup cleanup unconfirmed", async () => {
  const { receipt: { launchId, admissionOwner } } = beginLegacySpawnFixture(f.registry, {
    engine: "codex", cwd: f.dir, transport: "structured", clientAttemptId: "cancelled-before-exec",
  });
  f.registry.beginStructuredHostSetup(launchId, admissionOwner!, Date.parse("2026-01-01T00:00:00Z"));
  f.registry.failStructuredSpawn(launchId, "stage activation cancelled before dispatch", { announce: false });
  const p = ports(f.journal);
  await p.reconcileLaunchSetup!(Date.now() + 1_000);
  expect(p.launchSetupBlocker!()).toBeNull();
  expect(f.registry.spawnReceipt(launchId)!.hostSetup!.cleanupConfirmed).toBeUndefined();
});

test("a dead detached waiter cannot confirm cleanup while exec evidence is missing", async () => {
  const at = Date.parse("2026-01-01T00:00:00Z");
  const registry = new AgentRegistry(join(f.dir, "waiter-only-registry.json"), undefined, undefined,
    { sqliteMode: "sqlite", now: () => at });
  setAgentRegistryForTests(registry);
  const waiter = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
  const engine = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
  try {
    const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: f.dir, transport: "structured" });
    const { launchId, admissionOwner } = begun.receipt;
    registry.beginStructuredHostSetup(launchId, admissionOwner!, at);
    registry.recordStructuredHostSetup(launchId, admissionOwner!);
    const waiterIdentity = captureProcessIdentity(waiter.pid)!;
    registry.recordStructuredHostSetupWaiter(launchId, admissionOwner!, waiterIdentity);
    registry.failStructuredSpawn(launchId, "setup custody stopped after exec admission", { announce: false });
    waiter.kill("SIGKILL");
    await waiter.exited;
    // The predecessor writer persisted the waiter as executing, then could
    // authorize exec without updating the receipt with a permit or native PID.
    registry.agentStateWrite(file => {
      const setup = file.receipts[launchId]!.hostSetup!;
      setup.phase = "executing";
      setup.processes = [structuredClone(waiterIdentity)];
      delete setup.execPermitGranted;
      delete setup.execProcessRecorded;
    });

    const p = ports(f.journal);
    await p.reconcileLaunchSetup!(Date.now() + 1_000);
    expect(engine.exitCode).toBeNull();
    expect(p.launchSetupBlocker!()).toBe(launchId);
    const refusal = launchSetupRefusal(launchId, p);
    expect(refusal).toContain(`launch ${launchId}, owned by spawn`);
    expect(refusal).toContain("Check the original spawn result for this launch ID.");
    expect(refusal).toContain("Retry the deploy after setup settles.");
    expect(registry.spawnReceipt(launchId)!.hostSetup!.cleanupConfirmed).toBeUndefined();
    expect(registry.confirmStructuredHostSetupCleanup(launchId, admissionOwner!)).toBe(false);
    expect(registry.spawnReceipt(launchId)!.hostSetup!.cleanupConfirmed).toBeUndefined();

    engine.kill("SIGKILL");
    await engine.exited;
    // Re-recording the waiter with a different amount of metadata is still
    // one process. It cannot stand in for a missing engine identity.
    registry.agentStateWrite(file => {
      file.receipts[launchId]!.hostSetup!.processes.push({ ...waiterIdentity, startIdentity: null });
    });
    expect(registry.confirmStructuredHostSetupCleanup(launchId, admissionOwner!)).toBe(false);
    await p.reconcileLaunchSetup!(Date.now() + 1_000);
    expect(p.launchSetupBlocker!()).toBe(launchId);
    expect(registry.spawnReceipt(launchId)!.hostSetup!.cleanupConfirmed).toBeUndefined();
  } finally {
    if (waiter.exitCode === null && waiter.signalCode === null) waiter.kill("SIGKILL");
    if (engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
    await Promise.all([waiter.exited, engine.exited]);
    setAgentRegistryForTests(null);
    registry.close();
  }
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0).each([
  ["verified", "stdio"], ["verified", "socket"], ["surviving", "socket"],
] as const)(
  "a guarded fallback refuses custody before exec acknowledgement with a %s setup tree (%s)", async (kind, transport) => {
    const at = Date.parse("2026-01-01T00:00:00Z");
    const filename = join(f.dir, "fallback-registry.json");
    const options = { sqliteMode: "sqlite", now: () => at } as const;
    let registry = new AgentRegistry(filename, undefined, undefined, options);
    const ownerProcess = Bun.spawn(["sleep", "60"]);
    const owner = captureProcessIdentity(ownerProcess.pid);
    const holder = registryLockHolder(join(f.dir, "fallback-registry.sqlite"));
    const survivorFile = join(f.dir, "survivor");
    let survivor: ProcessIdentity | undefined;
    try {
      const pipeline = { id: "fixture-lane", stageId: "review" };
      const { receipt: { launchId } } = beginLegacySpawnFixture(registry, {
        engine: "codex", cwd: f.dir, transport: "structured", clientAttemptId: "guarded-fallback-custody",
        memberships: [{ kind: "pipeline", containerId: pipeline.id, stageId: pipeline.stageId, stageOrder: 1,
          role: "reviewer", slot: "review:2", round: 2, parentConversationId: null }],
      });
      registry.agentStateWrite(file => { file.receipts[launchId]!.admissionOwner = owner; });
      registry.beginStructuredHostSetup(launchId, owner, at);

      const bin = join(f.dir, "bin");
      mkdirSync(bin);
      const python = Bun.which("python3")!;
      // Omitting bubblewrap from PATH makes the real launcher take its guarded
      // fallback. The companion leaves one identifiable detached setup child.
      writeFileSync(join(bin, "python3"), `#!${python}
import os, subprocess, sys
${kind === "surviving" ? `child = subprocess.Popen(["/bin/sleep", "60"], stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
with open(${JSON.stringify(survivorFile)}, "w") as marker:
    marker.write(str(child.pid))` : ""}
os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
`, { mode: 0o700 });
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: bin, TMPDIR: f.dir };
      delete env.LLV_GATE_SLOT_LEASE;
      delete env.LLV_SIGNAL_SANDBOX;
      const engineMarker = join(f.dir, "engine-ran");
      const evidence: StructuredSetupCleanupEvidence = { cleanupIncomplete: true };
      let waiter: ProcessIdentity | undefined;
      let launcher: ProcessIdentity | undefined;
      const args = ["-c", 'printf ran > "$1"', "sh", engineMarker];
      const assertCurrent = () => {};
      const start = async () => {
        if (transport === "stdio") return spawnManagedEngine("/bin/sh", args, { env, detached: true },
          null, undefined, env, undefined, assertCurrent);
        // Keep the socket address short without moving the isolated fixture.
        const directory = openSync(f.dir, "r");
        const home = process.env.HOME;
        process.env.HOME = `/proc/${process.pid}/fd/${directory}`;
        try {
          return await CodexSocketTransport.launch("/bin/sh", args, { env, detached: true }, undefined,
            (command, argv, options, base) => spawnManagedEngine(command, argv, options, null, undefined, env, base, assertCurrent));
        } finally {
          if (home === undefined) delete process.env.HOME;
          else process.env.HOME = home;
          closeSync(directory);
        }
      };
      const error = await withStructuredSetupCustody({
        beforeExec: () => registry.recordStructuredHostSetup(launchId, owner),
        record: native => registry.recordStructuredHostSetup(launchId, owner, native),
        recordWaiterOffLoop: async native => {
          waiter = native;
          registry.recordStructuredHostSetupWaiter(launchId, owner, native);
        },
        recordOffLoop: async native => {
          launcher = native;
          if (kind === "surviving") survivor = captureProcessIdentity(Number(readFileSync(survivorFile, "utf8")));
          const scratch = readdirSync(f.dir, { withFileTypes: true })
            .find(entry => entry.isDirectory() && entry.name.startsWith("delegatus-signal-"));
          expect(scratch).toBeDefined();
          const directory = join(f.dir, scratch!.name);
          expect(JSON.parse(readFileSync(join(directory, "ready.json"), "utf8"))).toMatchObject({ boundary: "off", execAck: true });
          await holder.hold();
          try {
            expect(existsSync(join(directory, "exec.json"))).toBe(false);
            expect(registry.spawnReceipt(launchId)!.hostSetup).toMatchObject({
              execPermitGranted: true, processes: [waiter!],
            });
            registry.recordStructuredHostSetup(launchId, owner, native);
          } catch (failure) {
            expect(existsSync(join(directory, "exec.json"))).toBe(false);
            evidence.refused = [{ identity: native, engine: true }];
            throw failure;
          } finally { await holder.release(); }
        },
        execAckWithheld: roots => { evidence.execAckWithheld = [...roots]; },
      }, start).then(() => null, failure => failure as Error);
      expect(error).toBeInstanceOf(Error);
      const cause = transport === "socket" ? error!.cause : error;
      expect(cause).toBeInstanceOf(RegistryWriterBusyError);
      expect(cause).toMatchObject({ label: "spawn.setup-custody" });
      for (let failure: unknown = error; failure instanceof Error; failure = failure.cause) {
        const cleanup = (failure as Error & { structuredSetupCleanupEvidence?: StructuredSetupCleanupEvidence }).structuredSetupCleanupEvidence;
        if (cleanup) mergeStructuredSetupCleanupEvidence(evidence, cleanup);
      }
      expect(existsSync(engineMarker)).toBe(false);
      expect(processIdentityStatus(waiter!)).toBe("dead");
      expect(processIdentityStatus(launcher!)).toBe("dead");
      if (kind === "verified") {
        expect(evidence.execAckWithheld).toEqual([waiter!, launcher!]);
      } else {
        expect(processIdentityStatus(survivor!)).toBe("alive");
        expect(evidence.execAckWithheld).toBeUndefined();
        mergeStructuredSetupCleanupEvidence(evidence, captureStructuredSetupCleanupTree([waiter!, launcher!]));
      }

      // A terminal write can persist proof with an incomplete enclosing
      // cleanup. Only reconciliation of the reopened receipt may clear it.
      if (transport === "stdio") {
        await registry.retainDeferredSetupFailure(registry.spawnReceipt(launchId)!, owner, error!.message, evidence);
        registry.close();
        registry = new AgentRegistry(filename, undefined, undefined, options);
        expect(await registry.reconcileDeferredSetupFailures(1, () => {}))
          .toEqual({ examined: 1, terminalized: [launchId] });
      } else {
        expect((await registry.failStructuredSpawnOffLoop(launchId, error!.message, {
          announce: false, releaseSetupOwner: owner, setupCleanupEvidence: evidence,
        })).claimed).toBe(true);
      }
      registry.close();
      registry = new AgentRegistry(filename, undefined, undefined, options);
      expect(registry.launchSetupBlocker()).toBe(launchId);
      const refusal = launchSetupRefusal(launchId, { launchSetupPipeline: id => registry.launchSetupPipeline(id) });
      expect(refusal).toContain(`launch ${launchId}, owned by pipeline ${pipeline.id}, stage ${pipeline.stageId}`);
      expect(refusal).toContain("Look up this launch ID in the pipeline's stage attempts.");
      expect(refusal).toContain("Retry the deploy after setup settles.");
      expect(registry.spawnReceipt(launchId)).toMatchObject({ state: "failed", key: null, admissionOwner: owner });
      const pendingSetup = registry.spawnReceipt(launchId)!.hostSetup!;
      expect(pendingSetup.cleanupConfirmed).toBeUndefined();
      if (kind === "verified") {
        expect(pendingSetup.execProcessRecorded).toBeUndefined();
        expect(pendingSetup.execAckWithheld).toEqual([waiter!, launcher!]);
      } else {
        expect(pendingSetup.cleanupTreeUnverified).toBe(true);
      }
      await registry.reconcileFailedLaunchSetup(Date.now() + 1_000);
      expect(registry.launchSetupBlocker()).toBe(launchId);

      ownerProcess.kill("SIGKILL");
      await ownerProcess.exited;
      expect(processIdentityStatus(owner)).toBe("dead");
      registry.close();
      registry = new AgentRegistry(filename, undefined, undefined, options);
      await registry.reconcileFailedLaunchSetup(Date.now() + 1_000);
      registry.close();
      registry = new AgentRegistry(filename, undefined, undefined, options);
      expect(registry.spawnReceipt(launchId)!.hostSetup!.cleanupConfirmed).toBe(kind === "verified" ? true : undefined);
      expect(registry.launchSetupBlocker()).toBe(kind === "verified" ? null : launchId);
      if (survivor) expect(processIdentityStatus(survivor)).toBe("alive");
    } finally {
      if (survivor && processIdentityStatus(survivor) === "alive") process.kill(survivor.pid, "SIGKILL");
      if (ownerProcess.exitCode === null && ownerProcess.signalCode === null) ownerProcess.kill("SIGKILL");
      await ownerProcess.exited;
      await holder.close();
      registry.close();
    }
  });

test("the deploy census inspects its bounded lookahead and ignores inert preparations", async () => {
  const registry = new AgentRegistry(join(f.dir, "bounded-launch-registry.json"), undefined, undefined,
    { sqliteMode: "sqlite" });
  try {
    const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: f.dir, transport: "structured" });
    const source = JSON.parse(JSON.stringify(begun.receipt)) as typeof begun.receipt;
    registry.agentStateWrite(file => {
      file.receipts[begun.receipt.launchId]!.state = "completed";
      file.receipts[begun.receipt.launchId]!.hostSetup = undefined;
      file.receipts[begun.receipt.launchId]!.admissionOwner = null;
      for (let index = 0; index < 34; index++) {
        const launchId = `bounded-launch-${String(index).padStart(3, "0")}`;
        file.receipts[launchId] = { ...structuredClone(source), launchId, conversationId: `conversation_bounded_${index}`,
          state: "failed", key: null, pane: null, verifiedHost: null, artifactPath: null, completionMode: null,
          artifactLifecycle: "pending", hostSetup: index === 33
            ? { phase: "executing", execPermitGranted: true, execProcessRecorded: true,
              processes: [captureProcessIdentity(process.pid)!] }
            : { phase: "preparing", processes: [] } };
      }
    });
    const store = (registry as unknown as { sqliteStore: { onRowPayloadRead?: (collection: string, count: number) => void } }).sqliteStore;
    let receiptPayloads = 0;
    store.onRowPayloadRead = (collection, count) => { if (collection === "receipts") receiptPayloads += count; };
    expect(registry.launchSetupBlocker()).toBe("bounded-launch-033");
    expect(receiptPayloads).toBeLessThanOrEqual(1);

    registry.agentStateWrite(file => {
      const receipt = file.receipts["bounded-launch-033"]!;
      receipt.hostSetup = { phase: "preparing", processes: [] };
    });
    expect(registry.launchSetupBlocker()).toBeNull();

    const exited = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
    const dead = captureProcessIdentity(exited.pid)!;
    exited.kill("SIGKILL");
    await exited.exited;
    registry.agentStateWrite(file => {
      for (let index = 0; index < 33; index++) {
        const launchId = `uncertain-launch-${String(index).padStart(3, "0")}`;
        file.receipts[launchId] = { ...structuredClone(source), launchId, conversationId: `conversation_uncertain_${index}`,
          state: "failed", key: null, pane: null, verifiedHost: null, artifactPath: null, completionMode: null,
          artifactLifecycle: "pending", hostSetup: { phase: "preparing", processes: [dead] } };
      }
    });
    expect(registry.launchSetupBlocker()).toBe("uncertain-launch-032");

    receiptPayloads = 0;
    await registry.reconcileFailedLaunchSetup(Date.now() - 1);
    expect(receiptPayloads).toBe(0);
  } finally { registry.close(); }
});

test.each(["unchanged", "legacy", "new-process", "published"] as const)("a failed standalone launch with dead setup processes (%s)", async (change) => {
  const at = Date.parse("2026-01-01T00:00:00Z");
  const filename = join(f.dir, "launch-registry.json");
  const options = { sqliteMode: "sqlite", now: () => at } as const;
  const registry = new AgentRegistry(filename, undefined, undefined, options);
  setAgentRegistryForTests(registry);
  try {
    const { receipt: { launchId, admissionOwner, conversationId } } = beginLegacySpawnFixture(registry, {
      engine: "codex", cwd: f.dir, transport: "structured", clientAttemptId: "standalone-deploy-gate",
    });
    registry.beginStructuredHostSetup(launchId, admissionOwner!, at);
    const helper = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
    try {
      registry.recordStructuredHostSetupWaiter(launchId, admissionOwner!, captureProcessIdentity(child.pid));
      registry.recordStructuredHostSetup(launchId, admissionOwner!);
      registry.recordStructuredHostSetup(launchId, admissionOwner!, captureProcessIdentity(helper.pid));
      // The incident predates execProcessRecorded; exercise the actual
      // predecessor receipt shape produced by the same custody writers.
      const expectedOwner = change === "legacy" ? captureProcessIdentity(helper.pid) : admissionOwner!;
      registry.agentStateWrite(file => {
        const receipt = file.receipts[launchId]!;
        delete receipt.hostSetup!.execProcessRecorded;
        if (change === "legacy") {
          delete receipt.hostSetup!.execPermitGranted;
          receipt.admissionOwner = expectedOwner;
        }
      });
      const cleanup = change === "legacy" ? undefined
        : captureStructuredSetupCleanupTree(registry.spawnReceipt(launchId)!.hostSetup!.processes);
      registry.failStructuredSpawn(launchId, "registry writer busy at spawn.setup-custody", {
        announce: false,
        ...(cleanup ? { releaseSetupOwner: expectedOwner, setupCleanupEvidence: cleanup } : {}),
      });
      child.kill();
      helper.kill();
      await Promise.all([child.exited, helper.exited]);

      const file = registry.readOnlySnapshot();
      expect(file.conversations[conversationId]).toBeUndefined();
      expect(file.receipts[launchId]).toMatchObject({ key: null, state: "failed", admissionOwner: expectedOwner,
        hostSetup: { phase: "executing" } });
      expect(file.receipts[launchId]!.hostSetup!.execPermitGranted).toBe(change === "legacy" ? undefined : true);
      expect(file.receipts[launchId]!.hostSetup!.execProcessRecorded).toBeUndefined();
      expect(file.receipts[launchId]!.hostSetup!.processes).toHaveLength(2);
      const p = ports(f.journal);
      const writer = new AgentRegistry(filename, undefined, undefined, options);
      const late = change === "new-process" ? Bun.spawn(["sleep", "60"]) : null;
      try {
        if (change === "unchanged") {
          const holder = registryLockHolder(join(f.dir, "launch-registry.sqlite"));
          try {
            await holder.hold();
            await p.reconcileLaunchSetup!(Date.now() + 100);
            expect(writer.spawnReceipt(launchId)!.hostSetup!.cleanupConfirmed).toBeUndefined();
          } finally { await holder.close(); }
        }
        // The cleanup read selects its candidates synchronously, then yields
        // for SQLite writer admission. A competing writer can win that gap.
        const cleanup = p.reconcileLaunchSetup!(Date.now() + 1_000);
        try {
          if (late) writer.recordStructuredHostSetup(launchId, admissionOwner!, captureProcessIdentity(late.pid));
          if (change === "published") {
            expect(writer.recoverStructuredSpawnFromEvidence(launchId, {
              key: { engine: "codex", sessionId: "recovered-session" }, artifactPath: join(f.dir, "recovered.jsonl"), cwd: f.dir,
              accountId: null, status: "unhosted", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
            }).kind).toBe("settled");
          }
        } finally { await cleanup; }
        expect(p.launchSetupBlocker!()).toBe(late ? launchId : null);
        const current = writer.spawnReceipt(launchId)!;
        expect(current.state).toBe(change === "published" ? "completed" : "failed");
        expect(current.hostSetup!.cleanupConfirmed).toBe(change === "unchanged" || change === "legacy" ? true : undefined);
        if (change === "unchanged") expect(current.admissionOwner).toBeNull();
      } finally {
        if (late) { late.kill(); await late.exited; }
        writer.close();
      }
    } finally {
      if (helper.exitCode === null && helper.signalCode === null) helper.kill();
      await helper.exited;
    }
  } finally {
    registry.close();
  }
});

async function fallback(status: "dead" | "unhosted" | "idle") {
  const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
  f.registry.upsert({ ...entry, status });
  await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, hostlessSettleIntervalMs: 0 });
}

async function activity() {
  return (await agentLivenessSnapshot({ conversationId: f.conversation.id, limit: 1 }, productionLivenessSources())).conversations;
}

function stage(owner: object, state: Pipeline["state"] = "running", cursor: PipelineCursorState | null = "running"): Pipeline {
  return { id: "lane", state, cursor: cursor ? { state: cursor, stageId: "build" } : null,
    runs: [{ stageId: "build", attempts: [{ n: 1, ...owner }] }] } as unknown as Pipeline;
}

function inactiveHistory() {
  for (let n = 0; n < 129; n++) {
    const file = join(f.dir, `finished-${n}.jsonl`);
    const owner = f.registry.ensureConversation("codex", file, "fixture");
    const key = { engine: "codex" as const, sessionId: owner.generations[0]!.id };
    f.registry.upsert({ key, artifactPath: file, cwd: f.dir, accountId: "fixture", status: "dead", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null, structuredHost: null });
    f.journal.append({ scope: { type: "session", id: owner.id }, kind: "session-status",
      producer: { kind: "fixture", eventKey: `finished-${n}` }, payload: {
        sessionKey: key, hostKind: "unhosted", host: "dead", turn: "idle", activeTurnId: null,
        artifactPath: file, provenance: "derived" } });
  }
}

function snapshotSelection(indexed: boolean, target = f.conversation.id) {
  const metadata = (f.journal as unknown as { sessionHostMetadata: SessionHostMetadata }).sessionHostMetadata;
  metadata.close();
  if (indexed) {
    for (let step = 0; !metadata.ready && step < 100; step++) metadata.step();
    expect(metadata.ready).toBe(true);
  } else metadata.ready = false;
  const rows = f.journal.snapshot().sessions;
  expect(rows).toHaveLength(128);
  expect(rows.some(row => row.conversationId === target)).toBe(false);
  expect(f.journal.readSession({ conversationId: target })).not.toBeNull();
}

for (const status of ["dead", "unhosted", "idle"] as const) {
  for (const indexed of [false, true]) {
    test(`snapshot cap preserves live ${status} fallback owner with ${indexed ? "indexed" : "legacy"} selection`, async () => {
      journalRow();
      await fallback(status);
      inactiveHistory();
      snapshotSelection(indexed);
      const p = ports(f.journal), reader = p.owners!;
      const asked: (string | null)[] = [];
      p.owners = async (rows, probe) => { const census = await reader(rows, probe); asked.push(...census.owners.map(owner => owner.binding)); return census; };
      expect((await activity())[0]).toMatchObject({ host: { state: "alive" }, turnState: "busy" });
      expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1, stages: 0 } });
      expect(asked.filter(id => id === f.conversation.id)).toHaveLength(1);
    });
  }
  test(`snapshot cap keeps live ${status} owner after unresolved history expires`, async () => {
    journalRow();
    await fallback(status);
    // These newer rows claim a turn and have no registry binding or readable transcript.
    for (let n = 0; n < 129; n++) {
      f.journal.append({ scope: { type: "session", id: `conversation_${randomUUID()}` }, kind: "session-status",
        producer: { kind: "fixture", eventKey: `unknown-${n}` }, payload: {
          sessionKey: { engine: "codex", sessionId: `unknown-${n}` }, hostKind: "unhosted", host: "unhosted",
          turn: "running", activeTurnId: null, provenance: "derived" } });
    }
    snapshotSelection(true);
    const p = ports(f.journal), now = Date.now();
    expect(await probeQuiet(snapshot, p, now, true)).toMatchObject({ quiet: false, blockers: { turns: 129, unresolved: 128 } });
    expect(await probeQuiet(snapshot, p, now + 300_000, true)).toMatchObject({ quiet: false,
      blockers: { turns: 1, unresolved: 128, unresolvedBlocking: 0 } });
  });
  for (const control of ["dead", "reused", "idle"] as const) {
    test(`snapshot cap releases ${control} owner after ${status} fallback`, async () => {
      if (control === "dead") { child.kill(); await child.exited; }
      if (control === "idle") settleTranscript();
      if (control === "reused") {
        const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
        f.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!,
          process: { ...entry.structuredHost!.process!, startIdentity: "different-start" } } });
      }
      // An idle owner's own publication says idle. A later running
      // publication over its earlier completion would prove a new turn (R8).
      journalRow(control === "idle" ? { turn: "idle", activeTurnId: null } : {});
      await fallback(status);
      inactiveHistory();
      snapshotSelection(true);
      const p = ports(f.journal), reader = p.owners!;
      let asked = false;
      p.owners = async (rows, probe) => {
        const census = await reader(rows, probe);
        if (census.owners.some(owner => owner.binding === f.conversation.id)) asked = true;
        return census;
      };
      expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0, stages: 0 } });
      expect(asked).toBe(true);
    });
  }
}

test("a registered live owner without a journal projection still holds the drain", async () => {
  expect(f.journal.snapshot().sessions).toHaveLength(0);
  const p = ports(f.journal);
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
  child.kill();
  await child.exited;
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0 } });
});

test.each(["live", "unowned", "dead", "reused"] as const)("a hidden %s setup receipt is judged before its conversation binding materializes", async (kind) => {
  settleTranscript();
  const begun = beginLegacySpawnFixture(f.registry, { engine: "codex", cwd: f.dir, transport: "structured", accountId: "fixture" });
  if (begun.kind !== "created") throw new Error("fixture launch receipt unavailable");
  const disk = f.registry.snapshot(), receipt = disk.receipts[begun.receipt.launchId]!;
  const identity = captureProcessIdentity(child.pid)!;
  receipt.admissionOwner = kind === "unowned" ? null : kind === "reused"
    ? { ...identity, startIdentity: "different-start" } : identity;
  if (kind === "dead") { child.kill(); await child.exited; }
  delete disk.conversations[receipt.conversationId];
  writeFileSync(f.registry.filename, JSON.stringify(disk));
  expect(f.registry.readOnlySnapshot().conversations[receipt.conversationId]).toBeUndefined();
  f.journal.append({ scope: { type: "session", id: receipt.conversationId }, kind: "session-status",
    producer: { kind: "fixture", eventKey: "receipt-setup" }, payload: {
      sessionKey: { engine: "codex", sessionId: "receipt-setup" }, hostKind: "unhosted", host: "unhosted",
      turn: "unknown", activeTurnId: null, provenance: "derived" } });
  inactiveHistory();
  snapshotSelection(true, receipt.conversationId);
  const p = ports(f.journal), now = Date.now();
  const held = kind === "live" || kind === "unowned";
  expect(p.launchSetupBlocker!()).toBe(kind === "live" ? receipt.launchId : null);
  expect(await probeQuiet(snapshot, p, now, true)).toMatchObject({ quiet: !held, blockers: { turns: held ? 1 : 0 } });
  expect(await probeQuiet(snapshot, p, now + 300_000, true)).toMatchObject({ quiet: kind !== "live",
    blockers: { turns: kind === "live" ? 1 : 0, unresolved: kind === "unowned" ? 1 : 0, unresolvedBlocking: 0 } });
  if (kind === "live") {
    child.kill();
    await child.exited;
    expect(p.launchSetupBlocker!()).toBeNull();
    expect(await probeQuiet(snapshot, p, now + 300_000, true)).toMatchObject({ quiet: true, blockers: { turns: 0 } });
  }
});

test("an unbound registry entry still exposes its hidden live journal owner by path", async () => {
  journalRow();
  await fallback("idle");
  const disk = f.registry.snapshot();
  delete disk.conversations[f.conversation.id];
  writeFileSync(f.registry.filename, JSON.stringify(disk));
  inactiveHistory();
  snapshotSelection(true);
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
});

function removeConversationBinding() {
  const disk = f.registry.snapshot();
  delete disk.conversations[f.conversation.id];
  writeFileSync(f.registry.filename, JSON.stringify(disk));
}

function pendingEntry(kind: "active-ref" | "writer-setup", reused = false) {
  const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
  const process = captureProcessIdentity(child.pid)!;
  const identity = reused ? { ...process, startIdentity: "different-start" } : process;
  f.registry.upsert({ ...entry,
    ...(kind === "writer-setup" ? { claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(identity)}` } : {}),
    structuredHost: { ...entry.structuredHost!, process: kind === "writer-setup" ? null : identity,
      writerClaimEpoch: kind === "writer-setup" ? 1 : 0, activeTurnRef: kind === "active-ref" ? "new-turn" : null } });
}

for (const kind of ["active-ref", "writer-setup"] as const) {
  for (const projected of [true, false]) {
    test(`unbound ${kind} holds over a settled transcript ${projected ? "with" : "without"} journal projection`, async () => {
      settleTranscript();
      pendingEntry(kind);
      if (projected) await fallback("idle");
      removeConversationBinding();
      await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, hostlessSettleIntervalMs: 0 });
      if (!projected) expect(f.journal.snapshot().sessions).toHaveLength(0);
      const p = ports(f.journal), now = Date.now();
      for (const at of [now, now + 300_000, now + 12 * 60 * 60_000]) {
        expect(await probeQuiet(snapshot, p, at, true)).toMatchObject({ quiet: false,
          blockers: { turns: 1, stages: 0, unresolved: 0 } });
      }
    });
  }
  for (const control of ["dead", "reused", "idle"] as const) {
    test(`unbound ${kind} releases ${control} owners over a readable settled transcript`, async () => {
      settleTranscript();
      if (control !== "idle") pendingEntry(kind, control === "reused");
      await fallback("idle");
      removeConversationBinding();
      if (control === "dead") { child.kill(); await child.exited; }
      expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: true,
        blockers: { turns: 0, stages: 0, unresolved: 0 } });
    });
  }
}

for (const pending of ["active-ref", "writer-setup"] as const) for (const kind of ["live", "dead", "reused"] as const) {
  test(`unbound ${kind} ${pending} owner keeps its process verdict without a readable transcript`, async () => {
    pendingEntry(pending, kind === "reused");
    await fallback("idle");
    removeConversationBinding();
    rmSync(f.file);
    if (kind === "dead") { child.kill(); await child.exited; }
    const p = ports(f.journal), now = Date.now();
    for (const at of [now, now + 300_000, now + 12 * 60 * 60_000]) {
      expect(await probeQuiet(snapshot, p, at, true)).toMatchObject({ quiet: kind !== "live",
        blockers: { turns: kind === "live" ? 1 : 0, unresolved: 0 } });
    }
  });
}

test("keyed reads retain a hidden journal turn hint over a settled transcript", async () => {
  settleTranscript();
  journalRow({ host: "unhosted", turn: "idle", activeTurnId: "new-turn" });
  inactiveHistory();
  snapshotSelection(true);
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
});

test("unreadable hidden journal evidence holds admission and can recover on the next probe", async () => {
  journalRow();
  await fallback("idle");
  inactiveHistory();
  snapshotSelection(true);
  const p = ports(f.journal), read = f.client.readSession!;
  f.client.readSession = async () => { throw new Error("fixture keyed read unavailable"); };
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { unreadable: expect.any(String) } });
  f.client.readSession = read;
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1, unreadable: null } });
});

for (const status of ["dead", "unhosted", "idle"] as const) {
  test(`production fallback retains a live standalone turn with lagging ${status} registry status`, async () => {
    journalRow();
    const p = ports(f.journal);
    expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
    await fallback(status);
    expect(f.journal.readSession({ conversationId: f.conversation.id })).toMatchObject({
      host: status === "dead" ? "dead" : "unhosted", turn: status === "idle" ? "idle" : "unknown", activeTurnId: null,
    });
    expect(await settleHostlessSessionProjections()).toBe(0);
    const live = await activity();
    expect(live.filter(livenessRecordIsLive)).toHaveLength(1);
    expect(live[0]).toMatchObject({ host: { state: "alive" }, turnState: "busy" });
    expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1, stages: 0 } });
  });
}

for (const host of ["hosted", "unhosted", "dead", "conflict"] satisfies RuntimeHostAxis[]) {
  for (const turn of ["unknown", "idle"] satisfies RuntimeTurnAxis[]) {
    test(`shared busy verdict is read for ${host}/${turn} with no active turn id`, async () => {
      await fallback("idle");
      journalRow({ host, turn, activeTurnId: null });
      const p = ports(f.journal), reader = p.owners!;
      let reads = 0;
      p.owners = async (rows, probe) => {
        const census = await reader(rows, probe);
        reads += census.owners.filter(owner => owner.binding === f.conversation.id).length;
        return census;
      };
      expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
      expect(reads).toBe(1);
    });
  }
}

test.each(["running", "unknown", "idle"] as const)("missing conversation with %s labels expires exactly at five minutes and stays diagnosed while it claims a turn", async (turn) => {
  settleTranscript();
  const orphan = `conversation_${randomUUID()}`;
  f.journal.append({ scope: { type: "session", id: orphan }, kind: "session-status",
    producer: { kind: "fixture", eventKey: "orphan" }, payload: { sessionKey: { engine: "codex", sessionId: "orphan" },
      hostKind: "codex-app-server", host: "unhosted", turn, activeTurnId: null, provenance: "structured" } });
  const p = ports(f.journal), now = Date.now();
  // R9: a row the registry knows nothing about is an unresolved claim only while it claims a turn.
  if (turn !== "running") {
    expect(await probeQuiet(snapshot, p, now, true)).toMatchObject({ quiet: true, blockers: { turns: 0, unresolved: 0, unresolvedBlocking: 0 } });
    return;
  }
  expect(await probeQuiet(snapshot, p, now, true)).toMatchObject({ quiet: false, blockers: { turns: 1, unresolved: 1 } });
  expect(await probeQuiet(snapshot, p, now + 299_999, true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
  expect(await probeQuiet(snapshot, p, now + 300_000, true)).toMatchObject({ quiet: true, blockers: { turns: 0, unresolved: 1, unresolvedBlocking: 0 } });
});

test("a proven dead PID releases its open turn and running stage immediately", async () => {
  child.kill();
  await child.exited;
  journalRow();
  const p = ports(f.journal);
  p.pipelines = () => [stage({ conversationId: f.conversation.id, agentPath: f.file })];
  expect((await activity()).filter(livenessRecordIsLive)).toHaveLength(0);
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0, stages: 0, discounted: 1 } });
});

test("a running stage keeps its live owner after fallback and beyond the unresolved bound", async () => {
  await fallback("idle");
  const p = ports(f.journal);
  p.pipelines = () => [stage({ conversationId: f.conversation.id, agentPath: f.file })];
  expect(await probeQuiet(snapshot, p, Date.now() + 3_600_000, true)).toMatchObject({ quiet: false, blockers: { stages: 1 } });
});

function settleTranscript() {
  appendFileSync(f.file, JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_complete" } }) + "\n");
  const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
  f.registry.upsert({ ...entry, status: "idle", structuredHost: { ...entry.structuredHost!, activeTurnRef: null } });
}

test("a genuinely settled idle turn stays quiet while its host process lives", async () => {
  settleTranscript();
  await fallback("idle");
  expect((await activity())[0]).toMatchObject({ host: { state: "alive" }, turnState: "idle" });
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0 } });
});

test("an active turn id with idle journal labels protects a newly admitted turn over a settled transcript", async () => {
  settleTranscript();
  await fallback("idle");
  journalRow({ host: "unhosted", turn: "idle", activeTurnId: "new-turn" });
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
});

test("an active registry turn retains custody over a previous settled transcript after fallback", async () => {
  settleTranscript();
  const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
  f.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, activeTurnRef: "new-turn" } });
  await fallback("idle");
  expect(f.journal.readSession({ conversationId: f.conversation.id })).toMatchObject({ turn: "idle", activeTurnId: null });
  expect((await activity())[0]).toMatchObject({ turnState: "idle" });
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
  const idle = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {} });
  // The held host reports the process the entry records, so its handle speaks for it (R5).
  const idleHealth = await idle.health();
  idle.health = async () => ({ ...idleHealth, pid: child.pid });
  await bindStructuredDeliveryQueue([{ key: f.key, host: idle }], { registry: f.registry, client: f.client, hostlessSettleIntervalMs: 0 });
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
  f.registry.upsert({ ...f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!,
    structuredHost: { ...entry.structuredHost!, activeTurnRef: null } });
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0 } });
});

test("an admitted standalone resume retains custody over settled journal and transcript labels", async () => {
  settleTranscript();
  const begun = beginLegacySpawnFixture(f.registry, { engine: "codex", cwd: f.dir, transport: "structured", accountId: "fixture",
    conversationId: f.conversation.id, purpose: "resume-successor", expectedArtifactPath: f.file });
  expect(begun.kind).toBe("created");
  await fallback("idle");
  expect(f.journal.readSession({ conversationId: f.conversation.id })).toMatchObject({ turn: "idle", activeTurnId: null });
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
  const oldIdleHost = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {} });
  await bindStructuredDeliveryQueue([{ key: f.key, host: oldIdleHost }], { registry: f.registry, client: f.client, hostlessSettleIntervalMs: 0 });
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
});

test("current writer setup retains custody after fallback without a host process or launch receipt", async () => {
  settleTranscript();
  const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
  const owner = captureProcessIdentity(child.pid)!;
  f.registry.upsert({ ...entry, claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(owner)}`,
    structuredHost: { ...entry.structuredHost!, process: null, writerClaimEpoch: 1 } });
  await fallback("idle");
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
  child.kill();
  await child.exited;
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0 } });
});

/* A setup claim over a dead/unhosted row that still records the previous
   wrapper. claimStructuredHost no longer grants one while that wrapper lives
   (#2790), but rows an earlier release wrote keep the shape, and the wrapper
   answering idle still cannot settle the setup. */
async function claimOverLivingPreviousHost(status: "dead" | "unhosted", setup: ReturnType<typeof Bun.spawn>, reused = false) {
  settleTranscript();
  await fallback(status);
  const identity = captureProcessIdentity(setup.pid)!;
  const owner = reused ? { ...identity, startIdentity: "different-start" } : identity;
  expect(f.registry.claimStructuredHost(f.key, owner, { allowUnhosted: true })).toBeNull();
  const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
  const claimEpoch = entry.claimEpoch + 1;
  f.registry.upsert({ ...entry, claimEpoch, claimOwner: `structured-host:${JSON.stringify(owner)}`,
    structuredHost: { ...entry.structuredHost!, writerClaimEpoch: claimEpoch } });
  expect(f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`])
    .toMatchObject({ status, structuredHost: { process: { pid: child.pid } } });
  await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, hostlessSettleIntervalMs: 0 });
}

for (const status of ["dead", "unhosted"] as const) {
  test(`admitted writer setup holds while the previous idle host of a ${status} row still lives`, async () => {
    const setup = Bun.spawn(["sleep", "60"]);
    try {
      await claimOverLivingPreviousHost(status, setup);
      // agent_activity names the host; setup custody stays inside the registry verdict.
      expect((await activity())[0]!.host).toEqual({ state: "alive", kind: "structured", pid: child.pid });
      const p = ports(f.journal), now = Date.now();
      for (const at of [now, now + 300_000]) {
        expect(await probeQuiet(snapshot, p, at, true)).toMatchObject({ quiet: false, blockers: { turns: 1, stages: 0, unresolved: 0 } });
      }
      setup.kill();
      await setup.exited;
      expect(await probeQuiet(snapshot, p, now, true)).toMatchObject({ quiet: true, blockers: { turns: 0 } });
    } finally { setup.kill(); await setup.exited; }
  });
  for (const control of ["dead", "reused"] as const) {
    test(`a ${control} setup owner over the living previous idle host of a ${status} row releases`, async () => {
      const setup = Bun.spawn(["sleep", "60"]);
      try {
        await claimOverLivingPreviousHost(status, setup, control === "reused");
        if (control === "dead") { setup.kill(); await setup.exited; }
        expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0, stages: 0 } });
      } finally { setup.kill(); await setup.exited; }
    });
  }
}

test("a settled idle hosted turn keeps no custody for its running host's live writer claim", async () => {
  settleTranscript();
  const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
  const writer = captureProcessIdentity(process.pid)!;
  f.registry.upsert({ ...entry, claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(writer)}`,
    structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 1 } });
  await fallback("idle");
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0, stages: 0 } });
});

/** A real resume-successor settlement: the conversation's current generation
    moves to a finished transcript while the earlier entry keeps its process. */
function settleSuccessor() {
  const id = randomUUID();
  const path = join(process.env.LLV_CODEX_HOME!, "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  const at = new Date().toISOString();
  writeFileSync(path, [{ timestamp: at, type: "session_meta", payload: { id, cwd: f.dir } },
    { timestamp: at, type: "event_msg", payload: { type: "task_complete" } }].map(record => JSON.stringify(record)).join("\n") + "\n");
  const begun = beginLegacySpawnFixture(f.registry, { engine: "codex", cwd: f.dir, transport: "structured", accountId: "fixture",
    purpose: "resume-successor", conversationId: f.conversation.id });
  if (begun.kind !== "created") throw new Error("successor receipt was not created");
  expect(f.registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId: id }, artifactPath: path, cwd: f.dir,
    accountId: "fixture", status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null, structuredHost: null }).kind).toBe("settled");
  expect(f.registry.readOnlySnapshot().conversations[f.conversation.id]!.generations.map(generation => generation.path)).toEqual([f.file, path]);
  return path;
}

for (const hidden of [false, true]) {
  test(`an earlier generation's live busy turn holds after a successor settles (${hidden ? "behind the history cap" : "visible"})`, async () => {
    journalRow();
    await fallback("idle");
    const current = settleSuccessor();
    await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, hostlessSettleIntervalMs: 0 });
    if (hidden) { inactiveHistory(); snapshotSelection(true); }
    // A targeted conversation projection selects the newest transcript.
    // Verify the earlier generation's own process before probing its drain.
    const previous = f.registry.hostEntry(f.key)?.structuredHost?.process;
    expect(previous?.pid).toBe(child.pid);
    expect(processIdentityStatus(previous!)).toBe("alive");
    const p = ports(f.journal);
    const asked: (string | null)[] = [];
    const reachable: (string | null)[] = [];
    const read = p.owners!;
    p.owners = async (rows, probe) => {
      const census = await read(rows, probe);
      asked.push(...census.owners.filter(owner => owner.binding === f.conversation.id).map(owner => owner.artifactPath));
      // The successor records no process, so it adds no owner (R2); its path
      // still reaches every owner of the conversation (R10).
      reachable.push(...census.bound({ artifactPath: current }).map(owner => owner.artifactPath));
      return census;
    };
    const now = Date.now();
    for (const at of [now, now + 300_000]) {
      expect(await probeQuiet(snapshot, p, at, true)).toMatchObject({ quiet: false, blockers: { turns: 1, stages: 0, unresolved: 0 } });
    }
    expect(asked).toContain(f.file);
    expect(reachable).toContain(f.file);
    child.kill();
    await child.exited;
    expect(await probeQuiet(snapshot, p, now, true)).toMatchObject({ quiet: true, blockers: { turns: 0, stages: 0 } });
  });
}

for (const kind of ["dead", "reused", "idle"] as const) {
  test(`an earlier ${kind} generation releases at once after a successor settles`, async () => {
    if (kind === "idle") settleTranscript();
    if (kind === "dead") { child.kill(); await child.exited; }
    if (kind === "reused") {
      const entry = f.registry.readOnlySnapshot().entries[`codex:${f.key.sessionId}`]!;
      f.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!,
        process: { ...entry.structuredHost!.process!, startIdentity: "different-start" } } });
    }
    await fallback("idle");
    settleSuccessor();
    await bindStructuredDeliveryQueue([], { registry: f.registry, client: f.client, hostlessSettleIntervalMs: 0 });
    inactiveHistory();
    snapshotSelection(true);
    expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0, stages: 0, unresolved: 0 } });
  });
}

test("a second live row recorded at the current transcript holds under its own session key", async () => {
  const sibling = Bun.spawn(["sleep", "60"]);
  try {
    const key = { engine: "codex" as const, sessionId: randomUUID() };
    f.registry.upsert({ key, artifactPath: f.file, cwd: f.dir, accountId: "fixture", status: "live", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null,
      structuredHost: { kind: "codex-app-server", endpoint: "stdio:sibling", process: captureProcessIdentity(sibling.pid)!,
        eventCursor: 0, protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: "sibling-turn", pendingAttention: [], activeFlags: [] } });
    child.kill();
    await child.exited;
    await fallback("dead");
    inactiveHistory();
    snapshotSelection(true);
    const p = ports(f.journal);
    expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1, stages: 0, unresolved: 0 } });
    sibling.kill();
    await sibling.exited;
    expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0, stages: 0 } });
  } finally { sibling.kill(); await sibling.exited; }
});

test("a live row of a conversation aliased into this one holds under its own session key", async () => {
  const merged = Bun.spawn(["sleep", "60"]);
  try {
    const id = randomUUID(), at = new Date().toISOString();
    const path = join(process.env.LLV_CODEX_HOME!, "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${id}.jsonl`);
    writeFileSync(path, [{ timestamp: at, type: "session_meta", payload: { id, cwd: f.dir } },
      { timestamp: at, type: "event_msg", payload: { type: "task_started" } }].map(record => JSON.stringify(record)).join("\n") + "\n");
    const before = f.registry.ensureConversation("codex", path, "fixture");
    f.registry.upsert({ key: { engine: "codex", sessionId: before.generations[0]!.id }, artifactPath: path, cwd: f.dir, accountId: "fixture",
      status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
      structuredHost: { kind: "codex-app-server", endpoint: "stdio:merged", process: captureProcessIdentity(merged.pid)!,
        eventCursor: 0, protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: "merged-turn", pendingAttention: [], activeFlags: [] } });
    child.kill();
    await child.exited;
    await fallback("dead");
    const disk = f.registry.snapshot();
    disk.conversationAliases[before.id] = f.conversation.id;
    writeFileSync(f.registry.filename, JSON.stringify(disk));
    const p = ports(f.journal);
    expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1, stages: 0, unresolved: 0 } });
    merged.kill();
    await merged.exited;
    expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: true, blockers: { turns: 0, stages: 0 } });
  } finally { merged.kill(); await merged.exited; }
});

test("current host work overrides idle journal labels and a settled transcript", async () => {
  settleTranscript();
  const host = Object.assign(new FakeEngineHost(), { onStateChange: () => () => {} });
  const health = await host.health();
  // The host of the entry, as a real host reports it: its own process under its own start identity.
  host.health = async () => ({ ...health, pid: child.pid, processStartIdentity: captureProcessIdentity(child.pid)!.startIdentity,
    status: "active", activeTurnRef: "new-turn" });
  await bindStructuredDeliveryQueue([{ key: f.key, host }], { registry: f.registry, client: f.client, hostlessSettleIntervalMs: 0 });
  journalRow({ host: "unhosted", turn: "idle", activeTurnId: null });
  expect(await probeQuiet(snapshot, ports(f.journal), Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1 } });
});

for (const [state, cursor] of [["paused", "running"], ["needs_decision", "running"], ["completed", "running"],
  ["closed", "running"], ["running", "pending"], ["running", null]] as const) {
  test(`stage eligibility ${state}/${cursor} cannot hide a live historical journal turn`, async () => {
    await fallback("idle");
    const p = ports(f.journal);
    p.pipelines = () => [stage({ conversationId: f.conversation.id, agentPath: f.file, historical: true }, state, cursor)];
    expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1, stages: 0 } });
  });
}

test("unreadable shared evidence holds even a settled fallback row", async () => {
  settleTranscript();
  await fallback("idle");
  const p = ports(f.journal);
  p.owners = async () => { throw new Error("fixture evidence unavailable"); };
  // A reading that throws is no verdict: it holds admission as unreadable (R7).
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { unreadable: "fixture evidence unavailable" } });
});

test("a held reservation with a readable owner path retains stage custody", async () => {
  await fallback("idle");
  const p = ports(f.journal);
  p.runtimeSnapshot = async () => ({ sessions: [] });
  const reader = p.owners!;
  let reached = 0;
  p.owners = async (rows, probe) => {
    const census = await reader(rows, probe);
    // The path-only stage reaches the conversation's owner through its path (R10).
    reached = census.bound({ artifactPath: f.file }).length;
    return census;
  };
  p.pipelines = () => [stage({ conversationId: null, launchId: null, agentPath: f.file, activation: { phase: "reserved" } }, "running", "spawning")];
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { stages: 1 } });
  expect(reached).toBe(1);
  child.kill();
  await child.exited;
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: true, blockers: { stages: 0 } });
  p.pipelines = () => [stage({ conversationId: null, launchId: null, activation: { phase: "reserved" } }, "running", "spawning")];
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: true, blockers: { stages: 0 } });
});

test("the flow implementer phase exclusion cannot hide its live fallback journal turn", async () => {
  await fallback("idle");
  const p = ports(f.journal);
  p.flows = () => [{ id: "review-flow", state: "reviewing", implementerConversationId: f.conversation.id,
    implementerPath: f.file, rounds: [] } as unknown as Flow];
  expect(await probeQuiet(snapshot, p, Date.now(), true)).toMatchObject({ quiet: false, blockers: { turns: 1, stages: 0 } });
});
