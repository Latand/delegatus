import type { PauseResumeActor } from "@/lib/pauseResumeActor";
import { canonicalOrchestratorProject, orchestratorSeatIn, readOrchestratorSeatFileOrNull } from "@/lib/orchestrator/seats";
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
