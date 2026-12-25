import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, spyOn, test } from "bun:test";

/* Isolated state only: this suite seats registry rows, drives a runtime kill
   and ticks pipelines against them. The only pid it can ever signal is a child
   it started itself, and it must never read the operator's live state
   directory. Structured hosting is pinned off so nothing reaches a runtime
   host: the delivery controller here is bound to a journal of its own. */
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "llv-severed-stage-retry-"));
const isolatedEnvironment = {
  HOME: path.join(isolated, "home"),
  XDG_CONFIG_HOME: path.join(isolated, "config"),
  LLV_STATE_DIR: path.join(isolated, "state"),
  TMPDIR: path.join(isolated, "tmp"),
  LLV_STRUCTURED_HOSTS: "0",
};
const ambientEnvironment = Object.fromEntries(
  Object.keys(isolatedEnvironment).map((name) => [name, process.env[name]]),
);
for (const [name, value] of Object.entries(isolatedEnvironment)) {
  if (name !== "LLV_STRUCTURED_HOSTS") fs.mkdirSync(value, { recursive: true });
  process.env[name] = value;
}

const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
const { procBackend } = await import("@/lib/proc");
const { captureProcessIdentity, processIdentityMayRun, processIdentityStatus } = await import("@/lib/processIdentity");
const { ORPHANED_HOST_IN_FLIGHT_GRACE_MS } = await import("@/lib/runtime/orphanedHost");
const { RuntimeJournal } = await import("@/runtime-host/journal");
const { bindStructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryController");
const { dispatchStructuredControl, RUNTIME_HOST_UNAVAILABLE_CODE } = await import("@/lib/runtime/structuredControls");
const { conversationTurnLiveness, LIVENESS_CPU_PROGRESS_WINDOW_MS } = await import("@/lib/runtime/liveness");
const { ClaudeStreamBrokerHost } = await import("@/lib/runtime/claudeStreamBrokerHost");
const { bindClaudeHostPersistence, claudeHostColumns } = await import("@/lib/runtime/registry");
const { orphanWriterTree } = await import("@/lib/runtime/fixtures/orphanWriterTree");
const { stopFixtureIdentity } = await import("@/lib/testing/fixtureProcess");
const { startUnreapedChild } = await import("@/lib/testing/unreapedChild");
const { createPipelineFromRequest, defaultPipelinePorts, drainStageActivations, patchPipeline, reportStageCompletion, retirePipelineStageAgent, stopPipelineStageAgent, stopSettledPipelineStageWriter, tickPipelines } = await import("./engine");
const { loadPipelines, savePipelines } = await import("./store");
const { registerPipelineTick } = await import("./controllerSignal");
const { hasRuntimeSwitchKill } = await import("./runtimeSwitch");
const { shutdownTaskPageWorker } = await import("@/lib/links/taskPageWorker");
type PipelinePorts = import("./engine").PipelinePorts;
type RuntimeHostClient = import("@/lib/runtime/client").RuntimeHostClient;

/* A tick this suite did not ask for must never reach the real ports. */
registerPipelineTick(async () => {});

afterAll(async () => {
  await shutdownTaskPageWorker();
  setAgentRegistryForTests(null);
  for (const [name, value] of Object.entries(ambientEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(isolated, { recursive: true, force: true });
});

const priorBoot = `linux:${["00000000", "0000", "4000", "8000", "000000000001"].join("-")}:pidns:pid:[1]`;
const TOOL_CALL_AT = "2026-08-29T03:24:00.000Z";
const TOOL_RESULT_AT = "2026-08-29T03:24:05.000Z";
const STAGE_HEAD = "1111111111111111111111111111111111111111";
/* The incident's own interval: the host had been up 34 minutes when the kill
   was attempted. Both clocks move together, because a wall clock 34 minutes
   ahead is a machine that has been up 34 minutes longer. */
const LATER_MS = 34 * 60_000;

function runtimeJournalClient(journal: InstanceType<typeof RuntimeJournal>): RuntimeHostClient {
  return {
    snapshot: async () => journal.snapshot(),
    append: async (event) => journal.append(event),
    command: async (command) => journal.executeOperation(command),
    operationStatus: async (operationId) => journal.operationResult(operationId),
    retryOperation: async (operationId, nextIdempotencyKey, options) =>
      journal.retryOperation(operationId, nextIdempotencyKey, options),
    effectBatch: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (operationId, status, details, options) =>
      journal.transitionOperation(operationId, status, details, options),
    readSession: async (identity) => journal.readSession(identity),
  } as RuntimeHostClient;
}

async function settles(assertion: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (assertion()) return;
    await Bun.sleep(5);
  }
  throw new Error(`${what} did not settle`);
}

const OPEN_TURN_TRANSCRIPT = [
  JSON.stringify({ type: "assistant", timestamp: TOOL_CALL_AT, message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } }),
  JSON.stringify({ type: "user", timestamp: TOOL_RESULT_AT, message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } }),
  "",
].join("\n");

/** A tail no reader can parse: the record is cut off mid-object. */
const UNREADABLE_TRANSCRIPT = '{"type":"assistant","timestamp":"2026-08-29T03:24:0';

/**
 * A stage whose structured host is the incident's specimen: a live process that
 * has written nothing since its own launch, over a transcript whose last event
 * is an unanswered tool call from before that launch.
 *
 * `hostProcess` replaces that live child with a pid the row still names and the
 * machine no longer runs, and `body` replaces the transcript — together, the
 * shape a redeploy leaves behind when the artifact is also unreadable.
 */
function severedStage(
  options: { body?: string; recordedTurn?: "busy" | "terminal"; hostProcess?: { pid: number; startIdentity: string } } = {},
) {
  const directory = fs.mkdtempSync(path.join(isolated, "stage-"));
  const worktreeDir = path.join(directory, "worktree");
  fs.mkdirSync(worktreeDir, { recursive: true });
  const registryPath = path.join(directory, "agent-registry.json");
  const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
  const child = options.hostProcess ? null : Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const hostProcess = options.hostProcess ?? captureProcessIdentity(child!.pid);
  if (!hostProcess.startIdentity) throw new Error("the fixture host has no start identity to fence on");
  const sessionId = crypto.randomUUID();
  const transcript = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(transcript, options.body ?? OPEN_TURN_TRANSCRIPT);
  const anHourAgo = new Date(Date.now() - 60 * 60_000);
  fs.utimesSync(transcript, anHourAgo, anHourAgo);
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd: worktreeDir, transport: "structured", accountId: null });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const settled = registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "claude", sessionId },
    artifactPath: transcript,
    cwd: worktreeDir,
    accountId: null,
    status: "live",
    host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: `stdio:${hostProcess.pid}`,
      process: hostProcess,
      eventCursor: 0,
      protocolVersion: "test",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:severed-stage-fixture",
    pendingAction: null,
  });
  if (settled.kind !== "settled") throw new Error("structured conversation was unavailable");
  if (options.recordedTurn) {
    /* The turn word the durable record carries, inherited from whoever wrote it
       last. No retry is ever decided on it (#1281), and a case that means to
       prove that has to put the word there. */
    registry.reconcileConversations([{
      engine: "claude",
      path: transcript,
      accountId: null,
      launchProfile: settled.conversation.generations.at(-1)!.launchProfile,
      turn: {
        state: options.recordedTurn,
        source: "lifecycle",
        terminalAt: options.recordedTurn === "terminal" ? TOOL_RESULT_AT : null,
      },
      observedAt: "2026-08-29T03:30:00.000Z",
    }]);
  }
  setAgentRegistryForTests(registry);
  return {
    registry,
    registryPath,
    worktreeDir,
    transcript,
    launchId: begun.receipt.launchId,
    key: { engine: "claude" as const, sessionId },
    conversationId: settled.conversation.id,
    child: { pid: hostProcess.pid, exited: child?.exited ?? Promise.resolve(0),
      kill: (signal: NodeJS.Signals = "SIGKILL") => { try { child?.kill(signal); } catch { /* gone */ } } },
  };
}

/**
 * The pipeline ports, real everywhere the incident runs through them: host
 * liveness, durable turn evidence and the spawn receipt all read the registry
 * this test seated. Only the outside world is stubbed — git, and starting an
 * agent, which no test may do — plus the wall clock, so the dead-host grace can
 * be spent without waiting it out.
 */
