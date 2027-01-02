import { authorRefusal } from "./messageOrigin";
import { progressArrivalAllowed } from "./operatorMessageJournal";
import { relayBinding, relayPayload } from "@/lib/monitor/legatusRelay";
import { protectsSeatRecipient, structuredHostOrphaned } from "./orphanedHost";
import { relaySeatRevocation } from "@/lib/orchestrator/seatStore";
import fs from "node:fs";
import { checkpointControlFacts, hostControlFactsFromHealth, matchesControlTransport, runtimeControlFacts } from "@/lib/agentState/control";
import { readControlProjection } from "@/lib/agentState/controlStore";
import { cancelSendFailureNotice, recordSendFailureNotice } from "./sendFailureNotice";
import { structuredDeliveryHostForConversation } from "./structuredDeliveryController";
import { processIdentityMayOwn, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import { forEachCooperatively, yieldToRuntime } from "@/lib/cooperative";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { SEND_SEAT_REVOKED_REASON, seatChannelRecord, seatRedirectKey } from "@/lib/orchestrator/seatChannel";
export { SEND_SEAT_REVOKED_REASON } from "@/lib/orchestrator/seatChannel";
import {
  agentRegistry,
  structuredClaimIdentity,
  conversationRegistryEntries,
  deliveryRegistryEntriesForKey,
  ownsItsSettlement,
  readOnlyConversationLookupFromSnapshot,
  resolveConversationAlias,
  type AgentRegistry,
  type DeliveryOperationOwner,
  type DeliveryRoute,
  type DeliveryTerminalDisposition,
  type RegistryConversation,
  type RegistryFile,
} from "@/lib/agent/registry";
import { MIGRATION_DELIVERY_CANCELLATION_PREFIX } from "@/lib/accounts/migration/intentLiveness";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { registryHotKeysMatching, registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import type { HeldDelivery, ViewerConversationId } from "@/lib/accounts/migration/contracts";

import { readConfirmedSendEvidence, type ConfirmedSendEvidence } from "./confirmedSend";
import { admittedMessageTextForms } from "./admittedMessageText";
import { sameMessageOrigin, type MessageOrigin } from "./messageOrigin";
import { structuredContentDigest } from "./structuredContent";
import { runtimeHostClient, readRuntimeSession, type RuntimeHostClient, type RuntimeWriteOptions } from "./client";
import {
  RUNTIME_DELIVERY_DISCARDED_REASON,
  normalizeRuntimeDeliveryFailure,
  pristineJournalAdmission,
  type RuntimeDeliveryMode,
  type RuntimeDeliveryFailure,
  type RuntimeOperationReceipt,
  type RuntimeOperationResult,
  type RuntimeReceiptStatus,
} from "./contracts";
import { isHostResumePhase, readDeliveryProgress, deliveryProgressPath, ownedDeliveryProgressStore, type DeliveryProgressRecord, type DeliveryProgressSink } from "./deliveryProgress";
import { readEvidence, readEvidenceSync, readEvidenceWithin, unreadableEvidence, type Evidence } from "./evidence";
import { DELIVERY_NEVER_HANDED_OVER, DELIVERY_UNVERIFIED_AFTER_ACTUATION } from "./unverifiedDeliveryReasons";

/**
 * Settlement of accepted sends (#1131).
 *
 * `send_message` answers `queued` the moment the runtime host admits the
 * operation, and until now that could be the LAST thing anyone ever said about
 * it. A delivery that the drain never executed — because the host it was
 * addressed to went away, or because the effect was simply never picked up —
 * rested at `queued` forever: the reservation stayed `delivery-uncertain`, the
 * receipt stayed non-terminal, and nothing anywhere turned that into an answer.
 * A production deployer holding a paused cutover sat idle for forty minutes on
 * exactly this, and the only thing that noticed was the sender's own suspicion.
 *
 * Two rules govern the fix, and the second matters more than the first:
 *
 * - **`queued` is never a final answer.** {@link resolveSendReceipt} answers
 *   what became of the id `send_message` returned, and past the settlement
 *   deadline it ENDS the send rather than reporting acceptance a second time.
 * - **An uncertain send stays uncertain.** Once actuation has started the state
 *   is absorbing: never reclassified as unexecuted, never advertised as safely
 *   resendable. Delivering a deployment instruction twice is a worse incident
 *   than the silence this issue is about.
 *
 * ── ONE MECHANISM, TWO CALLERS ────────────────────────────────────────────
 *
 * The settlement runs where the question is asked: a caller holding an
 * operation id asks what became of it, and an accepted send past its deadline
 * is settled by that read, from whatever evidence exists, including none. A
 * background sweep alone would settle a send only while the process that owns
 * it is healthy, which is exactly when the send was least likely to be lost.
 *
 * The read alone left the deadline to whoever happened to look, and with the
 * browser closed nobody did (incident 2026-10-06). So the delivery controller
 * also runs {@link settleDueSends} on a timer: the same deadline, the same
 * evidence and the same verdicts, applied without a reader. Neither caller
 * replaces the other.
 *
 * The deadline itself is durable — the reservation's own acceptance time — so
 * it survives every restart on both sides and needs nothing to be running.
 *
 * ── WHY THIS NEVER CALLS A DUPLICATE SAFE ─────────────────────────────────
 *
 * Declaring a send failed is only honest if the send can no longer happen, so
 * the settlement never merely relabels a reservation: where the journal can be
 * reached it terminalizes the OPERATION first, and only writes `failed` on the
 * reservation once that succeeded. Two properties of the journal make that a
 * real fence rather than a hopeful one:
 *
 * - terminalizing an operation marks its outbox row completed inside the same
 *   `BEGIN IMMEDIATE` transaction, so the effect is gone from every later
 *   effect batch; and
 * - the delivery queue must move an effect to `delivering` BEFORE it calls
 *   `host.send`, and the journal refuses that transition out of a terminal
 *   state — so an executor that had already batched the effect is stopped at
 *   the transition rather than at the send.
 *
 * Where the journal CANNOT be reached, the settled record is itself the fence:
 * {@link sendIsSettled} is read by the delivery queue before it actuates a
 * message effect, so a send this module ended during an outage is not delivered
 * late when the runtime comes back. An answer a caller already has must stay
 * true afterwards.
 *
 * That fence proves non-execution only where the journal still shows the send
 * as unexecuted, and that is the ONLY thing this module will call safe to send
 * again. Everything else it settles is `unverified`: a send the executor took
 * may have reached the recipient, and so may a send whose journal record cannot
 * be found or cannot be read at all — an absent record is not a proof of
 * absence. Being wrong in that direction costs a caller one verification; being
 * wrong in the other direction delivers a deployment instruction twice. Nothing
 * here retries anything on its own — a resend is the caller's decision, made
 * against a receipt that states whether it is safe.
 */

/** The failure reasons this module writes. The durable record also carries a
    structured disposition beside them, so the receipt never has to read prose
    to know whether a resend can duplicate. */
export const SEND_LOST_REASON =
  "accepted for delivery but never executed; the delivery journal has fenced it, so it cannot arrive and may be sent again";
export const SEND_UNVERIFIED_REASON =
  "delivery was started and never settled; whether it reached the recipient is unknown, so sending it again may deliver it twice";
/** Operator-authored terminal state. The journal and registry both retain this
    token so a partial cross-store write converges back to the visible discard. */
export const SEND_DISCARDED_REASON = RUNTIME_DELIVERY_DISCARDED_REASON;
/** No journal operation was ever found for this send — the legacy delivery path
    never creates one, and a record can also be pruned. Non-execution is
    unproven either way, so it settles like any other unverified send. */
export const SEND_UNRECORDED_REASON =
  "delivery was accepted and the delivery journal holds no record of it; whether it reached the recipient is unknown, so sending it again may deliver it twice";
/** The runtime host could not give this send a terminal answer — it could not
    be asked at all, or it could be asked and would not accept the fence. The
    send is ended anyway, which is the whole point of a deadline that does not
    depend on anything being healthy, and ended as unverified, because a host
    that cannot answer is a reason to know less and never a proof that nothing
    executed. The durable record is the fence in this case, and the delivery
    queue reads it before it actuates anything. */
export const SEND_UNSETTLEABLE_REASON =
  "delivery was accepted and the runtime host could not give it a terminal answer; it is fenced from being delivered later, but whether it already reached the recipient is unknown";

/**
 * How long an accepted send may rest unsettled before a receipt query ends it.
 *
 * This is a settlement deadline, not a delivery timeout: nothing waits on it,
 * nothing fires when it passes, and widening it would only make a dropped send
 * take longer to become an answer. It is generous enough that an ordinary
 * drain, host recovery or reconnection finishes well inside it.
 */
export const SEND_SETTLEMENT_WINDOW_MS = 10 * 60_000;
export const OPERATOR_RESUME_LIMIT_MS = 15 * 60_000;

/** Startup may have seated the host before the first drain. A reservation
    predating this process crossed that boundary even without a wait note.
    Sends accepted during startup or a later recovery retain their marker. */
export function operatorResumeDeadline(note: DeliveryProgressRecord | null | undefined, admittedAt?: string): number | null {
  const start = parseTime(admittedAt ?? note?.admittedAt);
  if (start === null) return null;
  const resumed = start < performance.timeOrigin
    || (note && (isHostResumePhase(note.waitReason) || note.phaseHistory?.some(step => isHostResumePhase(step.phase))));
  // Leave the ordinary handover window after a proven orphan wait. A
  // registration alone still expires fifteen minutes from acceptance.
  const observed = parseTime(note?.orchestratorWaitAt);
  if (note && observed !== null && observed >= start && !note.terminal) {
    return Math.max(start + OPERATOR_RESUME_LIMIT_MS, observed + SEND_SETTLEMENT_WINDOW_MS);
  }
  return resumed ? start + OPERATOR_RESUME_LIMIT_MS : null;
}

/**
 * A retained registry turn without fresh host evidence has a finite ceiling.
 * Fresh observations renew the separate turn-boundary window, for as long as
 * the host keeps working. Admission age never ends that live-turn protection.
 */
const SEND_SETTLEMENT_IN_TURN_CEILING_MS = 60 * 60_000;

/**
 * How long one evidence read of a settlement may stay unanswered: the host's
 * own delivery evidence, the journal's status, the journal's fence. Past it
 * the read is unreadable, which settles the send exactly as an outage does.
 */
const SEND_SETTLEMENT_READ_MS = 10_000;

/** Receipt statuses that mean the recipient has the message. */
const DELIVERED_RECEIPT_STATUSES: ReadonlySet<RuntimeReceiptStatus> = new Set<RuntimeReceiptStatus>([
  "delivered",
  "turn-started",
  "steered",
]);

export type SendReceiptState = "delivered" | "failed" | "in-flight";

/** What a caller may do with a settled send without risking a second delivery. */
export type SendResendGuidance =
  /** It arrived. Sending it again would be a second instruction, not a retry. */
  | "not-needed"
  /** It provably never executed and is fenced; the same instruction may be sent again. */
  | "safe"
  /** Its fate is unknown; verify the recipient before sending it again. */
  | "verify-first";

export interface SendReceipt {
  turnId?: string;
  redirectedTo?: { operationId: string; conversationId: string };
  operationId: string;
  /** What was accepted under this id. Read from the durable record, so it
      survives the journal that admitted it. `inject` (#1560) is here for the
      same reason the others are: a caller asking what became of an operation
      must be told which operation it was, and an injection settled as if it
      were a send would invite a resend that the engine does not deduplicate. */
  kind: "send" | "steer" | "inject";
  conversationId: string | null;
  /** The idempotency key the send was admitted under, when the record kept it. */
  clientMessageId: string | null;
  state: SendReceiptState;
  /** Why it failed, or what it is still waiting on. */
  reason: string | null;
  primaryFailure?: RuntimeDeliveryFailure;
  acceptedAt: string | null;
  settledAt: string | null;
  /** True when re-sending this instruction could deliver it a second time. */
  duplicateRisk: boolean;
  resend: SendResendGuidance | null;
  /** Where THIS answer came from: `delivery-journal` when the runtime journal
      was asked and answered during the query, `delivery-record` when the
      durable reservation and its owner row were the whole evidence. */
  evidence: "delivery-journal" | "delivery-record";
  /** How the message reaches a running turn when that takes more than a plain
      send: `interrupt-then-turn-started` on an engine without steer (Copilot),
      whose message interrupts the running turn and starts the next one. Never
      `steered`. Present while that delivery is in flight and after it
      settles; absent on every other send. */
  delivery?: RuntimeDeliveryMode;
  /** The running turn that delivery interrupted. */
  interruptedTurnId?: string;
  /** When the recipient seat or the installation owner acknowledged this
      unconfirmed delivery (`dismiss_attention` target `unconfirmed-delivery`).
      The outcome and the resend guidance above are unchanged; a reader that
      counts unconfirmed messages stops counting this one. Absent until then. */
  acknowledgedAt?: string;
  /** Present when the uncertainty of a send that was never confirmed was
      closed because its recipient was a seat conversation a rotation replaced
      a day or more before (16.12). The state stays what it was: such a send is
      never reported as delivered. */
  closedAs?: { outcome: "superseded-by-rotation"; reason: string; at: string; successorConversationId: string | null };
}

const SUPERSEDED_BY_ROTATION_REASON = "superseded by rotation: the recipient seat conversation was replaced and nobody reads it any more";

function closedAsField(owner: { incomingUncertaintyAcknowledgement?: { at: string; by: { kind: string; conversationId: string | null } } } | null | undefined): Pick<SendReceipt, "closedAs"> {
  const acknowledgement = owner?.incomingUncertaintyAcknowledgement;
  return acknowledgement?.by.kind === "rotation" ? { closedAs: { outcome: "superseded-by-rotation", reason: SUPERSEDED_BY_ROTATION_REASON,
    at: acknowledgement.at, successorConversationId: acknowledgement.by.conversationId } } : {};
}

type RouteSource = { delivery?: unknown; interruptedTurnId?: unknown } | null | undefined;

/** The receipt fields for a recorded delivery route, or none. */
function routeFields(source: RouteSource): Pick<SendReceipt, "delivery" | "interruptedTurnId"> {
  if (source?.delivery !== "interrupt-then-turn-started") return {};
  return {
    delivery: source.delivery,
    ...(typeof source.interruptedTurnId === "string" && source.interruptedTurnId
      ? { interruptedTurnId: source.interruptedTurnId }
      : {}),
  };
}

/** The route a journal receipt recorded, in the shape the delivery record keeps. */
export function deliveryRouteOf(receipt: RouteSource): DeliveryRoute | null {
  const fields = routeFields(receipt);
  return fields.delivery ? { delivery: fields.delivery, interruptedTurnId: fields.interruptedTurnId ?? null } : null;
}

export interface SendSettlementPorts {
  registry?: AgentRegistry;
  client?: RuntimeHostClient | null;
  /** A background owner rechecks its lifetime after asynchronous evidence. */
  assertActive?: () => void;
  now?: () => number;
  windowMs?: number;
  inTurnCeilingMs?: number;
  /** An owning workflow may impose an earlier absolute cutoff on an admitted
      send. Started work remains governed by its durable activity evidence. */
  absoluteDeadline?: number;
  /** The engine echoed this very operation, so even an ending that called it
      never executed is open to the recipient's own evidence. */
  echoed?: boolean;
  /** The bound on each evidence read; tests shorten it. */
  readMs?: number;
  /** The progress records a settled receipt is mirrored into; the Viewer's
      own store by default, and none in a process that holds none. */
  progress?: (Pick<DeliveryProgressSink, "settle"> & Partial<Pick<DeliveryProgressSink, "get" | "deadline" | "note">>) | null;
}

function settlementProgress(ports: SendSettlementPorts, operationId: string): DeliveryProgressRecord | null {
  const selected = ports.progress?.get?.(operationId);
  if (selected) return selected;
  const owned = ownedDeliveryProgressStore();
  return owned?.get(operationId) ?? readDeliveryProgress([operationId], deliveryProgressPath()).get(operationId) ?? null;
}

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The moment the send was accepted for delivery. */
function acceptedAtOf(delivery: HeldDelivery): string {
  return delivery.assignedAt ?? delivery.createdAt;
}

function deliveryForOperation(file: RegistryFile, operationId: string): HeldDelivery | null {
  const owner = file.deliveryOperationOwners[operationId];
  const delivery = owner
    ? file.heldDeliveries[owner.deliveryId]
    : Object.values(file.heldDeliveries).find((candidate) => candidate.command.operationId === operationId);
  return delivery ?? null;
}

/**
 * The row a RETRY attempt owns, when this id names one (#1131).
 *
 * A retry is admitted as a fresh operation under a new id, and that id is what
 * the caller is handed. It shares the send's reservation, but not the
 * reservation's answer: the reservation is still terminal from the attempt this
 * one replaces, and reporting that verdict for an attempt that is queued right
 * now would be the dead attempt's answer given for a live one. So an attempt
 * row carries its own acceptance time and its own settlement, and everything
 * below reads it in place of the reservation wherever the two differ.
 */
function retryAttemptOwner(file: RegistryFile, operationId: string): DeliveryOperationOwner | null {
  const owner = file.deliveryOperationOwners[operationId];
  /* A direct admission (A2) settles on its own row the same way: no
     reservation answers for it. */
  return ownsItsSettlement(owner) ? owner! : null;
}

/**
 * What a caller may do next, from the durable disposition rather than prose.
 *
 * `safe` requires the record to POSITIVELY say the send was fenced before
 * anything could execute it. A record that says nothing — one written before
 * the disposition existed, one settled by a path that proved nothing — is not a
 * fenced send, so it is answered as unverified. That is the whole difference
 * between "we know this never ran" and "we never found out".
 */
function resendGuidance(
  disposition: DeliveryTerminalDisposition | null,
  reason: string | null,
): { duplicateRisk: boolean; resend: SendResendGuidance } {
  const fenced = disposition === "lost" || (disposition === null && (reason === SEND_LOST_REASON || reason === SEND_SEAT_REVOKED_REASON));
  return fenced
    ? { duplicateRisk: false, resend: "safe" }
    : { duplicateRisk: true, resend: "verify-first" };
}

/**
 * What became of one operation id, from the durable delivery record.
 *
 * The answer reads `deliveryOperationOwners` for the settlement — that index
 * survives reservation compaction, so a compacted unverified failure cannot
 * come back as a safe one — and the reservation for what only it still holds. A
 * caller that asks about an id nothing ever admitted gets `null` rather than an
 * invented in-flight answer.
 */
export function sendReceiptFor(file: RegistryFile, operationId: string): SendReceipt | null {
  const owner = file.deliveryOperationOwners[operationId];
  const delivery = deliveryForOperation(file, operationId);
  if (!owner && !delivery) return null;
  const attempt = retryAttemptOwner(file, operationId);
  /* The acknowledgement lives on this operation's own owner row, the record
     the alarm's count is kept from, so every reader joins the same mark. */
  const acknowledgedAt = owner?.incomingUncertaintyAcknowledgement?.at;
  const acknowledged = acknowledgedAt ? { acknowledgedAt } : {};
  const conversationId = (delivery?.conversationId ?? owner?.conversationId) ?? null;
  const clientMessageId = (delivery?.clientMessageId ?? owner?.clientMessageId) ?? null;
  const kind = (delivery?.command ?? owner?.command)?.kind ?? "send";
  const acceptedAt = attempt ? attempt.createdAt : delivery ? acceptedAtOf(delivery) : owner?.createdAt ?? null;
  /* The reservation wins when it is still present — it carries the reason and
     the delivery time — and the owner row answers once it has been compacted
     away. The two never disagree: the owner is synchronized from the
     reservation every time one settles. A retry ATTEMPT is the exception, and
     the only one: it shares the reservation with the attempt it replaces, so
     the reservation's terminal answer belongs to that earlier attempt and this
     row keeps its own. */
  const terminalState = attempt
    ? attempt.terminalState
    : delivery && (delivery.state === "delivered" || delivery.state === "failed")
      ? delivery.state
      : owner?.terminalState ?? null;
  if (terminalState === "delivered") {
    return {
      operationId,
      kind,
      conversationId,
      clientMessageId,
      state: "delivered",
      ...(owner?.batchId ? { turnId: owner.batchId } : {}),
      reason: null,
      acceptedAt,
      settledAt: attempt ? attempt.settledAt : delivery?.deliveredAt ?? owner?.settledAt ?? null,
      duplicateRisk: false,
      resend: "not-needed",
      evidence: "delivery-record",
      ...routeFields(attempt ?? owner),
    };
  }
  if (terminalState === "failed") {
    const storedReason = attempt ? attempt.terminalReason : delivery?.error ?? owner?.terminalReason ?? null;
    const settledOwner = attempt ?? owner;
    // Keep the journal's original refusal on the held delivery for internal
    // recovery predicates, while the durable caller receipt exposes the
    // classifier's canonical loss reason beside that primary failure.
    const reason = settledOwner?.terminalDisposition === "lost" && settledOwner.primaryFailure
      ? SEND_LOST_REASON : storedReason;
    return {
      operationId,
      kind,
      conversationId,
      clientMessageId,
      state: "failed",
      reason,
      ...(settledOwner?.primaryFailure ? { primaryFailure: settledOwner.primaryFailure } : {}),
      acceptedAt,
      settledAt: owner?.settledAt ?? null,
      ...resendGuidance(settledOwner?.terminalDisposition ?? null, reason),
      evidence: "delivery-record",
      ...acknowledged,
      ...closedAsField(owner),
    };
  }
  return {
    operationId,
    kind,
    conversationId,
    clientMessageId,
    state: "in-flight",
    reason: delivery?.state === "held"
      ? heldWaitReason(file, delivery)
      : "accepted for delivery and not settled yet",
    acceptedAt,
    settledAt: null,
    duplicateRisk: false,
    resend: null,
    evidence: "delivery-record",
    ...acknowledged,
  };
}

/**
 * What became of a launch's first message, including every retry admitted for
 * it. A retry settles on its own row while the original keeps its failed
 * answer, so the original alone cannot prove the instruction is finished.
 */
export function firstMessageReceiptFor(file: RegistryFile, launchId: string): SendReceipt | null {
  const operationId = `spawn_message_${launchId}`;
  const original = sendReceiptFor(file, operationId);
  const source = file.deliveryOperationOwners[operationId];
  if (!original) return null;
  const conversations = new Set([original.conversationId, source?.conversationId].filter((id): id is ViewerConversationId => !!id));
  const owners = [...conversations].flatMap(id => registryRowsMatching(file, "deliveryOperationOwners", "conversationId", id));
  const chain = new Set([operationId]);
  for (let size = 0; size !== chain.size;) {
    size = chain.size;
    for (const owner of owners) if (owner.retryOfOperationId
      && (chain.has(owner.retryOfOperationId) || !!source && owner.deliveryId === source.deliveryId)) chain.add(owner.command.operationId);
  }
  chain.delete(operationId);
  if (!chain.size) return original;
  const receipts = [original, ...[...chain].flatMap(id => sendReceiptFor(file, id) ?? [])];
  return receipts.find(receipt => receipt.state === "in-flight") ?? receipts.find(receipt => receipt.state === "delivered")
    ?? (original.duplicateRisk || !receipts.some(receipt => receipt.duplicateRisk) ? original
      : { ...original, duplicateRisk: true, resend: "verify-first" });
}

/**
 * What a held send is waiting on, as a reason code the composer translates.
 *
 * Only an account switch holds a reservation, and the record names it when
 * the hold is placed. While the switch itself still waits for the running turn
 * to end, the code says that, so the operator learns the message goes out once
 * the turn is over and the switch has landed. A failed switch instead names
 * the explicit retry or cancellation it needs before delivery can resume.
 */
export function heldWaitReason(file: RegistryFile, delivery: HeldDelivery): "switching-accounts" | "switch-after-turn" | "switch-failed" {
  const migration = file.conversations[delivery.conversationId]?.migration;
  if (delivery.fencedBy === migration?.operationId) {
    if (migration?.phase === "failed-recoverable") return "switch-failed";
    if (migration?.phase === "waiting-turn") return "switch-after-turn";
  }
  return delivery.waitReason ?? "switching-accounts";
}

/**
 * The settlement's answer in the shape a runtime receipt reader expects.
 *
 * The operation API answers `{ operationId, receipt }`, and during an outage
 * the journal that would have supplied the receipt is exactly what cannot be
 * reached — which used to make an accepted send unqueryable for the length of
 * the outage. Everything here comes off the durable record, so the endpoint can
 * answer from it alone; the journal's own receipt is preferred wherever it can
 * still be read, because it carries more than the record ever holds.
 */
export function runtimeReceiptForSend(receipt: SendReceipt): RuntimeOperationReceipt {
  return {
    operationId: receipt.operationId,
    idempotencyKey: receipt.clientMessageId ?? "",
    conversationId: receipt.conversationId ?? "",
    kind: receipt.kind,
    status: receipt.state === "in-flight" ? "queued" : receipt.state,
    reason: receipt.reason,
    ...(receipt.primaryFailure ? { primaryFailure: receipt.primaryFailure } : {}),
    at: receipt.settledAt ?? receipt.acceptedAt ?? new Date(0).toISOString(),
    ...(receipt.acceptedAt ? { admittedAt: receipt.acceptedAt } : {}),
    ...(receipt.resend ? { resend: receipt.resend } : {}),
    ...(receipt.redirectedTo ? { redirectedTo: receipt.redirectedTo } : {}),
    ...(receipt.turnId ? { turnId: receipt.turnId } : {}),
    ...(receipt.delivery ? { delivery: receipt.delivery } : {}),
    ...(receipt.interruptedTurnId ? { interruptedTurnId: receipt.interruptedTurnId } : {}),
    revision: 1,
  };
}

/**
 * Whether the durable delivery record has already ended this send.
 *
 * The delivery queue asks this before it actuates a message effect. A send that
 * a receipt query settled while the runtime host was unreachable has an answer
 * out in the world already; delivering it once the socket comes back would make
 * that answer a lie and put the instruction in front of the recipient long
 * after the sender was told it had not arrived.
 */
export function sendIsSettled(file: RegistryFile, operationId: string): boolean {
  return sendReceiptFor(file, operationId)?.state === "failed";
}

/** A terminal answer the journal has already reached, and what it proves. */
export interface JournalVerdict {
  state: "delivered" | "failed";
  disposition: DeliveryTerminalDisposition;
  reason: string | null;
  primaryFailure?: RuntimeDeliveryFailure;
}

/**
 * The journal's own answer, read as a settlement.
 *
 * `failed` and `rejected` are written on a message effect only where the send
 * never reached the engine, and `uncertain` wherever it may have — the delivery
 * queue keeps that distinction exact, which is what lets a fenced send be
 * called safe without guessing. An open or missing status is not a verdict and
 * returns null; the caller decides what to do about it. A failed receipt whose
 * reason records the operator's Discard keeps that visible terminal reason.
 *
 * The receipt query and the controller's startup reconciliation both read the
 * journal for the same question, so they read it through this — one classifier,
 * rather than two that can drift into disagreeing about what a status proves.
 */
export function journalVerdict(
  status: RuntimeReceiptStatus | null,
  reason: string | null | undefined = null,
  primaryFailure?: RuntimeDeliveryFailure,
): JournalVerdict | null {
  if (status === null) return null;
  if (DELIVERED_RECEIPT_STATUSES.has(status)) {
    return { state: "delivered", disposition: "delivered", reason: null };
  }
  /* The queue writes `failed` with this reason only when the journal refused
     the absorbing `uncertain` for a send it had handed to the engine
     (2026-11-09). It is the same fact: actuation began, so the send keeps its
     duplicate risk and stays open to a late canonical acknowledgement, never
     reported as fenced and safe to send again. */
  if ((status === "failed" || status === "rejected") && typeof reason === "string"
    && (reason.startsWith(DELIVERY_UNVERIFIED_AFTER_ACTUATION) || reason === SEND_UNVERIFIED_REASON
      || reason === SEND_UNRECORDED_REASON || reason === SEND_UNSETTLEABLE_REASON)) {
    return { state: "failed", disposition: "unverified",
      reason: reason.startsWith(DELIVERY_UNVERIFIED_AFTER_ACTUATION) ? SEND_UNVERIFIED_REASON : reason };
  }
  if (status === "failed" && authorRefusal(reason)) return { state: "failed", disposition: "lost", reason };
  if (status === "failed" || status === "rejected") {
    const primary = normalizeRuntimeDeliveryFailure(primaryFailure)
      ?? (reason !== SEND_LOST_REASON && reason !== DELIVERY_NEVER_HANDED_OVER && reason !== SEND_DISCARDED_REASON && reason !== SEND_SEAT_REVOKED_REASON
        ? normalizeRuntimeDeliveryFailure({ status, reason: reason ?? null }) : undefined);
    return {
      state: "failed",
      // A discarded uncertain attempt may already have reached the engine.
      // Recovery must retain that duplicate risk before registry projection.
      disposition: reason === SEND_DISCARDED_REASON ? "unverified" : "lost",
      reason: reason === SEND_DISCARDED_REASON || reason === SEND_SEAT_REVOKED_REASON ? reason : SEND_LOST_REASON,
      ...(primary ? { primaryFailure: primary } : {}),
    };
  }
  if (status === "uncertain") {
    return { state: "failed", disposition: "unverified", reason: SEND_UNVERIFIED_REASON };
  }
  return null;
}

/** Canonical evidence acknowledges the original operation without sending it.
    The journal's transaction decides whether acknowledgement or discard won;
    a stale status read cannot make that decision in the Viewer. */
export async function confirmJournalDelivery(
  client: Pick<RuntimeHostClient, "transitionOperation" | "operationStatus">,
  operationId: string,
  evidence?: ConfirmedSendEvidence | null,
  options?: RuntimeWriteOptions,
  onUncommitted?: () => void,
): Promise<{
  operationId: string; verdict: JournalVerdict; route: DeliveryRoute | null;
} | null> {
  let result;
  try {
    result = await client.transitionOperation(operationId, "delivered", evidence?.turnId ? { turnId: evidence.turnId } : {}, {
      ...options, confirmedDelivery: true, awaitProjection: true,
    });
  } catch {
    result = await client.operationStatus(operationId, { timeoutMs: options?.timeoutMs, signal: options?.signal, currentRetryLeaf: true });
    // A readback of the prior failure after a transport error leaves the
    // confirmation owed. Discard and migration cancellation are final.
    const receipt = result?.receipt;
    if (receipt && !DELIVERED_RECEIPT_STATUSES.has(receipt.status)
      && receipt.reason !== SEND_DISCARDED_REASON
      && !receipt.reason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)) onUncommitted?.();
  }
  const verdict = journalVerdict(result?.receipt.status ?? null, result?.receipt.reason, result?.receipt.primaryFailure);
  return result && verdict && (verdict.state === "delivered" || result.receipt.reason === SEND_DISCARDED_REASON)
    ? { operationId: result.operationId, verdict, route: deliveryRouteOf(result.receipt) } : null;
}

/**
 * Terminalizes an operation the journal still shows as unexecuted.
 *
 * Failing it outright clears its outbox row in the same transaction and makes
 * the later `delivering` transition illegal, so the send is fenced — and this
 * is the one path that can prove non-execution, which is why it is the one that
 * may report `lost`.
 */
async function fenceOperation(
  client: RuntimeHostClient,
  operationId: string,
  receipt: RuntimeOperationReceipt,
): Promise<JournalVerdict | null> {
  if (!pristineJournalAdmission(receipt)) {
    /* Earlier actuation can leave a delivering or requeued receipt. Close it
       as unverified. Older runtime hosts use the same reason on failed. */
    try {
      await client.transitionOperation(operationId, "uncertain", { reason: SEND_UNVERIFIED_REASON });
    } catch {
      try {
        await client.transitionOperation(operationId, "failed", { reason: SEND_UNVERIFIED_REASON });
      } catch (error) {
        let current: RuntimeOperationResult | null;
        try { current = await client.operationStatus(operationId); }
        catch { throw error; }
        const verdict = journalVerdict(current?.receipt.status ?? null, current?.receipt.reason, current?.receipt.primaryFailure);
        if (verdict) return verdict;
        throw error;
      }
    }
    return { state: "failed", disposition: "unverified", reason: SEND_UNVERIFIED_REASON };
  }
  try {
    await client.transitionOperation(operationId, "failed", { reason: SEND_LOST_REASON },
      { fromStatuses: ["pending", "queued"], requirePristineAdmission: true, preserveOnWriterReplacement: true });
    return { state: "failed", disposition: "lost", reason: SEND_LOST_REASON };
  } catch (error) {
    // Acceptance can win between the read and the fence. Its actual outcome
    // must answer the operator before a stale read can call a resend safe.
    let current: RuntimeOperationResult | null;
    try { current = await client.operationStatus(operationId, { currentRetryLeaf: true }); }
    catch { throw error; }
    const verdict = journalVerdict(current?.receipt.status ?? null, current?.receipt.reason, current?.receipt.primaryFailure);
    if (verdict) return verdict;
    // A competing executor won the claim. Re-evaluate the live turn before
    // ending a delivery whose original deadline only bounded its admission.
    if (current?.receipt.status === "delivering") return null;
    if (current && !pristineJournalAdmission(current.receipt)) {
      return fenceOperation(client, current.operationId, current.receipt);
    }
    throw error;
  }
}

/**
 * The turn reference the recipient's current generation is publishing, or null
 * when it publishes none — including when it has no live structured host at
 * all, which is the case a lost send most often sits in.
 */
function awaitingRecipientTurn(
  registry: AgentRegistry,
  file: RegistryFile,
  conversationId: ViewerConversationId,
): boolean {
  const conversation = registry.conversation(conversationId);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return false;
  const entry = file.entries[sessionKeyId({ engine: conversation.engine, sessionId: generation.id })];
  const host = structuredDeliveryHostForConversation(conversationId, registry);
  const live = host?.agentControlState?.();
  if (live?.sessionKey === generation.id && matchesControlTransport(live, entry?.structuredHost)) {
    return live.turnId !== null && (live.status === "active" || live.status === "attention");
  }
  const projection = entry && readControlProjection(registry, entry, conversation.id);
  if (projection) return projection.facts.turn.determined && projection.facts.turn.value.state === "open";
  return checkpointControlFacts(entry?.structuredHost).turnId !== null;
}

/** The registry publication that a live-turn observation belongs to. Keyed
 * snapshots include only this send's recipient; unrelated writes cannot keep
 * an idle recipient from expiring. Compare inside writer admission as well as
 * after asynchronous evidence reads. */
function recipientObservation(file: RegistryFile): string {
  return JSON.stringify([
    Object.keys(file.conversations).sort().map(id => {
      const conversation = file.conversations[id]!;
      const generation = conversation.generations.at(-1);
      return [id, conversation.engine, generation?.id, generation?.path,
        conversation.reconfigure?.operationId, conversation.reconfigure?.status,
        conversation.migration?.operationId, conversation.migration?.phase];
    }),
    Object.keys(file.entries).sort().map(key => {
      const entry = file.entries[key]!;
      const host = entry.structuredHost;
      return [key, entry.status, entry.claimOwner, entry.claimEpoch, entry.artifactPath,
        host && [host.endpoint, host.process, host.writerClaimEpoch, host.activeTurnRef,
          host.agentStateNativeTurnId, host.agentStateTurnStartedAt, host.activeFlags, host.pendingAttention]];
    }),
  ]);
}

/** Native engines can publish work without a Viewer registry write. Capture
 * the artifact version before reading turn evidence and compare under writer
 * admission; parsing fresh evidence happens only after releasing the writer. */
function recipientTranscriptVersion(file: RegistryFile, conversationId: ViewerConversationId): string {
  const canonicalId = readOnlyConversationLookupFromSnapshot(file).canonicalConversationId(conversationId);
  const pathname = file.conversations[canonicalId]?.generations.at(-1)?.path;
  if (!pathname) return "absent";
  try {
    const stat = fs.statSync(pathname, { bigint: true, throwIfNoEntry: false });
    return stat ? [pathname, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "absent";
  } catch { return "unreadable"; }
}

/** Polling may have stopped before the first wait note, or the host's last
 * checkpoint may predate the turn. Only this operation's current, surviving
 * seat can extend an expired registration window. */
export async function protectedOrphanWorking(operationId: string, registry = agentRegistry(), readMs = SEND_SETTLEMENT_READ_MS): Promise<boolean> {
  const snapshot = () => registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true });
  const file = snapshot();
  const row = retryAttemptOwner(file, operationId) ?? deliveryForOperation(file, operationId);
  if (!row) return false;
  const conversation = file.conversations[resolveConversationAlias(file, row.conversationId)];
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return false;
  const engine = conversation.engine;
  const entry = file.entries[sessionKeyId({ engine, sessionId: generation.id })];
  const host = entry?.structuredHost;
  if (!host?.process || entry.artifactPath !== generation.path || (engine !== "claude" && engine !== "codex")
    || !structuredHostOrphaned(entry) || !protectsSeatRecipient(file)) return false;
  const version = recipientTranscriptVersion(file, row.conversationId);
  const proof = await readEvidenceWithin(async () => {
    if (host.pendingAttention.length) return true;
    const { readTranscriptCutEvidence } = await import("./liveness");
    const work = await readTranscriptCutEvidence(engine, generation.path);
    return work.verified && work.turn === "busy";
  }, readMs, "orchestrator turn evidence is unavailable");
  const current = snapshot();
  return proof.readable && proof.value && processIdentityStatus(host.process) === "alive"
    && recipientObservation(current) === recipientObservation(file)
    && recipientTranscriptVersion(current, row.conversationId) === version
    && protectsSeatRecipient(current) && sendReceiptFor(current, operationId)?.state === "in-flight";
}

