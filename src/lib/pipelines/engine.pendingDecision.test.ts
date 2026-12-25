import { afterAll, spyOn } from "bun:test";

import { patchTask } from "@/lib/tasks/commands";
import { operatorDecisionPending } from "@/lib/tasks/pendingDecision";
import { operatorRound, waitingTask } from "@/lib/tasks/pendingDecision.fixture";
import { loadTasks, mutateTasks, saveTasks } from "@/lib/tasks/store";
import { recoveryRequest } from "@/lib/forge/postMerge";
import { redMainReceipt } from "@/lib/forge/redMainRepair";
import { createPipelineFromRequest, expect, finishReported, harness, loadPipelines, patchPipeline, savePipelines, test, tickPipelines } from "./engine.fixture";

/* Starting work on a task that waits for the operator
   (docs/design/urgent-and-nonurgent-tasks.md §2.2), by every route a lane has. */

const NOW = Date.parse("2026-12-20T10:00:00.000Z");
const clock = spyOn(Date, "now").mockImplementation(() => NOW);
afterAll(() => clock.mockRestore());

const PENDING = { code: "OPERATOR_DECISION_PENDING", status: 409 };
const build = { id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build it", next: null } as const;
const research = { id: "research", kind: "run", role: { roleId: "reviewer" }, access: "read-only", prompt: "Read the code", next: null } as const;
const design = { id: "design", kind: "run", role: { roleId: "architect" }, access: "read-only", outputs: ["docs/design/export.md"], prompt: "Design it", next: null } as const;

/** The waiting task, and another that waits for nobody. */
function setup() {
  savePipelines([]);
  saveTasks([waitingTask(), waitingTask({ id: "task-free", text: "Another task", status: "inbox", hold: undefined, prototypeReviews: undefined })]);
  const h = harness();
  h.advanceWallClock(NOW - 1_000_000);
  h.ports.projectForCwd = () => "project-a";
  h.setConversationActive(false);
  h.setPaneAlive(false);
  const spawns = () => h.calls.filter(call => call.startsWith("spawn:")).length;
  const create = (stages: readonly object[], extra: object = {}) =>
    createPipelineFromRequest({ task: "Calmer export screen", repoDir: "/repo", taskIds: ["task-waiting"], publication: "internal", stages: stages as never, ...extra }, h.ports);
  const lane = (id: string) => loadPipelines().find(row => row.id === id)!;
  const tick = async (n = 3) => { for (let i = 0; i < n; i++) await tickPipelines([], h.ports); };
  return { h, spawns, create, lane, tick };
}
/** The seat asks while a lane or a draft already exists. */
const ask = (id: string) => mutateTasks(tasks => ({ tasks: tasks.map(task => task.id === id ? { ...task, prototypeReviews: [operatorRound("a", { taskId: id })] } : task), result: null }));
const high = (id: string) => mutateTasks(tasks => {
  const outcome = patchTask(tasks, id, { priority: "high" }, new Date(NOW).toISOString(), { actor: "operator", decisionAuthority: "operator" });
  if (!outcome.ok) throw new Error(outcome.error);
  return { tasks: outcome.tasks, result: null };
});

test("a lane that starts at once is refused when any stage can write or delivers a design", async () => {
  const f = setup();
  for (const stages of [[build], [design], [{ ...research, next: "build" }, build]]) expect(await f.create(stages)).toMatchObject(PENDING);
  expect(loadPipelines()).toEqual([]);
  expect(f.spawns()).toBe(0);
});

test("read-only research runs while the form waits, and another task's lane is untouched", async () => {
  const f = setup();
  const reading = await f.create([research]);
  expect(reading.error).toBeUndefined();
  const other = await f.create([build], { taskIds: ["task-free"] });
  expect(other.error).toBeUndefined();
  await f.tick();
  expect(f.lane(reading.pipeline!.id).state).toBe("running");
  expect(f.lane(other.pipeline!.id).state).toBe("running");
  expect(f.spawns()).toBe(2);
});

test("a draft is stored, its start is refused, and the operator's High lets it start", async () => {
  const f = setup();
  const draft = await f.create([build], { autoStart: false });
  expect(draft.error).toBeUndefined();
  const id = draft.pipeline!.id;
  expect(await patchPipeline(id, { action: "start" }, f.h.ports)).toMatchObject(PENDING);
  expect(f.lane(id).state).toBe("draft");
  high("task-waiting");
  expect((await patchPipeline(id, { action: "start" }, f.h.ports)).error).toBeUndefined();
  await f.tick();
  expect(f.lane(id).state).toBe("running");
  expect(f.spawns()).toBe(1);
});

test("a draft for another task cannot carry this one past the wait", async () => {
  const f = setup();
  const draft = await f.create([build], { taskIds: ["task-free"], autoStart: false });
  const id = draft.pipeline!.id;
  expect((await patchPipeline(id, { action: "link-task", taskId: "task-waiting" }, f.h.ports)).error).toBeUndefined();
  expect(await patchPipeline(id, { action: "start" }, f.h.ports)).toMatchObject(PENDING);
  /* Past the start check: the stage itself does not launch. */
  savePipelines(loadPipelines().map(row => row.id === id ? { ...row, state: "provisioning" } : row));
  await f.tick();
  expect(f.lane(id)).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("OPERATOR_DECISION_PENDING") });
  expect(f.spawns()).toBe(0);
});

