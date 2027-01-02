import { afterEach } from "bun:test";
import {
  expect, test, harness, create, createPipelineFromRequest, tickPipelines, engineModule, patchPipeline,
  loadPipelines, savePipelines, pipelineRevision, RUN_STAGES,
} from "./engine.fixture";
import { acquireWorker, activeWorkers, releaseWorker, workerGrant } from "@/lib/state/workerSlots";
import { setProjectWorkerLimit } from "@/lib/operator/workerLimit";
import { projectWorkerCounts } from "@/lib/orchestrator/workerCount";

const current = () => loadPipelines()[0]!;
const row = () => {
  const lane = current();
  return lane.runs.find(run => run.stageId === lane.cursor?.stageId)?.attempts.at(-1);
};
const actor = { kind: "operator", via: "test" } as const;

afterEach(async () => {
  for (const owner of activeWorkers()) await releaseWorker(owner.grant_id, "verified-exit");
  savePipelines([]);
});

async function occupy(project: string) {
  setProjectWorkerLimit(project, 1, actor, null);
  const { grant } = await acquireWorker({ project, owner: "fixture", generation: "one", kind: "helper",
    now: "2026-07-01T10:00:00.000Z", dispatch: true });
  expect(grant?.after).toBe(1);
  return grant!;
}

for (const path of ["automatic", "draft", "resume", "activation"] as const) {
  test(`${path} waits at capacity then dispatches one read-only stage`, async () => {
    const h = harness();
    const lane = path === "draft"
      ? (await createPipelineFromRequest({ task: "Plan", repoDir: "/repo", autoStart: false, stages: RUN_STAGES as never }, h.ports)).pipeline!
      : await create(h.ports);
    const blocker = await occupy(lane.project);
    if (path === "draft") expect((await patchPipeline(lane.id, { action: "start" }, h.ports)).error).toBeUndefined();
    if (path === "activation") h.ports.deferStageGit = true;
    for (let pass = 0; pass < 4 && !row()?.workerHold; pass++) await tickPipelines([], h.ports);
    if (path === "resume") {
      expect((await patchPipeline(lane.id, { action: "pause" }, h.ports)).error).toBeUndefined();
      expect((await patchPipeline(lane.id, { action: "resume" }, h.ports)).error).toBeUndefined();
    }
    h.advanceWallClock(600_000);
    await tickPipelines([], h.ports);
    expect(h.spawnInputs).toHaveLength(0);
    expect(current().stateDetail).toContain("waiting for a worker slot");
    expect(row()).toMatchObject({ state: "pending", startedAt: null, workerHold: { limit: 1, running: 1 } });
    expect(row()?.workerGrant).toBeUndefined();
    expect(row()?.spawnCalls ?? 0).toBe(0);
    expect(current().runs[0]!.attempts).toHaveLength(1);
    expect(await releaseWorker(blocker.id, "verified-exit")).toBe(true);
    h.advanceWallClock(10_000);
    await tickPipelines([], h.ports);
    if (path === "activation") await engineModule.drainStageActivations(h.ports);
    await tickPipelines([], h.ports);
    expect(h.spawnInputs).toHaveLength(1);
    const grant = row()?.workerGrant;
    expect(grant).toMatchObject({ before: 0, after: 1, stages: 1, readOnlyStages: 1 });
    expect(workerGrant(grant!.id)).toEqual(grant!);
    expect(projectWorkerCounts().byProject.get(lane.project)).toBe(grant!.after);
    expect(row()?.workerHold).toBeUndefined();
  });
}