/** Whether a send whose recipient cannot be read now was waiting for that
 * recipient's turn when it last could be, and the recipient still runs. A read
 * that failed does not show the turn ended, so the send stays pending for the
 * next sweep. A recipient never seen in a turn keeps the ordinary window. */
function waitedForLiveTurn(record: DeliveryProgressRecord | null, process: ProcessIdentity | null, bound: boolean): boolean {
  const sawTurn = record?.waitReason === "awaiting-turn"
    || record?.deadlinePolicy === "turn-boundary" || record?.deadlinePolicy === "in-turn-ceiling";
  return sawTurn && (process ? processIdentityStatus(process) === "alive" : bound);
}

/** A live host's turn, read under its current generation and writer fence.
 * Registry checkpoints can lag; elapsed admission time cannot disprove a turn.
 * The durable renewed deadline leaves the ordinary window after that turn ends,
 * including when the Viewer restarts before the boundary is drained. */
async function recipientStillWorking(
  registry: AgentRegistry, file: RegistryFile, subject: SettlementSubject,
  client: RuntimeHostClient | null, ports: SendSettlementPorts,
): Promise<boolean> {
  const now = (ports.now ?? Date.now)();
  if (ports.absoluteDeadline !== undefined && now >= ports.absoluteDeadline) return false;
  if (subject.resumeDeadline !== null) {
    if (now < subject.resumeDeadline || !await protectedOrphanWorking(subject.operationId, registry, ports.readMs)) return false;
    ports.assertActive?.();
    if (ports.absoluteDeadline !== undefined && (ports.now ?? Date.now)() >= ports.absoluteDeadline) return false;
    const progress = ports.progress === undefined ? ownedDeliveryProgressStore() : ports.progress;
    progress?.note?.(subject.operationId, subject.conversationId, { waitReason: "awaiting-orchestrator", progressed: true });
    return true;
  }
  const accepted = parseTime(subject.acceptedAt);
  if (accepted !== null && now < accepted + (ports.windowMs ?? SEND_SETTLEMENT_WINDOW_MS)) return false;
  const conversation = registry.conversation(subject.conversationId);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return false;
  const key = sessionKeyId({ engine: conversation.engine, sessionId: generation.id });
  const entry = file.entries[key];
  const host = structuredDeliveryHostForConversation(subject.conversationId, registry);
  const evidence = await readEvidenceWithin(async () => {
    if (host) {
      const live = host.agentControlState?.() ?? hostControlFactsFromHealth(await host.health());
      return live.sessionKey === generation.id && matchesControlTransport(live, entry?.structuredHost)
        && live.turnId !== null && (live.status === "active" || live.status === "attention");
    }
    // A retained journal row alone cannot keep a departed writer alive.
    const writer = entry?.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
    if (entry?.artifactPath !== generation.path || !entry?.structuredHost?.process
      || processIdentityStatus(entry.structuredHost.process) !== "alive") return false;
    if (!client?.readSession || !writer || processIdentityStatus(writer) !== "alive") {
      if (conversation.engine !== "claude" && conversation.engine !== "codex") return false;
      // A surviving stdio engine can keep working without its old Viewer's
      // stream. Its fresh native work renews the wait without replacing it.
      if (protectsSeatRecipient(file)) {
        if (structuredHostOrphaned(entry)) return protectedOrphanWorking(subject.operationId, registry, ports.readMs);
        if (entry.structuredHost.activeTurnRef) return true;
        if (conversation.engine === "claude") {
          const { verifiedBackgroundWork } = await import("@/lib/pipelines/backgroundTasks");
          const background = await verifiedBackgroundWork(generation.path, now);
          if (background.state === "read" && background.names.length) return processIdentityStatus(entry.structuredHost.process) === "alive";
        }
      }
      const { readTranscriptCutEvidence } = await import("./liveness");
      const work = await readTranscriptCutEvidence(conversation.engine, generation.path);
      const observed = work.lastWork?.at;
      return work.verified && work.turn === "busy" && observed !== undefined
        && observed <= now && observed >= now - (ports.windowMs ?? SEND_SETTLEMENT_WINDOW_MS)
        && processIdentityStatus(entry.structuredHost.process) === "alive";
    }
    const session = await readRuntimeSession(client, { conversationId: subject.conversationId });
    const claim = entry.claimOwner ? `${entry.claimOwner}:${entry.structuredHost.writerClaimEpoch}` : null;
    const published = session?.writerStatus?.writerClaim === claim ? session.writerStatus : session;
    const control = published && runtimeControlFacts(published);
    return published?.sessionKey.engine === conversation.engine && published.sessionKey.sessionId === generation.id
      && (!claim || session?.writerClaim === claim) && published.host === "hosted"
      && control?.turnId != null && control.open;
  }, ports.readMs ?? SEND_SETTLEMENT_READ_MS, "recipient turn evidence is unavailable");
  ports.assertActive?.();
  const observedAt = (ports.now ?? Date.now)();
  if (ports.absoluteDeadline !== undefined && observedAt >= ports.absoluteDeadline) return false;
  const current = registry.deliverySnapshotForOperation(subject.operationId, { recipientEvidence: true });
  const currentEntry = current.entries[key];
  const currentConversation = registry.conversation(subject.conversationId);
  if (sendReceiptFor(current, subject.operationId)?.state !== "in-flight") return false;
  if (recipientProvenDead(registry, current, subject, ports)) return false;
  // A hand-over during the read is no proof that the successor is idle.
  // Leave the same operation pending for a fresh observation of its owner.
  if (currentConversation?.generations.at(-1)?.id !== generation.id
    || currentEntry?.claimOwner !== entry?.claimOwner
    || currentEntry?.structuredHost?.writerClaimEpoch !== entry?.structuredHost?.writerClaimEpoch
    || recipientObservation(current) !== recipientObservation(file)
    || (host && structuredDeliveryHostForConversation(subject.conversationId, registry) !== host)) return true;
  if (!evidence.readable) return waitedForLiveTurn(settlementProgress(ports, subject.operationId), currentEntry?.structuredHost?.process ?? null, host !== null);
  if (!evidence.value) return false;
  const progress = ports.progress === undefined ? ownedDeliveryProgressStore() : ports.progress;
  progress?.deadline?.(subject.operationId, new Date(observedAt + (ports.windowMs ?? SEND_SETTLEMENT_WINDOW_MS)).toISOString(), "turn-boundary");
  return true;
}

