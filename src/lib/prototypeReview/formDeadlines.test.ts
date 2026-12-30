import { afterEach, beforeAll, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import * as dismissals from "@/lib/attention/dismissals";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { initializeStateCollectionsAsync } from "@/lib/state/sqliteStateStore";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { setFormDeadlineBinding } from "@/lib/mcp/formDeadlineTool";
import { McpToolRefusal } from "@/lib/mcp/server";
import { leaveSeatLessons, roleMemoryCollection } from "@/lib/memory/roleStore";
import { APP_CONNECT_QUESTION } from "@/lib/forge/appConnectForm";
import { issueReportApprovalForm, ISSUE_REPORT_QUESTION_ID } from "@/lib/issueReports/approvalForm";
import { GET as decisionLogGET } from "@/app/api/legatus/decisions/route";
import { POST as minePOST } from "@/app/api/legatus/decisions/[id]/mine/route";
import { amendRevisions, cloneLegatusAnswers, clonedReview, count, resetDecisionTables } from "@/lib/decisions/decisions.fixture";
import { legatusLogCutoff, legatusLogPage } from "@/lib/decisions/legatusLog";
import { decisionsPOST } from "./http";
import { prototypeWorld, type PrototypeWorld } from "./world";
import { decidePrototype, prototypeDelivery } from "./decision";
import { deliverPrototypeDecision, resetPrototypeDeliveryWorkerForTests, settlePrototypeDeliveriesForTests } from "./deliveryWorker";
import { decisionLock, findPrototypeRound, publishPrototype } from "./store";
import { clearSeatRoundsForTests } from "./seatRounds";
import { prototypeReviewNotices, prototypeReviewReplica, seatRoundNotice } from "./model";
import { isPrototypeReplica } from "./replica";
import { questions } from "./questionnaire.fixture";
import { clearFormDeadlinesForTests, expiredFormDeadlines, FORM_DEADLINE_DUE_SQL, FORM_DEADLINE_EXTEND_MS, formTimerEligibility, operatorFormDeadline, readFormDeadline,
  seedFormDeadlinesForTests, setFormDeadline, type FormDeadline } from "./formDeadlines";
import { PrototypeError } from "./input";
import { FORM_DEADLINE_IDLE_POLL_MS, fireFormDeadline, resetFormDeadlineClockForTests, runFormDeadlineClock, startFormDeadlineClock, type FormDeadlineClockPorts } from "./formDeadlineClock";
import { operatorDecisions, operatorDecisionsAcross, withNoticeTimers } from "./read";
import type { OperatorDecisionsRead, PrototypeDecision, PrototypeQuestion, PrototypeReviewNotice, PrototypeReviewRound } from "./types";

/* docs/design/legatus/build-plan.md, slice 5: the answer timer and the
   Legatus decision log. Every clock here is a fake: the timer port records
   what the clock armed, and Date is frozen with setSystemTime. */

const AT = "2026-12-01T10:00:00.000Z";
const NOW = Date.parse(AT);
const MINUTE = 60_000;
const LEGATUS = "conversation_legatus_timer";
const SEAT = "conversation_seat_timer";
const PROJECT = "project-timer";
const SEATLESS = "project-timer-seatless";
const STATE = () => process.env.LLV_STATE_DIR!;
let legatusProject = "";

function designate(project: string, conversationId: string) {
  const clientRequestId = `designate-${conversationId}`;
  beginOrchestratorSeatIntent({ project, conversationId, clientRequestId, mandate: "Answer forms", mode: "existing", now: AT });
  const result = completeOrchestratorSeatIntent({ project, conversationId, clientRequestId, path: null, now: AT });
  if (result.kind !== "activated") throw new Error("fixture seat could not be designated");
}
function installSwitch(enabled: boolean | null) {
  const file = path.join(STATE(), "operator-settings.json");
  if (enabled === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, legatus: { enabled, changedAt: AT, changedBy: { kind: "operator" } } }));
}

beforeAll(async () => {
  setSystemTime(new Date(AT));
  await initializeStateCollectionsAsync(path.join(STATE(), "state.sqlite"), []);
  legatusProject = ensureLegatusProject();
  designate(legatusProject, LEGATUS);
  designate(PROJECT, SEAT);
});
let send: ReturnType<typeof spyOn<typeof prototypeDelivery, "send">>;
const sent: PrototypeDecision[] = [];
beforeEach(async () => {
  setSystemTime(new Date(AT));
  await resetFormDeadlineClockForTests();
  await resetPrototypeDeliveryWorkerForTests();
  saveTasks([]);
  clearSeatRoundsForTests();
  clearFormDeadlinesForTests();
  const db = new Database(path.join(STATE(), "state.sqlite"));
  try { resetDecisionTables(db); } finally { db.close(); }
  installSwitch(true);
  sent.length = 0;
  send = spyOn(prototypeDelivery, "send").mockImplementation(async decision => { sent.push(structuredClone(decision)); return { state: "sent" }; });
});
afterEach(async () => {
  await resetFormDeadlineClockForTests();
  await settlePrototypeDeliveriesForTests();
  send.mockRestore();
  setSystemTime();
});

const seatForm = (key: string, project = PROJECT, qs: PrototypeQuestion[] = questions) =>
  publishPrototype({ clientRequestId: key, title: key, questions: qs }, null, { conversationId: SEAT }, project);
