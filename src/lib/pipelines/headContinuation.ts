import { latestOperationalStageAttempt } from "./attemptSelection";
import type { Pipeline, PipelinePublicationResult, PipelineStage, PipelineStageAttempt } from "./types";

/* A failed stage's clean head can be published as the start of a Cloud retry
   (docs/design/cloud-stage-runtime.md, "Continuing a stage that ended
   partial"). That head is custody only: nobody passed, accepted or reviewed
   it. The rules every reader of it shares live here. */

export const PUBLICATION_PENDING_DETAIL = "publication accepted; remote verification pending";
const REFUSED_PREFIX = "publishing the failed stage's head: ";

type HeadContinuation = NonNullable<PipelineStageAttempt["headContinuation"]>;
type PublishedContinuation = NonNullable<HeadContinuation["published"]>;

/** The heads an attempt vouches for: the one requested last, then the one the
    remote already held when that request was made. */
export function headContinuationsOf(attempt: PipelineStageAttempt): PublishedContinuation[] {
  const latest = attempt.headContinuation;
  return latest ? [latest, ...(latest.published ? [latest.published] : [])] : [];
}

/** The head requested last when nothing recorded that it reached the remote.
    A push can land and still fail here (its reply was lost), so only the remote
    can tell whether a new request for `sha` has to keep it. */
export function unconfirmedContinuationBefore(pipeline: Pipeline, attempt: PipelineStageAttempt, sha: string): string | null {
  const latest = attempt.headContinuation?.sha;
  return latest && latest !== sha && latest !== pipeline.publishedCommit ? latest : null;
}

/** The published head a new request for `sha` must keep, given the head the
    remote holds: the remote can refuse the new one, and then only the
    published head can start a retry. */
export function publishedContinuationBefore(attempt: PipelineStageAttempt, sha: string, remoteSha: string | null | undefined): PublishedContinuation | null {
  const kept = headContinuationsOf(attempt).find((item) => item.sha === remoteSha) ?? attempt.headContinuation?.published;
  if (!kept || kept.sha === sha) return null;
  const published: HeadContinuation = { ...kept };
  delete published.published;
  return published;
}

/** Heads published, or requested for publication, after an attempt that did
    not pass, while the lane still holds the accepted head they were built on. */
export function unacceptedPublishedHeads(pipeline: Pipeline): string[] {
  return pipeline.runs.flatMap((run) => run.attempts.flatMap(headContinuationsOf))
    .flatMap((item) => item.parentSha === pipeline.lastPassedCommit ? [item.sha] : []);
}

export function terminalCloudResultRejected(attempt: PipelineStageAttempt): boolean {
  const cloud = attempt.cloud;
  return cloud?.phase === "completed" && !cloud.fallback && cloud.result !== undefined && "failureReason" in cloud.result;
}

/** Whether the saved failure proves the remote execution ended. A Claude
 * record written before #5648 confirmed every failed turn, so a submitted one
 * without `failureVerified` proves nothing and is read again. */
export function cloudFailureConfirmed(attempt: PipelineStageAttempt): boolean {
  const cloud = attempt.cloud;
  return !!cloud?.failureConfirmed && (attempt.effectiveRole.engine !== "claude" || !cloud.taskId || !!cloud.failureVerified);
}

/** The attempt still owns Cloud execution custody: a known task that has not
 * been collected, given up or confirmed failed, or a submission that may have
 * started one. Shared by retry-stage, which resumes that execution instead of
 * paying for another, and by the publication of a failed stage's head.
 *
 * So after a park of a submitted stage, retry-stage reads the same task again
 * while its end is unknown (the observation limit, failed or unreadable reads,
 * a failed turn whose session still holds background work): it collects one that
 * finished meanwhile and never runs a second writer beside one that may still
 * run. Only a confirmed failure — a failed turn, a turn without the receipt, or
 * an ended session, with no background work left — releases it, and only then
 * does retry-stage submit again (#5648). */
export function ownsCloudExecution(attempt: PipelineStageAttempt): boolean {
  const cloud = attempt.cloud;
  if (!cloud || cloud.submissionAbandoned || cloud.fallback || attempt.verdict || terminalCloudResultRejected(attempt)) return false;
  if (cloud.fallbackEligible && (!cloud.taskId || cloudFailureConfirmed(attempt))) return false;
  return !!cloud.taskId || cloud.phase !== "reserved" && (cloud.phase === "submitting" || cloud.submissionUnresolved === true
    || cloud.submissionUnresolved === undefined && !!(cloud.accountId || attempt.accountId));
}

