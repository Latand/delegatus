import { beforeEach, expect, test } from "bun:test";

import { needsYouEvidence } from "@/lib/attention/needsYouProjection";
import { seatTickFormPage } from "@/lib/monitor/seatTickForms";
import { taskIsOverdue } from "@/lib/monitor/seatTickReminders";
import { withPrototypeReviewSummaries } from "@/lib/prototypeReview/read";
import { prototypeReviewNotices } from "@/lib/prototypeReview/model";
import { dismissUnstartedLaunch, patchTask } from "./commands";
import { withTaskCompletion } from "./completion";
import { planGhostSettlement } from "./ghostSettlement";
import { operatorDecisionPending, pendingOperatorRound } from "./pendingDecision";
import { operatorRound, waitingTask } from "./pendingDecision.fixture";
import { launchWriteCapable, pendingDecisionExecutionError, stageWriteCapable } from "./pendingDecisionExecution";
import { loadTasks, mutateTasks, overdueTasks, saveTasks } from "./store";

const NOW = "2026-12-20T10:00:00.000Z";
const ROUND = operatorRound().id;
const agent = { actor: "agent" as const, conversationId: "conversation_seat" };
const person = { actor: "operator" as const, decisionAuthority: "operator" as const };
const member = { actor: "operator" as const, decisionAuthority: "member" as const };

beforeEach(() => { saveTasks([]); });

test("only the newest undecided operator-only round waits, and the wait survives storage", () => {
  const task = waitingTask();
  saveTasks([task]);
  expect(pendingOperatorRound(loadTasks()[0])?.id).toBe(ROUND);
  expect(operatorDecisionPending({ prototypeReviews: [operatorRound("a", { operatorOnly: undefined })] })).toBe(false);
  expect(operatorDecisionPending({ prototypeReviews: [operatorRound(), operatorRound("b", { operatorOnly: undefined })] })).toBe(false);
  expect(operatorDecisionPending({ prototypeReviews: [operatorRound("a", { release: { at: NOW, cause: "operator-urgency" } })] })).toBe(false);
  expect(operatorDecisionPending({})).toBe(false);
});

test.each([
  ["closes the task", { status: "done" }, "status"],
  ["moves it out of Waiting", { status: "inbox" }, "status"],
  ["starts it", { status: "assigned" }, "status"],
  ["clears the hold", { hold: null }, "hold"],
  ["replaces the hold", { hold: { kind: "external", note: "after the release" } }, "hold"],
  ["renames what the hold waits for", { hold: { kind: "operator", note: "something else" } }, "hold"],
] as const)("an agent write that %s is refused with the code and changes nothing", (_name, input, field) => {
  const tasks = [waitingTask()];
  const before = JSON.stringify(tasks);
  const refused = patchTask(tasks, "task-waiting", input as never, NOW, agent);
  expect(refused).toMatchObject({ ok: false, status: 409, code: "OPERATOR_DECISION_PENDING", field });
  expect(JSON.stringify(tasks)).toBe(before);
});

test("an agent's High is a priority and nothing else; its notes, text and dates stay writable", () => {
  let tasks = [waitingTask()];
  for (const input of [{ priority: "high" }, { note: "Reading the code" }, { details: "Plan" }, { text: "Calmer export screen v2" }, { dueAt: "2027-01-10T10:00:00.000Z" }, { progress: 40 },
    { hold: { kind: "operator", ref: ROUND, note: "still these questions" } }]) {
    const written = patchTask(tasks, "task-waiting", input as never, NOW, agent);
    if (!written.ok) throw new Error(`${JSON.stringify(input)}: ${written.error}`);
    tasks = written.tasks;
    expect(operatorDecisionPending(tasks[0])).toBe(true);
    expect(tasks[0]!.hold).toMatchObject({ kind: "operator", ref: ROUND });
  }
  expect(tasks[0]!.priority).toBe("high");
});

