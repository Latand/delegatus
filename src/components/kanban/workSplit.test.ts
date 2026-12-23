import { expect, test } from "bun:test";

import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { translate, type TFunction } from "@/lib/i18n";
import { buildPhoneKanban } from "@/components/mobile/phoneKanbanModel";
import type { SchemeLayout } from "@/components/scheme/layout";
import { buildTaskBands } from "@/components/scheme/taskBands";
import { projectTaskWorkflows } from "@/components/tasks/taskWorkflowModel";

import { buildKanbanModel, createKanbanModel, timelineGroup } from "./kanbanModel";
import { cloudStageRunning } from "./stageIdentity";
import { workFigures, workSplit, workTitle } from "./workSplit";

/* The one count behind every «local» and «cloud» figure: invented tasks,
   transcripts and lanes, through the board's own model. */

const NOW = 1_800_000_000;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

function file(index: number, extra: Partial<FileEntry> = {}): FileEntry {
  return {
    path: `/fixture/conversation-${index}.jsonl`, conversationId: `conversation_fixture_${index}`, title: `Conversation ${index}`,
    project: "fixture", root: "claude-projects", kind: "session", fmt: "claude", engine: "claude", mtime: NOW - 600, size: 100,
    activity: "idle", proc: null, pid: null, parent: null, model: null, pendingQuestion: null, waitingInput: null, name: `conversation-${index}`,
    ...extra,
  } as FileEntry;
}

const working = (index: number) => file(index, { activity: "live", lastTurn: { startedAt: (NOW - 120) * 1000, endedAt: null } } as Partial<FileEntry>);

function task(id: string, status: TaskStatus, files: readonly FileEntry[] = []): BoardTask {
  return {
    id, project: "fixture", text: `Task ${id}`, status, placement: "unplaced",
    assignments: files.map((entry) => ({ path: entry.path, conversationId: entry.conversationId, panePid: null, state: "delivered", error: null, at: "2026-09-14T10:00:00.000Z" })),
    createdAt: "2026-09-14T10:00:00.000Z", updatedAt: "2026-09-14T10:00:00.000Z",
  } as unknown as BoardTask;
}

type Cloud = Record<string, unknown>;

/* A running lane whose build stage was sent to the cloud. */
function cloudLane(taskId: string, cloud: Cloud = {}, attempt: Cloud = {}, lane: Cloud = {}, runtime = "claude-cloud"): Pipeline {
  return {
    id: `lane-${taskId}`, task: `Lane ${taskId}`, project: "fixture", state: "running", taskIds: [taskId],
    cursor: { stageId: "build", state: "running", input: null, activatedBy: null },
    stages: [{ id: "build", kind: "run", prompt: "", next: null, effectiveRole: {}, runtime }],
    runs: [{ stageId: "build", attempts: [{
      n: 1, state: "running", activatedBy: null, conversationId: null, agentPath: null, launchId: null, sessionId: null, paneId: null, flowId: null,
      effectiveRole: {}, output: null, verdict: null, error: null, startedAt: iso(NOW - 300), completedAt: null,
      definition: { runtime }, executionRuntime: "cloud",
      cloud: { phase: "polling", taskId: "task_fixture", taskUrl: "https://example.com/task_fixture", ...cloud },
      ...attempt,
    }] }],
    createdAt: iso(NOW - 3600),
    ...lane,
  } as unknown as Pipeline;
}

const fellBack = (taskId: string) => cloudLane(taskId,
  { phase: "failed", taskId: null, taskUrl: null, fallback: { at: iso(NOW - 200), reason: "no environment" } },
  { executionRuntime: "cloud-then-local" });

function board(tasks: readonly BoardTask[], files: readonly FileEntry[], pipelines: Pipeline[] = []) {
  const projection = projectTaskWorkflows([...tasks], pipelines, [], [...files]);
  const nodes = files.map((entry, index) => ({ file: entry, x: index * 648, y: 100, w: 600, h: 680, isRoot: true, tasks: [], under: [], lineageOrderKey: String(index).padStart(5, "0") }));
  const layout = { nodes, groups: [], stacks: [], decks: [], drafts: [], slots: [], regionTasks: [], edges: [], links: [], loops: [],
    byPath: new Map(nodes.map((node) => [node.file.path, node])), width: files.length * 648, height: 880 } as unknown as SchemeLayout;
  const bands = buildTaskBands(layout, { tasks, projection, untitled: "Untitled task", deferDoneVisibility: true });
  return buildKanbanModel({ bands, tasks, pipelines, projection, files, now: NOW });
}