function stagePorts(
  stage: ReturnType<typeof severedStage>,
  spawns: string[],
  options: {
    liveness?: NonNullable<Parameters<typeof defaultPipelinePorts>[0]>["liveness"];
    autonomousStopClient?: RuntimeHostClient;
    runtimeClient?: RuntimeHostClient;
    /** A wall clock that stands still at this instant and moves only when the
        test advances it, so no real delay between ticks can cross a spacing. */
    frozenAt?: number;
  } = {},
): PipelinePorts {
  let wallClockOffsetMs = 0;
  const wallClock = () => (options.frozenAt ?? Date.now()) + wallClockOffsetMs;
  const defaults = defaultPipelinePorts({ liveness: options.liveness });
  const ports: PipelinePorts = {
    ...defaults,
    ...(options.autonomousStopClient || options.runtimeClient ? {
      conversationOperatorStopped: (id: string, since: string, ignored?: readonly string[]) =>
        hasRuntimeSwitchKill((options.autonomousStopClient ?? options.runtimeClient)!, id, since, ignored, true),
    } : {}),
    engineReadiness: () => "connected",
    cpuPressureHold: () => null,
    cpuAdmissionReconcile: () => {},
    cpuAdmissionSuspend: () => {},
    now: () => new Date(wallClock()).toISOString(),
    exec: (rawCommand, rawArgs) => {
      const args = rawCommand === "timeout" ? rawArgs.slice(rawArgs.indexOf("git") + 1) : rawArgs;
      if (args[0] === "rev-parse" && args[1] === "--git-dir") return { code: 0, stdout: ".git\n", stderr: "" };
      if (args[0] === "rev-parse") return { code: 0, stdout: `${STAGE_HEAD}\n`, stderr: "" };
      if (args[0] === "branch") return { code: 0, stdout: "pipeline/severed-stage\n", stderr: "" };
      if (args[0] === "remote") return { code: 2, stdout: "", stderr: "error: No such remote 'origin'\n" };
      if (args[0] === "ls-remote") return { code: 0, stdout: `${STAGE_HEAD}\trefs/heads/pipeline/severed-stage\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    preflightRepo: (repoDir) => ({
      ok: true,
      repoDir,
      gitCommonDir: path.join(repoDir, ".git"),
      worktreeParent: path.dirname(repoDir),
    }),
    roleLookup: (roleId) => roleId === "builder"
      ? { engine: "claude", model: "opus", effort: "xhigh", access: "read-write", promptScaffold: "Builder guidance" }
      : null,
    /* The first launch is the stage host this suite seated; a later one is the
       replacement a retry asks for. No agent is ever started. */
    spawnAgent: async ({ clientAttemptId }, onReserved) => {
      spawns.push(clientAttemptId);
      if (spawns.length === 1) {
        await onReserved({ launchId: stage.launchId, conversationId: stage.conversationId });
        return {
          launchId: stage.launchId,
          conversationId: stage.conversationId,
          sessionId: stage.key.sessionId,
          ["transcript"]: stage.transcript,
          paneId: null,
        };
      }
      const replacement = `replacement-${spawns.length - 1}`;
      await onReserved({ launchId: replacement, conversationId: `conversation_${replacement}` });
      return {
        launchId: replacement,
        conversationId: `conversation_${replacement}`,
        sessionId: `session-${replacement}`,
        ["transcript"]: path.join(path.dirname(stage.transcript), `${replacement}.jsonl`),
        paneId: null,
      };
    },
    stopStageAgent: options.autonomousStopClient
      ? (target, stopOptions) => stopPipelineStageAgent(target, {
          client: options.autonomousStopClient,
          automatic: stopOptions?.automatic,
          action: async ({ conversationId, transcriptPath, action, actor }) => await dispatchStructuredControl({
            path: transcriptPath,
            conversationId,
            action,
            actor,
          }, {
            registry: stage.registry,
            client: options.autonomousStopClient,
            enabled: () => true,
          }) ?? { status: 409, body: { error: "structured control was unavailable" } },
        })
      : async () => ({ outcome: "not-running" }),
    stopStagePane: async () => ({ outcome: "not-running" }),
    stageHostResident: async () => false,
    paneAgentAlive: async () => false,
    worktreePresent: () => true,
    headCwd: () => stage.worktreeDir,
    sourcePathAllowed: (pathname) => pathname.endsWith(".jsonl"),
    projectForCwd: () => "fixture",
  };
  return Object.assign(ports, {
    advanceWallClock: (milliseconds: number) => { wallClockOffsetMs += milliseconds; },
  });
}

test("a CPU-flat stage autonomously retires its exact child before one replacement attempt (#1296)", async () => {
  const stage = severedStage();
  const journal = new RuntimeJournal(path.join(path.dirname(stage.transcript), "autonomous-runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const livenessStartedAt = Date.now() + LATER_MS;
  const livenessUptimeAtStart = os.uptime() + LATER_MS / 1_000;
  let livenessElapsedMs = 0;
  const liveness = {
    now: () => livenessStartedAt + livenessElapsedMs,
    uptimeSeconds: () => livenessUptimeAtStart + livenessElapsedMs / 1_000,
    /* A one-time resume cost makes lifetime CPU look active. Holding this
       value flat makes the recent observation window the deciding evidence. */
    processCpuMs: () => 20_000,
  };
  const spawns: string[] = [];
  const ports = stagePorts(stage, spawns, { liveness, autonomousStopClient: client }) as PipelinePorts & {
    advanceWallClock(ms: number): void;
  };

  try {
    savePipelines([]);
    const created = await createPipelineFromRequest({
      task: "Recover the CPU-flat stage",
      spec: "AC1",
      repoDir: stage.worktreeDir,
      src: stage.transcript,
      stages: [{
        id: "build",
        kind: "run",
        role: { roleId: "builder" },
        access: "read-write",
        ["prompt"]: "Build the scoped change",
        next: null,
      }],
    } as never, ports);
    if (!created.pipeline) throw new Error(created.error ?? "pipeline creation was unavailable");
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running" });

    await bindStructuredDeliveryQueue([], { registry: stage.registry, client });
    ports.advanceWallClock(6 * 60_000);

    /* The first production liveness read records the baseline. Even with the
       pipeline grace already spent, no host may retire before the full recent
       CPU window exists. */
    await tickPipelines([], ports);
    livenessElapsedMs = LIVENESS_CPU_PROGRESS_WINDOW_MS - 1;
    await tickPipelines([], ports);
    expect(procBackend.pidAlive(stage.child.pid)).toBe(true);
    expect(stage.registry.readOnlySnapshot().entries[`claude:${stage.key.sessionId}`]).toMatchObject({
      status: "live",
      structuredHost: { process: { pid: stage.child.pid } },
    });
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running" });

    livenessElapsedMs = LIVENESS_CPU_PROGRESS_WINDOW_MS;
    const recent = await conversationTurnLiveness(stage.registry, stage.conversationId, liveness);
    expect(recent).toMatchObject({ state: "severed", hostEvidence: { cpuProgress: {
      consumedMs: 0,
      observedMs: LIVENESS_CPU_PROGRESS_WINDOW_MS,
    } } });
    expect(recent?.reason).toContain(`latest ${LIVENESS_CPU_PROGRESS_WINDOW_MS / 1_000}s`);
    await tickPipelines([], ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerWait?.condition.kind).toBe("host_death");
    expect(spawns).toHaveLength(1);
    ports.advanceWallClock(60_000);
    await tickPipelines([], ports);

    expect(procBackend.pidAlive(stage.child.pid)).toBe(false);
    expect(stage.registry.readOnlySnapshot().entries[`claude:${stage.key.sessionId}`]).toMatchObject({
      status: "dead",
      structuredHost: null,
    });
    const parked = loadPipelines()[0]!;
    expect(parked.state).toBe("running");
    expect(parked.runs[0]!.attempts[0]).toMatchObject({ state: "failed" });
    await tickPipelines([], ports);
    expect(spawns).toHaveLength(2);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
    expect(loadPipelines()[0]!.runs[0]!.attempts[1]).toMatchObject({
      n: 2,
      launchId: "replacement-1",
    });
  } finally {
    stage.child.kill();
    await stage.child.exited;
    await bindStructuredDeliveryQueue([], { registry: stage.registry, client: null });
    journal.close();
  }
});

test.each(["agent", "operator", "unknown"] as const)("a severed stage retries only an authenticated automatic kill (origin=%s) (#1282)", async (origin) => {
  const stage = severedStage();
  const journal = new RuntimeJournal(path.join(path.dirname(stage.transcript), "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  const spawns: string[] = [];
  const ports = stagePorts(stage, spawns, { runtimeClient: client }) as PipelinePorts & { advanceWallClock(ms: number): void };

  try {
    /* 0. A pipeline whose one stage is running on that host, provisioned and
       spawned through the engine's own path. */
    savePipelines([]);
    const created = await createPipelineFromRequest({
      task: "Ship the severed stage",
      spec: "AC1",
      repoDir: stage.worktreeDir,
      src: stage.transcript,
      stages: [{
        id: "build",
        kind: "run",
        role: { roleId: "builder" },
        access: "read-write",
        ["prompt"]: "Build the scoped change",
        next: null,
      }],
    } as never, ports);
    if (!created.pipeline) throw new Error(created.error ?? "pipeline creation was unavailable");
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({
      state: "running",
      conversationId: stage.conversationId,
      launchId: stage.launchId,
      paneId: null,
    });

    /* The journal retains authorship at admission; an operator stop or an
       older receipt with unknown authorship must fence automatic recovery. */
    journal.executeOperation({
      kind: "kill",
      operationId: "kill-severed-stage",
      idempotencyKey: "kill-severed-stage",
      conversationId: stage.conversationId,
      sessionKey: stage.key,
      ...(origin === "agent" ? { origin: { kind: "agent" as const, conversationId: stage.conversationId } }
        : origin === "operator" ? { origin: { kind: "operator" as const } } : {}),
    });
    await bindStructuredDeliveryQueue([], { registry: stage.registry, client });

    await settles(
      () => journal.operationResult("kill-severed-stage")?.receipt.status === "delivered",
      "the kill operation",
    );
    /* 2. The process is gone and the row retired, so the registry stops
       claiming a host for this conversation. */
    await settles(() => !procBackend.pidAlive(stage.child.pid), "the reaped host process");
    expect(stage.registry.readOnlySnapshot().entries[`claude:${stage.key.sessionId}`]).toMatchObject({
      status: "dead",
      structuredHost: null,
    });

    /* 3. The pipeline tick, reading host liveness through its own port. */
    ports.advanceWallClock(6 * 60_000);
    await tickPipelines([], ports);
    if (origin !== "agent") {
      const held = loadPipelines()[0]!;
      expect(held.state).toBe(origin === "operator" ? "needs_decision" : "running");
      expect(held.stateDetail).toBe(origin === "operator"
        ? "provider recovery cancelled by operator stop; waiting for operator decision"
        : "automatic recovery is waiting for durable operator-stop evidence");
      ports.advanceWallClock(10 * 60_000);
      await tickPipelines([], ports);
      expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
      expect(spawns).toHaveLength(1);
      return;
    }
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerWait?.condition.kind).toBe("host_death");
    expect(spawns).toHaveLength(1);
    ports.advanceWallClock(60_000);
    await tickPipelines([], ports);

    const parked = loadPipelines()[0]!;
    expect(parked.state).toBe("running");
    expect(parked.runs[0]!.attempts[0]).toMatchObject({ state: "failed" });

    /* The bounded host-death recovery replaces the failed attempt itself. */
    expect(parked.state).not.toBe("closed");

    await tickPipelines([], ports);

    /* 5. Exactly one replacement attempt for the severed one. */
    expect(spawns).toHaveLength(2);
    const resumed = loadPipelines()[0]!;
    expect(resumed.state).not.toBe("closed");
    expect(resumed.runs[0]!.attempts).toHaveLength(2);
    expect(resumed.runs[0]!.attempts[1]).toMatchObject({ n: 2, launchId: "replacement-1" });
  } finally {
    stage.child.kill();
    await stage.child.exited;
    await bindStructuredDeliveryQueue([], { registry: stage.registry, client: null });
    journal.close();
  }
});

test.each(["busy", "terminal"] as const)(
  "a stage whose host is gone and whose transcript cannot be read is never retried on a stale %s turn word",
  async (recordedTurn) => {
    /* The same seams as the sequence above, with one fact removed: the
       transcript cannot be parsed. What remains is a row that still reads
       `live`, a pid the machine no longer runs, and a word claiming a turn is
       in flight or finished. Under the reading this replaced, the missing pid
       alone answered `severed`, the tick spent the dead-host grace and failed
       the attempt, and `retry-stage` re-ran a step that may have completed
       before the process ever went away. Nothing separates that from a turn cut
       off mid-work, so nothing happens: the attempt keeps running and no
       replacement is spawned (#1281). */
    const stage = severedStage({
      body: UNREADABLE_TRANSCRIPT,
      recordedTurn,
      hostProcess: { pid: 2_000_000_005, startIdentity: "pre-restart-host" },
    });
    const spawns: string[] = [];
    const ports = stagePorts(stage, spawns) as PipelinePorts & { advanceWallClock(ms: number): void };

    savePipelines([]);
    const created = await createPipelineFromRequest({
      task: "Ship the unreadable stage",
      spec: "AC1",
      repoDir: stage.worktreeDir,
      src: stage.transcript,
      stages: [{
        id: "build",
        kind: "run",
        role: { roleId: "builder" },
        access: "read-write",
        ["prompt"]: "Build the scoped change",
        next: null,
      }],
    } as never, ports);
    if (!created.pipeline) throw new Error(created.error ?? "pipeline creation was unavailable");
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running" });

    /* Well past the grace a genuinely dead host is failed after. */
    ports.advanceWallClock(6 * 60_000);
    await tickPipelines([], ports);

    const held = loadPipelines()[0]!;
    expect(held.runs[0]!.attempts[0]).toMatchObject({ state: "running" });
    expect(held.runs[0]!.attempts).toHaveLength(1);
    expect(held.state).not.toBe("needs_decision");
    expect(spawns).toHaveLength(1);
  },
);

/**
 * A structured stage whose agent is the given live process, mid-turn, with its
 * writer claimed by `claimOwner`: the Viewer process that hosts the stream.
 * Host evidence, the stops and the survivor reading are production's own.
 */
async function streamedStage(directory: string, agent: { pid: number }, claimOwner: { pid: number; startIdentity: string | null }) {
  const worktreeDir = path.join(directory, "worktree");
  fs.mkdirSync(worktreeDir, { recursive: true });
  const agentIdentity = captureProcessIdentity(agent.pid);
  if (!agentIdentity.startIdentity || !agentIdentity.bootEpoch) throw new Error("the agent stand-in has no complete identity");
  const agentAlive = () => processIdentityStatus(agentIdentity) === "alive";
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sessionId = crypto.randomUUID();
  const transcript = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(transcript, OPEN_TURN_TRANSCRIPT);
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd: worktreeDir, transport: "structured", accountId: null });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const key = { engine: "claude" as const, sessionId };
  const settled = registry.settleSpawn(begun.receipt.launchId, {
    key, artifactPath: transcript, cwd: worktreeDir, accountId: null, status: "live", host: null,
    structuredHost: {
      kind: "claude-broker",
      endpoint: `stdio:${agent.pid}`,
      process: agentIdentity,
      eventCursor: 0,
      protocolVersion: "test",
      writerClaimEpoch: 1,
      activeTurnRef: "open-turn",
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(claimOwner)}`, pendingAction: null,
  });
  if (settled.kind !== "settled") throw new Error("structured conversation was unavailable");
  setAgentRegistryForTests(registry);
  const stage = {
    registry, worktreeDir, transcript, launchId: begun.receipt.launchId, key,
    conversationId: settled.conversation.id, child: { pid: agent.pid, kill: () => {} },
  };
  const spawns: string[] = [];
  const agentAliveAtReplacement: boolean[] = [];
  let interrupted: "dead" | null = null;
  const base = stagePorts(stage as ReturnType<typeof severedStage>, spawns) as PipelinePorts & { advanceWallClock(ms: number): void };
  const ports: PipelinePorts & { advanceWallClock(ms: number): void } = {
    ...base,
    /* The runtime's reading of the host: running until the stream is lost. */
    conversationTurnInterrupted: async () => interrupted,
    restartRecoveryBootStartedAt: () => Date.now() - 60 * 60_000,
    stopInterruptedStageAgent: undefined,
    /* The production stop, with no structured control channel in this process. */
    stopStageAgent: (target, options) => stopPipelineStageAgent(target, { automatic: options?.automatic }),
    stageHostResident: defaultPipelinePorts().stageHostResident,
    conversationHostEnded: defaultPipelinePorts().conversationHostEnded,
    /* The machine's own CPU pressure decides nothing in this case. */
    cpuPressureHold: () => null,
    /* No runtime host answers in this process; the operator asked for no stop. */
    conversationOperatorStopped: async () => false,
    spawnAgent: async (input, onReserved) => {
      if (spawns.length > 0) agentAliveAtReplacement.push(agentAlive());
      return base.spawnAgent(input, onReserved);
    },
  };

  savePipelines([]);
  const created = await createPipelineFromRequest({
    task: "Build behind a scope-wrapped step", spec: "AC1", repoDir: worktreeDir, src: transcript,
    stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, access: "read-write", ["prompt"]: "Build it", next: null }],
  } as never, ports);
  if (!created.pipeline) throw new Error(created.error ?? "pipeline creation was unavailable");
  await tickPipelines([], ports);
  await tickPipelines([], ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running", conversationId: stage.conversationId });
  return {
    stage, ports, spawns, agentIdentity, agentAlive, agentAliveAtReplacement,
    row: () => registry.readOnlySnapshot().entries[`claude:${sessionId}`]!,
    /* The row turns `dead` with the agent's identity still recorded, as a host
       publishes it before its reap. */
    loseStream: async () => {
      registry.upsert({ ...registry.readOnlySnapshot().entries[`claude:${sessionId}`]!, status: "dead" });
      interrupted = "dead";
      expect(await ports.stageHostResident({ stageId: "build", attempt: 1, launchId: stage.launchId,
        conversationId: stage.conversationId, agentPath: transcript, paneId: null })).toBe(true);
      expect(await defaultPipelinePorts().conversationHostProcess!(stage.conversationId)).toMatchObject({ state: "alive", pid: agent.pid });
    },
  };
}

/**
 * #2790, end to end through the pipeline's own recovery. The stage's agent is
 * a real process. While its turn is open, one of its descendants moves into a
 * transient user scope of its own (`systemd-run --user --scope`, the wrapper
 * the incident's build steps ran under; `setsid` where no user manager runs)
 * and that scope ends. Nothing may treat that as the agent going away. Then
 * the stream is lost while the agent and the Viewer that hosts it keep
 * running. The recovery must end that process by its recorded identity before
 * it starts the replacement, so two writers never share the worktree.
 */
test("a descendant's transient scope ending leaves the stage alone, and a lost stream stops the live agent before its replacement (#2790)", async () => {
  const directory = fs.mkdtempSync(path.join(isolated, "scope-descendant-"));
  const descendantFile = path.join(directory, "descendant.pid");
  const scoped = Bun.which("systemd-run") && Bun.spawnSync(["systemd-run", "--user", "--scope", "--quiet", "--collect", "--", "true"],
    { stdout: "ignore", stderr: "ignore", timeout: 5_000 }).exitCode === 0;
  const wrapper = scoped ? "systemd-run --user --scope --quiet --collect --" : "setsid";
  const agent = Bun.spawn(["bash", "-c",
    `${wrapper} sleep 1 & d=$!; echo "$d" > "$1"; wait "$d" || exit 1; echo ended > "$1.ended"; exec sleep 300`,
    "agent", descendantFile], { stdout: "ignore", stderr: "ignore" });
  const cgroupOf = (pid: number) => { try { return fs.readFileSync(`/proc/${pid}/cgroup`, "utf8"); } catch { return null; } };
  try {
    /* This process stands in for the Viewer that still owns the writer. */
    const s = await streamedStage(directory, agent, captureProcessIdentity(process.pid));

    /* 1. The descendant runs in a scope of its own, and that scope ends. */
    await settles(() => fs.existsSync(descendantFile), "the descendant's start");
    const descendant = Number(fs.readFileSync(descendantFile, "utf8").trim());
    if (scoped) {
      await settles(() => cgroupOf(descendant) !== cgroupOf(agent.pid) || !fs.existsSync(`/proc/${descendant}`), "the descendant's move");
    }
    for (let attempt = 0; attempt < 100 && !fs.existsSync(`${descendantFile}.ended`); attempt += 1) await Bun.sleep(30);
    expect(fs.existsSync(`${descendantFile}.ended`)).toBe(true);
    await Bun.sleep(1_100);
    await tickPipelines([], s.ports);
    expect(s.agentAlive()).toBe(true);
    expect(s.row()).toMatchObject({ status: "live", structuredHost: { process: s.agentIdentity } });
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running" });

    /* 2. The stream is lost; the agent and its Viewer are not. */
    await s.loseStream();
    await tickPipelines([], s.ports);
    await tickPipelines([], s.ports);

    expect(s.agentAlive()).toBe(false);
    expect(s.agentAliveAtReplacement).toEqual([false]);
    const replaced = loadPipelines()[0]!;
    expect(replaced.runs[0]!.attempts).toHaveLength(2);
    expect(replaced.runs[0]!.attempts[0]!.error).toContain("exit: status unavailable; stopped by pipeline-stage-stop");
    expect(replaced.runs[0]!.attempts[0]!.error).toContain("its agent process was still running and Delegatus stopped it by its recorded identity; replaced by a fresh stage attempt");
  } finally {
    try { agent.kill("SIGKILL"); } catch { /* gone */ }
    await Promise.race([agent.exited, Bun.sleep(2_000)]);
  }
}, 30_000);

/**
 * The same lost stream with the Viewer gone too: the engine outlived the
 * restart, and it can still finish its turn and call its tools (#5525). It
 * keeps its in-flight grace, whatever the recovery sees meanwhile, and is
 * stopped once that ends. Its own conversation goes on only after the process
 * is gone, and no fresh attempt ever starts beside it.
 */
