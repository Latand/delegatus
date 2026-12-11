/* The live projection of form answers into operator_decisions:
   docs/design/operator-decisions-table.md §3.4 and the S2 test list of §4.
   Writers go through the real answer paths where a test can drive them
   (browser, Telegram, whole-form skip) and through the real seat and task
   stores with each other writer's decision shape (Legatus, deadline,
   autonomy, closures). An older release is a raw state_rows write. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { statePath } from "@/lib/configDir";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { decisionsPOST as decisionsRoutePOST, publishPOST } from "@/lib/prototypeReview/http";
import { resetPrototypeDeliveryWorkerForTests, settlePrototypeDeliveriesForTests } from "@/lib/prototypeReview/deliveryWorker";
import { clearSeatRoundsForTests, insertSeatRound, loadSeatRounds, mutateSeatRound } from "@/lib/prototypeReview/seatRounds";
import { prototypeWorld, type PrototypeWorld } from "@/lib/prototypeReview/world";
import type { PrototypeDecision, PrototypeReviewRound, PublishPrototypeInput } from "@/lib/prototypeReview/types";
import { questions } from "@/lib/prototypeReview/questionnaire.fixture";
import { matchPrototypeAnswer, prototypeCopyLine } from "@/lib/prototypeReview/telegramAnswer";
import { runPrototypeAnswer } from "@/lib/externalRelay/prototypeAnswer";
import { operatorDecisionSchema, OPERATOR_DECISION_PROJECTION_TRIGGERS } from "./schema";
import { CREATED, at, count, decisionRows, fixtureDecision, fixtureRound, putRow, roundId, scratchState } from "./decisions.fixture";

const roots: string[] = [];
const live = () => new Database(statePath("state.sqlite"));
function task(): BoardTask {
  return { id: "task-prototype", project: "project-a", status: "inbox", placement: "unplaced", text: "Review layout", assignments: [], sources: [],
    createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" } as BoardTask;
}
/* Each case starts with empty decision tables: the append-only trigger
   refuses a DELETE of a live revision, so the tables are rebuilt. */
