import type { NextRequest } from "next/server";
import type { DeliveryOutcome } from "@/lib/delivery";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { dispatchConversationMessage } from "@/lib/conversation/messageDispatch";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { withConversationActuation } from "@/lib/deliveryActuation";
import { hasRequesterRelayCustody } from "@/lib/externalRelay/ownerAuthority";
import { legatusSeatOperationId, queueLegatusMessage, recoverLegatusMessage, SeatAgendaRefusal, validateLegatusSeatMessage, type LegatusSeatMessage } from "@/lib/monitor/seatAgenda";
import { currentLegatusSeat, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { nativeRelayConversation } from "@/lib/orchestrator/nativeRelayHandoff";
import { resolveOrchestratorRelay } from "@/lib/orchestrator/relay";
import { settleEarlierLegatusRedirects } from "@/lib/orchestrator/seatChannel";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { conversationHostDependencies } from "./dependencies";

/** Pre-upgrade sends keep the original agenda receipt. New direct
 * sends have exactly one durable owner, the relay transport's reservation. */
export async function deliverLegatusSeatMessage(req: NextRequest, input: LegatusSeatMessage): Promise<DeliveryOutcome> {
  try {
    validateLegatusSeatMessage(input);
    const sender = currentLegatusSeat(input.conversationId);
    if (!sender) throw new SeatAgendaRefusal("the Legatus seat changed before message admission");
    const assertSender = () => {
      let caller: string | null;
      try { caller = nativeRelayConversation(req) ?? callerConversationId(req); }
      catch { throw new DeliveryAdmissionRefusedError("legatus_seat_access_changed"); }
      const current = currentLegatusSeat(caller);
      if (caller !== input.conversationId || !current || current.seatEpoch !== sender.seatEpoch
        || !legatusSeatProjectAccess(current)(input.project) || (input.urgent && hasRequesterRelayCustody(caller))) {
        throw new DeliveryAdmissionRefusedError("legatus_seat_access_changed");
      }
    };
    assertSender();
    if (recoverLegatusMessage(input.conversationId, input.clientMessageId)) {
      const accepted = await queueLegatusMessage(input);
      return { ok: true, target: input.recipient ?? null, outcome: accepted.state, operationId: accepted.operationId };
    }

    const admitted = resolveOrchestratorRelay(input.project, undefined, { text: input.text,
      origin: { kind: "agent", role: "legatus", project: sender.project, conversationId: input.conversationId } }, input.text, input.clientMessageId);
    if (!admitted.ok) return { ok: false, outcome: "failed", error: admitted.error, code: admitted.code, admission: "refused", status: admitted.status };
    const target = admitted.recipient;
    const previous = admitted.terminalReceipt;
    if (previous?.state === "failed") return { ok: false, outcome: "failed", error: previous.reason ?? "delivery failed", operationId: previous.operationId, status: 409 };
    if (previous) return { ok: true, target, operationId: previous.operationId, outcome: previous.state === "delivered" ? "delivered" : "queued",
      detail: previous.reason ?? undefined };
    if (input.recipient && input.recipient !== target) throw new SeatAgendaRefusal("the destination seat changed before message admission");
    const recipientEpoch = orchestratorSeatFor(input.project).active?.seatEpoch;
    const guard = () => {
      assertSender();
      const seat = orchestratorSeatFor(input.project).active;
      if (seat?.conversationId !== target || seat.seatEpoch !== recipientEpoch)
        throw new DeliveryAdmissionRefusedError("recipient_seat_changed");
    };
    const dependencies = conversationHostDependencies();
    return await withConversationActuation<DeliveryOutcome>(target, async lease => {
      guard();
      const enqueue = (message: Parameters<typeof dependencies.enqueueStructuredMessage>[0]) =>
        dependencies.enqueueStructuredMessage(message, { actuationLease: lease,
          authorizeBeforeWrite: message.admissionGuard });
      if (!await settleEarlierLegatusRedirects(input.project, input.conversationId, { enqueue })) {
        return { ok: false as const, outcome: "failed" as const, status: 503, admission: "refused" as const,
          error: "An earlier Legatus message is waiting for the seat handoff. Retry with the same key." };
      }
      guard();
      const operationId = legatusSeatOperationId(input.conversationId, input.clientMessageId);
      const request = { conversationId: target, path: "", clientMessageId: input.clientMessageId, text: admitted.text,
        operationId,
        policy: "queue" as const, origin: admitted.origin, admissionGuard: guard, recoveryAuthorityGuard: guard, images: [] };
      const { result } = await dispatchConversationMessage(request, { ...request, pid: null }, {
        structured: enqueue,
        legacy: message => dependencies.deliverConversationMessage(message, { actuationLease: lease,
          enqueueStructured: recovered => enqueue({ ...recovered, operationId }) }),
      });
      return result;
    });
  } catch (error) {
    if (!(error instanceof SeatAgendaRefusal || error instanceof DeliveryAdmissionRefusedError)) throw error;
    return { ok: false, outcome: "failed", error: error.message, admission: "refused", status: 409 };
  }
}
