import { expect, test } from "bun:test";

import type { BoardTask } from "@/lib/tasks/types";

import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { taskForResponse, prototypeReviewNotices, prototypeReviewSummary, withPrototypeReviewSummaries } from "./read";
import { prototypeRoundsSuperseded, prototypeRoundMetadata } from "./model";
import type { PrototypeReviewRound } from "./types";

function round(id: string, title: string, createdAt: string, decided: boolean): PrototypeReviewRound {
  return {
    id, title, taskId: "task-links", project: "project-a", createdAt, source: { conversationId: null }, publicationKey: id, inputDigest: id,
    variants: [{ number: 1, name: "Arrows", description: "An arrow after every link.", frames: [], videos: [] }],
    ...(decided ? { decision: { chosen: [1], comment: "Smaller.", at: createdAt, delivery: { state: "sent" as const, clientMessageId: id, conversationId: null, text: "" } } } : {}),
  };
}

const task = (prototypeReviews: PrototypeReviewRound[]): BoardTask => ({
  id: "task-links", project: "project-a", status: "assigned", placement: "unplaced", text: "Repair old links in the release notes\nThe arrows are too large.",
  assignments: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", prototypeReviews,
}) as BoardTask;

test("the notice names the task, and the waiting round's own title rides second", () => {
  const [notice] = prototypeReviewNotices([task([round("r-1", "Release notes links", "2026-10-02T00:00:00Z", false)])]);
  expect(notice).toMatchObject({ title: "Repair old links in the release notes", roundTitle: "Release notes links", reviewId: "r-1" });
});

const ids = (rounds: PrototypeReviewRound[]) => rounds.map(r => [r.id, prototypeRoundsSuperseded(rounds).get(r.id) ?? null]);

test("two rounds with the newer decided: nothing waits, and the older undecided round is superseded by the newer", () => {
  const rounds = [round("r-old", "Release notes links", "2026-10-02T00:00:00Z", false), round("r-new", "Release notes links, smaller arrows", "2026-10-03T00:00:00Z", true)];
  expect(prototypeReviewSummary(rounds)?.waitingReviewId).toBeNull();
  expect(prototypeReviewNotices([task(rounds)])).toEqual([]);
  expect(prototypeReviewNotices(withPrototypeReviewSummaries([task(rounds)]))).toEqual([]);
  expect(ids(rounds)).toEqual([["r-old", "r-new"], ["r-new", null]]);
});

test("the older round decided and a newer one undecided: the newer waits, nothing is superseded", () => {
  const rounds = [round("r-old", "Release notes links", "2026-10-02T00:00:00Z", true), round("r-new", "Release notes links, smaller arrows", "2026-10-03T00:00:00Z", false)];
  expect(prototypeReviewSummary(rounds)?.waitingReviewId).toBe("r-new");
  const [notice] = prototypeReviewNotices([task(rounds)]);
  expect(notice).toMatchObject({ reviewId: "r-new", roundTitle: "Release notes links, smaller arrows" });
  expect(ids(rounds)).toEqual([["r-old", null], ["r-new", null]]);
});

test("three rounds with the middle decided: only the newest waits, the oldest is superseded by the middle one", () => {
  const rounds = [round("r-1", "One", "2026-10-02T00:00:00Z", false), round("r-2", "Two", "2026-10-03T00:00:00Z", true), round("r-3", "Three", "2026-10-04T00:00:00Z", false)];
  expect(prototypeReviewSummary(rounds)?.waitingReviewId).toBe("r-3");
  expect(prototypeReviewNotices([task(rounds)]).map(notice => notice.reviewId)).toEqual(["r-3"]);
  expect(ids(rounds)).toEqual([["r-1", "r-2"], ["r-2", null], ["r-3", null]]);
});

test("a summary an older installation replicated, still naming a round a later decision retired, waits for nothing here", () => {
  const rounds = [round("r-old", "Release notes links", "2026-10-02T00:00:00Z", false), round("r-new", "Release notes links, smaller arrows", "2026-10-03T00:00:00Z", true)];
  const stale = { ...prototypeReviewSummary(rounds)!, waitingReviewId: "r-old" };
  const remote = { ...task([]), prototypeReviews: undefined, prototypeReviewReplica: { summary: stale, rounds: [] } } as BoardTask;
  expect(prototypeReviewNotices([remote])).toEqual([]);
  expect(withPrototypeReviewSummaries([remote])[0]!.prototypeReview?.waitingReviewId).toBeNull();
  expect(prototypeReviewNotices([{ ...task([]), prototypeReviews: undefined, prototypeReview: stale } as BoardTask])).toEqual([]);
});


