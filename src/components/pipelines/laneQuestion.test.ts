import { describe, expect, test } from "bun:test";

import type { Pipeline } from "@/lib/pipelines/types";

import { laneAnswerDelivery, laneQuestion } from "./laneQuestion";
import { stageChipState } from "./pipelineModel";

/* Which `needs_decision` stops the board answers with a text (#5088), and
   where an accepted answer stands until its stage starts. */

const QUESTION = "Ship the installer unsigned for now?";

function lane(attempt: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Pipeline {
  return {
    id: "pl-1", project: "viewer", state: "needs_decision", stateDetail: null,
    cursor: { stageId: "build", state: "needs_decision" },
    stages: [{ id: "build", kind: "run", next: null }],
    runs: [{ stageId: "build", attempts: [{
      n: 1, state: "needs_decision", completedAt: "2026-12-14T23:35:01.000Z",
      verdict: { status: "needs_decision", findings: [] }, report: { summary: QUESTION }, output: null, ...attempt,
    }] }],
    ...extra,
  } as unknown as Pipeline;
}

describe("laneQuestion", () => {
  test("a settled needs_decision verdict on the cursor's run stage is a question", () => {
    expect(laneQuestion(lane())).toMatchObject({ pipelineId: "pl-1", stage: { id: "build" }, attempt: 1, text: QUESTION, askedAt: "2026-12-14T23:35:01.000Z" });
  });

  test("the text falls back to the journal entry and then to the fenced output", () => {
    const journal = lane({ report: null }, { stageReports: [
      { seq: 1, at: "t", actor: { kind: "agent" }, stageId: "build", attempt: 1, status: "pass", findings: 0, replaces: null, summary: "earlier" },
      { seq: 2, at: "t", actor: { kind: "agent" }, stageId: "build", attempt: 1, status: "needs_decision", findings: 0, replaces: null, summary: "  From the journal  " },
    ] });
    expect(laneQuestion(journal)?.text).toBe("From the journal");
    expect(laneQuestion(lane({ report: null, output: "From the output" }))?.text).toBe("From the output");
  });

  test("a stop that is not a question has none: no text, no verdict, an unsettled attempt, another stage kind or state", () => {
    expect(laneQuestion(lane({ report: null }))).toBeNull();
    expect(laneQuestion(lane({ report: { summary: "   " } }))).toBeNull();
    /* A stalled continuation or a provider stop parks the lane without a needs_decision verdict. */
    expect(laneQuestion(lane({ verdict: null }))).toBeNull();
    expect(laneQuestion(lane({ state: "failed", verdict: { status: "fail", findings: [] } }))).toBeNull();
    expect(laneQuestion(lane({ completedAt: null }))).toBeNull();
    expect(laneQuestion(lane({}, { stages: [{ id: "build", kind: "review-loop", next: null }] }))).toBeNull();
    expect(laneQuestion(lane({}, { state: "running" }))).toBeNull();
    expect(laneQuestion(lane({}, { cursor: { stageId: "other", state: "needs_decision" } }))).toBeNull();
  });

  test("the answer names the latest own attempt, never a historical helper", () => {
    const p = lane();
    p.runs[0]!.attempts.push({ ...p.runs[0]!.attempts[0]!, n: 2, historical: true, report: { summary: "helper" } } as never);
    expect(laneQuestion(p)).toMatchObject({ attempt: 1, text: QUESTION });
  });
});

describe("laneAnswerDelivery", () => {
  const answered = (state: string, extra: Record<string, unknown> = {}) => lane({}, {
    state: "running",
    decisionAnswers: [{ clientRequestId: "board-answer-1", expectedRevision: "a".repeat(64), stageId: "build", attempt: 1, nextAttempt: 2, question: QUESTION, answer: "Yes.", actor: { kind: "operator" }, at: "t" }],
    ...extra,
    runs: [{ stageId: "build", attempts: [lane().runs[0]!.attempts[0], { n: 2, state, decisionAnswerId: "board-answer-1" }] }],
  });

  test("a pending continuation waits, a spawning one is starting, a running one is delivered", () => {
    expect(laneAnswerDelivery(answered("pending"))).toMatchObject({ state: "waiting", stage: { id: "build" }, answer: { clientRequestId: "board-answer-1" } });
    expect(laneAnswerDelivery(answered("spawning"))?.state).toBe("starting");
    expect(laneAnswerDelivery(answered("running"))).toBeNull();
    /* A paused lane still holds the answer, waiting. */
    expect(laneAnswerDelivery(answered("pending", { state: "paused" }))?.state).toBe("waiting");
  });

  test("the stage's chip waits while its continuation has not launched, and runs once it spawns", () => {
    const at = (state: string) => {
      const p = answered(state, { cursor: { stageId: "build", state: "pending" } });
      return stageChipState(p, p.stages[0]!);
    };
    expect(at("pending")).toBe("pending");
    expect(at("spawning")).toBe("running");
    /* A pending attempt no answer created keeps the running chip it always had. */
    const plain = answered("pending", { cursor: { stageId: "build", state: "pending" } });
    delete (plain.runs[0]!.attempts[1] as { decisionAnswerId?: string }).decisionAnswerId;
    expect(stageChipState(plain, plain.stages[0]!)).toBe("running");
  });

  test("an ended lane, no answer, or a later attempt after the continuation shows nothing", () => {
    expect(laneAnswerDelivery(answered("pending", { state: "closed" }))).toBeNull();
    expect(laneAnswerDelivery(lane())).toBeNull();
    const later = answered("passed");
    later.runs[0]!.attempts.push({ n: 3, state: "pending" } as never);
    expect(laneAnswerDelivery(later)).toBeNull();
  });
});
