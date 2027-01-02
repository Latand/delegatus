import { expect, test, boardTask, createPipelineFromRequest, loadPipelines, loadTasks, patchPipeline, path, savePipelines, saveTasks, spawnSync } from "./engine.fixture";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { applyAssignmentPatches, patchTask } from "@/lib/tasks/commands";
import { admitReservedLaunch, settleFailedLaunch } from "@/lib/tasks/launchMembership";
import { mutateTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { CloudSubmissionNotStartedError } from "./cloudHostedClient";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { selectControllerPipelines, selectPipelineControllerWork } from "./store";
import { tickPipelinesController } from "./controllerPass";
import { attempt, fixture, lane, provisionBeforeDispatch, stage, step, submitted } from "./engine.cloud.fixture";
import type { PipelineStageInput } from "./types";

/* A cloud stage starts no launch, so its tasks take the launch's status rule
   from the controller pass (docs/design/task-states-and-reasons.md). */

type Runtime = "codex-cloud" | "claude-cloud";
type Harness = Awaited<ReturnType<typeof fixture>>["h"];

const stageFor = (runtime: Runtime): PipelineStageInput => runtime === "codex-cloud" ? stage
  : { ...stage, runtime, engine: "claude", model: "opus", effort: "high" };
const modelFor = (runtime: Runtime) => runtime === "codex-cloud" ? "gpt-6.1-sol" : "opus";

const task = (id: string) => loadTasks().find(row => row.id === id)!;
const statuses = () => Object.fromEntries(loadTasks().map(row => [row.id, row.status]));
const state = (id: string) => loadPipelines().find(row => row.id === id)!.state;

async function act(h: Harness, request: Parameters<typeof patchPipeline>[1], id = lane().id) {
  expect((await patchPipeline(id, request, h.ports)).error).toBeUndefined();
}

/** A cloud lane listing these board tasks; the provider keeps its turn running. */
async function cloudLane(runtime: Runtime, rows: (Partial<BoardTask> & { id: string })[] = []) {
  const made = await fixture({ stages: [stageFor(runtime)] });
  made.client.poll = async () => ({ state: "pending", model: modelFor(runtime) });
  saveTasks(rows.map(row => ({ ...boardTask(row.id, lane().project), ...row })));
  for (const row of rows) await act(made.h, { action: "link-task", taskId: row.id });
  return made;
}

/** Later controller passes, each past the previous poll or retry delay. */
async function passes(h: Harness, count = 3) {
  for (let i = 0; i < count; i++) { h.advanceWallClock!(60_000); await step(h); }
}

async function passUntil(h: Harness, done: () => boolean) {
  for (let i = 0; i < 8 && !done(); i++) await passes(h, 1);
  expect(done()).toBe(true);
}

/** The same passes through the scheduled controller, which reads only the lanes
    its durable schedule selects. */
async function scheduledPasses(h: Harness, count = 3) {
  h.ports.scheduleTick ??= () => {}; // The shipped ports have one; the pass reads a call as a retry.
  for (let i = 0; i < count; i++) {
    h.advanceWallClock!(60_000);
    await tickPipelinesController([], h.ports);
    await settlePipelineControllerJobs();
  }
}
const controllers = { "every-lane pass": passes, "scheduled controller": scheduledPasses } as const;
const controllerNames = [["every-lane pass"], ["scheduled controller"]] as const;

/** Drives the lane to the wait after an outage that proved nothing started. */
async function waitingForRetry(h: Harness, client: Awaited<ReturnType<typeof fixture>>["client"]) {
  client.submit = async () => { throw new CloudSubmissionNotStartedError("the provider is unavailable", "unavailable"); };
  await passUntil(h, () => attempt()?.cloud?.failures === 1);
  expect(attempt().cloud).toMatchObject({ phase: "reserved", submissionUnresolved: false });
  expect(task("task-a").status).toBe("assigned");
}

function edit(id: string, input: Parameters<typeof patchTask>[2], at: string) {
  mutateTasks(tasks => {
    const moved = patchTask(tasks, id, input, at, { statusActor: { kind: "operator" } });
    if (!moved.ok) throw new Error(moved.error);
    return { tasks: moved.tasks, result: null };
  });
}

const returnToInbox = (id: string, at: string) => edit(id, { status: "inbox" }, at);
function setHold(h: Harness) {
  edit("task-a", { hold: { kind: "operator", note: "Choose the release" } }, h.ports.now());
  expect(task("task-a").status).toBe("blocked");
}
const clearHold = (h: Harness) => edit("task-a", { hold: null }, h.ports.now());

/** A message to another agent that never arrived, as the assign route records it. */
function failedSend(h: Harness) {
  mutateTasks(tasks => {
    const sent = applyAssignmentPatches(tasks, "task-a", [{ launchId: "launch-other", path: null, panePid: null, state: "failed",
      error: "the fixture refused the send", at: h.ports.now() }], h.ports.now());
    if (!sent.ok) throw new Error(sent.error);
    return { tasks: sent.tasks, result: null };
  });
}

/** Another writer takes the pipeline lease right after a pass moved a task, so
    the lane save that follows each such write fails once, up to `limit` times. */
type LeasePort = { acquireLease(waitMs?: number): Promise<string> };
const leasePort = SqliteStateCollection.prototype as unknown as LeasePort;
const acquireLease = leasePort.acquireLease;
async function collidingAfterTaskMoves(run: () => Promise<void>, limit = Infinity): Promise<number> {
  let seen = JSON.stringify(statuses()), collisions = 0;
  leasePort.acquireLease = async function (this: LeasePort, waitMs) {
    // A controller pass saves with no wait; every other writer queues.
    if (waitMs === 0 && collisions < limit && JSON.stringify(statuses()) !== seen) {
      seen = JSON.stringify(statuses());
      collisions++;
      throw new FileTransactionBusyError("the fixture holds the pipeline lease");
    }
    return acquireLease.call(this, waitMs);
  };
  try { await run(); } finally { leasePort.acquireLease = acquireLease; }
  return collisions;
}

/** Every status write is refused while `run` works, as after a lock wait that ran
    out. A task's own note still saves, so the lane itself can park. */
type TaskStorePort = { options: { collection: string }; patchSync(...args: unknown[]): unknown };
const taskStorePort = SqliteStateCollection.prototype as unknown as TaskStorePort;
const patchSync = taskStorePort.patchSync;
async function withoutTaskStore(run: () => Promise<void>): Promise<number> {
  let refused = 0;
  taskStorePort.patchSync = function (this: TaskStorePort, ...args) {
    if (this.options.collection !== "tasks") return patchSync.apply(this, args);
    refused++;
    throw new Error("the fixture holds the task store");
  };
  try { await run(); } finally { taskStorePort.patchSync = patchSync; }
  return refused;
}

/** The harness spawn is a fake; this adds the launch admission the registry runs
    between the launch receipt and the process. */
function admitLocalLaunches(h: Harness, taskId: string) {
  const launches: { before: string; launchId: string; conversationId: string; clientAttemptId: string }[] = [];
  const spawn = h.ports.spawnAgent;
  h.ports.spawnAgent = (input, onReserved, ...rest) => spawn(input, async reservation => {
    launches.push({ before: task(taskId).status, launchId: reservation.launchId, conversationId: reservation.conversationId,
      clientAttemptId: input.clientAttemptId });
    admitReservedLaunch({ engine: input.role.engine, cwd: input.cwd, explicitProject: lane().project, clientAttemptId: input.clientAttemptId,
      origin: { kind: "container", container: "pipeline", containerId: lane().id } }, reservation, () => {});
    await onReserved(reservation);
  }, ...rest);
  return launches;
}

function refuseLaunch(launch: { launchId: string; conversationId: string; clientAttemptId: string | null }) {
  settleFailedLaunch({ ...launch, purpose: "launch", artifactLifecycle: "pending", error: "the fixture refused the launch" });
}

test.each(["codex-cloud", "claude-cloud"] as const)("a %s submission moves the pipeline's Inbox task as a launch would, before the provider runs", async runtime => {
  const { h, client } = await cloudLane(runtime, [
    { id: "task-inbox", statusBy: { actor: { kind: "operator" }, from: "assigned", at: "2026-10-23T00:00:00.000Z" } },
    { id: "task-assigned", status: "assigned" }, { id: "task-blocked", status: "blocked" }, { id: "task-done", status: "done" },
  ]);
  const moved: Record<string, BoardTask["status"]> = { "task-inbox": "assigned", "task-assigned": "assigned", "task-blocked": "blocked", "task-done": "done" };
  let atSubmit: typeof moved | null = null;
  const submit = client.submit;
  client.submit = async input => { atSubmit = statuses(); return submit(input); };
  await submitted(h);
  expect(atSubmit!).toEqual(moved);
  await passes(h);
  expect(statuses()).toEqual(moved);
  // No row stands for the cloud agent, and the move is nobody's, as a launch records it.
  expect(loadTasks().flatMap(row => row.assignments)).toEqual([]);
  expect(task("task-inbox").statusBy).toBeUndefined();
  expect(h.spawnInputs).toHaveLength(0);
});

test("a task returned to the Inbox stays there for that attempt and across a restart, and the next attempt moves it again", async () => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  await submitted(h);
  expect(task("task-a").status).toBe("assigned");
  returnToInbox("task-a", h.ports.now());
  const returned = task("task-a");
  await passes(h);
  expect(task("task-a")).toEqual(returned);
  // A new controller process reads the held task once.
  const restarted = spawnSync(process.execPath, [path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts"), lane().id,
    "held-read", new Date(Date.parse(attempt().cloud!.nextPollAt) + 1).toISOString(), "pending"], {
    env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8",
  });
  expect({ status: restarted.status, error: restarted.stderr }).toMatchObject({ status: 0 });
  expect(JSON.parse(restarted.stdout)).toEqual({ reads: 1, submissions: 0 });
  expect(task("task-a")).toEqual(returned);
  client.poll = async () => ({ state: "failed", error: "the fixture turn failed", model: "gpt-6.1-sol" });
  await passUntil(h, () => lane().state === "needs_decision");
  // The park leaves its note on the card; the column and who chose it are the operator's.
  expect(task("task-a")).toMatchObject({ status: "inbox", statusBy: returned.statusBy! });
  client.poll = async () => ({ state: "pending", model: "gpt-6.1-sol" });
  await act(h, { action: "retry-stage" });
  await passUntil(h, () => lane().runs[0]!.attempts.length === 2 && !!attempt().cloud?.taskId);
  expect(task("task-a").status).toBe("assigned");
});