for (const outcome of ["pass", "fail", "needs_decision", "skip"] as const) {
  test(`stage ${outcome} retains exactly one waiting successor`, async () => {
    const h = harness();
    const lane = await create(h.ports);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    const first = row()!;
    expect(h.spawnInputs).toHaveLength(1);
    await releaseWorker(first.workerGrant!.id, "verified-exit");
    const blocker = await occupy(lane.project);
    await tickPipelines([h.finish("/codex/stage-1.jsonl", outcome === "skip" ? "needs_decision" : outcome, "Ready")], h.ports);
    if (outcome === "skip") {
      const result = await patchPipeline(lane.id, { action: "skip-stage" }, h.ports);
      expect(result.pipeline?.cursor?.stageId).toBe("build");
    }
    if (outcome === "fail") {
      expect((await patchPipeline(lane.id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
      expect(current().workerRetry?.hold.limit).toBe(1);
    }
    if (outcome === "needs_decision") {
      const request = { action: "resolve-decision" as const, answer: "Continue", clientRequestId: "answer",
        expectedStageId: "plan", expectedAttempt: 1, expectedRevision: pipelineRevision(current()) };
      expect((await patchPipeline(lane.id, request, h.ports)).error).toBeUndefined();
      expect((await patchPipeline(lane.id, request, h.ports)).error).toBeUndefined();
    }
    await tickPipelines([], h.ports);
    expect(h.spawnInputs).toHaveLength(1);
    expect(current().stateDetail).toContain("waiting for a worker slot");
    await releaseWorker(blocker.id, "verified-exit");
    h.advanceWallClock(10_000);
    for (let pass = 0; pass < 3; pass++) await tickPipelines([], h.ports);
    await engineModule.drainStageActivations(h.ports);
    expect(h.spawnInputs).toHaveLength(2);
    expect(row()?.workerGrant).toMatchObject({ after: 1, before: 0, limit: 1 });
    expect(current().workerRetry).toBeUndefined();
  });
}

test("a runtime switch rechecks capacity after preparation and preserves the continuation budget", async () => {
  const h = harness();
  const lane = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const stored = current();
  const attempt = stored.runs[0]!.attempts[0]!;
  await releaseWorker(attempt.workerGrant!.id, "verified-exit");
  const blocker = await occupy(lane.project);
  const from = { engine: "claude" as const, model: "fable", effort: "high", serviceTier: null, accountId: attempt.accountId!,
    launchId: attempt.launchId, conversationId: attempt.conversationId!, sessionId: attempt.sessionId, agentPath: attempt.agentPath };
  const to = { ...from, model: "opus", accountPinned: false };
  attempt.runtimeSwitches = [{ id: "switch", seq: 1, mode: "fork", phase: "requested", from, to,
    actor: { kind: "operator" }, requestedAt: h.ports.now() }];
  savePipelines([stored]);
  const effects: string[] = [];
  h.ports.runtimeSwitchControl = async (_id, _path, action) => { effects.push(action); };
  h.ports.runtimeSwitchOutcome = async () => ({ state: "applied" });
  h.ports.resumeSeveredTurn = async () => { effects.push("resume"); return true; };
  h.ports.runtimeSwitchDelivery = () => effects.includes("resume")
    ? { state: "delivered", at: h.ports.now() } : { state: "pending" };
  h.ports.conversationGeneration = () => ({ ...to, sessionId: "session-next", agentPath: from.agentPath! });
  await engineModule.drainRuntimeSwitches(h.ports);
  expect(row()?.workerHold?.running).toBe(1);
  h.advanceWallClock(900_000);
  setProjectWorkerLimit(lane.project, 2, actor, null);
  h.ports.durableTurnEvidence = async () => {
    setProjectWorkerLimit(lane.project, 1, actor, null);
    return null;
  };
  await engineModule.drainRuntimeSwitches(h.ports);
  expect(effects).toEqual([]);
  expect(row()?.workerHold?.limit).toBe(1);
  expect(activeWorkers()).toHaveLength(1);
  await releaseWorker(blocker.id, "verified-exit");
  h.advanceWallClock(10_000);
  h.ports.durableTurnEvidence = async () => ({ turn: "busy", message: null, turnStartedAt: Date.parse(h.ports.now()) });
  await engineModule.drainRuntimeSwitches(h.ports);
  await engineModule.drainRuntimeSwitches(h.ports);
  expect(effects).toEqual(["interrupt", "reconfigure", "resume"]);
  expect(row()?.runtimeSwitches?.[0]?.phase).toBe("committed");
  expect(row()?.workerGrant).toMatchObject({ before: 0, after: 1, origin: "recovery" });
  expect(projectWorkerCounts().byProject.get(lane.project)).toBe(1);
});

test("a cancelled worker wait cannot run on a later capacity wake", async () => {
  const h = harness();
  const lane = await create(h.ports);
  const blocker = await occupy(lane.project);
  for (let pass = 0; pass < 4 && !row()?.workerHold; pass++) await tickPipelines([], h.ports);
  expect(row()?.workerHold?.running).toBe(1);
  expect((await patchPipeline(lane.id, { action: "close" }, h.ports)).error).toBeUndefined();
  await releaseWorker(blocker.id, "verified-exit");
  h.advanceWallClock(10_000);
  await tickPipelines([], h.ports);
  await engineModule.drainStageActivations(h.ports);
  expect(h.spawnInputs).toHaveLength(0);
  expect(activeWorkers()).toHaveLength(0);
});

test("Cloud reserve waits for the helper, then submits once and accounts for the reviewer", async () => {
  const { fixture, step, submitted, attempt, lane } = await import("./engine.cloud.fixture");
  const { h, submits } = await fixture();
  const blocker = await occupy(lane().project);
  for (let pass = 0; pass < 3; pass++) await step(h);
  expect(submits).toHaveLength(0);
  expect(attempt().workerHold?.running).toBe(1);
  expect(attempt().cloud).toBeUndefined();
  await releaseWorker(blocker.id, "verified-exit");
  h.advanceWallClock(10_000);
  await submitted(h);
  expect(submits).toHaveLength(1);
  expect(attempt().workerGrant).toMatchObject({ kind: "cloud", stages: 1, before: 0, after: 1 });
  expect(projectWorkerCounts().byProject.get(lane().project)).toBe(1);
  await step(h);
  expect(submits).toHaveLength(1);
}, 30000);

test("startup imports an existing Cloud task once and retains an uncertain submission", async () => {
  const { fixture, submitted, lane } = await import("./engine.cloud.fixture");
  const { adoptCloudWorkers } = await import("@/lib/runtime/workerCustody");
  const { h, submits } = await fixture();
  await submitted(h);
  const legacy = lane();
  const attempt = legacy.runs[0]!.attempts.at(-1)!;
  await releaseWorker(attempt.workerGrant!.id, "verified-exit");
  delete attempt.workerGrant;
  savePipelines([legacy]);
  const { Database, path } = await import("./engine.fixture");
  const { initializeStateCollections, advancePipelineControllerUpgrade } = await import("@/lib/state/sqliteStateStore");
  const filename = path.join(process.env.LLV_STATE_DIR!, "state.sqlite");
  const db = new Database(filename);
  const helper = () => acquireWorker({ owner: "other", generation: "one", project: legacy.project, kind: "helper" });
  setProjectWorkerLimit(legacy.project, 1, actor, null);
  try {
    db.exec(`DELETE FROM pipeline_controller_work WHERE kind='legacy-cloud';
      UPDATE pipeline_controller_work_meta SET version=2`);
    initializeStateCollections(filename, []);
    expect(await advancePipelineControllerUpgrade(filename)).toBe(true);
    expect((await helper()).hold?.reason).toBe("unavailable");
    // Interruption after the final slice must leave the admission fence up.
    await expect(adoptCloudWorkers(() => { throw new Error("shutdown"); })).rejects.toThrow("shutdown");
    expect((await helper()).hold?.reason).toBe("unavailable");
    await adoptCloudWorkers(() => {});
    expect((await helper()).hold).toMatchObject({ reason: "capacity", running: 1 });
  } finally { db.close(); }
  expect(activeWorkers()).toHaveLength(1);
  const id = activeWorkers()[0]!.grant_id;
  expect(workerGrant(id)).toMatchObject({ kind: "cloud", origin: "adoption", after: 1 });
  await releaseWorker(id, "verified-exit");
  Object.assign(attempt.cloud!, { phase: "submitting", submissionUnresolved: true, taskId: null, taskUrl: null });
  savePipelines([legacy]);
  await adoptCloudWorkers(() => {});
  await adoptCloudWorkers(() => {});
  expect(activeWorkers()).toHaveLength(1);
  expect(submits).toHaveLength(1);
}, 30000);

test("a boot refused pipeline authority counts its workers and admits new ones once authority returns", async () => {
  const { fixture, submitted, lane } = await import("./engine.cloud.fixture");
  const { AgentRegistry, Database, fs, path, spawn, stopFixtureProcess } = await import("./engine.fixture");
  const { withPipelineMutation } = await import("./store");
  const { initializeStateCollections } = await import("@/lib/state/sqliteStateStore");
  const { captureProcessIdentity } = await import("@/lib/processIdentity");
  const { projectForCwd } = await import("@/lib/scanner/describe");
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { adoptStructuredHostsAtStartup } = await import("@/lib/runtime/startup");
  const { bindStructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryController");
  const { addStructuredRestartConversation, runtimeJournalClient } = await import("@/lib/runtime/startupRecipient.fixture");
  const { h } = await fixture();
  await submitted(h);
  const legacy = lane();
  const attempt = legacy.runs[0]!.attempts.at(-1)!;
  await releaseWorker(attempt.workerGrant!.id, "verified-exit");
  delete attempt.workerGrant;
  savePipelines([legacy]);

  // One live pipeline host: refused evidence fences it, so the pass skips it.
  const directory = fs.mkdtempSync(path.join(process.env.LLV_STATE_DIR!, "refused-boot-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const engine = spawn("sleep", ["120"], { stdio: "ignore" });
  const key = { engine: "codex" as const, sessionId: "bbbbbbbb-4444-0444-0444-bbbbbbbbbbbb" };
  const { conversation } = addStructuredRestartConversation(registry, directory, { ...key, status: "idle", turn: "idle" });
  registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: "previous",
    role: "builder", stageId: "build", stageOrder: 0, round: 1, slot: "build:1", parentConversationId: null });
  const entry = registry.hostEntry(key)!;
  registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(engine.pid!) } });

  const filename = path.join(process.env.LLV_STATE_DIR!, "state.sqlite");
  const db = new Database(filename);
  db.exec(`DELETE FROM pipeline_controller_work WHERE kind='legacy-cloud';
    UPDATE pipeline_controller_work_meta SET version=2`);
  initializeStateCollections(filename, []);
  const fenced = () => !!db.query("SELECT 1 FROM worker_cloud_upgrade").get();
  expect(fenced()).toBe(true);

  const request = (project: string) => acquireWorker({ owner: "lane:new", generation: "one", project, kind: "local" });
  const hostProject = projectForCwd(directory)!;
  for (const project of [legacy.project, hostProject]) setProjectWorkerLimit(project, 1, actor, null);
  let timers: Array<() => unknown> = [];
  const elapse = async () => { for (const run of timers.splice(0)) await run(); };
  const boot = () => adoptStructuredHostsAtStartup({ registry, client: runtimeJournalClient(journal), orchestratorSeats: () => [],
    refreshTranscriptState: async () => {}, resolveCodexOwner: () => null, resolveClaudeOwner: () => null,
    adopt: async () => [], adoptClaude: async () => [],
    schedule: callback => { timers.push(callback); return { unref() {} }; } });
  const lockWait = process.env.LLV_PIPELINE_LOCK_WAIT_MS;
  process.env.LLV_PIPELINE_LOCK_WAIT_MS = "400";
  const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const writer = withPipelineMutation(async () => { held.resolve(); await release.promise; });
  try {
    await held.promise;
    await boot();
    // Authority is still refused: a retry keeps the fence and stays owed.
    await elapse();
    expect(fenced()).toBe(true);
    expect(activeWorkers()).toEqual([]);
    expect((await request("elsewhere")).hold?.reason).toBe("unavailable");
    release.resolve();
    await writer;
    for (let round = 0; round < 3; round++) {
      await elapse();
      await boot();
    }
    expect(fenced()).toBe(false);
    expect(activeWorkers().map(row => [row.kind, row.project]).sort()).toEqual([["cloud", legacy.project], ["helper", hostProject]].sort());
    expect((await request(legacy.project)).hold).toMatchObject({ reason: "capacity", running: 1 });
    expect((await request(hostProject)).hold).toMatchObject({ reason: "capacity", running: 1 });
    expect((await request("elsewhere")).grant).toMatchObject({ before: 0, after: 1 });
  } finally {
    release.resolve();
    await writer;
    timers = [];
    if (lockWait === undefined) delete process.env.LLV_PIPELINE_LOCK_WAIT_MS;
    else process.env.LLV_PIPELINE_LOCK_WAIT_MS = lockWait;
    await bindStructuredDeliveryQueue([], { registry, client: null });
    await stopFixtureProcess(engine);
    journal.close();
    db.close();
  }
}, 30000);

test("Git guard refusal survives registry reopen and releases exactly one retry at limit one", async () => {
  const { AgentRegistry, setAgentRegistryForTests, defaultPipelinePorts, accountManager, spyOn, path } = await import("./engine.fixture");
  const runtime = await import("@/lib/runtime/client");
  const root = process.env.LLV_STATE_DIR!;
  const open = () => new AgentRegistry(path.join(root, "guard-registry.json"), undefined, undefined, { sqliteMode: "off" });
  let registry = open();
  setAgentRegistryForTests(registry);
  const resolve = spyOn(accountManager, "resolveProjectSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture-account", kind: "managed", home: root, transcriptRoot: root, env: { NODE_ENV: "test" },
  } });
  const client = spyOn(runtime, "runtimeHostClient").mockReturnValue({} as never);
  try {
    const h = harness();
    const lane = await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" },
      engine: "claude", model: "fable", prompt: "Build", next: null }] as never);
    setProjectWorkerLimit(lane.project, 1, actor, null);
    const retry = h.ports.spawnAgent;
    const defaults = defaultPipelinePorts();
    h.ports.stageHostTermination = defaults.stageHostTermination;
    h.ports.spawnReceipt = id => defaultPipelinePorts().spawnReceipt(id);
    // The isolated state root exists and has no Git directory. Run the
    // production reservation, git rev-parse and failure transition.
    h.ports.spawnAgent = (input, ...args) => defaults.spawnAgent({ ...input, cwd: root, requestedAccountId: null }, ...args);
    for (let n = 0; n < 4 && !row()?.launchId; n++) await tickPipelines([], h.ports);
    expect(current().stateDetail).toContain("Git guard cannot read");
    const launch = row()!.launchId!;
    const original = row()!.workerGrant!.id;
    registry.close();
    registry = open();
    setAgentRegistryForTests(registry);
    expect(registry.spawnReceipt(launch)).toMatchObject({ state: "failed", membershipAdmitted: true, stageSetupRefusedBeforeDispatch: true });
    expect(h.ports.spawnReceipt(launch)?.neverBegan).toBeTrue();
    h.ports.spawnAgent = retry;
    await tickPipelines([], h.ports);
    expect(activeWorkers()).toHaveLength(0);
    expect((await patchPipeline(lane.id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    for (let n = 0; n < 4; n++) {
      h.advanceWallClock(10_000);
      await tickPipelines([], h.ports);
    }
    expect(h.spawnInputs).toHaveLength(1);
    expect(row()?.workerGrant?.id).not.toBe(original);
    expect(activeWorkers().map(owner => owner.grant_id)).toEqual([row()!.workerGrant!.id]);
    const ambiguous = await registry.beginSpawnRequestAsync({ engine: "claude", cwd: root, transport: "structured",
      clientAttemptId: "ambiguous", launchProfile: { title: "Unknown launch" } });
    if (ambiguous.kind !== "created") throw new Error("expected a fresh receipt");
    await registry.failStructuredSpawnOffLoop(ambiguous.receipt.launchId, "stage Git guard preparation or activation recheck failed before dispatch");
    expect(h.ports.spawnReceipt(ambiguous.receipt.launchId)?.neverBegan).toBeFalse();
  } finally {
    resolve.mockRestore();
    client.mockRestore();
    setAgentRegistryForTests(null);
    registry.close();
  }
}, 60000);