/**
 * The reservation states an accepted send can rest in, and that this read may
 * therefore end.
 *
 * `delivery-uncertain` is what a reservation holds from the moment the send
 * path claims its attempt until a terminal transition projects an outcome onto
 * it. `assigned` is what a send admitted while the runtime host was
 * UNREACHABLE holds: no journal operation exists for it, so nothing in the
 * journal can ever settle it, and it waits for a drain that only happens once
 * the runtime is healthy again. Leaving that one out is how the original bug
 * survived inside its own fix — an accepted send whose only terminal path
 * required the very health it did not have (#1131).
 *
 * A held reservation has the same settlement bound as every accepted send.
 * A failed switch keeps its original admission bound even if the recipient
 * is still working on its current account.
 */
const SETTLEABLE_DELIVERY_STATES: ReadonlySet<HeldDelivery["state"]> = new Set<HeldDelivery["state"]>([
  "delivery-uncertain",
  "assigned",
  "held",
]);

/** Index candidates come from the same pinned view as the normalized rows.
 * An invalid command can turn a stored reservation into a terminal failure. */
export function* openReservations(file: RegistryFile) {
  for (const id of registryHotKeysMatching(file, "heldDeliveries", "state", [...SETTLEABLE_DELIVERY_STATES])) {
    const delivery = file.heldDeliveries[id];
    if (delivery && SETTLEABLE_DELIVERY_STATES.has(delivery.state)) yield delivery;
  }
}