test("an engine that outlived its Viewer keeps its grace, is stopped after it, and never has a second writer beside it", async () => {
  const directory = fs.mkdtempSync(path.join(isolated, "orphaned-engine-"));
  const agent = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const realNow = Date.now;
  let offsetMs = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
  try {
    /* The Viewer generation that hosted the stream; a pid no machine hands out. */
    const s = await streamedStage(directory, agent, { pid: 2_000_000_119, startIdentity: "gone-viewer" });
    const cutAt = new Date(Date.now()).toISOString();
    const agentAliveAtResume: boolean[] = [];
    const stop = s.ports.stopOrphanedStageHost!;
    const observations: Awaited<ReturnType<typeof stop>>[] = [];
    s.ports.stopOrphanedStageHost = async id => {
      const result = await stop(id);
      observations.push(result);
      return result;
    };
    s.ports.conversationRestartCut = async () => ({ recordedAt: cutAt }) as never;
    s.ports.resumeSeveredTurn = async () => { agentAliveAtResume.push(s.agentAlive()); return true; };
    await s.loseStream();

    await tickPipelines([], s.ports);
    const first = observations[0];
    if (first?.state !== "grace") throw new Error("the first orphan observation must hold the engine");
    const { until } = first;
    expect(until - Date.parse(cutAt)).toBeGreaterThanOrEqual(ORPHANED_HOST_IN_FLIGHT_GRACE_MS);
    expect(until).toBeLessThanOrEqual(Date.now() + ORPHANED_HOST_IN_FLIGHT_GRACE_MS);
    expect(loadPipelines()[0]!.stateDetail).toContain(new Date(until).toISOString());
    // Later ticks must keep the original deadline.
    observations.length = 0;
    offsetMs = until - realNow() - 30_000;
    await tickPipelines([], s.ports);
    expect(observations.at(-1)).toMatchObject({ state: "grace", until });
    expect(s.agentAlive()).toBe(true);
    expect(loadPipelines()[0]).toMatchObject({ state: "running", runs: [{ attempts: [{ state: "running" }] }] });
    expect(agentAliveAtResume).toEqual([]);

    offsetMs = until - realNow() + 1_000;
    for (let tick = 0; tick < 3; tick += 1) await tickPipelines([], s.ports);
    expect(s.agentAlive()).toBe(false);
    expect(observations).toContainEqual({ state: "stopped" });
    expect(agentAliveAtResume).toEqual([false]);
    expect(s.spawns).toHaveLength(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running", conversationId: s.stage.conversationId });
  } finally {
    clock.mockRestore();
    try { agent.kill("SIGKILL"); } catch { /* gone */ }
    await agent.exited;
  }
}, 30_000);

/**
 * #2790, through a real stream host, its real persistence and the pipeline's
 * own recovery. The engine's stream fails with a tool it started still
 * writing outside its process group, a tool that ignores SIGTERM. The host
 * captures the tool onto the row before its first signal and the engine
 * exits, so the row names a dead engine and a live captured writer. Nothing
 * may start the replacement attempt in that worktree until the writer is
 * proven gone: not while the host's own ladder is still in its SIGTERM grace,
 * and not after a ladder that ended with the writer still running.
 */
async function streamFaultStage(persistence: { terminationStop?: { graceMs: number; deadlineMs: number } }) {
  const directory = fs.mkdtempSync(path.join(isolated, "stream-fault-"));
  const worktreeDir = path.join(directory, "worktree");
  fs.mkdirSync(worktreeDir, { recursive: true });
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
  const tree = await orphanWriterTree({ stream: true, toolIgnoresTerm: true });
  const viewer = `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`;
  let host: Awaited<ReturnType<typeof ClaudeStreamBrokerHost.adopt>> | null = null;
  const stop = async () => {
    await host?.release().catch(() => undefined);
    await tree.stop();
  };
  try {
    const sessionId = crypto.randomUUID();
    const memoryEvents = new Map<string, unknown[]>();
    const deliveries = new Map<string, Array<{ entry: { id: string }; delivered: boolean }>>();
    host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: worktreeDir,
      deliveryLedger: {
        load: (id) => structuredClone(deliveries.get(id) ?? []) as never,
        recordQueued: (id, entry, disposition) => {
          deliveries.set(id, [...deliveries.get(id) ?? [], { entry: structuredClone(entry), disposition, delivered: false } as never]);
        },
        confirmDelivered: () => "accepted",
      },
      eventStore: {
        load: (id) => structuredClone(memoryEvents.get(id) ?? []) as never,
        append: (id, event) => { memoryEvents.set(id, [...memoryEvents.get(id) ?? [], structuredClone(event)]); },
      },
      readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      shutdownGraceMs: 50,
      spawnProcess: () => tree.child,
    });
    const transcript = path.join(directory, `${sessionId}.jsonl`);
    fs.writeFileSync(transcript, OPEN_TURN_TRANSCRIPT);
    const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd: worktreeDir, transport: "structured", accountId: null });
    if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
    const key = { engine: "claude" as const, sessionId };
    const settled = registry.settleSpawn(begun.receipt.launchId, {
      key, artifactPath: transcript, cwd: worktreeDir, accountId: null, status: "live", host: null,
      structuredHost: { ...claudeHostColumns(await host.health(), 1), activeTurnRef: "open-turn" },
      claimEpoch: 1, claimOwner: viewer, pendingAction: null,
    });
    if (settled.kind !== "settled") throw new Error("structured conversation was unavailable");
    expect(registry.readOnlySnapshot().entries[`claude:${sessionId}`]?.structuredHost?.process).toEqual(tree.engine);
    setAgentRegistryForTests(registry);
    await bindClaudeHostPersistence(registry, key, host, viewer, 1, "unhosted", persistence);
    return {
      registry, tree, host, key, worktreeDir, transcript, launchId: begun.receipt.launchId,
      conversationId: settled.conversation.id, row: () => registry.readOnlySnapshot().entries[`claude:${sessionId}`]!, stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function runStreamFaultRecovery(
  stage: Awaited<ReturnType<typeof streamFaultStage>>,
  termination: { graceMs?: number; deadlineMs?: number } = {},
) {
  const spawns: string[] = [];
  const toolAliveAtReplacement: boolean[] = [];
  let interrupted: "dead" | null = null;
  const base = stagePorts({ ...stage, child: { pid: stage.tree.engine.pid, kill: () => {} } } as unknown as ReturnType<typeof severedStage>,
    spawns) as PipelinePorts & { advanceWallClock(ms: number): void };
  const ports: PipelinePorts = {
    ...base,
    conversationTurnInterrupted: async () => interrupted,
    restartRecoveryBootStartedAt: () => Date.now() - 60 * 60_000,
    stopInterruptedStageAgent: undefined,
    /* The production stop, with no structured control channel in this process. */
    stopStageAgent: (target, options) => stopPipelineStageAgent(target, { automatic: options?.automatic, termination }),
    stageHostResident: defaultPipelinePorts().stageHostResident,
    stageHostTreeStillRunning: defaultPipelinePorts().stageHostTreeStillRunning,
    cpuPressureHold: () => null,
    conversationOperatorStopped: async () => false,
    spawnAgent: async (input, onReserved) => {
      if (spawns.length > 0) toolAliveAtReplacement.push(stage.tree.toolAlive());
      return base.spawnAgent(input, onReserved);
    },
  };
  savePipelines([]);
  const created = await createPipelineFromRequest({
    task: "Build with a detached tool", spec: "AC1", repoDir: stage.worktreeDir, src: stage.transcript,
    stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, access: "read-write", ["prompt"]: "Build it", next: null }],
  } as never, ports);
  if (!created.pipeline) throw new Error(created.error ?? "pipeline creation was unavailable");
  await tickPipelines([], ports);
  await tickPipelines([], ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running", conversationId: stage.conversationId });

  /* The stream fails; the host captures the tool and its stop ends the engine. */
  void stage.host.send({ id: "stream-fault-turn", text: "run the build" }).catch(() => undefined);
  await settles(() => !stage.tree.engineAlive(), "the engine's exit");
  expect(stage.row().structuredTerminationSurvivors).toContainEqual(stage.tree.tool);
  expect(stage.tree.toolAlive()).toBe(true);
  interrupted = "dead";
  await tickPipelines([], ports);
  await tickPipelines([], ports);
  return { spawns, toolAliveAtReplacement, ports };
}

test("a stream fault's captured writer is ended before the replacement attempt starts, inside the host's SIGTERM grace (#2790)", async () => {
  const stage = await streamFaultStage({});
  try {
    const { spawns, toolAliveAtReplacement } = await runStreamFaultRecovery(stage);
    expect(toolAliveAtReplacement).toEqual([false]);
    expect(spawns).toHaveLength(2);
    expect(stage.tree.toolAlive()).toBe(false);
    expect(await stage.tree.stillWriting()).toBe(false);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
  } finally {
    await stage.stop();
  }
}, 30_000);

test("a captured writer that outlives every ladder holds the stage: no replacement starts while it writes (#2790)", async () => {
  const incomplete = { graceMs: 60_000, deadlineMs: 300 };
  const stage = await streamFaultStage({ terminationStop: incomplete });
  try {
    const { spawns, toolAliveAtReplacement, ports } = await runStreamFaultRecovery(stage, incomplete);
    expect(toolAliveAtReplacement).toEqual([]);
    expect(spawns).toHaveLength(1);
    expect(stage.tree.toolAlive()).toBe(true);
    expect(await stage.tree.stillWriting()).toBe(true);
    const held = loadPipelines()[0]!;
    expect(held.runs[0]!.attempts).toHaveLength(1);
    expect(held.runs[0]!.attempts[0]!.unresolvedTermination?.survivors).toContainEqual(
      expect.objectContaining({ pid: stage.tree.tool.pid, startIdentity: stage.tree.tool.startIdentity }));
    expect(stage.row().structuredTerminationSurvivors).toContainEqual(stage.tree.tool);
    await tickPipelines([], ports);
    expect(spawns).toHaveLength(1);
  } finally {
    await stage.stop();
  }
}, 30_000);

async function detachedStageWriter() {
  const tree = await orphanWriterTree();
  try {
    const stage = severedStage({ hostProcess: { ...tree.engine, startIdentity: tree.engine.startIdentity! } });
    const target = { stageId: "build", attempt: 1, launchId: stage.launchId, conversationId: stage.conversationId,
      agentPath: stage.transcript, paneId: null };
    const row = () => stage.registry.readOnlySnapshot().entries[`claude:${stage.key.sessionId}`]!;
    const blocking = () => defaultPipelinePorts().stageHostTreeStillRunning!([stage.conversationId]);
    const exit = async () => {
      await stopFixtureIdentity(tree.engine);
      await settles(() => processIdentityStatus(tree.engine) === "dead", "the engine's exit");
      stage.registry.upsert({ ...row(), status: "dead", structuredHost: { ...row().structuredHost!, exitProcess: tree.engine } });
      expect(await tree.stillWriting()).toBe(true);
    };
    return { stage, tree, target, row, blocking, exit };
  } catch (error) {
    await tree.stop();
    throw error;
  }
}

test.each(["captured", "reused pid"] as const)(
  "after the stage engine exits, a detached writer is stopped only by its recorded identity (%s)", async scenario => {
    const { stage, tree, target, blocking, exit } = await detachedStageWriter();
    try {
      const reused = scenario === "reused pid";
      const recorded = reused ? { ...tree.tool, startIdentity: `${tree.tool.startIdentity}-previous` } : tree.tool;
      expect(stage.registry.recordStructuredTerminationSurvivors(stage.key, tree.engine, [recorded])).toBe(true);
      await exit();
      if (reused) expect(blocking()).toBeNull();
      else expect(blocking()).toContain(String(tree.tool.pid));
      const signals: number[] = [];
      const stopped = await stopSettledPipelineStageWriter(target, { client: null, termination: {
        signal(pid, signal) {
          signals.push(pid);
          if (pid === tree.tool.pid && tree.toolAlive()) process.kill(pid, signal);
        },
      } });
      expect(signals).toEqual(reused ? [] : [tree.tool.pid]);
      expect(tree.toolAlive()).toBe(reused);
      expect(stopped.outcome).toBe(reused ? "not-running" : "stopped");
      expect(blocking()).toBeNull();
    } finally { await tree.stop(); }
  }, 20_000,
);

test.skipIf(process.platform !== "linux").each([
  "next stage", "explicit stop", "runtime switch", "reused root", "old boot", "old boot without root",
  "new owner", "missing root", "new operation",
] as const)(
  "after the stage engine exits, only its scope still holds the detached writer (%s)", async scenario => {
    const { stage, tree, target, row, blocking, exit } = await detachedStageWriter();
    const exists = fs.existsSync;
    const files = spyOn(fs, "existsSync");
    try {
      await exit();
      const oldBoot = scenario === "old boot" || scenario === "old boot without root";
      const scope = { unit: "delegatus-agent-claude-0123456789ab.scope",
        bootEpoch: oldBoot ? "previous-boot" : tree.engine.bootEpoch! };
      const root = scenario === "reused root" ? { ...tree.tool, startIdentity: `${tree.tool.startIdentity}-previous` } : tree.engine;
      const missing = scenario === "missing root" || scenario === "old boot without root";
      stage.registry.upsert({ ...row(), structuredHostOperationId: stage.launchId, structuredHost: { ...row().structuredHost!,
        process: missing ? null : root, exitProcess: missing ? undefined : root, scope } });
      // Model systemd's transient file and collection for this unit alone.
      // Both the engine and its detached writer are real.
      const unitFile = `/run/user/${process.getuid?.()}/systemd/transient/${scope.unit}`;
      files.mockImplementation(file => file === unitFile ? tree.toolAlive() : exists(file));
      const units: string[] = [];
      const signals: number[] = [];
      const probes: import("./engine").StageStopProbes = { client: null, termination: {
        signal: pid => { signals.push(pid); },
        stopScope: async (unit, options) => {
          await options.authorizeAsync?.();
          if (scenario === "new owner") {
            stage.registry.upsert({ ...row(), claimEpoch: 2, claimOwner: "structured-host:replacement",
              structuredHost: { ...row().structuredHost!, writerClaimEpoch: 2 } });
          }
          if (scenario === "new operation") stage.registry.upsert({ ...row(), structuredHostOperationId: "replacement" });
          options.authorize();
          expect(unit).toEqual(scope);
          units.push(unit.unit);
          await stopFixtureIdentity(tree.tool);
        },
      } };
      expect(await stopPipelineStageAgent(target, { ...probes, automatic: true })).toEqual({ outcome: "not-running" });
      expect(tree.toolAlive()).toBe(true);
      expect(units).toEqual([]);
      if (oldBoot) expect(blocking()).toBeNull();
      else expect(blocking()).toContain(scope.unit);
      const stopped = scenario === "explicit stop" ? await stopPipelineStageAgent(target, probes)
        : scenario === "runtime switch" ? await stopPipelineStageAgent(target, { ...probes, automatic: true, endExitedScope: true })
        : await stopSettledPipelineStageWriter(target, probes);
      const spared = scenario === "reused root" || oldBoot || scenario === "new owner"
        || scenario === "missing root" || scenario === "new operation";
      expect(signals).toEqual([]);
      expect(units).toEqual(spared ? [] : [scope.unit]);
      expect(tree.toolAlive()).toBe(spared);
      if (scenario === "missing root" || scenario === "new operation") {
        expect(stopped).toMatchObject({ outcome: "failed", error: expect.stringContaining(
          scenario === "missing root" ? "no host process" : "no longer owns") });
        expect(blocking()).toContain(scope.unit);
        await stopFixtureIdentity(tree.tool);
        expect(blocking()).toBeNull();
      } else if (scenario === "new owner") {
        expect(stopped).toMatchObject({ outcome: "failed", error: expect.stringContaining("structured scope target changed") });
        expect(row()).toMatchObject({ claimEpoch: 2, structuredHost: { scope } });
      } else if (scenario === "reused root") {
        expect(stopped).toMatchObject({ outcome: "failed", error: expect.stringContaining("host has changed") });
        expect(blocking()).toContain(scope.unit);
      } else {
        expect(stopped.outcome).toBe(spared ? "not-running" : "stopped");
        expect(blocking()).toBeNull();
      }
    } finally {
      files.mockRestore();
      await tree.stop();
    }
  }, 20_000,
);

