import { expect, test, patchPipeline, realProvisioningRepo, fs, path, savePipelines, LIMITED_ACCOUNT, pipelineIdentity, loadPipelines } from "./engine.fixture";
import { spawnSync } from "node:child_process";
import { HostedCloudError, HostedSessionTimeout } from "./cloudHostedErrors";
import { until } from "./fixtures/ownedStageControl";
import { tickPipelinesController } from "./controllerPass";
import { assignPipelineDelivery, withPipelineMutation } from "./store";
import { settlePipelineControllerJobs, waitForPipelineControllerJob } from "./controllerJobs";
import { setCodexCloudEnvironmentId } from "@/lib/projects/settings";
import { pipelineStageRead } from "@/lib/mcp/compactAnswers";
import { CLOUD_CODEX_TURN_LIMIT_MS, CLOUD_SAVE_WINDOW_MS, CLOUD_STAGE_TIMEOUT_MS } from "./cloudStage";
import { StateSnapshotChangedError, injectStateWriteFaultForTests } from "@/lib/state/sqliteStateStore";
import { CONTAINER_TASK, hostedContainer, type ContainerState } from "./fixtures/cloudContainer";
import { create, stage, lane, attempt, fixture, step, submitted } from "./engine.cloud.fixture";

// #4797: a finished Codex Cloud turn keeps its diff, whether or not the lane is
// still waiting for it. The container edits through the shell only.
const builder = { ...stage, id: "build", role: { roleId: "builder" }, access: "read-write", prompt: "Implement {{task}}" };

/** A real lane whose cloud builder was submitted to a real container checkout. */
async function builderLane(initial: Partial<ContainerState> = {}, edit?: string) {
  const native = await realProvisioningRepo("cloud-collect");
  const { repo, root, git, realExec } = native;
  fs.writeFileSync(path.join(repo, "existing.txt"), "before\n");
  await git(repo, "add", "."); await git(repo, "commit", "-m", "base");
  const origin = path.join(root, "origin.git"), checkout = path.join(root, "container");
  await git(root, "init", "--bare", "--initial-branch=main", origin);
  await git(repo, "remote", "add", "origin", origin); await git(repo, "push", "origin", "main");
  const { h, submits } = await fixture();
  h.ports.exec = realExec;
  const { realProvisionExec } = await import("./git"); h.ports.provisionExec = realProvisionExec;
  await create(h.ports, [builder] as never, { publication: "remote-branch", repoDir: repo });
  setCodexCloudEnvironmentId(lane().project, "env-fixture");
  const container = hostedContainer(checkout, initial, edit);
  Object.assign(h.ports.cloudClient!, container.reads, { submit: async (input: (typeof submits)[number]) => {
    submits.push(input);
    await git(root, "clone", "-q", origin, checkout);
    await git(checkout, "checkout", "-q", input.headSha);
    container.agentEdits();
    return container.receipt;
  } });
  await submitted(h, CONTAINER_TASK);
  return { ...native, h, submits, container, checkout,
    cleanup: async () => { await settlePipelineControllerJobs(); fs.rmSync(root, { recursive: true, force: true }); } };
}
type Lane = Awaited<ReturnType<typeof builderLane>>;
const stepAfter = async (f: Lane, milliseconds: number) => { f.h.advanceWallClock(milliseconds); await step(f.h); };
async function untilParked(f: Lane) {
  for (let i = 0; i < 40 && lane().state !== "needs_decision"; i++) await stepAfter(f, 5_000);
  expect(lane().state).toBe("needs_decision");
}
const finish = async (f: Lane) => { for (let i = 0; i < 10 && lane().state === "running"; i++) await stepAfter(f, 5_000); };
const act = async (f: Lane, request: Parameters<typeof patchPipeline>[1]) =>
  expect((await patchPipeline(lane().id, request, f.h.ports)).error).toBeUndefined();

/** Saved, verified and not applied: the lane worktree and head are untouched. */
async function expectSavedOnly(f: Lane) {
  const patch = attempt().cloud!.patch!;
  expect(patch).toMatchObject({ digest: expect.any(String), tree: expect.any(String) });
  expect(patch.applied).toBeUndefined();
  expect(patch.applying).toBeUndefined();
  expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
  expect(await f.git(lane().worktreeDir, "rev-parse", "HEAD")).toBe(lane().lastPassedCommit);
  expect(f.submits).toHaveLength(1);
}
async function expectCommitted(f: Lane) {
  expect({ state: lane().state, error: attempt().error }).toMatchObject({ state: "completed" });
  expect(attempt().cloud?.patch).toMatchObject({ applied: true });
  expect(await f.git(lane().worktreeDir, "show", "HEAD:existing.txt")).toBe("after");
  expect(await f.git(lane().worktreeDir, "show", "HEAD:new.txt")).toBe("created");
  expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
  expect(f.submits).toHaveLength(1);
}