export function* openSettlementOwners(file: RegistryFile) {
  for (const id of registryHotKeysMatching(file, "deliveryOperationOwners", "custodyState", "pending")) {
    const owner = file.deliveryOperationOwners[id];
    if (owner && ownsItsSettlement(owner) && owner.terminalState === null) yield [id, owner] as const;
  }
}

/** Older held rows can still carry an assignment from before the switch. */
function pristineReservation(delivery: HeldDelivery): boolean {
  return delivery.attempts === 0
    && (delivery.state === "assigned" || (delivery.state === "held" && delivery.assignedAt === null));
}

/** What the deadline is measured against: an unsettled reservation, or a retry
    attempt's own row, which ages from its OWN admission. */
interface SettlementSubject {
  operationId: string;
  kind: "send" | "steer" | "inject";
  conversationId: ViewerConversationId;
  acceptedAt: string;
  resumeDeadline: number | null;
  settleable: boolean;
  failedSwitch: boolean;
}

function settlementSubjectForRow(
  row: HeldDelivery | DeliveryOperationOwner,
  conversation: RegistryConversation | null | undefined,
  file: RegistryFile,
  ports: SendSettlementPorts = {},
): SettlementSubject {
  const reservation = "state" in row ? row : file.heldDeliveries[row.deliveryId];
  const originalOperationId = reservation?.command.operationId ?? row.command.operationId;
  const retainedProgress = settlementProgress(ports, originalOperationId);
  const originalAcceptedAt = reservation ? parseTime(reservation.createdAt) : null;
  const rowAcceptedAt = parseTime(row.createdAt);
  const originalSettledAt = parseTime(file.deliveryOperationOwners[originalOperationId]?.settledAt);
  const retainedFailedSwitch = (retainedProgress?.waitReason === "switch-failed"
    || retainedProgress?.deadlinePolicy === "failed-switch")
    && reservation !== undefined
    && originalAcceptedAt !== null
    && rowAcceptedAt !== null
    && rowAcceptedAt <= failedSwitchDeadlineAt(originalAcceptedAt, ports)
    && (originalSettledAt === null || rowAcceptedAt < originalSettledAt);
  const failedSwitch = (row.command.kind === "send" || row.command.kind === "steer")
    && (Boolean(conversation?.switchHold)
      || ("state" in row && row.state === "held" && conversation?.migration?.phase === "failed-recoverable")
      || retainedFailedSwitch);
  // A later send cannot claim ahead of the head, so its assignment time
  // does not move when the whole queue waits on the same seat.
  const assigned = "state" in row ? acceptedAtOf(row) : row.createdAt;
  const observed = retainedProgress?.operationId === row.command.operationId && !retainedProgress.terminal
    ? retainedProgress.orchestratorWaitAt : undefined;
  return {
    operationId: row.command.operationId,
    kind: row.command.kind,
    conversationId: row.conversationId,
    acceptedAt: failedSwitch ? reservation?.createdAt ?? row.createdAt
      : observed && Date.parse(observed) > Date.parse(assigned) ? observed : assigned,
    resumeDeadline: !failedSwitch && row.command.kind === "send" && row.command.origin?.kind === "operator"
      ? operatorResumeDeadline(retainedProgress, row.createdAt) : null,
    settleable: "state" in row ? SETTLEABLE_DELIVERY_STATES.has(row.state) : row.terminalState === null,
    failedSwitch,
  };
}

function settlementSubject(file: RegistryFile, operationId: string, ports: SendSettlementPorts, status?: RuntimeReceiptStatus | null): SettlementSubject | null {
  const row = retryAttemptOwner(file, operationId) ?? deliveryForOperation(file, operationId);
  if (!row) return null;
  const subject = settlementSubjectForRow(row, file.conversations[resolveConversationAlias(file, row.conversationId)], file, ports);
  // A handover already started. Its receipt follows the running turn, including
  // renewed tool boundaries, on every recheck under the registry writer.
  if (status === "delivering") subject.resumeDeadline = null;
  return subject;
}

function failedSwitchDeadlineAt(acceptedAt: number, ports: Pick<SendSettlementPorts, "windowMs" | "absoluteDeadline">): number {
  return Math.min(acceptedAt + (ports.windowMs ?? SEND_SETTLEMENT_WINDOW_MS), ports.absoluteDeadline ?? Infinity);
}

/** How long a send's own "the host is being resumed" note answers for a resume
    nothing else shows yet. The note is written before the recovery registers
    itself, and a reader in another process sees only the note until the
    resume's launch is reserved. A crash leaves the note behind, so it expires. */
const RESUME_NOTE_MS = 60_000;
/** How long an untouched reservation without any progress record may still be
    waiting for its first one. Admission commits it before it writes the note. */
const FIRST_NOTE_MS = 5_000;

/** Whether this process is resuming the conversation's host. Reads the map
    `structuredRecovery.ts` keeps, keyed `registry:conversation:operation`,
    without loading that module into every receipt reader. */
export function resumingHere(conversationId: string): boolean {
  const recoveries = (globalThis as { __llvStructuredRecovery?: Map<string, unknown> }).__llvStructuredRecovery;
  return [...recoveries?.keys() ?? []].some(key => key.includes(`:${conversationId}:`));
}

/** Whether a recorded launch is resuming the conversation's host: one whose
    admitting process may be alive, or a staged one, which a successor Viewer
    publishes or fails on its own bound. */
function resumeRecorded(registry: AgentRegistry, conversationId: ViewerConversationId): boolean {
  const launch = registry.latestAcceptedSpawnReceipt(conversationId);
  if (launch?.purpose !== "resume-successor") return false;
  return launch.state === "path-pending"
    || (launch.state === "starting" && !!launch.admissionOwner && processIdentityMayOwn(launch.admissionOwner));
}

/** Whether this recipient's host is being resumed now: by this process, by a
    recorded launch, or for this very send. The settlement window still bounds
    the wait. */
function hostResumeUnderWay(registry: AgentRegistry, file: RegistryFile, subject: SettlementSubject, ports: SendSettlementPorts): boolean {
  const conversationId = resolveConversationAlias(file, subject.conversationId);
  if (resumingHere(conversationId) || resumeRecorded(registry, conversationId)) return true;
  const now = (ports.now ?? Date.now)();
  const note = settlementProgress(ports, subject.operationId);
  if (!note) {
    const acceptedAt = parseTime(subject.acceptedAt);
    const reserved = deliveryForOperation(file, subject.operationId);
    return !!reserved && pristineReservation(reserved) && acceptedAt !== null && now - acceptedAt < FIRST_NOTE_MS
      && (ownedDeliveryProgressStore() !== null || fs.existsSync(deliveryProgressPath()));
  }
  if (note.terminal || note.waitReason !== "recovering-host") return false;
  const since = parseTime(note.phaseSince);
  return since !== null && now - since < RESUME_NOTE_MS;
}

/** Dead, and nothing is bringing it back: no reason to wait out the window. A
    send whose resume is under way waits for that resume's outcome instead. */
function recipientProvenDead(registry: AgentRegistry, file: RegistryFile, subject: SettlementSubject, ports: SendSettlementPorts): boolean {
  return recipientHostDead(file, subject.conversationId) && !hostResumeUnderWay(registry, file, subject, ports);
}

/** The current conversation can still owe a writer after its old process exits. */
function recipientHostDead(file: RegistryFile, conversationId: ViewerConversationId): boolean {
  const conversation = file.conversations[resolveConversationAlias(file, conversationId)];
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return false;
  const migration = conversation.migration?.phase;
  if (conversation.reconfigure?.status === "applying"
    || migration === "preparing" || migration === "successor-starting" || migration === "verifying") return false;
  const entry = file.entries[sessionKeyId({ engine: conversation.engine, sessionId: generation.id })];
  if (!entry || entry.status === "starting" || entry.status === "handoff") return false;
  const process = entry.structuredHost?.process;
  const dead = process ? processIdentityStatus(process) === "dead" : entry.status === "dead";
  // A seat can resume the same generation. Keep its original queue and
  // ordinary deadline during the gap. Explicit cancellation still wins.
  return dead && !protectsSeatRecipient(file);
}

/**
 * Whether an accepted send has rested long enough that this read must end it.
 */
function pastSettlementDeadline(
  registry: AgentRegistry,
  file: RegistryFile,
  subject: SettlementSubject,
  ports: SendSettlementPorts,
): boolean {
  if (!subject.settleable) return false;
  const conversation = file.conversations[resolveConversationAlias(file, subject.conversationId)];
  /* The model-only replacement barrier owns pristine context until the new
     writer publishes (or the switch is cancelled), even after admission age. */
  if (subject.kind === "inject" && conversation?.reconfigure?.status === "applying") return false;
  const now = (ports.now ?? Date.now)();
  if (ports.absoluteDeadline !== undefined && now >= ports.absoluteDeadline) return true;
  if (subject.resumeDeadline !== null) return now >= subject.resumeDeadline;
  if (recipientProvenDead(registry, file, subject, ports)) return true;
  const acceptedAt = parseTime(subject.acceptedAt);
  if (subject.failedSwitch) return acceptedAt === null || now >= failedSwitchDeadlineAt(acceptedAt, ports);
  const boundary = settlementProgress(ports, subject.operationId);
  if (boundary?.deadlinePolicy === "turn-boundary" && (parseTime(boundary.deadlineAt) ?? 0) > now) return false;
  /* An acceptance time that cannot be parsed can never age, and a send nothing
     can ever end is the silence this issue is about. */
  if (acceptedAt === null) return true;
  const restedMs = now - acceptedAt;
  if (restedMs < (ports.windowMs ?? SEND_SETTLEMENT_WINDOW_MS)) return false;
  if (restedMs >= (ports.inTurnCeilingMs ?? SEND_SETTLEMENT_IN_TURN_CEILING_MS)) return true;
  return !awaitingRecipientTurn(registry, file, subject.conversationId);
}

