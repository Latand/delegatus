import { expect, test, loadPipelines, patchPipeline, realProvisioningRepo, fs, path } from "./engine.fixture";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { setCodexCloudEnvironmentId } from "@/lib/projects/settings";
import { HostedCloudError, HostedEnvironmentOffline } from "./cloudHostedErrors";
import { pipelineStageRead } from "@/lib/mcp/compactAnswers";
import type { RecordedFileChange } from "./cloudStage";
import { create, stage, pass, lane, attempt, fixture, step, submitted } from "./engine.cloud.fixture";

// #4797: Codex Cloud work that finished before a restart is collected from the
// provider's record, and a stage moved off the runtime stops polling its task.
const builder = { ...stage, id: "build", role: { roleId: "builder" }, access: "read-write", prompt: "Implement {{task}}" };
const recorded: RecordedFileChange[] = [
  { path: "existing.txt", kind: "update", diff: "@@ -1 +1 @@\n-before\n+after\n" },
  { path: "new.txt", kind: "add", diff: "created\n" },
];
const timedOut = () => new HostedCloudError("Codex Cloud operation timed out", "unavailable");

/** A real lane whose cloud builder finished; `readDiff` fails as `diff` says. */
async function builderLane(diff: () => Promise<string>, changes?: () => Promise<RecordedFileChange[]>) {
  const native = await realProvisioningRepo("cloud-collect");
  const { repo, root, git, realExec } = native;
  fs.writeFileSync(path.join(repo, "existing.txt"), "before\n");
  await git(repo, "add", "."); await git(repo, "commit", "-m", "base");
  const origin = path.join(root, "origin.git");
  await git(root, "init", "--bare", "--initial-branch=main", origin);
  await git(repo, "remote", "add", "origin", origin); await git(repo, "push", "origin", "main");
  const { h, submits, reads } = await fixture();
  h.ports.exec = realExec;
  const { realProvisionExec } = await import("./git"); h.ports.provisionExec = realProvisionExec;
  await create(h.ports, [builder] as never, { publication: "remote-branch", repoDir: repo });
  setCodexCloudEnvironmentId(lane().project, "env-fixture");
  const calls = { finalMessage: 0, diff: 0, recorded: 0 };
  const client = h.ports.cloudClient!;
  client.readFinalMessage = async () => { calls.finalMessage++; return { message: pass, model: "gpt-6.1-sol" }; };
  client.readDiff = async () => { calls.diff++; return diff(); };
  if (changes) client.readRecordedChanges = async () => { calls.recorded++; return changes(); };
  await submitted(h);
  return { ...native, h, submits, reads, calls, client, cleanup: async () => { await settlePipelineControllerJobs(); fs.rmSync(root, { recursive: true, force: true }); } };
}
async function untilParked(h: Awaited<ReturnType<typeof builderLane>>["h"]) {
  for (let i = 0; i < 8 && lane().state !== "needs_decision"; i++) { await step(h); h.advanceWallClock(5_000); }
  expect(lane().state).toBe("needs_decision");
}
const finish = async (h: Awaited<ReturnType<typeof builderLane>>["h"]) => { for (let i = 0; i < 10 && lane().state === "running"; i++) await step(h); };

