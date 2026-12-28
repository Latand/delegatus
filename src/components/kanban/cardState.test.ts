import { expect, test } from "bun:test";

import { laneNeed } from "@/components/attention/needReason";
import { laneSummary } from "@/lib/boardSummary";
import { laneMergeUnsettled } from "@/components/pipelines/pipelineBlockModel";
import { laneRouteKey, type AttentionRouteMark } from "@/lib/attention/routeTypes";
import { translate, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { TaskMotion } from "@/lib/tasks/motion";
import type { BoardTask } from "@/lib/tasks/types";

import { cardAnswers, cardCheckLane, cardState, cardStateText, formAnswerTarget, laneState } from "./cardState";
import type { KanbanCard } from "./kanbanModel";

/*
 * docs/design/calm-task-cards-build.md §5: one owner per lane and per card,
 * from the route the server stamps and the need the client reads, and the
 * state line's one sentence in the operator's words.
 */

const NOW = Date.parse("2026-10-12T12:00:00Z");
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const en: TFunction = ((key: string, params?: Record<string, unknown>) => translate("en", key as never, params as never)) as TFunction;
const uk: TFunction = ((key: string, params?: Record<string, unknown>) => translate("uk", key as never, params as never)) as TFunction;
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

const lane = (id: string, state: Pipeline["state"], extra: Partial<Pipeline> = {}): Pipeline => ({
  id, task: `Lane ${id}`, taskIds: ["t1"], project: "project-a", state, createdAt: iso(120), closedAt: null, stateDetail: null,
  stages: [{ id: "build", kind: "run", next: null, onFail: null }], cursor: { stageId: "build" }, srcConversationId: "conversation_seat",
  runs: [{ stageId: "build", attempts: [{ n: 1, state: "failed", startedAt: iso(40), completedAt: iso(30), error: "committing the passed stage: fatal: index.lock exists" }] }],
  ...extra,
}) as unknown as Pipeline;

const routed = (pipeline: Pipeline, owner: AttentionRouteMark["owner"], extra: Partial<AttentionRouteMark> = {}): Pipeline => {
  pipeline.attentionRoute = { key: laneRouteKey(pipeline, pipeline.state === "completed" ? "lane-merge" : "lane-decision"), owner, ...(owner === "seat" ? { seat: "conversation_seat" } : {}), ...extra };
  return pipeline;
};

const motion = (key: TaskMotion["key"]): TaskMotion => ({ key, reason: null, since: null, holdStillSet: false, due: false });

/* A lane's stop is never a card's reason (`kanbanModel`): «Needs you» holds forms only. */
function card(pipelines: Pipeline[], extra: Partial<KanbanCard> = {}): KanbanCard {
  return {
    needsYou: false, reasons: [], members: [], task: { id: "t1" } as BoardTask, motion: motion("stopped"),
    pipelines: pipelines.map((pipeline) => ({ pipeline })),
    ...extra,
  } as unknown as KanbanCard;
}

test.each(["internal", "remote-branch", undefined] as const)("the card waits for publication of the accepted head (%s)", publication => {
  const pipeline = lane("local", "completed", { cursor: null, closedAt: iso(2), baseRef: "b".repeat(40),
    lastPassedCommit: "a".repeat(40), publishedCommit: null, publication });
  const attempt = pipeline.runs[0]!.attempts[0]!;
  attempt.state = "passed";
  attempt.error = null;
  attempt.effectiveRole = { engine: "codex", model: "fixture", effort: "high", access: "read-write", roleId: "builder", promptScaffold: null };
  const read = () => cardState(card([pipeline], { motion: motion("done") }), NOW / 1000)!;
  for (const published of [null, pipeline.baseRef]) {
    pipeline.publishedCommit = published;
    const state = read();
    expect(state.owner).toBe("waiting");
    expect(laneMergeUnsettled(pipeline)).toBe(true);
    for (const t of [en, uk]) expect(cardStateText(t, state, clock)).toContain(t("taskHistory.unpublished"));
    expect(cardAnswers(state)).toBe(false);
  }
  pipeline.publishedCommit = pipeline.lastPassedCommit;
  expect(read().owner).toBe("done");
  expect(laneMergeUnsettled(pipeline)).toBe(false);
  pipeline.publishedCommit = null;
  attempt.effectiveRole.access = "read-only";
  expect(read().owner).toBe("done");
});

test("a board summary keeps verified publication after omitting the operation result", () => {
  const sha = "a".repeat(40);
  const pipeline = lane("owner", "completed", { cursor: null, closedAt: iso(2), baseRef: "b".repeat(40), lastPassedCommit: sha,
    delivery: { target: { repository: "repo-fixture", remote: "origin", branch: "refs/heads/topic" },
      disposition: "owner", publish: "disabled", active: false, ownerId: "owner", epoch: 2, journal: [],
      operation: { id: "publish", epoch: 1, sha, state: "settled", result: { ok: true, remote: "published", sha } } } });
  expect(laneState(laneSummary(pipeline)).owner).toBe("waiting");
  pipeline.delivery!.operation!.epoch = 2;
  const summary = laneSummary(pipeline);
  expect(summary.delivery!.operation!.result).toBeUndefined();
  expect(laneState(summary).owner).toBe("done");
  expect(laneState({ ...summary, lastPassedCommit: "c".repeat(40) }).owner).toBe("waiting");
});

test("the summary names the holder only when the lane status is out of view", () => {
  const held = lane("wait", "completed", { cursor: null, mergeHeldBy: "project seat" });
  const state = cardState(card([held]), NOW / 1000)!;
  for (const t of [en, uk]) {
    expect(cardStateText(t, state, clock)).toBe(t("pipelineBlock.merge.heldSeat"));
    expect(cardStateText(t, state, clock, true)).toBe(t("kanban.motion.waiting"));
  }
});

test("a stop routed to the seat is the orchestrator's, in plain words, and offers no «Answer»", () => {
  const state = cardState(card([routed(lane("commit", "needs_decision"), "seat")]), NOW / 1000)!;
  expect(state.owner).toBe("seat");
  expect(state.subject.kind).toBe("lane");
  expect(cardStateText(en, state, clock)).toBe("The orchestrator is on it: the build commit failed");
  expect(cardStateText(uk, state, clock)).toBe("Оркестратор розбирається: коміт «build» не вдався");
  expect(cardAnswers(state)).toBe(false);
});

test("a stop no form and no seat takes waits in grey with its reason, and offers no «Answer»", () => {
  const stopped = lane("commit", "needs_decision");
  expect(laneNeed(stopped)?.cleared).toBeNull();
  const state = cardState(card([stopped]), NOW / 1000)!;
  expect(state.owner).toBe("waiting");
  expect(state.subject.kind).toBe("lane");
  expect(cardStateText(en, state, clock)).toBe("Lane on hold: the build commit failed");
  expect(cardStateText(uk, state, clock)).toBe("Лінія стоїть: коміт «build» не вдався");
  expect(cardAnswers(state)).toBe(false);
});

test("a wait the seat escalated to a decision form is the operator's, and names the form", () => {
  const pipeline = routed(lane("form", "needs_decision"), "form", { form: { taskId: "t1", reviewId: "r1" } });
  const task = { id: "t1", prototypeReview: { latestReviewId: "r1", waitingReviewId: "r1", title: "Keep the panel or drop it?", rounds: 1, createdAt: iso(10) } } as unknown as BoardTask;
  const state = cardState(card([pipeline], { task }), NOW / 1000)!;
  expect(state.owner).toBe("you");
  expect(state.subject).toEqual({ kind: "form", taskId: "t1", reviewId: "r1", title: "Keep the panel or drop it?" });
  expect(cardStateText(uk, state, clock)).toBe("Потрібна ваша відповідь: Keep the panel or drop it?");
  expect(cardAnswers(state)).toBe(true);
});

test("a wait escalated to the seat's own taskless decision form stays the operator's and opens the seat decision", () => {
  const pipeline = routed(lane("form", "needs_decision"), "form", { form: { taskId: null, reviewId: "seat-r1" } });
  const state = cardState(card([pipeline], { needsYou: true, reasons: [] }), NOW / 1000)!;
  expect(state.owner).toBe("you");
  expect(state.subject).toEqual({ kind: "form", taskId: null, reviewId: "seat-r1", title: null });
  expect(cardAnswers(state)).toBe(true);
  const subject = state.subject as Extract<typeof state.subject, { kind: "form" }>;
  expect(formAnswerTarget(subject, "project-a")).toEqual({ kind: "seat-decision", project: "project-a", reviewId: "seat-r1", from: "card" });
  expect(formAnswerTarget({ ...subject, taskId: "t1", reviewId: "r1" }, "project-a")).toEqual({ kind: "prototype-review", taskId: "t1", reviewId: "r1", from: "card" });
});

test("an automatic retry waits with its time; a cleared stop says who cleared it", () => {
  const resumeAt = new Date(NOW + 45 * 60_000).toISOString();
  const retry = routed(lane("retry", "needs_decision", {
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "needs_decision", startedAt: iso(20), providerWait: { stageRetry: { controlGeneration: null, detail: "quota" }, resumeAt } }] }],
  } as unknown as Partial<Pipeline>), "system");
  const waiting = cardState(card([retry]), NOW / 1000)!;
  expect(waiting.owner).toBe("waiting");
  expect(cardStateText(en, waiting, clock)).toBe(`Waiting for the account limit · retry at ${clock(Date.parse(resumeAt))}`);

  const blockedAt = iso(50);
  const cleared = lane("closed-pr", "completed", {
    cursor: null,
    merge: { state: "blocked", reason: "the PR was closed", blockedAt, updatedAt: blockedAt, prNumber: 41, updates: [] } as unknown as Pipeline["merge"],
    dismissedAt: iso(20), dismissedBy: { kind: "manager", conversationId: "conversation_seat", role: null },
  });
  const state = cardState(card([cleared]), NOW / 1000)!;
  expect(state.owner).toBe("waiting");
  expect(cardStateText(en, state, clock)).toBe("Stopped · cleared (orchestrator)");
  expect(cardStateText(uk, state, clock)).toBe("Зупинилось · знято (оркестратор)");
});