function boardTask(id: string, extra: Partial<BoardTask> = {}): BoardTask {
  return { id, project: PROJECT, text: `Task ${id}`, status: "inbox", placement: "unplaced", assignments: [], createdAt: AT, updatedAt: AT, ...extra } as BoardTask;
}
async function taskForm(id: string, key: string, extra: Partial<BoardTask> = {}) {
  saveTasks([...loadTasks().filter(task => task.id !== id), boardTask(id, extra)]);
  return publishPrototype({ clientRequestId: key, title: key, questions }, id, { conversationId: SEAT });
}
const legatus = setFormDeadlineBinding(() => ({ kind: "worker", conversationId: LEGATUS, role: "legatus" }));
const ordinarySeat = setFormDeadlineBinding(() => ({ kind: "worker", conversationId: SEAT, role: null }));
const unidentified = setFormDeadlineBinding(() => ({ kind: "unidentified" }));
const deadlineIn = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();
const setDeadline = (reviewId: string, minutes: number, caller = legatus) =>
  caller({ clientRequestId: `set-${reviewId}-${minutes}`, reviewId, at: deadlineIn(minutes), basis: "The seat plans its next wake around this answer." });
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  if (!(error instanceof McpToolRefusal)) throw new Error(`expected a refusal, got ${String(error)}`);
  return { message: error.message, ...error.details };
}
function operatorPOST(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return decisionsPOST(new NextRequest("http://localhost/api/projects/decisions", { method: "POST", body: JSON.stringify(body),
    headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost", "sec-fetch-site": "same-origin", ...headers } }));
}
function operatorGET(url: string, method = "GET", headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost${url}`, { method, headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost", "sec-fetch-site": "same-origin", ...headers } });
}

interface FakeTimer { fire: () => void; ms: number; cleared: boolean }
/** The project's seat as the decision path resolves it; the seatless project has none. */
const world: PrototypeWorld = { ...prototypeWorld, orchestrator: project => project === PROJECT ? SEAT : null };
function fakeClock() {
  let now = NOW;
  const timers: FakeTimer[] = [];
  const delivered: string[] = [];
  const ports: FormDeadlineClockPorts = {
    now: () => now,
    setTimer: (fire, ms) => { const timer = { fire, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimer: handle => { (handle as FakeTimer).cleared = true; },
    deliver: async (taskId, reviewId) => { delivered.push(reviewId); await deliverPrototypeDecision(taskId, reviewId, { delivery: prototypeDelivery, world, now: () => now }); },
    ownsTraffic: () => true,
    world,
  };
  return {
    ports, timers, delivered,
    armed: () => timers.filter(timer => !timer.cleared).at(-1),
    advance(ms: number) { now += ms; setSystemTime(new Date(now)); },
    /** What the armed timer does when it elapses: run the pass and wait for it. */
    async elapse() {
      const timer = timers.filter(entry => !entry.cleared).at(-1)!;
      timer.cleared = true;
      timer.fire();
      return runFormDeadlineClock();
    },
  };
}

test("only a form Legatus can settle with recommendations alone qualifies for a timer", async () => {
  const round = (over: Partial<PrototypeReviewRound> = {}): PrototypeReviewRound => ({ id: `pr_${"a".repeat(32)}`, title: "Deploy", taskId: null, project: PROJECT,
    createdAt: AT, source: { conversationId: SEAT }, publicationKey: "key", inputDigest: "digest", variants: [],
    questions: [{ id: "deploy", text: "Deploy now?", options: [{ label: "Now", recommended: true }, { label: "Tonight" }] }], ...over });
  const on = { switchOn: true, legatus: true };
  const visible = () => false;
  const check = (over: Partial<PrototypeReviewRound>, task: BoardTask | null = null, environment = on, hidden = visible) =>
    formTimerEligibility(round(over), task, environment, hidden);
  expect(check({})).toEqual({ ok: true });
  const question = { id: "deploy", text: "Deploy now?" };
  expect(check({ variants: [{ number: 1, name: "One", description: "", frames: [], videos: [] }] })).toEqual({ ok: false, reason: "variants" });
  expect(check({ questions: [] })).toEqual({ ok: false, reason: "no-questions" });
  expect(check({ questions: [{ ...question, options: [{ label: "Now" }, { label: "Tonight" }] }] })).toEqual({ ok: false, reason: "recommendation" });
  expect(check({ questions: [{ ...question, multiple: true, options: [{ label: "Now", recommended: true }, { label: "Tonight", recommended: true }] }] })).toEqual({ ok: false, reason: "recommendation" });
  expect(check({ nativeAssociation: {} as NonNullable<PrototypeReviewRound["nativeAssociation"]> })).toEqual({ ok: false, reason: "native-association" });
  for (const unanswerable of [{ skippable: false }, { id: APP_CONNECT_QUESTION }, { id: ISSUE_REPORT_QUESTION_ID }]) {
    expect(check({ questions: [{ ...question, options: [{ label: "Now", recommended: true }, { label: "Tonight" }], ...unanswerable }] })).toEqual({ ok: false, reason: "operator-required" });
  }
  expect(check({ project: legatusProject })).toEqual({ ok: false, reason: "legatus-form" });
  expect(check({ taskId: "missing-task" })).toEqual({ ok: false, reason: "another-installation" });
  const decided = { chosen: [], comment: "", at: AT, delivery: { state: "sent" as const, clientMessageId: "m", conversationId: SEAT, text: "" } };
  expect(check({ decision: decided })).toEqual({ ok: false, reason: "decided" });
  expect(check({}, null, on, () => true)).toEqual({ ok: false, reason: "not-waiting" });
  expect(check({}, null, { switchOn: false, legatus: true })).toEqual({ ok: false, reason: "switch-off" });
  expect(check({}, null, { switchOn: true, legatus: false })).toEqual({ ok: false, reason: "no-legatus" });

  // A task round waits only while it is the task's newest undecided round of an open task.
  const older = round({ id: `pr_${"b".repeat(32)}`, taskId: "task-a" });
  const newer = round({ id: `pr_${"c".repeat(32)}`, taskId: "task-a" });
  const task = boardTask("task-a", { prototypeReviews: [older, newer] });
  expect(formTimerEligibility(newer, task, on, visible)).toEqual({ ok: true });
  expect(formTimerEligibility(older, task, on, visible)).toEqual({ ok: false, reason: "not-waiting" });
  expect(formTimerEligibility(newer, { ...task, status: "done", doneAt: new Date(NOW + MINUTE).toISOString() }, on, visible)).toEqual({ ok: false, reason: "not-waiting" });
  expect(formTimerEligibility(newer, { ...task, machine: "another-machine" }, on, visible)).toEqual({ ok: false, reason: "another-installation" });

  // The installation switch defaults off: absent, unreadable and explicit false all refuse.
  const form = await seatForm("switch default");
  for (const state of [null, false] as const) {
    installSwitch(state);
    expect(await refusal(setDeadline(form.id, 30))).toMatchObject({ code: "form_deadline_refused", message: expect.stringContaining("switch-off") });
  }
  fs.writeFileSync(path.join(STATE(), "operator-settings.json"), "{not json");
  expect(await refusal(setDeadline(form.id, 30))).toMatchObject({ message: expect.stringContaining("switch-off") });
  expect(readFormDeadline(form.id)).toBeNull();
});

test("a question Legatus asked the operator refuses its direct answer and still takes the recommendation at its deadline", async () => {
  const clock = fakeClock();
  const own = await publishPrototype({ clientRequestId: "own-question", title: "Legatus asks the operator", questions }, null, { conversationId: LEGATUS }, PROJECT);
  expect(() => decidePrototype({ kind: "legatus", conversationId: LEGATUS, authorize() {} }, null,
    { reviewId: own.id, chosen: [], comment: "", skip: true }, world)).toThrow("Legatus cannot decide this form");
  await setDeadline(own.id, 5);
  clock.advance(5 * MINUTE);
  expect(await fireFormDeadline(own.id, { ...clock.ports, deliver: async () => {} })).toBe("decided");
  expect(findPrototypeRound(null, own.id)?.decision?.decidedBy).toMatchObject({ kind: "legatus", via: "deadline" });
});

test("a task can reuse a seat approval question ID for direct and timed recommendations", async () => {
  const clock = fakeClock();
  const task = boardTask("task-approval-question");
  saveTasks([task]);
  const taskQuestions = questions.map((question, index) => index === 0 ? { ...question, id: ISSUE_REPORT_QUESTION_ID } : question);
  const publish = (key: string) => publishPrototype({ clientRequestId: key, title: key, questions: taskQuestions }, task.id, { conversationId: SEAT });
  const direct = (round: PrototypeReviewRound) => decidePrototype({ kind: "legatus", conversationId: LEGATUS, authorize() {} }, round.taskId,
    { reviewId: round.id, chosen: [], comment: "", skip: true }, world);
  const first = await publish("Direct task recommendation");
  expect(direct(first)).toBe(true);
  const timed = await publish("Timed task recommendation");
  await setDeadline(timed.id, 5);
  clock.advance(5 * MINUTE);
  expect(await fireFormDeadline(timed.id, { ...clock.ports, deliver: async () => {} })).toBe("decided");
  const answer = findPrototypeRound(task.id, timed.id)?.decision;
  expect(answer?.answers).toEqual(findPrototypeRound(task.id, first.id)?.decision?.answers);
  expect(answer?.decidedBy).toMatchObject({ kind: "legatus", via: "deadline" });

  const approval = issueReportApprovalForm({ title: "Preview", digest: "a".repeat(64) }, "en");
  const seat = await seatForm(approval.title, PROJECT, approval.questions);
  expect(() => direct(seat)).toThrow("Legatus cannot decide this form");
  expect(await refusal(setDeadline(seat.id, 5))).toMatchObject({ status: 409, message: expect.stringContaining("operator-required") });
  expect(readFormDeadline(seat.id)).toBeNull();
  expect(findPrototypeRound(null, seat.id)?.decision).toBeUndefined();
});

test("set_form_deadline answers only the current Legatus seat, inside 5 minutes to 7 days, never over a cancel", async () => {
  const form = await seatForm("Deploy now");
  for (const caller of [ordinarySeat, unidentified]) {
    expect(await refusal(setDeadline(form.id, 30, caller))).toMatchObject({ code: "legatus_seat_required", status: 403 });
  }
  expect(await refusal(setDeadline(form.id, 4))).toMatchObject({ code: "form_deadline_refused", message: expect.stringContaining("between 5 minutes and 7 days") });
  expect(await refusal(setDeadline(form.id, 7 * 24 * 60 + 1))).toMatchObject({ code: "form_deadline_refused" });
  expect(await refusal(legatus({ clientRequestId: "bad-basis", reviewId: form.id, at: deadlineIn(30), basis: " " }))).toMatchObject({ code: "form_deadline_refused" });
  expect(await refusal(legatus({ clientRequestId: "unknown", reviewId: `pr_${"9".repeat(32)}`, at: deadlineIn(30), basis: "why" }))).toMatchObject({ status: 404 });
  expect(readFormDeadline(form.id)).toBeNull();

  expect(await setDeadline(form.id, 5)).toMatchObject({ reviewId: form.id, state: "running", at: deadlineIn(5) });
  expect(await setDeadline(form.id, 7 * 24 * 60)).toMatchObject({ state: "running", at: deadlineIn(7 * 24 * 60) });
  expect(readFormDeadline(form.id)?.history.map(entry => [entry.action, entry.by])).toEqual([
    ["set", { kind: "legatus", conversationId: LEGATUS }], ["set", { kind: "legatus", conversationId: LEGATUS }]]);

  // A form without a timer: variants, or an operator-only question.
  const unskippable = await seatForm("Link machines", PROJECT, [{ id: "link", text: "Link?", skippable: false, options: [{ label: "Yes", recommended: true }, { label: "No" }] }]);
  expect(await refusal(setDeadline(unskippable.id, 30))).toMatchObject({ code: "form_deadline_refused", status: 409, message: expect.stringContaining("operator-required") });

  // The operator's cancel stands against Legatus.
  expect((await operatorPOST({ project: PROJECT, reviewId: form.id, deadline: "cancel" })).status).toBe(200);
  expect(await refusal(setDeadline(form.id, 60))).toMatchObject({ status: 409, message: expect.stringContaining("cancelled") });
  expect(readFormDeadline(form.id)?.state).toBe("cancelled");
});

test("extend, cancel and restore are one operator action each, recorded with the operator", async () => {
  const form = await seatForm("Ship tonight");
  await setDeadline(form.id, 40);
  const timer = async () => ((await (await operatorPOST({ project: PROJECT, reviewId: form.id, deadline: "extend" })).json()) as OperatorDecisionsRead)
    .decisions.find(view => view.id === form.id)?.timer;
  expect(await timer()).toEqual({ state: "running", at: deadlineIn(70), extendedMs: FORM_DEADLINE_EXTEND_MS, basis: "The seat plans its next wake around this answer.",
    takes: [{ questionId: "place", label: "Existing review" }, { questionId: "scope", label: "Desktop" }, { questionId: "timing", label: "After answering" }] });

  setSystemTime(new Date(NOW + 10 * MINUTE));
  expect((await operatorPOST({ project: PROJECT, reviewId: form.id, deadline: "cancel" })).status).toBe(200);
  expect(readFormDeadline(form.id)).toMatchObject({ state: "cancelled", due: null, remainingMs: 60 * MINUTE });
  expect(operatorDecisions(PROJECT).decisions.find(view => view.id === form.id)?.timer).toMatchObject({ state: "cancelled", remainingMs: 60 * MINUTE });
  expect((await operatorPOST({ project: PROJECT, reviewId: form.id, deadline: "extend" })).status).toBe(409);
  expect((await operatorPOST({ project: PROJECT, reviewId: form.id, deadline: "cancel" })).status).toBe(409);

  setSystemTime(new Date(NOW + 100 * MINUTE));
  expect((await operatorPOST({ project: PROJECT, reviewId: form.id, deadline: "restore" })).status).toBe(200);
  expect(readFormDeadline(form.id)).toMatchObject({ state: "running", at: new Date(NOW + 160 * MINUTE).toISOString(), due: new Date(NOW + 160 * MINUTE).toISOString(), extendedMs: FORM_DEADLINE_EXTEND_MS });
  expect(readFormDeadline(form.id)?.remainingMs).toBeUndefined();
  expect((await operatorPOST({ project: PROJECT, reviewId: form.id, deadline: "restore" })).status).toBe(409);
  expect(readFormDeadline(form.id)?.history.map(entry => [entry.action, entry.by.kind])).toEqual([["set", "legatus"], ["extend", "operator"], ["cancel", "operator"], ["restore", "operator"]]);

  // History keeps the newest 20 entries.
  for (let i = 0; i < 12; i++) {
    expect((await operatorPOST({ project: PROJECT, reviewId: form.id, deadline: "cancel" })).status).toBe(200);
    expect((await operatorPOST({ project: PROJECT, reviewId: form.id, deadline: "restore" })).status).toBe(200);
  }
  expect(readFormDeadline(form.id)?.history).toHaveLength(20);
  expect(readFormDeadline(form.id)?.history.at(-1)?.action).toBe("restore");
});

test("every timer action refuses an agent credential, the spawn capability and a malformed action, and writes nothing", async () => {
  const form = await seatForm("Refusals");
  await setDeadline(form.id, 30);
  const before = JSON.stringify(readFormDeadline(form.id));
  for (const deadline of ["extend", "cancel", "restore"]) {
    expect((await operatorPOST({ project: PROJECT, reviewId: form.id, deadline }, { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) })).status).toBe(403);
    const agent = await decisionsPOST(new NextRequest("http://localhost/api/projects/decisions", { method: "POST", body: JSON.stringify({ project: PROJECT, reviewId: form.id, deadline }),
      headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost", "sec-fetch-site": "same-origin" } }), { ...prototypeWorld, caller: () => ({ conversationId: SEAT, project: PROJECT }) });
    expect(agent.status).toBe(403);
  }
  for (const body of [{ deadline: "pause" }, { deadline: "extend", minutes: 60 }, { deadline: "extend", chosen: [] }]) {
    expect((await operatorPOST({ project: PROJECT, reviewId: form.id, ...body })).status).toBe(400);
  }
  expect(JSON.stringify(readFormDeadline(form.id))).toBe(before);
  // A form without a record has no timer to act on.
  const bare = await seatForm("No timer yet");
  expect((await operatorPOST({ project: PROJECT, reviewId: bare.id, deadline: "extend" })).status).toBe(409);
  expect(readFormDeadline(bare.id)).toBeNull();
});

test("at the deadline Legatus takes the recommended answers under its own name, once, and each kind of form reaches its recipient", async () => {
  const clock = fakeClock();
  const seat = await seatForm("Seat question");
  const onTask = await taskForm("task-timer", "Task question");
  const seatless = await seatForm("Nobody to tell", SEATLESS);
  await setDeadline(seat.id, 10);
  await setDeadline(onTask.id, 20);
  await setDeadline(seatless.id, 20);
  startFormDeadlineClock(clock.ports);
  expect(clock.armed()?.ms).toBe(FORM_DEADLINE_IDLE_POLL_MS);

  clock.advance(9 * MINUTE);
  expect(await clock.elapse()).toEqual([]);
  expect(clock.armed()?.ms).toBe(MINUTE);
  clock.advance(MINUTE);
  expect(await clock.elapse()).toEqual([{ reviewId: seat.id, outcome: "decided" }]);
  const decided = findPrototypeRound(null, seat.id)!.decision!;
  expect(decided).toMatchObject({ skipped: true, decidedBy: { kind: "legatus", conversationId: LEGATUS, via: "deadline" },
    answers: [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }, { questionId: "timing", options: [0] }],
    delivery: { conversationId: SEAT, clientMessageId: `prototype-decision:${seat.id}` } });
  expect(readFormDeadline(seat.id)).toMatchObject({ state: "closed", closed: { reason: "decided" } });

  clock.advance(10 * MINUTE);
  expect((await clock.elapse()).sort((a, b) => a.reviewId.localeCompare(b.reviewId))).toEqual(
    [{ reviewId: onTask.id, outcome: "decided" as const }, { reviewId: seatless.id, outcome: "decided" as const }].sort((a, b) => a.reviewId.localeCompare(b.reviewId)));
  await settlePrototypeDeliveriesForTests();
  expect(findPrototypeRound("task-timer", onTask.id)?.decision?.delivery).toMatchObject({ conversationId: SEAT, state: "sent" });
  expect(findPrototypeRound(null, seatless.id)?.decision?.delivery).toMatchObject({ conversationId: null, state: "no-orchestrator" });
  const texts = sent.map(decision => decision.delivery.text);
  expect(texts).toHaveLength(2);
  expect(texts.find(text => text.includes("Seat question"))).toStartWith("The operator's answer deadline passed; Legatus took the recommended answers.\nLegatus decision\n");
  expect(texts.find(text => text.includes("Task question"))).toContain("Legatus decision.\nPrototype review decision\nTask: task-timer");

  // Nothing is left armed; another pass decides nothing again.
  expect(await runFormDeadlineClock()).toEqual([]);
  expect(sent).toHaveLength(2);
  expect(clock.armed()?.ms).toBe(FORM_DEADLINE_IDLE_POLL_MS);

  // The view says who decided; the replica carries neither the author nor the deadline.
  expect(operatorDecisions(PROJECT, loadTasks(), seat.id).round?.decision?.author).toBe("legatus");
  const replica = prototypeReviewReplica(loadTasks().find(task => task.id === "task-timer")!)!;
  expect(isPrototypeReplica(replica, "task-timer", PROJECT)).toBe(true);
  expect(JSON.stringify(replica)).not.toMatch(/"author"|"timer"|"deadline"|"via"/);
});

test("an operator answer a moment earlier wins, a cancel or an extension that took the lock first holds, and an unsent draft changes nothing", async () => {
  const clock = fakeClock();
  const answered = await seatForm("Operator answers first");
  const cancelled = await seatForm("Operator cancels first");
  const extended = await seatForm("Operator extends first");
  const drafted = await seatForm("Operator holds a draft");
  for (const form of [answered, cancelled, extended, drafted]) await setDeadline(form.id, 5);
  startFormDeadlineClock(clock.ports);
  clock.advance(5 * MINUTE - 1_000);
  const answers = questions.map(q => ({ questionId: q.id, options: [1] }));
  expect((await operatorPOST({ project: PROJECT, reviewId: answered.id, chosen: [], comment: "", answers })).status).toBe(200);
  // The POST starts delivery in the background. Let it release the decision lock before expiry.
  await settlePrototypeDeliveriesForTests();
  expect((await operatorPOST({ project: PROJECT, reviewId: cancelled.id, deadline: "cancel" })).status).toBe(200);
  expect((await operatorPOST({ project: PROJECT, reviewId: extended.id, deadline: "extend" })).status).toBe(200);
  clock.advance(1_000);
  const outcomes = await clock.elapse();
  expect(new Map(outcomes.map(row => [row.reviewId, row.outcome]))).toEqual(new Map([[answered.id, "answered" as const], [drafted.id, "decided" as const]]));
  expect(findPrototypeRound(null, answered.id)?.decision).toMatchObject({ decidedBy: { kind: "operator" }, answers });
  expect(findPrototypeRound(null, cancelled.id)?.decision).toBeUndefined();
  expect(findPrototypeRound(null, extended.id)?.decision).toBeUndefined();
  expect(readFormDeadline(extended.id)).toMatchObject({ state: "running", at: new Date(NOW + 35 * MINUTE).toISOString() });
  // A draft lives only in the operator's browser: the deadline takes the recommendations.
  expect(findPrototypeRound(null, drafted.id)?.decision).toMatchObject({ skipped: true, decidedBy: { kind: "legatus", via: "deadline" } });

  // An answer that lands between the expiry read and the lock: the fire re-reads under the lock and decides nothing.
  const raced = await seatForm("Operator answers inside the race");
  await setDeadline(raced.id, 5);
  clock.advance(5 * MINUTE);
  expect(expiredFormDeadlines(Date.now()).map(row => row.reviewId)).toEqual([raced.id]);
  expect((await operatorPOST({ project: PROJECT, reviewId: raced.id, chosen: [], comment: "", answers })).status).toBe(200);
  await settlePrototypeDeliveriesForTests();
  expect(await fireFormDeadline(raced.id, clock.ports)).toBe("answered");
  expect(readFormDeadline(raced.id)).toMatchObject({ state: "closed", closed: { reason: "answered" } });
  expect(findPrototypeRound(null, raced.id)?.decision).toMatchObject({ decidedBy: { kind: "operator" }, answers });
});

test("the switch turned off or Legatus gone holds an expired deadline untouched, and a form that stopped qualifying closes", async () => {
  const clock = fakeClock();
  const held = await seatForm("Held while off");
  const withdrawn = await taskForm("task-withdrawn", "Task question replaced");
  await setDeadline(held.id, 5);
  await setDeadline(withdrawn.id, 5);
  startFormDeadlineClock(clock.ports);
  installSwitch(false);
  clock.advance(6 * MINUTE);
  expect(await clock.elapse()).toEqual([]);
  expect(clock.armed()?.ms).toBe(FORM_DEADLINE_IDLE_POLL_MS);
  expect(readFormDeadline(held.id)?.state).toBe("running");
  expect(findPrototypeRound(null, held.id)?.decision).toBeUndefined();
  // A newer round on the task retires the old one; its deadline closes without a decision.
  await publishPrototype({ clientRequestId: "replacement", title: "Replacement", questions }, "task-withdrawn", { conversationId: SEAT });
  installSwitch(true);
  const outcomes = await clock.elapse();
  expect(new Map(outcomes.map(row => [row.reviewId, row.outcome]))).toEqual(new Map([[held.id, "decided" as const], [withdrawn.id, "ineligible" as const]]));
  expect(findPrototypeRound("task-withdrawn", withdrawn.id)?.decision).toBeUndefined();
  expect(readFormDeadline(withdrawn.id)).toMatchObject({ state: "closed", closed: { reason: "ineligible" } });
});

test("a fire reads the expired deadlines through their index: 10,000 closed records and 3 armed read 3", async () => {
  const closed = (i: number): FormDeadline => ({ reviewId: `pr_${i.toString(16).padStart(32, "0")}`, taskId: null, project: PROJECT, state: "closed",
    at: AT, due: new Date(NOW - i).toISOString(), basis: "old", extendedMs: 0, history: [], closed: { at: AT, reason: "decided" } });
  seedFormDeadlinesForTests(Array.from({ length: 10_000 }, (_, i) => closed(i)));
  const armed = await Promise.all([1, 2, 3].map(n => seatForm(`Armed ${n}`)));
  for (const [n, form] of armed.entries()) await setDeadline(form.id, 5 + n);
  setSystemTime(new Date(NOW + 10 * MINUTE));
  const expired = expiredFormDeadlines(Date.now(), 16);
  expect(expired.map(row => row.reviewId)).toEqual(armed.map(form => form.id));
  // A private connection: under Bun 1.4 an EXPLAIN statement leaves its connection on a stale read snapshot.
  using explain = new Database(path.join(STATE(), "state.sqlite"), { readonly: true });
  const plan = explain.query<{ detail: string }, [string, number]>(`EXPLAIN QUERY PLAN ${FORM_DEADLINE_DUE_SQL}`)
    .all(new Date().toISOString(), 16).map(row => row.detail).join("\n");
  expect(plan).toContain("form_deadline_due");
  expect(plan).not.toMatch(/SCAN state_rows(?! USING)/);
});

test("notices and the column carry the timer state for counts and order; forms without a timer say only the operator answers", async () => {
  const timed = await seatForm("Timed");
  const pending = await seatForm("No deadline yet");
  const operatorOnly = await seatForm("Only you", PROJECT, [{ id: "link", text: "Link?", skippable: false, options: [{ label: "Yes", recommended: true }, { label: "No" }] }]);
  await setDeadline(timed.id, 30);
  const notice = (round: PrototypeReviewRound): PrototypeReviewNotice => ({ id: `prototype:${round.id}`, project: PROJECT, taskId: null, reviewId: round.id, title: round.title,
    createdAt: round.createdAt, target: { kind: "seat-decision", project: PROJECT, reviewId: round.id } });
  const timers = withNoticeTimers([timed, pending, operatorOnly].map(notice)).map(row => row.timer);
  expect(timers).toEqual([{ state: "running", at: deadlineIn(30) }, undefined, { state: "operator-only" }]);
  const column = operatorDecisions(PROJECT).decisions;
  expect(column.find(view => view.id === operatorOnly.id)?.timer).toEqual({ state: "operator-only" });
  expect(column.find(view => view.id === pending.id)?.timer).toBeUndefined();
  installSwitch(false);
  expect(withNoticeTimers([notice(timed)])[0]!.timer).toEqual({ state: "operator-only" });
});

test("Decisions reads share one dismissal snapshot across waiting forms; a subsequent timer write checks again", async () => {
  const seat = await seatForm("Timed seat form");
  await setDeadline(seat.id, 30);
  const tasks = Array.from({ length: 80 }, (_, i) => {
    const task = boardTask(`task-read-${i}`);
    const round = { ...seat, taskId: task.id, id: `pr_${i.toString(16).padStart(32, "0")}` };
    return { ...task, prototypeReviews: [round] };
  });
  const index = new Map<string, dismissals.AttentionDismissalV1>();
  const hide = (reviewId: string, taskId: string | null) => {
    const subject = `prototype:${reviewId}`;
    index.set(subject, { subject, kind: "prototype", taskId, at: AT, by: { kind: "operator" }, conversationId: null, path: null, reason: null, reasonId: null });
  };
  for (let i = 1; i < 800; i++) hide(`pr_${(1000 + i).toString(16).padStart(32, "0")}`, null);
  const hidden = tasks[0]!.prototypeReviews[0]!;
  hide(hidden.id, hidden.taskId);
  const snapshot = spyOn(dismissals, "readExistingPrototypeDismissals").mockImplementation(() => new Map(index));
  const keyed = spyOn(dismissals, "existingPrototypeDismissal").mockImplementation(id => index.get(`prototype:${id}`));
  try {
    const project = operatorDecisions(PROJECT, tasks, seat.id);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(project.round?.timer?.state).toBe("running");
    expect(project.decisions).toHaveLength(80);
    expect(project.decisions.some(row => row.id === hidden.id)).toBe(false);
    snapshot.mockClear();
    expect(operatorDecisionsAcross(key => key === PROJECT, tasks).decisions).toEqual(project.decisions);
    expect(snapshot).toHaveBeenCalledTimes(1);

    hide(seat.id, null);
    const notices = [seatRoundNotice(seat), ...prototypeReviewNotices(tasks.slice(0, 2))];
    snapshot.mockClear();
    expect(withNoticeTimers(notices, tasks).map(row => row.timer))
      .toEqual([{ state: "operator-only" }, { state: "operator-only" }, undefined]);
    expect(snapshot).toHaveBeenCalledTimes(1);
    const before = readFormDeadline(seat.id);
    expect(await refusal(setDeadline(seat.id, 40))).toMatchObject({ message: expect.stringContaining("not-waiting") });
    expect(readFormDeadline(seat.id)).toEqual(before);
  } finally { keyed.mockRestore(); snapshot.mockRestore(); }
});

test("the Legatus log is operator-only, newest first, bounded, marks deadline decisions, and «It's mine» keeps the author and the cited rule", async () => {
  const clock = fakeClock();
  const first = await seatForm("First logged");
  const second = await seatForm("Second logged");
  await setDeadline(first.id, 5);
  await setDeadline(second.id, 6);
  startFormDeadlineClock(clock.ports);
  clock.advance(5 * MINUTE);
  await clock.elapse();
  clock.advance(MINUTE);
  await clock.elapse();
  const log = async (query = "", headers: Record<string, string> = {}) => decisionLogGET(operatorGET(`/api/legatus/decisions${query}`, "GET", headers));
  const page = await (await log("?limit=1")).json();
  expect(page.decisions).toMatchObject([{ reviewId: second.id, afterDeadline: true, decidedBy: { kind: "legatus", via: "deadline" } }]);
  expect((await (await log(`?before=${encodeURIComponent(page.nextBefore)}`)).json()).decisions).toMatchObject([{ reviewId: first.id, afterDeadline: true }]);
  expect((await log("", { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) })).status).toBe(403);

  // «It's mine»: operator only, idempotent, the row stays Legatus's.
  const mine = (id: string, headers: Record<string, string> = {}) => minePOST(operatorGET(`/api/legatus/decisions/${id}/mine`, "POST", headers), { params: Promise.resolve({ id }) });
  expect((await mine(first.id, { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) })).status).toBe(403);
  expect((await minePOST(new NextRequest(`http://localhost/api/legatus/decisions/${first.id}/mine`, { method: "POST", headers: { host: "localhost", "sec-fetch-site": "same-origin" } }),
    { params: Promise.resolve({ id: first.id }) })).status).toBe(403);
  expect((await mine(`pr_${"7".repeat(32)}`)).status).toBe(404);
  expect((await mine("not-a-review")).status).toBe(400);
  const adopted = await (await mine(first.id)).json();
  expect(adopted).toEqual({ id: first.id, decidedBy: { kind: "legatus", conversationId: LEGATUS, via: "deadline" }, mine: { at: new Date(NOW + 6 * MINUTE).toISOString(), by: { kind: "operator" } } });
  clock.advance(MINUTE);
  expect(await (await mine(first.id)).json()).toEqual(adopted);
  // The release before reads its own mark after a rollback, once per decision.
  { using db = new Database(path.join(STATE(), "state.sqlite"));
    expect(db.query("SELECT review_id, mine_at AS at, mine_by AS by FROM legatus_decision_marks").all()).toEqual([{ review_id: first.id, at: adopted.mine.at, by: JSON.stringify(adopted.mine.by) }]); }
  const read = (await (await log()).json()).decisions;
  expect(read.find((row: { reviewId: string }) => row.reviewId === first.id)).toMatchObject({ mine: adopted.mine, decidedBy: { kind: "legatus" } });
  expect(read.find((row: { reviewId: string }) => row.reviewId === second.id)?.mine).toBeUndefined();

  // A decision that cited a rule: the read shows the rule's words and date, and «It's mine» keeps it.
  const lesson = leaveSeatLessons({ source: { origin: "seat", project: PROJECT, roleId: "orchestrator", fixRound: false, conversationId: SEAT }, now: AT,
    lessons: [{ scope: "project", rule: "Ship small changes on Fridays.", why: "Rollbacks stay cheap." }] });
  const ruleId = lesson.left[0]!.id;
  using db = new Database(path.join(STATE(), "state.sqlite"));
  amendRevisions(db, `cited_rule_id = '${ruleId}'`, second.id);
  expect((await (await log("?limit=1")).json()).decisions[0]).toMatchObject({ reviewId: second.id, rule: { id: ruleId, text: "Ship small changes on Fridays.", at: AT, state: "active" } });
  const previousMemory = process.env.LLV_ROLE_MEMORY;
  try {
    process.env.LLV_ROLE_MEMORY = "off";
    const before = JSON.stringify(roleMemoryCollection()!.snapshot());
    const accepted = await (await mine(second.id)).json();
    expect(accepted).toMatchObject({ id: second.id, mine: { at: expect.any(String) }, rule: { id: ruleId, kept: false } });
    expect(await (await mine(second.id)).json()).toEqual(accepted);
    expect(JSON.stringify(roleMemoryCollection()!.snapshot())).toBe(before);
  } finally {
    if (previousMemory === undefined) delete process.env.LLV_ROLE_MEMORY;
    else process.env.LLV_ROLE_MEMORY = previousMemory;
  }
  expect(await (await mine(second.id)).json()).toMatchObject({ rule: { id: ruleId, kept: true } });
  expect(roleMemoryCollection()!.get(`r:${ruleId}`)).toMatchObject({ keptByOperatorAt: new Date(NOW + 7 * MINUTE).toISOString() });

  // Bounds: the log shows the newest 2,000 answers, and only those can be adopted; reads stop at 90 days.
  cloneLegatusAnswers(db, 1_999, { at: new Date(NOW - 2 * MINUTE).toISOString(), project: PROJECT, conversationId: LEGATUS });
  const shown = () => legatusLogPage(db, legatusLogCutoff(Date.now()), undefined, 5_000).length;
  expect(shown()).toBe(2_000);
  expect((await mine(clonedReview(1))).status).toBe(404);
  expect(await (await mine(clonedReview(2))).json()).toMatchObject({ id: clonedReview(2) });
  const third = await seatForm("Third logged");
  await setDeadline(third.id, 5);
  clock.advance(5 * MINUTE);
  await clock.elapse();
  expect(shown()).toBe(2_000);
  expect((await (await log("?limit=100")).json()).decisions[0]).toMatchObject({ reviewId: third.id });
  expect((await mine(clonedReview(2))).status).toBe(404);
  // The table keeps what the log no longer shows.
  expect(db.query("SELECT source FROM operator_decision_revisions WHERE decision_id = ? ORDER BY answered_at").all(`form:${clonedReview(2)}/place`)).toEqual([{ source: "form" }, { source: "adoption" }]);
  setSystemTime(new Date(NOW + 91 * 24 * 60 * MINUTE));
  expect(await (await log()).json()).toEqual({ decisions: [], nextBefore: null });
});