test("a turn that ends after the stage wait limit is saved by the parked lane and collected without its container", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    // One read past the limit: still pending, so the lane parks.
    await stepAfter(f, CLOUD_CODEX_TURN_LIMIT_MS);
    await step(f.h);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().error).toContain("may still be running");
    // Still running: watched, nothing exported.
    await stepAfter(f, 0);
    expect(f.container.calls.exports).toBe(0);
    expect(attempt().cloud?.save).toMatchObject({ failures: 0, nextAt: expect.any(String) });
    f.container.state.status = "completed";
    await stepAfter(f, 30_000);
    expect(lane().state).toBe("needs_decision");
    await expectSavedOnly(f);
    expect(attempt().cloud?.save).toBeUndefined();
    const polls = f.container.calls.polls;
    await stepAfter(f, 60_000);
    expect(f.container.calls).toMatchObject({ exports: 1, polls });
    expect(pipelineStageRead(lane(), "build").attempt).toMatchObject({ diffSaved: true });

    f.container.state.offline = true;
    await act(f, { action: "retry-stage" });
    await finish(f);
    await expectCommitted(f);
    expect(f.container.calls.exports).toBe(1);
    expect(attempt().n).toBe(1);
  } finally { await f.cleanup(); }
}, 120_000);

test("a builder still running past thirty minutes is collected by the running stage", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    for (let i = 0; i < 4; i++) {
      await stepAfter(f, CLOUD_STAGE_TIMEOUT_MS);
      expect(lane().state).toBe("running");
    }
    f.container.state.status = "completed";
    await stepAfter(f, 30_000);
    await finish(f);
    await expectCommitted(f);
    expect(f.container.calls.exports).toBe(1);
    expect(attempt().n).toBe(1);
  } finally { await f.cleanup(); }
}, 120_000);

test("a moved container head cannot supply a snapshot for an offline retry", async () => {
  const f = await builderLane();
  try {
    await f.git(f.checkout, "-c", "user.name=fixture", "-c", "user.email=fixture", "commit", "-am", "unrelated head");
    await untilParked(f);
    f.container.state.offline = true;
    const retry = await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports);
    await finish(f);
    expect(attempt().cloud?.patch).toBeUndefined();
    expect(retry).toMatchObject({ status: 409, error: expect.stringContaining("head changed") });
    expect(lane().state).toBe("needs_decision");
    expect(attempt().error).toContain("head changed");
    expect(f.container.calls.exports).toBe(1);
    expect(await f.git(lane().worktreeDir, "rev-parse", "HEAD")).toBe(lane().lastPassedCommit);
    expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
  } finally { await f.cleanup(); }
}, 120_000);

for (const state of ["paused", "running"] as const) {
  test.each(["backoff", "restart", "withdrawal"] as const)(`a real writer holds the prepared ${state} receipt through %s`, async mode => {
    const f = await builderLane();
    const execute = f.h.ports.exec;
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let writer: Promise<void> | undefined, applications = 0;
    f.h.ports.exec = async (command, args, cwd, env, options) => {
      const result = await execute(command, args, cwd, env, options);
      if (args[0] === "apply" && args[1] === "--index") applications++;
      if (args[0] === "write-tree" && env?.GIT_INDEX_FILE && !writer) {
        f.container.state.offline = true;
        writer = withPipelineMutation(async (rows, persist) => {
          held.resolve();
          if (mode === "restart") await until(release.promise, 10_000);
          else await Bun.sleep(350);
          if (mode === "withdrawal") {
            rows[0]!.runs[0]!.attempts[0]!.cloud!.submissionAbandoned = { at: f.h.ports.now(), reason: "withdrawn" };
            await persist(rows);
          }
        });
        await until(held.promise);
      }
      return result;
    };
    try {
      if (state === "paused") await act(f, { action: "pause" });
      await stepAfter(f, 5_000);
      expect(writer).toBeDefined();
      release.resolve();
      await writer;
      expect(f.container.calls.exports).toBe(1);
      if (mode === "withdrawal") {
        expect(attempt().cloud?.patch).toBeUndefined();
        expect(attempt().cloud?.submissionAbandoned?.reason).toBe("withdrawn");
        expect(applications).toBe(0);
        return;
      }
      if (mode === "restart") {
        expect(attempt().cloud?.patch).toBeUndefined();
        f.h.advanceWallClock(600_000);
        expect(restarted(f, true, 1)).toEqual({ state, exports: 0 });
      }
      await expectSavedOnly(f);
      if (state === "paused") await act(f, { action: "resume" });
      await finish(f);
      await expectCommitted(f);
      expect(applications).toBe(1);
      expect(f.container.calls.exports).toBe(1);
    } finally { release.resolve(); await writer; await f.cleanup(); }
  }, 120_000);
}