const assigned = (result: ReturnType<typeof board>) => result.columns.assigned;
const cardOf = (result: ReturnType<typeof board>, id: string) => assigned(result).cards.find((card) => card.task!.id === id)!;

test("local only: a card with a working agent counts on this machine", () => {
  const busy = working(1);
  const result = board([task("local", "assigned", [busy])], [busy]);
  expect(assigned(result).work).toEqual({ local: 1, cloud: 0, both: 0 });
  expect(result.totals.work).toEqual({ local: 1, cloud: 0, both: 0 });
});

test("it counts cards, not agents: two agents on one card are one local card", () => {
  const files = [working(1), working(2)];
  const result = board([task("pair", "assigned", files)], files);
  expect(cardOf(result, "pair").working).toBe(2);
  expect(assigned(result).work).toEqual({ local: 1, cloud: 0, both: 0 });
});

test.each(["claude-cloud", "codex-cloud"])("cloud only: a stage running in %s counts in the cloud", (runtime) => {
  const result = board([task("cloud", "assigned")], [], [cloudLane("cloud", {}, {}, {}, runtime)]);
  expect(cardOf(result, "cloud").working).toBe(0);
  expect(assigned(result).work).toEqual({ local: 0, cloud: 1, both: 0 });
  expect(result.totals.work).toEqual({ local: 0, cloud: 1, both: 0 });
  expect(timelineGroup(cardOf(result, "cloud"), NOW * 1000)).toBe("working");
});

test("a task being sent to the cloud counts there", () => {
  expect(cloudStageRunning(cloudLane("sending", { phase: "submitting", taskId: null, taskUrl: null }))).toBe(true);
});

test("both: a card with a local agent and a cloud stage counts once in each figure", () => {
  const busy = working(1);
  const result = board([task("both", "assigned", [busy]), task("local", "assigned", [working(2)]), task("cloud", "assigned")],
    [busy, working(2)], [cloudLane("both"), cloudLane("cloud")]);
  expect(assigned(result).cards).toHaveLength(3);
  expect(assigned(result).work).toEqual({ local: 2, cloud: 2, both: 1 });
});

test("a stage that fell back to this machine is local work, never cloud work", () => {
  const busy = working(1);
  const result = board([task("moved", "assigned", [busy])], [busy], [fellBack("moved")]);
  expect(assigned(result).work).toEqual({ local: 1, cloud: 0, both: 0 });
  /* And before its local agent runs, it works in neither place. */
  expect(assigned(board([task("moved", "assigned")], [], [fellBack("moved")])).work).toEqual({ local: 0, cloud: 0, both: 0 });
});

const WAITING: Array<[string, Pipeline]> = [
  ["a task not yet sent", cloudLane("wait", { phase: "reserved", taskId: null, taskUrl: null })],
  ["a submission of unknown outcome under recovery", cloudLane("wait", { phase: "submitting", taskId: null, submissionRecovery: { state: "running", deadlineAt: iso(NOW) } })],
  ["a finished turn whose changes are still being saved", cloudLane("wait", { save: { failures: 1, nextAt: iso(NOW + 60), completed: true } })],
  ["a diff the controller stopped watching", cloudLane("wait", { save: { failures: 5, nextAt: iso(NOW), ended: "container gone" } })],
  ["a completed task being collected", cloudLane("wait", { phase: "completed" })],
  ["a failed task", cloudLane("wait", { phase: "failed" })],
  ["a paused lane", cloudLane("wait", {}, {}, { state: "paused", pausedState: "running" })],
  ["a lane waiting on the operator", cloudLane("wait", {}, { state: "needs_decision" }, { state: "needs_decision" })],
  ["a settled attempt", cloudLane("wait", {}, { state: "passed" })],
  ["a lane that moved past the cloud stage", cloudLane("wait", {}, {}, { cursor: { stageId: "review", state: "pending", input: null, activatedBy: null } })],
];

test.each(WAITING)("a waiting card is not cloud work: %s", (_name, lane) => {
  expect(cloudStageRunning(lane)).toBe(false);
  expect(assigned(board([task("wait", "assigned")], [], [lane])).work).toEqual({ local: 0, cloud: 0, both: 0 });
});