function resetDecisionTables(): void {
  const db = live();
  try {
    db.exec("DROP TABLE IF EXISTS operator_decision_revisions; DROP TABLE IF EXISTS operator_decisions; DROP TABLE IF EXISTS operator_decision_imports;");
    for (const sql of operatorDecisionSchema) db.exec(sql);
  } finally { db.close(); }
}
function liveRows(reviewId?: string) {
  const db = live();
  try { return decisionRows(db, reviewId); } finally { db.close(); }
}
beforeEach(async () => {
  setSystemTime(new Date(CREATED));
  await resetPrototypeDeliveryWorkerForTests();
  saveTasks([task()]);
  clearSeatRoundsForTests();
  resetDecisionTables();
});
afterEach(async () => {
  await resetPrototypeDeliveryWorkerForTests();
  setSystemTime();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function request(url: string, body?: unknown) {
  return new NextRequest(`http://localhost${url}`, { headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost", "sec-fetch-site": "same-origin" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
}
const seat: PrototypeWorld = { ...prototypeWorld, caller: () => ({ conversationId: "conversation_seat", project: "project-a" }), stage: () => null, orchestrator: () => "conversation_seat" };
const operator: PrototypeWorld = { ...prototypeWorld, orchestrator: () => "conversation_seat" };
const one = [{ id: "deploy", text: "Deploy now?", options: [{ label: "Now", recommended: true }, { label: "Tonight" }] }];
function recorder() {
  return { recover: async () => null, send: async () => ({ state: "sent" as const }), retry: async () => ({ state: "sent" as const }) };
}
async function publishAs(world: PrototypeWorld, input: PublishPrototypeInput): Promise<string> {
  const response = await publishPOST(request("/api/prototype-reviews", input), world);
  expect(response.status).toBe(200);
  return (await response.json()).reviewId as string;
}
async function answer(reviewId: string, body: Record<string, unknown>): Promise<void> {
  const response = await decisionsRoutePOST(request("/api/projects/decisions", { project: "project-a", reviewId, chosen: [], comment: "", ...body }), operator, recorder());
  await settlePrototypeDeliveriesForTests();
  expect(response.status).toBe(200);
}
const pick = (rows: ReturnType<typeof liveRows>, questionId: string) => rows.filter(row => row.question_id === questionId);

test("a browser answer on a task round that is no longer the latest projects, and its amendment adds a revision", async () => {
  const first = await publishAs(operator, { clientRequestId: "first", taskId: "task-prototype", title: "Before work", questions });
  setSystemTime(new Date(at(1)));
  await answer(first, { answers: [{ questionId: "place", options: [1] }, { questionId: "scope", options: [0, 1] }, { questionId: "timing", options: [0] }] });
  setSystemTime(new Date(at(2)));
  const second = await publishAs(operator, { clientRequestId: "second", taskId: "task-prototype", title: "After work", questions });
  expect(loadTasks()[0]!.prototypeReviews!.at(-1)!.id).toBe(second);
  setSystemTime(new Date(at(3)));
  await answer(first, { answers: [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }, { questionId: "timing", options: [0] }] });

  const place = pick(liveRows(first), "place");
  expect(place.map(row => [row.source, row.form_revision, row.answered_by, row.answered_via, row.outcome, row.choice_json, row.chose_recommended, row.answered_at])).toEqual([
    ["form", 1, "operator", "viewer", "chosen", '["New window"]', 0, at(1)],
    ["form", 2, "operator", "viewer", "chosen", '["Existing review"]', 1, at(3)],
  ]);
  expect(place[0]).toMatchObject({ decision_key: `form:${first}/place`, question: "Where should this live?", project: "project-a", task_id: "task-prototype",
    recommendation: "Existing review", options_json: '[{"label":"Existing review","recommended":true},{"label":"New window","recommended":false}]' });
  /* A several-allowed answer that also takes a non-recommended option left the recommendation. */
  expect(pick(liveRows(first), "scope").map(row => [row.choice_json, row.chose_recommended])).toEqual([['["Desktop","Phone"]', 0], ['["Desktop"]', 1]]);
  expect(liveRows(second)).toEqual([]);
});

test("a seat round answered in the browser projects with no task, under the seat's project", async () => {
  const reviewId = await publishAs(seat, { clientRequestId: "seat-q", title: "Deploy now?", questions: one });
  setSystemTime(new Date(at(5)));
  await answer(reviewId, { answers: [{ questionId: "deploy", options: [1] }] });
  expect(liveRows(reviewId)).toEqual([expect.objectContaining({
    decision_key: `form:${reviewId}/deploy`, question: "Deploy now?", project: "project-a", task_id: null, asked_in: "conversation_seat",
    recommendation: "Now", source: "form", answered_by: "operator", answered_via: "viewer", outcome: "chosen",
    choice_json: '["Tonight"]', chose_recommended: 0, answered_at: at(5),
  })]);
});

test("a Telegram reply with a reservation projects the owner's own words", async () => {
  const reviewId = await publishAs(seat, { clientRequestId: "seat-telegram", title: "Deploy now?", questions: one });
  const [round] = loadSeatRounds();
  const words = `${prototypeCopyLine(round!)}, але 1: Спочатку покажіть результат.`;
  const match = matchPrototypeAnswer(words)!;
  setSystemTime(new Date(at(7)));
  await runPrototypeAnswer(match, "owner-message", () => {}, { world: operator, delivery: recorder() }).done;
  await settlePrototypeDeliveriesForTests();
  const [row] = liveRows(reviewId);
  expect(row).toMatchObject({ answered_via: "telegram", outcome: "reservation", quote: words, answered_at: at(7) });
});

test("a whole-form skip projects the recommendations as a form skip", async () => {
  const reviewId = await publishAs(operator, { clientRequestId: "skip", taskId: "task-prototype", title: "Before work", questions });
  setSystemTime(new Date(at(4)));
  await answer(reviewId, { skip: true });
  expect(liveRows(reviewId).map(row => [row.question_id, row.outcome, row.choice_json, row.chose_recommended])).toEqual([
    ["place", "form-skipped", '["Existing review"]', 1],
    ["scope", "form-skipped", '["Desktop"]', 1],
    ["timing", "form-skipped", '["After answering"]', 1],
  ]);
});

function decideSeat(id: string, decision: PrototypeDecision): void {
  mutateSeatRound(id, round => { round.decision = decision; });
}

test("a Legatus answer and the operator's replacement are two revisions of each question", () => {
  insertSeatRound(fixtureRound(1));
  decideSeat(roundId(1), fixtureDecision(at(10), { kind: "legatus", conversationId: "conversation_legatus", ruleId: "r_fixture" },
    [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }]));
  decideSeat(roundId(1), fixtureDecision(at(20), { kind: "operator" },
    [{ questionId: "place", options: [1] }, { questionId: "scope", options: [0] }], { revision: 2, comment: "Keep it separate." }));
  expect(pick(liveRows(roundId(1)), "place").map(row => [row.answered_by, row.answered_via, row.choice_json, row.cited_rule_id, row.form_revision, row.form_comment])).toEqual([
    ["legatus", "legatus", '["Existing review"]', "r_fixture", 1, null],
    ["operator", "viewer", '["New window"]', null, 2, "Keep it separate."],
  ]);
  /* The Legatus log keeps recording Legatus's first answer, as before. */
  const db = live();
  try { expect(db.query("SELECT review_id FROM legatus_decision_log WHERE review_id = ?").all(roundId(1))).toEqual([{ review_id: roundId(1) }]); }
  finally { db.close(); }
});

test("a deadline answer records the deadline and the cited rule", () => {
  insertSeatRound(fixtureRound(2));
  decideSeat(roundId(2), fixtureDecision(at(30), { kind: "legatus", conversationId: "conversation_legatus", via: "deadline", ruleId: "r_deadline" },
    [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }], { skipped: true }));
  expect(liveRows(roundId(2)).map(row => [row.answered_by, row.answered_via, row.outcome, row.cited_rule_id])).toEqual([
    ["legatus", "deadline", "form-skipped", "r_deadline"], ["legatus", "deadline", "form-skipped", "r_deadline"],
  ]);
});

test("an autonomous seat answer is recorded as the seat's", () => {
  insertSeatRound(fixtureRound(3));
  decideSeat(roundId(3), fixtureDecision(at(40), { kind: "agent", conversationId: "conversation_seat" },
    [{ questionId: "place", options: [], skipped: true }, { questionId: "scope", options: [1], other: true, customText: "Phone first." }]));
  expect(liveRows(roundId(3)).map(row => [row.question_id, row.answered_by, row.answered_via, row.outcome, row.chose_recommended, row.comment])).toEqual([
    ["place", "seat", "autonomy", "skipped", null, null],
    ["scope", "seat", "autonomy", "other", 0, "Phone first."],
  ]);
});

test("an older record without an author is the operator's, through an unknown channel", () => {
  insertSeatRound(fixtureRound(4));
  decideSeat(roundId(4), fixtureDecision(at(45), undefined, [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }]));
  expect(liveRows(roundId(4)).map(row => [row.answered_by, row.answered_via])).toEqual([["operator", "unknown"], ["operator", "unknown"]]);
});