test.each(["online", "offline", "retry", "applying"] as const)("legacy reconstructed receipt requires a complete export (%s)", async mode => {
  const f = await builderLane();
  try {
    // Prepare a real receipt containing only one of the two edits, as a
    // provider file-change record that omitted a shell edit would do.
    f.h.ports.cloudClient!.readDiff = async () => "diff --git a/existing.txt b/existing.txt\n--- a/existing.txt\n+++ b/existing.txt\n@@ -1 +1 @@\n-before\n+after\n";
    await stepAfter(f, 5_000);
    const stored = lane(), first = stored.runs[0]!.attempts[0]!;
    expect(first.cloud?.phase).toBe("completed");
    const partial = Object.assign(first.cloud!.patch!, { source: "provider-record" as const });
    if (mode === "applying") partial.applying = true;
    if (mode === "retry") {
      stored.state = "needs_decision";
      first.state = "failed";
      first.completedAt = f.h.ports.now();
    }
    savePipelines([stored]);
    f.h.ports.cloudClient!.readDiff = f.container.reads.readDiff;
    f.container.state.offline = mode === "offline";
    if (mode === "retry") await act(f, { action: "retry-stage" });
    if (mode === "offline" || mode === "applying") {
      await untilParked(f);
      expect(attempt().error).toContain("reconcile");
      expect(attempt().cloud?.patch).toEqual(partial);
      expect(pipelineStageRead(lane(), "build").attempt).not.toHaveProperty("diffSaved");
      expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
    } else {
      await finish(f);
      expect(f.container.calls.exports).toBe(1);
      expect(attempt().cloud?.patch?.digest).not.toBe(partial.digest);
      await expectCommitted(f);
    }
  } finally { await f.cleanup(); }
}, 120_000);

test("a store snapshot that moves while the diff is applied defers the apply instead of parking", async () => {
  const f = await builderLane();
  const execute = f.h.ports.exec;
  let moved = 0;
  f.h.ports.exec = async (command, args, cwd, env, options) => {
    const result = await execute(command, args, cwd, env, options);
    // The apply into the lane worktree; verification applies to a private index.
    if (command === "git" && args[0] === "apply" && args[1] === "--index" && !moved++) {
      injectStateWriteFaultForTests({ site: "commit", collection: "pipelines", times: 1, error: new StateSnapshotChangedError() });
    }
    return result;
  };
  try {
    await finish(f);
    expect(moved).toBe(1);
    await expectCommitted(f);
  } finally { injectStateWriteFaultForTests(null); await f.cleanup(); }
}, 120_000);

test("a diff over 2 MB is exported, verified and committed", async () => {
  // Varied text, so that compression still leaves many reads.
  const f = await builderLane({}, `python3 -c 'import hashlib,base64; open("large.txt","w").write("".join(base64.b64encode(hashlib.sha256(str(i).encode()).digest()).decode()+chr(10) for i in range(50000)))' && printf 'after\\n' > existing.txt && printf 'created\\n' > new.txt`);
  try {
    await finish(f);
    await expectCommitted(f);
    expect(fs.statSync(path.join(lane().worktreeDir, "large.txt")).size).toBe(50_000 * 45);
    expect(f.container.calls.exports).toBe(1);
    expect(f.container.calls.commands).toBeGreaterThan(200);
  } finally { await f.cleanup(); }
}, 120_000);