test("a lane already running in the cloud gets its tasks moved once, without a manual step", async () => {
  const { h } = await cloudLane("codex-cloud");
  await submitted(h);
  // As an earlier build left it: submitted and running, the listed task still in the Inbox.
  saveTasks([boardTask("task-a", lane().project)]);
  const record = lane(); record.taskIds = ["task-a"]; savePipelines([record]);
  await passes(h, 1);
  expect(task("task-a").status).toBe("assigned");
  returnToInbox("task-a", h.ports.now());
  await passes(h);
  expect(task("task-a").status).toBe("inbox");
});

test("a submission an earlier build left in flight counts as started", async () => {
  const { h } = await cloudLane("codex-cloud");
  await submitted(h);
  saveTasks([boardTask("task-a", lane().project)]);
  const record = lane(); record.taskIds = ["task-a"];
  Object.assign(record.runs[0]!.attempts[0]!.cloud!, { phase: "submitting", taskId: null, taskUrl: null, submissionUnresolved: true });
  savePipelines([record]);
  await passes(h, 1);
  expect(lane().state).toBe("needs_decision");
  expect(task("task-a").status).toBe("assigned");
});

test("a draft, a paused lane and a lane parked before its submission leave the task in the Inbox", async () => {
  const paused = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  await provisionBeforeDispatch(paused.h);
  await act(paused.h, { action: "pause" });
  await passes(paused.h);
  expect(lane().state).toBe("paused");
  expect(paused.submits).toHaveLength(0);
  expect(task("task-a").status).toBe("inbox");

  const parked = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  parked.client.hasEnvironment = async () => false;
  await passUntil(parked.h, () => lane().state === "needs_decision");
  await passes(parked.h);
  expect(parked.submits).toHaveLength(0);
  expect(task("task-a").status).toBe("inbox");

  const other = await cloudLane("codex-cloud");
  saveTasks([boardTask("task-a", lane().project)]);
  const draft = await createPipelineFromRequest({ task: "Draft lane", spec: "AC1", repoDir: "/repo", stages: [stage], autoStart: false,
    taskIds: ["task-a"], publication: "remote-branch", inputContext: { handoffDigest: "Preserve the accepted scope." } }, other.h.ports);
  expect(draft.error).toBeUndefined();
  await passes(other.h);
  expect(state(draft.pipeline!.id)).toBe("draft");
  expect(task("task-a").status).toBe("inbox");
});

