import { terminalReviewPark } from "@/lib/pipelines/failEdgeBudget";
import type { Pipeline, PipelineDecisionAnswer, PipelineStage } from "@/lib/pipelines/types";

import { latestAttempt } from "./pipelineModel";

/*
 * A lane stage that stopped with a question for the operator (#5088).
 *
 * The engine answers such a question through `resolve-decision`
 * (`resolveDecision` in `src/lib/pipelines/engine.ts`), and the board offers
 * the same answer in the lane's own answer panel, so the question no longer
 * waits on a live orchestrator seat. This model only decides whether the lane
 * holds such a question and what it says; the engine re-checks every fence
 * (stage, attempt, revision, actor) when the answer arrives.
 */

export interface LaneQuestion {
  pipelineId: string;
  /** The stage the lane waits on, which the answer names as `expectedStageId`. */
  stage: PipelineStage;
  /** The `n` of that stage's latest own attempt, sent as `expectedAttempt`. */
  attempt: number;
  /** What the stage asked, in the words its report gave. */
  text: string;
  /** When the stage asked, as its attempt recorded it. */
  askedAt: string | null;
}

/**
 * The question a `needs_decision` lane waits on, or null when the stop is
 * something else: a provider wait, a review park, a stalled continuation or a
 * publication refusal. Those keep their retry and skip answers. It holds the
 * engine's own condition: a run attempt settled with a `needs_decision`
 * verdict, on the stage the cursor stands on.
 */
export function laneQuestion(pipeline: Pipeline): LaneQuestion | null {
  if (pipeline.state !== "needs_decision" || terminalReviewPark(pipeline)) return null;
  const stageId = pipeline.cursor?.stageId ?? null;
  const stage = stageId ? pipeline.stages.find((entry) => entry.id === stageId) ?? null : null;
  if (!stage || stage.kind !== "run") return null;
  const attempt = latestAttempt(pipeline, stage.id);
  if (!attempt || !attempt.completedAt || attempt.state !== "needs_decision" || attempt.verdict?.status !== "needs_decision") return null;
  const reported = (pipeline.stageReports ?? []).filter((entry) => entry.stageId === stage.id && entry.attempt === attempt.n && entry.status === "needs_decision").at(-1)?.summary;
  const text = [attempt.report?.summary, reported, attempt.output].find((candidate): candidate is string => typeof candidate === "string" && candidate.trim() !== "");
  if (!text) return null;
  return { pipelineId: pipeline.id, stage, attempt: attempt.n, text: text.trim(), askedAt: attempt.completedAt };
}

/** Where an accepted answer stands on its way to the stage (#5088):
    - `waiting`: the answer is recorded and its stage has not started yet;
    - `starting`: the stage is launching with the answer in its first message. */
export type LaneAnswerDeliveryState = "waiting" | "starting";

export interface LaneAnswerDelivery {
  state: LaneAnswerDeliveryState;
  answer: PipelineDecisionAnswer;
  stage: PipelineStage | null;
}

/**
 * The newest accepted answer whose continuation has not started yet, or null
 * once the stage runs with it, ends, or the lane moved past it. The engine
 * records the answer and a pending attempt carrying its id in one write, so a
 * pending attempt with that id is the answer waiting for its launch.
 */
export function laneAnswerDelivery(pipeline: Pipeline): LaneAnswerDelivery | null {
  const answer = pipeline.decisionAnswers?.at(-1);
  if (!answer || pipeline.state === "closed" || pipeline.state === "completed") return null;
  const attempts = pipeline.runs.find((run) => run.stageId === answer.stageId)?.attempts ?? [];
  const continuation = attempts.find((attempt) => attempt.decisionAnswerId === answer.clientRequestId);
  if (!continuation || continuation !== latestAttempt(pipeline, answer.stageId)) return null;
  const state: LaneAnswerDeliveryState | null = continuation.state === "pending" ? "waiting" : continuation.state === "spawning" ? "starting" : null;
  if (!state) return null;
  return { state, answer, stage: pipeline.stages.find((entry) => entry.id === answer.stageId) ?? null };
}