test("the operator's High ends the wait, removes the hold that named the form and moves the card on", () => {
  for (const priority of [undefined, "high"] as const) {
    const written = patchTask([waitingTask(priority ? { priority } : {})], "task-waiting", { priority: "high" }, NOW, person);
    if (!written.ok) throw new Error(written.error);
    expect(written.task.prototypeReviews![0]!.release).toEqual({ at: NOW, cause: "operator-urgency" });
    expect(written.task).toMatchObject({ priority: "high", status: "inbox", updatedAt: NOW });
    expect(written.task.hold).toBeUndefined();
    /* Lowering it again, or saving and reading it back, never re-arms the wait. */
    const normal = patchTask(written.tasks, "task-waiting", { priority: "normal" }, NOW, person);
    if (!normal.ok) throw new Error(normal.error);
    saveTasks(normal.tasks);
    expect(operatorDecisionPending(loadTasks()[0])).toBe(false);
    expect(patchTask(loadTasks(), "task-waiting", { status: "done" }, NOW, agent).ok).toBe(true);
  }
});

test("High removes the hold left on a form that was replaced, also when the history no longer keeps it", () => {
  const replaced = operatorRound("a"), waiting = operatorRound("b");
  const evicted = [{ id: replaced.id, project: "project-a", createdAt: replaced.createdAt }];
  for (const forms of [{ prototypeReviews: [replaced, waiting] }, { prototypeReviews: [waiting], prototypeReviewEvictions: evicted }]) {
    saveTasks([waitingTask(forms)]);
    const written = patchTask(loadTasks(), "task-waiting", { priority: "high" }, NOW, person);
    if (!written.ok) throw new Error(written.error);
    expect(written.task.hold).toBeUndefined();
    expect(written.task.status).toBe("inbox");
    expect(written.task.prototypeReviews!.at(-1)!.release?.cause).toBe("operator-urgency");
  }
});

test("while the second form waits, an agent cannot drop the hold left on the first; it may name the second", () => {
  const second = operatorRound("b");
  const tasks = [waitingTask({ prototypeReviews: [operatorRound("a"), second] })];
  for (const input of [{ status: "inbox" }, { hold: null }]) expect(patchTask(tasks, "task-waiting", input as never, NOW, agent)).toMatchObject({ ok: false, code: "OPERATOR_DECISION_PENDING" });
  const moved = patchTask(tasks, "task-waiting", { hold: { kind: "operator", ref: second.id, note: "answer the new question" } }, NOW, agent);
  if (!moved.ok) throw new Error(moved.error);
  expect(moved.task).toMatchObject({ status: "blocked", hold: { ref: second.id } });
});

test("High keeps a hold that waits for something else", () => {
  for (const hold of [{ kind: "external" as const, note: "after the release" }, { kind: "operator" as const, ref: operatorRound("c").id, note: "another task's form" }]) {
    const written = patchTask([waitingTask({ hold: { ...hold, by: "operator", since: NOW } })], "task-waiting", { priority: "high" }, NOW, person);
    if (!written.ok) throw new Error(written.error);
    expect(operatorDecisionPending(written.task)).toBe(false);
    expect(written.task).toMatchObject({ status: "blocked", hold });
  }
});

test("another member's High does not end the wait; closing the task withdraws the question", () => {
  const high = patchTask([waitingTask()], "task-waiting", { priority: "high" }, NOW, member);
  if (!high.ok) throw new Error(high.error);
  expect(high.task.priority).toBe("high");
  expect(operatorDecisionPending(high.task)).toBe(true);
  const closed = patchTask(high.tasks, "task-waiting", { status: "done" }, NOW, member);
  if (!closed.ok) throw new Error(closed.error);
  expect(closed.task).toMatchObject({ status: "done", doneAt: NOW });
  expect(closed.task.prototypeReviews![0]!.release).toEqual({ at: NOW, cause: "operator-withdrawal" });
});

test("no writer that skips the task command can store the task as done", () => {
  const task = waitingTask();
  expect(() => withTaskCompletion({ ...task, status: "done" }, task)).toThrow("OPERATOR_DECISION_PENDING");
  saveTasks([task]);
  expect(() => mutateTasks(tasks => ({ tasks: tasks.map(row => ({ ...row, status: "done" as const })), result: null }))).toThrow("OPERATOR_DECISION_PENDING");
  expect(loadTasks()[0]).toMatchObject({ status: "blocked" });
  expect(operatorDecisionPending(loadTasks()[0])).toBe(true);
});

