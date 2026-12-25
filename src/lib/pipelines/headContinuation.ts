import type { Pipeline, PipelinePublicationResult, PipelineStageAttempt } from "./types";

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

/** The attempt the lane is parked on, when `sha` is the head published for it. */
export function continuationAttempt(pipeline: Pipeline, sha: string): PipelineStageAttempt | null {
  if (pipeline.state !== "needs_decision") return null;
  const attempt = pipeline.runs.find((run) => run.stageId === pipeline.cursor?.stageId)?.attempts.at(-1);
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