test("a server closure (a questionnaire decided without answers) projects nothing", () => {
  insertSeatRound(fixtureRound(5));
  decideSeat(roundId(5), fixtureDecision(at(50), { kind: "operator" }, undefined));
  expect(loadSeatRounds().find(round => round.id === roundId(5))!.decision).toBeDefined();
  expect(liveRows(roundId(5))).toEqual([]);
});

test("a variant round projects one row with the chosen variant names; a rejection keeps its corrections", () => {
  const variants = [1, 2].map(number => ({ number, name: number === 1 ? "Compact" : "Roomy", description: "", frames: [], videos: [] }));
  const variantRound = (n: number, decision: PrototypeDecision): PrototypeReviewRound =>
    ({ ...fixtureRound(n, { taskId: "task-prototype", variants, questions: undefined }), decision });
  saveTasks([{ ...task(), prototypeReviews: [
    variantRound(6, fixtureDecision(at(60), { kind: "operator" }, undefined, { chosen: [2] })),
    variantRound(7, fixtureDecision(at(61), { kind: "operator" }, undefined, { chosen: [], rejected: true, comment: "Neither fits." })),
  ] }]);
  expect(liveRows(roundId(6))).toEqual([expect.objectContaining({
    decision_key: `form:${roundId(6)}/variants`, question: "Synthetic form 6", recommendation: null, task_id: "task-prototype",
    options_json: '[{"label":"Compact","recommended":false},{"label":"Roomy","recommended":false}]',
    outcome: "chosen", choice_json: '["Roomy"]', chose_recommended: null,
  })]);
  expect(liveRows(roundId(7))).toEqual([expect.objectContaining({ outcome: "rejected", choice_json: "[]", form_comment: "Neither fits." })]);
});

