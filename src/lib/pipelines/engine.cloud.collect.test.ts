import { expect, test, patchPipeline, fs, path, savePipelines } from "./engine.fixture";
import { pipelineStageRead } from "@/lib/mcp/compactAnswers";
import { CLOUD_CODEX_TURN_LIMIT_MS, CLOUD_STAGE_TIMEOUT_MS } from "./cloudStage";
import { StateSnapshotChangedError, injectStateWriteFaultForTests } from "@/lib/state/sqliteStateStore";
import { CONTAINER_TASK } from "./fixtures/cloudContainer";
import { lane, attempt, step } from "./engine.cloud.fixture";
import { builderLane, stepAfter, untilParked, finish, act, expectSavedOnly, expectCommitted } from "./engine.cloud.collect.fixture";

// #4797: a finished Codex Cloud turn keeps its diff, whether or not the lane is
// still waiting for it. The container edits through the shell only.
// Part 2 covers the export slots, part 3 failed exports and restarts.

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