test("the Legatus log names the card, says whether Legatus took the recommended option, and shows a later change by the operator", async () => {
  const clock = fakeClock();
  const onTask = await taskForm("task-titled", "Task asked", { text: "Ship the decision list\nwith its details" });
  const seat = await seatForm("Seat asked");
  await setDeadline(onTask.id, 5);
  await setDeadline(seat.id, 6);
  startFormDeadlineClock(clock.ports);
  clock.advance(6 * MINUTE);
  await clock.elapse();
  await settlePrototypeDeliveriesForTests();
  const read = async () => (await (await decisionLogGET(operatorGET("/api/legatus/decisions"))).json()).decisions as Array<Record<string, unknown> & { reviewId: string }>;
  const row = async (id: string) => (await read()).find(entry => entry.reviewId === id)!;
  const taskRow = await row(onTask.id);
  expect(taskRow).toMatchObject({ taskId: "task-titled", taskTitle: "Ship the decision list",
    chosen: [{ questionId: "place", labels: ["Existing review"], recommended: true }, { questionId: "scope", labels: ["Desktop"], recommended: true },
      { questionId: "timing", labels: ["After answering"], recommended: true }] });
  expect(taskRow.current).toBeUndefined();
  const seatRow = await row(seat.id);
  expect(seatRow.taskTitle).toBeUndefined();
  expect(seatRow.current).toBeUndefined();

  // A logged choice that is not the form's recommendation never reads as one.
  using db = new Database(path.join(STATE(), "state.sqlite"));
  amendRevisions(db, `choice_json = '["New window"]'`, seat.id, "place");
  amendRevisions(db, `choice_json = '["Desktop","Phone"]'`, seat.id, "scope");
  amendRevisions(db, "choice_json = '[]'", seat.id, "timing");
  expect((await row(seat.id)).chosen).toMatchObject([{ labels: ["New window"], recommended: false }, { labels: ["Desktop", "Phone"], recommended: false },
    { labels: [], recommended: false }]);

  // The operator changes Legatus's decision: the log keeps Legatus's choice and the row adds the current one.
  clock.advance(MINUTE);
  const amended = await operatorPOST({ project: PROJECT, reviewId: onTask.id, chosen: [], comment: "",
    answers: [{ questionId: "place", options: [1] }, { questionId: "scope", options: [1] }, { questionId: "timing", options: [1] }] });
  expect(amended.status).toBe(200);
  const changed = await row(onTask.id);
  expect(changed).toMatchObject({ decidedBy: { kind: "legatus" }, chosen: [{ labels: ["Existing review"] }, { labels: ["Desktop"] }, { labels: ["After answering"] }],
    current: { author: "operator", at: new Date(NOW + 7 * MINUTE).toISOString(),
      chosen: [{ questionId: "place", labels: ["New window"] }, { questionId: "scope", labels: ["Phone"] }, { questionId: "timing", labels: ["Later"] }] } });
  expect((await row(seat.id)).current).toBeUndefined();

  // A task that is gone leaves the row without a title, and the read still answers.
  saveTasks([]);
  expect(await row(onTask.id)).not.toHaveProperty("taskTitle");
});

