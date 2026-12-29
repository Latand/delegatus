import type { DeliveryOperationOwner } from "@/lib/agent/registry";
import { UNPROVED_RELAY_TASK_HEADER } from "@/lib/bridge/directive";
import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";

/** The keys of messages Delegatus composed itself: form answers, first prompts, mandates. */
const COMPOSED = new RegExp(`^(?:${seatMessageKeys.decision}|spawn_|${seatMessageKeys.mandate})`);

/** A delivered message the operator wrote, by the origin stamped at admission.
 * Form answers and seat setup are generated text and have their own path.
 * Earlier releases stamped a trusted requester's task from Telegram as the
 * operator's too, so a message with that release's header is nobody's word. */
export function isOperatorMessage(owner: DeliveryOperationOwner): owner is DeliveryOperationOwner & { settledAt: string; evidenceText: string } {
  return owner.command.origin?.kind === "operator" && owner.terminalState === "delivered" && !!owner.settledAt
    && !!owner.evidenceText?.trim() && !!owner.clientMessageId && !COMPOSED.test(owner.clientMessageId)
    && !owner.command.operationId.startsWith("spawn_message_")
    && !owner.evidenceText.split("\n").some(line => line.startsWith(UNPROVED_RELAY_TASK_HEADER));
}