/** When an accepted send's settlement deadline falls, and which policy sets
    it: the ordinary window, or the in-turn ceiling while its recipient's turn
    is running. Null for a subject that is not settleable. */
export interface SettlementDeadline {
  deadlineAt: string;
  policy: NonNullable<DeliveryProgressRecord["deadlinePolicy"]>;
}

function settlementDeadline(
  registry: AgentRegistry,
  file: RegistryFile,
  subject: SettlementSubject,
  ports: SendSettlementPorts,
  now = (ports.now ?? Date.now)(),
): SettlementDeadline | null {
  if (!subject.settleable) return null;
  const acceptedAt = parseTime(subject.acceptedAt);
  if (acceptedAt === null) return null;
  if (subject.resumeDeadline !== null) return {
    deadlineAt: new Date(Math.min(subject.resumeDeadline, ports.absoluteDeadline ?? Infinity)).toISOString(),
    policy: "settlement-window",
  };
  const dead = recipientProvenDead(registry, file, subject, ports);
  if (subject.failedSwitch) {
    const deadline = failedSwitchDeadlineAt(acceptedAt, ports);
    return { deadlineAt: new Date(dead ? Math.min(deadline, now) : deadline).toISOString(), policy: "failed-switch" };
  }
  const inTurn = awaitingRecipientTurn(registry, file, subject.conversationId);
  const span = inTurn
    ? ports.inTurnCeilingMs ?? SEND_SETTLEMENT_IN_TURN_CEILING_MS
    : ports.windowMs ?? SEND_SETTLEMENT_WINDOW_MS;
  const boundary = settlementProgress(ports, subject.operationId);
  const boundaryDeadline = boundary?.deadlinePolicy === "turn-boundary" ? parseTime(boundary.deadlineAt) : null;
  const ordinaryDeadline = dead ? now : Math.max(acceptedAt + span, boundaryDeadline ?? 0);
  const deadline = ports.absoluteDeadline === undefined ? ordinaryDeadline : Math.min(ordinaryDeadline, ports.absoluteDeadline);
  return { deadlineAt: new Date(deadline).toISOString(), policy: boundaryDeadline !== null && boundaryDeadline >= acceptedAt + span ? "turn-boundary" : inTurn ? "in-turn-ceiling" : "settlement-window" };
}

export interface SettledSend {
  operationId: string;
  state: SendReceiptState;
  /** Whether a resend could duplicate it. */
  duplicateRisk: boolean;
}

export interface SettlementSweepResult {
  /** In-flight sends the sweep looked at. */
  examined: number;
  /** Operations the sweep ended, with the answer it reached. */
  settled: SettledSend[];
}

/**
 * Ends every accepted send past its deadline, with no caller asking (incident
 * 2026-10-06). Runs the same {@link resolveSendReceipt} a receipt read runs,
 * so a send it ends is fenced in the journal first and never called safe to
 * resend unless the journal proves it never executed. `onDeadline` hears each
 * in-flight send's current deadline, so its progress record can show it.
 *
 * Each conversation settles on its own: its due sends are ended one after
 * another, and no conversation waits for another's reads or writes. Every read
 * is bounded by `readMs` and every write by the registry's lock deadline, so a
 * conversation whose evidence never answers ends unverified in bounded time
 * and holds nobody. `running` names the conversations a sweep is still
 * settling; a later sweep handed the same set leaves them alone, so one
 * operation is never settled twice at once. `onSettled` hears each send the
 * moment it ends, before slower conversations finish.
 *
 * Bounded per sweep; a send it did not start this time is reached by the next
 * one, or by any read in between.
 */
export async function settleDueSends(
  ports: SendSettlementPorts & {
    onDeadline?: (operationId: string, conversationId: string, deadline: SettlementDeadline | null) => void;
    onSettled?: (settled: SettledSend) => void;
    running?: Set<string>;
    limit?: number;
    assertActive?: () => void;
  } = {},
): Promise<SettlementSweepResult> {
  return withViewerOperation("delivery-progress.restore", async () => {
    const registry = ports.registry ?? agentRegistry();
    const selectionDeadline = performance.now() + 30_000;
    const checkSelection = () => {
      ports.assertActive?.();
      if (performance.now() >= selectionDeadline) throw new Error("send settlement selection deadline exceeded");
    };
    checkSelection();
    const file = await registry.prepareReadOnlySnapshot(AbortSignal.timeout(30_000), { recoveryIndexes: false });
    checkSelection();
    let sliceStarted = performance.now(), sliceCount = 0;
    const selectionTurn = async () => {
      checkSelection();
      if (++sliceCount < 16 && performance.now() - sliceStarted < 8) return;
      await yieldToRuntime(); checkSelection();
      sliceStarted = performance.now(); sliceCount = 0;
    };
    const operations = new Set<string>();
    /* Open sends are never archived: only hot rows can be due (#2761). */
    for (const delivery of openReservations(file)) {
      await selectionTurn(); checkSelection();
      if (delivery.command.operationId) operations.add(delivery.command.operationId);
    }
    for (const [operationId] of openSettlementOwners(file)) {
      await selectionTurn(); checkSelection();
      operations.add(operationId);
    }
    const result: SettlementSweepResult = { examined: 0, settled: [] };
    const running = ports.running ?? new Set<string>();
    const limit = ports.limit ?? 64;
    const due = new Map<string, string[]>();
    let started = 0;
    for (const operationId of operations) {
      await selectionTurn(); checkSelection();
      const current = registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true });
      const subject = settlementSubject(current, operationId, ports);
      if (!subject) continue;
      result.examined += 1;
      // A dead recipient's deadline and this comparison use the same clock
      // sample, even when the sweep has yielded since the row was selected.
      const now = (ports.now ?? Date.now)();
      const deadline = settlementDeadline(registry, current, subject, ports, now);
      ports.onDeadline?.(operationId, subject.conversationId, deadline);
      if (deadline && Date.parse(deadline.deadlineAt) > now) continue;
      if (!pastSettlementDeadline(registry, current, subject, ports)) continue;
      if (running.has(subject.conversationId) || started >= limit) continue;
      started += 1;
      due.set(subject.conversationId, [...due.get(subject.conversationId) ?? [], operationId]);
    }
    await Promise.all([...due].map(async ([conversationId, operationIds]) => {
      checkSelection();
      // Selection yields. Another sweep may have claimed this conversation
      // since its first due operation was selected.
      if (running.has(conversationId)) return;
      running.add(conversationId);
      try {
        for (const operationId of operationIds) {
          try {
            ports.assertActive?.();
            const receipt = await resolveSendReceipt(operationId, ports);
            ports.assertActive?.();
            if (!receipt || receipt.state === "in-flight") continue;
            const settled: SettledSend = { operationId, state: receipt.state, duplicateRisk: receipt.duplicateRisk };
            result.settled.push(settled);
            ports.onSettled?.(settled);
          } catch (error) {
            ports.assertActive?.();
            console.error("[send settlement] background settlement failed", {
              operationId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } finally {
        running.delete(conversationId);
      }
    }));
    return result;
  });
}

/**
 * Whether an accepted send is past the deadline at which a read of it must end
 * it (#1866). Read-only: the original-key lookup asks this before it lets the
 * settling read {@link resolveSendReceipt} answer in place of its projection.
 */
export function sendSettlementDue(operationId: string, ports: SendSettlementPorts = {}, status?: RuntimeReceiptStatus): boolean {
  const registry = ports.registry ?? agentRegistry();
  const file = registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true });
  const subject = settlementSubject(file, operationId, ports, status);
  return subject !== null && pastSettlementDeadline(registry, file, subject, ports);
}

/**
 * The settlement deadline of the row in hand: a reservation, or an owner row
 * that settles itself. Keyed reads only, so an admission can ask it on every
 * step without a whole-registry snapshot (#1983).
 */
export function settlementDeadlineForRow(
  registry: AgentRegistry,
  row: { delivery: HeldDelivery } | { owner: DeliveryOperationOwner },
  ports: Pick<SendSettlementPorts, "windowMs" | "inTurnCeilingMs"> = {},
): SettlementDeadline | null {
  const source = "owner" in row ? row.owner : row.delivery;
  const conversation = registry.conversation(source.conversationId);
  const file = registry.deliverySnapshotForOperation(source.command.operationId);
  const subject = settlementSubjectForRow(source, conversation, file, { registry });
  if (!subject.settleable) return null;
  const acceptedAt = parseTime(subject.acceptedAt);
  if (acceptedAt === null) return null;
  if (subject.failedSwitch) {
    return { deadlineAt: new Date(failedSwitchDeadlineAt(acceptedAt, ports)).toISOString(), policy: "failed-switch" };
  }
  if (subject.resumeDeadline !== null)
    return { deadlineAt: new Date(subject.resumeDeadline).toISOString(), policy: "settlement-window" };
  const recipient = registry.conversationDeliverySnapshot({ conversationId: subject.conversationId });
  const inTurn = awaitingRecipientTurn(registry, recipient, subject.conversationId);
  const span = inTurn
    ? ports.inTurnCeilingMs ?? SEND_SETTLEMENT_IN_TURN_CEILING_MS
    : ports.windowMs ?? SEND_SETTLEMENT_WINDOW_MS;
  return { deadlineAt: new Date(acceptedAt + span).toISOString(), policy: inTurn ? "in-turn-ceiling" : "settlement-window" };
}

/** The settlement deadline of one accepted send, read off its durable record,
    or null for one nothing settles. */
export function sendSettlementDeadline(operationId: string, ports: SendSettlementPorts = {}): SettlementDeadline | null {
  const registry = ports.registry ?? agentRegistry();
  const file = registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true });
  const subject = settlementSubject(file, operationId, ports);
  return subject ? settlementDeadline(registry, file, subject, ports) : null;
}

/**
 * What became of one accepted send, settled if it is past its deadline.
 *
 * The registry projection can lag the journal by a whole drain — the queue
 * terminalizes the operation and the reservation learns about it later — and a
 * caller holding an operation id is asking what is true NOW. So an answer that
 * is still in flight is checked against the journal's current retry leaf, and a
 * terminal answer there settles the reservation on the spot.
 *
 * Past the deadline this read is also what ENDS the send, from whatever
 * evidence it could gather: an unexecuted operation is fenced and reported
 * lost, an actuated one is terminalized unverified, and a journal that cannot
 * be reached at all still yields a terminal — unverified — answer, because
 * `queued` may not be the last word during an outage of any length. The
 * delivery queue reads the record this writes before it actuates anything, so
 * the answer stays true when the runtime returns.
 */
function retainedLegatusReceipt(operationId: string, registry: AgentRegistry): SendReceipt | null {
  if (!operationId.startsWith("legatus_") && !operationId.startsWith("seat_redirect_")) return null;
  const binding = relayBinding(operationId);
  if (!binding) return null;
  const payload = relayPayload(operationId);
  const queued = payload?.text != null && !registry.hasLegatusReservation(operationId);
  return { operationId, conversationId: binding.recipient, clientMessageId: payload?.client_key ?? null, kind: "send",
    state: queued ? "in-flight" : "failed", reason: queued ? "Awaiting the seat relay."
      : payload?.failure ?? "The original delivery history expired. Verify arrival before sending again.",
    acceptedAt: null, settledAt: null, resend: payload?.failure ? "safe" : "verify-first",
    duplicateRisk: !queued && !payload?.failure, evidence: "delivery-record" };
}

function pendingLegatusHandoff(operationId: string, receipt: SendReceipt | null, registry: AgentRegistry): SendReceipt | null {
  if (!operationId.startsWith("legatus_") && !operationId.startsWith("seat_redirect_")) return null;
  const binding = relayBinding(operationId);
  if (!binding?.outstanding || (!receipt && !relayPayload(operationId)?.text)
    || (receipt && receipt.reason !== SEND_SEAT_REVOKED_REASON && receipt.state !== "in-flight")
    || !relaySeatRevocation(binding.recipient, binding.recipient_epoch)) return null;
  const original = receipt ?? retainedLegatusReceipt(operationId, registry);
  return original && { ...original, state: "in-flight", reason: "awaiting delivery to the current orchestrator",
    resend: "verify-first", duplicateRisk: true };
}

/** A terminal arrival survives registry compaction. No other progress
 * state can prove failure, authorize replay or stand in for admission. */
export function deliveredProgressReceipt(operationId: string, record?: DeliveryProgressRecord | null,
  journal?: import("bun:sqlite").Database | null): SendReceipt | null {
  if (!record || record.operationId !== operationId || !operationId
    || typeof record.conversationId !== "string" || !/^conversation_\S+$/.test(record.conversationId)
    || (record.kind !== "send" && record.kind !== "steer" && record.kind !== "inject")
    || (record.originalKey !== null && typeof record.originalKey !== "string")
    || record.terminal?.state !== "delivered" || typeof record.terminal.at !== "string" || parseTime(record.terminal.at) === null
    || (record.admittedAt !== null && (typeof record.admittedAt !== "string"
      || !(Date.parse(record.admittedAt) <= Date.parse(record.terminal.at))))
    || !progressArrivalAllowed(record, journal)) return null;
  return { operationId, conversationId: record.conversationId, clientMessageId: record.originalKey, kind: record.kind,
    state: "delivered", reason: null, acceptedAt: record.admittedAt, settledAt: record.terminal.at,
    resend: "not-needed", duplicateRisk: false, evidence: "delivery-record" };
}