test.each([
  ["that proved it never started puts the task back", () => new CloudSubmissionNotStartedError("Codex Cloud refused the task", "cloud-limit"), "inbox"],
  ["with an unknown outcome counts as started", () => new Error("the socket closed before the answer"), "assigned"],
] as const)("a submission %s", async (_name, failure, expected) => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a" }, { id: "task-b", status: "assigned" }]);
  let atSubmit = "";
  client.submit = async () => { atSubmit = task("task-a").status; throw failure(); };
  await passUntil(h, () => lane().state === "needs_decision");
  await passes(h);
  expect(atSubmit).toBe("assigned");
  expect(statuses()).toEqual({ "task-a": expected, "task-b": "assigned" });
  expect(loadTasks().flatMap(row => row.assignments)).toEqual([]);
});

test("a retry wait keeps the task assigned, a pause during it puts the task back, and the resumed submission moves it again", async () => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  const submit = client.submit;
  let refusals = 0;
  client.submit = async input => {
    if (refusals) return submit(input);
    refusals++;
    throw new CloudSubmissionNotStartedError("Codex Cloud is unavailable", "unavailable");
  };
  await passUntil(h, () => refusals === 1);
  expect(attempt().cloud).toMatchObject({ phase: "reserved", submissionUnresolved: false });
  const waiting = task("task-a");
  expect(waiting.status).toBe("assigned");
  await step(h);
  expect(task("task-a")).toEqual(waiting);
  await act(h, { action: "pause" });
  await passes(h, 1);
  expect(task("task-a").status).toBe("inbox");
  await act(h, { action: "resume" });
  await passes(h, 1);
  await submitted(h);
  expect(task("task-a").status).toBe("assigned");
});

