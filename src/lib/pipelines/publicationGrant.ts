import { createHash } from "node:crypto";
import { requireMemberWorkspacePrincipal } from "@/lib/team/workspacePrincipal";
import { continuationAttempt } from "./headContinuation";
import { mayAnswerPipelineDecision } from "./pipelineDecisionAuthority";
import type { Pipeline, PipelinePublicationResult, PublicationOrigin } from "./types";

export const automaticPublication: PublicationOrigin = { source: "automatic-recovery", decisionId: null };
export const retryRequired = "A fresh owner decision is required. Read get_pipeline and publish with acceptedSha and publicationRetryChallenge.";

/** Only the refused publication of this parked attempt can target a commit
    other than the accepted one. The running operation carries its reservation
    id until settlement replaces the gate boundary with the execution id. */
export function publicationRetryTarget(lane: Pipeline) {
  const delivery = lane.delivery;
  const operation = delivery?.operation;
  if (operation && operation.epoch === delivery?.epoch && operation.sha !== lane.lastPassedCommit
    && (operation.state === "running" ? operation.reservationId : operation.id) === lane.publicationRetryGate?.after) {
    const attempt = continuationAttempt(lane, operation.sha);
    if (attempt && operation.requestKey === `review:${lane.cursor?.stageId}:${attempt.n}`) return operation.sha;
  }
  return lane.lastPassedCommit;
}

export function publicationChallenge(lane: Pipeline) {
  const operation = lane.delivery?.operation;
  if (operation && operation.state !== "settled") return undefined;
  return challengeFor(lane, lane.publicationRetryGate?.after);
}

function challengeFor(lane: Pipeline, after?: string) {
  const delivery = lane.delivery;
  if (!after || !delivery) return undefined;
  const stage = lane.cursor?.stageId;
  const attempt = lane.runs.find(run => run.stageId === stage)?.attempts.at(-1);
  const target = publicationRetryTarget(lane);
  return createHash("sha256").update(JSON.stringify([lane.id, after, lane.lastPassedCommit, delivery.target,
    delivery.ownerId, delivery.epoch, stage, attempt?.n, attempt?.launchId,
    ...(target === lane.lastPassedCommit ? [] : [target])])).digest("hex");
}

// Consume the challenge at reservation. Even if a pause retires that reservation,
// its replacement needs a decision against the new boundary.
export function validRetry(lane: Pipeline, sha: string, origin: PublicationOrigin | undefined, reservationId?: string) {
  const after = lane.publicationRetryGate?.after;
  if (!after) return !(origin?.source === "owner-action" && origin.retry);
  if (origin?.source !== "owner-action" || !origin.retry || sha !== publicationRetryTarget(lane)
    || (reservationId ? after !== reservationId || origin.decisionId !== reservationId : after !== origin.retry.after)
    || origin.retry.challenge !== challengeFor(lane, origin.retry.after)) return false;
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