for (const delayed of [false, true]) {
  test(`scoped reaping retains the last slot until verified exit (delayed: ${delayed})`, async () => {
    const { tickPipelinesController } = await import("./controllerPass");
    const { pipelineCorpus } = await import("./fixtures/corpus");
    const { selectPipelineControllerWork } = await import("./store");
    const h = harness();
    const lane = pipelineCorpus(2, 1)[1]!;
    lane.stages.length = lane.runs.length = 1;
    lane.stages[0]!.next = null;
    lane.publication = "internal";
    lane.state = "completed";
    lane.cursor = null;
    const attempt = lane.runs[0]!.attempts[0]!;
    Object.assign(attempt, { launchId: "launch", gitRetiredLaunchId: "launch",
      conversationId: "conversation_fixture", agentPath: "/fixture/session.jsonl" });
    setProjectWorkerLimit(lane.project, 1, actor, null);
    attempt.workerGrant = (await acquireWorker({ project: lane.project, owner: "lane:" + lane.id,
      generation: JSON.stringify(["build", 1, "local"]), kind: "local", binding: "launch",
      conversation: "conversation_fixture", dispatch: true })).grant;
    expect(attempt.workerGrant?.after).toBe(1);
    savePipelines([lane]);
    let stops = 0, live = true;
    const ports = { ...h.ports, stageHostTermination: undefined, stageHostTreeStillRunning: () => live ? "conversation_fixture" : null,
      stageHostResident: async () => live, conversationAgentActive: async () => false,
      stopStageAgent: async () => {
        stops++;
        live = delayed;
        return { outcome: "stopped" as const };
      } };
    const next = () => acquireWorker({ project: lane.project, owner: "next", generation: "one", kind: "helper" });
    await tickPipelinesController([], ports);
    expect(stops).toBe(1);
    if (delayed) {
      await tickPipelinesController([], ports);
      expect((await next()).hold).toMatchObject({ reason: "capacity", running: 1, limit: 1 });
      live = false;
    }
    await tickPipelinesController([], ports);
    expect((await next()).grant).toMatchObject({ before: 0, after: 1 });
    expect(stops).toBe(1);
    expect(await selectPipelineControllerWork(Date.parse(ports.now()), [], 4)).toHaveLength(0);
  });
}