test.each(["retry", "cancel", "extend"] as const)("a held decision lock lets another expired form decide before release (%s)", async action => {
  const clock = fakeClock();
  const first = await seatForm("Earlier deadline");
  const second = await seatForm("Later deadline");
  await setDeadline(first.id, 5);
  await setDeadline(second.id, 6);
  startFormDeadlineClock({ ...clock.ports, deliver: async () => {} });
  clock.advance(6 * MINUTE);
  const before = readFormDeadline(first.id);
  await withFileTransaction(decisionLock(first.id), "hold the earlier round", async () => {
    expect(await clock.elapse()).toEqual([{ reviewId: first.id, outcome: "busy" }, { reviewId: second.id, outcome: "decided" }]);
    expect(findPrototypeRound(null, second.id)?.decision?.decidedBy).toMatchObject({ kind: "legatus", via: "deadline" });
    expect(findPrototypeRound(null, first.id)?.decision).toBeUndefined();
    expect(readFormDeadline(first.id)).toEqual(before);
  });
  const delay = clock.armed()!.ms;
  expect(delay).toBeGreaterThan(0);
  expect(delay).toBeLessThanOrEqual(1_000);
  if (action !== "retry") {
    expect((await operatorPOST({ project: PROJECT, reviewId: first.id, deadline: action })).status).toBe(200);
  }
  clock.advance(delay);
  expect(await clock.elapse()).toEqual(action === "retry" ? [{ reviewId: first.id, outcome: "decided" }] : []);
  if (action === "retry") expect(findPrototypeRound(null, first.id)?.decision?.decidedBy).toMatchObject({ kind: "legatus", via: "deadline" });
  else {
    expect(findPrototypeRound(null, first.id)?.decision).toBeUndefined();
    expect(readFormDeadline(first.id)).toMatchObject(action === "cancel" ? { state: "cancelled" } : { state: "running", at: new Date(NOW + 35 * MINUTE).toISOString() });
  }
});

