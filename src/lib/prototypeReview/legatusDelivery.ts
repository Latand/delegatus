import { agentRegistry } from "@/lib/agent/registry";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { runsElsewhere } from "@/lib/links/linked";
import { orchestratorSeatForCurrentProject } from "@/lib/orchestrator/seatProjectIdentity";
import { canonicalOrchestratorProject } from "@/lib/orchestrator/seats";
import { loadPrototypeTask } from "@/lib/tasks/store";
import { findSeatRound } from "./seatRounds";
import type { PrototypeReviewRound } from "./types";

export type PrototypeRoundRef = Pick<PrototypeReviewRound, "id" | "taskId">;

export const legatusDecisionOrigin = (conversationId: string) =>
  ({ kind: "agent" as const, role: "legatus", conversationId });

function currentRecipient(project: string, recipient: string): boolean {
  const seat = orchestratorSeatForCurrentProject(canonicalOrchestratorProject(project)).active;
  const active = seat?.state === "active" ? seat.conversationId : null;
  if (!active) return false;
  if (active === recipient) return true;
  return agentRegistry().withConversationAliases(resolve => resolve(active) === resolve(recipient));
}

/** The decision already passed its writer's authority checks. Re-read the
 * current revision and destination before granting authority to deliver it. */
export function recordedLegatusDelivery({ id, taskId }: PrototypeRoundRef, clientMessageId: string) {
  const task = taskId === null ? null : loadPrototypeTask(taskId);
  const round = taskId === null ? findSeatRound(id) : task?.prototypeReviews?.find(round => round.id === id);
  const decision = round?.decision;
  const author = decision?.decidedBy;
  if (!round || round.taskId !== taskId || (task && runsElsewhere(task)) || author?.kind !== "legatus"
    || !decision?.delivery.dispatchedAt || decision.delivery.clientMessageId !== clientMessageId
    || !decision.delivery.conversationId || !currentRecipient(round.project, decision.delivery.conversationId)) {
    throw Object.assign(new DeliveryAdmissionRefusedError("legatus_decision_delivery_refused"), {
      message: "The recorded Legatus decision or its destination changed before delivery.",
    });
  }
  return { origin: legatusDecisionOrigin(author.conversationId), delivery: decision.delivery };
}