test("deleting the task keeps its decisions", () => {
  saveTasks([{ ...task(), prototypeReviews: [{ ...fixtureRound(8, { taskId: "task-prototype" }),
    decision: fixtureDecision(at(70), { kind: "operator" }, [{ questionId: "place", options: [0] }, { questionId: "scope", options: [1] }]) }] }]);
  expect(liveRows(roundId(8))).toHaveLength(2);
  saveTasks([]);
  const db = live();
  try { expect(db.query("SELECT row_key FROM state_rows WHERE collection = 'tasks' AND row_key = 't:task-prototype'").all()).toEqual([]); }
  finally { db.close(); }
  expect(liveRows(roundId(8))).toHaveLength(2);
});

test("evicting a seat round keeps its decisions", () => {
  insertSeatRound({ ...fixtureRound(9), decision: fixtureDecision(at(80), { kind: "operator" }, [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }]) });
  expect(liveRows(roundId(9))).toHaveLength(2);
  for (let n = 10; n < 210; n += 1) insertSeatRound(fixtureRound(n, { createdAt: at(n) }));
  expect(loadSeatRounds().some(round => round.id === roundId(9))).toBe(false);
  expect(liveRows(roundId(9))).toHaveLength(2);
});

/* Raw SQL below: no TypeScript of this change takes part in the write. */