test("the card puts check status before the unmet requirements in both languages", () => {
  const waiting = lane("wait", "completed", { cursor: null, merge: { state: "waiting-checks", requestedAt: iso(9),
    prNumber: 5, reason: "waiting for lint, build", updates: [] } as unknown as Pipeline["merge"] });
  const state = cardState(card([waiting]), NOW / 1000)!;
  expect(cardStateText(en, state, clock)).toBe("Waiting for PR #5 checks · lint, build");
  expect(cardStateText(uk, state, clock)).toBe("Чекає перевірок PR #5 · lint, build");
  expect(cardCheckLane(state)).toBe("wait");
  Object.assign(waiting.merge!, { state: "queued", reason: "PR readiness changed before merge dispatch: waiting for ci" });
  expect(cardStateText(en, state, clock)).toBe("Waiting for PR #5 checks · ci");
  expect(cardStateText(uk, state, clock)).toBe("Чекає перевірок PR #5 · ci");
  for (const reason of ["queued behind PR #4", "waiting for repository merge of PR #4", "waiting for merge readiness poll",
    "PR readiness changed before merge dispatch: waiting for checks to settle"]) {
    waiting.merge!.reason = reason;
    expect(cardStateText(en, state, clock)).toBe("Waiting for PR #5 checks");
    expect(cardCheckLane(state)).toBeNull();
  }
  Object.assign(waiting.merge!, { state: "waiting-checks", reason: "waiting for checks to settle" });
  expect(cardStateText(en, state, clock)).toBe("Waiting for PR #5 checks");
  Object.assign(waiting.merge!, { state: "blocked", blockedAt: iso(4), reason: "the PR is a draft: waiting for build" });
  const stop = cardState(card([routed(waiting, "seat")]), NOW / 1000)!;
  expect(cardStateText(en, stop, clock)).toContain("merge stopped: the PR is a draft · Required checks pending · build");
  expect(cardCheckLane(stop)).toBe("wait");
  waiting.merge!.reason = "checks did not finish in 90 min: waiting for e2e";
  expect(cardStateText(en, stop, clock)).toContain("checks did not finish in 90 min · e2e");
  expect(cardStateText(uk, stop, clock)).toContain("перевірки не завершились за 90 хв · e2e");
});

