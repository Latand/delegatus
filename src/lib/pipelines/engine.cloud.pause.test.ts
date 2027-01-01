import { expect, test, patchPipeline, savePipelines, tickPipelines, path } from "./engine.fixture";
import { spawnSync } from "node:child_process";
import type { CloudTaskObservation } from "./cloudStage";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { attempt, fixture, lane, pass, stage, step, submitted, taskId, taskUrl } from "./engine.cloud.fixture";

// #5784: a pause never strands a lane on a stage that runs in the cloud. The
// remote turn has no local host to stop, so resume reattaches to its task and
// only an explicit move to another runtime gives the task up.
type Runtime = "codex-cloud" | "claude-cloud";
const runtimes: Runtime[] = ["codex-cloud", "claude-cloud"];
const label = (runtime: Runtime) => runtime === "claude-cloud" ? "Claude Cloud" : "Codex Cloud";
const pauses = runtimes.flatMap(runtime => ["stopNow", "plain"].map(pause => [runtime, pause] as const));

async function cloudLane(runtime: Runtime) {
  const claude = runtime === "claude-cloud", model = claude ? "opus" : "gpt-6.1-sol";
  const f = await fixture({ stages: [{ ...stage, runtime, ...(claude ? { engine: "claude" as const, model, effort: "high" } : {}) }] });
  const remote = { state: "pending" as CloudTaskObservation["state"], finals: 0 };
  f.client.poll = async input => { f.reads.push(input); return remote.state === "failed" ? { state: "failed", error: "Provider failure", model } : { state: remote.state, model } as CloudTaskObservation; };
  f.client.readFinalMessage = async () => { remote.finals++; return { message: pass, model }; };
  const act = (request: Parameters<typeof patchPipeline>[1]) => patchPipeline(lane().id, request, f.h.ports);
  const later = async (passes = 1) => { for (let i = 0; i < passes; i++) { f.h.advanceWallClock(60_000); await step(f.h); } };
  return { ...f, remote, act, later };
}
type CloudLane = Awaited<ReturnType<typeof cloudLane>>;

async function pausedLane(runtime: Runtime, pause: string) {
  const f = await cloudLane(runtime);
  await submitted(f.h);
  await f.later();
  expect(attempt().cloud).toMatchObject({ phase: "polling", taskId });
  const paused = await f.act({ action: "pause", ...(pause === "stopNow" ? { stopNow: true } : {}) });
  expect(paused.error).toBeUndefined();
  return { ...f, paused };
}

