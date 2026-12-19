import { expect, test } from "bun:test";

import type { ClearedNeed } from "@/components/attention/needReason";
import type { Pipeline } from "@/lib/pipelines/types";

import { pastAttempts, type PastAttempt } from "./pipelineGraph";
import { foldChronology, taskChronology, type ChronologyEntry } from "./taskChronologyModel";

/*
 * docs/design/calm-task-cards-build.md §3: a task's events in order, from
 * records the board already holds, restarts folded, the latest eight shown,
 * and a lane's stop never hidden under «Earlier».
 */

const T0 = Date.parse("2026-10-12T08:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const ms = (minutes: number) => T0 + minutes * 60_000;

type Attempt = Record<string, unknown>;
const attempt = (n: number, state: string, start: number, end: number | null, extra: Attempt = {}): Attempt => ({
  n, state, startedAt: at(start), completedAt: end === null ? null : at(end), error: null, verdict: null, report: null,
  agentPath: `/fixture/${n}-${start}.jsonl`, conversationId: `conversation_${n}_${start}`, flowId: null, ...extra,
});

const lane = (id: string, extra: Partial<Pipeline>): Pipeline => ({
  id, task: `Lane ${id}`, taskIds: ["t1"], project: "project-a", state: "running", createdAt: at(0), closedAt: null, stateDetail: null,
  stages: [{ id: "build", kind: "run", next: "review", onFail: null }, { id: "review", kind: "run", next: null, onFail: null }],
  cursor: null, runs: [],
  ...extra,
}) as unknown as Pipeline;

const chronology = (pipelines: Pipeline[], extra: { cleared?: ClearedNeed[]; past?: PastAttempt[] } = {}) => taskChronology({
  taskCreatedAt: at(-5),
  pipelines,
  past: extra.past ?? pastAttempts(pipelines, new Map()),
  cleared: extra.cleared ?? [],
  seatConversationIds: ["conversation_seat"],
});

const kinds = (entries: readonly ChronologyEntry[]) => entries.map((entry) => entry.kind);

test("attempts, answers, pauses and the lane's stop read oldest first, and the stop carries the record's words", () => {
  const pipeline = lane("one", {
    state: "needs_decision",
    cursor: { stageId: "review" } as Pipeline["cursor"],
    pausedAt: at(25), resumedAt: at(27),
    runs: [
      { stageId: "build", attempts: [attempt(1, "passed", 10, 20)] },
      { stageId: "review", attempts: [
        attempt(1, "failed", 21, 24, { verdict: { status: "fail", findings: ["P1 — one", "P2 — two"] } }),
        attempt(2, "failed", 30, 34, { error: "committing the passed stage: fatal: index.lock exists · Viewer publication reserved for execution outside the mutation lease" }),
      ] },
    ] as unknown as Pipeline["runs"],
    decisionAnswers: [{ clientRequestId: "a1", expectedRevision: "r", stageId: "review", attempt: 1, nextAttempt: 2, question: "q", answer: "a", actor: { kind: "agent", role: null, conversationId: "conversation_seat" }, at: at(29) }],
  });
  const entries = chronology([pipeline]);
  expect(kinds(entries)).toEqual(["task-created", "attempt-passed", "attempt-failed", "lane-paused", "lane-resumed", "decision-answered", "attempt-stopped"]);
  const failed = entries.find((entry) => entry.kind === "attempt-failed")!;
  expect(failed.count).toBe(2);
  expect(failed.conversation).toEqual({ path: "/fixture/1-21.jsonl", conversationId: "conversation_1_21" });
  expect(entries.find((entry) => entry.kind === "decision-answered")?.actor).toBe("seat");
  const stop = entries.at(-1)!;
  expect(stop).toMatchObject({ kind: "attempt-stopped", stop: true, stopKind: "commit", stageId: "review", attempt: 2, atMs: ms(34) });
  /* The publication reservation's note says nothing to a person. */
  expect(stop.detail).toBe("committing the passed stage: fatal: index.lock exists");
});

test("an answered question reads as the stage stopping on its question; one routed along the fail edge keeps its findings", () => {
  const asked = attempt(1, "needs_decision", 10, 20, { verdict: { status: "needs_decision", findings: [] }, report: { summary: "Ship unsigned?" } });
  const answered = lane("asked", {
    runs: [{ stageId: "build", attempts: [asked, attempt(2, "pending", 22, null, { startedAt: null, decisionAnswerId: "a1" })] }] as unknown as Pipeline["runs"],
    decisionAnswers: [{ clientRequestId: "a1", expectedRevision: "r", stageId: "build", attempt: 1, nextAttempt: 2, question: "Ship unsigned?", answer: "Yes", actor: { kind: "operator" }, at: at(22) }],
  });
  const entries = chronology([answered]);
  expect(kinds(entries)).toEqual(["task-created", "attempt-stopped", "decision-answered"]);
  const stopped = entries[1]!;
  expect(stopped).toMatchObject({ kind: "attempt-stopped", stopKind: "question", stageId: "build", attempt: 1, atMs: ms(20) });
  /* It is history, never the lane's current stop. */
  expect(stopped.stop).toBeUndefined();

  const routed = lane("routed", {
    runs: [{ stageId: "build", attempts: [
      attempt(1, "needs_decision", 10, 20, { decisionRequested: true, verdict: { status: "needs_decision", findings: ["P1 — one"] } }),
      attempt(2, "running", 21, null),
    ] }] as unknown as Pipeline["runs"],
  });
  expect(kinds(chronology([routed]))).toEqual(["task-created", "attempt-failed", "attempt-running"]);
});

test("a run of restarts cutting one stage folds into one entry with its count; a lost host is its own", () => {
  const cut = (n: number, start: number) => attempt(n, "failed", start, start + 1, { error: "interrupted by a Delegatus restart" });
  const pipeline = lane("cuts", {
    runs: [{ stageId: "build", attempts: [cut(1, 10), cut(2, 12), cut(3, 14), attempt(4, "failed", 16, 17, { error: "stage host was lost while its turn was open" }), attempt(5, "running", 18, null)] }] as unknown as Pipeline["runs"],
  });
  const entries = chronology([pipeline]);
  expect(kinds(entries)).toEqual(["task-created", "attempt-cut", "attempt-lost", "attempt-running"]);
  expect(entries[1]).toMatchObject({ count: 3, atMs: ms(15) });
});

test("a merge's queue, updates, stop and clearing, and a cleared conversation reason, take their places", () => {
  const pipeline = lane("merge", {
    state: "completed",
    runs: [{ stageId: "build", attempts: [attempt(1, "passed", 1, 5)] }] as unknown as Pipeline["runs"],
    merge: { state: "blocked", reason: "the PR was closed", prNumber: 9, requestedAt: at(6), updates: [{ requestedAt: at(8), head: null }], blockedAt: at(10), updatedAt: at(10), mergedAt: null, by: null } as unknown as Pipeline["merge"],
    dismissedAt: at(12), dismissedBy: { kind: "manager", conversationId: "conversation_seat", role: null },
  });
  const cleared = [{ need: { subject: "conversation", key: "ask-1" }, at: ms(13) / 1000, by: { kind: "operator" } }] as unknown as ClearedNeed[];
  const entries = chronology([pipeline], { cleared });
  expect(kinds(entries)).toEqual(["task-created", "attempt-passed", "merge-queued", "merge-updated", "merge-stopped", "lane-cleared", "need-cleared"]);
  expect(entries.find((entry) => entry.kind === "merge-stopped")).toMatchObject({ stop: true, prNumber: 9, mergeReason: "the PR was closed" });
  expect(entries.find((entry) => entry.kind === "lane-cleared")?.actor).toBe("seat");
  expect(entries.find((entry) => entry.kind === "need-cleared")?.actor).toBe("operator");
});

test("two lanes each say when they started; a merged lane says who merged it; a closed one that it closed", () => {
  const first = lane("first", { state: "completed", runs: [{ stageId: "build", attempts: [attempt(1, "passed", 1, 3)] }] as unknown as Pipeline["runs"], merge: { state: "merged", by: "auto-merge", prNumber: 3, requestedAt: at(4), updates: [], mergedAt: at(6), blockedAt: null, updatedAt: at(6), reason: null } as unknown as Pipeline["merge"] });
  const second = lane("second", { createdAt: at(7), state: "closed", closedAt: at(9), runs: [{ stageId: "build", attempts: [attempt(1, "skipped", 8, 8)] }] as unknown as Pipeline["runs"] });
  expect(kinds(chronology([first, second]))).toEqual(["task-created", "lane-started", "attempt-passed", "merge-queued", "merge-merged", "lane-started", "attempt-skipped", "lane-closed"]);
});

test("the fold shows the latest eight behind «Earlier · N», and a stop under the fold is pulled out first", () => {
  /* The first lane stopped early; the second lane's work pushes the stop under the fold. */
  const stopped = lane("stopped", {
    state: "needs_decision", cursor: { stageId: "build" } as Pipeline["cursor"],
    runs: [{ stageId: "build", attempts: [attempt(1, "failed", 1, 2, { error: "no allowed codex account has capacity for project project-a (x); resetsAt=unknown" })] }] as unknown as Pipeline["runs"],
  });
  const busy = lane("busy", {
    createdAt: at(3),
    runs: [{ stageId: "build", attempts: Array.from({ length: 10 }, (_, index) => attempt(index + 1, "failed", 10 + index * 2, 11 + index * 2, { verdict: { status: "fail", findings: ["x"] } })) }] as unknown as Pipeline["runs"],
  });
  const entries = chronology([stopped, busy]);
  expect(entries.length).toBe(14);
  const folded = foldChronology(entries, false);
  expect(folded.shown).toHaveLength(8);
  expect(folded.hidden).toBe(6);
  expect(folded.shown[0]).toMatchObject({ kind: "attempt-stopped", stop: true, pipelineId: "stopped", stopKind: "capacity" });
  expect(folded.shown.slice(1)).toEqual(entries.slice(-7));
  /* Opened, everything shows in order. */
  expect(foldChronology(entries, true)).toEqual({ hidden: 0, shown: entries });
  /* Eight or fewer never fold. */
  expect(foldChronology(entries.slice(0, 8), false)).toEqual({ hidden: 0, shown: entries.slice(0, 8) });
});

/* The operator's variant 3 of 2026-10-26: each stage entry carries the one
   line its report wrote, and an entry that answers another names it. */
const reported = (result: string, status: "pass" | "fail" = "pass") => ({ verdict: { status, findings: [] }, report: { verdict: { status, findings: [] }, result } });
const byKey = (entries: readonly ChronologyEntry[], key: string) => entries.find((entry) => entry.key === key);

test("a stage entry carries its report's result line; an entry with none, and a running attempt, carry none", () => {
  const pipeline = lane("res", {
    stages: [{ id: "build", kind: "run", next: "review", onFail: null }, { id: "review", kind: "run", next: null, onFail: { to: "build", maxRounds: 2 } }] as unknown as Pipeline["stages"],
    runs: [
      { stageId: "build", attempts: [attempt(1, "passed", 10, 20, reported("The writer streams rows"))] },
      { stageId: "review", attempts: [
        attempt(1, "passed", 21, 24, { verdict: { status: "fail", findings: ["P1 — one"] }, report: { verdict: { status: "fail", findings: ["P1 — one"] }, result: "   " } }),
        attempt(2, "running", 30, null, { report: { verdict: { status: "pass", findings: [] }, result: "Not settled yet" } }),
      ] },
    ] as unknown as Pipeline["runs"],
  });
  const entries = chronology([pipeline]);
  expect(byKey(entries, "res:build:attempt:1")?.result).toBe("The writer streams rows");
  /* A blank line is no line. */
  expect(byKey(entries, "res:review:attempt:1")).not.toHaveProperty("result");
  expect(byKey(entries, "res:running:review:2")).not.toHaveProperty("result");
  /* The running attempt repeats the first one's activation: a retry, linked before it has a line. */
  expect(byKey(entries, "res:running:review:2")?.answers).toEqual({ key: "res:review:attempt:1", kind: "retry" });
  expect(entries.filter((entry) => entry.answers).map((entry) => entry.key)).toEqual(["res:running:review:2"]);
});

test("a fix answers its gate's attempt, a retry the attempt before it; a pass-edge activation and a missing target answer nothing", () => {
  const fail = (n: number) => ({ stageId: "review", attempt: n, edge: "fail" });
  const pipeline = lane("ans", {
    stages: [{ id: "build", kind: "run", next: "review", onFail: null }, { id: "review", kind: "run", next: null, onFail: { to: "fix", maxRounds: 3 } }, { id: "fix", kind: "run", next: "review", onFail: null }] as unknown as Pipeline["stages"],
    runs: [
      { stageId: "build", attempts: [
        attempt(1, "failed", 1, 2, { error: "stage host was lost while its turn was open" }),
        attempt(2, "passed", 3, 9, reported("Built")),
      ] },
      { stageId: "review", attempts: [
        attempt(1, "failed", 10, 12, { activatedBy: { stageId: "build", attempt: 2, edge: "pass" }, ...reported("Three findings", "fail") }),
        attempt(2, "passed", 20, 22, { activatedBy: { stageId: "fix", attempt: 1, edge: "pass" }, ...reported("No findings") }),
      ] },
      { stageId: "fix", attempts: [
        attempt(1, "passed", 13, 19, { activatedBy: fail(1), ...reported("Повтор продовжує з останньої частини") }),
        /* Its gate's attempt 9 is in no record: no rule and no link. */
        attempt(2, "passed", 23, 25, { activatedBy: fail(9), ...reported("Orphan") }),
      ] },
    ] as unknown as Pipeline["runs"],
  });
  const entries = chronology([pipeline]);
  expect(byKey(entries, "ans:build:attempt:2")?.answers).toEqual({ key: "ans:build:attempt:1", kind: "retry" });
  expect(byKey(entries, "ans:fix:attempt:1")?.answers).toEqual({ key: "ans:review:attempt:1", kind: "fix" });
  expect(byKey(entries, "ans:fix:attempt:1")?.result).toBe("Повтор продовжує з останньої частини");
  expect(byKey(entries, "ans:review:attempt:2")).not.toHaveProperty("answers");
  expect(byKey(entries, "ans:fix:attempt:2")).not.toHaveProperty("answers");
  expect(byKey(entries, "ans:fix:attempt:2")?.result).toBe("Orphan");
});

test("a refresh lane's start answers its source lane's update from main that came before it, else the merge's queueing", () => {
  const source = (updates: Array<{ requestedAt: string }>) => lane("src", {
    state: "completed",
    merge: { state: "queued", prNumber: 412, requestedAt: at(30), updates } as unknown as Pipeline["merge"],
  });
  const refresh = lane("ref", { createdAt: at(50), refreshOf: { pipelineId: "src", base: "main" } });
  const updated = chronology([source([{ requestedAt: at(40) }, { requestedAt: at(45) }, { requestedAt: at(70) }]), refresh]);
  expect(byKey(updated, "ref:started")?.answers).toEqual({ key: "src:merge:update:1", kind: "refresh" });
  expect(byKey(chronology([source([]), refresh]), "ref:started")?.answers).toEqual({ key: "src:merge:queued", kind: "refresh" });
  /* Its source lane is not on this task: nothing to point at. */
  expect(byKey(chronology([lane("other", {}), refresh]), "ref:started")).not.toHaveProperty("answers");
});