test("the sweeps that settle unnamed cards leave a waiting one open", () => {
  const origin = { kind: "launch" as const, key: "attempt-1", refinement: "pending" as const };
  const task = waitingTask({ hold: undefined, status: "inbox", origin, assignments: [{ launchId: "launch-1", path: null, panePid: null, state: "spawning", error: null, at: "2026-12-01T09:00:00.000Z" }] as never });
  const plan = planGhostSettlement({ tasks: [task], pipelineTaskIds: new Set(), seatIdentities: new Set(), transcriptOf: () => ({ mtimeMs: null }), nowMs: Date.parse(NOW), idleMs: 1 });
  expect(plan.decisions).toMatchObject([{ settle: false, reason: "pending-decision" }]);
  const dismissed = dismissUnstartedLaunch([task], task.id, { launchId: "launch-1" }, NOW);
  if (!dismissed.ok) throw new Error(dismissed.error);
  expect(dismissed.task).toMatchObject({ status: "inbox", assignments: [{ state: "failed" }] });
});

test("a waiting task is not overdue in either reader, and is again once the person answered", () => {
  const task = waitingTask({ dueAt: "2026-12-05T10:00:00.000Z", dueTz: "UTC" });
  saveTasks([task]);
  expect(overdueTasks("project-a", Date.parse(NOW))).toEqual([]);
  expect(taskIsOverdue({ ...task, title: task.text, owned: false, decisionPending: true }, Date.parse(NOW))).toBe(false);
  saveTasks([waitingTask({ dueAt: task.dueAt, dueTz: task.dueTz, prototypeReviews: [operatorRound("a", { release: { at: NOW, cause: "decision" } })] })]);
  expect(overdueTasks("project-a", Date.parse(NOW)).map(row => row.id)).toEqual(["task-waiting"]);
  expect(taskIsOverdue({ ...task, title: task.text, owned: false }, Date.parse(NOW))).toBe(true);
});

test("the open-forms page tells a later seat that the form is the operator's, even when its lane moved on", () => {
  const page = (task: ReturnType<typeof waitingTask>) => {
    const [notice] = prototypeReviewNotices(withPrototypeReviewSummaries([task]));
    const lane = { id: "lane-1", state: "completed", stages: [], runs: [], taskIds: [] } as never;
    const evidence = needsYouEvidence({ kind: "prototype", id: notice!.id, notice: notice! } as never, { tasks: [task], pipelines: [lane], dismissals: [], reports: null, admissions: [], unavailable: [] } as never);
    const row = { id: notice!.id, kind: "prototype", title: notice!.title, since: notice!.createdAt, subject: { reviewId: notice!.reviewId }, evidence, stale: evidence.some(fact => fact.stale), taskId: task.id };
    return seatTickFormPage({ now: Date.parse(NOW), state: {}, decisionForms: { count: 1, rows: [row] } } as never)!.rows[0]!.line;
  };
  const source = { conversationId: "conversation_seat", pipelineId: "lane-1", stageId: "ask" };
  expect(page(waitingTask({ prototypeReviews: [operatorRound("a", { source })] }))).toContain("operator only");
  const ordinary = page(waitingTask({ prototypeReviews: [operatorRound("a", { source, operatorOnly: undefined })] }));
  expect(ordinary).not.toContain("operator only");
  expect(ordinary).toContain("STALE");
});

test("write-capable work is refused on the waiting task and nothing else is", () => {
  const stage = (access: "read-only" | "read-write", outputs?: string[]) => ({ effectiveRole: { access }, ...(outputs ? { outputs } : {}) }) as never;
  expect(stageWriteCapable(stage("read-write"))).toBe(true);
  expect(stageWriteCapable(stage("read-only", ["docs/design.md"]))).toBe(true);
  expect(stageWriteCapable(stage("read-only"))).toBe(false);
  expect(launchWriteCapable({ role: "builder" })).toBe(true);
  expect(launchWriteCapable({ role: null })).toBe(true);
  expect(launchWriteCapable({ role: "reviewer" })).toBe(false);
  expect(launchWriteCapable({ role: "builder", readOnly: true })).toBe(false);
  saveTasks([waitingTask(), waitingTask({ id: "task-free", hold: undefined, status: "inbox", prototypeReviews: undefined })]);
  expect(pendingDecisionExecutionError(["task-free", "task-waiting"], true)).toContain("OPERATOR_DECISION_PENDING");
  expect(pendingDecisionExecutionError(["task-free", "task-waiting"], false)).toBeNull();
  expect(pendingDecisionExecutionError(["task-free", "missing"], true)).toBeNull();
  expect(pendingDecisionExecutionError([], true)).toBeNull();
});