/* A finished agent that stays alive, idle and connected keeps the lane's one
   slot (#5679). The next stage either starts on a proven exit or parks with
   the agent named; the slot is never given away while that agent may write. */
type PriorStop = "stopped" | "deferred" | "failed" | "unconfirmed" | "no-exit";

async function finishedAgentStaysAlive(stop: () => PriorStop) {
  const h = harness();
  const host = { live: true, stops: [] as string[], busy: false };
  const lane = await create(h.ports);
  Object.assign(h.ports, {
    stageHostTermination: undefined,
    // The production reading of an idle host whose stream is attached.
    stageHostTreeStillRunning: () => null,
    stageHostResident: async (target: { stageId: string }) => target.stageId === "plan" && host.live,
    conversationAgentActive: async () => host.busy,
    stopStageAgent: async () => ({ outcome: "deferred", detail: "recorded host idle state could not be verified" }),
    stopSettledStageWriter: async (_target: unknown, operationId: string) => {
      host.stops.push(operationId);
      const answer = stop();
      if (answer === "stopped") host.live = false;
      if (answer === "stopped" || answer === "no-exit") return { outcome: "stopped" };
      if (answer === "deferred") return { outcome: "deferred" };
      if (answer === "failed") return { outcome: "failed", error: "refused" };
      return { outcome: "unconfirmed", operationId, detail: "no exit receipt" };
    },
  });
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(h.spawnInputs).toHaveLength(1);
  const planGrant = current().runs[0]!.attempts[0]!.workerGrant!.id;
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "pass", "Ready")], h.ports);
  const begun = Date.parse(h.ports.now());
  /** Ticks until the lane starts its next stage, parks or the limit passes. */
  const run = async (limitMinutes: number, stepMs = 10_000) => {
    while (h.spawnInputs.length < 2 && current().state === "running"
      && Date.parse(h.ports.now()) - begun < limitMinutes * 60_000) {
      h.advanceWallClock(stepMs);
      await tickPipelines([], h.ports);
      await engineModule.drainStageActivations(h.ports);
    }
    return (Date.parse(h.ports.now()) - begun) / 60_000;
  };
  return { h, host, lane, planGrant, run };
}