async function concurrentBuilders(paused: boolean) {
  const { h, client } = await fixture({ stages: [builder] as never });
  await submitted(h);
  const template = lane();
  const copies = Array.from({ length: 10 }, (_, index) => {
    const id = "12345ab" + index;
    const row = { ...structuredClone(template), id, ...pipelineIdentity(id, template.task, template.repoDir) };
    if (paused && index < 4) { row.state = "paused"; row.pausedState = "running"; }
    const cloud = row.runs[0]!.attempts[0]!.cloud!;
    cloud.taskId = id;
    cloud.taskUrl = "https://example.com/cloud/" + id;
    cloud.branch = row.branch;
    assignPipelineDelivery(row, { ...template.delivery!.target, branch: "refs/heads/" + row.branch }, false, () => null);
    return row;
  });
  return { h, client, held: copies.slice(0, 4), running: copies.slice(4) };
}

test("four simultaneous paused completions export on the first pass under a real writer", async () => {
  const { h, client, held } = await concurrentBuilders(true);
  const ready = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
  const polls = new Set<string>(), exports: string[] = [];
  client.poll = async ({ taskId }) => {
    polls.add(taskId);
    if (polls.size === held.length) ready.resolve();
    await answer.promise;
    return { state: "completed", model: null };
  };
  client.readDiff = async ({ taskId }) => { exports.push(taskId); return ""; };
  savePipelines(held);
  try {
    await tickPipelinesController([], h.ports);
    await until(ready.promise, 10_000);
    await withPipelineMutation(async () => {
      answer.resolve();
      await Bun.sleep(350);
    });
    await settlePipelineControllerJobs();
    expect(exports.sort()).toEqual(held.map(row => row.id));
    for (const row of loadPipelines()) {
      expect(row.state).toBe("paused");
      expect(row.runs[0]!.attempts[0]!.cloud).toMatchObject({
        observed: { state: "completed" }, patch: { digest: expect.any(String) },
      });
    }
  } finally { answer.resolve(); await settlePipelineControllerJobs(); }
}, 60_000);

test.each(["paused", "running"] as const)("four %s exports leave six running lanes able to poll", async state => {
  const { h, client, held, running } = await concurrentBuilders(state === "paused");
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const polls = new Set<string>(), exports: string[] = [];
  client.poll = async ({ taskId }) => {
    if (held.some(row => row.id === taskId)) return { state: "completed", model: null };
    polls.add(taskId);
    // A fifth completed turn must wait for the same pool in either mode.
    return { state: taskId === running[0]!.id ? "completed" : "pending", model: null };
  };
  client.readDiff = async ({ taskId }) => {
    exports.push(taskId);
    if (exports.length === held.length) ready.resolve();
    if (held.some(row => row.id === taskId)) await release.promise;
    return "";
  };
  try {
    savePipelines(held);
    await tickPipelinesController([], h.ports);
    await until(ready.promise, 10_000);
    savePipelines([...loadPipelines(), ...running]);
    for (let pass = 0; pass < 7 && polls.size < running.length; pass++) {
      await tickPipelinesController([], h.ports);
      await Promise.all(running.map(row => waitForPipelineControllerJob(row.id, "settlement")));
    }
    expect([...polls].sort()).toEqual(running.map(row => row.id));
    expect(exports.sort()).toEqual(held.map(row => row.id));
    release.resolve();
    await settlePipelineControllerJobs();
    h.advanceWallClock(30_000);
    for (let pass = 0; pass < 7 && !exports.includes(running[0]!.id); pass++) {
      await tickPipelinesController([], h.ports);
      await settlePipelineControllerJobs();
    }
    expect(exports).toContain(running[0]!.id);
  } finally { release.resolve(); await settlePipelineControllerJobs(); }
}, 60_000);

test("a paused lane saves the finished turn without advancing and applies it on resume", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await act(f, { action: "pause" });
    f.container.state.status = "completed";
    await stepAfter(f, 5_000);
    expect(lane().state).toBe("paused");
    await expectSavedOnly(f);
    expect(attempt().cloud).toMatchObject({ phase: "polling" });
    expect(attempt().verdict ?? null).toBeNull();

    f.container.state.offline = true;
    await act(f, { action: "resume" });
    await finish(f);
    await expectCommitted(f);
    expect(f.container.calls.exports).toBe(1);
  } finally { await f.cleanup(); }
}, 120_000);

