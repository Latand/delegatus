import type { DeliveryOperationOwner } from "@/lib/agent/registry";
import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";

/** The keys of messages Delegatus composed itself: form answers, first prompts, mandates. */
const COMPOSED = new RegExp(`^(?:${seatMessageKeys.decision}|spawn_|${seatMessageKeys.mandate})`);

/** A delivered message a person wrote, by the origin stamped at admission.
 * Form answers and seat setup are generated text and have their own path. */
export function isOperatorMessage(owner: DeliveryOperationOwner): owner is DeliveryOperationOwner & { settledAt: string; evidenceText: string } {
  return owner.command.origin?.kind === "operator" && owner.terminalState === "delivered" && !!owner.settledAt
    && !!owner.evidenceText?.trim() && !!owner.clientMessageId && !COMPOSED.test(owner.clientMessageId)
    && !owner.command.operationId.startsWith("spawn_message_");
}