/** A scrubbed relay identifies the recipient, but tells us nothing about
 * consumption. Only a pending payload or an explicit refusal has a verdict. */
function compactedReceipt(id: string, registry: AgentRegistry, ports: SendSettlementPorts): SendReceipt | null {
  const relay = retainedLegatusReceipt(id, registry);
  if (relay && (relay.state === "in-flight" || relay.resend === "safe")) return relay;
  const record = ports.progress?.get ? ports.progress.get(id) : readDeliveryProgress([id]).get(id);
  const proof = deliveredProgressReceipt(id, record);
  if (!proof) return null;
  // Current relays use the operation as the transport key. A migrated
  // agenda send may still carry the original agenda key.
  if (relay && (relay.conversationId !== proof.conversationId || proof.kind !== "send"
    || (id.startsWith("legatus_") && proof.clientMessageId !== id
      && (!relay.clientMessageId || relay.clientMessageId !== proof.clientMessageId)))) return null;
  if (id.startsWith("seat_redirect_") && (proof.kind !== "send"
    || proof.clientMessageId !== id.replace("seat_redirect_", "seat-redirect:"))) return null;
  return proof;
}

export async function resolveSendReceipt(
  operationId: string,
  ports: SendSettlementPorts = {},
): Promise<SendReceipt | null> {
  const registry = ports.registry ?? agentRegistry();
  const seen = new Set<string>();
  let targetOperation = operationId;
  let redirectedTo: SendReceipt["redirectedTo"];
  let targetKey: string | null = null;
  let source: Pick<SendReceipt, "conversationId" | "clientMessageId"> | undefined;
  for (let step = 0; step < 32; step++) {
    if (seen.has(targetOperation)) return null;
    seen.add(targetOperation);
    const redirect = seatChannelRecord(targetOperation);
    if (redirect?.outcome === "dropped" && redirect.reason) {
      const original = sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
      const receipt = original ?? retainedLegatusReceipt(operationId, registry);
      return receipt && { ...receipt, state: "failed", reason: redirect.reason, resend: "verify-first", duplicateRisk: true };
    }
    if (!redirect || redirect.class !== "channel" || redirect.outcome === "dropped") break;
    if (redirect.outcome !== "redirected" || !redirect.toOperationId || !redirect.toConversationId) {
      const original = sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
      const receipt = original ?? retainedLegatusReceipt(operationId, registry);
      return receipt ? { ...receipt, state: "in-flight", reason: "awaiting delivery to the current orchestrator", resend: "verify-first", duplicateRisk: true } : null;
    }
    if (redirect.fromOperationId !== targetOperation || (redirectedTo && (redirect.fromConversationId !== redirectedTo.conversationId
      || redirect.clientMessageId !== targetKey))) return null;
    source ??= { conversationId: redirect.fromConversationId, clientMessageId: redirect.clientMessageId };
    targetKey = seatRedirectKey(targetOperation);
    targetOperation = redirect.toOperationId;
    redirectedTo = { operationId: targetOperation, conversationId: redirect.toConversationId };
  }
  if (redirectedTo && seen.size === 32) {
    const tail = seatChannelRecord(targetOperation);
    if (tail?.class === "channel" && tail.outcome !== "dropped") {
      const original = sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
      return original ? { ...original, state: "in-flight", reason: "redirect evidence exceeds the read budget", resend: "verify-first", duplicateRisk: false } : null;
    }
  }
  if (redirectedTo) {
    const file = registry.deliverySnapshotForOperation(operationId);
    const original = sendReceiptFor(file, operationId);
    const target = await settleSendReceipt(targetOperation, ports);
    ports.assertActive?.();
    const receipt = original ?? source;
    if (original && (original.conversationId !== source?.conversationId || original.clientMessageId !== source.clientMessageId)) return null;
    const latest = target?.reason === SEND_SEAT_REVOKED_REASON ? seatChannelRecord(targetOperation) : null;
    const result = latest?.class === "channel" && latest.outcome !== "dropped"
      ? await resolveSendReceipt(targetOperation, ports)
      : pendingLegatusHandoff(targetOperation, target, registry) ?? target ?? compactedReceipt(targetOperation, registry, ports);
    if (result && (result.conversationId !== redirectedTo.conversationId || result.clientMessageId !== targetKey)) return null;
    if (result?.state === "delivered") {
      const owner = file.deliveryOperationOwners[operationId] ?? deliveryForOperation(file, operationId);
      // A replacement admits a new payload under a derived key. Reuse the
      // operator read's two snapshots and recipient proof before projecting
      // that arrival onto the old submission. Only a bound relay can survive
      // complete retirement of its source.
      if (!owner && !retainedLegatusReceipt(operationId, registry)) return null;
      if (owner?.command.origin?.kind === "operator") {
        const { operatorMessageDelivery } = await import("./operatorMessageDelivery");
        const [proof] = await operatorMessageDelivery(registry, [{ operationId, conversationId: owner.conversationId,
          submissionId: owner.clientMessageId ?? undefined }], { expectedRedirect: redirectedTo });
        ports.assertActive?.();
        if (proof?.state !== "confirmed" || !proof.redirected) return null;
      }
    }
    return receipt && result ? { ...result, acceptedAt: original?.acceptedAt ?? result.acceptedAt, operationId, conversationId: receipt.conversationId,
      clientMessageId: receipt.clientMessageId, redirectedTo } : null;
  }
  const receipt = await settleSendReceipt(operationId, ports);
  ports.assertActive?.();
  const handoff = pendingLegatusHandoff(operationId, receipt, registry);
  if (handoff) return handoff;
  // The channel may have published and released the predecessor while
  // settlement waited on the runtime. Re-read before exposing resend advice.
  const latest = receipt?.reason === SEND_SEAT_REVOKED_REASON ? seatChannelRecord(operationId) : null;
  if (latest?.class === "channel" && latest.outcome !== "dropped") return resolveSendReceipt(operationId, ports);
  if (!receipt) return compactedReceipt(operationId, registry, ports);
  if (receipt && receipt.state !== "in-flight") {
    try {
      if (receipt.state === "delivered") cancelSendFailureNotice(receipt.operationId);
      else recordSendFailureNotice(ports.registry ?? agentRegistry(), receipt.operationId,
        receipt.duplicateRisk ? "uncertain" : "failed", receipt.reason);
    } catch (error) {
      // Keep progress recoverable while the notice store is unavailable. The
      // original receipt remains the authority for what reached the engine.
      console.error("[send settlement] sender notice is pending", error instanceof Error ? error.message : String(error));
      return receipt;
    }
  }
  if (receipt) mirrorReceiptProgress(receipt, ports.progress === undefined ? ownedDeliveryProgressStore() : ports.progress);
  return receipt;
}

/** A kill fences the sends that were pending when it was submitted, even
 * while termination itself is queued. A claimed send keeps duplicate risk. */
export async function fencePendingSends(operationIds: readonly string[], ports: SendSettlementPorts): Promise<void> {
  const now = (ports.now ?? Date.now)();
  for (const operationId of operationIds) {
    ports.assertActive?.();
    const answer = await resolveSendReceipt(operationId, { ...ports, absoluteDeadline: now });
    if (answer?.state === "in-flight") throw new Error("kill accepted; pending delivery fencing is still unresolved");
  }
}

/** When a live echo looks at its operation again: at once, then while the
    transcript line and the queue's own terminal write catch up. */
export const ECHO_SETTLEMENT_DELAYS_MS: readonly number[] = [0, 1_000, 5_000, 15_000];

/**
 * Settles a send from the engine's own echo of it, after the send had already
 * ended without proof (2026-11-09).
 *
 * A Claude host gives an input 30 seconds to be echoed. A busy turn can absorb
 * it later than that: the operation ends unverified, and the echo that proves
 * the engine took it arrives afterwards. The host records that echo, and the
 * evidence {@link confirmedSend} reads exists from then on, but nothing asked
 * again: the composer had its terminal answer and the background sweep reads
 * only open sends. The operation stayed failed while the agent was working on
 * the message.
 *
 * The delivery controller calls this for every echo its hosts report. A failed
 * ending is corrected through the same {@link resolveSendReceipt} a receipt
 * read runs: canonical evidence, the journal's own confirmation of the original
 * operation, then the record. An ending that called the send never executed is
 * looked at too, because the echo contradicts it; without evidence it stays.
 * A sender warning that has not gone out is cancelled either way. It never
 * writes to the engine and never rearms the queue, so a correction costs no
 * second delivery. A discard and a delivered send are left as they are. An
 * operation the queue still holds is looked at again on the next delay, because
 * the echo can arrive while the queue is writing the ending.
 */