test("a pause that lands during the export keeps the diff and leaves the lane paused", async () => {
  const f = await builderLane();
  try {
    f.container.state.duringExport = async () => { await act(f, { action: "pause" }); };
    await stepAfter(f, 5_000);
    expect(lane().state).toBe("paused");
    await expectSavedOnly(f);
    await stepAfter(f, 60_000);
    expect(f.container.calls.exports).toBe(1);
  } finally { await f.cleanup(); }
}, 120_000);

test.each(["failed", "interrupted"] as const)("a %s turn keeps its diff and applies nothing", async status => {
  const f = await builderLane({ status });
  try {
    await untilParked(f);
    expect(attempt().cloud).toMatchObject({ phase: "failed", failureConfirmed: true });
    await expectSavedOnly(f);
    expect(f.container.calls.exports).toBe(1);
  } finally { await f.cleanup(); }
}, 120_000);

test("a needs_decision verdict keeps the saved diff", async () => {
  const f = await builderLane({ message: 'Choose.\n\n```json\n{"status":"needs_decision","findings":[]}\n```' });
  try {
    await untilParked(f);
    expect(attempt().cloud).toMatchObject({ phase: "completed", result: { verdict: { status: "needs_decision" } }, patch: { digest: expect.any(String) } });
    expect(f.container.calls.exports).toBe(1);
  } finally { await f.cleanup(); }
}, 120_000);

test.each([
  ["a final message without a verdict", { message: "I stopped here." }],
  ["a thread record that cannot be read", { dropItems: true }],
])("%s does not lose the diff", async (_name, initial) => {
  const f = await builderLane(initial);
  try {
    await untilParked(f);
    await expectSavedOnly(f);
    expect(f.container.calls.exports).toBe(1);
  } finally { await f.cleanup(); }
}, 120_000);

test("a container gone before anything was saved refuses plainly, names the task and stops watching", async () => {
  const f = await builderLane({ offline: true });
  try {
    await untilParked(f);
    const refusal = `Codex Cloud task ${CONTAINER_TASK}: no diff of the finished turn was saved and its hosted container is offline, so its changes cannot be collected`;
    expect(attempt().error).toContain(refusal);
    expect(attempt().cloud?.patch).toBeUndefined();
    expect(attempt().cloud?.save).toMatchObject({ offline: 5, ended: expect.stringContaining(refusal) });
    expect(f.container.calls.exports).toBe(5);
    const commands = f.container.calls.commands;
    await stepAfter(f, 600_000);
    expect(f.container.calls.commands).toBe(commands);
    // An explicit collect answers with the same refusal.
    await act(f, { action: "retry-stage" });
    await untilParked(f);
    expect(attempt().error).toContain(refusal);
    expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
    expect(await f.git(lane().worktreeDir, "rev-parse", "HEAD")).toBe(lane().lastPassedCommit);
    expect(f.submits).toHaveLength(1);
    expect(f.h.spawnInputs).toHaveLength(0);
  } finally { await f.cleanup(); }
}, 120_000);

test.each([
  ["the transport drops it", (state: ContainerState, on: boolean) => { state.dropCommands = on; }],
  ["the container's own command deadline cuts it", (state: ContainerState, on: boolean) => { state.timeoutCommands = on; }],
])("a finished turn whose export fails because %s keeps the lane running and is saved once", async (_name, outage) => {
  const f = await builderLane();
  try {
    outage(f.container.state, true);
    for (let i = 0; i < 6; i++) await stepAfter(f, 600_000);
    // Six failed exports in: the turn did not fail, so the lane is not parked.
    expect(lane().state).toBe("running");
    expect(attempt().cloud).toMatchObject({ phase: "polling", result: { verdict: { status: "pass" } }, save: { completed: true } });
    expect(attempt().cloud!.save!.failures).toBeGreaterThanOrEqual(5);
    expect(attempt().cloud?.save?.ended).toBeUndefined();
    expect(attempt().error).toBeNull();
    expect(lane().stateDetail).toContain("Codex Cloud turn finished; saving its diff");
    // Nothing is asked of the provider before the backoff elapses.
    const commands = f.container.calls.commands;
    await stepAfter(f, 1_000);
    expect(f.container.calls.commands).toBe(commands);
    // Well past the stage wait limit, the export succeeds and the stage completes on its own.
    outage(f.container.state, false);
    await stepAfter(f, 2 * CLOUD_CODEX_TURN_LIMIT_MS);
    await finish(f);
    await expectCommitted(f);
    expect(lane().stateDetail ?? "").not.toContain("saving its diff");
  } finally { await f.cleanup(); }
}, 120_000);