test("a task linked while the cloud stage runs moves once, and later passes write nothing", async () => {
  const { h } = await cloudLane("codex-cloud");
  await submitted(h);
  saveTasks([boardTask("task-late", lane().project)]);
  await act(h, { action: "link-task", taskId: "task-late" });
  await passes(h, 1);
  const moved = task("task-late");
  expect(moved.status).toBe("assigned");
  await passes(h);
  expect(task("task-late")).toEqual(moved);
});

test("a local fallback after a submission that never started goes through the local launch, and a refused launch puts the task back", async () => {
  const { h, client } = await cloudLane("claude-cloud", [{ id: "task-a" }]);
  const launches = admitLocalLaunches(h, "task-a");
  client.submit = async () => { throw new CloudSubmissionNotStartedError("Claude Cloud refused the task", "cloud-limit"); };
  await passUntil(h, () => launches.length === 1);
  expect(launches[0]!.before).toBe("inbox");
  expect(task("task-a")).toMatchObject({ status: "assigned", assignments: [{ state: "linked", statusBeforeLink: "inbox" }] });
  refuseLaunch(launches[0]!);
  expect(task("task-a").status).toBe("inbox");
});

test("a local fallback after a confirmed cloud failure finds the task assigned and keeps it there", async () => {
  const { h, client } = await cloudLane("claude-cloud", [{ id: "task-a" }]);
  const launches = admitLocalLaunches(h, "task-a");
  client.poll = async () => ({ state: "failed", error: "the fixture turn failed", model: "opus" });
  await passUntil(h, () => launches.length === 1);
  expect(launches[0]!.before).toBe("assigned");
  refuseLaunch(launches[0]!);
  expect(task("task-a").status).toBe("assigned");
});