test("a finished turn whose hosted container is offline is collected from the provider record and committed", async () => {
  const f = await builderLane(async () => { throw new HostedEnvironmentOffline(); }, async () => recorded);
  try {
    await finish(f.h);
    expect({ state: lane().state, detail: lane().stateDetail, error: attempt().error }).toMatchObject({ state: "completed" });
    expect(f.calls).toEqual({ finalMessage: 1, diff: 1, recorded: 1 });
    expect(attempt().cloud?.patch).toMatchObject({ applied: true, source: "provider-record" });
    expect(await f.git(lane().worktreeDir, "show", "HEAD:existing.txt")).toBe("after");
    expect(await f.git(lane().worktreeDir, "show", "HEAD:new.txt")).toBe("created");
    expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
    expect(f.h.spawnInputs).toHaveLength(0);
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 60_000);

test("work that finished before a restart is collected by retry-stage without reading the container again", async () => {
  const f = await builderLane(async () => { throw timedOut(); }, async () => recorded);
  try {
    // Before the restart the diff read timed out: the result is held, no patch.
    await untilParked(f.h);
    expect(attempt().cloud).toMatchObject({ phase: "failed", taskId: expect.any(String), result: { verdict: { status: "pass" } } });
    expect(attempt().cloud?.patch).toBeUndefined();
    // After it the container is offline, and the final message must not be read again.
    const before = f.calls.finalMessage;
    f.client.readFinalMessage = async () => { throw new HostedEnvironmentOffline(); };
    f.client.readDiff = async () => { throw new HostedEnvironmentOffline(); };
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    await finish(f.h);
    expect({ state: lane().state, error: attempt().error }).toMatchObject({ state: "completed" });
    expect(before).toBeGreaterThan(0);
    expect(attempt().n).toBe(1);
    expect(attempt().cloud?.patch).toMatchObject({ applied: true, source: "provider-record" });
    expect(await f.git(lane().worktreeDir, "show", "HEAD:existing.txt")).toBe("after");
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 60_000);

test.each([
  ["no recorded changes", async () => [], "recorded no file changes"],
  ["a hunk that no longer matches the head", async () => [{ path: "existing.txt", kind: "update", diff: "@@ -1 +1 @@\n-other\n+after\n" }], "do not apply to the accepted head"],
  ["an unreadable record", async () => { throw new HostedCloudError("Codex Cloud thread identity mismatch", "invalid"); }, "thread identity mismatch"],
] as const)("an offline container with %s parks the lane and changes nothing", async (_name, changes, message) => {
  const f = await builderLane(async () => { throw new HostedEnvironmentOffline(); }, changes as never);
  try {
    await untilParked(f.h);
    expect(attempt().error).toContain(message);
    expect(attempt().cloud?.patch).toBeUndefined();
    expect(attempt().cloud?.result).toMatchObject({ verdict: { status: "pass" } });
    expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
    expect(await f.git(lane().worktreeDir, "rev-parse", "HEAD")).toBe(lane().lastPassedCommit);
    expect(f.h.spawnInputs).toHaveLength(0);
  } finally { await f.cleanup(); }
}, 60_000);

test.each([
  ["an unavailable container", () => new HostedCloudError("Codex Cloud transport failed", "unavailable")],
  ["an unproven registry refusal", () => new HostedCloudError("Codex Cloud environment registry connect returned 409 Conflict", "cloud-limit", true)],
])("%s never falls back to the provider record", async (_name, error) => {
  const f = await builderLane(async () => { throw error(); }, async () => recorded);
  try {
    await untilParked(f.h);
    expect(f.calls.recorded).toBe(0);
    expect(attempt().cloud?.patch).toBeUndefined();
    expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
  } finally { await f.cleanup(); }
}, 60_000);

test("a transport without a record read keeps the offline refusal", async () => {
  const f = await builderLane(async () => { throw new HostedEnvironmentOffline(); });
  try {
    await untilParked(f.h);
    expect(attempt().error).toContain("environment_offline");
    expect(attempt().cloud?.patch).toBeUndefined();
  } finally { await f.cleanup(); }
}, 60_000);

test("override-stage to local then retry-stage abandons the finished cloud task and starts attempt 2 locally", async () => {
  const f = await builderLane(async () => { throw timedOut(); }, async () => recorded);
  try {
    await untilParked(f.h);
    const task = attempt().cloud!.taskId, polls = f.reads.length;
    expect((await patchPipeline(lane().id, { action: "override-stage", stageId: "build", runtime: "local" }, f.h.ports)).error).toBeUndefined();
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    await step(f.h); await step(f.h);
    const [first, second] = lane().runs[0]!.attempts;
    expect(second?.n).toBe(2);
    expect(second?.definition?.runtime).toBe("local");
    expect(second?.cloud).toBeUndefined();
    expect(f.h.spawnInputs).toHaveLength(1);
    // The old task is recorded, kept and never read again.
    expect(first!.cloud).toMatchObject({ taskId: task, submissionAbandoned: { reason: expect.stringContaining(task!) } });
    expect(first!.cloud?.patch).toBeUndefined();
    expect(f.reads).toHaveLength(polls);
    expect(f.calls.recorded).toBe(0);
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 60_000);

test("retry-stage without an override keeps collecting from the original task", async () => {
  const f = await builderLane(async () => { throw timedOut(); }, async () => recorded);
  try {
    await untilParked(f.h);
    const task = attempt().cloud!.taskId;
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    await step(f.h);
    expect(attempt().n).toBe(1);
    expect(attempt().cloud).toMatchObject({ taskId: task });
    expect(attempt().cloud?.submissionAbandoned).toBeUndefined();
    expect(f.h.spawnInputs).toHaveLength(0);
  } finally { await f.cleanup(); }
}, 60_000);

test("the stage-scoped read returns the held cloud result and summary before the attempt settles", async () => {
  const f = await builderLane(async () => { throw timedOut(); }, async () => recorded);
  try {
    await untilParked(f.h);
    expect(attempt().verdict ?? null).toBeNull();
    const read = pipelineStageRead(lane(), "build");
    expect(read.attempt).toMatchObject({ n: 1, state: "failed", verdict: null, summary: expect.stringContaining("All checked."), result: expect.stringContaining("All checked.") });
    expect(read.attempt).not.toHaveProperty("diffSource");
    // A finished collection names where its diff came from.
    f.client.readDiff = async () => { throw new HostedEnvironmentOffline(); };
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    for (let i = 0; i < 3 && !attempt().cloud?.patch; i++) await step(f.h);
    expect(pipelineStageRead(lane(), "build").attempt).toMatchObject({ diffSource: "provider-record" });
    expect(loadPipelines()).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 60_000);