test.skipIf(process.platform !== "linux").each(["before the stop", "with a captured writer", "during the stop"] as const)(
  "an exited stage cannot stop a successor that resumed %s", async when => {
    const { stage, tree, target, row, blocking, exit } = await detachedStageWriter();
    const exists = fs.existsSync;
    const files = spyOn(fs, "existsSync");
    let next: Awaited<ReturnType<typeof orphanWriterTree>> | undefined;
    try {
      await exit();
      next = await orphanWriterTree();
      await stopFixtureIdentity(next.engine);
      const successor = next;
      const scope = { unit: "delegatus-agent-original.scope", bootEpoch: tree.engine.bootEpoch! };
      const resumed = { unit: "delegatus-agent-resumed.scope", bootEpoch: successor.engine.bootEpoch! };
      stage.registry.upsert({ ...row(), structuredHostOperationId: stage.launchId, structuredHost: { ...row().structuredHost!, scope } });
      const directory = `/run/user/${process.getuid?.()}/systemd/transient/`;
      files.mockImplementation(file => file === directory + scope.unit ? tree.toolAlive()
        : file === directory + resumed.unit ? successor.toolAlive() : exists(file));
      const resume = () => {
        const request = beginLegacySpawnFixture(stage.registry, { engine: "claude", transport: "structured",
          cwd: stage.worktreeDir, accountId: null, conversationId: stage.conversationId, purpose: "resume-successor" });
        if (request.kind !== "created") throw new Error("resume was refused");
        const sessionId = [8, 4, 4, 4, 12].map(size => "2".repeat(size)).join("-");
        const key = { engine: "claude" as const, sessionId };
        const artifactPath = path.join(path.dirname(stage.transcript), `${key.sessionId}.jsonl`);
        fs.writeFileSync(artifactPath, "");
        const result = stage.registry.settleSpawn(request.receipt.launchId, { ...row(), key, artifactPath,
          structuredTerminationSurvivors: when === "with a captured writer" ? [successor.tool] : [],
          structuredHostOperationId: request.receipt.launchId, structuredHost: { ...row().structuredHost!,
            process: successor.engine, exitProcess: successor.engine, scope: resumed } });
        if (result.kind !== "settled") throw new Error("resume did not settle");
        expect(result.conversation.generations).toHaveLength(2);
        expect(result.conversation.generations.at(-1)?.id).toBe(sessionId);
      };
      if (when !== "during the stop") resume();
      const commands: string[] = [];
      const probes: import("./engine").StageStopProbes = { client: null, termination: {
        signal: pid => { commands.push(String(pid)); },
        stopScope: async (unit, options) => {
          await options.authorizeAsync?.();
          if (when === "during the stop") resume();
          options.authorize();
          commands.push(unit.unit);
        },
      } };
      const result = when !== "during the stop" ? await stopSettledPipelineStageWriter(target, probes)
        : await stopPipelineStageAgent(target, probes);
      expect(commands).toEqual([]);
      expect(result).toMatchObject({ outcome: "failed", error: expect.stringContaining("no longer owns") });
      expect(blocking()).toContain(scope.unit);
      expect(tree.toolAlive()).toBe(true);
      expect(successor.toolAlive()).toBe(true);
      await stopFixtureIdentity(tree.tool);
      expect(blocking()).toContain(when === "with a captured writer" ? String(successor.tool.pid) : resumed.unit);
    } finally {
      files.mockRestore();
      await tree.stop();
      await next?.stop();
    }
  }, 20_000,
);

test.skipIf(process.platform !== "linux").each(["dead registry row", "terminal transcript"] as const)(
  "close keeps a failed scope stop visible despite a %s until collection", async evidence => {
    const fixture = await passedStageWithCapturedTree([], () => async () => ({ outcome: "not-running" }));
    const { stage, ports, rowKey, root } = fixture;
    const exists = fs.existsSync;
    const files = spyOn(fs, "existsSync");
    try {
      await stopFixtureIdentity(root);
      await stopFixtureIdentity(fixture.helperIdentity);
      await Promise.all([stage.child.exited, fixture.helper.exited]);
      const entry = stage.registry.readOnlySnapshot().entries[rowKey]!;
      const scope = { unit: "delegatus-agent-close.scope", bootEpoch: root.bootEpoch! };
      stage.registry.upsert({ ...entry, status: "dead", structuredHostOperationId: stage.launchId,
        structuredHost: { ...entry.structuredHost!, exitProcess: root, scope } });
      let loaded = true;
      const unitFile = `/run/user/${process.getuid?.()}/systemd/transient/${scope.unit}`;
      files.mockImplementation(file => file === unitFile ? loaded : exists(file));
      ports.stageHostResident = evidence === "dead registry row" ? defaultPipelinePorts().stageHostResident : async () => true;
      ports.durableTurnEvidence = async () => ({ turn: "terminal", message: null, terminalProviderMessage: fixture.turnEnd });
      let tries = 0;
      ports.stopStageAgent = target => stopPipelineStageAgent(target, { client: null, termination: {
        signal: () => { throw new Error("unexpected signal"); },
        stopScope: async (unit, options) => {
          await options.authorizeAsync?.();
          options.authorize();
          expect(unit).toEqual(scope);
          if (++tries === 1) throw new Error("agent scope survived termination");
          loaded = false;
        },
      } });
      const close = async () => {
        expect((await patchPipeline(loadPipelines()[0]!.id, { action: "close" }, ports)).error).toBeUndefined();
        await drainStageActivations(ports);
        return loadPipelines()[0]!;
      };
      const failed = await close();
      expect(failed.closeReport?.alreadyStopped).toEqual([]);
      expect(failed.closeReport?.stillRunning).toHaveLength(1);
      expect(failed.stateDetail).toContain("agent scope survived termination");
      expect(ports.stageHostTreeStillRunning!([stage.conversationId])).toContain(scope.unit);
      const confirmed = await close();
      expect(tries).toBe(2);
      expect(confirmed.closeReport?.stopped).toHaveLength(1);
      expect(confirmed.closeReport?.stillRunning).toEqual([]);
      expect(ports.stageHostTreeStillRunning!([stage.conversationId])).toBeNull();
    } finally {
      files.mockRestore();
      await fixture.cleanup();
    }
  }, 30_000,
);

/* #2790: the launch itself is the last fence. A replacement reserved by a
   path that read the old host as gone (here a stop that answers
   `not-running`) still finds the process a stop captured from that host's
   tree on its registry row, and starts no agent in the same worktree until
   it is gone. The earlier attempt is settled, so the gate ends that process
   itself, by its recorded identity, instead of waiting on a manual kill. */
test("a new attempt does not launch while a process captured from the earlier attempt's host may still run (#2790)", async () => {
  const stage = severedStage();
  const captured = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const capturedIdentity = captureProcessIdentity(captured.pid);
  try {
    const spawns: string[] = [];
    const capturedAtReplacement: string[] = [];
    let interrupted: "dead" | null = null;
    const base = stagePorts(stage, spawns) as PipelinePorts & { advanceWallClock(ms: number): void };
    const ports: PipelinePorts = {
      ...base,
      conversationTurnInterrupted: async () => interrupted,
      restartRecoveryBootStartedAt: () => Date.now() - 60 * 60_000,
      stopInterruptedStageAgent: undefined,
      stageHostTreeStillRunning: defaultPipelinePorts().stageHostTreeStillRunning,
      stopSettledStageWriter: defaultPipelinePorts().stopSettledStageWriter,
      cpuPressureHold: () => null,
      conversationOperatorStopped: async () => false,
      spawnAgent: async (input, onReserved) => {
        if (spawns.length > 0) capturedAtReplacement.push(processIdentityStatus(capturedIdentity));
        return base.spawnAgent(input, onReserved);
      },
    };
    savePipelines([]);
    const created = await createPipelineFromRequest({
      task: "Build after a captured writer", spec: "AC1", repoDir: stage.worktreeDir, src: stage.transcript,
      stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, access: "read-write", ["prompt"]: "Build it", next: null }],
    } as never, ports);
    if (!created.pipeline) throw new Error(created.error ?? "pipeline creation was unavailable");
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running", conversationId: stage.conversationId });

    /* The host's stop captured a tool, ended the engine and lost its stream. */
    const rowKey = `claude:${stage.key.sessionId}`;
    const root = stage.registry.readOnlySnapshot().entries[rowKey]!.structuredHost!.process!;
    expect(stage.registry.captureStructuredTerminationSurvivors(stage.key, root, [capturedIdentity])).not.toBeNull();
    stage.child.kill();
    await settles(() => processIdentityStatus(root) === "dead", "the engine's exit");
    stage.registry.upsert({ ...stage.registry.readOnlySnapshot().entries[rowKey]!, status: "dead" });
    interrupted = "dead";
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    const replaced = loadPipelines()[0]!;
    expect(replaced.runs[0]!.attempts[0]).toMatchObject({ n: 1, state: "failed" });
    expect(spawns).toHaveLength(2);
    expect(capturedAtReplacement).toEqual(["dead"]);
    expect(await Promise.race([captured.exited.then(() => "exited"), Bun.sleep(2_000).then(() => "running")])).toBe("exited");
    expect(replaced.runs[0]!.attempts.at(-1)).toMatchObject({ n: 2, state: "running", launchId: "replacement-1" });
    expect(replaced.stateDetail ?? "").not.toContain("waiting for an earlier stage agent");
  } finally {
    stage.child.kill();
    try { captured.kill("SIGKILL"); } catch { /* gone */ }
    await Promise.all([stage.child.exited, captured.exited]);
  }
}, 30_000);

/**
 * Lane 376bce9c, 2026-10-20: the fix stage passed and its host went idle. An
 * automatic retirement of that idle host captured its tree (the engine and
 * its two MCP children) onto the registry row, was then refused before its
 * first signal and left the capture behind. Nothing ever signalled the three
 * processes, so the review attempt that followed waited about an hour on
 * "processes … captured from its stopped host may still be running" until
 * the seat killed the conversation by hand.
 *
 * Here the row is real, the processes are real children of this test, and
 * the capture is written exactly as the refused retirement wrote it. The
 * earlier stage passed through the engine's own completion path.
 */
async function passedStageWithCapturedTree(spawns: string[], stop: (ports: PipelinePorts) => PipelinePorts["stopSettledStageWriter"],
  options: { earlierStage?: true; stageIsSource?: true; engineAfterPass?: import("@/lib/processIdentity").ProcessIdentity; frozenAt?: number; reusePlanIdentities?: true } = {}) {
  const stage = severedStage();
  const helper = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const helperIdentity = captureProcessIdentity(helper.pid);
  const rowKey = `claude:${stage.key.sessionId}`;
  /* With `earlierStage`, a plan stage runs first, hosted by a second agent of
     its own in the same worktree, and passes the same way. */
  const plan = options.earlierStage ? seatStructuredHost(stage.registry, stage.worktreeDir, options.reusePlanIdentities) : null;
  /* The turn ends after the report it carries. */
  const turnEnd = { text: "Done.", ts: (options.frozenAt ?? Date.now()) + 60_000 };
  const ended = new Set<string>();
  /* The lane belongs to the conversation that asked for it, never to its own
     stage agent: a source conversation is held for as long as its lane runs. */
  const source = path.join(path.dirname(stage.transcript), "lane-source.jsonl");
  fs.writeFileSync(source, "");
  const base = stagePorts(stage, spawns, { frozenAt: options.frozenAt ?? Date.now() }) as PipelinePorts & { advanceWallClock(ms: number): void };
  // Recreate an older lane that had already advanced past the plan host.
  // Expose the plan host to the launch gate once its surviving tree is recorded.
  let planTreeRecorded = false;
  const ports = {
    ...base,
    conversationIdForPath: (pathname: string) => pathname === source ? "conversation_lane-source" : base.conversationIdForPath(pathname),
    roleLookup: (roleId: string) => roleId === "builder" || roleId === "reviewer"
      ? { engine: "claude" as const, model: "opus", effort: "xhigh", access: "read-write" as const, promptScaffold: "Guidance" }
      : null,
    /* The stage commits on the lane's own branch. */
    exec: (command: string, args: string[], ...rest: unknown[]) => args[0] === "branch"
      ? { code: 0, stdout: `${loadPipelines()[0]?.branch ?? ""}\n`, stderr: "" }
      : (base.exec as (...all: unknown[]) => ReturnType<PipelinePorts["exec"]>)(command, args, ...rest),
    stageHostTermination: (target, input) => plan && !planTreeRecorded && target.conversationId === plan.conversationId
      ? { terminated: true, checked: 1 } : base.stageHostTermination!(target, input),
    stageHostTreeStillRunning: (ids: readonly string[]) => base.stageHostTreeStillRunning!(
      plan && !planTreeRecorded ? ids.filter(id => id !== plan.conversationId) : ids),
    conversationTurnInterrupted: async () => null,
    conversationOperatorStopped: async () => false,
    durableTurnEvidence: async (engine: "claude" | "codex", transcriptPath: string, ...rest: unknown[]) => ended.has(transcriptPath)
      ? { turn: "terminal" as const, message: turnEnd, lastRecordAt: turnEnd.ts }
      : await (base.durableTurnEvidence as (...args: unknown[]) => Promise<unknown>)(engine, transcriptPath, ...rest) as never,
    lastMessage: (item: { path: string }) => ended.has(item.path) ? turnEnd : null,
    /* The plan stage's agent launches first; the fix stage's is the stage
       this suite seated; anything later is a replacement no test starts. */
    spawnAgent: plan
      ? async (input: Parameters<PipelinePorts["spawnAgent"]>[0], onReserved: Parameters<PipelinePorts["spawnAgent"]>[1]) => {
        const host = spawns.length === 0 ? plan : spawns.length === 1 ? stage : null;
        if (!host) return await base.spawnAgent(input, onReserved);
        spawns.push(input.clientAttemptId);
        await onReserved({ launchId: host.launchId, conversationId: host.conversationId });
        return { launchId: host.launchId, conversationId: host.conversationId, sessionId: host.key.sessionId,
          ["transcript"]: host.transcript, paneId: null };
      }
      : base.spawnAgent,
  } as PipelinePorts & { advanceWallClock(ms: number): void };
  ports.stopSettledStageWriter = stop(ports);
  savePipelines([]);
  const created = await createPipelineFromRequest({
    task: "Fix, then review", spec: "AC1", repoDir: stage.worktreeDir, src: options.stageIsSource ? stage.transcript : source, publication: "internal",
    stages: [
      ...(plan ? [{ id: "plan", kind: "run", role: { roleId: "builder" }, access: "read-write", ["prompt"]: "Plan it", next: "fix" }] : []),
      { id: "fix", kind: "run", role: { roleId: "builder" }, access: "read-write", ["prompt"]: "Fix it", next: "review" },
      { id: "review", kind: "run", role: { roleId: "reviewer" }, access: "read-only", ["prompt"]: "Review it", next: null },
    ],
  } as never, ports);
  if (!created.pipeline) throw new Error(created.error ?? "pipeline creation was unavailable");
  /* Each stage reports and its turn ends; its host stays up, idle. */
  const pass = async (host: { conversationId: string; key: { sessionId: string }; transcript: string }) => {
    expect((await reportStageCompletion({ verdict: "pass", summary: "Done." },
      { kind: "agent", role: "builder", conversationId: host.conversationId }, ports)).error).toBeUndefined();
    const key = `claude:${host.key.sessionId}`;
    stage.registry.upsert({ ...stage.registry.readOnlySnapshot().entries[key]!, status: "idle" });
    ended.add(host.transcript);
  };
  const fixRun = plan ? 1 : 0;
  if (plan) {
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running", conversationId: plan.conversationId });
    await pass(plan);
    for (let tick = 0; tick < 6 && loadPipelines()[0]!.runs[1]?.attempts[0]?.state !== "running"; tick += 1) {
      await tickPipelines([endedTurnFor(plan.transcript, turnEnd.ts)], ports);
      ports.advanceWallClock(10_000);
    }
  } else {
    await tickPipelines([], ports);
    await tickPipelines([], ports);
  }
  expect(loadPipelines()[0]!.runs[fixRun]!.attempts[0]).toMatchObject({ state: "running", conversationId: stage.conversationId });
  await pass(stage);
  if (options.engineAfterPass) {
    /* The old engine exited before the replacement took its generation. */
    stage.child.kill();
    await stage.child.exited;
    const entry = stage.registry.readOnlySnapshot().entries[rowKey]!;
    stage.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: options.engineAfterPass } });
  }

  /* The refused retirement's leftover: the whole tree, root included, captured
     on the live row and never signalled. */
  const root = stage.registry.readOnlySnapshot().entries[rowKey]!.structuredHost!.process!;
  expect(stage.registry.recordStructuredTerminationSurvivors(stage.key, root, [root, helperIdentity])).toBe(true);
  if (plan) {
    if (options.reusePlanIdentities) {
      const entry = stage.registry.readOnlySnapshot().entries[`claude:${plan.key.sessionId}`]!;
      stage.registry.upsert({ ...entry, status: "dead" });
    }
    const { recordedIdentity, recordedHelperIdentity } = plan;
    expect(stage.registry.recordStructuredTerminationSurvivors(plan.key, recordedIdentity, [recordedIdentity, recordedHelperIdentity])).toBe(true);
    planTreeRecorded = true;
  }
  /* The transcript entries a scan hands the tick once the turns have ended. */
  const endedTurn = endedTurnFor(stage.transcript, turnEnd.ts);
  return {
    stage, helper, helperIdentity, root, ports, rowKey, endedTurn, plan, source, turnEnd,
    endedTurns: plan ? [endedTurnFor(plan.transcript, turnEnd.ts), endedTurn] : [endedTurn],
    alive: () => [processIdentityStatus(root), processIdentityStatus(helperIdentity)],
    cleanup: async () => {
      stage.child.kill();
      try { helper.kill("SIGKILL"); } catch { /* gone */ }
      await Promise.all([stage.child.exited, helper.exited, plan?.stop()]);
    },
  };
}