test("a running lane that writes cannot take the task on; a reading one can", async () => {
  const f = setup();
  const writing = (await f.create([build], { taskIds: ["task-free"] })).pipeline!.id;
  const reading = (await f.create([research], { taskIds: ["task-free"] })).pipeline!.id;
  await f.tick();
  expect(await patchPipeline(writing, { action: "link-task", taskId: "task-waiting" }, f.h.ports)).toMatchObject(PENDING);
  expect(f.lane(writing).taskIds).toEqual(["task-free"]);
  expect((await patchPipeline(reading, { action: "link-task", taskId: "task-waiting" }, f.h.ports)).error).toBeUndefined();
});

test("a stage already running finishes, the next one that writes stops, and retry-stage starts it after the answer", async () => {
  const f = setup();
  const id = (await f.create([{ ...research, next: "build" }, build], { taskIds: ["task-free"] })).pipeline!.id;
  await f.tick();
  expect(f.spawns()).toBe(1);
  ask("task-free");
  await f.tick();
  expect(f.lane(id).state).toBe("running");
  await tickPipelines([finishReported(f.h, "/codex/stage-1.jsonl", "pass", "Read it")], f.h.ports);
  await f.tick();
  expect(f.spawns()).toBe(1);
  expect(f.lane(id)).toMatchObject({ state: "needs_decision", cursor: { stageId: "build" }, stateDetail: expect.stringContaining("OPERATOR_DECISION_PENDING") });
  /* Asking the lane to go on does not get past the wait either. */
  await patchPipeline(id, { action: "retry-stage" }, f.h.ports);
  await f.tick();
  expect(f.spawns()).toBe(1);
  expect(f.lane(id).state).toBe("needs_decision");
  mutateTasks(tasks => ({ tasks: tasks.map(task => task.id === "task-free" ? { ...task, prototypeReviews: [operatorRound("a", { taskId: "task-free", release: { at: task.createdAt, cause: "decision" } })] } : task), result: null }));
  expect((await patchPipeline(id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
  await f.tick();
  expect(f.lane(id).state).toBe("running");
  expect(f.spawns()).toBe(2);
}, 30_000);

test("a form published while the launch is being reserved stops it before the agent starts", async () => {
  const f = setup();
  const id = (await f.create([build], { taskIds: ["task-free"] })).pipeline!.id;
  let actuated = 0;
  const spawn = f.h.ports.spawnAgent;
  f.h.ports.spawnAgent = async (input, onReserved, ...rest) => {
    ask("task-free");
    const result = await spawn(input, onReserved, ...rest);
    actuated++;
    return result;
  };
  await f.tick();
  expect(actuated).toBe(0);
  expect(f.lane(id).state).toBe("needs_decision");
  expect(loadTasks().find(task => task.id === "task-free")!.status).not.toBe("done");
});

/** The request and receipt the post-merge watch creates a repair lane with. */
function redMain(taskId: string) {
  const merge = { repository: "example/widget", prNumber: 7, mergeCommit: "a".repeat(40), recovery: { firstRedAt: new Date(NOW).toISOString(), failures: [{ name: "runtime-gate", excerpt: "boom" }] } };
  const { src: _src, ...request } = recoveryRequest({ taskIds: [taskId], srcPath: null, repoDir: "/repo", merge } as never);
  /* The harness has no remote; neither field is read by the wait. */
  return { request: { ...request, publication: "internal" as const, baseBranch: undefined }, receipt: redMainReceipt(merge) };
}

test("the server's repair of a red main starts while the task waits on a follow-up form, and the form still waits", async () => {
  const f = setup();
  const { request, receipt } = redMain("task-waiting");
  const made = await createPipelineFromRequest(request, f.h.ports, { creationRequest: receipt });
  expect(made.error).toBeUndefined();
  const id = made.pipeline!.id;
  await f.tick();
  expect(f.lane(id)).toMatchObject({ state: "running", cursor: { stageId: "fix" }, taskIds: ["task-waiting"] });
  expect(f.spawns()).toBe(1);
  expect(operatorDecisionPending(loadTasks().find(task => task.id === "task-waiting"))).toBe(true);
});

test("no request passes for the red-main repair", async () => {
  const f = setup();
  const { request, receipt } = redMain("task-waiting");
  /* An agent's create is recorded under `create_pipeline:<its request id>`, whatever that id says. */
  for (const creationRequest of [undefined, { key: `create_pipeline:${receipt.key}`, digest: receipt.digest }, { key: receipt.key, digest: "0".repeat(64) }]) {
    expect(await createPipelineFromRequest({ ...request, creationRequest: receipt } as never, f.h.ports, creationRequest ? { creationRequest } : {})).toMatchObject(PENDING);
  }
  expect(loadPipelines()).toEqual([]);
});

test("a stage added to the repair lane is other work and waits for the form", async () => {
  const f = setup();
  const { request, receipt } = redMain("task-waiting");
  const id = (await createPipelineFromRequest(request, f.h.ports, { creationRequest: receipt })).pipeline!.id;
  /* The added stage stands where the lane goes next. */
  savePipelines(loadPipelines().map(row => row.id === id ? { ...row, stages: [{ ...row.stages[0]!, id: "extra", next: "review" }, { ...row.stages[1]!, onFail: null }],
    runs: row.runs.map(run => run.stageId === "fix" ? { ...run, stageId: "extra" } : run), cursor: { ...row.cursor!, stageId: "extra" } } : row));
  await f.tick();
  expect(f.lane(id)).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("OPERATOR_DECISION_PENDING") });
  expect(f.spawns()).toBe(0);
});
