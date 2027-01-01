import { expect, test, patchPipeline, path, savePipelines } from "./engine.fixture";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { injectStateWriteFaultForTests, StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { setClaudeCloudTasks, setCodexCloudEnvironmentId } from "@/lib/projects/settings";
import { createClaudeCloudStageClient } from "./cloudClaudeClient";
import type { CloudTaskObservation } from "./cloudStage";
import { fakeClaudeCloud } from "./claudeCloud.fixture";
import { CloudSubmissionNotStartedError } from "./cloudHostedClient";
import { HostedCloudError } from "./cloudHostedErrors";
import { PIPELINE_CONTROLLER_MAX_JOBS, settlePipelineControllerJobs, startPipelineControllerJob } from "./controllerJobs";
import { pipelineRevision } from "./store";
import { tickPipelinesController } from "./controllerPass";
import { act, builderLane, expectCommitted, expectSavedOnly, finish, stepAfter, type Lane } from "./engine.cloud.collect.fixture";
import { attempt, fixture, lane, pass, stage, step, submitted, taskId, taskUrl } from "./engine.cloud.fixture";
import { CONTAINER_TASK } from "./fixtures/cloudContainer";

// #5784, what a pause must not lose: one paid task at a time, its receipt, and
// the diff of a writer whose container goes away.
type Runtime = "codex-cloud" | "claude-cloud";
const runtimes: Runtime[] = ["codex-cloud", "claude-cloud"];
const modelOf = (runtime: Runtime) => runtime === "claude-cloud" ? "opus" : "gpt-6.1-sol";
const settingsOf = (runtime: Runtime) => runtime === "claude-cloud"
  ? { runtime, engine: "claude" as const, model: "opus", effort: "high" } : { runtime, engine: "codex" as const, model: "gpt-6.1-sol", effort: "xhigh" };
const attempts = () => lane().runs[0]!.attempts;
type Request = Parameters<typeof patchPipeline>[1];

/** Another process, over the same durable state. */
function child(now: string, mode: string, ...args: string[]) {
  const run = spawnSync(process.execPath, probe(now, mode, ...args),
    { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
  expect({ status: run.status, error: run.stderr }).toMatchObject({ status: 0 });
  return JSON.parse(run.stdout);
}
const probe = (now: string, mode: string, ...args: string[]) =>
  [path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts"), lane().id, mode, now, ...args];
const actElsewhere = (now: string, request: Request) => expect(child(now, "action", JSON.stringify(request))).toEqual({ error: null });

/** A reviewer in one cloud, with the other cloud set up and counted as well. */
async function reviewer(runtime: Runtime) {
  const f = await fixture({ stages: [{ ...stage, ...settingsOf(runtime) }] });
  const remote = { state: "pending" as CloudTaskObservation["state"] };
  f.client.poll = async input => { f.reads.push(input); return (remote.state === "failed"
    ? { state: "failed", error: "Provider failure", model: modelOf(runtime) } : { state: remote.state, model: modelOf(runtime) }) as CloudTaskObservation; };
  const other = { submits: 0 }, moved = runtime === "codex-cloud" ? "claude-cloud" : "codex-cloud";
  const second = { ...f.client, supportsModel: () => true, hasEnvironment: async () => true,
    submit: async () => { other.submits++; return { taskId: "second-task", taskUrl: "https://example.com/cloud/second-task" }; } };
  if (moved === "claude-cloud") {
    f.h.ports.claudeCloudClient = second;
    expect(setClaudeCloudTasks(lane().project, [{ accountId: "cloud-account", taskId: "task-fixture" }])).toBe(true);
  } else {
    f.h.ports.cloudClient = second;
    expect(setCodexCloudEnvironmentId(lane().project, "env-fixture")).toBe(true);
  }
  const request = (value: Request) => patchPipeline(lane().id, value, f.h.ports);
  const ok = async (value: Request) => { const result = await request(value); expect(result.error).toBeUndefined(); return result; };
  const later = async (passes = 1) => { for (let i = 0; i < passes; i++) { f.h.advanceWallClock(60_000); await step(f.h); } };
  return { ...f, remote, other, moved, request, ok, later };
}
async function polling(runtime: Runtime) {
  const f = await reviewer(runtime);
  await submitted(f.h); await f.later();
  return f;
}
const toLocal = { action: "override-stage", stageId: "review", runtime: "local" } as const;

test.each(runtimes)("a paused %s task is never followed by a second cloud task, whatever is edited before the next pass", async runtime => {
  const f = await polling(runtime);
  await f.ok({ action: "pause", stopNow: true });
  await f.ok({ action: "override-stage", stageId: "review", ...settingsOf(f.moved as Runtime) });
  const before = JSON.stringify(lane());
  const refused = await f.request({ action: "retry-stage" });
  expect(refused).toMatchObject({ status: 409, error: expect.stringContaining("override-stage runtime=local") });
  expect(JSON.stringify(lane())).toBe(before);

  await f.ok({ ...toLocal, engine: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
  await f.ok({ action: "retry-stage", expectedStageId: "review", expectedAttempt: 1 });
  // The stage is sent back to each cloud after the retry, one edit from another process.
  actElsewhere(f.h.ports.now(), { action: "override-stage", stageId: "review", ...settingsOf(f.moved as Runtime) });
  await f.ok({ action: "override-stage", stageId: "review", ...settingsOf(runtime) });
  await f.later(3);
  expect({ first: f.submits.length, second: f.other.submits, local: f.h.spawnInputs.length, attempts: attempts().length })
    .toEqual({ first: 1, second: 0, local: 1, attempts: 2 });
  expect(attempts()[1]).toMatchObject({ n: 2, definition: { runtime: "local" } });
  // A late repeat of the same click starts nothing more.
  expect(await f.request({ action: "retry-stage", expectedStageId: "review", expectedAttempt: 1 })).toMatchObject({ code: "STAGE_CHANGED" });
});

test.each(runtimes.flatMap(runtime => ["before", "after"].map(order => [runtime, order] as const)))(
  "a %s task whose account left the project %s the override is given up once and the stage runs locally", async (runtime, order) => {
    const f = await polling(runtime);
    await f.ok({ action: "pause" });
    const local = { ...toLocal, engine: "codex" as const, model: "gpt-6.1-sol", effort: "xhigh" };
    const resolve = f.h.ports.resolveProjectSpawn!;
    const moveAccount = async () => {
      f.h.ports.allowedAccountIds = () => ["account-b", "account-limited"]; // The harness launches on the latter.
      f.h.ports.resolveProjectSpawn = (engine, request) => resolve(engine, { ...request, requestedId: request.requestedId ?? "account-b" });
      await f.later();
      expect(lane().state).toBe("needs_decision");
    };
    if (order === "before") await moveAccount();
    await f.ok(local);
    if (order === "after") await moveAccount();
    await f.ok({ action: "retry-stage" });
    actElsewhere(f.h.ports.now(), { action: "override-stage", stageId: "review", prompt: "Later instruction" });
    await f.later(3);
    expect({ state: lane().state, detail: lane().stateDetail }).toMatchObject({ state: "running" });
    expect(attempts().map(item => item.n)).toEqual([1, 2]);
    expect(attempts()[0]!.cloud?.submissionAbandoned).toBeDefined();
    expect(f.h.spawnInputs).toHaveLength(1);
    expect(f.submits).toHaveLength(1);
  });

test.each(runtimes)("a %s receipt answered as another process pauses the lane is kept and resumed", async runtime => {
  const f = await reviewer(runtime);
  const resolve = f.h.ports.resolveProjectSpawn!, now = f.h.ports.now;
  let answered = false, guarded = false, paused = false;
  f.client.submit = async input => { f.submits.push(input); answered = true; return { taskId, taskUrl, ...(runtime === "claude-cloud" ? { thread: { threadId: taskId, turnId: "turn-1" } } : {}) }; };
  f.h.ports.resolveProjectSpawn = (...args) => { guarded = answered; return resolve(...args); };
  // The clock is read once more between the job's last authority check and its write.
  f.h.ports.now = () => {
    if (guarded && !paused) { paused = true; actElsewhere(now(), { action: "pause" }); }
    return now();
  };
  for (let i = 0; i < 4 && !paused; i++) await step(f.h);
  expect(lane()).toMatchObject({ state: "paused", pausedState: "running" });
  expect(attempt().cloud).toMatchObject({ phase: "polling", taskId, submissionUnresolved: false });
  actElsewhere(now(), { action: "resume" });
  f.remote.state = "completed";
  await f.later(3);
  expect(attempt()).toMatchObject({ n: 1, state: "passed" });
  expect(f.submits).toHaveLength(1);
});

test.each(runtimes)("a confirmed %s failure paused before it settled can be left for a local attempt 2", async runtime => {
  const f = await polling(runtime);
  f.remote.state = "failed";
  f.h.advanceWallClock(60_000); await step(f.h);
  expect(attempt().cloud).toMatchObject({ phase: "failed", failureConfirmed: true });
  expect(attempt().state).toBe("running");
  await f.ok({ action: "pause" });
  const refused = await f.request({ action: "retry-stage" });
  expect(refused.status).toBe(409);
  for (const part of ["has ended and is not settled", "resume the lane", "override-stage runtime=local and then retry-stage"]) expect(refused.error).toContain(part);
  await f.ok({ ...toLocal, engine: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
  await f.ok({ action: "retry-stage", expectedStageId: "review", expectedAttempt: 1 });
  await f.later(2);
  expect(attempts()).toHaveLength(2);
  expect(attempts()[0]!.cloud?.fallback).toBeUndefined();
  expect(attempts()[1]).toMatchObject({ n: 2, definition: { runtime: "local" } });
  expect({ cloud: f.submits.length, local: f.h.spawnInputs.length }).toEqual({ cloud: 1, local: 1 });
});

test("a paused stage whose cloud is still being prepared is left for a local attempt 2 and submits nothing", async () => {
  const f = await reviewer("claude-cloud");
  f.client.prepareEnvironment = async () => ({ state: "pending", reason: "still preparing", retryAt: Date.parse(f.h.ports.now()) + 30_000 });
  for (let i = 0; i < 4 && attempt()?.cloud?.phase !== "reserved"; i++) await step(f.h);
  await f.ok({ action: "pause" });
  expect((await f.request({ action: "retry-stage" })).error).toContain("waits on no Claude Cloud task,");
  await f.ok({ ...toLocal, engine: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
  await f.ok({ action: "retry-stage" });
  await f.later(2);
  expect({ attempts: attempts().length, cloud: f.submits.length, local: f.h.spawnInputs.length }).toEqual({ attempts: 2, cloud: 0, local: 1 });
});

test("a submission a decision gave up stays recorded as unknown when its paused lane moves on locally", async () => {
  const f = await reviewer("claude-cloud");
  f.client.submit = async input => { f.submits.push(input); throw new Error("connection lost"); };
  for (let i = 0; i < 8 && lane().state !== "needs_decision"; i++) await f.later();
  expect(attempt().cloud).toMatchObject({ taskId: null, submissionUnresolved: true });
  await f.ok({ action: "resolve-decision", clientRequestId: "give-up", answer: "Checked; go on.", expectedStageId: "review",
    expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) });
  await f.ok({ action: "pause" });
  expect((await f.request({ action: "retry-stage" })).error).toContain("resume the lane, then use retry-stage");
  await f.ok({ ...toLocal, engine: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
  await f.ok({ action: "retry-stage" });
  await f.later(2);
  expect(attempts()[0]!.cloud).toMatchObject({ submissionUnresolved: true, submissionAbandoned: { reason: "Checked; go on." } });
  expect({ attempts: attempts().length, cloud: f.submits.length, local: f.h.spawnInputs.length }).toEqual({ attempts: 2, cloud: 1, local: 1 });
});

test.each(runtimes)("the way on named for a paused parked %s read takes its result", async runtime => {
  const f = await polling(runtime);
  const poll = f.client.poll;
  f.client.poll = async () => { throw new Error("provider read refused"); };
  for (let i = 0; i < 8 && lane().state === "running"; i++) await f.later();
  await f.ok({ action: "pause" });
  expect((await f.request({ action: "retry-stage" })).error).toContain("resume the lane, then use retry-stage.");
  f.client.poll = poll; f.remote.state = "completed";
  await f.ok({ action: "resume" });
  expect(lane().state).toBe("needs_decision");
  await f.ok({ action: "retry-stage" });
  await f.later(3);
  expect(attempt()).toMatchObject({ n: 1, state: "passed" });
  expect(f.submits).toHaveLength(1);
});

test.each(["running", "paused"])("skip-stage answers a stale guard on a %s lane before any advice about the task", async state => {
  const f = await polling("codex-cloud");
  if (state === "paused") await f.ok({ action: "pause" });
  const acceptedSha = "a".repeat(40);
  f.h.ports.remoteActionSupported = () => true;
  for (const stale of [{ expectedStageId: "build", expectedAttempt: 1 }, { expectedStageId: "review", expectedAttempt: 2 }, { stageId: "build", acceptedSha }]) {
    const refused = await f.request({ action: "skip-stage", ...stale });
    expect(refused).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
    expect(refused.error).not.toContain("runtime=local");
  }
  for (const current of [{}, { expectedStageId: "review", expectedAttempt: 1 }, { stageId: "review", acceptedSha }]) {
    expect((await f.request({ action: "skip-stage", ...current })).error).toContain(taskId);
  }
});

/* The reported writer, on a real lane and container checkout. */
const pauseWriter = (f: Lane) => act(f, { action: "pause", stopNow: true });
const writerLocal = { action: "override-stage", stageId: "build", runtime: "local" } as const;
const scheduled = async (f: Lane, milliseconds: number) => {
  f.h.advanceWallClock(milliseconds);
  await tickPipelinesController([], f.h.ports); await settlePipelineControllerJobs();
};

test.each(["watched", "restarted", "no free export slot"])("a turn that ends while its writer is paused is exported before the container goes away (%s)", async mode => {
  const f = await builderLane({ status: "inProgress" });
  f.h.ports.scheduleTick = () => {};
  let release = () => {};
  try {
    await pauseWriter(f);
    // The watcher's first answers, then clean passes that change nothing.
    for (let i = 0; i < 6; i++) await scheduled(f, 5_000);
    expect(attempt().cloud!.observed?.state).toBe("pending");
    f.container.state.status = "completed";
    if (mode === "no free export slot") {
      const busy = new Promise<void>(resolve => { release = resolve; });
      for (let i = 0; i < PIPELINE_CONTROLLER_MAX_JOBS; i++) expect(startPipelineControllerJob(`peer-${i}`, () => busy, async () => "", "cloud-export")).toBe(true);
      f.h.advanceWallClock(31_000);
      await tickPipelinesController([], f.h.ports);
      expect(attempt().cloud?.patch).toBeUndefined();
      release(); await settlePipelineControllerJobs();
    }
    if (mode === "restarted") {
      f.h.advanceWallClock(31_000);
      child(f.h.ports.now(), "held-container", f.checkout, "online", "1", "scheduled");
    } else await scheduled(f, 31_000);
    expect(lane().state).toBe("paused");
    await expectSavedOnly(f);
    f.container.state.offline = true; // Long before the 15 minutes of a resting lane.
    await act(f, { action: "resume" });
    await finish(f);
    await expectCommitted(f);
  } finally { release(); await f.cleanup(); }
}, 120_000);

test.each(["resume", "give up", "earlier record"])("the reported order on a writer: pause now, move to local, then %s", async choice => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await pauseWriter(f);
    await act(f, writerLocal);
    if (choice === "earlier record") {
      // What the observed controller stored: a host stop, a resume and a retry.
      const record = lane(), at = f.h.ports.now();
      record.runs[0]!.attempts[0]!.suspension = { reason: "pause", detail: "pipeline paused", requestedAt: at, stoppedAt: at, resumeRequestedAt: at, retryRequestedAt: at };
      savePipelines([record]);
      await stepAfter(f, 1_000);
    } else if (choice === "resume") await act(f, { action: "resume" });
    const guard = { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 } as const;
    const late = await patchPipeline(lane().id, guard, f.h.ports);
    f.container.state.status = "completed";
    const base = lane().lastPassedCommit;
    if (choice === "give up") {
      expect(late.error).toBeUndefined();
      await stepAfter(f, 60_000); await stepAfter(f, 60_000);
      expect(attempts()).toHaveLength(2);
      expect(attempts()[0]!.cloud).toMatchObject({ taskId: CONTAINER_TASK, submissionAbandoned: expect.anything() });
      expect(attempts()[0]!.cloud!.patch).toBeUndefined();
      expect(f.h.spawnInputs).toHaveLength(1);
      expect(await f.git(lane().worktreeDir, "rev-parse", "HEAD")).toBe(base);
      expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
    } else {
      // The late retry does nothing on a running lane, and says so.
      expect(late).toMatchObject({ status: 409, error: expect.stringContaining("pause the lane, then use retry-stage") });
      await finish(f);
      await expectCommitted(f);
      expect(attempts()).toHaveLength(1);
      expect(f.h.spawnInputs).toHaveLength(0);
      expect(await f.git(lane().worktreeDir, "rev-list", "--count", `${base}..HEAD`)).toBe("1");
    }
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 120_000);

test.each(["resume", "parked, settled", "parked, restored"])("a diff already in the worktree is not left under a new attempt (%s)", async way => {
  const f = await builderLane();
  const execute = f.h.ports.exec;
  let cut = false;
  f.h.ports.exec = async (command, args, cwd, env, options) => {
    const result = await execute(command, args, cwd, env, options);
    if (command === "git" && args[0] === "apply" && args[1] === "--index" && !cut) {
      cut = true; // The store moves before the apply is recorded as done.
      injectStateWriteFaultForTests({ site: "commit", collection: "pipelines", times: 1, error: new StateSnapshotChangedError() });
    }
    return result;
  };
  const retry = () => patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports);
  const placed = async () => {
    const before = JSON.stringify(lane());
    const refused = await retry();
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("already in the lane worktree");
    // Settling comes first, giving up second.
    expect(refused.error!.indexOf("settle it")).toBeLessThan(refused.error!.indexOf("To give it up"));
    expect(JSON.stringify(lane())).toBe(before);
    return refused.error!;
  };
  try {
    for (let i = 0; i < 20 && !cut; i++) await stepAfter(f, 5_000);
    injectStateWriteFaultForTests(null);
    expect(attempt()).toMatchObject({ verdict: null, cloud: { patch: { applying: true } } });
    expect(await f.git(lane().worktreeDir, "diff", "--cached", "--name-only")).toContain("existing.txt");
    actElsewhere(f.h.ports.now(), { action: "pause" });
    await act(f, writerLocal);
    expect(await placed()).toContain("resume the lane");
    const resolve = f.h.ports.resolveProjectSpawn!;
    if (way !== "resume") f.h.ports.resolveProjectSpawn = () => ({ kind: "not_allowed" }) as never;
    await act(f, { action: "resume" });
    if (way !== "resume") {
      for (let i = 0; i < 10 && lane().state === "running"; i++) await stepAfter(f, 5_000);
      expect(lane().state).toBe("needs_decision");
      f.h.ports.resolveProjectSpawn = resolve;
      expect(await placed()).toContain("return the stage to codex-cloud with override-stage, then use retry-stage");
      if (way === "parked, restored") await f.git(lane().worktreeDir, "reset", "--hard", lane().lastPassedCommit);
      else await act(f, { action: "override-stage", stageId: "build", runtime: "codex-cloud" });
      expect((await retry()).error).toBeUndefined();
    }
    if (way === "parked, restored") {
      await stepAfter(f, 5_000); await stepAfter(f, 5_000);
      expect({ attempts: attempts().length, local: f.h.spawnInputs.length }).toEqual({ attempts: 2, local: 1 });
      expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
      return;
    }
    await finish(f);
    await expectCommitted(f);
    expect(attempts()).toHaveLength(1);
  } finally { injectStateWriteFaultForTests(null); await f.cleanup(); }
}, 120_000);

/* A task is given up only once the Git that applies its diff has ended. */
const giveUpElsewhere = (f: Lane) => child(f.h.ports.now(), "action", JSON.stringify({ action: "retry-stage" })).error as string | null;
async function givenUpOnceClean(f: Lane) {
  // Git has written by now: the edits are refused until the worktree is restored.
  expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toContain("new.txt");
  expect(giveUpElsewhere(f)).toContain("already in the lane worktree");
  await f.git(lane().worktreeDir, "reset", "--hard", lane().lastPassedCommit);
  expect(giveUpElsewhere(f)).toBeNull();
  await stepAfter(f, 5_000); await stepAfter(f, 5_000);
  expect({ attempts: attempts().length, local: f.h.spawnInputs.length, submits: f.submits.length }).toEqual({ attempts: 2, local: 1, submits: 1 });
  expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
}

test("a task is not given up while this Viewer is still applying its diff", async () => {
  const f = await builderLane();
  const execute = f.h.ports.exec, entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.h.ports.exec = async (command, args, ...rest) => {
    if (command === "git" && args[0] === "apply" && args[1] === "--index") { entered.resolve(); await release.promise; }
    return execute(command, args, ...rest);
  };
  let applying = false;
  void entered.promise.then(() => { applying = true; });
  let passes = Promise.resolve();
  try {
    passes = (async () => { for (let i = 0; i < 20 && !applying; i++) await stepAfter(f, 5_000); })();
    await Promise.race([entered.promise, passes]);
    expect(applying).toBe(true);
    actElsewhere(f.h.ports.now(), { action: "pause" });
    actElsewhere(f.h.ports.now(), writerLocal);
    expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe(""); // Clean, and about to change.
    const before = JSON.stringify(lane());
    expect(giveUpElsewhere(f)).toContain("Git is still applying the diff of attempt 1");
    expect(JSON.stringify(lane())).toBe(before);
    release.resolve();
    await passes.catch(() => {}); // The pause withdrew this pass.
    await givenUpOnceClean(f);
  } finally { release.resolve(); await passes.catch(() => {}); await f.cleanup(); }
}, 120_000);

test.each(["give up", "resume"])("Git that outlives its Viewer still holds the task after a restart, then %s", async way => {
  const f = await builderLane();
  const execute = f.h.ports.exec, bin = path.join(f.root, "bin"), started = path.join(f.root, "started"), go = path.join(f.root, "go");
  fs.mkdirSync(bin);
  // Git as the Viewer starts it, slow on the lane's apply.
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/bash
if [[ " $* " == *" apply --index "* ]]; then echo $$ > "${started}.tmp"; mv "${started}.tmp" "${started}"; while [[ ! -e "${go}" ]]; do sleep 0.05; done; fi
exec "${Bun.which("git")}" "$@"
`, { mode: 0o755 });
  let cut = false, applies = 0;
  f.h.ports.exec = async (command, args, ...rest) => {
    if (command === "git" && args[0] === "apply" && args[1] === "--index") {
      if (!cut) { cut = true; throw new StateSnapshotChangedError(); } // The next Viewer process applies it.
      applies++;
    }
    return execute(command, args, ...rest);
  };
  const ended = async () => {
    const pid = Number(fs.readFileSync(started, "utf8"));
    for (let i = 0; i < 400; i++) { try { process.kill(pid, 0); } catch { return; } await Bun.sleep(25); }
    throw new Error("the fixture's Git did not end");
  };
  try {
    for (let i = 0; i < 20 && !cut; i++) await stepAfter(f, 5_000).catch(error => { if (!(error instanceof StateSnapshotChangedError)) throw error; });
    expect(attempt().cloud?.patch).toMatchObject({ applying: true });
    f.h.advanceWallClock(5_000);
    const viewer = spawn(process.execPath, probe(f.h.ports.now(), "held-container", f.checkout, "online", "3"),
      { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1", PATH: `${bin}:${process.env.PATH}` }, stdio: "ignore" });
    const gone = new Promise<void>(resolve => viewer.once("exit", () => resolve()));
    try { for (let i = 0; i < 1_200 && !fs.existsSync(started) && viewer.exitCode === null; i++) await Bun.sleep(25); }
    finally { viewer.kill("SIGKILL"); await gone; }
    expect(fs.existsSync(started)).toBe(true);

    // The new Viewer waits for it and starts no second apply.
    await stepAfter(f, 5_000); await stepAfter(f, 5_000);
    expect({ state: lane().state, detail: lane().stateDetail, applies }).toEqual({ state: "running", detail: expect.stringContaining("earlier Git process"), applies: 0 });
    if (way === "resume") {
      fs.writeFileSync(go, ""); await ended();
      await finish(f);
      await expectCommitted(f);
      expect(applies).toBe(0);
      return;
    }
    await act(f, { action: "pause" }); await act(f, writerLocal);
    expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
    expect(giveUpElsewhere(f)).toContain("Git is still applying the diff of attempt 1");
    fs.writeFileSync(go, ""); await ended();
    await givenUpOnceClean(f);
  } finally {
    fs.writeFileSync(go, "");
    if (fs.existsSync(started)) await ended();
    await f.cleanup();
  }
}, 120_000);

/** The real Claude client on a submission whose last answer was lost. */
async function interrupted(journal: "last part in flight" | "last part unsent" | "complete" | "no visible part") {
  const f = await reviewer("claude-cloud");
  const hook = { read: null as null | (() => void), send: null as null | (() => void) };
  const fake = fakeClaudeCloud({ onSend: (text, id) => {
    hook.send?.();
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "last", message: { role: "user", content: text } });
    return { state: "queued" };
  } });
  f.h.ports.claudeCloudClient = createClaudeCloudStageClient({ ...fake.dependencies, queueTaskPreparation: () => {},
    fetch: (async (target, init) => { const answer = await fake.dependencies.fetch!(target, init); hook.read?.(); return answer; }) as typeof fetch });
  for (let i = 0; i < 6 && !attempt()?.cloud?.taskId; i++) await step(f.h);
  expect(attempt().cloud?.taskId).toBe(fake.sessionId);
  const record = lane(), cloud = record.runs[0]!.attempts[0]!.cloud!, saved = cloud.claudeSubmission!, token = saved.lastToken!;
  if (journal !== "complete") {
    const digest = saved.sent.pop()!;
    if (journal !== "last part unsent") saved.sending = { digest: journal === "no visible part" ? "0".repeat(64) : digest, token, final: true };
    delete saved.lastToken; delete saved.complete;
  }
  Object.assign(cloud, { phase: "submitting", taskId: null, taskUrl: null, submissionUnresolved: true });
  delete cloud.thread;
  if (journal === "complete") {
    cloud.submissionRecovery = { state: "running", deadlineAt: f.h.ports.now() };
    Object.assign(record, { state: "paused", pausedState: "running", pausedAt: f.h.ports.now(), pause: { actor: null } });
  }
  savePipelines([record]);
  const finishTurn = async () => {
    fake.assistant(fake.sessionId, [{ type: "text", text: `Receipt ${token}\n${pass}` }]);
    fake.endTurn(fake.sessionId, "last");
    await f.later(4);
  };
  return { ...f, fake, hook, finishTurn, sent: fake.sent.length };
}

test.each(["last part in flight", "complete"] as const)("a Claude session proven by its one recovery survives a pause and a restart (%s)", async journal => {
  const f = await interrupted(journal);
  try {
    if (journal !== "complete") {
      let paused = false;
      // The pause lands while the lookup that proves the last part is on its way back.
      f.hook.read = () => { if (!paused) { paused = true; actElsewhere(f.h.ports.now(), { action: "pause", stopNow: true }); } };
      await step(f.h);
      expect(paused).toBe(true);
      f.hook.read = null;
      expect(attempt().cloud).toMatchObject({ phase: "polling", taskId: f.fake.sessionId, submissionRecovery: { state: "found" } });
    }
    expect(lane().state).toBe("paused");
    actElsewhere(f.h.ports.now(), { action: "resume" });
    await f.finishTurn();
    expect(attempt()).toMatchObject({ n: 1, state: "passed", cloud: { taskId: f.fake.sessionId, thread: { threadId: f.fake.sessionId } } });
    expect({ runs: f.fake.runCalls(), sent: f.fake.sent.length, local: f.h.spawnInputs.length }).toEqual({ runs: 1, sent: f.sent, local: 0 });
  } finally { f.fake.stop(); }
});

test("a Claude submission its recovery cannot prove stays unknown after a pause and sends nothing", async () => {
  const f = await interrupted("no visible part");
  try {
    let paused = false;
    f.hook.read = () => { if (!paused) { paused = true; actElsewhere(f.h.ports.now(), { action: "pause" }); } };
    await step(f.h);
    f.hook.read = null;
    expect(attempt().cloud).toMatchObject({ phase: "submitting", taskId: null });
    await f.ok({ action: "resume" });
    await f.later(2);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud).toMatchObject({ phase: "failed", submissionUnresolved: true });
    expect((await f.request({ action: "retry-stage" })).error).toContain("outcome unknown");
    expect({ runs: f.fake.runCalls(), sent: f.fake.sent.length, local: f.h.spawnInputs.length }).toEqual({ runs: 1, sent: f.sent, local: 0 });
  } finally { f.fake.stop(); }
});

test("a last part that recovery itself sends is proof, although a pause lands as it is sent", async () => {
  const f = await interrupted("last part unsent");
  try {
    let paused = false;
    f.hook.send = () => { if (!paused) { paused = true; actElsewhere(f.h.ports.now(), { action: "pause" }); } };
    await step(f.h);
    f.hook.send = null;
    expect(paused).toBe(true);
    expect(attempt().cloud).toMatchObject({ phase: "polling", taskId: f.fake.sessionId, submissionRecovery: { state: "found" } });
    await f.ok({ action: "resume" });
    await f.finishTurn();
    expect(attempt()).toMatchObject({ n: 1, state: "passed" });
    expect({ runs: f.fake.runCalls(), sent: f.fake.sent.length, local: f.h.spawnInputs.length }).toEqual({ runs: 1, sent: f.sent + 1, local: 0 });
  } finally { f.fake.stop(); }
});

/** A first submission the provider refused outright, and a second one on its way. */
async function resubmitted(runtime: Runtime) {
  const f = await reviewer(runtime), reply = Promise.withResolvers<{ taskId: string; taskUrl: string }>();
  f.client.submit = async input => {
    f.submits.push(input);
    if (f.submits.length === 1) throw new CloudSubmissionNotStartedError("Cloud unavailable", "unavailable");
    return reply.promise;
  };
  for (let i = 0; i < 6 && !f.submits.length; i++) await step(f.h);
  expect(attempt().cloud).toMatchObject({ phase: "reserved", fallbackEligible: true });
  f.h.advanceWallClock(60_000);
  await tickPipelinesController([], f.h.ports);
  for (let i = 0; i < 400 && f.submits.length < 2; i++) await Bun.sleep(10);
  expect(f.submits).toHaveLength(2);
  expect(attempt().cloud).toMatchObject({ phase: "submitting", taskId: null });
  return { ...f, reply };
}

test.each(runtimes)("a %s submission in flight is not given up because an earlier one was refused", async runtime => {
  const f = await resubmitted(runtime);
  try {
    await f.ok({ action: "pause", stopNow: true });
    await f.ok({ ...toLocal, engine: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
    const before = JSON.stringify(lane());
    expect(await f.request({ action: "retry-stage" })).toMatchObject({ status: 409, error: expect.stringContaining("no task id") });
    expect(JSON.stringify(lane())).toBe(before);
  } finally { f.reply.resolve({ taskId, taskUrl }); await settlePipelineControllerJobs(); }
  expect(attempt().cloud).toMatchObject({ phase: "polling", taskId });
  expect({ attempts: attempts().length, submits: f.submits.length, local: f.h.spawnInputs.length }).toEqual({ attempts: 1, submits: 2, local: 0 });
});

test.each(runtimes.flatMap(runtime => [false, true].map(stored => [runtime, stored] as const)))(
  "a %s submission lost after an earlier refusal stays unknown through pause and resume (flag from an earlier release: %s)", async (runtime, stored) => {
    const f = await resubmitted(runtime);
    try { await f.ok({ action: "pause" }); }
    finally { f.reply.reject(new Error("connection lost")); await settlePipelineControllerJobs(); }
    if (stored) {
      const record = lane();
      record.runs[0]!.attempts[0]!.cloud!.fallbackEligible = true;
      savePipelines([record]);
    }
    await f.ok({ action: "resume" });
    await f.later(4);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud).toMatchObject({ phase: "failed", submissionUnresolved: true });
    expect(attempt().cloud?.fallback).toBeUndefined();
    expect((await f.request({ action: "retry-stage" })).error).toContain("outcome unknown");
    await f.later(2);
    expect({ attempts: attempts().length, submits: f.submits.length, local: f.h.spawnInputs.length }).toEqual({ attempts: 1, submits: 2, local: 0 });
  });

const holds = ["no pause", "paused before the answer", "paused before the hold", "paused behind the hold"] as const;
test.each(runtimes.flatMap(runtime => holds.flatMap(pause => [60, 400].map(ms => [runtime, pause, ms] as const))))(
  "a %s receipt outlasts a busy store (%s, %i ms)", async (runtime, pause, ms) => {
    const f = await reviewer(runtime), directory = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-store-"));
    const resolve = f.h.ports.resolveProjectSpawn!, now = f.h.ports.now, marker = path.join(directory, "held");
    let answered = false, guarded = false, held: Promise<string> | undefined;
    const hold = () => {
      if (pause.startsWith("paused before")) actElsewhere(now(), { action: "pause" });
      const writer = spawn(process.execPath, probe(now(), "hold-store", marker, String(ms), ...(pause === "paused behind the hold" ? [JSON.stringify({ action: "pause" })] : [])),
        { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, stdio: ["ignore", "pipe", "inherit"] });
      let output = "";
      writer.stdout!.on("data", chunk => { output += chunk; });
      held = new Promise(done => writer.once("close", () => done(output)));
      // The store is taken before this returns to the job that is about to write.
      for (let i = 0; i < 2_000 && !fs.existsSync(marker); i++) Bun.sleepSync(5);
      expect(fs.existsSync(marker)).toBe(true);
    };
    f.client.submit = async input => {
      f.submits.push(input); answered = true;
      if (pause === "paused before the answer") hold();
      return { taskId, taskUrl };
    };
    f.h.ports.resolveProjectSpawn = (...args) => { guarded = answered; return resolve(...args); };
    f.h.ports.now = () => { if (guarded && !held) hold(); return now(); };
    try {
      for (let i = 0; i < 4 && !held; i++) await step(f.h);
      expect(JSON.parse(await held!)).toEqual({ error: null });
      await settlePipelineControllerJobs();
      expect(attempt().cloud).toMatchObject({ phase: "polling", taskId, submissionUnresolved: false });
      expect(lane().state).toBe(pause === "no pause" ? "running" : "paused");
      if (pause !== "no pause") await f.ok({ action: "resume" });
      f.remote.state = "completed";
      await f.later(3);
      expect(attempt()).toMatchObject({ n: 1, state: "passed" });
      expect({ submits: f.submits.length, local: f.h.spawnInputs.length }).toEqual({ submits: 1, local: 0 });
    } finally { await held; fs.rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);

test.each(runtimes)("a %s receipt survives a pause that lands while a later error of its job is recorded", async runtime => {
  const f = await reviewer(runtime);
  const resolve = f.h.ports.resolveProjectSpawn!, now = f.h.ports.now;
  let answered = false, failed = false, paused = false;
  f.client.submit = async input => { f.submits.push(input); answered = true; return { taskId, taskUrl }; };
  f.h.ports.resolveProjectSpawn = (...args) => {
    if (answered && !failed) { failed = true; throw new HostedCloudError("Account service unavailable", "unavailable"); }
    return resolve(...args);
  };
  // The clock is read between the error's authority check and its write.
  f.h.ports.now = () => { if (failed && !paused) { paused = true; actElsewhere(now(), { action: "pause" }); } return now(); };
  for (let i = 0; i < 4 && !paused; i++) await step(f.h);
  expect(lane()).toMatchObject({ state: "paused", pausedState: "running" });
  expect(attempt().cloud).toMatchObject({ phase: "polling", taskId });
  await f.ok({ action: "resume" });
  f.remote.state = "completed";
  await f.later(3);
  expect(attempt()).toMatchObject({ n: 1, state: "passed" });
  expect(f.submits).toHaveLength(1);
});

test.each(runtimes)("a parked %s read names the runtime that reads it again, and that way takes the result", async runtime => {
  const f = await polling(runtime);
  f.h.advanceWallClock(Date.parse(attempt().cloud!.deadlineAt) - Date.parse(f.h.ports.now()));
  for (let i = 0; i < 4 && lane().state === "running"; i++) await f.later();
  expect(lane().state).toBe("needs_decision");
  for (const part of [`while the stage runs on ${runtime}`, `return it to ${runtime} with override-stage`, "on another runtime gives"]) expect(lane().stateDetail).toContain(part);
  await f.ok({ action: "pause" });
  await f.ok({ ...toLocal, engine: "codex", model: "gpt-6.1-sol", effort: "xhigh" });
  await f.ok({ action: "resume" });
  await f.ok({ action: "override-stage", stageId: "review", ...settingsOf(runtime) });
  f.remote.state = "completed";
  await f.ok({ action: "retry-stage" });
  await f.later(3);
  expect(attempt()).toMatchObject({ n: 1, state: "passed" });
  expect({ submits: f.submits.length, local: f.h.spawnInputs.length }).toEqual({ submits: 1, local: 0 });
});

test.each(["running", "paused"])("a second retry on a %s lane says the task was given up and what starts next", async state => {
  const f = await polling("codex-cloud");
  const poll = f.client.poll;
  f.client.poll = async () => { throw new Error("provider read refused"); };
  for (let i = 0; i < 8 && lane().state === "running"; i++) await f.later();
  f.client.poll = poll;
  await f.ok({ action: "override-stage", stageId: "review", ...settingsOf("claude-cloud") });
  await f.ok({ action: "retry-stage" });
  expect(attempt().cloud?.submissionAbandoned).toBeDefined();
  if (state === "paused") await f.ok({ action: "pause" });
  const before = JSON.stringify(lane());
  for (const action of ["retry-stage", "skip-stage"] as const) {
    const refused = await f.request({ action });
    expect(refused.status).toBe(409);
    for (const part of [`gave up its Codex Cloud task ${taskId}`, "may still run", state === "paused" ? "after resume starts a new attempt" : "next controller pass starts a new attempt"]) expect(refused.error).toContain(part);
    expect(refused.error).not.toContain("has ended");
  }
  expect(JSON.stringify(lane())).toBe(before);
  if (state === "paused") await f.ok({ action: "resume" });
  await f.later(2);
  expect(attempts().map(item => item.n)).toEqual([1, 2]);
  expect(attempt()).toMatchObject({ n: 2, definition: { runtime: "claude-cloud" } });
  expect(f.submits).toHaveLength(1);
});
