import { openRuntimeSwitch } from "./runtimeSwitchFence";
import type { Pipeline, PipelineStageAttempt } from "./types";

/**
 * Whether a lane is parked on this attempt before it gave any answer: a host
 * that was lost, a restart continuation nobody took, a background wait that ran
 * out. Its conversation still owns the stage, so a message may restart its
 * host, resolve-decision may answer it and its own stage_report still settles
 * it. Once a verdict or a report is on the attempt, a newer attempt exists or
 * the lane is closed, it no longer does.
 *
 * Provider parks keep their own release path (`parkedProviderError`), apart
 * from a dead host and a cut turn, which that path does not take.
 *
 * Reads only the record, so the runtime's rehost guard and the controller ask
 * the same question.
 */
export function attemptAwaitsAnswer(pipeline: Pipeline, stageId: string, attempt: PipelineStageAttempt): boolean {
  const latest = pipeline.runs.find(run => run.stageId === stageId)?.attempts.at(-1);
  const wait = attempt.providerWait;
  return pipeline.state === "needs_decision" && !pipeline.closedAt && !pipeline.hiddenAt
    && pipeline.remoteAction?.state !== "pending"
    && pipeline.stages.find(stage => stage.id === stageId)?.kind === "run"
    && pipeline.cursor?.stageId === stageId && pipeline.cursor.state !== "committing"
    && latest?.n === attempt.n && latest.conversationId === attempt.conversationId
    && (attempt.state === "needs_decision" || attempt.state === "failed")
    && !attempt.verdict && !attempt.report && !attempt.decisionRequested
    && !!attempt.launchId && !!attempt.conversationId && !!attempt.agentPath && !attempt.paneId
    && !attempt.historical && !attempt.legacyReview && !attempt.cloud && !attempt.activation && !attempt.suspension
    && !attempt.publicationRepair && !attempt.publicationTextRepair && !attempt.commitRepair
    && !openRuntimeSwitch(attempt)
    && (!wait || !wait.stageRetry && (wait.retryCancelled === true
      || wait.condition.kind === "host_death" || wait.condition.kind === "turn_cut"));
}
