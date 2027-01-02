import { admitAgentInput } from "@/lib/runtime/telegramAuthority";
import { personMessageOrigin } from "@/lib/team/authorship";
import { teamActor } from "@/lib/team/actor";
import type { TeamActor } from "@/lib/team/contract";
import { currentSeat } from "./seatChannel";
import type { NextRequest } from "next/server";

import { callerConversationId, operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { agentRegistry, deliveryRegistryEntriesForKey, readOnlyConversationLookupFromSnapshot } from "@/lib/agent/registry";
import { performanceSpans } from "@/lib/performanceSpans";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { delegatusMessageOrigin } from "@/lib/runtime/agentMessageAuthor";
import { messageOriginProject, sameMessageOrigin, type MessageOrigin } from "@/lib/runtime/messageOrigin";
import { lookupOriginalSend, type SendReceipt } from "@/lib/runtime/sendSettlement";
import { admittedVoiceBinding } from "@/lib/voiceCompanion/admission";
import { hasRequesterRelayCustody, linkedOwnerRelayAllowed, ownerRelayHandoff, ownerRelayTargetMatches } from "@/lib/externalRelay/ownerAuthority";

import { authorizedManagerSeats, type AuthorizedManagerSeat } from "./authority";
import { deputyAskerOf } from "./deputyAsker";
import { productionManagerAuthoritySources } from "./managerAuthoritySources";
import { linkedSeatRelayMessageText, relayMessageText } from "./relayText";
import { canonicalOrchestratorProject, orchestratorRevocations, orchestratorSeatFor } from "./seats";
import { nativeRelayConversation } from "./nativeRelayHandoff";
import { formerSeatHandoff, registryIdentities } from "./seatAuthority";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";

/** Why a relay was refused under the stable `orchestrator_relay_refused` code.
 * Existing callers match on the code; the reason names the one failed condition. */
export type OrchestratorRelayRefusalReason =
  /** The native relay caller could not be resolved, or its proof ended. */
  | "caller_unverified"
  /** A spawn capability was presented, yet it names no conversation. */
  | "caller_unidentified"
  /** The caller is no seat, gateway, verified owner relay or operator. */
  | "sender_not_authorized"
  /** The caller holds a seat that has no project to relay from. */
  | "sender_seat_without_project"
  /** Between admission and delivery the request resolved to another caller. */
  | "caller_changed"
  /** Between admission and delivery the sender stopped being the seat, or the
      replaced seat of this project, it was admitted as. */
  | "sender_seat_revoked"
  /** Between admission and delivery the sender's seat moved to another project. */
  | "sender_project_changed"
  /** Between admission and delivery the sender's seat was designated anew. */
  | "sender_seat_rotated"
  /** Between admission and delivery the target project's seat changed. */
  | "recipient_seat_changed"
  /** Seat authority could not be read while rechecking before delivery. */
  | "authority_unreadable";

export const ORCHESTRATOR_RELAY_REFUSED = "orchestrator_relay_refused";

/** The admission guard's refusal: the stable code, plus the failed condition. */
export class OrchestratorRelayRefusedError extends DeliveryAdmissionRefusedError {
  constructor(readonly reason: OrchestratorRelayRefusalReason) { super(ORCHESTRATOR_RELAY_REFUSED); }
}

/** A caller-supplied recipient reaches the journal only as a well-formed id. */
const journalConversation = (id: string | null | undefined) => id && /^conversation_[A-Za-z0-9_-]{1,120}$/.test(id) ? id : null;
/** One journal line per refusal: identifiers and the reason, never the text. */
function journalRelayRefusal(reason: OrchestratorRelayRefusalReason, stage: "admission" | "delivery", fields: {
  sender?: string | null; recipient?: string | null; operationId?: string | null; clientMessageId?: string | null;
}): void {
  console.warn("Orchestrator relay refused", JSON.stringify({ event: ORCHESTRATOR_RELAY_REFUSED, reason, stage,
    operationId: fields.operationId ?? null, clientMessageId: fields.clientMessageId?.slice(0, 128) ?? null,
    sender: journalConversation(fields.sender), recipient: journalConversation(fields.recipient) }));
}

type RelayAdmission =
  | { ok: true; text: string; origin: MessageOrigin; recipient: string; requesterRequestId?: string; operationId?: string; terminalReceipt?: SendReceipt; voiceRecoveryReceipt?: SendReceipt; admissionGuard?: () => void;
      /** The reason the guard last refused this admission, for the response. */
      refusalReason?: () => OrchestratorRelayRefusalReason | undefined }
  | { ok: false; status: number; code: string; error: string; reason?: OrchestratorRelayRefusalReason };

/** Shared server-derived payload for admission and durable MCP recovery. */
export function orchestratorRelayPayload(text: string, seat: AuthorizedManagerSeat): { text: string; origin: MessageOrigin } {
  const source = delegatusMessageOrigin("orchestrator", seat.project);
  // Bound presentation before constructing either copy of the payload. The
  // registry must retain exactly the label MCP bound before HTTP dispatch.
  const sourceProject = messageOriginProject(source.project?.slice(0, 120).trim())
    ?? "Unnamed project";
  return {
    text: relayMessageText(text, sourceProject),
    origin: { kind: "agent", role: "orchestrator", project: sourceProject, conversationId: seat.conversationId },
  };
}

/** A seat relay grants no designation or operator authority. Resolve its author
 * from the request capability and durable seats, never a caller-supplied role.
 * The shared conversation-host handlers apply this on both HTTP paths.
 * `trustedActor` is set only by `conversationHostPOST` after it rechecked the
 * operator or member an in-process caller (voice delivery) passed as its actor;
 * no header or body can set it. */
export function admitOrchestratorRelay(
  request: Pick<NextRequest, "headers" | "cookies">,
  project: string,
  recipient: string | undefined,
  text: string,
  clientMessageId?: string,
  voice?: { sessionId: string; proposalId: string },
  trustedActor?: TeamActor,
  expectedRequesterRequestId?: unknown,
): RelayAdmission {
  const refused = (code: string, error: string, status = 403): RelayAdmission => ({ ok: false, status, code, error });
  let conversationId: string | null = null;
  const relayRefused = (reason: OrchestratorRelayRefusalReason, error: string): RelayAdmission => {
    journalRelayRefusal(reason, "admission", { sender: conversationId, recipient, clientMessageId });
    return { ok: false, status: 403, code: ORCHESTRATOR_RELAY_REFUSED, error, reason };
  };
  try { conversationId = nativeRelayConversation(request) ?? callerConversationId(request); }
  catch { return relayRefused("caller_unverified", "the native relay caller changed or could not be verified"); }
  if (!conversationId && request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) {
    return relayRefused("caller_unidentified", "the relay caller's conversation could not be identified");
  }
  const handoff = conversationId ? ownerRelayHandoff(text, conversationId, project) : null;
  const relayPayload = handoff?.payload;
  const requester = handoff?.requester === true;
  if ((requester && !relayPayload) || (expectedRequesterRequestId !== undefined && expectedRequesterRequestId !== relayPayload?.requesterRequestId))
    return relayRefused("sender_not_authorized", "the trusted requester relay turn is no longer authorized");
  const designated = conversationId && !requester
    ? authorizedManagerSeats(productionManagerAuthoritySources()).find((candidate) => candidate.conversationId === conversationId)
    : null;
  const gateway = conversationId && !designated && !requester ? deputyAskerOf(request) : null;
  const owner = !designated && !gateway?.ok ? relayPayload : null;
  const operator = !conversationId && (trustedActor?.kind === "member" || trustedActor?.kind === "operator" || operatorBrowserRequest(request))
    ? trustedActor ?? teamActor(request) : null;
  if (operator && operator.kind !== "member" && operator.kind !== "operator") {
    return relayRefused("authority_unreadable", "the relay author could not be verified; retry the same request");
  }
  /* A replaced seat still hands off to the one that holds its own project now
     (#5490). It holds no authority there: it is a sender, to one recipient. */
  let former: AuthorizedManagerSeat | null = null;
  if (conversationId && !designated && !gateway?.ok && !owner && !requester) {
    try { former = formerSeatHandoff(conversationId, project, registryIdentities); }
    catch { return relayRefused("authority_unreadable", "the relay sender's seat could not be read; retry the same request"); }
  }
  const seat = designated ?? former;
  if ((!seat && !gateway?.ok && !owner && !operator) || (seat && !seat.project)) {
    return relayRefused(seat ? "sender_seat_without_project" : "sender_not_authorized",
      "only a designated orchestrator seat, a replaced seat writing to its successor, the voice gateway, a verified owner relay or the operator may send to an orchestrator");
  }
  const forward = owner ? handoff?.forward : undefined;
  if (forward && (canonicalOrchestratorProject(forward.project) !== canonicalOrchestratorProject(project) || !forward.messages.length))
    return refused("owner_forward_unresolved", "The forward needs message text and the project named by the owner.", 409);
  // A seat relays words, not delivery metadata or a gateway's correlation claim.
  // Refuse rather than silently changing the instruction being forwarded.
  if (seat && /<!--\s*llv:|\[bridge\b/i.test(text)) {
    return refused("relay_reserved_metadata", "relay the message text without Delegatus authority markers or bridge trailers", 400);
  }
  let payload: { text: string; origin: MessageOrigin } = seat ? orchestratorRelayPayload(text, seat) : owner ?? { text, origin: gateway?.ok
    ? { kind: "agent" as const, role: "gateway", conversationId: conversationId! }
    : personMessageOrigin(operator!) };
  if (payload.origin.conversationId) {
    try { payload.origin = admitAgentInput(id => agentRegistry().conversation(id as ViewerConversationId), payload.origin, null); }
    catch { return refused("authority_unreadable", "The relay author is unavailable. Retry the same request.", 503); }
  }
  let voiceBinding: ReturnType<typeof admittedVoiceBinding> = null;
  if (voice) {
    if (seat || gateway?.ok || owner || !operator) return refused("voice_admission_refused", "voice delegation requires the operator's confirmed proposal");
    try { voiceBinding = admittedVoiceBinding({ ...voice, project: canonicalOrchestratorProject(project), recipient, key: clientMessageId?.slice(0, 128).trim(), text }); }
    catch { return refused("voice_evidence_unavailable", "the confirmed proposal could not be read", 503); }
    if (!voiceBinding) return refused("voice_admission_refused", "the voice send does not match a confirmed proposal", 409);
    payload = { text, origin: { ...payload.origin, channel: "voice-delegatus" } };
  }
  const resolved = resolveOrchestratorRelay(project, recipient, payload, text, clientMessageId, seat ?? undefined, voiceBinding);
  // Recover the frozen recipient before comparing report custody. A retry may
  // settle the original source seat's receipt after its designation rotates.
  if (owner && !ownerRelayTargetMatches(conversationId!, project, resolved.ok ? resolved.recipient : recipient, owner.requesterRequestId)) {
    if (owner.requesterRequestId)
      return refused("trusted_requester_project_refused", "the trusted requester's handoff must stay within its granted project", 403);
    return refused("owner_report_seat_unavailable", "the quoted report's source seat is unavailable for this handoff; explain the failure and ask the owner to open that project's seat", 409);
  }
  if (resolved.ok && owner?.requesterRequestId) {
    const requesterRequestId = owner.requesterRequestId;
    return { ...resolved, requesterRequestId, admissionGuard: () => {
      if (!ownerRelayTargetMatches(conversationId!, project, resolved.recipient, requesterRequestId))
        throw new OrchestratorRelayRefusedError("sender_not_authorized");
    } };
  }
  if (!resolved.ok || !seat) return resolved;
  const epoch = orchestratorSeatFor(seat.project!).active?.seatEpoch;
  let lastRefusal: OrchestratorRelayRefusalReason | undefined;
  // The first failed condition, in the order the conditions are checked.
  const failedCondition = (): OrchestratorRelayRefusalReason | null => {
    let caller: string | null;
    try { caller = nativeRelayConversation(request) ?? callerConversationId(request); }
    catch { return "caller_unverified"; }
    try {
      if (caller !== conversationId) return "caller_changed";
      if (hasRequesterRelayCustody(conversationId!)) return "sender_not_authorized";
      const current = former ? formerSeatHandoff(conversationId, project, registryIdentities)
        : authorizedManagerSeats(productionManagerAuthoritySources()).find(candidate => candidate.conversationId === conversationId);
      if (!current) return "sender_seat_revoked";
      if (current.project !== seat.project) return "sender_project_changed";
      if (orchestratorSeatFor(seat.project!).active?.seatEpoch !== epoch) return "sender_seat_rotated";
      if (!resolved.operationId && orchestratorSeatFor(project).active?.conversationId !== resolved.recipient) return "recipient_seat_changed";
      return null;
    } catch { return "authority_unreadable"; }
  };
  return { ...resolved, refusalReason: () => lastRefusal, admissionGuard: () => {
    const reason = failedCondition();
    if (!reason) return;
    // Delivery rechecks the guard more than once; journal each reason once.
    if (lastRefusal !== reason) journalRelayRefusal(reason, "delivery", { sender: conversationId, recipient: resolved.recipient,
      operationId: resolved.operationId, clientMessageId });
    lastRefusal = reason;
    throw new OrchestratorRelayRefusedError(reason);
  } };
}

/** Recipient and durable recovery shared by local and authenticated link relays.
 * This is an in-process admission seam; HTTP headers cannot name its payload. */
export function resolveOrchestratorRelay(
  project: string,
  recipient: string | undefined,
  payload: { text: string; origin: MessageOrigin },
  text: string,
  clientMessageId?: string,
  seat?: AuthorizedManagerSeat,
  voiceBinding: ReturnType<typeof admittedVoiceBinding> = null,
): RelayAdmission {
  const refused = (code: string, error: string, status = 403): RelayAdmission => ({ ok: false, status, code, error });
  const targetProject = canonicalOrchestratorProject(project);
  const target = orchestratorSeatFor(targetProject);
  const key = clientMessageId?.slice(0, 128).trim();
  const formerRecipient = recipient !== undefined && orchestratorRevocations().some(previous =>
    canonicalOrchestratorProject(previous.project) === targetProject && previous.conversationId === recipient);
  let operationId: string | undefined;
  let terminalReceipt: SendReceipt | undefined;
  let voiceRecoveryReceipt: SendReceipt | undefined;
  // Authenticate first, then recover the original destination before choosing
  // today's seat. The durable author and key bind retries across rotation.
  if (key) {
    try {
      const snapshot = agentRegistry().readOnlySnapshot();
      const lookup = readOnlyConversationLookupFromSnapshot(snapshot);
      const canonical = (id: string) => lookup.canonicalConversationId(id as ViewerConversationId);
      const projectRecipients = new Set([
        ...(target.active?.conversationId ? [canonical(target.active.conversationId)] : []),
        ...orchestratorRevocations()
          .filter(previous => canonicalOrchestratorProject(previous.project) === targetProject)
          .map(previous => canonical(previous.conversationId)),
      ]);
      const keyRows = withViewerOperation("orchestrator.relay-recovery", () => performanceSpans.sync("relay.select", () => [
        ...deliveryRegistryEntriesForKey(snapshot, "heldDeliveries", key, [...projectRecipients]),
        ...deliveryRegistryEntriesForKey(snapshot, "deliveryOperationOwners", key, [...projectRecipients]),
      ].map(([, row]) => row))).filter(row => row.clientMessageId === key
        && projectRecipients.has(canonical(row.conversationId))
        && (recipient === undefined || formerRecipient || canonical(row.conversationId) === canonical(recipient)));
      const { linkedSeat, ...legacyLinkedOrigin } = payload.origin;
      const originalRows = keyRows.filter(row => sameMessageOrigin(row.command.origin, payload.origin)
        // A pre-upgrade inbox row can already have a durable reservation.
        // Its frozen author and original words can recover that send once.
        || (linkedSeat && !linkedSeat.installationLabel && sameMessageOrigin(row.command.origin, legacyLinkedOrigin))
        || (seat && row.command.origin?.kind === "agent" && row.command.origin.role === "orchestrator"
          && row.command.origin.conversationId === seat.conversationId));
      if (recipient !== undefined && keyRows.length && !originalRows.length)
        return refused("idempotency_conflict", "the relay key belongs to another sender", 409);
      const originals = new Set(originalRows.map(row => canonical(row.conversationId)));
      if (originals.size > 1) return refused("idempotency_conflict", "the relay key has more than one original recipient", 409);
      if (originals.size === 1) {
        const [originalRecipient] = originals;
        // Project names are presentation. Keep the original server-derived
        // name and prelude while verifying the same authenticated sender.
        const origin = originalRows[0].command.origin;
        if (!origin || (seat && !origin.project)) return refused("idempotency_conflict", "the original relay has no source project", 409);
        const originalText = origin.kind === "agent" && (origin.role === "orchestrator" || origin.linkedSeat) && origin.project
          ? origin.linkedSeat ? linkedSeatRelayMessageText(text, origin.project, origin.linkedSeat) : relayMessageText(text, origin.project)
          : origin.kind === "agent" && origin.role === "owner-relay" ? payload.text : text;
        payload = { text: originalText, origin };
        const original = lookupOriginalSend(snapshot, { conversationId: originalRecipient, clientMessageId: key, ...payload });
        if (original.kind !== "found") return refused("idempotency_conflict", "the relay key does not match its original send", 409);
        operationId = original.operationId;
        if (voiceBinding) voiceRecoveryReceipt = original.receipt;
        terminalReceipt = original.receipt;
        recipient = originalRecipient;
      }
    } catch {
      return refused("relay_evidence_unavailable", "the original relay binding could not be read", 503);
    }
  }
  if (recipient && !operationId && recipient !== target.active?.conversationId
    && orchestratorRevocations().some(previous => canonicalOrchestratorProject(previous.project) === targetProject && previous.conversationId === recipient)) {
    recipient = currentSeat(targetProject)?.conversationId ?? undefined;
  }
  recipient ??= currentSeat(targetProject)?.conversationId ?? undefined;
  if (voiceBinding && !operationId && (target.active?.conversationId !== voiceBinding.proposal.recipient.conversationId
    || target.active?.seatEpoch !== voiceBinding.proposal.recipient.seatEpoch)) {
    return refused("voice_seat_changed", "the orchestrator changed before delivery admission", 409);
  }
  if (!recipient) return refused("orchestrator_not_designated", "the operator must create a designated orchestrator first", 409);
  if (recipient !== target.active?.conversationId) {
    // A frozen target alone is not admission authority. Only the durable
    // original send, with this key, author and payload, licenses its retry.
    const formerSeat = orchestratorRevocations().some((previous) => canonicalOrchestratorProject(previous.project) === targetProject && previous.conversationId === recipient);
    let original = false;
    if (formerSeat && key && operationId) original = true;
    else if (formerSeat && key) {
      try {
        original = lookupOriginalSend(agentRegistry().readOnlySnapshot(), {
          conversationId: recipient, clientMessageId: key, ...payload,
        }).kind === "found";
      } catch { /* Unreadable evidence cannot admit a fresh send. */ }
    }
    if (!original) return refused("orchestrator_not_designated", "the recipient is not currently designated and no matching original send authorizes recovery", 409);
  }
  return { ok: true, ...payload, recipient, ...(operationId ? { operationId } : {}),
    ...(voiceRecoveryReceipt ? { voiceRecoveryReceipt } : {}),
    ...(terminalReceipt ? { terminalReceipt } : {}) };
}

/** Remote senders must be a designated seat of this shared project, or a
 * live owner-tier relay run for its target's project (D5). A designated seat
 * keeps seat authorship, so a seat of another project is never an owner sender.
 * The owner's words are the server-built quote; the body supplies only context. */
export function linkedRelayCaller(conversationId: string | null, project: string, text: string): { conversationId: string; text: string; ownerQuote: boolean; seatEpoch?: number } | null {
  if (!conversationId || hasRequesterRelayCustody(conversationId)) return null;
  const sources = productionManagerAuthoritySources();
  // Authorize and stamp the epoch from the same set of designations.
  const designations = sources.activeSeats();
  const seats = authorizedManagerSeats({ ...sources, activeSeats: () => designations }, conversationId);
  const sender = seats.find(seat => seat.project && canonicalOrchestratorProject(seat.project) === project);
  if (sender?.project) {
    const matches = designations.filter(seat => seat.state === "active" && seat.project === sender.project
      && seat.conversationId && sources.resolveAlias(seat.conversationId) === sender.conversationId);
    return matches.length === 1 ? { conversationId, text, ownerQuote: false, seatEpoch: matches[0]!.seatEpoch } : null;
  }
  if (seats.some(seat => seat.conversationId === conversationId) || !linkedOwnerRelayAllowed(conversationId, project)) return null;
  const handoff = ownerRelayHandoff(text, conversationId, project);
  if (!handoff.payload || handoff.payload.requesterRequestId || handoff.requester || !handoff.linkedText) return null;
  if (handoff.forward && canonicalOrchestratorProject(handoff.forward.project) !== canonicalOrchestratorProject(project)) return null;
  return { conversationId, text: handoff.linkedText, ownerQuote: true };
}