/** One controller pass in a new process over the same state, as after a restart. */
function restarted(f: CloudLane) {
  const child = spawnSync(process.execPath, [path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts"), lane().id,
    "held-read", f.h.ports.now(), f.remote.state], { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
  expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
  return JSON.parse(child.stdout) as { reads: number; submissions: number };
}

const attempts = () => lane().runs[0]!.attempts;

test.each(pauses)("resume after a pause reattaches to the same %s task and takes its result once (%s pause)", async (runtime, pause) => {
  const f = await pausedLane(runtime, pause);
  f.remote.state = "completed"; // The turn ends while the lane is paused.
  await f.later(2);
  expect(lane().state).toBe("paused");
  expect(attempt().verdict ?? null).toBeNull();

  expect((await f.act({ action: "resume" })).pipeline?.state).toBe("running");
  await f.later(3);
  expect(attempt()).toMatchObject({ n: 1, state: "passed", cloud: { taskId } });
  expect(attempts()).toHaveLength(1);
  expect(f.submits).toHaveLength(1);
  expect(f.remote.finals).toBe(1);
});

test.each(pauses)("a resumed %s turn that still runs is polled again, across a restart at each step (%s pause)", async (runtime, pause) => {
  const f = await pausedLane(runtime, pause);
  expect(restarted(f).submissions).toBe(0);
  expect(lane().state).toBe("paused");
  expect((await f.act({ action: "resume" })).pipeline?.state).toBe("running");
  f.h.advanceWallClock(60_000);
  expect(restarted(f)).toEqual({ reads: 1, submissions: 0 });
  expect({ state: lane().state, taskId: attempt().cloud?.taskId }).toEqual({ state: "running", taskId });
  f.remote.state = "completed";
  await f.later(3);
  expect(attempt()).toMatchObject({ n: 1, state: "passed" });
  expect(f.submits).toHaveLength(1);
});

test.each(pauses)("override-stage to local and retry-stage give a paused %s task up and start attempt 2 (%s pause)", async (runtime, pause) => {
  const f = await pausedLane(runtime, pause);
  expect((await f.act({ action: "override-stage", stageId: "review", runtime: "local" })).error).toBeUndefined();
  expect(restarted(f).submissions).toBe(0);
  const retried = await f.act({ action: "retry-stage", expectedStageId: "review", expectedAttempt: 1 });
  expect(retried.error).toBeUndefined();
  expect(retried.pipeline).toMatchObject({ state: "running", pausedState: null, cursor: { state: "pending" } });
  expect(retried.pipeline?.pause).toBeUndefined();

  const reads = f.reads.length;
  f.remote.state = "completed"; // The abandoned turn still ends, and nobody takes its answer.
  await f.later(2);
  expect(attempts()).toHaveLength(2);
  expect(attempts()[0]).toMatchObject({ state: "failed", cloud: { taskId, submissionAbandoned: { reason: expect.stringContaining(`task ${taskId} is abandoned`) } } });
  expect(attempts()[0]!.verdict ?? null).toBeNull();
  expect(attempts()[1]).toMatchObject({ n: 2, verdict: null });
  expect(attempts()[1]!.cloud).toBeUndefined();
  expect(f.h.spawnInputs).toHaveLength(1);
  expect({ submits: f.submits.length, reads: f.reads.length, finals: f.remote.finals }).toEqual({ submits: 1, reads, finals: 0 });
});

test.each(pauses)("retry-stage and skip-stage on a paused %s task name the way on and change nothing (%s pause)", async (runtime, pause) => {
  const f = await pausedLane(runtime, pause);
  const before = JSON.stringify(lane());
  for (const action of ["retry-stage", "skip-stage"] as const) for (const guard of [{}, { expectedStageId: "review", expectedAttempt: 1 }]) {
    const refused = await f.act({ action, ...guard });
    expect({ status: refused.status, pipeline: refused.pipeline }).toEqual({ status: 409, pipeline: undefined });
    for (const part of [taskId, label(runtime), "resume", "override-stage runtime=local"]) expect(refused.error).toContain(part);
    expect(JSON.stringify(lane())).toBe(before);
  }
  // A caller that saw another attempt is still told so.
  expect(await f.act({ action: "retry-stage", expectedStageId: "review", expectedAttempt: 2 })).toMatchObject({ code: "STAGE_CHANGED" });
});

test.each(runtimes)("a lane paused after its %s read parked can give the task up too", async runtime => {
  const f = await cloudLane(runtime);
  await submitted(f.h);
  f.client.poll = async () => { throw new Error("provider read refused"); };
  for (let i = 0; i < 8 && lane().state === "running"; i++) await f.later();
  expect(lane().state).toBe("needs_decision");
  expect((await f.act({ action: "pause" })).error).toBeUndefined();
  const guard = { expectedStageId: "review", expectedAttempt: 1 };
  expect((await f.act({ action: "retry-stage", ...guard })).error).toContain("resume the lane");
  expect((await f.act({ action: "override-stage", stageId: "review", runtime: "local" })).error).toBeUndefined();
  expect((await f.act({ action: "retry-stage", ...guard })).pipeline?.state).toBe("running");
  await f.later(2);
  expect(attempts()[0]?.cloud?.submissionAbandoned).toBeDefined();
  expect({ attempts: attempts().length, submits: f.submits.length, local: f.h.spawnInputs.length }).toEqual({ attempts: 2, submits: 1, local: 1 });
});

test.each(runtimes)("retry-stage and skip-stage on a running %s task name the way on", async runtime => {
  const f = await cloudLane(runtime);
  await submitted(f.h);
  for (const action of ["retry-stage", "skip-stage"] as const) {
    const refused = await f.act({ action });
    expect(refused.status).toBe(409);
    for (const part of [taskId, "pause", "override-stage runtime=local"]) expect(refused.error).toContain(part);
  }
  expect(lane().state).toBe("running");
});

test.each(runtimes)("a stopNow pause of a %s turn says the remote turn goes on and records no host stop", async runtime => {
  const f = await pausedLane(runtime, "stopNow");
  expect(attempt().suspension).toBeUndefined();
  for (const part of [label(runtime), taskId, "keeps running"]) expect(f.paused.pipeline?.stateDetail).toContain(part);
});

test.each(runtimes.flatMap(runtime => ["paused", "resumed", "retried"].map(accepted => [runtime, accepted] as const)))(
  "a %s lane an earlier controller left %s behind a host stop goes on after a restart", async (runtime, accepted) => {
    const f = await cloudLane(runtime);
    await submitted(f.h);
    const record = lane(), at = f.h.ports.now();
    Object.assign(record, { state: "paused", pausedState: "running", pausedAt: at, pause: { actor: null } });
    record.runs[0]!.attempts[0]!.suspension = { reason: "pause", detail: "pipeline paused", requestedAt: at, stoppedAt: at,
      ...(accepted !== "paused" ? { resumeRequestedAt: at } : {}), ...(accepted === "retried" ? { retryRequestedAt: at } : {}) };
    savePipelines([record]);
    f.h.advanceWallClock(60_000);
    expect(restarted(f).submissions).toBe(0);
    expect(attempt().suspension).toBeUndefined();
    expect(lane().state).toBe(accepted === "paused" ? "paused" : "running");
    if (accepted === "paused") expect((await f.act({ action: "resume" })).pipeline?.state).toBe("running");
    f.remote.state = "completed";
    await f.later(3);
    expect(attempt()).toMatchObject({ n: 1, state: "passed" });
    expect(f.submits).toHaveLength(1);
  });

test.each(runtimes)("a read of a %s task still in flight when retry gives it up changes nothing", async runtime => {
  const f = await cloudLane(runtime);
  await submitted(f.h);
  const entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
  f.client.poll = async () => { entered.resolve(); await answer.promise; return { state: "completed", model: runtime === "claude-cloud" ? "opus" : "gpt-6.1-sol" }; };
  f.h.advanceWallClock(60_000);
  await tickPipelines([], f.h.ports);
  await entered.promise;
  expect((await f.act({ action: "pause", stopNow: true })).error).toBeUndefined();
  expect((await f.act({ action: "override-stage", stageId: "review", runtime: "local" })).error).toBeUndefined();
  expect((await f.act({ action: "retry-stage" })).error).toBeUndefined();
  answer.resolve();
  await settlePipelineControllerJobs();
  await f.later(2);
  expect(attempts()[0]).toMatchObject({ state: "failed", cloud: { phase: "polling", submissionAbandoned: expect.anything() } });
  expect(attempts()[0]!.cloud?.result).toBeUndefined();
  expect({ attempts: attempts().length, submits: f.submits.length, finals: f.remote.finals }).toEqual({ attempts: 2, submits: 1, finals: 0 });
});

/** Pause while the submission is on its way, before any task id came back. */
async function pausedSubmission(runtime: Runtime) {
  const f = await cloudLane(runtime);
  const entered = Promise.withResolvers<void>(), reply = Promise.withResolvers<{ taskId: string; taskUrl: string }>();
  f.client.submit = async input => { f.submits.push(input); entered.resolve(); return reply.promise; };
  for (let i = 0; i < 4 && !f.submits.length; i++) { await tickPipelines([], f.h.ports); await Promise.race([entered.promise, settlePipelineControllerJobs()]); }
  expect(attempt().cloud).toMatchObject({ phase: "submitting", taskId: null });
  expect((await f.act({ action: "pause", stopNow: true })).error).toBeUndefined();
  for (const local of [false, true]) {
    if (local) expect((await f.act({ action: "override-stage", stageId: "review", runtime: "local" })).error).toBeUndefined();
    for (const action of ["retry-stage", "skip-stage"] as const) {
      const refused = await f.act({ action });
      expect(refused.status).toBe(409);
      for (const part of ["no task id", "already be running", "Resume the lane"]) expect(refused.error).toContain(part);
    }
  }
  return { ...f, reply };
}

test.each(runtimes)("a %s submission answered during the pause is the one resume reattaches to", async runtime => {
  const f = await pausedSubmission(runtime);
  f.reply.resolve({ taskId, taskUrl });
  await settlePipelineControllerJobs();
  expect(lane().state).toBe("paused");
  expect(attempt().cloud).toMatchObject({ phase: "polling", taskId });
  expect((await f.act({ action: "resume" })).pipeline?.state).toBe("running");
  f.remote.state = "completed";
  await f.later(3);
  expect(attempt()).toMatchObject({ n: 1, state: "passed" });
  expect(f.submits).toHaveLength(1);
});

test.each(runtimes)("a %s submission lost during the pause stays unknown and starts nothing", async runtime => {
  const f = await pausedSubmission(runtime);
  f.reply.reject(new Error("connection lost"));
  await settlePipelineControllerJobs();
  expect(attempt().cloud).toMatchObject({ phase: "submitting", taskId: null });
  expect((await f.act({ action: "resume" })).pipeline?.state).toBe("running");
  await f.later(3);
  expect(lane().state).toBe("needs_decision");
  expect(attempt().cloud).toMatchObject({ phase: "failed", submissionUnresolved: true });
  // Codex Cloud has no lookup, so no retry may start work beside it.
  if (runtime === "codex-cloud") expect((await f.act({ action: "retry-stage" })).error).toContain("outcome unknown");
  expect({ attempts: attempts().length, submits: f.submits.length, local: f.h.spawnInputs.length }).toEqual({ attempts: 1, submits: 1, local: 0 });
});

test("retry-stage of a failed cloud task starts attempt 2 although its account is used up", async () => {
  const f = await cloudLane("codex-cloud");
  await submitted(f.h);
  f.remote.state = "failed";
  await f.later(2);
  expect(attempt().cloud).toMatchObject({ phase: "failed", failureConfirmed: true });
  f.h.ports.accountExhausted = (_engine, accountId) => accountId === "cloud-account";
  expect((await f.act({ action: "retry-stage" })).pipeline?.state).toBe("running");
  expect(attempt().suspension).toBeUndefined();
  await f.later();
  expect(attempt().n).toBe(2);
});