test("a full page of held rounds leaves later tied deadlines reachable while all earlier locks remain held", async () => {
  const clock = fakeClock();
  const forms: string[] = [];
  for (let i = 0; i < 34; i++) {
    const form = await seatForm(`Tied deadline ${i}`);
    await setDeadline(form.id, 5);
    forms.push(form.id);
  }
  startFormDeadlineClock({ ...clock.ports, deliver: async () => {} });
  clock.advance(5 * MINUTE);
  const order = expiredFormDeadlines(Date.now(), forms.length).map(row => row.reviewId);
  expect(new Set(order)).toEqual(new Set(forms));
  const held = order.filter((_, i) => i !== 16 && i !== 33);
  const release = Promise.withResolvers<void>();
  const locked: string[] = [];
  const holders = held.map(id => withFileTransaction(decisionLock(id), "hold the earlier round", () => {
    locked.push(id);
    return release.promise;
  }));
  try {
    expect(locked).toEqual(held);
    const first = await clock.elapse();
    expect(first.filter(row => row.outcome === "decided").map(row => row.reviewId)).toEqual([order[16]!]);
    expect(findPrototypeRound(null, order[16]!)?.decision?.decidedBy).toMatchObject({ kind: "legatus", via: "deadline" });
    clock.advance(clock.armed()!.ms);
    await clock.elapse();
    expect(findPrototypeRound(null, order[33]!)?.decision?.decidedBy).toMatchObject({ kind: "legatus", via: "deadline" });
    expect(held.every(id => readFormDeadline(id)?.state === "running")).toBe(true);
    expect(clock.armed()!.ms).toBeGreaterThan(0);
    expect(clock.armed()!.ms).toBeLessThanOrEqual(1_000);
  } finally { release.resolve(); await Promise.all(holders); }
  clock.advance(clock.armed()!.ms);
  const retried = [...await clock.elapse(), ...await clock.elapse()];
  expect(retried.filter(row => row.outcome === "decided").map(row => row.reviewId)).toEqual(held);
});