function endedTurnFor(transcript: string, mtime: number) {
  return {
    path: transcript, root: "claude-projects", name: path.basename(transcript), project: "fixture", title: "stage",
    engine: "claude", kind: "session", fmt: "claude", parent: null, mtime, size: 10, activity: "idle", proc: null, pid: null,
    model: null, pendingQuestion: null, waitingInput: null,
  } as unknown as Parameters<typeof tickPipelines>[0][number];
}

function terminationClock() {
  let elapsed = 0;
  return { now: () => elapsed, sleep: async (ms: number) => { elapsed += ms; } };
}

test.each([
  ["design", "build", "pass", "first-stop"],
  ["visual", "fix", "fail", "second-stop"],
  ["fix", "review", "pass", "first-stop"],
  ["fix", "review", "pass", "already-gone"],
  ["fix", "review", "pass", "previous-boot"],
  ["fix", "review", "pass", "timeout"],
  ["fix", "review", "pass", "late-host"],
  ["fix", "review", "pass", "after-reservation"],
  ["fix", "review", "pass", "exit-pending"],
] as const)("%s -> %s (%s) confirms the previous host before reserving the launch: %s", async (from, to, edge, scenario) => {
  const previous = scenario === "previous-boot" ? Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" }) : null;
  const previousProcess = previous && { ...captureProcessIdentity(previous.pid), bootEpoch: priorBoot };
  const stage = previousProcess?.startIdentity ? severedStage({ hostProcess: { ...previousProcess, startIdentity: previousProcess.startIdentity } }) : severedStage();
  const now = Date.parse("2026-08-29T04:00:00.000Z");
  const turnEnd = { text: "Done.", ts: now + 1_000 };
  const events: string[] = [];
  const spawns: string[] = [];
  const base = stagePorts(stage, spawns, { frozenAt: now }) as PipelinePorts & { advanceWallClock(ms: number): void };
  const source = path.join(path.dirname(stage.transcript), "source.jsonl");
  fs.writeFileSync(source, "");
  const rowKey = `claude:${stage.key.sessionId}`;
  const originalIdentity = stage.registry.readOnlySnapshot().entries[rowKey]!.structuredHost!.process!;
  const lateHost = scenario === "late-host" || scenario === "after-reservation" ? Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" }) : null;
  const identity = lateHost ? captureProcessIdentity(lateHost.pid) : originalIdentity;
  const exitUnconfirmed = scenario === "timeout" || scenario === "exit-pending";
  let stopCalls = 0;
  let successorLaunchId: string | null = null;
  let heldLaunchId: string | null = null;
  const ports: PipelinePorts = {
    ...base,
    roleLookup: role => role === "reviewer" ? { engine: "claude", model: "opus", effort: "xhigh",
      access: "read-only", promptScaffold: "Review guidance" } : base.roleLookup?.(role) ?? null,
    conversationIdForPath: pathname => pathname === source ? "conversation_lane-source" : base.conversationIdForPath(pathname),
    exec: (command, args, ...rest) => args[0] === "branch"
      ? { code: 0, stdout: `${loadPipelines()[0]?.branch ?? ""}\n`, stderr: "" }
      : base.exec(command, args, ...rest),
    conversationTurnInterrupted: async () => null,
    conversationOperatorStopped: async () => false,
    durableTurnEvidence: async () => ({ turn: "terminal", message: turnEnd, lastRecordAt: turnEnd.ts }),
    lastMessage: () => turnEnd,
    stopSettledStageWriter: async (target, operationId) => {
      stopCalls += 1;
      events.push("stop-requested");
      const clock = terminationClock();
      let signalled = false;
      const stopped = await stopSettledPipelineStageWriter(target, {
        operationId, client: null,
        termination: {
          signal: (pid, signal) => {
            expect(Math.abs(pid)).toBe(identity.pid);
            if (!exitUnconfirmed && (scenario !== "second-stop" || stopCalls > 1)) {
              (lateHost ?? stage.child).kill(signal);
              signalled = true;
            }
          },
          now: clock.now,
          sleep: async ms => {
            if (signalled) await (lateHost ?? stage.child).exited;
            await clock.sleep(ms);
          },
          graceMs: 20, deadlineMs: 500,
        },
      });
      if (stopped.outcome === "stopped") {
        expect(processIdentityMayRun(identity)).toBe(false);
        events.push("stop-confirmed");
      }
      return stopped;
    },
    spawnAgent: async (input, onReserved, _preparePrompt, _admissionPhase, beforeReserve) => {
      if (spawns.length === 0) return await base.spawnAgent(input, onReserved);
      const reserved = await stage.registry.beginSpawnRequestAsync({ engine: "claude", cwd: stage.worktreeDir,
        transport: "structured", accountId: null, launchProfile: { title: "Successor stage" },
        clientAttemptId: input.clientAttemptId, requestDigest: "successor-stage-fixture" }, () => {
        if (scenario === "late-host" && events.length === 0) {
          const entry = stage.registry.readOnlySnapshot().entries[rowKey]!;
          stage.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: identity } });
          events.push("host-reappeared");
        }
        // The production adapter applies this guard only to fresh receipts.
        if (!stage.registry.spawnReceiptForClientAttempt(input.clientAttemptId)) beforeReserve?.();
      });
      if (reserved.kind !== "created") throw new Error("successor launch receipt was unavailable");
      successorLaunchId = reserved.receipt.launchId;
      const conversationId = reserved.receipt.conversationId;
      if (!conversationId) throw new Error("successor conversation was unavailable");
      if (scenario === "after-reservation" && events.length === 0) {
        heldLaunchId = successorLaunchId;
        const entry = stage.registry.readOnlySnapshot().entries[rowKey]!;
        stage.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: identity } });
        events.push("host-reappeared");
      }
      await onReserved({ launchId: successorLaunchId, conversationId });
      expect(processIdentityMayRun(identity)).toBe(false);
      events.push("launch-reserved");
      spawns.push(input.clientAttemptId);
      return { launchId: successorLaunchId, conversationId, sessionId: null, transcript: null, paneId: null };
    },
  };
  try {
    savePipelines([]);
    const created = await createPipelineFromRequest({
      task: "Stage handoff", spec: "AC1", repoDir: stage.worktreeDir, src: source, publication: "internal",
      stages: [
        { id: from, kind: "run", role: { roleId: "builder" }, access: "read-write", ["prompt"]: "First stage",
          next: edge === "pass" ? to : null, ...(edge === "fail" ? { onFail: { to, maxRounds: 2 } } : {}) },
        { id: to, kind: "run", role: { roleId: to === "review" ? "reviewer" : "builder" },
          access: "read-only", ["prompt"]: "Second stage", next: null },
      ],
    } as never, ports);
    expect(created.error).toBeUndefined();
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    expect(loadPipelines()[0]?.cursor?.state).toBe("running");
    expect((await reportStageCompletion({ verdict: edge, summary: "Done.",
      ...(edge === "fail" ? { findings: [{ severity: "P1", text: "Correct the result." }] } : {}) },
    { kind: "agent", role: "builder", conversationId: stage.conversationId }, ports)).error).toBeUndefined();
    stage.registry.upsert({ ...stage.registry.readOnlySnapshot().entries[rowKey]!, status: "idle" });
    expect(stage.registry.readOnlySnapshot().entries[rowKey]!.structuredTerminationSurvivors).toBeUndefined();
    if (scenario === "already-gone" || lateHost) {
      stage.child.kill();
      await stage.child.exited;
      expect(processIdentityStatus(originalIdentity)).toBe("dead");
      if (scenario === "already-gone") events.push("already-gone");
    } else if (previous) {
      expect(processIdentityStatus(originalIdentity)).toBe("dead");
      expect(processIdentityStatus(captureProcessIdentity(previous.pid))).toBe("alive");
      events.push("already-gone");
    } else {
      expect(processIdentityStatus(identity)).toBe("alive");
    }
    if (scenario === "exit-pending") {
      const entry = stage.registry.readOnlySnapshot().entries[rowKey]!;
      stage.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: null } });
      expect(stage.registry.readOnlySnapshot().entries[rowKey]!.hostExitProcess).toEqual(identity);
    }

    for (let i = 0; i < 8; i += 1) {
      await tickPipelines([endedTurnFor(stage.transcript, turnEnd.ts)], ports);
      if (stopCalls === 1 && (exitUnconfirmed || scenario === "second-stop")) {
        expect(successorLaunchId).toBeNull();
        expect(loadPipelines()[0]?.runs[1]?.attempts[0]?.launchId).toBeNull();
      }
      if (events.includes("launch-reserved") || loadPipelines()[0]?.state === "needs_decision") break;
      base.advanceWallClock(5_000);
    }
    const lane = loadPipelines()[0]!;
    const successor = lane.runs[1]?.attempts[0];
    expect(successor?.activatedBy).toEqual({ stageId: from, attempt: 1, edge });
    if (exitUnconfirmed) {
      expect(events).toEqual(["stop-requested", "stop-requested", "stop-requested"]);
      expect(successorLaunchId).toBeNull();
      expect(successor).toMatchObject({ state: "needs_decision", launchId: null, priorWriterStops: [{ tries: 3 }] });
      expect(lane.stateDetail).toContain(String(identity.pid));
      expect(lane.stateDetail).toContain(scenario === "exit-pending" ? "3 checks" : "3 automatic stops");
      expect(processIdentityStatus(identity)).toBe("alive");
    } else {
      const expected = scenario === "already-gone" || previous ? ["already-gone"] : [
        ...(lateHost ? ["host-reappeared"] : []),
        ...Array(scenario === "second-stop" ? 2 : 1).fill("stop-requested"), "stop-confirmed",
      ];
      expect(events).toEqual([...expected, "launch-reserved"]);
      if (scenario === "after-reservation") {
        expect(heldLaunchId).not.toBe(successorLaunchId);
        expect(stage.registry.spawnReceipt(heldLaunchId!)).toMatchObject({ state: "failed" });
      }
      expect(successorLaunchId).not.toBeNull();
      expect(successor).toMatchObject({ state: "running", launchId: successorLaunchId });
      expect(stage.registry.readOnlySnapshot().receipts[successorLaunchId!]?.state).toBe("starting");
    }
  } finally {
    stage.child.kill();
    lateHost?.kill("SIGKILL");
    previous?.kill("SIGKILL");
    await Promise.all([stage.child.exited, lateHost?.exited, previous?.exited]);
  }
}, 30_000);

/** A second structured stage host in the same registry and worktree: a live
    engine process and a helper of its own, both children of this test. */
function seatStructuredHost(registry: InstanceType<typeof AgentRegistry>, worktreeDir: string, reusedPids = false) {
  const engine = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const helper = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const identity = captureProcessIdentity(engine.pid);
  const helperIdentity = captureProcessIdentity(helper.pid);
  // The registry saw the previous occupants of these PIDs, whose start times differ.
  const recordedIdentity = reusedPids ? { ...identity, startIdentity: `${identity.startIdentity}-previous` } : identity;
  const recordedHelperIdentity = reusedPids ? { ...helperIdentity, startIdentity: `${helperIdentity.startIdentity}-previous` } : helperIdentity;
  const sessionId = crypto.randomUUID();
  const transcript = path.join(path.dirname(worktreeDir), `${sessionId}.jsonl`);
  fs.writeFileSync(transcript, OPEN_TURN_TRANSCRIPT);
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd: worktreeDir, transport: "structured", accountId: null });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const settled = registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "claude", sessionId }, artifactPath: transcript, cwd: worktreeDir, accountId: null, status: "live", host: null,
    structuredHost: { kind: "claude-broker", endpoint: `stdio:${engine.pid}`, process: recordedIdentity, eventCursor: 0, protocolVersion: "test",
      writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 1, claimOwner: "structured-host:severed-stage-fixture", pendingAction: null,
  });
  if (settled.kind !== "settled") throw new Error("structured conversation was unavailable");
  return {
    launchId: begun.receipt.launchId, conversationId: settled.conversation.id, key: { engine: "claude" as const, sessionId },
    transcript, identity, helperIdentity, recordedIdentity, recordedHelperIdentity,
    alive: () => [processIdentityStatus(identity), processIdentityStatus(helperIdentity)],
    stop: async () => {
      for (const child of [engine, helper]) { try { child.kill("SIGKILL"); } catch { /* gone */ } }
      await Promise.all([engine.exited, helper.exited]);
    },
  };
}