test("an older release's raw row writes are still projected", () => {
  const { db } = scratchState(roots);
  try {
    putRow(db, "seat-decisions", roundId(20), fixtureRound(20));
    putRow(db, "seat-decisions", roundId(20), { ...fixtureRound(20), decision: fixtureDecision(at(5), { kind: "member", memberId: "member-a" },
      [{ questionId: "place", options: [1] }, { questionId: "scope", options: [0] }]) });
    putRow(db, "tasks", "t:task-raw", { id: "task-raw", project: "project-b", prototypeReviews: [
      { ...fixtureRound(21, { taskId: "task-raw", project: "project-ignored" }), decision: fixtureDecision(at(6), { kind: "operator" },
        [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }], { telegramUserId: "telegram-owner" }) }] });
    expect(decisionRows(db).map(row => [row.decision_key, row.project, row.answered_by, row.answered_via, row.source])).toEqual([
      [`form:${roundId(20)}/place`, "project-a", "member", "viewer", "form"],
      [`form:${roundId(20)}/scope`, "project-a", "member", "viewer", "form"],
      [`form:${roundId(21)}/place`, "project-b", "operator", "telegram", "form"],
      [`form:${roundId(21)}/scope`, "project-b", "operator", "telegram", "form"],
    ]);
    /* Ordinary task edits leave the round array equal and add nothing; a retry
       that only re-attributes keeps the answer time and adds nothing. */
    putRow(db, "tasks", "t:task-raw", { ...JSON.parse(db.query<{ v: string }, []>("SELECT value_json AS v FROM state_rows WHERE row_key = 't:task-raw'").get()!.v), status: "done" });
    putRow(db, "seat-decisions", roundId(20), { ...fixtureRound(20), decision: fixtureDecision(at(5), { kind: "member", memberId: "member-b" },
      [{ questionId: "place", options: [1] }, { questionId: "scope", options: [0] }]) });
    expect(count(db, "operator_decision_revisions")).toBe(4);
    /* An amendment at another time through the same UPSERT: the existing
       decision heads must not abort the write, and both answers stay. */
    const amended = { ...fixtureRound(20), decision: fixtureDecision(at(9), { kind: "operator" },
      [{ questionId: "place", options: [0] }, { questionId: "scope", options: [1] }], { revision: 2 }) };
    putRow(db, "seat-decisions", roundId(20), amended);
    expect(JSON.parse(db.query<{ v: string }, [string]>("SELECT value_json AS v FROM state_rows WHERE collection = 'seat-decisions' AND row_key = ?").get(roundId(20))!.v)).toEqual(amended);
    expect(decisionRows(db, roundId(20)).filter(row => row.question_id === "place").map(row => [row.answered_by, row.choice_json, row.form_revision, row.answered_at])).toEqual([
      ["member", '["New window"]', 1, at(5)], ["operator", '["Existing review"]', 2, at(9)],
    ]);
    const task = JSON.parse(db.query<{ v: string }, []>("SELECT value_json AS v FROM state_rows WHERE row_key = 't:task-raw'").get()!.v);
    const taskAmended = { ...task, prototypeReviews: [{ ...task.prototypeReviews[0], decision: fixtureDecision(at(10), { kind: "operator" },
      [{ questionId: "place", options: [1] }, { questionId: "scope", options: [1] }], { revision: 2 }) }] };
    putRow(db, "tasks", "t:task-raw", taskAmended);
    expect(JSON.parse(db.query<{ v: string }, []>("SELECT value_json AS v FROM state_rows WHERE row_key = 't:task-raw'").get()!.v)).toEqual(taskAmended);
    expect(decisionRows(db, roundId(21)).filter(row => row.question_id === "place").map(row => [row.choice_json, row.answered_at])).toEqual([
      ['["Existing review"]', at(6)], ['["New window"]', at(10)],
    ]);
  } finally { db.close(); }
});

test("malformed rounds project nothing and the round write still commits", () => {
  const { db } = scratchState(roots);
  try {
    const good = { ...fixtureRound(30, { taskId: "task-bad" }), decision: fixtureDecision(at(1), { kind: "operator" },
      [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }]) };
    const answered = (n: number, answerList: unknown, extra: Record<string, unknown> = {}) =>
      ({ ...fixtureRound(n, { taskId: "task-bad" }), ...extra, decision: { at: at(n), chosen: [], comment: "", answers: answerList } });
    const value = { id: "task-bad", project: "project-a", prototypeReviews: [
      "not a round", 5, null, { id: 7 }, { id: roundId(31), decision: "oops" },
      { id: roundId(32), questions: "nope", variants: {}, decision: { at: at(2), answers: {} } },
      // Option indexes that name no labelled option: a string, a negative, past the end.
      { id: roundId(33), questions: [{ id: "q", options: [{ label: "A" }] }], decision: { at: at(3), answers: [{ questionId: "q", options: ["a", -1, 99] }] } },
      answered(36, [{ questionId: "place", options: [5] }, { questionId: "scope", options: [0] }]),
      answered(37, ["text", { questionId: "place", options: [0] }, { questionId: "scope", options: [0] }]),
      answered(38, [{ questionId: "place", options: "0" }, { questionId: "scope", options: [0] }]),
      answered(39, [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }], { questions: [...fixtureRound(39).questions!, "not a question"] }),
      { ...fixtureRound(40, { taskId: "task-bad", questions: undefined, variants: [{ number: 1, name: "Compact", description: "", frames: [], videos: [] }] }),
        decision: { at: at(40), chosen: [2], comment: "" } },
      good,
    ] };
    putRow(db, "tasks", "t:task-bad", value);
    putRow(db, "seat-decisions", roundId(34), [1, 2]);
    putRow(db, "seat-decisions", roundId(35), { id: roundId(35), decision: { at: at(4), answers: "x" }, questions: [{ id: "q" }] });
    putRow(db, "seat-decisions", roundId(41), answered(41, [{ questionId: "place", options: [-1] }, { questionId: "scope", options: [0] }]));
    expect(JSON.parse(db.query<{ v: string }, []>("SELECT value_json AS v FROM state_rows WHERE row_key = 't:task-bad'").get()!.v)).toEqual(value);
    expect(db.query("SELECT row_key FROM state_rows WHERE collection = 'seat-decisions' ORDER BY row_key").all())
      .toEqual([{ row_key: roundId(34) }, { row_key: roundId(35) }, { row_key: roundId(41) }]);
    /* The valid sibling is projected; nothing else is, decision or revision. */
    expect(decisionRows(db).map(row => row.decision_key)).toEqual([`form:${roundId(30)}/place`, `form:${roundId(30)}/scope`]);
    expect(count(db, "operator_decisions")).toBe(2);
    expect(count(db, "operator_decision_revisions")).toBe(2);
  } finally { db.close(); }
});

