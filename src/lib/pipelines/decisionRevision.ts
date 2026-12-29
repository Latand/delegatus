import { createHash } from "node:crypto";
import { latestOperationalStageAttempt } from "./attemptSelection";
import { stageDigest } from "./stageDigest";
import type { Pipeline } from "./types";

/** Only a settled stage question has an independent revision. Operational
 * parks (publication, provider or missing verdict) keep their record fence. */
export function stageDecision(pipeline: Pipeline) {
  if (pipeline.state !== "needs_decision" || pipeline.closedAt || pipeline.hiddenAt) return null;
  const stage = pipeline.stages.find(row => row.id === pipeline.cursor?.stageId);
  if (stage?.kind !== "run") return null;
  const attempt = latestOperationalStageAttempt(pipeline, stage.id);
  if (!attempt?.completedAt || attempt.state !== "needs_decision" || attempt.verdict?.status !== "needs_decision") return null;
  const report = attempt.report;
  const journal = pipeline.stageReports?.findLast(row => row.stageId === stage.id && row.attempt === attempt.n && row.status === "needs_decision");
  const question = attempt.pausedHostExit ?? [report?.summary, journal?.summary, attempt.output]
    .find(text => text?.trim()) ?? "";
  const decisionRevision = createHash("sha256").update(JSON.stringify([
    "stage-decision-v1", pipeline.id, stage.id, stageDigest(stage), attempt.n, attempt.launchId, attempt.conversationId,
    attempt.startedAt, attempt.completedAt, attempt.verdict, report?.seq, report?.summary, journal?.seq, journal?.summary, attempt.output, question,
  ])).digest("hex");
  return { question, decisionRevision };
}