test("a seat-routed merge names its PR and reason; the most urgent lane leads the card", () => {
  const blockedAt = iso(15);
  const merge = routed(lane("merge", "completed", {
    cursor: null, merge: { state: "blocked", reason: "conflict with the base branch", blockedAt, updatedAt: blockedAt, prNumber: 77, updates: [] } as unknown as Pipeline["merge"],
  }), "seat");
  const refresh = lane("refresh", "running", { runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", startedAt: iso(5) }] }] } as unknown as Partial<Pipeline>);
  const state = cardState(card([refresh, merge], { motion: motion("working") }), NOW / 1000)!;
  expect(state.owner).toBe("seat");
  expect(cardStateText(en, state, clock)).toBe("The orchestrator is on it: PR #77 merge stopped: conflict with the base branch");
  expect(state.lanes.map((entry) => entry.owner)).toEqual(["working", "seat"]);
});

test("work in flight says the card's motion; a merged lane says its PR; a card that has not started draws nothing", () => {
  const running = lane("run", "running", { runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", startedAt: iso(5) }] }] } as unknown as Partial<Pipeline>);
  const working = cardState(card([running], { motion: motion("working") }), NOW / 1000)!;
  expect(working.owner).toBe("working");
  expect(working.subject.kind).toBe("motion");
  expect(cardStateText(en, working, clock)).toBeNull();

  const merged = lane("done", "completed", { cursor: null, merge: { state: "merged", by: "auto-merge", mergedAt: iso(3), prNumber: 12, updates: [] } as unknown as Pipeline["merge"] });
  const done = cardState(card([merged], { motion: motion("done") }), NOW / 1000)!;
  expect(done.owner).toBe("done");
  expect(cardStateText(en, done, clock)).toBe("PR #12 merged");

  expect(cardState(card([], { motion: motion("not-started") }), NOW / 1000)).toBeNull();
});

test("a lane's owner follows §5.1's table", () => {
  expect(laneState(lane("paused", "paused")).owner).toBe("waiting");
  expect(laneState(lane("prov", "provisioning")).owner).toBe("working");
  expect(laneState(lane("disk", "provisioning", { stateDetail: "waiting for disk space: 2 GB free" })).owner).toBe("waiting");
  expect(laneState(lane("closed", "closed", { closedAt: iso(1) })).owner).toBe("done");
  const checks = lane("checks", "completed", { cursor: null, merge: { state: "waiting-checks", requestedAt: iso(9), prNumber: 5, updates: [] } as unknown as Pipeline["merge"] });
  expect(laneState(checks).owner).toBe("waiting");
  expect(laneState(lane("open", "needs_decision")).owner).toBe("waiting");
});

test("a message stuck in delivery is named as what it is, owes no answer, and yields to an ask beside it", () => {
  const verifier = { path: "/fixture/verifier.jsonl", durableLineage: { kind: "spawn", role: "verifier", memberships: [] } };
  const delivery = { subject: "conversation", kind: "delivery", key: "delivery-1", file: verifier, reason: { kind: "delivery", id: "delivery-1", header: null }, since: NOW / 1000 - 600 };
  const stuck = cardState(card([], { reasons: [delivery] as never, needsYou: false, motion: motion("working") }), NOW / 1000)!;
  expect(stuck.owner).toBe("waiting");
  expect(stuck.subject.kind).toBe("fault");
  expect(cardStateText(en, stuck, clock)).toBe("Message not delivered · Verifier");
  expect(cardStateText(uk, stuck, clock)).toBe("Повідомлення не доставлено · Верифікатор");
  expect(cardAnswers(stuck)).toBe(false);
  const question = { subject: "conversation", kind: "question", key: "ask-1", file: verifier, reason: { kind: "question", id: "ask-1", header: "Unit" }, since: NOW / 1000 - 300 };
  const both = cardState(card([], { reasons: [delivery, question] as never, needsYou: true }), NOW / 1000)!;
  expect(both.owner).toBe("you");
  expect(both.subject.kind === "conversation" && both.subject.need.kind).toBe("question");
  expect(cardAnswers(both)).toBe(true);
});

/* #5088: a stage's question the lane's own form answers, and the accepted answer waiting for its launch. */
const asked = (extra: Partial<Pipeline> = {}): Pipeline => lane("ask", "needs_decision", {
  stages: [{ id: "implement", kind: "run", next: null, onFail: null, role: { roleId: "builder" } }] as never,
  cursor: { stageId: "implement", state: "needs_decision" } as never,
  runs: [{ stageId: "implement", attempts: [{ n: 1, state: "needs_decision", startedAt: iso(40), completedAt: iso(12), verdict: { status: "needs_decision", findings: [] }, report: { summary: "Ship it unsigned?" } }] }] as never,
  ...extra,
});
const answeredLane = (state: string): Pipeline => {
  const pipeline = asked({ state: "running", cursor: { stageId: "implement", state: "pending" } as never });
  pipeline.decisionAnswers = [{ clientRequestId: "board-answer-1", expectedRevision: "a".repeat(64), stageId: "implement", attempt: 1, nextAttempt: 2, question: "Ship it unsigned?", answer: "Yes.", actor: { kind: "operator" }, at: iso(1) }] as never;
  pipeline.runs[0]!.attempts.push({ n: 2, state, decisionAnswerId: "board-answer-1" } as never);
  return pipeline;
};

test("a stage's question with no seat is the operator's, under the stage's own name, and «Answer» opens the card", () => {
  const state = cardState(card([asked()]), NOW / 1000)!;
  expect(state.owner).toBe("you");
  expect(state.subject.kind === "lane" && state.subject.lane.answer).toBe("question");
  expect(cardStateText(en, state, clock)).toBe("Needs your answer: Implement asked a question");
  expect(cardStateText(uk, state, clock)).toBe("Потрібна ваша відповідь: «Implement» поставив питання");
  expect(cardAnswers(state)).toBe(true);
});

test("a question the seat holds stays the seat's", () => {
  expect(cardState(card([routed(asked(), "seat")]), NOW / 1000)!.owner).toBe("seat");
});

test("an accepted answer waiting for its launch names the wait, and the lane is not working", () => {
  const waiting = answeredLane("pending");
  expect(laneState(waiting)).toMatchObject({ owner: "waiting", answer: "delivery" });
  const state = cardState(card([waiting]), NOW / 1000)!;
  expect(state.owner).toBe("waiting");
  expect(cardStateText(en, state, clock)).toBe("Waiting to launch with your answer: Implement");
  expect(cardStateText(uk, state, clock)).toBe("Чекає запуску з вашою відповіддю: Implement");
  /* Spawning, the stage launches with it: the lane works again. */
  expect(laneState(answeredLane("spawning")).owner).toBe("working");
});
