import type { NextRequest } from "next/server";
import type { DeliveryOutcome } from "@/lib/delivery";
import { agentRegistry } from "@/lib/agent/registry";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { dispatchConversationMessage } from "@/lib/conversation/messageDispatch";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { withConversationActuation } from "@/lib/deliveryActuation";
import { hasRequesterRelayCustody } from "@/lib/externalRelay/ownerAuthority";
import { legatusMessageDigest, legatusSeatOperationId, queueLegatusMessage, recoverLegatusMessage, SeatAgendaRefusal, validateLegatusSeatMessage, type LegatusSeatMessage } from "@/lib/monitor/seatAgenda";
import { bindLegatusRelay, claimLegacyUrgent, finishLegacyHandoff, pendingLegacyRoutes, LEGATUS_ACCESS_CHANGED, legatusSenderAllowed, relayBinding } from "@/lib/monitor/legatusRelay";
import { currentLegatusSeat, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { nativeRelayConversation } from "@/lib/orchestrator/nativeRelayHandoff";
import { resolveOrchestratorRelay } from "@/lib/orchestrator/relay";
import { settleEarlierLegatusRedirects } from "@/lib/orchestrator/seatChannel";
import { orchestratorSeatSlotFor } from "@/lib/orchestrator/seats";
import { canonicalProject } from "@/lib/projects/aliases";
import { resolveSendReceipt, sendReceiptFor } from "@/lib/runtime/sendSettlement";
import { conversationHostDependencies } from "./dependencies";

const waiting = (): DeliveryOutcome => ({ ok: false, outcome: "failed", status: 503, admission: "refused",
  code: "legatus_handoff_pending", error: "An earlier Legatus message is waiting for the seat handoff. Retry with the same key." });

export async function deliverLegatusSeatMessage(req: NextRequest, input: LegatusSeatMessage): Promise<DeliveryOutcome> {
  return deliver(() => nativeRelayConversation(req) ?? callerConversationId(req), input);
}

async function deliver(callerIdentity: () => string | null, input: LegatusSeatMessage, resumeOnly = false): Promise<DeliveryOutcome> {
  try {
    validateLegatusSeatMessage(input);
    const sender = currentLegatusSeat(input.conversationId);
    if (!sender) throw new SeatAgendaRefusal("the Legatus seat changed before message admission");
    const assertSender = () => {
      let caller: string | null;
      try { caller = callerIdentity(); }
      catch { throw new DeliveryAdmissionRefusedError(LEGATUS_ACCESS_CHANGED); }
      const current = currentLegatusSeat(caller);
      if (caller !== input.conversationId || !current || current.seatEpoch !== sender.seatEpoch
        || !legatusSeatProjectAccess(current)(input.project) || (input.urgent && hasRequesterRelayCustody(caller))) {
        throw new DeliveryAdmissionRefusedError(LEGATUS_ACCESS_CHANGED);
      }
    };
    assertSender();
    const key = input.clientMessageId;
    const operation = legatusSeatOperationId(input.conversationId, key);
    const digest = legatusMessageDigest(input);
    const legacy = resumeOnly ? null : recoverLegatusMessage(input.conversationId, key);
    if (legacy) {
      // Validate the original payload and destination, including urgency.
      const saved = await queueLegatusMessage(input);
      if (!input.urgent || saved.state === "delivered") return { ok: true, target: input.recipient ?? null,
        operationId: legacy.operationId, outcome: saved.state };
    }
    if (!resumeOnly) {
      const original = relayBinding(operation);
      if (original && (original.digest !== digest || canonicalProject(original.project) !== input.project))
        throw new SeatAgendaRefusal("the relay key does not match its original send");
      const registry = agentRegistry();
      const receipt = registry.hasDeliveryOperation(operation) ? sendReceiptFor(registry.deliverySnapshotForOperation(operation), operation) : null;
      if (receipt) {
        if (!original) {
          const prior = resolveOrchestratorRelay(input.project, undefined, { text: input.text,
            origin: { kind: "agent", role: "legatus", project: sender.project, conversationId: input.conversationId } }, input.text, key);
          if (!prior.ok || prior.operationId !== operation) throw new SeatAgendaRefusal("the key does not match its original send");
        }
        const current = await resolveSendReceipt(operation) ?? receipt;
        assertSender();
        const operationId = legacy?.operationId ?? operation;
        if (current.state === "failed") return { ok: false, outcome: "failed", operationId, error: current.reason ?? "delivery failed", status: 409 };
        return { ok: true, target: current.conversationId, operationId,
          outcome: current.state === "delivered" ? "delivered" : "queued", detail: current.reason ?? undefined };
      }
    }
    const seat = orchestratorSeatSlotFor(input.project).active;
    const target = seat?.conversationId;
    if (!seat || !target || (input.recipient && input.recipient !== target))
      throw new SeatAgendaRefusal("the destination seat is unavailable or changed");
    const guard = () => {
      assertSender();
      const current = orchestratorSeatSlotFor(input.project).active;
      if (current?.conversationId !== target || current.seatEpoch !== seat.seatEpoch)
        throw new DeliveryAdmissionRefusedError("recipient_seat_changed");
    };
    const dependencies = conversationHostDependencies();
    return await withConversationActuation<DeliveryOutcome>(target, async lease => {
      guard();
      const enqueue = (message: Parameters<typeof dependencies.enqueueStructuredMessage>[0]) =>
        dependencies.enqueueStructuredMessage(message, { actuationLease: lease, authorizeBeforeWrite: message.admissionGuard });
      const waitingForPredecessor = (): DeliveryOutcome => legacy
        ? { ok: true, target, outcome: "queued", operationId: legacy.operationId, detail: "Awaiting the earlier seat handoff." }
        : waiting();
      if (!await settleEarlierLegatusRedirects(input.project, input.conversationId, { enqueue })) return waitingForPredecessor();
      const send = async (id: string, clientMessageId: string, text: string, ref: string, urgent: boolean, agendaId?: string) => {
        guard();
        const binding = { operation: id, project: input.project, sender: input.conversationId, sender_epoch: sender.seatEpoch,
          recipient: target, recipient_epoch: seat.seatEpoch, digest: ref, urgent: Number(urgent) };
        if (!await bindLegatusRelay(binding, agendaId)) throw new SeatAgendaRefusal("the relay key does not match its original send");
        const authorize = () => {
          guard();
          if (urgent && !input.urgent && !legatusSenderAllowed(binding)) throw new DeliveryAdmissionRefusedError(LEGATUS_ACCESS_CHANGED);
        };
        authorize();
        const request = { conversationId: target, path: "", clientMessageId, text, operationId: id,
          policy: "steer-or-queue" as const, turnId: null, origin: { kind: "agent" as const, role: "legatus", project: sender.project,
            conversationId: input.conversationId }, admissionGuard: authorize, recoveryAuthorityGuard: authorize, images: [] };
        const { result } = await dispatchConversationMessage(request, { ...request, pid: null }, {
          structured: enqueue,
          legacy: message => dependencies.deliverConversationMessage(message, { actuationLease: lease,
            enqueueStructured: recovered => {
              if (recovered.conversationId !== target) throw new DeliveryAdmissionRefusedError("recipient_seat_changed");
              return enqueue({ ...recovered, operationId: id, turnId: null, admissionGuard: evidence => {
                authorize();
                recovered.admissionGuard?.(evidence);
              } });
            } }),
        });
        return result;
      };
      for (let count = 0; ; count++) {
        if (count === 32) return waitingForPredecessor();
        const head = await claimLegacyUrgent(input.conversationId, input.project);
        if (!head) break;
        if (head === "tick") return waitingForPredecessor();
        const heldOperation = head.id.replace(/^agenda_/, "legatus_");
        if (agentRegistry().hasDeliveryOperation(heldOperation)) {
          await finishLegacyHandoff(head.id);
          continue;
        }
        const result = await send(heldOperation, head.id, head.text, head.ref, true, head.id);
        if (!result.ok) return head.id === legacy?.operationId ? { ...result, operationId: head.id } : waitingForPredecessor();
        await finishLegacyHandoff(head.id);
        if (head.id === legacy?.operationId) return { ...result, operationId: head.id };
      }
      if (resumeOnly || legacy) return { ok: true, target, outcome: "queued", operationId: legacy?.operationId };

      return send(operation, key, input.text, digest, input.urgent);
    });
  } catch (error) {
    if (!(error instanceof SeatAgendaRefusal || error instanceof DeliveryAdmissionRefusedError)) throw error;
    return { ok: false, outcome: "failed", error: error.message, admission: "refused", status: 409 };
  }
}

/** Resume the finite upgrade backlog, including a Viewer exit between claim and
 * relay reservation. Each pass rereads the persisted source and seat grants. */
export async function resumeLegacyLegatusMessages(ownsTraffic: () => boolean): Promise<boolean> {
  for (const { sender, target, text } of pendingLegacyRoutes()) {
    if (!ownsTraffic()) return false;
    await deliver(() => ownsTraffic() ? sender : null, { conversationId: sender, project: canonicalProject(target),
      text, clientMessageId: "", urgent: true }, true);
  }
  return !pendingLegacyRoutes().some(({ sender, target }) => {
    const seat = currentLegatusSeat(sender);
    const project = canonicalProject(target);
    return seat && legatusSeatProjectAccess(seat)(project) && orchestratorSeatSlotFor(project).active && !hasRequesterRelayCustody(sender);
  });
}