test("a finished agent that stays connected is ended and the next stage starts", async () => {
  const f = await finishedAgentStaysAlive(() => "stopped");
  expect(await f.run(5)).toBeLessThanOrEqual(2);
  expect(f.h.spawnInputs).toHaveLength(2);
  expect(f.host.stops).toHaveLength(1);
  expect(activeWorkers().map(owner => owner.grant_id)).toEqual([row()!.workerGrant!.id]);
  expect(row()!.workerGrant!.id).not.toBe(f.planGrant);
  expect(row()!.workerHold).toBeUndefined();
  expect(current().stateDetail ?? "").not.toContain("worker slot");
});

for (const [answer, minutes, tries, cause] of [
  ["failed", 2, 3, "refused"],
  ["unconfirmed", 2, 3, "no exit receipt"],
  ["no-exit", 12, null, "its exit has not been confirmed for over 10 minutes"],
  ["deferred", 62, null, "its agent is in a turn or has work queued, so it is left to finish for over 60 minutes"],
] as const) {
  test(`a stop that answers ${answer} parks the lane with the agent named, and a retry starts once it is gone`, async () => {
    let now: PriorStop = answer;
    const f = await finishedAgentStaysAlive(() => now);
    const agent = current().runs[0]!.attempts[0]!.conversationId!;
    expect(await f.run(minutes + 2, answer === "deferred" ? 60_000 : 10_000)).toBeLessThanOrEqual(minutes);
    const parked = current();
    expect(parked.state).toBe("needs_decision");
    expect(parked.stateDetail).toContain(`${agent}: the agent of stage plan attempt 1 still holds this lane's worker slot`);
    expect(parked.stateDetail).toContain(cause);
    expect(row()).toMatchObject({ state: "needs_decision" });
    expect(row()!.workerHold).toBeUndefined();
    if (tries) expect(new Set(f.host.stops).size).toBe(tries);
    // The agent may still write, so its slot stays taken.
    expect(f.h.spawnInputs).toHaveLength(1);
    expect(activeWorkers().map(owner => owner.grant_id)).toEqual([f.planGrant]);

    // A retry against the same survivor is bounded again, never a silent wait.
    expect((await patchPipeline(f.lane.id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    expect(current().workerRetry).toBeUndefined();
    now = "stopped";
    for (let pass = 0; pass < 6 && f.h.spawnInputs.length < 2; pass++) {
      f.h.advanceWallClock(10_000);
      await tickPipelines([], f.h.ports);
      await engineModule.drainStageActivations(f.h.ports);
    }
    expect(f.h.spawnInputs).toHaveLength(2);
    expect(activeWorkers().map(owner => owner.grant_id)).toEqual([row()!.workerGrant!.id]);
  });
}

test("a finished agent in a turn is left alone and named, then ended once it is idle", async () => {
  const f = await finishedAgentStaysAlive(() => "stopped");
  f.host.busy = true;
  await f.run(20, 60_000);
  expect(f.host.stops).toEqual([]);
  expect(f.h.spawnInputs).toHaveLength(1);
  const waiting = current();
  expect(waiting.state).toBe("running");
  expect(waiting.stateDetail).toStartWith("waiting for a worker slot: ");
  expect(waiting.stateDetail).toContain("the agent of stage plan attempt 1");
  expect(waiting.stateDetail).toEndWith("its agent is in a turn or has work queued, so it is left to finish");
  // The clock is on the record, so a restarted controller continues it.
  const since = row()!.priorWriterWaitSince!;
  expect(Date.parse(since)).toBeLessThan(Date.parse(f.h.ports.now()) - 15 * 60_000);
  f.host.busy = false;
  await f.run(25);
  expect(f.host.stops).toHaveLength(1);
  expect(f.h.spawnInputs).toHaveLength(2);
  expect(row()!.priorWriterWaitSince).toBeUndefined();
});