test("a slow delivery holds back neither another expired form nor the next re-arm", async () => {
  const clock = fakeClock();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const ports: FormDeadlineClockPorts = { ...clock.ports, deliver: async (_taskId, reviewId) => { started.push(reviewId); if (started.length === 1) await blocked; } };
  const slow = await seatForm("Slow seat");
  const next = await seatForm("Behind the slow seat");
  await setDeadline(slow.id, 5);
  await setDeadline(next.id, 6);
  startFormDeadlineClock(ports);
  clock.advance(6 * MINUTE);
  expect(await clock.elapse()).toEqual([{ reviewId: slow.id, outcome: "decided" }, { reviewId: next.id, outcome: "decided" }]);
  // The first send still hangs: the second form is decided and handed over, and the clock is armed again.
  expect(started).toEqual([slow.id, next.id]);
  expect(findPrototypeRound(null, next.id)?.decision?.decidedBy).toEqual({ kind: "legatus", conversationId: LEGATUS, via: "deadline" });
  expect(clock.armed()?.ms).toBe(FORM_DEADLINE_IDLE_POLL_MS);
  release();
});

/** Another Bun process writing the switch OFF under the settings lock (legatusSwitch.writer.fixture.ts). */
const WRITER = path.join(import.meta.dir, "legatusSwitch.writer.fixture.ts");
const REPO = path.resolve(import.meta.dir, "../../..");
function writerAttempt(): string {
  const run = Bun.spawnSync([process.execPath, WRITER, "attempt"], { cwd: REPO, env: { ...process.env, NODE_ENV: "test" } });
  if (run.exitCode !== 0) throw new Error(`writer exited ${run.exitCode}: ${run.stderr.toString().slice(-2000)}`);
  return run.stdout.toString().trim();
}
async function writerHolding() {
  const releaseFile = path.join(process.env.TMPDIR!, `release-${crypto.randomUUID()}`);
  const child = Bun.spawn([process.execPath, WRITER, "hold", releaseFile], { cwd: REPO, env: { ...process.env, NODE_ENV: "test" }, stdout: "pipe", stderr: "pipe" });
  const kill = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const reader = child.stdout.getReader();
  let out = "";
  while (!out.includes("held")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`writer ended before holding the lock: ${await new Response(child.stderr).text()}`);
    out += new TextDecoder().decode(value);
  }
  return {
    async release() {
      fs.writeFileSync(releaseFile, "");
      try { expect(await child.exited).toBe(0); } finally { clearTimeout(kill); reader.releaseLock(); fs.rmSync(releaseFile, { force: true }); }
    },
  };
}
const refusalOf = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);

