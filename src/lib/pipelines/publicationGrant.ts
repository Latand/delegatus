import { createHash } from "node:crypto";
import type { PauseResumeActor } from "@/lib/pauseResumeActor";
import { requireMemberWorkspacePrincipal } from "@/lib/team/workspacePrincipal";
import { latestOperationalStageAttempt } from "./attemptSelection";
import { continuationAttempt, failedStageContinuationAttempt } from "./headContinuation";
import { mayAnswerPipelineDecision } from "./pipelineDecisionAuthority";
import type { Pipeline, PipelinePublicationResult, PublicationOrigin } from "./types";

export const automaticPublication: PublicationOrigin = { source: "automatic-recovery", decisionId: null };
export const retryRequired = "A fresh owner decision is required. Read get_pipeline with publicationRetrySha set to the full commit SHA. Publish that same acceptedSha with the returned publicationRetryChallenge.";

/** The last request is a default for readers without an explicit candidate.
    During execution it is the only target the reservation can authorize. */
function reservedTarget(lane: Pipeline) {
  const delivery = lane.delivery;
  const operation = delivery?.operation;
  if (operation && operation.epoch === delivery?.epoch && operation.sha !== lane.lastPassedCommit
    && (operation.state === "running" ? operation.reservationId : operation.id) === lane.publicationRetryGate?.after) {
    const attempt = continuationAttempt(lane, operation.sha);
    if (attempt && operation.requestKey === `review:${lane.cursor?.stageId}:${attempt.n}`) return operation.sha;
  }
  return lane.lastPassedCommit;
}

/** A read can name the proposed continuation even before it has a reservation.
    The owner must still prove that exact clean HEAD and its ancestry at publish. */
export function publicationChallenge(lane: Pipeline, sha = reservedTarget(lane)) {
  const operation = lane.delivery?.operation;
  if (!lane.publicationRetryGate?.after || operation && operation.state !== "settled" || !/^[0-9a-f]{40}$/.test(sha)) return undefined;
  if (sha === lane.lastPassedCommit) {
    if (sha !== reservedTarget(lane)) return undefined;
  } else {
    const attempt = failedStageContinuationAttempt(lane);
    if (!attempt || attempt.headContinuation && attempt.headContinuation.parentSha !== lane.lastPassedCommit) return undefined;
  }
  return challengeFor(lane, lane.publicationRetryGate.after, sha);
}

/** A missing or unverifiable caller can still read the lane. Resolve the
    caller only for a held retry, using the same actor as publish. */
export function publicationChallengeFor(lane: Pipeline, caller: () => PauseResumeActor | null, sha?: string) {
  if (!lane.publicationRetryGate?.after) return undefined;
  try {
    if (!mayAnswerPipelineDecision(lane, caller(), "decision")) return undefined;
  } catch {
    return undefined;
  }
  return publicationChallenge(lane, sha);
}

function challengeFor(lane: Pipeline, after: string, target: string) {
  const delivery = lane.delivery;
  if (!delivery) return undefined;
  const stage = lane.cursor?.stageId;
  const attempt = stage ? latestOperationalStageAttempt(lane, stage) : null;
  return createHash("sha256").update(JSON.stringify([lane.id, after, lane.lastPassedCommit, delivery.target,
    delivery.ownerId, delivery.epoch, stage, attempt?.n, attempt?.launchId,
    ...(target === lane.lastPassedCommit ? [] : [target])])).digest("hex");
}

export function matchesPublicationChallenge(lane: Pipeline, sha?: string, challenge?: string) {
  if (!lane.publicationRetryGate?.after) return challenge === undefined;
  return typeof sha === "string" && !!challenge && challenge === publicationChallenge(lane, sha);
}

// Consume the challenge at reservation. Even if a pause retires that reservation,
// its replacement needs a decision against the new boundary.
export function validRetry(lane: Pipeline, sha: string, origin: PublicationOrigin | undefined, reservationId?: string) {
  const after = lane.publicationRetryGate?.after;
  if (!after) return !(origin?.source === "owner-action" && origin.retry);
  if (origin?.source !== "owner-action" || !origin.retry) return false;
  if (sha !== lane.lastPassedCommit && (!continuationAttempt(lane, sha) || !failedStageContinuationAttempt(lane))) return false;
  if (reservationId) {
    if (after !== reservationId || origin.decisionId !== reservationId || sha !== reservedTarget(lane)
      || origin.retry.challenge !== challengeFor(lane, origin.retry.after, sha)) return false;
  } else if (after !== origin.retry.after || !matchesPublicationChallenge(lane, sha, origin.retry.challenge)) return false;
  try {
    if (origin.memberId) requireMemberWorkspacePrincipal(origin.memberId, lane.project);
    return mayAnswerPipelineDecision(lane, origin.actor, "decision");
  } catch {
    return false;
  }
}

export function settlePublicationGate(lane: Pipeline, result: PipelinePublicationResult) {
  const operation = lane.delivery?.operation;
  if (!lane.publicationRetryGate || !operation) return;
  if (result.ok && result.remote === "published") delete lane.publicationRetryGate.after;
  else lane.publicationRetryGate.after = operation.id;
}
