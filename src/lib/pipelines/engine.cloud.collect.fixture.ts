import { expect, patchPipeline, realProvisioningRepo, fs, path, pipelineIdentity } from "./engine.fixture";
import { spawnSync } from "node:child_process";
import { assignPipelineDelivery } from "./store";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { setCodexCloudEnvironmentId } from "@/lib/projects/settings";
import { CLOUD_CODEX_TURN_LIMIT_MS } from "./cloudStage";
import { CONTAINER_TASK, hostedContainer, type ContainerState } from "./fixtures/cloudContainer";
import { create, stage, lane, attempt, fixture, step, submitted } from "./engine.cloud.fixture";

/* Shared by the `engine.cloud.collect` files: a real lane, its container and the
 * checks on what a collect leaves behind. */

export const builder = { ...stage, id: "build", role: { roleId: "builder" }, access: "read-write", prompt: "Implement {{task}}" };

const REVIEW_TASK = "review-task";
const REVIEW_FINDING = '```json\n{"status":"fail","findings":["P1 — Repair the finding"]}\n```';

/** A real lane whose cloud builder was submitted to a real container checkout. */
export async function builderLane(initial: Partial<ContainerState> = {}, edit?: string,
  stages: Record<string, unknown>[] = [builder]) {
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
  await create(h.ports, stages as never, { publication: "remote-branch", repoDir: repo });
  setCodexCloudEnvironmentId(lane().project, "env-fixture");
  const container = hostedContainer(checkout, initial, edit);
  // A chain opens with a read-only review that fails, so its fix uses the container.
  const review = stages.length > 1;
  Object.assign(h.ports.cloudClient!, container.reads, review ? {
    poll: async (input: Parameters<typeof container.reads.poll>[0]) => input.taskId === REVIEW_TASK
      ? { state: "completed" as const, model: "gpt-6.1-sol" } : container.reads.poll(input),
    readFinalMessage: async (input: Parameters<typeof container.reads.readFinalMessage>[0]) => input.taskId === REVIEW_TASK
      ? { model: "gpt-6.1-sol", message: REVIEW_FINDING } : container.reads.readFinalMessage(input),
  } : {}, { submit: async (input: (typeof submits)[number]) => {
    if (review && !submits.length) { submits.push(input); return { taskId: REVIEW_TASK, taskUrl: `https://example.com/cloud/${REVIEW_TASK}` }; }
    submits.push(input);
    await git(root, "clone", "-q", origin, checkout);
    await git(checkout, "checkout", "-q", input.headSha);
    container.agentEdits();
    return container.receipt;
  } });
  if (review) {
    await submitted(h, REVIEW_TASK);
    for (let i = 0; i < 10 && lane().runs[1]?.attempts.at(-1)?.cloud?.taskId !== CONTAINER_TASK; i++) await step(h);
    expect(lane().runs[1]!.attempts.at(-1)!.cloud!.taskId).toBe(CONTAINER_TASK);
  } else await submitted(h, CONTAINER_TASK);
  return { ...native, h, submits, container, checkout,
    cleanup: async () => { await settlePipelineControllerJobs(); fs.rmSync(root, { recursive: true, force: true }); } };
}
export type Lane = Awaited<ReturnType<typeof builderLane>>;

export const stepAfter = async (f: Lane, milliseconds: number) => { f.h.advanceWallClock(milliseconds); await step(f.h); };
export async function untilParked(f: Lane) {
  for (let i = 0; i < 40 && lane().state !== "needs_decision"; i++) await stepAfter(f, 5_000);
  expect(lane().state).toBe("needs_decision");
}
export const finish = async (f: Lane) => { for (let i = 0; i < 10 && lane().state === "running"; i++) await stepAfter(f, 5_000); };
export const act = async (f: Lane, request: Parameters<typeof patchPipeline>[1]) =>
  expect((await patchPipeline(lane().id, request, f.h.ports)).error).toBeUndefined();

/** Saved, verified and not applied: the lane worktree and head are untouched. */
export async function expectSavedOnly(f: Lane) {
  const patch = attempt().cloud!.patch!;
  expect(patch).toMatchObject({ digest: expect.any(String), tree: expect.any(String) });
  expect(patch.applied).toBeUndefined();
  expect(patch.applying).toBeUndefined();
  expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
  expect(await f.git(lane().worktreeDir, "rev-parse", "HEAD")).toBe(lane().lastPassedCommit);
  expect(f.submits).toHaveLength(1);
}
export async function expectCommitted(f: Lane) {
  expect({ state: lane().state, error: attempt().error }).toMatchObject({ state: "completed" });
  expect(attempt().cloud?.patch).toMatchObject({ applied: true });
  expect(await f.git(lane().worktreeDir, "show", "HEAD:existing.txt")).toBe("after");
  expect(await f.git(lane().worktreeDir, "show", "HEAD:new.txt")).toBe("created");
  expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
  expect(f.submits).toHaveLength(1);
}

export async function concurrentBuilders(paused: boolean) {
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

/** One controller pass in a new process, as after a Delegatus restart. */
export function restarted(f: Lane, offline: boolean | "late" | "refusal" | "session", passes = 2) {
  const probe = path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts");
  const child = spawnSync(process.execPath, [probe, lane().id, "held-container", f.h.ports.now(), f.checkout, typeof offline === "string" ? offline : offline ? "offline" : "online", String(passes)],
    { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
  expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
  return JSON.parse(child.stdout) as { state: string; exports: number };
}

/** The limit passes with the turn still running: the lane parks and keeps watching. */
export async function parkStillRunning(f: Lane) {
  await stepAfter(f, CLOUD_CODEX_TURN_LIMIT_MS);
  await step(f.h);
  expect(lane().state).toBe("needs_decision");
  await stepAfter(f, 5_000);
}
