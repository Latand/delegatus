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
  await adoptCloudWorkers(() => {});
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