test("an export outage that outlasts the window parks with the task named", async () => {
  const f = await builderLane({ dropCommands: true });
  try {
    await stepAfter(f, 5_000); await stepAfter(f, 5_000);
    expect(lane().state).toBe("running");
    await stepAfter(f, CLOUD_SAVE_WINDOW_MS + 2 * CLOUD_CODEX_TURN_LIMIT_MS);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().error).toContain(`Codex Cloud task ${CONTAINER_TASK}: no diff of the finished turn was saved`);
  } finally { await f.cleanup(); }
}, 120_000);

/** One controller pass in a new process, as after a Delegatus restart. */
function restarted(f: Lane, offline: boolean | "late" | "refusal" | "session", passes = 2) {
  const probe = path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts");
  const child = spawnSync(process.execPath, [probe, lane().id, "held-container", f.h.ports.now(), f.checkout, typeof offline === "string" ? offline : offline ? "offline" : "online", String(passes)],
    { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
  expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
  return JSON.parse(child.stdout) as { state: string; exports: number };
}

/** The limit passes with the turn still running: the lane parks and keeps watching. */
async function parkStillRunning(f: Lane) {
  await stepAfter(f, CLOUD_CODEX_TURN_LIMIT_MS);
  await step(f.h);
  expect(lane().state).toBe("needs_decision");
  await stepAfter(f, 5_000);
}

test("a parked lane's watcher saves the finished turn after a restart", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    f.h.advanceWallClock(600_000);
    expect(restarted(f, false)).toEqual({ state: "needs_decision", exports: 1 });
    await expectSavedOnly(f);
    expect(restarted(f, false)).toEqual({ state: "needs_decision", exports: 0 });
  } finally { await f.cleanup(); }
}, 120_000);

test("a turn that finished while Delegatus was down past the limit is collected on restart", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    f.h.advanceWallClock(10 * CLOUD_CODEX_TURN_LIMIT_MS);
    // One pass in the new process reads the turn and saves it; publication needs this process's forge fake.
    expect(restarted(f, false, 1)).toEqual({ state: "running", exports: 1 });
    expect(attempt().cloud).toMatchObject({ phase: "completed", patch: { digest: expect.any(String) } });
    await finish(f);
    await expectCommitted(f);
    expect(attempt().n).toBe(1);
  } finally { await f.cleanup(); }
}, 120_000);

test("the offline give-up count survives restarts", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    f.h.advanceWallClock(600_000);
    for (const failures of [1, 2, 3, 4, 5]) {
      expect(restarted(f, true)).toEqual({ state: "needs_decision", exports: 1 });
      expect(attempt().cloud?.save).toMatchObject({ failures, offline: failures });
      f.h.advanceWallClock(600_000);
    }
    expect(attempt().cloud?.save?.ended).toContain(CONTAINER_TASK);
    expect(restarted(f, true)).toEqual({ state: "needs_decision", exports: 0 });
  } finally { await f.cleanup(); }
}, 120_000);

test.each(["refusal", "session"] as const)("outage backoff does not spend the refusal budget across restart (%s)", async mode => {
  const f = await builderLane();
  try {
    f.h.ports.cloudClient!.readDiff = async () => {
      if (mode === "session") throw new HostedSessionTimeout();
      throw new HostedCloudError("outage", "unavailable");
    };
    for (let i = 0; i < 4; i++) await stepAfter(f, 600_000);
    expect(attempt().cloud?.save?.failures).toBe(4);
    f.h.advanceWallClock(600_000);
    expect(restarted(f, mode, 1).exports).toBe(1);
    expect(attempt().cloud?.save?.ended).toBeUndefined();
    expect(attempt().cloud?.save?.failures).toBe(5);
    if (mode === "refusal") {
      for (let count = 2; count <= 5; count++) {
        f.h.advanceWallClock(600_000);
        expect(restarted(f, mode, 1).exports).toBe(1);
        if (count < 5) expect(attempt().cloud?.save?.ended).toBeUndefined();
      }
      expect(attempt().cloud?.save?.ended).toContain("export refused");
      await step(f.h);
      expect(lane().state).toBe("needs_decision");
    } else {
      f.h.ports.cloudClient!.readDiff = f.container.reads.readDiff;
      await stepAfter(f, 600_000);
      await finish(f);
      await expectCommitted(f);
    }
  } finally { await f.cleanup(); }
}, 120_000);