test.each(["boot", "namespace", "scope", "released", "unreadable", "binding", "missing", "no-process", "waiter", "generation"] as const)(
  "a fresh controller confirms prior writer evidence before admission (%s)", async scenario => {
    const spawns: string[] = [];
    const fixture = await passedStageWithCapturedTree(spawns, () => undefined, { frozenAt: Date.parse("2026-11-14T09:00:00Z") });
    const { stage, rowKey, root, helperIdentity, helper } = fixture;
    const signals: number[] = [];
    try {
      stage.child.kill();
      await stage.child.exited;
      const scope = { unit: "delegatus-agent-claude-000000000001.scope", bootEpoch: root.bootEpoch! };
      const file = stage.registry.snapshot();
      const entry = file.entries[rowKey]!;
      delete entry.structuredTerminationSurvivors;
      delete entry.hostExitProcess;
      entry.structuredHostOperationId = stage.launchId;
      if (scenario === "boot" || scenario === "namespace") {
        entry.status = "live";
        entry.structuredHost!.process = { pid: helper.pid, startIdentity: null, bootEpoch: scenario === "boot"
          ? priorBoot
          : helperIdentity.bootEpoch!.replace(/pid:\[\d+\]$/, "pid:[1]") };
      }
      if (scenario === "scope" || scenario === "unreadable") entry.structuredHost!.scope = scope;
      if (scenario === "released") {
        const { recordReleasedAgentScope } = await import("@/lib/runtime/agentScopeLeftovers");
        await recordReleasedAgentScope(stage.registry.filename, { key: rowKey, root, scope, releasedAt: fixture.ports.now() });
      }
      if (scenario === "binding" || scenario === "no-process") {
        entry.structuredHost!.process = null;
        entry.status = scenario === "binding" ? "unhosted" : "live";
        entry.pendingAction = scenario === "binding" ? "spawn" : null;
      }
      if (scenario === "missing") delete file.entries[rowKey];
      if (scenario === "waiter") entry.pendingHostExits = [{ launchId: stage.launchId, process: helperIdentity }];
      if (scenario === "generation") {
        entry.structuredHost!.process = helperIdentity;
        const conversation = file.conversations[stage.conversationId]!;
        const tail = { ...conversation.generations[0]!, id: "tail", path: path.join(stage.worktreeDir, "tail.jsonl") };
        conversation.generations.push(tail);
        file.entries["claude:tail"] = { ...entry, key: { ...entry.key, sessionId: tail.id }, artifactPath: tail.path,
          structuredHostOperationId: "other-launch", structuredHost: { ...entry.structuredHost!, process: root } };
      }
      fs.writeFileSync(stage.registry.filename, JSON.stringify(file));
      if (scenario === "boot") {
        const restarted = await restartedPriorWriterStops(fixture, null);
        expect(restarted.spawned).toHaveLength(1);
        expect(restarted.sent).toEqual([]);
        expect(restarted.stops).toEqual([]);
        expect(processIdentityStatus(helperIdentity)).toBe("alive");
        return;
      }
      const registry = new AgentRegistry(stage.registry.filename, undefined, undefined, { sqliteMode: "off" });
      setAgentRegistryForTests(registry);
      let collected = false;
      const scopeState = async () => {
        if (scenario === "unreadable") throw new Error("scope unavailable");
        return collected ? "not-found" : "loaded";
      };
      const fresh = () => {
        const ports = defaultPipelinePorts({ scopeState });
        return { ...fixture.ports, stageHostTreeStillRunning: ports.stageHostTreeStillRunning,
          stageHostTermination: ports.stageHostTermination,
          stopSettledStageWriter: async (target: Parameters<typeof stopSettledPipelineStageWriter>[0]) =>
            stopSettledPipelineStageWriter(target, { client: null, termination: {
              signal: (pid, signal) => {
                signals.push(pid);
                if (Math.abs(pid) === helper.pid && ["waiter", "generation"].includes(scenario)) helper.kill(signal);
              },
              stopScope: async () => { throw new Error("scope still loaded"); },
              sleep: async () => {
                if (signals.some(pid => Math.abs(pid) === helper.pid) && ["waiter", "generation"].includes(scenario)) await helper.exited;
              }, graceMs: 20, deadlineMs: 80,
            } }),
        };
      };
      for (let tick = 0; tick < 9 && spawns.length === 1; tick++) {
        await tickPipelines(fixture.endedTurns, fresh());
        const lane = loadPipelines()[0]!;
        if (lane.stateDetail?.includes("waiting for an earlier") && !collected && ["scope", "released", "binding"].includes(scenario)) {
          expect(spawns).toHaveLength(1);
          if (scenario === "binding") registry.upsert({ ...entry, pendingAction: null, status: "idle",
            structuredHost: { ...entry.structuredHost!, process: root } });
          else {
            expect(lane.stateDetail).toContain(scope.unit);
            helper.kill();
            await helper.exited;
            const restarted = await restartedPriorWriterStops(fixture, null, "not-found");
            expect(restarted.spawned).toHaveLength(1);
            expect(restarted.sent).toEqual([]);
            expect(signals).toEqual([]);
            registry.close();
            return;
          }
          collected = true;
        }
        fixture.ports.advanceWallClock(5000);
      }
      if (["namespace", "unreadable", "missing", "no-process"].includes(scenario)) {
        expect(spawns).toHaveLength(1);
        expect(loadPipelines()[0]?.state).toBe("needs_decision");
        expect(loadPipelines()[0]?.stateDetail).toContain(stage.conversationId);
      } else {
        expect(spawns).toHaveLength(2);
        if (["scope", "released", "binding"].includes(scenario)) expect(collected).toBe(true);
      }
      expect(signals).toEqual(["waiter", "generation"].includes(scenario) ? [helper.pid] : []);
      registry.close();
    } finally { await fixture.cleanup(); }
  }, 30_000);

test("a passed stage's idle host whose captured tree keeps running is stopped by its recorded identities, and the next stage starts with no manual kill", async () => {
  const spawns: string[] = [];
  const journalDir = fs.mkdtempSync(path.join(isolated, "prior-writer-runtime-"));
  const journal = new RuntimeJournal(path.join(journalDir, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
  const aliveAtReplacement: string[][] = [];
  const requests: Array<{ operationId?: string; actor?: unknown; onlyIfIdle?: unknown; status: number }> = [];
  try {
    fixture = await passedStageWithCapturedTree(spawns, () => (target, operationId) => stopSettledPipelineStageWriter(target, {
      operationId,
      client,
      /* The production control channel, every field the engine sends: a
         conditional runtime kill operation, admitted by the journal and
         executed by the delivery controller bound below. */
      action: async ({ transcriptPath, ...request }) => {
        const answer = await dispatchStructuredControl({ path: transcriptPath, ...request },
          { registry: fixture!.stage.registry, client, enabled: () => true })
          ?? { status: 409, body: { error: "structured control was unavailable" } };
        requests.push({ operationId: request.operationId, actor: request.actor, onlyIfIdle: request.onlyIfIdle, status: answer.status });
        return answer;
      },
    }));
    const { ports, stage } = fixture;
    const spawn = ports.spawnAgent;
    ports.spawnAgent = async (input, onReserved) => {
      if (spawns.length > 0) aliveAtReplacement.push(fixture!.alive());
      return spawn(input, onReserved);
    };
    await bindStructuredDeliveryQueue([], { registry: fixture.stage.registry, client });
    /* The runtime host's own record of the idle host, as its writer publishes it. */
    journal.append({ scope: { type: "session", id: stage.conversationId }, kind: "session-status", payload: {
      conversationId: stage.conversationId, sessionKey: stage.key, hostKind: "claude-broker", host: "hosted", turn: "idle",
      activeTurnId: null, attentionIds: [], provenance: "structured", artifactPath: stage.transcript,
      writerClaim: "structured-host:severed-stage-fixture:1", capabilities: { steer: true, structuredAttention: true },
    } });

    /* Settle the fix stage; the review stage is next. */
    for (let tick = 0; tick < 4 && spawns.length < 2; tick += 1) {
      await tickPipelines([fixture.endedTurn], ports);
      ports.advanceWallClock(10_000);
    }
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "passed" });
    expect(loadPipelines()[0]!.stateDetail ?? "").not.toContain("waiting for an earlier stage agent");
    expect(spawns).toHaveLength(2);
    expect(aliveAtReplacement).toEqual([["dead", "dead"]]);
    expect(fixture.alive()).toEqual(["dead", "dead"]);
    const lane = loadPipelines()[0]!;
    expect(lane.runs[1]!.attempts[0]).toMatchObject({ n: 1, state: "running", launchId: "replacement-1" });
    expect(lane.runs[1]!.attempts[0]!.priorWriterStops?.[0]).toBeUndefined();
    /* One conditional kill, accepted under the engine's own key and settled
       by the runtime. */
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request!.status).toBeLessThan(300);
    expect(request!.operationId).toMatch(/^prior-writer-stop-[0-9a-f]{32}-1$/);
    expect(request!.actor).toEqual({ kind: "agent", conversationId: stage.conversationId });
    expect(request!.onlyIfIdle).toMatchObject({ writerClaim: "structured-host:severed-stage-fixture:1" });
    await settles(() => journal.operationResult(request!.operationId!)?.receipt.status === "delivered", "the runtime kill receipt");
    expect(journal.operationResult(request!.operationId!)?.receipt).toMatchObject({ kind: "kill", status: "delivered" });
  } finally {
    await fixture?.cleanup();
    await bindStructuredDeliveryQueue([], { registry: fixture?.stage.registry, client: null });
    journal.close();
  }
}, 30_000);

/* What the runtime host says of the idle host once it lost or doubts it. A
   disconnected host reads recovering, a degraded one unhosted, both with an
   unknown turn and no turn id: neither affirms work and neither runtime holds
   the host, so the stop falls to the recorded identities and the next stage
   starts. A runtime that still holds the host and reads its turn unknown can
   fence no kill: nothing is signalled, its tries are spent and the lane parks.
   A turn the runtime reads running is left to finish. */