test("polling Codex with a saved patch and terminal observation contributes no cloud card", () => {
  const patch = { digest: "a".repeat(64), tree: "b".repeat(40) };
  const counted = (["completed", "failed", "pending"] as const).map((state) => {
    const lane = cloudLane("observed", { patch, observed: { state, at: iso(NOW - 10) } }, {}, {}, "codex-cloud");
    return assigned(board([task("observed", "assigned")], [], [lane])).work.cloud;
  });
  expect(counted).toEqual([0, 0, 1]);
});

test("Claude submission counts during dispatch, drops before recovery admission and returns on receipt", () => {
  /* The three records the engine writes: before it sends, after a send that
     failed without a receipt, and once the receipt is held. */
  const sending = { phase: "submitting", taskId: null, taskUrl: null, submissionUnresolved: true };
  const counted = [
    cloudLane("sent", sending),
    cloudLane("sent", { ...sending, failures: 1, error: "Claude Cloud run outcome is unknown" }),
    cloudLane("sent", { submissionUnresolved: false }),
  ].map((lane) => assigned(board([task("sent", "assigned")], [], [lane])).work.cloud);
  expect(counted).toEqual([1, 0, 1]);
});

test("the phone's columns and an incremental rebuild read the same figures", () => {
  const busy = working(1), loose = working(2);
  const tasks = [task("local", "assigned", [busy]), task("cloud", "assigned")];
  const lane = cloudLane("cloud");
  const result = board(tasks, [busy, loose], [lane]);
  /* Inbox draws the Not on a task cards, so its figures count them. */
  expect(result.columns.inbox.work).toEqual({ local: 1, cloud: 0, both: 0 });
  expect(result.totals.work).toEqual({ local: 2, cloud: 1, both: 0 });
  const phone = buildPhoneKanban({ model: result, now: NOW });
  expect(phone.columns.assigned.work).toEqual(assigned(result).work);
  expect(phone.columns.inbox.work).toEqual(result.columns.inbox.work);

  const build = createKanbanModel();
  const input = (pipelines: Pipeline[]) => {
    const projection = projectTaskWorkflows([...tasks], pipelines, [], [busy]);
    const bands = buildTaskBands({ nodes: [], groups: [], stacks: [], decks: [], drafts: [], slots: [], regionTasks: [], edges: [], links: [], loops: [], byPath: new Map(), width: 0, height: 0 } as unknown as SchemeLayout,
      { tasks, projection, untitled: "Untitled task", deferDoneVisibility: true });
    return { bands, tasks, pipelines, projection, files: [busy], now: NOW };
  };
  expect(build(input([lane])).columns.assigned.work.cloud).toBe(1);
  expect(build(input([cloudLane("cloud", { phase: "completed" })])).columns.assigned.work.cloud).toBe(0);
});

const t = (lang: "en" | "uk") => ((key: string, params?: Record<string, string | number>) => translate(lang, key as never, params)) as TFunction;

test("figures leave a zero out and name the cards counted twice in the hover text", () => {
  expect(workFigures(t("en"), workSplit([]))).toEqual([]);
  expect(workTitle(t("en"), workSplit([]))).toBe("");
  expect(workFigures(t("en"), workSplit([{ working: 0, cloud: true }]))).toEqual([{ place: "cloud", count: 1, label: "1 cloud", title: "1 card works in the cloud" }]);
  const figures = workFigures(t("en"), workSplit([{ working: 3, cloud: true }, { working: 1, cloud: false }]));
  expect(figures.map((figure) => figure.label)).toEqual(["2 local", "1 cloud"]);
  expect(figures.every((figure) => figure.title.endsWith("1 card works in both places and is counted in each figure"))).toBe(true);
});

test("Ukrainian counts decline", () => {
  const of = (count: number) => workFigures(t("uk"), { local: count, cloud: count, both: 0 }).map((figure) => figure.title);
  expect(of(1)).toEqual(["1 картка працює на цьому комп’ютері", "1 картка працює в хмарі"]);
  expect(of(3)).toEqual(["3 картки працюють на цьому комп’ютері", "3 картки працюють у хмарі"]);
  expect(of(11)).toEqual(["11 карток працюють на цьому комп’ютері", "11 карток працюють у хмарі"]);
  expect(of(21)).toEqual(["21 картка працює на цьому комп’ютері", "21 картка працює в хмарі"]);
  expect(workFigures(t("uk"), { local: 4, cloud: 11, both: 0 }).map((figure) => figure.label)).toEqual(["4 локально", "11 у хмарі"]);
});