test("a switch write from another process lands wholly before or after the timer's check and commit: set, restore and fire", async () => {
  const clock = fakeClock();
  const forms = await Promise.all(["Set race", "Restore race", "Fire race", "Held race"].map(key => seatForm(key)));
  const [setForm, restoreForm, fireForm, heldForm] = forms as [PrototypeReviewRound, PrototypeReviewRound, PrototypeReviewRound, PrototypeReviewRound];
  const set = (reviewId: string, now: () => number = Date.now) => setFormDeadline({ reviewId, at: deadlineIn(30), basis: "race", conversationId: LEGATUS, assertCaller: () => {}, now });
  const restore = (reviewId: string, now: () => number = Date.now) => operatorFormDeadline({ reviewId, action: "restore", authorize: () => ({ kind: "operator" }), now });
  await set(restoreForm.id);
  expect((await operatorPOST({ project: PROJECT, reviewId: restoreForm.id, deadline: "cancel" })).status).toBe(200);
  await set(fireForm.id);
  await set(heldForm.id);

  // The decision first: OFF written from another process between the check and the write cannot commit; it lands after.
  const seen: string[] = [];
  const probe = () => { seen.push(writerAttempt()); return Date.now(); };
  expect(await set(setForm.id, probe)).toMatchObject({ state: "running" });
  expect(await restore(restoreForm.id, probe)).toMatchObject({ state: "running" });
  clock.advance(31 * MINUTE);
  expect(await fireFormDeadline(fireForm.id, { ...clock.ports, now: () => { seen.push(writerAttempt()); return clock.ports.now(); } })).toBe("decided");
  expect(seen).toEqual(["busy", "busy", "busy"]);
  expect(writerAttempt()).toBe("written");
  // Once OFF has landed, nothing arms and an expired deadline is held untouched.
  expect(await refusalOf(set(setForm.id))).toMatchObject({ status: 409, message: expect.stringContaining("switch-off") });
  expect(await fireFormDeadline(heldForm.id, clock.ports)).toBe("held");
  expect(findPrototypeRound(null, heldForm.id)?.decision).toBeUndefined();

  // The write first: while it holds the lock each commit waits without checking or writing; after it lands, OFF stands.
  installSwitch(true);
  expect((await operatorPOST({ project: PROJECT, reviewId: restoreForm.id, deadline: "cancel" })).status).toBe(200);
  const records = () => JSON.stringify([readFormDeadline(setForm.id), readFormDeadline(restoreForm.id), readFormDeadline(heldForm.id)]);
  const before = records();
  const writer = await writerHolding();
  let settled = 0;
  let waiting: Promise<[unknown, unknown, unknown]>;
  try {
    waiting = Promise.all([refusalOf(set(setForm.id)), refusalOf(restore(restoreForm.id)), fireFormDeadline(heldForm.id, clock.ports)].map(promise => promise.finally(() => { settled++; }))) as Promise<[unknown, unknown, unknown]>;
    for (let i = 0; i < 20; i++) {
      await Bun.sleep(10);
      expect(settled).toBe(0);
      expect(records()).toBe(before);
    }
  } finally { await writer.release(); }
  const [setAfter, restoreAfter, fireAfter] = await waiting!;
  expect(setAfter).toBeInstanceOf(PrototypeError);
  expect(setAfter).toMatchObject({ status: 409, message: expect.stringContaining("switch-off") });
  expect(restoreAfter).toMatchObject({ status: 409, message: expect.stringContaining("switch-off") });
  expect(fireAfter).toBe("held");
  expect(findPrototypeRound(null, heldForm.id)?.decision).toBeUndefined();
  expect(records()).toBe(before);
  // The missing setting is off too.
  installSwitch(null);
  expect(await refusalOf(restore(restoreForm.id))).toMatchObject({ status: 409, message: expect.stringContaining("switch-off") });
});

