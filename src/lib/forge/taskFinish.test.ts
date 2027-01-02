import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { deepFreeze } from "@/lib/deepFreeze";
import type { Pipeline, PipelineMerge, PipelineState } from "@/lib/pipelines/types";
import type { MergeOnReviewSetting } from "@/lib/projects/settings";
import type { BoardTask } from "@/lib/tasks/types";

/* A pipeline that finishes its task (#2187 §5.2-§5.3) against in-memory
   pipelines and tasks: invented ids, no network. The stores resolve their
   state directory at import, so a sandbox is pinned first; only the last case
   writes one, through the real task store. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-task-finish-"));
const previousStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = sandbox;

const { finishBoardTask, laneFinishedForTasks, lanePullRequest, sweepTaskFinishes } = await import("./autoMerge");
const { laneState } = await import("@/components/kanban/cardState");
const { createTask } = await import("@/lib/tasks/commands");
const { loadTasks, mutateTasks } = await import("@/lib/tasks/store");
const { projectPipelineEvents } = await import("@/lib/lifecycle/projector");

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const T0 = Date.parse("2026-09-25T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const TASK = "task-big";
const builder = { engine: "codex", model: null, effort: null, roleId: "builder", access: "read-write", promptScaffold: null } as const;
const visual = { ...builder, roleId: "visual-critic", access: "read-only" } as const;
const passed = (stageId: string, effectiveRole: typeof builder | typeof visual): Pipeline["runs"][number] => ({
  stageId, attempts: [{ n: 1, state: "passed", effectiveRole, startedAt: iso(T0 - 2_000), completedAt: iso(T0 - 1_000),
    launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
    input: null, activatedBy: null, output: null, verdict: null, error: null }],
});

function lane(id: string, state: PipelineState, extra: Partial<Pipeline> = {}): Pipeline {
  return {
    id,
    project: "repo-fixture",
    task: `lane ${id}`,
    taskIds: [TASK],
    state,
    closedAt: state === "completed" || state === "closed" ? iso(T0 - 1_000) : null,
    hiddenAt: null,
    createdAt: iso(T0 - 3_600_000),
    lastPassedCommit: "a".repeat(40),
    stages: [],
    runs: [],
    ...extra,
  } as unknown as Pipeline;
}

const merged = (): PipelineMerge => ({ state: "merged", by: "auto-merge", prNumber: 7, repository: "acme/widgets" } as unknown as PipelineMerge);

function harness(options: { lanes: Pipeline[]; setting?: boolean; pr?: boolean; cached?: "merged" | "open"; tasks?: Record<string, BoardTask["status"]> }) {
  const pipelines = new Map(options.lanes.map((pipeline) => [pipeline.id, structuredClone(pipeline)]));
  const tasks = new Map(Object.entries(options.tasks ?? { [TASK]: "assigned" }));
  const moves: Array<{ taskId: string; pipelineId: string }> = [];
  let setting: MergeOnReviewSetting = { enabled: options.setting ?? false, changedAt: iso(T0 - 3_600_000), changedBy: "operator" };
  const ports = {
    now: () => T0,
    run: async () => { throw new Error("no gh here"); },
    write: async () => { throw new Error("no gh here"); },
    loadPipelines: () => [...pipelines.values()].map((pipeline) => deepFreeze(structuredClone(pipeline))),
    mutate: async (pipelineId: string, change: (pipeline: Pipeline) => boolean) => {
      const live = pipelines.get(pipelineId);
      if (!live) return false;
      const copy = structuredClone(live);
      if (!change(copy)) return false;
      pipelines.set(pipelineId, copy);
      return true;
    },
    setting: () => setting,
    pullRequestOf: () => (options.pr ? { repository: "acme/widgets", number: 7 } : null),
    cachedState: () => options.cached ?? null,
    finishTask: (taskId: string, pipelineId: string) => {
      const status = tasks.get(taskId);
      if (status === undefined) return "missing" as const;
      if (status === "done") return "already-done" as const;
      tasks.set(taskId, "done");
      moves.push({ taskId, pipelineId });
      return "moved" as const;
    },
  };
  return {
    ports,
    sweep: () => sweepTaskFinishes(ports),
    pipeline: (id: string) => pipelines.get(id)!,
    set: (id: string, change: (pipeline: Pipeline) => void) => change(pipelines.get(id)!),
    status: (taskId = TASK) => tasks.get(taskId),
    reopen: (taskId = TASK) => tasks.set(taskId, "assigned"),
    turnOn: () => { setting = { ...setting, enabled: true }; },
    moves,
  };
}

describe("§5.2: when a marked lane finishes its task", () => {
  test("setting off finishes a PR-free local target once while its commits remain unpublished", async () => {
    const marked = lane("local", "completed", { finishesTaskIds: [TASK], baseRef: "b".repeat(40),
      stages: [{ id: "build", kind: "run", prompt: "", next: null, effectiveRole: builder }],
      runs: [passed("build", builder)],
      delivery: { target: { repository: "repo-fixture", remote: "", branch: "refs/heads/topic" },
        disposition: "owner", publish: "disabled", active: false, ownerId: "local", epoch: 1, journal: [] } });
    const h = harness({ lanes: [marked] });
    await h.sweep();
    await h.sweep();
    expect(h.moves).toEqual([{ taskId: TASK, pipelineId: "local" }]);
    expect(h.pipeline("local").taskFinishes).toEqual([{ taskId: TASK, at: iso(T0), outcome: "moved" }]);
    expect(laneState(h.pipeline("local")).owner).toBe("waiting");
    expect(laneFinishedForTasks({ ...marked, publication: "remote-branch" }, h.ports)).toBe(false);
    h.turnOn();
    expect(laneFinishedForTasks(marked, h.ports)).toBe(false);
  });

  test("setting off: a linked PR still has to land before the task moves once", async () => {
    const h = harness({ lanes: [lane("marked", "completed", { finishesTaskIds: [TASK] })], setting: false, pr: true, cached: "open" });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    expect(h.moves).toEqual([]);
    expect(h.pipeline("marked").taskFinishes).toBeUndefined();
    h.ports.cachedState = () => "merged";
    await h.sweep();
    expect(h.status()).toBe("done");
    expect(h.moves).toEqual([{ taskId: TASK, pipelineId: "marked" }]);
    expect(h.pipeline("marked").taskFinishes).toEqual([{ taskId: TASK, at: iso(T0), outcome: "moved" }]);
    const events = projectPipelineEvents([h.pipeline("marked")]).filter((event) => event.type === "task_finished");
    expect(events).toEqual([expect.objectContaining({ key: `pipeline:marked:finished-task:${TASK}`, pipelineId: "marked", summary: `task ${TASK} moved to Done by pipeline:marked` })]);
    await h.sweep();
    expect(h.moves).toHaveLength(1);
  });

  test.each([false, true])("all manual PR links require landing with automatic merging %s", async setting => {
    const marked = lane("marked", "completed", { finishesTaskIds: [TASK], baseRef: "a".repeat(40),
      workLinks: [11, 12].map(number => ({ repository: "acme/widgets", number, kind: "pr", addedAt: iso(T0), addedBy: "operator" })) });
    expect(lanePullRequest(marked)).toBeNull();
    const h = harness({ lanes: [marked], setting, cached: "open" });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    h.set("marked", row => { row.merge = { ...merged(), prNumber: 11 }; });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    expect(h.moves).toEqual([]);
    h.ports.cachedState = () => "merged";
    await h.sweep();
    expect(h.status()).toBe("done");
    expect(h.moves).toHaveLength(1);
  });

  test.each(["git@work-alias:acme/widgets.git", ""])("setting off waits for a delivery PR with unresolved remote '%s'", async remote => {
    const marked = lane("marked", "completed", { finishesTaskIds: [TASK], baseRef: "b".repeat(40),
      delivery: { target: { repository: "repo-fixture", remote, branch: "refs/heads/topic", pr: 11 },
        disposition: "owner", publish: "disabled", active: false, ownerId: "marked", epoch: 1, journal: [] } });
    const h = harness({ lanes: [marked], setting: false, cached: "open" });
    Object.assign(h.ports, { pullRequestOf: lanePullRequest });
    expect(lanePullRequest(marked)).toBeNull();
    await h.sweep();
    expect(h.status()).toBe("assigned");
    h.set("marked", row => { row.merge = merged(); });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    h.set("marked", row => { row.delivery!.target.prRepository = "acme/widgets"; });
    await h.sweep();
    expect(h.moves).toEqual([]);
    h.ports.cachedState = () => "merged";
    await h.sweep();
    expect(h.moves).toEqual([{ taskId: TASK, pipelineId: "marked" }]);
  });

  test.each(["internal", "remote-branch", undefined] as const)("unpublished changes stay open with publication %s", async publication => {
    const marked = lane("local", "completed", { finishesTaskIds: [TASK], baseRef: "b".repeat(40), publication, publishedCommit: null });
    const h = harness({ lanes: [marked] });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    h.set("local", row => { row.publishedCommit = row.baseRef; });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    h.turnOn();
    await h.sweep();
    expect(h.moves).toHaveLength(0);
    expect(h.pipeline("local").taskFinishes).toBeUndefined();
  });

  test("a settled publication covers the accepted commit only in its delivery epoch", async () => {
    const sha = "a".repeat(40);
    const marked = lane("owner", "completed", { finishesTaskIds: [TASK], baseRef: "b".repeat(40), publishedCommit: null,
      delivery: { target: { repository: "repo-fixture", remote: "origin", branch: "refs/heads/topic" },
        disposition: "owner", publish: "disabled", active: false, ownerId: "owner", epoch: 2, journal: [],
        operation: { id: "publish", epoch: 1, sha, state: "settled", result: { ok: true, remote: "published", sha } } } });
    const h = harness({ lanes: [marked] });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    h.set("owner", row => { row.delivery!.operation!.epoch = 2; });
    await h.sweep();
    expect(h.status()).toBe("done");
  });

  test("setting off lets a PR-free lane with published changes finish", async () => {
    const h = harness({ lanes: [lane("free", "completed", { finishesTaskIds: [TASK], baseRef: "b".repeat(40), publishedCommit: "a".repeat(40) })] });
    await h.sweep();
    expect(h.status()).toBe("done");
  });

  test("setting on, no PR: a completed lane with commits keeps the task open", async () => {
    const h = harness({ lanes: [lane("marked", "completed", { finishesTaskIds: [TASK], baseRef: "b".repeat(40) })], setting: true, pr: false });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    expect(h.moves).toHaveLength(0);
    expect(h.pipeline("marked").taskFinishes).toBeUndefined();
  });

  test("setting on, no PR: a lane proved unchanged from its base finishes without a merge", async () => {
    const h = harness({ lanes: [lane("unchanged", "completed", { finishesTaskIds: [TASK], baseRef: "a".repeat(40) })], setting: true, pr: false });
    await h.sweep();
    expect(h.status()).toBe("done");
    expect(h.moves).toHaveLength(1);
  });

  test("setting on, no PR: an unresolved base cannot prove a lane unchanged", async () => {
    const h = harness({ lanes: [lane("legacy", "completed", { finishesTaskIds: [TASK], baseRef: "main" })], setting: true, pr: false });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    expect(h.moves).toHaveLength(0);
  });

  test("a recorded merge finishes the task even when the PR cache no longer resolves it", async () => {
    const h = harness({ lanes: [lane("merged", "completed", { finishesTaskIds: [TASK], merge: merged() })], setting: true, pr: false });
    await h.sweep();
    expect(h.status()).toBe("done");
  });

  test.each([true, false])("a recorded PR keeps the task open after lookup disappears with automatic merging %s", async setting => {
    const h = harness({ lanes: [lane("awaiting-merge", "completed", {
      finishesTaskIds: [TASK], baseRef: "a".repeat(40), merge: { ...merged(), state: "blocked", by: null },
    })], setting, pr: false });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    expect(h.moves).toHaveLength(0);
    h.ports.cachedState = () => "merged";
    await h.sweep();
    expect(h.status()).toBe("done");
    expect(h.moves).toHaveLength(1);
  });

  test("setting on, a PR: completed is not enough; the merge moves it, by the runner or by anyone", async () => {
    const byRunner = harness({ lanes: [lane("marked", "completed", { finishesTaskIds: [TASK] })], setting: true, pr: true, cached: "open" });
    await byRunner.sweep();
    expect(byRunner.status()).toBe("assigned");
    expect(byRunner.pipeline("marked").taskFinishes).toBeUndefined();
    byRunner.set("marked", (pipeline) => { pipeline.merge = merged(); });
    await byRunner.sweep();
    expect(byRunner.status()).toBe("done");
    expect(byRunner.moves).toHaveLength(1);

    const byAnyone = harness({ lanes: [lane("marked", "completed", { finishesTaskIds: [TASK] })], setting: true, pr: true, cached: "merged" });
    await byAnyone.sweep();
    expect(byAnyone.status()).toBe("done");
  });

  test("a blocked merge leaves the task where it is", async () => {
    const h = harness({ lanes: [lane("marked", "completed", { finishesTaskIds: [TASK], merge: { ...merged(), state: "blocked" } })], setting: true, pr: true, cached: "open" });
    await h.sweep();
    expect(h.status()).toBe("assigned");
  });

  test("needs_review, needs_decision, paused and closed never finish a task", async () => {
    for (const state of ["needs_review", "needs_decision", "paused", "closed", "running"] as const) {
      const h = harness({ lanes: [lane("marked", state, { finishesTaskIds: [TASK] })] });
      await h.sweep();
      expect(h.status()).toBe("assigned");
      expect(laneFinishedForTasks(h.pipeline("marked"), h.ports)).toBe(false);
    }
  });

  test("an unmarked lane never moves its task", async () => {
    const h = harness({ lanes: [lane("plain", "completed")] });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    expect(h.pipeline("plain").taskFinishes).toBeUndefined();
  });

  test("a task already done is only recorded, and a task the operator reopens stays open", async () => {
    const already = harness({ lanes: [lane("marked", "completed", { finishesTaskIds: [TASK] })], tasks: { [TASK]: "done" } });
    await already.sweep();
    expect(already.moves).toHaveLength(0);
    expect(already.pipeline("marked").taskFinishes).toEqual([{ taskId: TASK, at: iso(T0), outcome: "already-done" }]);

    const h = harness({ lanes: [lane("marked", "completed", { finishesTaskIds: [TASK] })] });
    await h.sweep();
    expect(h.status()).toBe("done");
    h.reopen();
    await h.sweep();
    await h.sweep();
    expect(h.status()).toBe("assigned");
    expect(h.moves).toHaveLength(1);
  });

  test("a marked id the lane does not link is ignored", async () => {
    const h = harness({ lanes: [lane("marked", "completed", { taskIds: [], finishesTaskIds: [TASK] })] });
    await h.sweep();
    expect(h.status()).toBe("assigned");
  });
});

describe("§5.3: two lanes on one task, the marked one completing while the other runs", () => {
  test.each([false, true])("a second finisher still holds the task after passing visual review with a draft (reverse %s)", async reverse => {
    const first = lane("first", "completed", { finishesTaskIds: [TASK], merge: merged() });
    const second = lane("second", "running", { finishesTaskIds: [TASK],
      stages: [{ id: "visual", kind: "run", prompt: "", next: null, effectiveRole: visual }],
      workLinks: [{ kind: "pr", repository: "acme/widgets", number: 8, addedAt: iso(T0), addedBy: "operator" }] });
    const plain = lane("plain", "completed", { merge: { ...merged(), state: "blocked", prNumber: 9 } });
    const h = harness({ setting: true, lanes: reverse ? [second, first, plain] : [first, second, plain] });
    let draft = true;
    const sweep = () => sweepTaskFinishes({ ...h.ports, pullRequestOf: lanePullRequest,
      loadTaskPeers: h.ports.loadPipelines, cachedState: (_, number) => number === 8 && !draft ? "merged" : "draft" });
    await sweep();
    expect(h.pipeline("first").taskFinishWaits?.[0]?.open).toEqual(["second"]);
    h.set("second", row => {
      row.state = "completed";
      row.runs = [passed("visual", visual)];
    });
    await sweep();
    expect(h.status()).toBe("assigned");
    expect(h.pipeline("first").taskFinishWaits?.[0]?.open).toEqual(["second"]);
    draft = false;
    await sweep();
    await sweep();
    expect(h.moves).toHaveLength(1);
    expect(h.status()).toBe("done");
    expect(h.pipeline("first").taskFinishWaits).toBeUndefined();
    expect([first, second].map(row => h.pipeline(row.id).taskFinishes?.[0]?.outcome).sort()).toEqual(["already-done", "moved"]);
  });

  const twoLanes = (): Pipeline[] => [
    lane("marked", "completed", { finishesTaskIds: [TASK] }),
    lane("other", "running"),
  ];

  test("the task stays, one open lane is recorded, and the other completing moves it on the next sweep", async () => {
    const h = harness({ lanes: twoLanes() });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    expect(h.pipeline("marked").taskFinishWaits).toEqual([{ taskId: TASK, since: iso(T0), open: ["other"] }]);
    expect(h.pipeline("marked").taskFinishes).toBeUndefined();
    /* A second pass over the same state writes nothing. */
    await h.sweep();
    expect(h.pipeline("marked").taskFinishWaits).toEqual([{ taskId: TASK, since: iso(T0), open: ["other"] }]);

    h.set("other", (pipeline) => { pipeline.state = "completed"; });
    await h.sweep();
    expect(h.status()).toBe("done");
    expect(h.moves).toEqual([{ taskId: TASK, pipelineId: "marked" }]);
    expect(h.pipeline("marked").taskFinishWaits).toBeUndefined();
    expect(h.pipeline("marked").taskFinishes).toEqual([{ taskId: TASK, at: iso(T0), outcome: "moved" }]);
  });

  test("and, separately, when the other lane is closed", async () => {
    const h = harness({ lanes: twoLanes() });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    h.set("other", (pipeline) => { pipeline.state = "closed"; });
    await h.sweep();
    expect(h.status()).toBe("done");
    expect(h.pipeline("marked").taskFinishWaits).toBeUndefined();
  });

  test("every open state holds the move, and a lane linked while the task waits counts too", async () => {
    for (const state of ["provisioning", "paused", "needs_review", "needs_decision"] as const) {
      const h = harness({ lanes: [lane("marked", "completed", { finishesTaskIds: [TASK] }), lane("other", state)] });
      await h.sweep();
      expect(h.status()).toBe("assigned");
    }
    const h = harness({ lanes: [...twoLanes(), lane("late", "draft", { taskIds: [] })] });
    await h.sweep();
    h.set("other", (pipeline) => { pipeline.state = "completed"; });
    h.set("late", (pipeline) => { pipeline.taskIds = [TASK]; pipeline.state = "running"; });
    await h.sweep();
    expect(h.status()).toBe("assigned");
    expect(h.pipeline("marked").taskFinishWaits).toEqual([{ taskId: TASK, since: iso(T0), open: ["late"] }]);
  });

  test("a draft linked to the task doesn't hold it", async () => {
    const h = harness({ lanes: [lane("marked", "completed", { finishesTaskIds: [TASK] }), lane("plan", "draft")] });
    await h.sweep();
    expect(h.status()).toBe("done");
  });

  test("unmarking a waiting lane drops its wait", async () => {
    const h = harness({ lanes: twoLanes() });
    await h.sweep();
    h.set("marked", (pipeline) => { delete pipeline.finishesTaskIds; });
    await h.sweep();
    expect(h.pipeline("marked").taskFinishWaits).toBeUndefined();
    h.set("other", (pipeline) => { pipeline.state = "completed"; });
    await h.sweep();
    expect(h.status()).toBe("assigned");
  });
});

describe("the production move", () => {
  test("moves the task in its own store and reports a task already there or gone", () => {
    const created = mutateTasks((tasks) => {
      const outcome = createTask(tasks, { project: "repo-fixture", text: "Ship the big thing", placement: "unplaced" });
      if (!outcome.ok) throw new Error(outcome.error);
      return { tasks: outcome.tasks, result: outcome.task };
    });
    expect(finishBoardTask(created.id)).toBe("moved");
    expect(loadTasks().find((task) => task.id === created.id)?.status).toBe("done");
    expect(finishBoardTask(created.id)).toBe("already-done");
    expect(finishBoardTask("no-such-task")).toBe("missing");
  });
});