test("an open round another installation answers is no form here: the board's summary says so and no notice counts it", () => {
  const waiting = [round("r-remote", "Release notes links", "2026-10-02T00:00:00Z", false)];
  const summary = prototypeReviewSummary(waiting)!;
  /* The linked install's replica: its summary still names the waiting round. */
  const replica = { ...task([]), prototypeReviews: undefined, machine: "a".repeat(8) + "-0000-4000-8000-" + "b".repeat(12),
    prototypeReviewReplica: { summary, rounds: [] } } as unknown as BoardTask;
  const [board] = withPrototypeReviewSummaries([replica]);
  expect(board!.prototypeReview).toMatchObject({ waitingReviewId: "r-remote", elsewhere: true });
  expect(prototypeReviewNotices([board as BoardTask])).toEqual([]);
  /* The same round held here still waits, and counts once. */
  const [local] = withPrototypeReviewSummaries([task(waiting)]);
  expect(local!.prototypeReview?.elsewhere).toBeUndefined();
  expect(prototypeReviewNotices([local as BoardTask]).map(notice => notice.reviewId)).toEqual(["r-remote"]);
});

test("questionnaire summaries and notices ask for answers and record an answered decision", () => {
  const questions = [{ id: "first", text: "Where?", options: [{ label: "Here", recommended: true }, { label: "There" }] }];
  const questionRound = { ...round("a", "Before work", "2026-10-01T00:00:00Z", false), variants: [], questions };
  const summary = prototypeReviewSummary([questionRound]);
  expect(summary?.asks).toBe("questions");
  const board = () => withPrototypeReviewSummaries([task([questionRound])], new Map())[0]!;
  expect(board().prototypeReview).toMatchObject({ title: "Before work", firstQuestion: "Where?" });
  expect(board()).not.toHaveProperty("prototypeReviews");
  expect(taskForResponse({ headers: new Headers({ [VIEWER_SPAWN_CAPABILITY_HEADER]: "present" }) }, task([questionRound]))).not.toHaveProperty("prototypeReview");
  questions[0]!.text = "a".repeat(239) + "🌼end";
  expect(board().prototypeReview?.firstQuestion).toEqual("a".repeat(239) + "🌼");
  expect(prototypeReviewNotices([task([questionRound])])[0]?.asks).toBe("questions");
  questionRound.decision = { chosen: [], answers: [{ questionId: "first", options: [0] }], comment: "", at: questionRound.createdAt, delivery: { state: "sent", text: "", conversationId: null, clientMessageId: "answer" } };
  expect(board().prototypeReview?.firstQuestion).toBeUndefined();
  expect(prototypeReviewSummary([questionRound])?.decision).toMatchObject({ answered: true, chosen: [] });
  expect(prototypeReviewNotices([task([questionRound])])).toEqual([]);
});

test("a covered waiting round leaves the attention queue, undo and a newer round ask again", () => {
  const held = task([round("review-a", "Layout", "2026-10-02T00:00:00Z", false)]);
  const record = { kind: "prototype" as const, taskId: held.id, subject: "prototype:review-a", conversationId: null, path: null,
    at: "2026-10-03T00:00:00Z", by: { kind: "operator" as const }, reason: null, reasonId: null };
  const index = new Map([[record.subject, record]]);
  const covered = withPrototypeReviewSummaries([held], index);
  expect(covered[0]!.prototypeReview?.waitingDismissal).toEqual({ at: record.at, by: record.by });
  expect(prototypeReviewNotices(covered)).toEqual([]);
  expect(prototypeReviewNotices(withPrototypeReviewSummaries([held], new Map()))).toHaveLength(1);
  held.prototypeReviews!.push(round("review-b", "Next", "2026-10-04T00:00:00Z", false));
  expect(prototypeReviewNotices(withPrototypeReviewSummaries([held], index))[0]!.reviewId).toBe("review-b");
});


test("rejection survives summary and metadata while critic provenance stays local", () => {
  const review = round("r-rejected", "Redo", "2026-10-12T10:00:00Z", true);
  review.decision!.chosen = []; review.decision!.rejected = true;
  review.critic = { pipelineId: "lane", stageId: "critic", attempt: 1, outcome: "passed" };
  expect(prototypeReviewSummary([review])?.decision).toMatchObject({ chosen: [], rejected: true, comment: "Smaller." });
  const metadata = prototypeRoundMetadata(review);
  expect(metadata.decision?.rejected).toBe(true); expect(metadata).not.toHaveProperty("critic");
});

test("native association kernel and record proof stays outside round presentation metadata", () => {
  const held = round("native", "Approve external Claude", "2026-10-15T09:00:00Z", false);
  held.nativeAssociation = { home: "/fixture/claude", pid: 42, processIdentity: "42:100", domain: "fixture", sessionId: "fixture", transcript: "/fixture/transcript.jsonl", recordIdentity: { pid: 42, sessionId: "fixture", procStart: "100", pidDomain: "private-record-proof", startedAt: 1, kind: "interactive" }, generationProof: "private-writer-proof", conversationId: "conversation_native", cwd: "/fixture/project", startedAt: 1 };
  const view = prototypeRoundMetadata(held);
  expect(view).not.toHaveProperty("nativeAssociation");
  expect(JSON.stringify(view)).not.toContain("private-record-proof"); expect(JSON.stringify(view)).not.toContain("private-writer-proof");
});