export async function settleEchoedSend(
  operationId: string,
  ports: SendSettlementPorts & { delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<SendReceipt | null> {
  const registry = ports.registry ?? agentRegistry();
  const client = ports.client === undefined ? runtimeHostClient() : ports.client;
  const sleep = ports.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let last: SendReceipt | null = null;
  let attempt = 0;
  for (const delay of ports.delaysMs ?? ECHO_SETTLEMENT_DELAYS_MS) {
    attempt += 1;
    if (delay > 0) await sleep(delay);
    ports.assertActive?.();
    const projected = sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
    if (!projected || projected.state === "delivered") return projected;
    if (projected.reason === SEND_DISCARDED_REASON || projected.reason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)) return projected;
    if (projected.state === "in-flight") {
      /* Still the queue's, unless the journal already ended it and the record
         has not heard yet: only an ending is this function's to correct. An
         echo of a send in progress is settled by the queue itself within the
         first delay, so the journal is asked only after that. */
      if (!client || attempt === 1) { last = projected; continue; }
      const journal = await readEvidenceWithin(() => client.operationStatus(operationId, { currentRetryLeaf: true }),
        ports.readMs ?? SEND_SETTLEMENT_READ_MS, "runtime host is unavailable");
      ports.assertActive?.();
      const status = journal.readable ? journal.value?.receipt.status ?? null : null;
      if (status !== "failed" && status !== "uncertain") { last = projected; continue; }
    }
    /* The echo names this operation, so the agent has the message: a warning
       still waiting to go out would tell the sender the opposite. */
    cancelSendFailureNotice(operationId);
    last = await resolveSendReceipt(operationId, { ...ports, echoed: true });
    if (last?.state === "delivered") return last;
  }
  return last;
}

/**
 * Carries a settled receipt into the delivery's progress record, so the two
 * answers one query returns never disagree (incident 2026-10-06). The receipt
 * is the authority: a late acknowledgement that turned an unknown fate into
 * `delivered` corrects a record that ended `uncertain`, and nothing here sends,
 * rearms or reopens anything.
 */
export function mirrorReceiptProgress(receipt: SendReceipt, progress: Pick<DeliveryProgressSink, "settle"> | null): void {
  if (!progress || receipt.state === "in-flight") return;
  const state = receipt.state === "delivered" ? "delivered" : receipt.duplicateRisk ? "uncertain" : "failed";
  try { progress.settle(receipt.operationId, state, receipt.reason ?? null); }
  catch (error) {
    console.error("[send settlement] progress record failed", { error: error instanceof Error ? error.message : String(error) });
  }
}

/** How long after a send ended `uncertain` its progress record still looks
    for the acknowledgement that proves it arrived. */
const LATE_ACKNOWLEDGEMENT_MIRROR_MS = 24 * 60 * 60_000;

/**
 * Carries every ending the delivery record holds into the progress record that
 * has not heard of it, reading the delivery record only; the background
 * settlement runs it on every sweep.
 *
 * Two kinds of ending reach a record no other way. A send ended before the
 * runtime journal ever held it (a reservation the account-migration drain
 * failed, a discard, a cancelled switch) has no journal answer for the queue
 * to mirror. A late acknowledgement read in another process (the MCP receipt
 * tool, which never writes the progress records) turns a record that ended
 * `uncertain` into `delivered`.
 */
export function mirrorSettledReceipts(
  registry: AgentRegistry,
  progress: Pick<DeliveryProgressSink, "settle" | "open"> & { uncertain(): DeliveryProgressRecord[] },
  now = Date.now(),
): void {
  const records = [
    ...progress.open(),
    ...progress.uncertain().filter((record) => Date.parse(record.updatedAt) >= now - LATE_ACKNOWLEDGEMENT_MIRROR_MS),
  ];
  for (const record of records) {
    const receipt = sendReceiptFor(registry.deliverySnapshotForOperation(record.operationId), record.operationId);
    if (receipt && receipt.state !== "in-flight") {
      if (receipt.state === "delivered") cancelSendFailureNotice(receipt.operationId);
      if (receipt.state === "failed") recordSendFailureNotice(registry, receipt.operationId, receipt.duplicateRisk ? "uncertain" : "failed", receipt.reason);
      mirrorReceiptProgress(receipt, progress);
    }
  }
}

/** The controller owns one restoration deadline across this mirror and backfill. */
export async function mirrorSettledReceiptsAsync(
  registry: AgentRegistry,
  progress: Pick<DeliveryProgressSink, "settle" | "open"> & { uncertain(): DeliveryProgressRecord[] },
  now: number, assertActive: () => void, deadline: number,
): Promise<void> {
  await withViewerOperation("delivery-progress.restore", () => forEachCooperatively([
    ...progress.open(),
    ...progress.uncertain().filter(record => Date.parse(record.updatedAt) >= now - LATE_ACKNOWLEDGEMENT_MIRROR_MS),
  ], record => {
    assertActive();
    if (performance.now() >= deadline) throw new Error("delivery progress mirror deadline exceeded");
    const receipt = sendReceiptFor(registry.deliverySnapshotForOperation(record.operationId), record.operationId);
    if (receipt && receipt.state !== "in-flight") {
      if (receipt.state === "delivered") cancelSendFailureNotice(receipt.operationId);
      if (receipt.state === "failed") recordSendFailureNotice(registry, receipt.operationId, receipt.duplicateRisk ? "uncertain" : "failed", receipt.reason);
      mirrorReceiptProgress(receipt, progress);
    }
  }, { batchSize: 16, timeBudgetMs: 8 }));
  assertActive();
}

async function settleSendReceipt(
  operationId: string,
  ports: SendSettlementPorts,
  observationRetries = 1,
): Promise<SendReceipt | null> {
  const registry = ports.registry ?? agentRegistry();
  const snapshot = registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true });
  const projected = sendReceiptFor(snapshot, operationId);
  if (!projected || projected.state === "delivered") return projected;
  const client = ports.client === undefined ? runtimeHostClient() : ports.client;
  // A terminal unknown is a fence against replay, not a denial of a later
  // canonical acknowledgement. Keep explicit cancellation and proven loss.
  const mayConfirm = projected.state === "in-flight"
    || ((projected.duplicateRisk || ports.echoed) && projected.reason !== SEND_DISCARDED_REASON
      && !projected.reason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX));
  const readMs = ports.readMs ?? SEND_SETTLEMENT_READ_MS;
  /* The host's own evidence, bounded: a thread read nobody answers confirms
     nothing, and the journal below still decides what the send may be called. */
  const confirmed = mayConfirm
    ? await readEvidenceWithin(() => readConfirmedSendEvidence(snapshot, operationId, true), readMs, "host delivery evidence is unavailable")
    : null;
  ports.assertActive?.();
  if (confirmed?.readable && confirmed.value) {
    if (client) {
      const decision = await readEvidenceWithin(() => confirmJournalDelivery(client, operationId, confirmed.value), readMs,
        "canonical delivery acknowledgement is unavailable");
      ports.assertActive?.();
      if (!decision.readable || !decision.value) return projected;
      const settled = await settleProjection(registry, operationId, projected, decision.value.verdict, "delivery-journal",
        decision.value.route, ports.assertActive);
      const durable = sendReceiptFor(registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true }), operationId);
      if (durable && durable.state !== "in-flight" && durable.state === settled.state && durable.reason === settled.reason) {
        ports.assertActive?.();
        try { await client.acknowledgeTerminalProjection?.([decision.value.operationId]); }
        catch { /* The retained receipt remains owed for the controller's repair. */ }
      }
      return settled;
    }
    if (confirmed.value.source !== "canonical") return projected;
    return settleProjection(registry, operationId, projected, {
      state: "delivered", disposition: "delivered", reason: null,
    }, "delivery-record", null, ports.assertActive);
  }
  if (projected.state !== "in-flight") return projected;
  /* The journal read, keeping whether it happened at all. A socket that is not
     there is the runtime host being unreachable, which is the same answer as a
     read that threw: nothing was asked, so nothing was learned. */
  const journal = client
    ? await readEvidenceWithin(
      () => client.operationStatus(operationId, { currentRetryLeaf: true }),
      readMs,
      "runtime host is unavailable",
    )
    : unreadableEvidence("runtime host socket is unavailable");
  ports.assertActive?.();
  const receipt = journal.readable ? journal.value?.receipt ?? null : null;
  const status = receipt?.status ?? null;
  const verdict = journalVerdict(status, receipt?.reason, receipt?.primaryFailure);
  if (verdict) return settleProjection(registry, operationId, projected, verdict, "delivery-journal", deliveryRouteOf(receipt), ports.assertActive);

  const file = registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true });
  const subject = settlementSubject(file, operationId, ports, status);
  /* Still in flight: the journal's receipt already says how this send is
     reaching a running turn, recorded when its delivery began. */
  if (!subject) return { ...projected, ...routeFields(receipt) };
  const observedRecipient = subject.failedSwitch ? null : {
    publication: recipientObservation(file),
    transcriptVersion: recipientTranscriptVersion(file, subject.conversationId),
    host: structuredDeliveryHostForConversation(subject.conversationId, registry),
  };
  if (observedRecipient && await recipientStillWorking(registry, file, subject, client, ports)) {
    const current = sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
    return current ?? projected;
  }
  let recipientChanged = false;
  const reobserve = () => observationRetries > 0
    ? settleSendReceipt(operationId, ports, observationRetries - 1)
    : Promise.resolve(sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId));
  // Every ordinary expiry writer, including claimed reservations and retry
  // owners, must use the observation that justified ending this wait.
  const canExpire = (): boolean => {
    ports.assertActive?.();
    const current = registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true });
    const currentSubject = settlementSubject(current, operationId, ports, status);
    const forced = ports.absoluteDeadline !== undefined && (ports.now ?? Date.now)() >= ports.absoluteDeadline;
    if (!forced && currentSubject && !recipientProvenDead(registry, current, subject, ports)
      && (currentSubject.failedSwitch !== subject.failedSwitch
        || (observedRecipient && (recipientObservation(current) !== observedRecipient.publication
          || recipientTranscriptVersion(current, subject.conversationId) !== observedRecipient.transcriptVersion
          || structuredDeliveryHostForConversation(subject.conversationId, registry) !== observedRecipient.host)))) {
      recipientChanged = true;
      return false;
    }
    return currentSubject !== null && currentSubject.conversationId === subject.conversationId
      && currentSubject.acceptedAt === subject.acceptedAt
      && pastSettlementDeadline(registry, current, currentSubject, ports);
  };
  const settleExpired = async (verdict: JournalVerdict, evidence: SendReceipt["evidence"]) => {
    const settled = await settleProjection(registry, operationId, projected, verdict, evidence, null, ports.assertActive, canExpire);
    // Read work only after the admitted writer has released its lock. A second
    // change leaves the operation pending for the next sweep, bounding replay.
    return recipientChanged ? reobserve() : settled;
  };
  const reserved = deliveryForOperation(file, operationId);
  // A retry owns its settlement independently of the shared reservation.
  if (!receipt && reserved && !retryAttemptOwner(file, operationId) && reserved.command.operationId === operationId
    && pristineReservation(reserved)
    && pastSettlementDeadline(registry, file, subject, ports)) {
    const fenced = await registry.deliveryWrite({ label: "delivery.settle-pristine", operationId }, () => {
      if (!canExpire()) return false;
      const current = registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true });
      const row = deliveryForOperation(current, operationId);
      if (!row || retryAttemptOwner(current, operationId) || row.command.operationId !== operationId
        || !pristineReservation(row)) return false;
      // A matching live-turn observation can defer ordinary expiry, but a kill
      // or proven death fences the selected reservation immediately.
      // Operator recovery reads its existing reservation after publication.
      // Other requests can re-admit a proven loss, so only an unverified
      // ending keeps those requests fenced while a resume is underway.
      if (subject.resumeDeadline === null && hostResumeUnderWay(registry, current, subject, ports)) {
        registry.recordDeliveryOutcome(row.id, "failed", SEND_UNSETTLEABLE_REASON, "unverified");
        return true;
      }
      const migration = current.conversations[resolveConversationAlias(current, row.conversationId)]?.migration;
      const switchHeld = row.state === "held" && migration && row.fencedBy === migration.operationId;
      registry.recordDeliveryOutcome(row.id, "failed", SEND_LOST_REASON, "lost", null, switchHeld ? {
        status: "failed", reason: `Not delivered. An account switch blocked the send (${heldWaitReason(current, row)}).`,
      } : undefined);
      return true;
    });
    ports.assertActive?.();
    // Release the writer before obtaining fresh health/transcript evidence.
    // Repeated handovers defer to the next sweep instead of looping here.
    if (recipientChanged) return reobserve();
    if (fenced.acquired && fenced.value) return sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
  }
  const currentFile = registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true });
  const currentSubject = settlementSubject(currentFile, operationId, ports, status);
  const currentReceipt = sendReceiptFor(currentFile, operationId);
  if (currentReceipt && currentReceipt.state !== "in-flight") return currentReceipt;
  if (!currentSubject || !pastSettlementDeadline(registry, currentFile, currentSubject, ports)) return { ...projected, ...routeFields(receipt) };
  /* Past the deadline, and the journal has no terminal answer of its own. What
     the settlement may CLAIM depends on what it could see. */
  const unsettleable: JournalVerdict = {
    state: "failed",
    disposition: "unverified",
    reason: SEND_UNSETTLEABLE_REASON,
  };
  if (!journal.readable || !client) {
    /* Nothing was asked and nothing answered: the durable record is the whole
       evidence, and the receipt says so rather than crediting a journal this
       query never reached. */
    return settleExpired(unsettleable, "delivery-record");
  }
  if (journal.value === null || status === null) {
    return settleExpired({
      state: "failed",
      disposition: "unverified",
      reason: SEND_UNRECORDED_REASON,
    }, "delivery-journal");
  }
  /* The one path that can prove non-execution: the journal still holds the
     operation, so terminalizing it now is what makes "never executed" true
     rather than merely hoped for. A fence the journal will not accept — a
     socket that died between the read and the write, a database that has gone
     read-only — proves nothing, so it may not report the send lost; it may not
     leave the send in flight either, because a host whose reads work and whose
     writes do not would make `queued` permanent exactly as an outage would. So
     it ends the same way an outage does, on the durable record the delivery
     queue reads before it actuates anything. */
  const { operationId: journalOperationId, receipt: journalReceipt } = journal.value;
  ports.assertActive?.();
  if (!canExpire()) return recipientChanged ? reobserve() : sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
  const fenced = await readEvidenceWithin(
    () => fenceOperation(client, journalOperationId, journalReceipt),
    readMs,
    "the delivery journal would not accept the fence",
  );
  if (!fenced.readable) {
    /* A custody-aware incumbent may refuse the fence after a replacement has
       taken the writer claim. If the journal still proves this exact pristine
       admission queued, leave both durable copies open for the new owner; an
       unverified registry verdict here would hide work the journal can still
       dispatch. */
    const current = await readEvidenceWithin(
      () => client.operationStatus(journalOperationId), readMs,
      "the delivery journal status is unavailable after a refused fence",
    );
    if (fenced.reason.includes("recipient writer custody")) {
      if (!canExpire()) return recipientChanged ? reobserve() : sendReceiptFor(
        registry.deliverySnapshotForOperation(operationId), operationId,
      );
      if (current.readable && current.value) {
        const currentVerdict = journalVerdict(current.value.receipt.status, current.value.receipt.reason,
          current.value.receipt.primaryFailure);
        if (currentVerdict) return settleExpired(currentVerdict, "delivery-journal");
        return { ...projected, ...routeFields(current.value.receipt) };
      }
      /* The journal itself refused the destructive fence for replacement
         custody. A failed follow-up read cannot erase that refusal and let the
         stale registry projection end the still-queued operation. */
      return projected;
    }
  }
  if (!fenced.readable) return settleExpired(unsettleable, "delivery-record");
  return fenced.value ? settleExpired(fenced.value, "delivery-journal") : reobserve();
}

/**
 * Writes one verdict onto the durable record and answers from it.
 *
 * A reservation still in flight is settled; one that is already gone leaves the
 * journal's answer to speak for itself. Held reservations share this fence.
 *
 * Every write waits for the registry's lock off the event loop and keeps it
 * until its commit (incident 2026-10-06): a writer in another process holds
 * this settlement, and nothing else on the Viewer's loop. A lock that stayed
 * held past its deadline wrote nothing, so the answer is the projection as it
 * rests: the send is still in flight to its reader, and the next read or sweep
 * makes the same write. The journal fence a verdict rests on is already
 * durable by then, so the wait cannot let the send execute.
 */
async function settleProjection(
  registry: AgentRegistry,
  operationId: string,
  projected: SendReceipt,
  verdict: JournalVerdict,
  evidence: SendReceipt["evidence"] = "delivery-journal",
  route: DeliveryRoute | null = null,
  assertActive?: () => void,
  canSettle?: () => boolean,
): Promise<SendReceipt> {
  /* A background owner's lifetime is checked inside the admitted writer,
     after the lock wait and before the commit: an owner retired while the
     write waited for the lock writes nothing. */
  const write = async (label: string, mutation: () => unknown): Promise<boolean> => {
    const written = await registry.deliveryWrite({ label, operationId }, () => {
      assertActive?.();
      if (canSettle && !canSettle()) return false;
      mutation();
      return true;
    });
    return written.acquired && written.value;
  };
  assertActive?.();
  const file = registry.deliverySnapshotForOperation(operationId);
  /* A retry attempt settles on its OWN row. Its reservation belongs to the
     attempt it replaces and is already terminal from it, so writing this
     verdict there would overwrite what that earlier attempt proved with what
     this one did. */
  if (retryAttemptOwner(file, operationId)) {
    if (!await write("delivery.settle-retry",
      () => registry.settleDeliveryRetryAttempt(operationId, verdict.state, verdict.reason, verdict.disposition, route, verdict.primaryFailure))) {
      return projected;
    }
    const reconciled = sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
    if (reconciled) return { ...reconciled, evidence };
  }
  if (verdict.reason === SEND_DISCARDED_REASON && projected.conversationId?.startsWith("conversation_")) {
    const written = await write("delivery.outcome", () => registry.recordDeliveryOutcomeForOperation(
      projected.conversationId as ViewerConversationId, operationId, "failed", SEND_DISCARDED_REASON, "unverified"));
    if (!written) return projected;
    return sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId) ?? projected;
  }
  const delivery = deliveryForOperation(file, operationId);
  if (delivery && (SETTLEABLE_DELIVERY_STATES.has(delivery.state)
    || (delivery.state === "failed" && verdict.state === "delivered"))) {
    const written = delivery.state === "failed"
      ? await write("delivery.outcome", () => registry.recordDeliveryOutcomeForOperation(delivery.conversationId, operationId,
        verdict.state, verdict.reason, verdict.disposition, route, verdict.primaryFailure))
      : await write("delivery.settle",
        () => registry.recordDeliveryOutcome(delivery.id, verdict.state, verdict.reason, verdict.disposition, route, verdict.primaryFailure));
    if (!written) return projected;
    const reconciled = sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
    if (reconciled) return { ...reconciled, evidence };
  }
  if (verdict.state === "delivered") {
    if (projected.conversationId?.startsWith("conversation_")) {
      if (!await write("delivery.outcome", () => registry.recordDeliveryOutcomeForOperation(projected.conversationId as ViewerConversationId,
        operationId, "delivered", null, "delivered", route))) return projected;
      const reconciled = sendReceiptFor(registry.deliverySnapshotForOperation(operationId), operationId);
      if (reconciled) return { ...reconciled, evidence };
    }
    return { ...projected, state: "delivered", reason: null, duplicateRisk: false, resend: "not-needed", evidence, ...routeFields(route) };
  }
  return {
    ...projected,
    state: "failed",
    reason: verdict.reason,
    ...(verdict.primaryFailure ? { primaryFailure: verdict.primaryFailure } : {}),
    ...resendGuidance(verdict.disposition, verdict.reason),
    evidence,
  };
}

