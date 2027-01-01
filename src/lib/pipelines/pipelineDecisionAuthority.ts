import type { PauseResumeActor } from "@/lib/pauseResumeActor";
import { canonicalOrchestratorProject, orchestratorSeatIn, readOrchestratorSeatFileOrNull, rotationRecordOrUnknown } from "@/lib/orchestrator/seats";
import { rotationSuccessorOf } from "@/lib/orchestrator/authority";
import type { Pipeline } from "./types";

/** Decision authority follows a project's designated seat across rotations.
    Read one server-side seat snapshot for both lineage and current authority;
    caller-supplied roles confer no authority. Revocation is project-scoped. */
/**
 * Who answers what a parked lane waits on: the operator, the conversation
 * that created it, and its project's current designated seat. The seat answers
 * every lane of its project, because «Waiting for you» routes a worker's or an
 * operator's lane to it first (docs/design/attention-auto-resolve.md), except
 * the one wait the operator kept for themselves: accepting the unreviewed head
 * of a lane they created by hand (`review`). Moving a running stage
 * (`control`) is no wait anyone is routed, and stays with a seat-created lane.
 */
export function mayAnswerPipelineDecision(pipeline: Pipeline, actor: PauseResumeActor | null, kind: "decision" | "review" | "control"): actor is PauseResumeActor {
  if (!actor) return false;
  if (actor.kind === "operator") return true;
  if (!actor.conversationId) return false;
  const file = readOrchestratorSeatFileOrNull();
  if (!file) return false;
  const project = canonicalOrchestratorProject(pipeline.project);
  const creator = pipeline.srcConversationId;
  const creatorIsSeat = Boolean(creator && (
    (file.seatLineage ?? []).some((seat) => seat.project === project && seat.conversationId === creator)
    || file.revocations.some((entry) => entry.project === project && entry.conversationId === creator)
  ));
  const seatEpochs = (file.seatLineage ?? []).filter((seat) => seat.project === project && seat.conversationId === actor.conversationId).map((seat) => seat.seatEpoch);
  const activeSeat = orchestratorSeatIn(file, project).active;
  if (activeSeat?.conversationId === actor.conversationId) seatEpochs.push(activeSeat.seatEpoch);
  const actorEpoch = Math.max(0, ...seatEpochs);
  const revokedInProject = file.revocations.some((entry) =>
    entry.project === project && entry.conversationId === actor.conversationId && entry.seatEpoch >= actorEpoch);
  if (actor.conversationId === creator) return !creatorIsSeat || !revokedInProject;
  if (revokedInProject || activeSeat?.conversationId !== actor.conversationId) return false;
  if (creatorIsSeat) return true;
  return kind === "decision" || (kind === "review" && Boolean(creator));
}

/** Reporting only. Rotation can explain a handoff but never authorize it. */
export function custodyRecovery(pipeline: Pipeline) {
  const record = rotationRecordOrUnknown();
  const target = canonicalOrchestratorProject(pipeline.project);
  const creator = pipeline.srcConversationId;
  const successor = creator && record ? rotationSuccessorOf(creator, record) : null;
  // A rolled-back replacement leaves the creator superseded with no successor.
  const superseded = Boolean(creator && record?.revoked.has(creator));
  const handoff = !successor ? "" : successor.project === target
    ? "Its successor holds the target project's seat. "
    : "The initiating project's successor does not inherit creator authority. ";
  const rotation = superseded ? `The creator seat was superseded. ${handoff}` : "";
  const owner = !record ? "Target seat status is unavailable. Ask the operator to verify it."
    : record.activeSeat(target)?.conversationId
      ? "Ask the target project's current designated seat or the operator to act."
      : "The target project has no active seat. Ask the operator to act directly or designate a seat for the target project.";
  const original = creator && record && !superseded
    ? " The original creator conversation may also act if still authorized." : "";
  const action = pipeline.delivery && !pipeline.delivery.target.remote
    ? " Publishing requires a delivery remote. For a fresh run, an authorized caller can answer with resolve-decision."
    : pipeline.publicationRetryGate?.after
      ? " For a gated retry, the clean HEAD must equal the passed commit. After review, the owner can request publicationRetryChallenge from get_pipeline with that full publicationRetrySha and publish the same acceptedSha with the challenge."
      : " Once the producer has settled, the authorized decision maker can review the clean worktree HEAD and use pipeline_action publish with acceptedSha set to that exact commit.";
  return { guidance: rotation + owner + original + action, retryable: record === null };
}