export function continuesFailedHead(stage: PipelineStage): boolean {
  return stage.kind === "run" && stage.effectiveRole.access === "read-write";
}

/** The parked stage attempt whose committed head can be published as the
    start of a cloud retry. Only a read-write stage that did not pass
    qualifies: a pass (or a head already accepted for review) takes the
    passed-stage routes, a read-only stage can only settle on the accepted
    head, and nothing here changes `lastPassedCommit` or the verdict. An
    attempt that still owns its Cloud execution does not qualify: that task is
    bound to the head it started from, so a moved remote branch would leave its
    result impossible to collect. */
export function failedStageContinuationAttempt(pipeline: Pipeline): PipelineStageAttempt | null {
  const stage = pipeline.stages.find(item => item.id === pipeline.cursor?.stageId);
  const attempt = stage ? latestOperationalStageAttempt(pipeline, stage.id) : null;
  if (!stage || !attempt || pipeline.state !== "needs_decision" || !pipeline.delivery) return null;
  if (pipeline.cursor?.state === "committing") return null;
  if (!continuesFailedHead(stage) || attempt.effectiveRole.access !== "read-write") return null;
  if (attempt.state !== "failed" && attempt.state !== "needs_decision") return null;
  if (attempt.verdict?.status === "pass" || attempt.acceptedForReview === true) return null;
  if (ownsCloudExecution(attempt)) return null;
  return attempt;
}

/** The attempt the lane is parked on, when `sha` is the head published for it. */
export function continuationAttempt(pipeline: Pipeline, sha: string): PipelineStageAttempt | null {
  if (pipeline.state !== "needs_decision") return null;
  const attempt = pipeline.cursor && latestOperationalStageAttempt(pipeline, pipeline.cursor.stageId);
  return attempt?.headContinuation?.sha === sha && attempt.headContinuation.parentSha === pipeline.lastPassedCommit ? attempt : null;
}

/** True while the head requested for this parked attempt is not yet settled:
    replacing the attempt now would cancel the push. */
export function continuationPublicationUnsettled(pipeline: Pipeline): boolean {
  const operation = pipeline.delivery?.operation;
  return (operation?.state === "pending" || operation?.state === "running") && continuationAttempt(pipeline, operation.sha) !== null;
}

/** A takeover ends the old lane's right to publish, so a head still waiting
    for its push would never settle and would hold the lane's retry and answer
    forever. Nothing has run yet: the reservation closes as superseded and the
    lane shows its own stop again. A running push keeps its fence. Answers the
    journal entry, or null when no such reservation exists. */
export function retireContinuationPublication(pipeline: Pipeline, cause: string): string | null {
  const operation = pipeline.delivery?.operation;
  if (operation?.state !== "pending" || !pipeline.runs.some((run) => run.attempts.some((attempt) => attempt.headContinuation?.sha === operation.sha))) return null;
  const result = { ok: false as const, error: cause, outcome: "superseded" as const };
  pipeline.delivery!.operation = { ...operation, state: "settled", result };
  settleContinuationDetail(pipeline, operation.sha, result);
  return `publication of the failed stage's head superseded before execution: ${cause}`;
}

/** Why the stage is parked, read before a publication request replaces the
    lane's detail. A repeated request keeps the reason the first one recorded. */
export function parkedReasonBeforeContinuation(pipeline: Pipeline, attempt: PipelineStageAttempt): string | null {
  const detail = pipeline.stateDetail;
  if (detail && detail !== PUBLICATION_PENDING_DETAIL && !detail.startsWith(REFUSED_PREFIX)) return detail;
  return attempt.headContinuation?.parkedReason ?? attempt.error ?? attempt.verdict?.findings?.[0] ?? null;
}

/** Settling the publication of a failed stage's head puts the lane's own stop
    back: a landed push leaves the reason the stage is parked, a push that did
    not land names its cause first. Answers false for any other publication. */
export function settleContinuationDetail(pipeline: Pipeline, sha: string, result: PipelinePublicationResult): boolean {
  const attempt = continuationAttempt(pipeline, sha);
  if (!attempt) return false;
  if (pipeline.stateDetail !== null && pipeline.stateDetail !== PUBLICATION_PENDING_DETAIL) return true;
  const reason = attempt.headContinuation!.parkedReason ?? attempt.error ?? attempt.verdict?.findings?.[0] ?? null;
  if (result.ok && result.remote === "published") pipeline.stateDetail = reason;
  else {
    const cause = result.ok ? "the remote could not be reached to confirm it" : result.error;
    pipeline.stateDetail = `${REFUSED_PREFIX}${cause}${reason ? `\nThe stage is still parked on: ${reason}` : ""}`;
  }
  return true;
}