test("a refused local launch leaves a task a cloud stage holds in Assigned", async () => {
  const { h } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  // The local launch links first, so it is the one that moved the task out of the Inbox.
  admitReservedLaunch({ engine: "codex", cwd: "/repo", explicitProject: lane().project, taskIds: ["task-a"] },
    { launchId: "launch-local", conversationId: "conversation_local" }, () => {});
  await submitted(h);
  refuseLaunch({ launchId: "launch-local", conversationId: "conversation_local", clientAttemptId: null });
  expect(task("task-a").status).toBe("assigned");
});

test("a task of two cloud pipelines stays assigned while either of them holds it", async () => {
  const { h, client, submits } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  const first = lane().id;
  const exec = h.ports.exec;
  // The fake remote answers for the first lane only; give each checkout its own branch.
  h.ports.exec = async (command, args, cwd, env, options) => {
    const result = await exec(command, args, cwd, env, options);
    const own = loadPipelines().find(row => row.worktreeDir === cwd);
    if (!own) return result;
    if (args.includes("ls-remote")) return { ...result, stdout: result.stdout.replace(/refs\/heads\/\S+/, `refs/heads/${own.branch}`) };
    return args.includes("--show-current") ? { ...result, stdout: `${own.branch}\n` } : result;
  };
  const submit = client.submit;
  let refused = false;
  client.submit = async input => {
    if (refused) return submit(input);
    refused = true;
    throw new CloudSubmissionNotStartedError("Codex Cloud is unavailable", "unavailable");
  };
  await passUntil(h, () => refused);
  const moved = task("task-a");
  expect(moved.status).toBe("assigned");
  const second = await createPipelineFromRequest({ task: "Second lane", spec: "AC1", repoDir: "/repo", stages: [stage], taskIds: ["task-a"],
    publication: "remote-branch", inputContext: { handoffDigest: "Preserve the accepted scope." } }, h.ports);
  expect(second.error).toBeUndefined();
  // The clock stands still, so the second lane submits while the first still waits for its retry.
  for (let i = 0; i < 8 && !submits.length; i++) await step(h);
  expect(submits.map(input => input.branch)).toEqual([loadPipelines().find(row => row.id === second.pipeline!.id)!.branch]);
  // Then only the second lane holds the task: the first stops with a submission that never started.
  await act(h, { action: "pause" }, first);
  await passes(h);
  expect(state(first)).toBe("paused");
  // Its record of who holds it changes; the column, its author and its age do not.
  expect(task("task-a")).toMatchObject({ status: "assigned", updatedAt: moved.updatedAt });
  expect(task("task-a").statusBy).toBeUndefined();
});

test.each([
  ["a hold set and cleared while the stage runs", async (h: Harness) => { await submitted(h); setHold(h); await passes(h, 1); clearHold(h); }],
  ["a hold present at the start and cleared later", async (h: Harness) => {
    setHold(h); await submitted(h);
    expect(task("task-a").status).toBe("blocked");
    clearHold(h);
  }],
  ["a failed send to another agent", async (h: Harness) => { await submitted(h); failedSend(h); }],
  ["a park, a hold set and cleared, and retry-stage on the same task", async (h: Harness) => {
    await submitted(h);
    h.advanceWallClock!(Date.parse(attempt().cloud!.deadlineAt) - Date.parse(h.ports.now()));
    await passUntil(h, () => lane().state === "needs_decision");
    setHold(h); clearHold(h);
    await act(h, { action: "retry-stage" });
  }],
] as const)("a cloud stage keeps its task assigned through %s", async (_name, scenario) => {
  const { h } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  await scenario(h);
  await passes(h);
  expect(task("task-a").status).toBe("assigned");
  expect(lane().state).toBe("running");
  expect(lane().runs[0]!.attempts).toHaveLength(1);
  expect(attempt().cloud!.phase).toBe("polling");
});