test("a round with questions and variants has one row per question, and a question may be named variants", () => {
  const { db } = scratchState(roots);
  try {
    const variants = [1, 2].map(number => ({ number, name: number === 1 ? "Compact" : "Roomy", description: "", frames: [], videos: [] }));
    const questionsWithVariants = [...fixtureRound(42).questions!, { id: "variants", text: "Which variant goes first?", options: [{ label: "Compact first" }, { label: "Roomy first", recommended: true }] }];
    putRow(db, "seat-decisions", roundId(42), { ...fixtureRound(42, { variants, questions: questionsWithVariants }),
      decision: fixtureDecision(at(42), { kind: "operator" }, [{ questionId: "place", options: [0] }, { questionId: "scope", options: [1] },
        { questionId: "variants", options: [1] }], { chosen: [2] }) });
    expect(decisionRows(db, roundId(42)).map(row => [row.question_id, row.question, row.choice_json, row.recommendation, row.chose_recommended])).toEqual([
      ["place", "Where should this live?", '["Existing review"]', "Existing review", 1],
      ["scope", "Which surfaces?", '["Phone"]', "Desktop", 0],
      ["variants", "Which variant goes first?", '["Roomy first"]', "Roomy first", 1],
    ]);
    /* An amendment through the UPSERT adds one revision per question and refuses nothing. */
    putRow(db, "seat-decisions", roundId(42), { ...fixtureRound(42, { variants, questions: questionsWithVariants }),
      decision: fixtureDecision(at(43), { kind: "operator" }, [{ questionId: "place", options: [1] }, { questionId: "scope", options: [0] },
        { questionId: "variants", options: [0] }], { chosen: [1], revision: 2 }) });
    expect(count(db, "operator_decisions")).toBe(3);
    expect(count(db, "operator_decision_revisions")).toBe(6);
  } finally { db.close(); }
});