/**
 * ── ORIGINAL-KEY LOOKUP (#1490) ───────────────────────────────────────────
 *
 * What the durable delivery records say about a send known only by the
 * identity its caller bound BEFORE dispatch: the canonical recipient and the
 * exact client message key handed to the send route. This is the read-only
 * primitive the MCP recovery path and the seat monitor's harvest (#1465) share:
 * it accepts a binding somebody else established, answers from the registry's
 * own records and the journal's CURRENT row, and can neither enqueue, retry,
 * withdraw, settle, fence nor spawn. Nothing here writes: a reservation that is
 * past its settlement deadline is reported exactly as it rests. The MCP
 * original-key lookup then ends such a send through {@link resolveSendReceipt},
 * the same settling read `message_receipt` makes (#1866).
 *
 * The answer is closed. `found` names exactly one operation; `absent` means
 * the records hold nothing under that key — an observation, never proof that
 * nothing executed; `ambiguous` means more than one operation claims the key
 * under the bound recipient, which discloses none of them; `unresolved` means
 * the bound target names no conversation the registry knows, so no record can
 * be matched to it and none is disclosed.
 */
export interface OriginalSendBinding {
  /** Canonical conversation id (alias-resolved), or a transcript path when the
      send was addressed by path and no conversation was registered for it. */
  conversationId: string;
  /** The exact `clientMessageId` the send route was handed. */
  clientMessageId: string;
  /** Original text, when the caller has already verified its argument digest.
      Supplied EXACTLY as the caller sent it: the lookup matches it against the
      forms admission stores (see {@link admittedMessageTextForms}), so a route
      that trimmed on the way in is not mistaken for a changed payload. */
  text?: string;
  /** Server-authenticated relay author captured with the original payload. */
  origin?: MessageOrigin;
}

export type OriginalSendLookup =
  | { kind: "found"; operationId: string; deliveryId: string | null; receipt: SendReceipt; reservationState: HeldDelivery["state"] | null }
  | { kind: "absent" }
  | { kind: "ambiguous"; operationIds: string[] }
  | { kind: "unresolved" }
  | { kind: "contradictory" };

export function lookupOriginalSend(file: RegistryFile, binding: OriginalSendBinding): OriginalSendLookup {
  const lookup = readOnlyConversationLookupFromSnapshot(file);
  const canonical = (id: string): string => lookup.canonicalConversationId(id as ViewerConversationId);
  /* The target is resolved through the registry's own lookup — a conversation
     id through its alias walk, a path through the path index — and a target
     nothing resolves matches nothing. An exact id the registry does not know
     still matches only records carrying that exact id; a path it does not know
     matches no record at all, because a path is not an identity. */
  const byConversation = binding.conversationId.startsWith("conversation_");
  const target = byConversation
    ? canonical(binding.conversationId)
    : lookup.conversationForPath(binding.conversationId)?.id ?? null;
  if (!target) return { kind: "unresolved" };
  const matches = (conversationId: string): boolean => canonical(conversationId) === target;
  const operations = new Map<string, string | null>();
  for (const [, delivery] of deliveryRegistryEntriesForKey(file, "heldDeliveries", binding.clientMessageId, [target])) {
    if (delivery.clientMessageId !== binding.clientMessageId || !matches(delivery.conversationId)) continue;
    operations.set(delivery.command.operationId, delivery.id);
  }
  for (const [operationId, owner] of deliveryRegistryEntriesForKey(file, "deliveryOperationOwners", binding.clientMessageId, [target])) {
    if (owner.clientMessageId !== binding.clientMessageId || owner.retryOfOperationId || !matches(owner.conversationId)) continue;
    if (!operations.has(operationId)) operations.set(operationId, owner.deliveryId);
  }
  if (operations.size === 0) return { kind: "absent" };
  if (operations.size > 1) return { kind: "ambiguous", operationIds: [...operations.keys()].sort() };
  const [[operationId, deliveryId]] = [...operations.entries()];
  const reservation = deliveryId ? file.heldDeliveries[deliveryId] : undefined;
  const owner = file.deliveryOperationOwners[operationId];
  if (binding.origin && ((!reservation && !owner)
    || (reservation && !sameMessageOrigin(reservation.command.origin, binding.origin))
    || (owner && !sameMessageOrigin(owner.command.origin, binding.origin)))) return { kind: "contradictory" };
  if ((owner && (!matches(owner.conversationId) || owner.clientMessageId !== binding.clientMessageId
      || owner.deliveryId !== deliveryId || owner.retryOfOperationId))
    || (reservation && (!matches(reservation.conversationId) || reservation.clientMessageId !== binding.clientMessageId
      || reservation.command.operationId !== operationId))) return { kind: "contradictory" };
  let receipt = sendReceiptFor(file, operationId);
  if (!receipt) return { kind: "absent" };
  const seen = new Set<string>();
  let nextOperation = operationId;
  for (let step = 0; step < 32; step++) {
    if (seen.has(nextOperation)) {
      receipt = { ...receipt, state: "in-flight", reason: "redirect evidence is incomplete", resend: "verify-first", duplicateRisk: false };
      break;
    }
    seen.add(nextOperation);
    const redirect = seatChannelRecord(nextOperation);
    if (redirect?.outcome === "dropped" && redirect.reason) receipt = { ...receipt, state: "failed", reason: redirect.reason };
    if (!redirect || redirect.class !== "channel" || redirect.outcome === "dropped") break;
    const next = redirect.toOperationId ? sendReceiptFor(file, redirect.toOperationId) : null;
    receipt = next && redirect.toConversationId ? { ...next, operationId, conversationId: receipt.conversationId,
      clientMessageId: receipt.clientMessageId, redirectedTo: { operationId: next.operationId, conversationId: redirect.toConversationId } }
      : { ...receipt, state: "in-flight", reason: "awaiting delivery to the current orchestrator", resend: "verify-first", duplicateRisk: false };
    if (!next || !redirect.toOperationId || redirect.outcome !== "redirected") break;
    nextOperation = redirect.toOperationId;
    if (step === 31) receipt = { ...receipt, state: "in-flight", reason: "redirect evidence exceeds the read budget", resend: "verify-first", duplicateRisk: false };
  }
  /* The caller's argument is compared against the forms ADMISSION can have
     stored it in, not against itself (#1609): the send route trims before it
     reserves, so measuring the raw argument against the trimmed record turned
     a delivered send into a payload conflict its caller could never clear.
     Anything differing by more than surrounding whitespace still contradicts. */
  if (binding.text !== undefined) {
    const admitted = admittedMessageTextForms(binding.text);
    const expected = new Set(admitted.map((text) => structuredContentDigest({ text, images: [] })));
    if ((reservation?.text && !admitted.includes(reservation.text))
      || (reservation?.contentDigest && !expected.has(reservation.contentDigest))
      || (owner?.contentDigest && !expected.has(owner.contentDigest))) return { kind: "contradictory" };
  }
  return { kind: "found", operationId, deliveryId: reservation ? deliveryId : null, receipt, reservationState: reservation?.state ?? null };
}

export type OriginalSendEvidence =
  | { kind: "found"; operationId: string; deliveryId: string | null; receipt: SendReceipt; reservationState: HeldDelivery["state"] | null; current: Evidence<SendReceipt> }
  | { kind: "absent" }
  | { kind: "ambiguous"; operationIds: string[] }
  | { kind: "unresolved" }
  | { kind: "unreadable"; reason: string }
  | { kind: "contradictory" };

/**
 * The CURRENT answer for one found operation, without changing its reservation
 * projection. Canonical recipient evidence is reported only after the journal
 * arbitrates it against terminal actions; an unavailable arbitration is an
 * unreadable current answer, never a delivered claim.
 *
 * A durable record that is already terminal is the answer. One still in flight
 * is checked against the journal's current retry leaf, and a terminal verdict
 * there is REPORTED — never written back onto the reservation, never fenced,
 * never aged past a deadline. A journal that cannot be read leaves the durable
 * projection standing and says so. Where {@link resolveSendReceipt} may end a
 * send, this only looks at it.
 */
async function projectCurrentSend(
  projected: SendReceipt,
  operationId: string,
  ports: SendSettlementPorts,
): Promise<Evidence<SendReceipt>> {
  const registry = ports.registry ?? agentRegistry();
  const confirmed = projected.state !== "delivered" && projected.reason !== SEND_DISCARDED_REASON
    && (projected.state === "in-flight" || projected.duplicateRisk)
    ? await readConfirmedSendEvidence(registry.readOnlySnapshot(), operationId) : null;
  if (confirmed) {
    const client = ports.client === undefined ? runtimeHostClient() : ports.client;
    if (!client) return unreadableEvidence("runtime host socket is unavailable for canonical delivery arbitration");
    const arbitration = await readEvidenceWithin(
      () => confirmJournalDelivery(client, operationId, confirmed),
      ports.readMs ?? SEND_SETTLEMENT_READ_MS,
      "canonical delivery arbitration is unavailable",
    );
    if (!arbitration.readable) return arbitration;
    const verdict = arbitration.value?.verdict;
    if (!verdict) return { readable: true, value: { ...projected, evidence: "delivery-journal" } };
    if (verdict.state === "failed") {
      return { readable: true, value: {
        ...projected,
        state: "failed",
        reason: verdict.reason,
        ...(verdict.primaryFailure ? { primaryFailure: verdict.primaryFailure } : {}),
        ...resendGuidance(verdict.disposition, verdict.reason),
        evidence: "delivery-journal",
      } };
    }
    const owner = registry.readOnlySnapshot().deliveryOperationOwners[operationId];
    return { readable: true, value: { ...projected, state: "delivered", reason: null,
      ...(owner?.batchId ? { turnId: owner.batchId } : {}),
      ...routeFields(arbitration.value?.route),
      duplicateRisk: false, resend: "not-needed", evidence: "delivery-journal" } };
  }
  if (projected.state !== "in-flight") return { readable: true, value: projected };
  const client = ports.client === undefined ? runtimeHostClient() : ports.client;
  if (!client) return { readable: true, value: { ...projected, evidence: "delivery-record" } };
  const journal = await readEvidence(
    () => client.operationStatus(operationId, { currentRetryLeaf: true, ...(ports.readMs !== undefined ? { timeoutMs: ports.readMs } : {}) }),
    "runtime host is unavailable",
  );
  if (!journal.readable) return journal;
  const receipt = journal.value?.receipt ?? null;
  const verdict = journalVerdict(receipt?.status ?? null, receipt?.reason, receipt?.primaryFailure);
  if (!verdict) return { readable: true, value: { ...projected, evidence: "delivery-journal", ...routeFields(receipt) } };
  if (verdict.state === "delivered") {
    return { readable: true, value: { ...projected, state: "delivered", reason: null,
      ...(registry.readOnlySnapshot().deliveryOperationOwners[operationId]?.batchId ? { turnId: registry.readOnlySnapshot().deliveryOperationOwners[operationId]!.batchId } : {}), duplicateRisk: false, resend: "not-needed", evidence: "delivery-journal", ...routeFields(receipt) } };
  }
  return {
    readable: true,
    value: { ...projected, state: "failed", reason: verdict.reason, ...(verdict.primaryFailure ? { primaryFailure: verdict.primaryFailure } : {}), ...resendGuidance(verdict.disposition, verdict.reason), evidence: "delivery-journal" },
  };
}

/**
 * The lookup above, then the current answer for the one operation it found.
 * The registry snapshot stays unchanged; canonical recipient evidence is
 * accepted only through journal arbitration before reporting delivery.
 * A journal or registry that cannot be read keeps the
 * identity the durable record established and marks the current answer
 * unreadable; it never turns into an absence.
 */
export async function resolveOriginalSend(
  binding: OriginalSendBinding,
  ports: SendSettlementPorts = {},
): Promise<OriginalSendEvidence> {
  const registry = ports.registry ?? agentRegistry();
  const snapshot = readEvidenceSync(() => registry.readOnlySnapshot(), "the delivery record could not be read");
  if (!snapshot.readable) return { kind: "unreadable", reason: snapshot.reason };
  const found = lookupOriginalSend(snapshot.value, binding);
  if (found.kind !== "found") return found;
  const current = await projectCurrentSend(found.receipt, found.operationId, ports);
  return { ...found, current };
}
