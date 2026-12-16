import { expect, test } from "bun:test";

import { laneNeed } from "@/components/attention/needReason";
import { laneRouteKey, type AttentionRouteMark } from "@/lib/attention/routeTypes";
import { translate, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { TaskMotion } from "@/lib/tasks/motion";
import type { BoardTask } from "@/lib/tasks/types";

import { cardAnswers, cardState, cardStatePopover, cardStateText, formAnswerTarget, laneState, secondaryMergeStop } from "./cardState";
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

test("a form keeps its answer target beside a blocked integration on a different lane", () => {
  const form = routed(lane("form", "needs_decision"), "form", { form: { taskId: "t1", reviewId: "r1" } });
  const blocked = lane("merge", "completed", {
    cursor: null, merge: { state: "blocked", reason: "conflict with the base branch", blockedAt: iso(15), prNumber: 77 } as Pipeline["merge"],
  });
  const state = cardState(card([form, lane("build", "running"), blocked]), NOW / 1000)!;
  expect(state.subject).toMatchObject({ kind: "form", taskId: "t1", reviewId: "r1" });
  expect(cardAnswers(state)).toBe(true);
  expect(cardStateText(en, secondaryMergeStop(state)!, clock)).toBe("Merge blocked\nconflict with the base branch\nMerge queue");
  expect(secondaryMergeStop(cardState(card([blocked]), NOW / 1000))).toBeNull();
  blocked.dismissedAt = iso(3);
  expect(secondaryMergeStop(cardState(card([form, blocked]), NOW / 1000))).toBeNull();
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
  expect(cardStateText(en, state, clock)).toBe("Left open\nthe PR was closed\nMerge queue");
  expect(cardStateText(uk, state, clock)).toBe("Залишено відкритим\nPR закрито\nЧерга злиття");
});

test("pending and timed out checks keep their names in the tooltip across queue transitions", () => {
  const waiting = lane("wait", "completed", { cursor: null, merge: { state: "waiting-checks", requestedAt: iso(9),
    prNumber: 5, reason: "waiting for lint, build", seenChecks: ["lint", "build", "e2e"], updates: [] } as unknown as Pipeline["merge"] });
  const state = cardState(card([waiting]), NOW / 1000)!;
  expect(cardStateText(en, state, clock)).toBe("Waiting for checks\nRequired checks are still running\nMerge queue");
  expect(cardStateText(uk, state, clock)).toBe("Очікує на перевірки\nОбов’язкові перевірки ще тривають\nЧерга злиття");
  expect(cardStatePopover(en, state, "")).toContain("PR #5 · wait · lint · build");
  Object.assign(waiting.merge!, { state: "queued", reason: "PR readiness changed before merge dispatch: waiting for build" });
  expect(cardStateText(en, state, clock)).toContain("Required checks are still running");
  expect(cardStatePopover(en, state, "")).toContain(" · build");
  for (const reason of ["queued behind PR #4", "waiting for repository merge of PR #4", "waiting for merge readiness poll",
    "PR readiness changed before merge dispatch: waiting for checks to settle"]) {
    waiting.merge!.reason = reason;
    expect(cardStatePopover(en, state, "")).not.toMatch(/lint|build|#4|checks to settle/);
  }
  Object.assign(waiting.merge!, { state: "blocked", blockedAt: iso(4), reason: "the PR is a draft: waiting for build" });
  const stop = cardState(card([routed(waiting, "seat")]), NOW / 1000)!;
  expect(cardStateText(en, stop, clock)).toBe("Merge blocked\nRequired checks are still running\nMerge queue");
  expect(cardStatePopover(en, stop, "")).toContain(" · build");
  waiting.merge!.reason = "checks did not finish in 90 min: waiting for e2e";
  expect(cardStateText(en, stop, clock)).toBe("Merge blocked\nchecks did not finish in 90 min\nMerge queue");
  expect(cardStateText(uk, stop, clock)).toContain("перевірки не завершились за 90 хв");
  expect(cardStatePopover(uk, stop, "")).toContain(" · e2e");
});

test("a seat-routed merge leads with status and cause; the most urgent lane leads the card", () => {
  const blockedAt = iso(15);
  const merge = routed(lane("merge", "completed", {
    cursor: null, merge: { state: "blocked", reason: "conflict with the base branch", blockedAt, updatedAt: blockedAt, prNumber: 77, updates: [] } as unknown as Pipeline["merge"],
  }), "seat");
  const refresh = lane("refresh", "running", { runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", startedAt: iso(5) }] }] } as unknown as Partial<Pipeline>);
  const state = cardState(card([refresh, merge], { motion: motion("working") }), NOW / 1000)!;
  expect(state.owner).toBe("seat");
  expect(cardStateText(en, state, clock)).toBe("Merge blocked\nconflict with the base branch\nMerge queue");
  expect(state.lanes.map((entry) => entry.owner)).toEqual(["working", "seat"]);
});

test("work in flight says the card's motion; a merged lane confirms delivery; a card that has not started draws nothing", () => {
  const running = lane("run", "running", { runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", startedAt: iso(5) }] }] } as unknown as Partial<Pipeline>);
  const working = cardState(card([running], { motion: motion("working") }), NOW / 1000)!;
  expect(working.owner).toBe("working");
  expect(working.subject.kind).toBe("motion");
  expect(cardStateText(en, working, clock)).toBeNull();

  const merged = lane("done", "completed", { cursor: null, merge: { state: "merged", by: "auto-merge", mergedAt: iso(3), prNumber: 12, updates: [] } as unknown as Pipeline["merge"] });
  const done = cardState(card([merged], { motion: motion("done") }), NOW / 1000)!;
  expect(done.owner).toBe("done");
  expect(cardStateText(en, done, clock)).toBe("Merged\nMerge queue");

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