test.each([
  ["disconnected", "stopped"],
  ["degraded", "stopped"],
  ["hosted with an unknown turn", "parked"],
  ["running a turn", "waiting"],
] as const)("a settled stage's idle host the runtime reads %s never holds the next stage forever", async (reading, expected) => {
  const spawns: string[] = [];
  const journalDir = fs.mkdtempSync(path.join(isolated, "prior-writer-unknown-"));
  const journal = new RuntimeJournal(path.join(journalDir, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
  const actions: string[] = [];
  try {
    fixture = await passedStageWithCapturedTree(spawns, () => (target, operationId) => stopSettledPipelineStageWriter(target, {
      operationId,
      client,
      action: async ({ transcriptPath, ...request }) => {
        actions.push(request.action);
        return await dispatchStructuredControl({ path: transcriptPath, ...request },
          { registry: fixture!.stage.registry, client, enabled: () => true })
          ?? { status: 409, body: { error: "structured control was unavailable" } };
      },
      /* Real signals, to this test's own recorded children only. */
      termination: { graceMs: 50, deadlineMs: 2_000 },
    }));
    const { ports, stage } = fixture;
    await bindStructuredDeliveryQueue([], { registry: stage.registry, client });
    const scope = { type: "session" as const, id: stage.conversationId };
    const published = {
      conversationId: stage.conversationId, sessionKey: stage.key, hostKind: "claude-broker", host: "hosted", turn: "idle",
      activeTurnId: null, attentionIds: [], provenance: "structured", artifactPath: stage.transcript,
      writerClaim: "structured-host:severed-stage-fixture:1", capabilities: { steer: true, structuredAttention: true },
    };
    journal.append({ scope, kind: "session-status", payload: published });
    if (reading === "disconnected") journal.append({ scope, kind: "host.disconnected", payload: { conversationId: stage.conversationId } });
    if (reading === "degraded") journal.append({ scope, kind: "host.degraded", payload: { conversationId: stage.conversationId } });
    if (reading === "hosted with an unknown turn") journal.append({ scope, kind: "session-status", payload: { ...published, turn: "unknown" } });
    if (reading === "running a turn") journal.append({ scope, kind: "session-status", payload: { ...published, turn: "running", activeTurnId: "turn-1" } });
    const session = journal.readSession({ conversationId: stage.conversationId })!;
    expect({ host: session.host as string, turn: session.turn as string, activeTurnId: session.activeTurnId }).toEqual({
      disconnected: { host: "recovering", turn: "unknown", activeTurnId: null },
      degraded: { host: "unhosted", turn: "unknown", activeTurnId: null },
      "hosted with an unknown turn": { host: "hosted", turn: "unknown", activeTurnId: null },
      "running a turn": { host: "hosted", turn: "running", activeTurnId: "turn-1" },
    }[reading]);

    for (let tick = 0; tick < 12 && spawns.length < 2 && loadPipelines()[0]!.state !== "needs_decision"; tick += 1) {
      await tickPipelines([fixture.endedTurn], ports);
      ports.advanceWallClock(10 * 60_000);
    }
    const lane = loadPipelines()[0]!;
    expect(lane.runs[0]!.attempts[0]).toMatchObject({ state: "passed" });
    /* No kill was fenced on a reading that is not idle. */
    expect(actions).toEqual([]);
    if (expected === "stopped") {
      expect(fixture.alive()).toEqual(["dead", "dead"]);
      expect(spawns).toHaveLength(2);
      expect(lane.runs[1]!.attempts[0]).toMatchObject({ n: 1, state: "running", launchId: "replacement-1" });
      expect(lane.runs[1]!.attempts[0]!.priorWriterStops?.[0]).toBeUndefined();
      expect(lane.stateDetail ?? "").not.toContain("waiting for an earlier stage agent");
      return;
    }
    expect(fixture.alive()).toEqual(["alive", "alive"]);
    expect(spawns).toHaveLength(1);
    if (expected === "parked") {
      const error = "the runtime host holds the stage host but reads its turn as unknown, so no stop could be fenced on it";
      expect(lane.state).toBe("needs_decision");
      expect(lane.runs[1]!.attempts[0]).toMatchObject({ state: "needs_decision", priorWriterStops: [{ tries: 3, error }] });
      expect(lane.stateDetail).toStartWith(`an earlier stage agent could not be stopped before a new attempt starts in its worktree: ${stage.conversationId}: `);
      expect(lane.stateDetail).toContain(`3 automatic stops left them running (last: ${error}); stop those processes, then retry the stage`);
      return;
    }
    expect(lane.state).toBe("running");
    expect(lane.runs[1]!.attempts[0]).toMatchObject({ state: "pending" });
    expect(lane.runs[1]!.attempts[0]!.priorWriterStops?.[0]).toBeUndefined();
    expect(lane.stateDetail).toEndWith("; its agent is in a turn or has work queued, so it is left to finish");
  } finally {
    await fixture?.cleanup();
    await bindStructuredDeliveryQueue([], { registry: fixture?.stage.registry, client: null });
    journal.close();
  }
}, 30_000);

/* The same runtime path for a stage agent that is also its lane's source. Once
   its stage has a verdict the source link alone no longer holds it (#4276): it
   is stopped like any earlier agent and the next stage starts. An orchestrator
   seat is never the runtime's to retire, so every conditional kill of that
   still-idle host fails before a signal. A refusal no turn explains spends a
   try, and the lane parks instead of waiting on it. */
test.each([
  ["a passed stage's idle host is stopped even when its conversation is the lane's source", false],
  ["a still-idle host whose conditional kill the runtime refuses spends its tries and parks the lane", true],
] as const)("%s", async (_name, seated) => {
  const spawns: string[] = [];
  const journalDir = fs.mkdtempSync(path.join(isolated, "prior-writer-refused-"));
  const journal = new RuntimeJournal(path.join(journalDir, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
  const keys: string[] = [];
  try {
    fixture = await passedStageWithCapturedTree(spawns, () => (target, operationId) => stopSettledPipelineStageWriter(target, {
      operationId,
      client,
      action: async ({ transcriptPath, ...request }) => {
        keys.push(request.operationId!);
        return await dispatchStructuredControl({ path: transcriptPath, ...request },
          { registry: fixture!.stage.registry, client, enabled: () => true })
          ?? { status: 409, body: { error: "structured control was unavailable" } };
      },
    }), { stageIsSource: true });
    const { ports, stage } = fixture;
    if (seated) stage.registry.rememberMembership(stage.conversationId, {
      kind: "orchestrator", containerId: "seated-project", role: "seat", slot: "orchestrator",
      parentConversationId: null, stageId: null, stageOrder: null, round: null,
    });
    await bindStructuredDeliveryQueue([], { registry: stage.registry, client });
    journal.append({ scope: { type: "session", id: stage.conversationId }, kind: "session-status", payload: {
      conversationId: stage.conversationId, sessionKey: stage.key, hostKind: "claude-broker", host: "hosted", turn: "idle",
      activeTurnId: null, attentionIds: [], provenance: "structured", artifactPath: stage.transcript,
      writerClaim: "structured-host:severed-stage-fixture:1", capabilities: { steer: true, structuredAttention: true },
    } });
    for (let tick = 0; tick < 10 && spawns.length < 2 && loadPipelines()[0]!.state !== "needs_decision"; tick += 1) {
      await tickPipelines([fixture.endedTurn], ports);
      ports.advanceWallClock(10_000);
    }
    const parked = loadPipelines()[0]!;
    if (!seated) {
      expect(fixture.alive()).toEqual(["dead", "dead"]);
      expect(spawns).toHaveLength(2);
      expect(keys.map(key => journal.operationResult(key)?.receipt.status)).toEqual(["delivered"]);
      expect(parked.state).toBe("running");
      expect(parked.runs[1]!.attempts[0]).toMatchObject({ n: 1, state: "running", launchId: "replacement-1" });
      return;
    }
    expect(parked.state).toBe("needs_decision");
    expect(spawns).toHaveLength(1);
    expect(fixture.alive()).toEqual(["alive", "alive"]);
    expect(keys).toHaveLength(3);
    for (const key of keys) {
      expect(journal.operationResult(key)?.receipt).toMatchObject({ kind: "kill", status: "failed", reason: "idle-retirement-deferred" });
    }
    expect(parked.runs[1]!.attempts[0]).toMatchObject({ state: "needs_decision", priorWriterStops: [{ tries: 3, error: "the runtime host did not stop the idle stage host" }] });
    expect(parked.stateDetail).toContain("3 automatic stops left them running (last: the runtime host did not stop the idle stage host); stop those processes, then retry the stage");
  } finally {
    await fixture?.cleanup();
    await bindStructuredDeliveryQueue([], { registry: fixture?.stage.registry, client: null });
    journal.close();
  }
}, 30_000);

test("captured processes that outlive every bounded stop park the lane with a reason the seat can act on", async () => {
  const spawns: string[] = [];
  let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
  const sent: Array<[number, string]> = [];
  try {
    fixture = await passedStageWithCapturedTree(spawns, () => (target, operationId) => stopSettledPipelineStageWriter(target, {
      operationId,
      client: null,
      /* No runtime host answers, so the stop falls to the recorded identities;
         every signal it sends is observed and none lands. */
      action: async () => ({ status: 503, body: { ok: false, code: RUNTIME_HOST_UNAVAILABLE_CODE, error: "structured runtime host is unavailable" } }),
      termination: { signal: (pid, signal) => { sent.push([pid, signal]); }, graceMs: 20, deadlineMs: 80 },
    }));
    const { ports } = fixture;
    /* The fix stage settles, then the first stop. */
    for (let tick = 0; tick < 4 && !loadPipelines()[0]!.runs[1]?.attempts[0]?.priorWriterStops?.[0]; tick += 1) {
      await tickPipelines([fixture.endedTurn], ports);
    }
    const first = loadPipelines()[0]!;
    expect(first.state).toBe("running");
    expect(first.runs[1]!.attempts[0]).toMatchObject({ state: "pending", priorWriterStops: [{ conversationId: fixture.stage.conversationId, tries: 1 }] });
    expect(first.stateDetail).toContain("; automatic stop 1 of 3 left them running (");
    // Reopen an older release's single-agent budget through the real decoder.
    const legacy = first.runs[1]!.attempts[0]!;
    legacy.priorWriterStop = legacy.priorWriterStops![0];
    delete legacy.priorWriterStops;
    savePipelines([first]);
    expect(loadPipelines()[0]!.runs[1]!.attempts[0]!.priorWriterStop?.tries).toBe(1);
    await tickPipelines([fixture.endedTurn], ports);
    expect(loadPipelines()[0]!.runs[1]!.attempts[0]!.priorWriterStop).toBeUndefined();
    /* The stored count spaces the next stop on the lane's clock alone: real
       time between ticks moves nothing, an early tick sends nothing, and the
       tick that reaches the spacing sends exactly the next stop. */
    const afterFirst = sent.length;
    const recordedAt = ports.now();
    await Bun.sleep(25);
    expect(ports.now()).toBe(recordedAt);
    expect(loadPipelines()[0]!.runs[1]!.attempts[0]!.priorWriterStops?.[0]?.lastAt).toBe(recordedAt);
    await tickPipelines([fixture.endedTurn], ports);
    expect(sent).toHaveLength(afterFirst);
    ports.advanceWallClock(4_999);
    await tickPipelines([fixture.endedTurn], ports);
    expect(sent).toHaveLength(afterFirst);
    expect(loadPipelines()[0]!.runs[1]!.attempts[0]!.priorWriterStops?.[0]?.tries).toBe(1);
    ports.advanceWallClock(1);
    await tickPipelines([fixture.endedTurn], ports);
    expect(sent.length).toBeGreaterThan(afterFirst);
    expect(loadPipelines()[0]!.runs[1]!.attempts[0]!.priorWriterStops?.[0]?.tries).toBe(2);
    for (let tick = 0; tick < 8 && loadPipelines()[0]!.state !== "needs_decision"; tick += 1) {
      ports.advanceWallClock(10_000);
      await tickPipelines([fixture.endedTurn], ports);
    }
    const parked = loadPipelines()[0]!;
    expect(spawns).toHaveLength(1);
    expect(fixture.alive()).toEqual(["alive", "alive"]);
    expect(parked.state).toBe("needs_decision");
    expect(parked.runs[1]!.attempts[0]).toMatchObject({ state: "needs_decision", priorWriterStops: [{ tries: 3 }] });
    expect(parked.stateDetail).toStartWith(`an earlier stage agent could not be stopped before a new attempt starts in its worktree: ${fixture.stage.conversationId}: processes ${fixture.root.pid}, ${fixture.helperIdentity.pid} captured from its stopped host may still be running; 3 automatic stops left them running`);
    expect(parked.stateDetail).toContain("stop those processes, then retry the stage");
    /* Each stop escalated, and only the recorded identities were signalled. */
    expect(new Set(sent.map(([, signal]) => signal))).toEqual(new Set(["SIGTERM", "SIGKILL"]));
    const recorded = new Set([fixture.root.pid, fixture.helperIdentity.pid, -fixture.root.pid]);
    expect(sent.every(([pid]) => recorded.has(pid))).toBe(true);

    /* Parked is final until someone acts: further ticks send nothing more. */
    const signalled = sent.length;
    await tickPipelines([], ports);
    expect(sent).toHaveLength(signalled);
  } finally {
    await fixture?.cleanup();
  }
}, 30_000);

test("a settled stage's host that is in a turn is never signalled: the next attempt waits and says why", async () => {
  const spawns: string[] = [];
  let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
  const actions: string[] = [];
  const sent: number[] = [];
  try {
    fixture = await passedStageWithCapturedTree(spawns, () => (target, operationId) => stopSettledPipelineStageWriter(target, {
      operationId,
      client: null,
      action: async ({ action }) => { actions.push(action); return { status: 503, body: { ok: false, code: RUNTIME_HOST_UNAVAILABLE_CODE } }; },
      termination: { signal: (pid) => { sent.push(pid); }, graceMs: 20, deadlineMs: 80 },
    }));
    const { ports, stage, rowKey } = fixture;
    /* Someone wrote to the passed agent and its turn is open. */
    const entry = stage.registry.readOnlySnapshot().entries[rowKey]!;
    stage.registry.upsert({ ...entry, status: "live", structuredHost: { ...entry.structuredHost!, activeTurnRef: "operator-turn" } });
    for (let tick = 0; tick < 6; tick += 1) {
      await tickPipelines([fixture.endedTurn], ports);
      ports.advanceWallClock(10 * 60_000);
    }
    const lane = loadPipelines()[0]!;
    expect(lane.runs[0]!.attempts[0]).toMatchObject({ state: "passed" });
    expect(spawns).toHaveLength(1);
    expect(actions).toEqual([]);
    expect(sent).toEqual([]);
    expect(fixture.alive()).toEqual(["alive", "alive"]);
    expect(lane.state).toBe("running");
    expect(lane.runs[1]!.attempts[0]).toMatchObject({ state: "pending" });
    expect(lane.runs[1]!.attempts[0]!.priorWriterStops?.[0]).toBeUndefined();
    expect(lane.stateDetail).toBe(`waiting for an earlier stage agent to stop before a new attempt starts in its worktree: ${stage.conversationId}: processes ${fixture.root.pid}, ${fixture.helperIdentity.pid} captured from its stopped host may still be running; its agent is in a turn or has work queued, so it is left to finish`);
  } finally {
    await fixture?.cleanup();
  }
}, 30_000);

/* A settled stage's host can be given a turn at any moment: by the operator,
   by a seat, by a delivery that was queued for it. The idle reading the stop
   began with stops being authority the moment that turn begins, so the turn
   evidence is read again after every await and one step before each signal,
   and a turn seen at any of those points ends the stop with nothing further
   sent and no try spent. */
test.each([
  ["after the stop observed the host idle", "observed"],
  ["after the stop captured the host's tree", "captured"],
  ["between SIGTERM and SIGKILL", "grace"],
] as const)("a turn that begins %s withdraws every further signal, and the next attempt waits", async (_moment, moment) => {
  const spawns: string[] = [];
  let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
  const sent: Array<[number, string]> = [];
  const actions: string[] = [];
  const beginTurn = () => {
    const entry = fixture!.stage.registry.readOnlySnapshot().entries[fixture!.rowKey]!;
    fixture!.stage.registry.upsert({ ...entry, status: "live", structuredHost: { ...entry.structuredHost!, activeTurnRef: "operator-turn" } });
  };
  try {
    fixture = await passedStageWithCapturedTree(spawns, () => (target, operationId) => stopSettledPipelineStageWriter(target, {
      operationId,
      /* The runtime reads the host idle, then cannot be reached for the kill. */
      client: moment === "observed" ? {
        readSession: async () => ({
          conversationId: fixture!.stage.conversationId, sessionKey: fixture!.stage.key, host: "hosted", turn: "idle",
          activeTurnId: null, attentionIds: [], retirementBlocked: false, writerClaim: "structured-host:severed-stage-fixture:1",
          artifactPath: fixture!.stage.transcript, revision: 1,
        }),
      } as unknown as RuntimeHostClient : null,
      action: async ({ action }) => {
        actions.push(action);
        beginTurn();
        return { status: 503, body: { ok: false, code: RUNTIME_HOST_UNAVAILABLE_CODE, error: "structured runtime host is unavailable" } };
      },
      termination: {
        /* Signals are observed and never delivered. */
        signal: (pid, signal) => {
          sent.push([pid, signal]);
          if (moment === "grace" && signal === "SIGTERM") beginTurn();
        },
        ...(moment === "captured" ? { persistCapturedTree: () => { beginTurn(); return true; } } : {}),
        graceMs: 20, deadlineMs: 80,
      },
    }));
    const { ports, stage } = fixture;
    for (let tick = 0; tick < 6; tick += 1) {
      await tickPipelines([fixture.endedTurn], ports);
      ports.advanceWallClock(10 * 60_000);
    }
    const lane = loadPipelines()[0]!;
    expect(lane.runs[0]!.attempts[0]).toMatchObject({ state: "passed" });
    expect(actions).toEqual(moment === "observed" ? ["kill"] : []);
    expect(sent.filter(([, signal]) => signal === "SIGKILL")).toEqual([]);
    if (moment === "grace") expect(sent.length).toBeGreaterThan(0);
    else expect(sent).toEqual([]);
    expect(fixture.alive()).toEqual(["alive", "alive"]);
    expect(spawns).toHaveLength(1);
    expect(lane.state).toBe("running");
    expect(lane.runs[1]!.attempts[0]).toMatchObject({ state: "pending" });
    expect(lane.runs[1]!.attempts[0]!.priorWriterStops?.[0]).toBeUndefined();
    expect(lane.stateDetail).toStartWith(`waiting for an earlier stage agent to stop before a new attempt starts in its worktree: ${stage.conversationId}: `);
    expect(lane.stateDetail).toEndWith("; its agent is in a turn or has work queued, so it is left to finish");
  } finally {
    await fixture?.cleanup();
  }
}, 30_000);

/** What a fresh process reads back from the lane's durable record: the
    waiting attempt's stop sequence, through the store's own decoder. */
async function persistedPriorWriterStop(): Promise<unknown> {
  const child = Bun.spawn([process.execPath, "-e", `
    const { loadPipelines } = await import(${JSON.stringify(path.join(import.meta.dir, "store.ts"))});
    console.log(JSON.stringify(loadPipelines()[0]?.runs.at(-1)?.attempts.at(-1)?.priorWriterStops?.[0] ?? null));
  `], { cwd: path.resolve(import.meta.dir, "../../.."), env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`the store read failed (${code}): ${err}`);
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

type RestartedStops = {
  stopsAt: number[]; stops: string[]; keys: string[]; sent: Array<[number, string]>; sentAfterPark: number; spawned: string[];
  state: string; stateDetail: string | null; attemptState: string; priorWriterStops: Array<{ conversationId: string; tries: number }>;
};

/** The rest of a stop sequence, ticked by a fresh process
    (fixtures/priorWriterStopRestart.ts) over the same registry and store. */
async function restartedPriorWriterStops(fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>>,
  signalsLandFor: string | null, scopeState?: "not-found"): Promise<RestartedStops> {
  const config = { scopeState,
    registryPath: fixture.stage.registryPath, clockAt: fixture.ports.now(), worktreeDir: fixture.stage.worktreeDir,
    source: fixture.source, sourceConversationId: "conversation_lane-source",
    endedTranscripts: fixture.endedTurns.map(entry => entry.path), turnEndTs: fixture.turnEnd.ts, signalsLandFor, stageHead: STAGE_HEAD,
  };
  const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "fixtures/priorWriterStopRestart.ts"), JSON.stringify(config)], {
    cwd: path.resolve(import.meta.dir, "../../.."), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, LLV_FIXTURE_PARENT_IDENTITY: JSON.stringify(captureProcessIdentity(process.pid)) },
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`the restarted process failed (${code}): ${err}`);
  return JSON.parse(out.trim().split("\n").at(-1)!) as RestartedStops;
}

/* Two earlier stage agents still run in the worktree. Each has a stop budget
   of its own, and both are visited in every sweep. Neither can reset the
   other's count, and the lane cannot go on stopping both forever. The first process records try 1 and goes no
   further; a fresh process, with nothing of the first in memory, takes the
   sequence on from the durable record. */
test.each([
  ["both refuse every signal", "both"],
  ["the newer one stops and the older refuses", "older"],
] as const)("two surviving earlier agents each spend a whole persisted budget across a restart, then the lane parks: %s", async (_case, refusing) => {
  const spawns: string[] = [];
  let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
  const stops: string[] = [];
  const keys: string[] = [];
  const sent: Array<[number, string]> = [];
  try {
    fixture = await passedStageWithCapturedTree(spawns, () => (target, operationId) => {
      stops.push(target.conversationId!);
      keys.push(operationId);
      const clock = terminationClock();
      const exits = new Set<Promise<number>>();
      return stopSettledPipelineStageWriter(target, {
        operationId, client: null,
        termination: {
          /* The fix stage's agent ends when told to unless both refuse; the
             plan stage's never does. Nothing but these recorded children is
             ever reached. */
          signal: (pid, signal) => {
            sent.push([pid, signal]);
            if (refusing === "older" && target.conversationId === fixture!.stage.conversationId) {
              const { stage, helper } = fixture!;
              const child = [stage.child, helper].find(child => child.pid === Math.abs(pid));
              if (!child) throw new Error("stop targeted a process outside the fixture");
              child.kill(signal);
              exits.add(child.exited);
            }
          },
          now: clock.now,
          sleep: async ms => {
            await Promise.all(exits);
            await clock.sleep(ms);
          },
          graceMs: 20, deadlineMs: 80,
        },
      });
    }, { earlierStage: true });
    const { ports, stage, plan } = fixture;
    const blocking = refusing === "both" ? stage.conversationId : plan!.conversationId;
    /* The fix stage settles, then the first stop: try 1 of the blocking
       conversation's sequence, durable before this process goes quiet. */
    for (let round = 0; round < 4 && stops.length === 0; round += 1) await tickPipelines(fixture.endedTurns, ports);
    expect(stops).toEqual([stage.conversationId, plan!.conversationId]);
    expect(await persistedPriorWriterStop()).toMatchObject({ conversationId: blocking, tries: 1, lastAt: ports.now() });
    expect(spawns).toHaveLength(2);

    const restarted = await restartedPriorWriterStops(fixture, refusing === "older" ? stage.conversationId : null);
    /* The same conversation goes on at try 2, at the stored spacing: nothing
       on the first tick or just short of it, exactly one stop on reaching it. */
    expect(restarted.stopsAt).toEqual(refusing === "both" ? [0, 0, 2] : [0, 0, 1]);
    expect(restarted.stops).toEqual(refusing === "both"
      ? [stage.conversationId, plan!.conversationId, stage.conversationId, plan!.conversationId] : [blocking, blocking]);
    expect(restarted.keys.map(key => key.at(-1))).toEqual(refusing === "both" ? ["2", "2", "3", "3"] : ["2", "3"]);
    const allKeys = [...keys, ...restarted.keys];
    expect(new Set(allKeys).size).toBe(allKeys.length);
    expect(allKeys.every(key => /^prior-writer-stop-[0-9a-f]{32}-[123]$/.test(key))).toBe(true);
    const blockingKeys = allKeys.filter((_, index) => [...stops, ...restarted.stops][index] === blocking);
    expect(new Set(blockingKeys.map(key => key.slice(0, -2))).size).toBe(1);
    /* Three failed stops in all, then the park, and parked is final. */
    expect(restarted.spawned).toEqual([]);
    expect(restarted.state).toBe("needs_decision");
    expect(restarted.attemptState).toBe("needs_decision");
    expect(restarted.priorWriterStops?.[0]).toMatchObject({ conversationId: blocking, tries: 3 });
    expect(restarted.stateDetail).toStartWith(`an earlier stage agent could not be stopped before a new attempt starts in its worktree: ${blocking}: `);
    expect(restarted.stateDetail).toContain("3 automatic stops left them running");
    expect(restarted.sentAfterPark).toBe(0);
    expect(await persistedPriorWriterStop()).toMatchObject({ conversationId: blocking, tries: 3 });
    expect(spawns).toHaveLength(2);
    expect(fixture.alive()).toEqual(refusing === "both" ? ["alive", "alive"] : ["dead", "dead"]);
    expect(plan!.alive()).toEqual(["alive", "alive"]);
    /* Each restarted stop escalated, and only recorded identities were reached. */
    expect(new Set(restarted.sent.map(([, signal]) => signal))).toEqual(new Set(["SIGTERM", "SIGKILL"]));
    const recorded = new Set([fixture.root.pid, fixture.helperIdentity.pid, plan!.identity.pid, plan!.helperIdentity.pid]);
    expect([...sent, ...restarted.sent].every(([pid]) => recorded.has(Math.abs(pid)))).toBe(true);
  } finally {
    await fixture?.cleanup();
  }
}, 30_000);

/* #2967 meets the settled-writer stop: the engine has exited and sits unreaped
   as a zombie, while its row still carries the turn words it last wrote. A
   zombie runs no turn, so those words authorize nothing; the live helper the
   stop captured is ended by its recorded identity and the next stage starts. */
test.skipIf(process.platform !== "linux")("a zombie engine with stale turn words never holds the next stage: its live survivor is stopped", async () => {
  const spawns: string[] = [];
  let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
  const unreaped = await startUnreapedChild();
  const outcomes: string[] = [];
  try {
    fixture = await passedStageWithCapturedTree(spawns, () => async (target, operationId) => {
      const stopped = await stopSettledPipelineStageWriter(target, { operationId, client: null, termination: { graceMs: 50, deadlineMs: 500 } });
      outcomes.push(stopped.outcome);
      return stopped;
    }, { engineAfterPass: unreaped.zombie });
    const { ports, stage, rowKey } = fixture;
    const entry = stage.registry.readOnlySnapshot().entries[rowKey]!;
    stage.registry.upsert({ ...entry, status: "live", structuredHost: { ...entry.structuredHost!, activeTurnRef: "stale-turn" } });
    expect(stage.registry.readOnlySnapshot().entries[rowKey]).toMatchObject({ status: "live",
      structuredHost: { process: { pid: unreaped.zombie.pid }, activeTurnRef: "stale-turn" },
      structuredTerminationSurvivors: [{ pid: unreaped.zombie.pid }, { pid: fixture.helperIdentity.pid }] });
    expect(procBackend.processExited(unreaped.zombie.pid)).toBeTrue();
    for (let tick = 0; tick < 6 && spawns.length < 2; tick += 1) {
      await tickPipelines([fixture.endedTurn], ports);
      ports.advanceWallClock(10_000);
    }
    expect(outcomes).not.toContain("deferred");
    expect(outcomes.length).toBeGreaterThan(0);
    expect(await Promise.race([fixture.helper.exited.then(() => "exited"), Bun.sleep(2_000).then(() => "running")])).toBe("exited");
    expect(spawns).toHaveLength(2);
    const lane = loadPipelines()[0]!;
    expect(lane.runs[1]!.attempts[0]).toMatchObject({ state: "running", launchId: "replacement-1" });
    expect(lane.stateDetail ?? "").not.toContain("waiting for an earlier stage agent");
    /* Only the recorded helper was ended: the zombie's parent still runs. */
    expect(processIdentityStatus(unreaped.parentIdentity)).toBe("alive");
  } finally {
    await fixture?.cleanup();
    await unreaped.stop();
  }
}, 30_000);

/* #2967: a host stop captures its whole tree, and a member that has already
   exited stays in the process table as a zombie until its parent reaps it,
   with its pid and start token intact. It cannot write to the worktree, so it
   no longer holds the next attempt; a live member captured beside it still
   does, and the launch waits for that one alone. */
test.skipIf(process.platform !== "linux")("a zombie captured from the earlier attempt's host does not hold the next attempt, while a live sibling does (#2967)", async () => {
  const stage = severedStage();
  const unreaped = await startUnreapedChild();
  const sibling = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const siblingIdentity = captureProcessIdentity(sibling.pid);
  try {
    const spawns: string[] = [];
    let interrupted: "dead" | null = null;
    const base = stagePorts(stage, spawns) as PipelinePorts & { advanceWallClock(ms: number): void };
    const ports: PipelinePorts = {
      ...base,
      conversationTurnInterrupted: async () => interrupted,
      restartRecoveryBootStartedAt: () => Date.now() - 60 * 60_000,
      stopInterruptedStageAgent: undefined,
      /* Without the settled-writer stop, the live sibling holds the launch for
         as long as it runs; the stop itself is covered by the passed-stage
         cases above. */
      stopSettledStageWriter: undefined,
      stageHostTreeStillRunning: defaultPipelinePorts().stageHostTreeStillRunning,
      cpuPressureHold: () => null,
      conversationOperatorStopped: async () => false,
    };
    savePipelines([]);
    const created = await createPipelineFromRequest({
      task: "Build after a zombie writer", spec: "AC1", repoDir: stage.worktreeDir, src: stage.transcript,
      stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, access: "read-write", ["prompt"]: "Build it", next: null }],
    } as never, ports);
    if (!created.pipeline) throw new Error(created.error ?? "pipeline creation was unavailable");
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running", conversationId: stage.conversationId });

    const rowKey = `claude:${stage.key.sessionId}`;
    const root = stage.registry.readOnlySnapshot().entries[rowKey]!.structuredHost!.process!;
    expect(stage.registry.captureStructuredTerminationSurvivors(stage.key, root, [unreaped.zombie, siblingIdentity])).not.toBeNull();
    stage.child.kill();
    await settles(() => processIdentityStatus(root) === "dead", "the engine's exit");
    stage.registry.upsert({ ...stage.registry.readOnlySnapshot().entries[rowKey]!, status: "dead" });
    interrupted = "dead";
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    await tickPipelines([], ports);
    const held = loadPipelines()[0]!;
    expect(spawns).toHaveLength(1);
    expect(held.runs[0]!.attempts.at(-1)).toMatchObject({ n: 2, state: "pending" });
    expect(held.stateDetail).toBe(`waiting for an earlier stage agent to stop before a new attempt starts in its worktree: ${stage.conversationId}: process ${sibling.pid} captured from its stopped host may still be running`);

    sibling.kill("SIGKILL");
    await sibling.exited;
    /* The zombie is still in the process table, unreaped, when the launch goes. */
    expect(procBackend.processExited(unreaped.zombie.pid)).toBeTrue();
    expect(processIdentityStatus(unreaped.zombie)).toBe("alive");
    await tickPipelines([], ports);
    expect(spawns).toHaveLength(2);
    expect(loadPipelines()[0]!.stateDetail ?? "").not.toContain("waiting for an earlier stage agent");
  } finally {
    stage.child.kill();
    try { sibling.kill("SIGKILL"); } catch { /* gone */ }
    await Promise.all([stage.child.exited, sibling.exited, unreaped.stop()]);
  }
}, 30_000);

/* Drive stage settlement and the next launch with a real runtime journal and
   delivery controller, while startup has no adopted transport for old hosts. */
test.each(["TERM-resistant host", "two earlier agents", "reused recorded pid", "settlement reap"] as const)(
  "stage start during deferred startup cleans up recorded earlier agents: %s", async scenario => {
    const spawns: string[] = [];
    const journal = new RuntimeJournal(path.join(isolated, `stage-start-${scenario}.sqlite`), { structuredHosts: true });
    const client = runtimeJournalClient(journal);
    const resistant = scenario === "TERM-resistant host"
      ? await orphanWriterTree({ engineIgnoresTerm: true, toolIgnoresTerm: true }) : null;
    let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
    const actions: Array<{ conversationId: string; onlyIfIdle?: unknown; action: string }> = [];
    const retired: string[] = [];
    try {
      fixture = await passedStageWithCapturedTree(spawns, () => (target, operationId) => stopSettledPipelineStageWriter(target, {
        operationId, client, budgetMs: 5_000,
        action: async ({ transcriptPath, ...request }) => {
          actions.push({ conversationId: request.conversationId!, onlyIfIdle: request.onlyIfIdle, action: request.action });
          return (await dispatchStructuredControl({ path: transcriptPath, ...request },
            { registry: fixture!.stage.registry, client, enabled: () => true }))!;
        },
      }), { earlierStage: scenario === "two earlier agents" || scenario === "reused recorded pid" ? true : undefined,
        engineAfterPass: resistant?.engine, frozenAt: Date.parse("2026-11-14T09:00:00.000Z"),
        reusePlanIdentities: scenario === "reused recorded pid" ? true : undefined });
      const { stage, ports, plan } = fixture;
      const hosts = [stage, ...(plan ? [plan] : [])];
      await bindStructuredDeliveryQueue([], { registry: stage.registry, client, deferStartupWork: true });
      for (const host of hosts) journal.append({ scope: { type: "session", id: host.conversationId }, kind: "session-status", payload: {
        conversationId: host.conversationId, sessionKey: host.key, hostKind: "claude-broker", host: "hosted", turn: "idle",
        activeTurnId: null, attentionIds: [], provenance: "structured", artifactPath: host.transcript,
        writerClaim: "structured-host:severed-stage-fixture:1", capabilities: { steer: true, structuredAttention: true },
      } });
      if (scenario === "settlement reap") {
        ports.stageHostResident = defaultPipelinePorts().stageHostResident;
        ports.stopStageAgent = async target => {
          retired.push(target.conversationId!);
          return retirePipelineStageAgent(target, { client, budgetMs: 5_000,
            action: async ({ transcriptPath, ...request }) => (await dispatchStructuredControl({ path: transcriptPath, ...request },
              { registry: stage.registry, client, enabled: () => true }))! });
        };
      }
      const spawn = ports.spawnAgent;
      ports.spawnAgent = async (input, reserved) => {
        expect(fixture!.alive()).toEqual(["dead", "dead"]);
        if (resistant) {
          expect(processIdentityStatus(resistant.engine)).toBe("dead");
          expect(processIdentityStatus(resistant.tool)).toBe("dead");
        }
        if (plan) expect(plan.alive()).toEqual(scenario === "reused recorded pid" ? ["alive", "alive"] : ["dead", "dead"]);
        return spawn(input, reserved);
      };
      // Settlement and preparation may take separate ticks. No retry or seat
      // action is permitted; every old host must be gone at the first launch.
      for (let tick = 0; tick < 6 && spawns.length < (plan ? 3 : 2); tick++) {
        await tickPipelines(fixture.endedTurns, ports);
        ports.advanceWallClock(10_000);
      }
      const lane = loadPipelines()[0]!;
      expect(spawns).toHaveLength(plan ? 3 : 2);
      expect(lane.runs.at(-1)!.attempts[0]).toMatchObject({ state: "running", launchId: plan ? "replacement-2" : "replacement-1" });
      expect(lane.runs.at(-1)!.attempts[0]!.priorWriterStops).toBeUndefined();
      if (scenario === "settlement reap") expect(retired).toContain(stage.conversationId);
      else {
        expect(actions.map(action => action.conversationId)).toEqual(scenario === "two earlier agents"
          ? [stage.conversationId, plan!.conversationId] : [stage.conversationId]);
        expect(actions.every(action => action.action === "kill" && action.onlyIfIdle)).toBeTrue();
      }
    } finally {
      await fixture?.cleanup();
      await resistant?.stop();
      await bindStructuredDeliveryQueue([], { registry: fixture?.stage.registry, client: null });
      journal.close();
    }
  }, 30_000);

test("stage start reports only survivors still alive after another earlier agent's stop awaits", async () => {
  const spawns: string[] = [];
  let fixture: Awaited<ReturnType<typeof passedStageWithCapturedTree>> | null = null;
  const rounds = new Map<string, number>();
  try {
    fixture = await passedStageWithCapturedTree(spawns, () => async (target, operationId) => {
      const round = (rounds.get(target.conversationId!) ?? 0) + 1;
      rounds.set(target.conversationId!, round);
      if (target.conversationId === fixture!.plan!.conversationId && round === 3) {
        // The newer host exits while the older host's stop is awaiting work.
        fixture!.stage.child.kill();
        fixture!.helper.kill("SIGKILL");
        await Promise.all([fixture!.stage.child.exited, fixture!.helper.exited]);
      }
      return stopSettledPipelineStageWriter(target, { operationId, client: null,
        termination: { signal: () => {}, graceMs: 20, deadlineMs: 80 } });
    }, { earlierStage: true, frozenAt: Date.parse("2026-11-14T09:00:00.000Z") });
    for (let tick = 0; tick < 8 && loadPipelines()[0]!.state !== "needs_decision"; tick++) {
      await tickPipelines(fixture.endedTurns, fixture.ports);
      fixture.ports.advanceWallClock(5_000);
    }
    const lane = loadPipelines()[0]!;
    expect(lane.state).toBe("needs_decision");
    expect(lane.stateDetail).toContain(fixture.plan!.conversationId);
    expect(lane.stateDetail).not.toContain(fixture.stage.conversationId);
    expect(lane.runs.at(-1)!.attempts[0]!.priorWriterStops).toHaveLength(1);
    expect(lane.runs.at(-1)!.attempts[0]!.priorWriterStops![0]).toMatchObject({ conversationId: fixture.plan!.conversationId, tries: 3 });
    expect(fixture.alive()).toEqual(["dead", "dead"]);
    expect(fixture.plan!.alive()).toEqual(["alive", "alive"]);
    expect(spawns).toHaveLength(2);
  } finally { await fixture?.cleanup(); }
}, 30_000);

test("a fresh controller releases a queued stop once the recorded children have exited", async () => {
  const spawns: string[] = [];
  const fixture = await passedStageWithCapturedTree(spawns, () => async (_target, operationId) =>
    ({ outcome: "unconfirmed", operationId, detail: "kill queued" }), { frozenAt: Date.parse("2026-08-29T04:00:00Z") });
  try {
    for (let round = 0; round < 4 && !loadPipelines()[0]?.runs.at(-1)?.attempts.at(-1)?.priorWriterStops; round++)
      await tickPipelines(fixture.endedTurns, fixture.ports);
    expect(await persistedPriorWriterStop()).toMatchObject({ tries: 1 });
    expect(spawns).toHaveLength(1);
    await fixture.cleanup();
    const restarted = await restartedPriorWriterStops(fixture, null);
    expect(restarted.stops).toEqual([]);
    expect(restarted.sent).toEqual([]);
    expect(restarted.spawned).toHaveLength(1);
  } finally { await fixture.cleanup(); }
}, 30_000);