test("a late fifth offline refusal survives the held poll deadline after restart", async () => {
  const f = await builderLane({ offline: true });
  try {
    await act(f, { action: "pause" });
    for (let i = 0; i < 4; i++) await stepAfter(f, 600_000);
    expect(attempt().cloud?.save?.offline).toBe(4);
    f.h.advanceWallClock(600_000);
    expect(restarted(f, "late", 1).exports).toBe(1);
    expect(attempt().cloud?.save).toMatchObject({ offline: 5, ended: expect.stringContaining("offline") });
    f.h.advanceWallClock(600_000);
    expect(restarted(f, false).exports).toBe(0);
  } finally { await f.cleanup(); }
}, 120_000);

test("timeouts before an offline refusal do not count towards giving up", async () => {
  const f = await builderLane({ timeoutCommands: true });
  try {
    for (let i = 0; i < 5; i++) await stepAfter(f, 600_000);
    expect(attempt().cloud!.save!.failures).toBeGreaterThanOrEqual(5);
    f.container.state.offline = true;
    await stepAfter(f, 600_000);
    expect(attempt().cloud?.save).toMatchObject({ offline: 1 });
    expect(attempt().cloud?.save?.ended).toBeUndefined();
    expect(lane().state).toBe("running");
    f.container.state.offline = false; f.container.state.timeoutCommands = false;
    await stepAfter(f, 600_000);
    await finish(f);
    await expectCommitted(f);
  } finally { await f.cleanup(); }
}, 120_000);

test.each([
  ["a lane past the observation window", async (f: Lane) => { f.h.advanceWallClock(CLOUD_SAVE_WINDOW_MS); }],
  ["an account that left the project", async (f: Lane) => { f.h.ports.allowedAccountIds = () => []; }],
  ["a closed lane", async (f: Lane) => { await act(f, { action: "close" }); }],
] as const)("%s is not polled", async (_name, change) => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    await change(f);
    f.container.state.status = "completed";
    const polls = f.container.calls.polls;
    await stepAfter(f, 60_000); await stepAfter(f, 60_000);
    expect(f.container.calls).toMatchObject({ exports: 0, polls });
    expect(attempt().cloud?.patch).toBeUndefined();
  } finally { await f.cleanup(); }
}, 120_000);

test.each(["available", "removed", "exhausted"])("override-stage to local replaces a cloud-only attempt once (old account %s)", async status => {
  const f = await builderLane({ offline: true });
  try {
    await untilParked(f);
    const old = attempt().accountId!;
    f.h.ports.allowedAccountIds = () => status === "removed" ? [LIMITED_ACCOUNT] : [old, LIMITED_ACCOUNT];
    f.h.ports.accountExhausted = (_engine, id) => status === "exhausted" && id === old;
    await act(f, { action: "override-stage", stageId: "build", runtime: "local" });
    await act(f, { action: "retry-stage" });
    f.container.state.offline = false;
    const calls = { ...f.container.calls };
    await stepAfter(f, 600_000); await stepAfter(f, 600_000);
    const [first, second] = lane().runs[0]!.attempts;
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(second?.n).toBe(2);
    expect(second?.accountId).toBe(LIMITED_ACCOUNT);
    expect(first!.suspension).toBeUndefined();
    expect(second?.definition?.runtime).toBe("local");
    expect(second?.cloud).toBeUndefined();
    expect(f.h.spawnInputs).toHaveLength(1);
    // The old task is recorded, kept and never read again.
    expect(first!.cloud).toMatchObject({ taskId: CONTAINER_TASK, submissionAbandoned: { reason: expect.stringContaining(CONTAINER_TASK) } });
    expect(first!.cloud?.patch).toBeUndefined();
    expect(f.container.calls).toEqual(calls);
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 120_000);

test("the stage-scoped read returns the held cloud result and summary before the attempt settles", async () => {
  const f = await builderLane({ offline: true });
  try {
    await untilParked(f);
    expect(attempt().verdict ?? null).toBeNull();
    const read = pipelineStageRead(lane(), "build");
    expect(read.attempt).toMatchObject({ n: 1, state: "failed", verdict: null, summary: expect.stringContaining("All checked."), result: expect.stringContaining("All checked.") });
    expect(read.attempt).not.toHaveProperty("diffSaved");
  } finally { await f.cleanup(); }
}, 120_000);