test("a revision is never updated, a live revision is never deleted, and an imported one may be", () => {
  const { db } = scratchState(roots);
  try {
    putRow(db, "seat-decisions", roundId(40), { ...fixtureRound(40), decision: fixtureDecision(at(1), { kind: "operator" },
      [{ questionId: "place", options: [0] }, { questionId: "scope", options: [0] }]) });
    expect(() => db.query("UPDATE operator_decision_revisions SET choice_json = '[]'").run()).toThrow("operator decision revisions are append-only");
    expect(() => db.query("DELETE FROM operator_decision_revisions").run()).toThrow("operator decision revisions are append-only");
    expect(() => db.query("UPDATE operator_decisions SET question = 'changed'").run()).toThrow("operator decision identity is fixed");
    db.query(`INSERT INTO operator_decision_revisions(revision_key, decision_id, source, answered_by, answered_via, outcome, choice_json, answered_at, recorded_at)
      VALUES ('imported', 'form:${roundId(40)}/place', 'migrated-seat', 'operator', 'unknown', 'chosen', '[]', '${at(0)}', '${at(0)}')`).run();
    expect(db.query("DELETE FROM operator_decision_revisions WHERE revision_key = 'imported'").run().changes).toBe(1);
    expect(count(db, "operator_decision_revisions")).toBe(2);
  } finally { db.close(); }
});

/* §3.4 hot path: the same synthetic data with and without the projection
   triggers. The three modes share a test runner timeout because together
   they execute 9,000 writes. The printed timings are descriptive. */
test("measurement: 1,000 task updates over 30 decided rounds and 1,000 seat-round decisions, before and after", () => {
  const answers = [{ questionId: "place", options: [0] }, { questionId: "scope", options: [1] }];
  const rounds = Array.from({ length: 30 }, (_, i) => ({ ...fixtureRound(100 + i, { taskId: "task-heavy" }), decision: fixtureDecision(at(i), { kind: "operator" }, answers) }));
  /* `cutover`: the import has not finished, so amendments also keep the
     answer they replace. `steady`: after the import, the state every later
     write runs in. */
  function measure(mode: "before" | "cutover" | "steady") {
    const { db } = scratchState(roots);
    try {
      db.exec("PRAGMA synchronous = OFF");
      if (mode === "before") for (const name of OPERATOR_DECISION_PROJECTION_TRIGGERS) db.exec(`DROP TRIGGER ${name}`);
      if (mode === "steady") db.exec(`INSERT INTO operator_decision_imports(source, version, cursor, scanned, heads, revisions, excluded_json, completed_at)
        VALUES ('task', 1, '', 0, 0, 0, '{}', '${CREATED}'), ('seat', 1, '', 0, 0, 0, '{}', '${CREATED}')`);
      putRow(db, "tasks", "t:task-heavy", { id: "task-heavy", project: "project-a", text: "note 0", prototypeReviews: rounds });
      putRow(db, "seat-decisions", roundId(200), fixtureRound(200));
      const time = (work: (i: number) => void) => {
        const start = performance.now();
        for (let i = 1; i <= 1_000; i += 1) work(i);
        return Math.round(performance.now() - start);
      };
      const taskEdits = time(i => putRow(db, "tasks", "t:task-heavy", { id: "task-heavy", project: "project-a", text: `note ${i}`, prototypeReviews: rounds }));
      const roundEdits = time(i => putRow(db, "tasks", "t:task-heavy", { id: "task-heavy", project: "project-a", text: "note", prototypeReviews:
        rounds.map((round, index) => index === 29 ? { ...round, decision: { ...round.decision, delivery: { ...round.decision.delivery, attempts: i } } } : round) }));
      const seatDecisions = time(i => putRow(db, "seat-decisions", roundId(200), { ...fixtureRound(200),
        decision: fixtureDecision(new Date(Date.parse(CREATED) + i * 1000).toISOString(), { kind: "operator" }, answers, { revision: i }) }));
      return { taskEdits, roundEdits, seatDecisions, revisions: count(db, "operator_decision_revisions") };
    } finally { db.close(); }
  }
  const before = measure("before");
  const cutover = measure("cutover");
  const steady = measure("steady");
  console.log(`[operator-decisions measurement] ${JSON.stringify({ sqlite: new Database(":memory:").query("SELECT sqlite_version() AS v").get(), unit: "ms per 1000 writes", before, cutover, steady })}`);
  expect(before.revisions).toBe(0);
  expect(cutover.revisions).toBe(30 * 2 + 1_000 * 2);
  expect(steady.revisions).toBe(30 * 2 + 1_000 * 2);
}, 30_000);