test("a task returned to the Inbox stays there through a failed send and later passes", async () => {
  const { h } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  await submitted(h);
  returnToInbox("task-a", h.ports.now());
  await passes(h, 1);
  failedSend(h);
  await passes(h);
  expect(task("task-a").status).toBe("inbox");
});

test("a start whose lane save collided is still taken back when the submission proves it never started", async () => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a" }, { id: "task-b", status: "assigned" }]);
  let atSubmit = "";
  client.submit = async () => { atSubmit = task("task-a").status; throw new CloudSubmissionNotStartedError("Codex Cloud refused the task", "cloud-limit"); };
  // The start and the return each lose one lane save.
  expect(await collidingAfterTaskMoves(async () => {
    await passUntil(h, () => lane().state === "needs_decision");
    await passes(h);
  })).toBe(2);
  expect(atSubmit).toBe("assigned");
  expect(attempt().cloud!.submissionUnresolved).toBe(false);
  expect(statuses()).toEqual({ "task-a": "inbox", "task-b": "assigned" });
});

test("a return whose lane save collided during a pause does not stop the resumed submission from moving the task", async () => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  const submit = client.submit;
  let refusals = 0;
  client.submit = async input => {
    if (refusals) return submit(input);
    refusals++;
    throw new CloudSubmissionNotStartedError("Codex Cloud is unavailable", "unavailable");
  };
  await passUntil(h, () => refusals === 1);
  await act(h, { action: "pause" });
  expect(await collidingAfterTaskMoves(() => passes(h, 1))).toBe(1);
  expect(task("task-a").status).toBe("inbox");
  // Resumed before any pass could record the return on the lane.
  await act(h, { action: "resume" });
  h.advanceWallClock!(60_000);
  await submitted(h);
  await passes(h);
  expect(task("task-a").status).toBe("assigned");
  expect(attempt().cloud!.phase).toBe("polling");
});

test.each(["inbox", "assigned"] as const)("a person's return of a task that started in %s, made while the lane save was lost, is not overruled", async status => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a", status }, { id: "task-b" }]);
  const submit = client.submit;
  // Nothing has recorded the start on the lane when the person acts.
  client.submit = async input => { returnToInbox("task-a", h.ports.now()); return submit(input); };
  expect(await collidingAfterTaskMoves(() => submitted(h), 1)).toBe(1);
  await passes(h);
  expect(statuses()).toEqual({ "task-a": "inbox", "task-b": "assigned" });
});

const providers = ["codex-cloud", "claude-cloud"] as const;

test.each(providers.flatMap(runtime => controllerNames.map(([controller]) => [runtime, controller] as const)))(
  "closing a lane while its %s submission waits for a retry puts the task back (%s)", async (runtime, controller) => {
    const { h, client } = await cloudLane(runtime, [{ id: "task-a" }, { id: "task-b", status: "assigned" }]);
    await waitingForRetry(h, client);
    await act(h, { action: "close" });
    await controllers[controller](h);
    expect(statuses()).toEqual({ "task-a": "inbox", "task-b": "assigned" });
    expect(loadTasks().flatMap(row => row.cloudStarts ?? [])).toEqual([]);
    expect(lane()).toMatchObject({ state: "closed", closeReport: { status: "settled" } });
    const settled = loadTasks();
    await controllers[controller](h);
    expect(loadTasks()).toEqual(settled);
  });

test("closing a lane during a retry wait leaves a task another launch holds in Assigned", async () => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  await waitingForRetry(h, client);
  admitReservedLaunch({ engine: "codex", cwd: "/repo", explicitProject: lane().project, taskIds: ["task-a"] },
    { launchId: "launch-local", conversationId: "conversation_local" }, () => {});
  await act(h, { action: "close" });
  await scheduledPasses(h);
  expect(task("task-a").status).toBe("assigned");
  expect(task("task-a").cloudStarts).toBeUndefined();
});

