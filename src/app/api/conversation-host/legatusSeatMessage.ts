import type { NextRequest } from "next/server";
import type { DeliveryOutcome } from "@/lib/delivery";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { agentRegistry } from "@/lib/agent/registry";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { dispatchConversationMessage } from "@/lib/conversation/messageDispatch";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { withConversationActuation } from "@/lib/deliveryActuation";
import { hasRequesterRelayCustody } from "@/lib/externalRelay/ownerAuthority";
import { legatusDeliveryText, legatusMessageDigest, legatusSeatOperationId, queueLegatusMessage, recoverLegatusMessage, SeatAgendaRefusal, validateLegatusSeatMessage, type LegatusSeatMessage } from "@/lib/monitor/seatAgenda";
import { bindLegatusRelay, claimLegacyUrgent, finishLegacyHandoff, finishRelayReservation, LEGATUS_ACCESS_CHANGED, legatusSenderAllowed, markLegacyDirectMessages, migrateLegacyDirectMessages, pendingLegatusRoutes, pendingRelayHead, refusePendingRelay, relayBinding, relayPayload, type LegatusRelayBinding } from "@/lib/monitor/legatusRelay";
import { currentLegatusSeat, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { nativeRelayConversation } from "@/lib/orchestrator/nativeRelayHandoff";
import { settleEarlierLegatusRedirects } from "@/lib/orchestrator/seatChannel";
import { notifyLegatusRelay } from "@/lib/orchestrator/seatChannelSignal";
import { orchestratorSeatSlotFor } from "@/lib/orchestrator/seats";
import { canonicalProject } from "@/lib/projects/aliases";
import { resolveSendReceipt } from "@/lib/runtime/sendSettlement";
import { conversationHostDependencies } from "./dependencies";

const queued = (operationId: string, target: string | null): DeliveryOutcome =>
  ({ ok: true, target, operationId, outcome: "queued" });
const refused = (error: string, operationId?: string): Extract<DeliveryOutcome, { ok: false }> =>
  ({ ok: false, outcome: "failed", error, operationId, ...(operationId ? {} : { admission: "refused" as const }), status: 409 });

export async function deliverLegatusSeatMessage(req: NextRequest, input: LegatusSeatMessage): Promise<DeliveryOutcome> {
  const operation = legatusSeatOperationId(input.conversationId, input.clientMessageId);
  const digest = legatusMessageDigest(input);
  try {
    validateLegatusSeatMessage(input);
    const sender = currentLegatusSeat(input.conversationId);
    if (!sender) throw new SeatAgendaRefusal("the Legatus seat changed before message admission");
    const assertSender = () => {
      let caller: string | null;
      try { caller = nativeRelayConversation(req) ?? callerConversationId(req); }
      catch { throw new DeliveryAdmissionRefusedError(LEGATUS_ACCESS_CHANGED); }
      const current = currentLegatusSeat(caller);
      if (caller !== input.conversationId || !current || current.seatEpoch !== sender.seatEpoch
        || !legatusSeatProjectAccess(current)(input.project) || (input.urgent && hasRequesterRelayCustody(caller))) {
        throw new DeliveryAdmissionRefusedError(LEGATUS_ACCESS_CHANGED);
      }
    };
    assertSender();
    const registry = agentRegistry();
    const legacy = recoverLegatusMessage(input.conversationId, input.clientMessageId);
    const publicId = legacy?.operationId ?? operation;
    const previous = relayBinding(operation);
    if (previous && (previous.digest !== digest || canonicalProject(previous.project) !== input.project))
      throw new SeatAgendaRefusal("the relay key does not match its original send");
    if (legacy) {
      // The exact direct replay proves which of the old non-urgent rows took
      // the direct route. Scheduled sends still use the agenda-only endpoint.
      const saved = await queueLegatusMessage(input);
      if (legacy.state === "failed") return { ...refused(legacy.reason, publicId), resend: legacy.resend };
      if (saved.state === "delivered") return { ok: true, target: input.recipient ?? null, operationId: publicId, outcome: "delivered" };
    }
    const currentReceipt = async (): Promise<DeliveryOutcome | null> => {
      const current = await resolveSendReceipt(operation);
      if (!current) return null;
      if (current.state === "failed") return { ...refused(current.reason ?? "delivery failed", publicId),
        ...(current.resend ? { resend: current.resend } : {}) };
      return { ok: true, target: current.redirectedTo?.conversationId ?? current.conversationId, operationId: publicId,
        outcome: current.state === "delivered" ? "delivered" : "queued", detail: current.reason ?? undefined };
    };
    if (previous && registry.hasLegatusReservation(operation) && relayPayload(operation)?.text != null)
      await finishRelayReservation(operation);
    if (previous && !relayPayload(operation)?.text) return (await currentReceipt()) ?? queued(publicId, previous.recipient);
    // Previous transports could reserve before recording a binding. With no
    // durable payload identity to compare, preserve their original key.
    if (!previous && registry.hasLegatusReservation(operation)) throw new SeatAgendaRefusal("the key already belongs to an earlier delivery");
    const seat = orchestratorSeatSlotFor(input.project).active;
    if (!seat?.conversationId || (!previous && input.recipient && input.recipient !== seat.conversationId))
      throw new SeatAgendaRefusal("the destination seat is unavailable or changed");
    const target = seat.conversationId;
    if (!legacy) {
      const authorize = () => {
        assertSender();
        const current = orchestratorSeatSlotFor(input.project).active;
        if (current?.conversationId !== target || current.seatEpoch !== seat.seatEpoch)
          throw new DeliveryAdmissionRefusedError("recipient_seat_changed");
      };
      authorize();
      const text = await legatusDeliveryText(input.project, input.text, digest, false);
      if (!await bindLegatusRelay({ operation, project: input.project, sender: input.conversationId, sender_epoch: sender.seatEpoch,
        recipient: target, recipient_epoch: seat.seatEpoch, digest, urgent: Number(input.urgent) },
      undefined, { key: input.clientMessageId, text }, authorize))
        throw new SeatAgendaRefusal("the relay key does not match its original send");
    } else if (!input.urgent) {
      await markLegacyDirectMessages([legacy.operationId]);
    }
    let result: Awaited<ReturnType<typeof drainLegatusRoute>>;
    try {
      if (!legacy) await migrateLegacyDirectMessages();
      result = await drainLegatusRoute(input.conversationId, input.project, viewerReleaseOwnsTraffic, operation);
    } catch (error) {
      notifyLegatusRelay(input.project);
      throw error;
    }
    if (result.more) notifyLegatusRelay(input.project);
    if (result.outcome && !result.outcome.ok && result.outcome.error === LEGATUS_ACCESS_CHANGED)
      return { ...result.outcome, operationId: publicId };
    return (await currentReceipt()) ?? queued(publicId, target);
  } catch (error) {
    if (!(error instanceof SeatAgendaRefusal || error instanceof DeliveryAdmissionRefusedError)) throw error;
    return refused(error.message);
  }
}

async function drainLegatusRoute(sender: string, project: string, ownsTraffic: () => boolean, requested?: string):
Promise<{ more?: boolean; outcome?: DeliveryOutcome }> {
  const seat = orchestratorSeatSlotFor(project).active;
  if (!seat?.conversationId || !ownsTraffic()) return {};
  const target = seat.conversationId;
  const dependencies = conversationHostDependencies();
  const registry = agentRegistry();
  return withConversationActuation(target, async lease => {
    const currentSeat = () => {
      const current = orchestratorSeatSlotFor(project).active;
      return ownsTraffic() && current?.conversationId === target && current.seatEpoch === seat.seatEpoch;
    };
    if (!currentSeat()) return {};
    const enqueue = (message: Parameters<typeof dependencies.enqueueStructuredMessage>[0]) =>
      dependencies.enqueueStructuredMessage(message, { actuationLease: lease, authorizeBeforeWrite: message.admissionGuard });
    if (!await settleEarlierLegatusRedirects(project, sender, { enqueue })) return {};
    const send = async (binding: LegatusRelayBinding, key: string, text: string) => {
      const authorize = () => {
        if (!currentSeat()) throw new DeliveryAdmissionRefusedError("recipient_seat_changed");
        if (!legatusSenderAllowed(binding)) throw new DeliveryAdmissionRefusedError(LEGATUS_ACCESS_CHANGED);
        if (registry.hasLegatusReservation(binding.operation) && !registry.hasDeliveryOperation(binding.operation))
          throw new DeliveryAdmissionRefusedError("relay_reservation_history_expired");
      };
      try {
        authorize();
        const request = { conversationId: target, path: "", clientMessageId: key, text, operationId: binding.operation,
          policy: "steer-or-queue" as const, turnId: null, origin: { kind: "agent" as const, role: "legatus",
            project: currentLegatusSeat(sender)?.project, conversationId: sender },
          admissionGuard: authorize, recoveryAuthorityGuard: authorize, images: [] };
        return (await dispatchConversationMessage(request, { ...request, pid: null }, {
          structured: enqueue,
          legacy: message => dependencies.deliverConversationMessage(message, { actuationLease: lease,
            enqueueStructured: recovered => {
              if (recovered.conversationId !== target) throw new DeliveryAdmissionRefusedError("recipient_seat_changed");
              return enqueue({ ...recovered, operationId: binding.operation, turnId: null, admissionGuard: evidence => {
                authorize();
                recovered.admissionGuard?.(evidence);
              } });
            } }),
        })).result;
      } catch (error) {
        if (error instanceof DeliveryAdmissionRefusedError) return refused(error.message);
        throw error;
      }
    };
    let requestedOutcome: DeliveryOutcome | undefined;
    for (let count = 0; count < 32 && currentSeat(); count++) {
      const old = await claimLegacyUrgent(sender, project);
      if (!currentSeat() || old === "tick") return { outcome: requestedOutcome };
      if (old) {
        const operation = old.id.replace(/^agenda_/, "legatus_");
        const stored = relayBinding(operation);
        if (registry.hasLegatusReservation(operation) || (stored && !relayPayload(operation)?.text)) {
          if (stored) await finishRelayReservation(operation);
          await finishLegacyHandoff(old.id);
          continue;
        }
        const current = currentLegatusSeat(sender);
        if (!current) return {};
        const binding = { operation, sender, project, sender_epoch: current.seatEpoch, recipient: target,
          recipient_epoch: seat.seatEpoch, digest: old.ref, urgent: old.urgent };
        if (!await bindLegatusRelay(binding, old.id, { key: old.id, text: old.text })) return {};
        const result = await send(binding, old.id, old.text);
        if (!result.ok && result.error === LEGATUS_ACCESS_CHANGED) await refusePendingRelay(operation, result.error);
        else if (registry.hasLegatusReservation(operation)) await finishRelayReservation(operation);
        else if (!result.ok) return { more: currentSeat(), outcome: operation === requested ? result : requestedOutcome };
        await finishLegacyHandoff(old.id);
        if (operation === requested) requestedOutcome = result;
        continue;
      }
      const head = pendingRelayHead(sender, project);
      if (!head) return { outcome: requestedOutcome };
      if (registry.hasLegatusReservation(head.operation)) {
        await finishRelayReservation(head.operation);
        continue;
      }
      const binding = { ...head, recipient: target, recipient_epoch: seat.seatEpoch };
      if (!await bindLegatusRelay(binding)) return { outcome: requestedOutcome };
      // A predecessor may have been reserved while a restarted worker woke up.
      if (!relayPayload(head.operation)?.text) continue;
      const result = await send(binding, head.operation, head.text);
      if (head.operation === requested) requestedOutcome = result;
      if (registry.hasLegatusReservation(head.operation)) {
        await finishRelayReservation(head.operation);
        continue;
      }
      if (!relayPayload(head.operation)?.text) continue;
      if (!result.ok && result.error === LEGATUS_ACCESS_CHANGED) {
        await refusePendingRelay(head.operation, result.error);
        continue;
      }
      // A transport without a durable acknowledgement leaves the outbox head
      // intact. The same key is recovered after the next readiness signal.
      return { more: !result.ok && currentSeat(), outcome: requestedOutcome };
    }
    return { more: currentSeat(), outcome: requestedOutcome };
  });
}

export async function resumeLegatusMessages(ownsTraffic: () => boolean, projects?: ReadonlySet<string>): Promise<Set<string>> {
  const retry = new Set<string>();
  if (!projects) {
    agentRegistry();
    await migrateLegacyDirectMessages();
  }
  for (const { sender, project: saved } of pendingLegatusRoutes(projects)) {
    if (!ownsTraffic()) break;
    const project = canonicalProject(saved);
    const result = await drainLegatusRoute(sender, project, ownsTraffic);
    if (result.more) retry.add(project);
  }
  return retry;
}