test("the decision log and «It's mine» share one 90-day window, and the table keeps the answer and its adoption after it", async () => {
  const clock = fakeClock();
  const form = await seatForm("Retained");
  await setDeadline(form.id, 5);
  startFormDeadlineClock(clock.ports);
  clock.advance(5 * MINUTE);
  await clock.elapse();
  const decidedAt = findPrototypeRound(null, form.id)!.decision!.at;
  const log = async () => (await (await decisionLogGET(operatorGET("/api/legatus/decisions"))).json()).decisions.map((row: { reviewId: string }) => row.reviewId);
  const mine = (id: string) => minePOST(operatorGET(`/api/legatus/decisions/${id}/mine`, "POST"), { params: Promise.resolve({ id }) });
  const DAYS_90 = 90 * 24 * 60 * MINUTE;
  using db = new Database(path.join(STATE(), "state.sqlite"));
  const kept = () => count(db, "operator_decision_revisions");

  // At the cutoff both still answer.
  setSystemTime(new Date(Date.parse(decidedAt) + DAYS_90));
  expect(await log()).toEqual([form.id]);
  expect((await mine(form.id)).status).toBe(200);
  expect(kept()).toBe(2 * questions.length);
  // One millisecond later both refuse, and nothing is removed.
  setSystemTime(new Date(Date.parse(decidedAt) + DAYS_90 + 1));
  expect(await log()).toEqual([]);
  expect((await mine(form.id)).status).toBe(404);
  expect(kept()).toBe(2 * questions.length);
});

test("an answer the operator already replaced has nothing of Legatus's left to adopt", async () => {
  const clock = fakeClock();
  const form = await seatForm("Replaced before adoption");
  await setDeadline(form.id, 5);
  startFormDeadlineClock(clock.ports);
  clock.advance(5 * MINUTE);
  await clock.elapse();
  clock.advance(MINUTE);
  expect((await operatorPOST({ project: PROJECT, reviewId: form.id, chosen: [], comment: "",
    answers: questions.map(question => ({ questionId: question.id, options: [1] })) })).status).toBe(200);
  clock.advance(MINUTE);
  const response = await minePOST(operatorGET(`/api/legatus/decisions/${form.id}/mine`, "POST"), { params: Promise.resolve({ id: form.id }) });
  expect(response.status).toBe(409);
  using db = new Database(path.join(STATE(), "state.sqlite"));
  expect(db.query("SELECT 1 FROM operator_decision_revisions WHERE source = 'adoption'").all()).toEqual([]);
});