test.each(providers.flatMap(runtime => (["runs", "has an unknown outcome"] as const).map(submission => [runtime, submission] as const)))(
  "closing a lane whose %s submission %s leaves the task assigned", async (runtime, submission) => {
    const { h, client } = await cloudLane(runtime, [{ id: "task-a" }]);
    if (submission === "runs") await submitted(h);
    else {
      client.submit = async () => { throw new Error("the socket closed before the answer"); };
      await passUntil(h, () => attempt()?.cloud?.submissionUnresolved === true);
    }
    const started = task("task-a");
    expect(started.status).toBe("assigned");
    await act(h, { action: "close" });
    await scheduledPasses(h);
    expect(lane()).toMatchObject({ state: "closed", closeReport: { status: "settled" } });
    expect(task("task-a")).toMatchObject({ status: "assigned", cloudStarts: started.cloudStarts! });
  });

test.each(controllerNames)("a close keeps its obligation while the task store is busy, then puts the task back (%s)", async controller => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  await waitingForRetry(h, client);
  await act(h, { action: "close" });
  expect(await withoutTaskStore(() => controllers[controller](h, 2))).toBeGreaterThan(0);
  expect(task("task-a").status).toBe("assigned");
  expect(lane()).toMatchObject({ state: "closed", closeTeardown: { phase: "pending" }, closeReport: { status: "pending" } });
  await controllers[controller](h);
  expect(task("task-a").status).toBe("inbox");
  expect(lane()).toMatchObject({ closeTeardown: { phase: "settled" }, closeReport: { status: "settled" } });
});

test("a lane that parked while the task store was busy puts the task back on its next scheduled passes", async () => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  client.submit = async () => { throw new CloudSubmissionNotStartedError("Codex Cloud refused the task", "cloud-limit"); };
  await passUntil(h, () => attempt()?.cloud?.phase === "failed");
  expect(await withoutTaskStore(() => scheduledPasses(h))).toBeGreaterThan(0);
  expect(lane().state).toBe("needs_decision");
  expect(task("task-a").status).toBe("assigned");
  // Two minutes, far below the recheck of a parked lane that owes nothing.
  await scheduledPasses(h, 2);
  expect(task("task-a").status).toBe("inbox");
});

test.each(controllerNames)("a skip while the task store was busy does not leave the task of a refused submission assigned (%s)", async controller => {
  const { h, client } = await cloudLane("codex-cloud", [{ id: "task-a" }]);
  const ready = await provisionBeforeDispatch(h);
  ready.runs[0]!.attempts.push({
    n: 1, state: "failed", effectiveRole: structuredClone(ready.stages[0]!.effectiveRole),
    launchId: "prior-local", conversationId: "prior-conversation", sessionId: "prior-session",
    agentPath: "/codex/prior.jsonl", paneId: null, flowId: null, startedAt: h.ports.now(), completedAt: h.ports.now(),
    input: "review", activatedBy: null, output: null, verdict: { status: "fail" }, error: "retry",
  });
  savePipelines([ready]);
  client.submit = async () => { throw new CloudSubmissionNotStartedError("Codex Cloud refused the task", "cloud-limit"); };
  await passUntil(h, () => attempt()?.cloud?.phase === "failed");
  expect(await withoutTaskStore(async () => {
    await passUntil(h, () => lane().state === "needs_decision");
    await act(h, { action: "skip-stage" });
    for (let i = 0; i < 5 && lane().state !== "completed"; i++) await controllers[controller](h, 1);
    await scheduledPasses(h, 4);
  })).toBeGreaterThan(0);
  // No cursor names the attempt now, and its task still waits.
  const queued = async () => (await selectPipelineControllerWork(Date.parse(h.ports.now()), [])).map(row => row.row_key);
  expect(lane().terminalReap?.settledAt).toBeString();
  expect(await selectControllerPipelines("stage-git-retirement")).toEqual([]);
  expect(attempt()).toMatchObject({ state: "skipped", cloud: { submissionUnresolved: false }, cloudTaskSync: { state: "started" } });
  expect(await queued()).toEqual([lane().id]);
  expect(lane()).toMatchObject({ state: "completed", cursor: null });
  expect(task("task-a").status).toBe("assigned");
  await controllers[controller](h);
  expect(task("task-a").status).toBe("inbox");
  expect(attempt().cloudTaskSync?.state).toBe("returned");
  expect(await queued()).toEqual([]);
  expect(task("task-a").cloudStarts).toBeUndefined();
});
