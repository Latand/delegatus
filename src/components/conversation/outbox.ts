"use client";

import type { MessageTextAttachment } from "@/lib/messageTextAttachment";

/**
 * The conversation outbox (issues #561 / #569): the durable, queue-first record
 * of what the operator submitted into ONE conversation window.
 *
 * Sending is queue-first. A submitted draft is not a request the composer waits
 * on — it is an entry in this queue. The entry exists before any network call,
 * so the message renders immediately as an optimistic user bubble in the feed,
 * the composer clears and stays typable, and the operator can inspect the queue
 * and cancel anything that has not left for the wire yet.
 *
 * Browser admission is serial. Several admitted messages can await the same
 * turn boundary, each with its own operation and receipt.
 *
 * Pure module state + sessionStorage, keyed on the stable conversation identity
 * (never the transcript path), so a launch placeholder, its materialized
 * transcript, and an account-migration successor all share ONE queue.
 */

import { useSyncExternalStore } from "react";

import { receiptIsAdmitted, receiptIsTerminal, type ReceiptStatus, type RuntimeReceipt } from "@/components/runtime/runtimeModel";
import type { SelectedContextPreview } from "@/lib/selection/selectedContext";

import { submissionNamesItsDelivery } from "./submissionJoin";

export type OutboxState = "queued" | "delivering" | "delivered" | "failed";

/** Exact server-projected launch ownership. A canonical conversation can span
    several native generations, so both coordinates are required. */
export interface OutboxOwner {
  readonly conversationId: string;
  readonly generation: number;
}

export interface OutboxEntry {
  /** Idempotency key of this submission — also the bubble's stable identity. */
  id: string;
  text: string;
  /** Server-created full-text attachment; original text stays available for retry. */
  textAttachment?: MessageTextAttachment;
  /** An idle parallel ask keeps its original draft until normal admission. */
  idleParallelDraft?: string;
  idleParallelTextSettled?: boolean;
  idleParallelImageIds?: string[];
  idleParallelChips?: { project: string; snapshot: { id: string; revision: string }[] };
  /** How many images rode with this submission (previews stay local). */
  images: number;
  /** How many non-image attachments rode with it (#1224). Counted apart from
      the images so the bubble can name what was actually carried, and counted
      at all because the refresh fence below holds back any entry whose bytes
      were memory-only — a document's are, exactly like an image's. */
  files?: number;
  /** Submission moment (ms). Ordering and history navigation read this. */
  at: number;
  state: OutboxState;
  /** Possible dispatch without affirmative arrival evidence; never locally replay. */
  deliveryUncertain?: true;
  /** Original Codex submission intent and turn. Null is an explicit idle fence. */
  policy?: "steer-if-active" | "idle-only" | "replace-turn";
  turnId?: string | null;
  contextFileIds?: string[];
  /** The moment this attempt was handed to the wire (ms). Written by the
      composer immediately before the request leaves and cleared by the next
      claim, so a reload while the response is still pending can tell a
      possible dispatch from an entry that was claimed but never sent. */
  dispatchedAt?: number;
  /** Original-operation evidence retained across reload and receipt-tail eviction. */
  deliveryReceipt?: RuntimeReceipt;
  /** Admission identity when the HTTP response has no receipt yet. */
  operationId?: string;
  /** Server-owned held admission; await its receipt without local replay. */
  acceptedHeld?: true;
  /**
   * The submission's durable payload is still being written (send-latency
   * slice 3). The row exists from the instant the operator pressed Send — in
   * its final form, in its final position — while `retain`/`seal`/`beginAttempt`
   * run for an attachment-bearing or recovery-fenced send. The serial
   * dispatcher waits at a preparing entry, so nothing reaches the wire before its
   * envelope is durable and the one-wire-claim fence is untouched. Cleared when
   * the preparation commits; the whole row is withdrawn if it cannot.
   */
  preparing?: true;
  /**
   * What this submission pointed at (#844), captured at submit and carried on
   * the durable entry so the row shows the SAME badge before and after the
   * transcript's own record arrives. Bounded preview fields only — never
   * transcript content.
   */
  selectedContext?: SelectedContextPreview;
  /** Moment the entry left `queued`/`delivering` (ms), for the hard-cap TTL. */
  settledAt?: number;
  /** Receipt-driven delivery has its own clock authority. Unknown receipt
      time must never fall back to submission time, including after reload. */
  receiptSettlement?: "known" | "unknown";
  /** Assistant output began for the turn created by this submission. This is
      causal delivery proof and permanently retires the optimistic bubble. */
  responseStartedAt?: number;
  /** The server attached this launch to its materialized live transcript. That
      conversation replaces the optimistic launch bubble even when an image-only
      prompt has no text echo to match. The entry stays in recent history so a
      later text echo can still consume its exact occurrence. */
  adoptedAt?: number;
  error?: string;
  /** The attachment bytes of this submission did not survive a page refresh
      (previews are memory-only). The entry is held back rather than delivered
      text-only, and says so, so no attachment is ever silently dropped. */
  needsReattach?: true;
  /** Exact local replay payload is unavailable; recover through the original operation. */
  originalOperationOnly?: true;
  /** The initial launch prompt (issue #561/#569): the SPAWN delivers it, not the
      composer. It renders as the conversation's first optimistic user bubble but
      is never dispatched by the composer's queue and never blocks the serial
      drain of the operator's follow-up messages. Live transcript adoption
      retires it; an earlier transcript echo retires it through the ordinary
      occurrence path. */
  launchOwned?: true;
  /** An injection into the thread's context (#1560), never a send. The composer's
      queue never dispatches, replays, retries or releases it. */
  intent?: "context";
  /** The turn axis when it was submitted, for the row's wording before a receipt. */
  contextTurn?: "running" | "idle";
  /** The start of the turn that ran when it was submitted, by the transcript's
      clock; null when none ran. Absent when the browser could not tell. */
  intoTurn?: number | null;
  /** The canonical text this bubble's transcript echo will carry (issue #615),
      when it differs from the displayed {@link text}. A role launch DISPLAYS the
      operator's raw draft but the transcript echoes the delivered scaffold-plus-
      draft, so retirement matches THIS text while the bubble still shows the raw
      draft. Absent ⇒ the display text is its own echo identity (plain launches
      and ordinary composer sends). */
  echoText?: string;
  /** Submission watermark (round-2 finding 2): how many transcript echoes of THIS
      exact text already existed when the entry was submitted. Retirement consumes
      only echoes BEYOND this baseline, so a freshly queued bubble survives a
      pre-existing identical user message and retires when its OWN later echo
      lands. Absent (legacy/reloaded entries) ⇒ baseline 0, preserving the prior
      "retire once the text is present" reload behaviour. */
  echoBaseline?: number;
  /** Stable transcript-row anchors present when this entry was submitted. They
      are the durable occurrence watermark across capped tails and filters. */
  echoBaselineIds?: string[];
  /** Stable anchor of the canonical user row that retired this entry. Once set,
      retirement is monotonic across tail eviction, adoption, and refresh. */
  retiredEchoId?: string;
  retiredAt?: number;
  /** Exact canonical conversation + native generation that owns this launch
      bubble (issue #922). Ordinary composer sends omit it because their queue is
      already scoped to the pane. Legacy launch rows with a missing/string owner
      fail closed on production render until the server projection upgrades them. */
  owner?: OutboxOwner;
  /** The server admitted this submission and journaled it, but the agent is
      inside a turn so it has not been handed over (issue #1213). A structured
      send only crosses at a turn boundary, so this is a genuinely different
      fact from "on the wire" — the bubble says which wait it is in. Cleared
      whenever a receipt proves the entry moved. */
  awaitingTurn?: true;
  /** The server admitted this submission but HELD it (the account-switch
      delivery fence) instead of delivering: the entry is parked `delivering`
      with nothing on the wire. Its release is level-triggered — see
      {@link releaseHeldOutbox} — because the event-shaped signals (a successor
      receipt, the delivered text's transcript echo) can simply never arrive
      once the server-side hold record is gone. Cleared on requeue. */
  heldForSwitch?: true;
}

function isOutboxOwner(value: unknown): value is OutboxOwner {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.conversationId === "string"
    && Number.isInteger(raw.generation)
    && (raw.generation as number) > 0;
}

function sameOutboxOwner(left: unknown, right: OutboxOwner): boolean {
  return isOutboxOwner(left)
    && left.conversationId === right.conversationId
    && left.generation === right.generation;
}

function normalizeOutboxOwner(entry: OutboxEntry): OutboxEntry {
  const owner = (entry as { owner?: unknown }).owner;
  if (owner === undefined || isOutboxOwner(owner)) return entry;
  const normalized = { ...entry };
  delete normalized.owner;
  return normalized;
}

function reconciledLaunchState(
  current: OutboxState,
  projected: Extract<OutboxState, "delivering" | "delivered" | "failed">,
): OutboxState {
  if (projected === "delivered") return "delivered";
  if (projected === "failed" && (current === "queued" || current === "delivering")) return "failed";
  return current;
}

/**
 * Map a durable receipt status to the outbox bubble state it PROVES (round-1
 * P1#4). `queued`/`delivering` are admitted-but-not-delivered — the server holds
 * the message but it has not reached the agent — so the bubble stays
 * `delivering`, never prematurely `delivered`. Only a status that proves the
 * message is in the turn/transcript settles the bubble to `delivered`;
 * `rejected`/`failed` settle it to `failed`.
 */
/**
 * Whether a receipt status means "admitted and parked at a turn boundary"
 * rather than "on the wire" (issue #1213). Both map to the same
 * {@link OutboxState}; only the bubble's wording differs.
 *
 * `queued` and nothing else: it is the state the delivery queue parks a send in
 * while the host is inside a turn. `uncertain` is the opposite fact — the
 * admission itself was never confirmed — and claiming a turn boundary for it
 * would assert the very thing that could not be established.
 */
export function outboxAwaitsTurnBoundary(status: ReceiptStatus): true | undefined {
  return status === "queued" ? true : undefined;
}

export function outboxStateForReceiptStatus(status: ReceiptStatus): OutboxState {
  switch (status) {
    case "queued":
    case "delivering":
    case "applying":
    case "pending":
    case "uncertain":
      // Admitted-but-not-delivered, or genuinely unknown: still in flight.
      return "delivering";
    case "rejected":
    case "failed":
      return "failed";
    default:
      // delivered, applied, answered, steered, turn-started, interrupted
      return "delivered";
  }
}

/** Unknown fate is independent of the server's terminal failure classification. */
export function receiptHasUnknownFate(receipt: Pick<RuntimeReceipt, "status" | "resend" | "reason">): boolean {
  return outboxStateForReceiptStatus(receipt.status) !== "delivered"
    && receipt.reason !== "delivery-discarded"
    && (receipt.status === "uncertain" || receipt.resend === "verify-first");
}

/** Arrival and explicit discard permanently settle an immutable operation.
 * Settlement fallback receipts and journal receipts have independent revisions. */
export function receiptHasAbsorbingOutcome(receipt: Pick<RuntimeReceipt, "status" | "reason">): boolean {
  return outboxStateForReceiptStatus(receipt.status) === "delivered" || receipt.reason === "delivery-discarded";
}

/**
 * A submission aimed at one chosen Codex turn: a context injection, or a steer
 * the operator pointed at a turn. Its transcript record carries only an
 * operation digest, so the record alone proves that SOMETHING was written, not
 * that this submission reached THAT turn. Only a receipt for this key and this
 * turn confirms it; until one arrives the row keeps its unresolved state and
 * its original-key Check action, joined to the record as one bubble.
 */
export function awaitsTargetReceipt(
  entry: Pick<OutboxEntry, "intent" | "policy" | "turnId" | "state" | "deliveryReceipt" | "launchOwned">,
): boolean {
  if (entry.launchOwned) return false;
  const targeted = entry.intent === "context" || (entry.policy === "steer-if-active" && typeof entry.turnId === "string");
  if (!targeted) return false;
  const receipt = entry.deliveryReceipt;
  if (entry.state !== "delivered" || !receipt || outboxStateForReceiptStatus(receipt.status) !== "delivered") return true;
  if (entry.intent === "context" && receipt.kind !== "inject") return true;
  return typeof entry.turnId === "string" && receipt.turnId !== entry.turnId;
}

/** Client observation boundary, separate from the producer's revision counter.
 * A validated operation response supersedes journal observations already seen;
 * a later journal revision may describe a new attempt. Never send this field. */
export type ObservedRuntimeReceipt = RuntimeReceipt & { observedJournalRevision?: number; observationOrder?: number; retryAuthorized?: true };

export function receiptEvidenceOrder(left: RuntimeReceipt, right: RuntimeReceipt): number {
  const observedRevision = (receipt: ObservedRuntimeReceipt) => Math.max(receipt.revision, receipt.observedJournalRevision ?? 0);
  return Number(receiptHasAbsorbingOutcome(right)) - Number(receiptHasAbsorbingOutcome(left))
    || observedRevision(right) - observedRevision(left)
    || ((right as ObservedRuntimeReceipt).observationOrder ?? 0) - ((left as ObservedRuntimeReceipt).observationOrder ?? 0)
    || Number((right as ObservedRuntimeReceipt).observedJournalRevision !== undefined) - Number((left as ObservedRuntimeReceipt).observedJournalRevision !== undefined)
    || Date.parse(right.at) - Date.parse(left.at);
}

/** Project receipt evidence without turning an unknown outcome into a replayable failure. */
export function outboxReceiptPatch(
  entry: Pick<OutboxEntry, "state" | "awaitingTurn"> & Partial<OutboxEntry>,
  status: ReceiptStatus,
  receipt?: { at: string; admittedAt?: string } & Partial<RuntimeReceipt>,
  nowMs?: number,
): Partial<OutboxEntry> | null {
  const previous = entry.deliveryReceipt;
  const retryParent = (receipt as (Partial<RuntimeReceipt> & { retryOfOperationId?: string }) | undefined)?.retryOfOperationId;
  const linkedRetry = previous && ((!entry.deliveryUncertain && !receiptHasUnknownFate(previous)) || (previous as ObservedRuntimeReceipt).retryAuthorized)
    && retryParent === previous.operationId;
  const currentOperation = previous && receipt?.operationId === previous.operationId
    && receipt.idempotencyKey === previous.idempotencyKey;
  if (receipt?.idempotencyKey && entry.id && receipt.idempotencyKey !== entry.id && !linkedRetry && !currentOperation) return null;
  if (entry.intent === "context" || entry.policy === "steer-if-active") {
    const operationId = previous?.operationId ?? entry.operationId;
    if (receipt?.operationId && operationId && receipt.operationId !== operationId && !linkedRetry) return null;
    if (entry.intent === "context" && receipt?.kind && receipt.kind !== "inject") return null;
    if (entry.turnId && receiptHasAbsorbingOutcome({ ...receipt, status }) && receipt?.turnId !== entry.turnId) return null;
  }
  const unknown = receiptHasUnknownFate({ ...receipt, status });
  if (!unknown && !(status === "pending" && receipt?.operationId) && !receiptIsAdmitted(status) && !receiptIsTerminal(status)) return null;
  if (entry.state === "delivered" && (outboxStateForReceiptStatus(status) !== "delivered" || !receipt)) return null;
  if (previous && receipt?.operationId === previous.operationId
    && receiptHasAbsorbingOutcome(previous) && !receiptHasAbsorbingOutcome({ ...receipt, status })) return null;
  if (previous && receipt?.operationId === previous.operationId
    && !receiptHasAbsorbingOutcome({ ...receipt, status })
    && typeof receipt.revision === "number" && receiptEvidenceOrder(previous, { ...receipt, status } as RuntimeReceipt) < 0) return null;
  if (previous && receipt?.operationId === previous.operationId && receipt.revision === previous.revision
    && ((receipt as ObservedRuntimeReceipt).observationOrder ?? 0) === ((previous as ObservedRuntimeReceipt).observationOrder ?? 0)
    && (previous.status === "failed" || previous.status === "rejected") && previous.resend === "safe"
    && (entry.state === "queued" || entry.state === "delivering")) return null;
  // Moving/error observations cannot erase uncertainty. Only arrival, a proven
  // safe rejection, or the explicit original-operation discard resolves it.
  const success = outboxStateForReceiptStatus(status) === "delivered";
  const definitive = receipt?.reason === "delivery-discarded"
    || (!unknown && (status === "rejected" || (status === "failed" && (receipt?.resend === "safe" || entry.intent === "context"))));
  // Admission answers a local unknown or an earlier pending reservation.
  // An operation already reporting an unknown delivery keeps its stronger fence.
  const admissionUnconfirmed = !previous || (previous.status === "pending" && !receiptHasUnknownFate(previous));
  const confirmedAdmission = admissionUnconfirmed && receiptIsAdmitted(status);
  const deliveryUncertain = unknown || (entry.deliveryUncertain && !success && !definitive && !confirmedAdmission) ? true : undefined;
  const state = deliveryUncertain ? "delivering" : outboxStateForReceiptStatus(status);
  const patch: Partial<OutboxEntry> = {
    state, deliveryUncertain, acceptedHeld: undefined,
    awaitingTurn: deliveryUncertain ? undefined : outboxAwaitsTurnBoundary(status),
    ...(receipt?.operationId ? { deliveryReceipt: (deliveryUncertain && !(admissionUnconfirmed && status === "pending" && !unknown)
      ? { ...receipt, resend: "verify-first", reason: receipt.reason ?? previous?.reason }
      : receipt) as RuntimeReceipt } : {}),
  };
  if (deliveryUncertain) {
    patch.heldForSwitch = undefined;
    patch.settledAt = undefined;
    patch.receiptSettlement = undefined;
  } else if (receipt && state === "delivered") {
    if (entry.state !== "delivered" || entry.receiptSettlement !== "known" || !Number.isFinite(entry.settledAt)) {
      patch.settledAt = authoritativeReceiptTime(receipt, entry.at, nowMs);
      patch.receiptSettlement = patch.settledAt === undefined ? "unknown" : "known";
    }
    patch.error = undefined;
  } else if (receipt) {
    patch.settledAt = receiptIsTerminal(status) ? authoritativeReceiptTime(receipt, entry.at, nowMs) : undefined;
    patch.receiptSettlement = undefined;
  }
  return Object.entries(patch).some(([key, value]) => JSON.stringify(entry[key as keyof OutboxEntry]) !== JSON.stringify(value)) ? patch : null;
}

/** How long an operation may sit unsettled before the composer reads it back by id. */
export const OPERATION_RECONCILE_GRACE_MS = 15_000;
/** The shortest spacing between two reads of the same operation. */
export const OPERATION_RECONCILE_INTERVAL_MS = 30_000;
/** Reads one pass may start, oldest operation first. */
export const OPERATION_RECONCILE_BATCH = 8;
/** A receipt the tail still carries in a moving state is read back once it is
    older than this: the server's send settlement window, past which a read
    ends a send whose executor never settled it. */
export const OPERATION_RECONCILE_MOVING_AFTER_MS = 10 * 60_000;
const MOVING_RECEIPT_STATUSES: ReadonlySet<ReceiptStatus> = new Set<ReceiptStatus>(["pending", "queued", "delivering", "applying"]);

/** One operation the composer shows as unsettled, with the receipt it holds for it. */
export interface OperationReconciliation {
  operationId: string;
  idempotencyKey: string;
  original: RuntimeReceipt;
}

/**
 * The operations this composer shows as unsettled and has to read back BY ID.
 *
 * The session's receipt tail is short, so a busy conversation evicts the
 * receipt of an older message long before that message is answered for.
 * Once it is gone, nothing in the tail can ever move the row: a reload, a
 * re-host or Check status only reloads the same tail. The operation's own
 * record still answers under the original id (`GET /api/runtime/operations/:id`),
 * and past its settlement deadline that read is also what ends a send its
 * executor never settled. The read sends nothing.
 *
 * A row counts when it is unsettled — an outbox entry still `delivering`, a
 * locally failed entry with an admitted operation, or a shown receipt that neither arrived nor ended
 * provably — and the live tail cannot move it: the tail no longer carries the
 * operation at all, or carries it in a moving state older than the server's
 * settlement window, which only a read can end once its executor is gone. A
 * receipt the tail still carries otherwise is left to the stream.
 * Local placeholders carry a `:` and name no server operation, which the
 * route refuses anyway. `readDue` spaces the reads of one operation (see
 * {@link operationReadDue}); nothing is read before the grace period, and one
 * pass reads a bounded batch.
 *
 * `acknowledged` names operations whose unconfirmed delivery the recipient
 * seat or the installation owner acknowledged. While the row's fate stays
 * unknown it is owed nothing more, so it is never read again, whichever
 * source holds it: a shown receipt, a stored recovery row or the queue's own
 * receipt. A known outcome that reaches it later comes on the stream.
 */
export function operationsToReconcile(
  queue: readonly OutboxEntry[],
  receipts: readonly RuntimeReceipt[],
  tail: readonly RuntimeReceipt[],
  readDue: (operationId: string) => boolean,
  nowMs: number,
  acknowledged: ReadonlySet<string> = new Set(),
): OperationReconciliation[] {
  const shown = new Map(receipts.map((receipt) => [receipt.operationId, receipt]));
  const live = new Map(tail.map((receipt) => [receipt.operationId, receipt]));
  const leftToStream = (operationId: string) => {
    const carried = live.get(operationId);
    if (!carried) return false;
    if (!MOVING_RECEIPT_STATUSES.has(carried.status)) return !receiptHasUnknownFate(carried);
    const since = Date.parse(carried.admittedAt ?? carried.at);
    return !Number.isFinite(since) || nowMs - since < OPERATION_RECONCILE_MOVING_AFTER_MS;
  };
  const candidates = new Map<string, OperationReconciliation & { since: number }>();
  const unsettled = (receipt: RuntimeReceipt) => !receiptHasAbsorbingOutcome(receipt)
    && (!receiptIsTerminal(receipt.status) || receiptHasUnknownFate(receipt));
  const consider = (receipt: RuntimeReceipt, since: number, fateUnknown = receiptHasUnknownFate(receipt)) => {
    const operationId = receipt.operationId;
    if (!operationId || operationId.includes(":") || /\s/.test(operationId) || candidates.has(operationId)) return;
    if (fateUnknown && acknowledged.has(operationId)) return;
    if (leftToStream(operationId) || !readDue(operationId)) return;
    if (!Number.isFinite(since) || nowMs - since < OPERATION_RECONCILE_GRACE_MS) return;
    candidates.set(operationId, { operationId, idempotencyKey: receipt.idempotencyKey, original: receipt, since });
  };
  for (const entry of queue) {
    /* A transport failure can be local to the browser while an earlier held
       operation is still moving on the server. Read that operation before
       treating its row as a final failure. */
    if (entry.launchOwned || (entry.state !== "delivering" && entry.state !== "failed")) continue;
    const operationId = entry.deliveryReceipt?.operationId ?? entry.operationId;
    if (!operationId) continue;
    const receipt = shown.get(operationId) ?? entry.deliveryReceipt;
    if (receipt && !unsettled(receipt)) continue;
    const original: RuntimeReceipt = receipt ?? {
      operationId, idempotencyKey: entry.id, conversationId: "", kind: "send",
      status: "pending", at: new Date(entry.at).toISOString(), revision: 0,
    };
    consider(original, entry.dispatchedAt ?? entry.at, Boolean(entry.deliveryUncertain) || receiptHasUnknownFate(original));
  }
  for (const receipt of receipts) {
    if (!unsettled(receipt)) continue;
    consider(receipt, Date.parse(receipt.admittedAt ?? receipt.at));
  }
  return [...candidates.values()]
    .sort((left, right) => left.since - right.since || left.operationId.localeCompare(right.operationId))
    .slice(0, OPERATION_RECONCILE_BATCH)
    .map(({ operationId, idempotencyKey, original }) => ({ operationId, idempotencyKey, original }));
}

/** How long one operation read may take before it is abandoned. */
export const OPERATION_READ_TIMEOUT_MS = 10_000;
/** The longest spacing a run of failed reads backs off to. */
const OPERATION_READ_MAX_SPACING_MS = 5 * 60_000;

/** One operation read's answer: the operation's receipt, and when the
    recipient seat or the installation owner acknowledged its unconfirmed
    delivery, the time the durable settlement record carries for that. */
export type OperationReadAnswer = RuntimeReceipt & { acknowledgedAt?: string };

interface SharedOperationRead {
  startedAt: number;
  failures: number;
  inFlight: { result: Promise<OperationReadAnswer | null>; controller: AbortController; holders: number; cancelled: boolean } | null;
}

/** Operation reads shared by every composer in this tab, keyed by the original
    operation: two mounts of one conversation, or two cards that show the same
    message, cause one read per interval. */
const operationReads = new Map<string, SharedOperationRead>();

/** Whether a read of this operation may start (or be joined) now: one per
    interval, backing off after reads that learned nothing. */
export function operationReadDue(operationId: string, nowMs: number): boolean {
  const read = operationReads.get(operationId);
  if (!read || read.inFlight) return true;
  const spacing = Math.min(OPERATION_RECONCILE_INTERVAL_MS * 2 ** read.failures, OPERATION_READ_MAX_SPACING_MS);
  return nowMs - read.startedAt >= spacing;
}

/**
 * Start, or join, the one read of an original operation.
 *
 * Answers the operation's TERMINAL receipt, or its receipt in any state once
 * the settlement record carries an acknowledgement of its unconfirmed delivery
 * (`acknowledgedAt`), or null when the read learned nothing that could settle a
 * row: a failed or timed-out request, an answer for another operation, or one
 * still moving. A readable answer whose fate is unknown is read again at the
 * normal interval, since that is what an acknowledgement or a late canonical
 * echo arrives on; every other answer that learned nothing backs the next read
 * off, up to five minutes. Returns null instead of a read
 * when the operation is not due (see {@link operationReadDue}) unless `force`
 * is set, which is the operator's own Check status. Each holder releases its
 * share; the request is aborted when the last one lets go, which is what an
 * unmount, a hidden tab or an inactive composer does. It only ever GETs.
 */
export function readOperationShared(
  operationId: string,
  nowMs: number,
  options: { force?: boolean; fetchImpl?: typeof fetch } = {},
): { result: Promise<OperationReadAnswer | null>; release(): void } | null {
  const existing = operationReads.get(operationId);
  /* A read its last holder cancelled is already aborting; a new caller starts
     a fresh one rather than joining a request that can only answer null. */
  const joinable = existing?.inFlight && !existing.inFlight.cancelled ? existing.inFlight : null;
  if (!joinable && !existing?.inFlight?.cancelled && !options.force && !operationReadDue(operationId, nowMs)) return null;
  const read: SharedOperationRead = existing ?? { startedAt: nowMs, failures: 0, inFlight: null };
  operationReads.set(operationId, read);
  if (!joinable) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), OPERATION_READ_TIMEOUT_MS);
    read.startedAt = nowMs;
    /* Whether the answer was a readable one for this operation whose fate is
       still unknown: not a failure, so it keeps the normal spacing. */
    let readableUnknown = false;
    const result = (async (): Promise<OperationReadAnswer | null> => {
      const response = await (options.fetchImpl ?? fetch)(`/api/runtime/operations/${encodeURIComponent(operationId)}`, { signal: controller.signal });
      if (!response.ok) return null;
      const body = (await response.json().catch(() => ({}))) as { receipt?: RuntimeReceipt; send?: { operationId?: unknown; acknowledgedAt?: unknown } };
      const receipt = body.receipt;
      if (!receipt || receipt.operationId !== operationId) return null;
      const acknowledgedAt = body.send?.operationId === operationId && typeof body.send.acknowledgedAt === "string"
        && Number.isFinite(Date.parse(body.send.acknowledgedAt)) ? body.send.acknowledgedAt : undefined;
      if (acknowledgedAt) return { ...receipt, acknowledgedAt };
      readableUnknown = receiptHasUnknownFate(receipt);
      return receiptIsTerminal(receipt.status) ? receipt : null;
    })().catch(() => null).then((receipt) => {
      clearTimeout(timeout);
      const current = read.inFlight?.controller === controller ? read.inFlight : null;
      // A cancelled read a fresh one replaced says nothing about the operation.
      if (!current) return receipt;
      /* Cancelled by its holders (unmount, hidden tab, inactive composer): not
         a failed read, and due again as soon as someone asks. */
      if (current.cancelled) read.startedAt = Number.NEGATIVE_INFINITY;
      // Readable uncertainty can acquire a late canonical echo. Recheck it at
      // the normal 30-second interval; only failed reads back off to five minutes.
      else read.failures = receipt || readableUnknown ? 0 : read.failures + 1;
      read.inFlight = null;
      return receipt;
    });
    read.inFlight = { result, controller, holders: 0, cancelled: false };
  }
  const inFlight = read.inFlight!;
  inFlight.holders += 1;
  let released = false;
  return {
    result: inFlight.result,
    release() {
      if (released) return;
      released = true;
      inFlight.holders -= 1;
      if (inFlight.holders <= 0 && read.inFlight === inFlight) {
        inFlight.cancelled = true;
        inFlight.controller.abort();
      }
    },
  };
}

/** The journal emits UTC ISO transition stamps. Reject malformed, future, or
    causally stale times; admission is only a lower bound, never delivery proof.
    Old but valid terminal evidence is retained verbatim, even beyond the TTL. */
function authoritativeReceiptTime(
  receipt: { at: string; admittedAt?: string },
  submittedAt: number | undefined,
  nowMs: number | undefined,
): number | undefined {
  const parse = (value: unknown): number | undefined => {
    if (typeof value !== "string") return undefined;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value ? time : undefined;
  };
  const time = parse(receipt.at);
  const admittedAt = parse(receipt.admittedAt);
  if (time === undefined || nowMs === undefined || submittedAt === undefined
    || !Number.isFinite(nowMs) || !Number.isFinite(submittedAt)
    || time > nowMs || time < submittedAt
    || (receipt.admittedAt !== undefined && (admittedAt === undefined || time < admittedAt))) return undefined;
  return time;
}

/** Bounded per conversation: the queue is working state plus recent history for
    ArrowUp/ArrowDown, never an archive (the transcript is the archive). The
    bound is enforced on ADMISSION of a new submission: settled history is
    compacted first, an unresolved operation is never evicted, and when every
    slot holds an unresolved operation a new submission is refused before its
    draft leaves the composer (see {@link outboxCanAdmit}). */
export const OUTBOX_LIMIT = 32;
/** A delivered entry stops rendering once the transcript grew past its
    delivery moment: newer transcript records prove the agent has moved on, so
    keeping the bubble in the window tail would paint the operator's message
    BELOW output that came after it. The grace absorbs the echo's own write and
    small clock skew. Mirrors DELIVERY_ECHO_MTIME_GRACE_MS. */
export const OUTBOX_MTIME_GRACE_MS = 2_000;
/** Hard cap so a conversation whose transcript never grows again cannot keep
    optimistic bubbles on screen forever. */
export const OUTBOX_DELIVERED_TTL_MS = 10 * 60_000;

const storageKey = (cardId: string) => "llvOutbox:" + cardId;
const echoStorageKey = (cardId: string) => "llvOutboxEchoes:" + cardId;
const occurrenceStorageKey = (cardId: string) => "llvOutboxOccurrences:" + cardId;
const currentLaunchStorageKey = (cardId: string) => "llvOutboxCurrentLaunch:" + cardId;

const queues = new Map<string, readonly OutboxEntry[]>();
const listeners = new Set<() => void>();
const EMPTY: readonly OutboxEntry[] = [];

export interface TranscriptEchoObservation {
  /** Active transcript path. Production feeds always provide it; legacy fixtures may omit it. */
  generation?: string;
  /** Stable absolute feed anchor, e.g. `row:<source line>:<ordinal>`. */
  id: string;
  text: string;
  /**
   * WHICH submission this record is the transcript's copy of (#1950 round 2),
   * as the delivery path itself recorded it: the client message id that
   * admitted the delivery, which is the outbox row's own id.
   *
   * Present ⇒ the record belongs to that submission and to no other, whatever
   * any row's text says. Absent ⇒ nothing about the record names a
   * submission, and the occurrence watermark below is the only thing that
   * can — as it was before.
   */
  submissionId?: string;
  /**
   * The record carries an identity of its own — a delivery token, a native
   * message id — that nothing here resolves to a submission (#1950 round 3).
   *
   * It is somebody's delivery, and not knowing whose is not a reason to hand
   * it to a row that shares its words: a record like this is claimed by its
   * own identity once that resolves, and by nothing else. Absent ⇒ the record
   * names nothing at all.
   */
  unresolvedSubmission?: true;
}

interface PersistedEchoObservation {
  id: string;
  key: string;
  /** The submission the delivery path named for this record; see
      {@link TranscriptEchoObservation.submissionId}. */
  submissionId?: string;
  /** See {@link TranscriptEchoObservation.unresolvedSubmission}. */
  unresolvedSubmission?: true;
}

/** The ledger form of one observation, or null when it can own nothing. A
    record with no words is still a record when its delivery is named, or
    carries an identity that may be named later: an attachment-only send
    arrives exactly that way. */
function persistedEcho(observation: TranscriptEchoObservation): PersistedEchoObservation | null {
  const id = echoObservationId(observation);
  const key = echoKey(observation.text);
  const submissionId = observation.submissionId;
  if (!id || (!key && !submissionId)) return null;
  if (submissionId) return { id, key, submissionId };
  return observation.unresolvedSubmission ? { id, key, unresolvedSubmission: true } : { id, key };
}

const ECHO_LEDGER_LIMIT = 512;
const echoLedgers = new Map<string, readonly PersistedEchoObservation[]>();
const EMPTY_ECHO_LEDGER: readonly PersistedEchoObservation[] = [];

interface PersistedOccurrenceTombstone {
  /** Submission identity retained after the recent-history entry is compacted. */
  id: string;
  key: string;
  at: number;
  echoBaseline?: number;
  echoBaselineIds?: string[];
  retiredEchoId?: string;
  retiredAt?: number;
  launchOwned?: true;
  /** The submission aged out with its outcome still unestablished; it keeps
      the identity-only claim rule above. */
  uncertain?: true;
}

/** Unresolved owners consume future echoes oldest-first. Preserve the oldest
    supported set so completed churn cannot displace active chronology. */
const OCCURRENCE_ACTIVE_LIMIT = ECHO_LEDGER_LIMIT;
/** Consumed owners are replay protection history. Keep the newest bounded set. */
const OCCURRENCE_COMPLETED_LIMIT = ECHO_LEDGER_LIMIT;
const occurrenceTombstones = new Map<string, readonly PersistedOccurrenceTombstone[]>();
const EMPTY_OCCURRENCE_TOMBSTONES: readonly PersistedOccurrenceTombstone[] = [];

type CurrentLaunchTerminalReason = "live-adopted" | "response-started" | "delivered-ttl";

interface PersistedCurrentLaunch {
  id: string;
  at: number;
  settledAt?: number;
  retiredEchoId?: string;
  retiredAt?: number;
  terminalReason?: CurrentLaunchTerminalReason;
}

/** One stable conversation has one current launch identity. */
const currentLaunches = new Map<string, PersistedCurrentLaunch | null>();

function compareOccurrenceOrder(
  left: PersistedOccurrenceTombstone,
  right: PersistedOccurrenceTombstone,
): number {
  if (left.at !== right.at) return left.at - right.at;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function compareCompletedAge(
  left: PersistedOccurrenceTombstone,
  right: PersistedOccurrenceTombstone,
): number {
  const age = (left.retiredAt ?? left.at) - (right.retiredAt ?? right.at);
  return age || compareOccurrenceOrder(left, right);
}

/**
 * Retention has two independent priority tiers. Active occurrence owners keep
 * the oldest 512 submissions because reconciliation consumes echoes in that
 * order. Completed reservations keep the newest 512 by retirement age. At a
 * tier cap, those ordering rules choose the retained set deterministically.
 */
function boundOccurrenceTombstones(
  tombstones: readonly PersistedOccurrenceTombstone[],
): readonly PersistedOccurrenceTombstone[] {
  const active = tombstones
    .filter((tombstone) => !tombstone.retiredEchoId)
    .sort(compareOccurrenceOrder)
    .slice(0, OCCURRENCE_ACTIVE_LIMIT);
  const completed = tombstones
    .filter((tombstone) => Boolean(tombstone.retiredEchoId))
    .sort(compareCompletedAge)
    .slice(-OCCURRENCE_COMPLETED_LIMIT);
  return [...active, ...completed].sort(compareOccurrenceOrder);
}

function isEntry(value: unknown): value is OutboxEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.id === "string" && typeof raw.text === "string" && typeof raw.at === "number";
}

function persistedQueue(cardId: string): readonly OutboxEntry[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(storageKey(cardId)) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return EMPTY;
    return compactOutboxQueue(raw.filter(isEntry)).kept.map((rawEntry) => {
      const entry = normalizeOutboxOwner(rawEntry);
      const images = typeof entry.images === "number" ? entry.images : 0;
      const files = typeof entry.files === "number" ? entry.files : 0;
      /* Both counts are what a stored row SAYS it carried, so both are read
         defensively before anything adds them up or renders them. */
      const counted: OutboxEntry = { ...entry, images };
      if (files) counted.files = files;
      else delete counted.files;
      /* Preparation belongs to the mount that started it: the sealing promise
         died with the page. The flag is dropped so the row cannot be stranded
         undispatchable forever, and the rules below decide what a submission
         whose envelope never became durable is worth — an attachment-bearing
         one is held for re-attachment, a text one simply queues again. */
      delete counted.preparing;
      /* The initial launch prompt is owned by the spawn, not the composer: it
         survives a refresh exactly as it was (never re-dispatched, never
         re-queued) until its transcript echo or live adoption retires it. */
      if (entry.launchOwned) return counted;
      /* An injection is never replayed: the engine does not deduplicate, so a
         second write is a second insertion. A row that never learned what its
         request became keeps its words and reads unconfirmed; one that did keeps
         its state and the receipt stream carries on settling it. */
      if (entry.intent === "context") {
        const unsettled = entry.state === "queued" || entry.state === "delivering";
        if (unsettled && !entry.deliveryUncertain && !entry.deliveryReceipt) {
          return { ...counted, state: "delivering" as const, deliveryUncertain: true as const };
        }
        return { ...counted, state: unsettled ? ("delivering" as const) : entry.state };
      }
      /* Receipt metadata cannot reconstruct the original runtime/context or
         attachment bytes. Recovery remains on the server-owned operation. */
      if (entry.originalOperationOnly || entry.deliveryReceipt || entry.acceptedHeld) return { ...counted, originalOperationOnly: true };
      if (entry.deliveryUncertain) return counted;
      /* The request left this browser and no response settled it before the
         refresh: the server may hold the message. That is a possible dispatch
         (#1538), so the entry keeps its state, key and payload counts and is
         marked unknown until an authoritative receipt resolves it. Neither a
         local replay nor a failed/cancel presentation is honest here. A
         switch-held entry is different: its response DID arrive and parked
         it, and its level-triggered release below still owns it. */
      if (entry.state === "delivering" && entry.dispatchedAt !== undefined && !entry.heldForSwitch) {
        return { ...counted, deliveryUncertain: true as const };
      }
      const unsettled = entry.state === "delivering" || entry.state === "queued";
      /* A `delivering` entry that was claimed but never handed to the wire
         has no owner in this mount: it returns to the queue so the serial
         dispatcher replays it under its original idempotency key rather than
         stranding it. An entry that carried ATTACHMENTS cannot be replayed —
         image or document, the bytes were memory-only — so it is held for the
         operator instead of being delivered without them (#1224). */
      if (unsettled && images + files > 0) {
        return { ...counted, state: "failed" as const, needsReattach: true as const };
      }
      return { ...counted, state: unsettled ? ("queued" as const) : entry.state };
    });
  } catch {
    return EMPTY;
  }
}

/* The conversations whose last queue write did not reach sessionStorage. Their
   rows exist only in this page's memory until a later write lands. */
const unstoredQueues = new Set<string>();

function persist(cardId: string, queue: readonly OutboxEntry[]): void {
  try {
    if (queue.length) sessionStorage.setItem(storageKey(cardId), JSON.stringify(queue));
    else sessionStorage.removeItem(storageKey(cardId));
    unstoredQueues.delete(cardId);
  } catch {
    /* quota / opaque origin: the in-memory queue still carries the turn, and
       {@link outboxStored} says a reload would not find it. */
    unstoredQueues.add(cardId);
  }
}

/**
 * Whether this conversation's queue, as this page holds it, is also in
 * sessionStorage, so a reload finds every row.
 *
 * A composer lets go of a message's words only once a copy that outlives the
 * page exists (2026-11-09: a send that left only a memory row could vanish
 * with the tab, and nothing recorded that it was ever written).
 */
export function outboxStored(cardId: string): boolean {
  return !unstoredQueues.has(cardId);
}

function isPersistedEcho(value: unknown): value is PersistedEchoObservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.id === "string" && typeof raw.key === "string";
}

function isPersistedCurrentLaunch(value: unknown): value is PersistedCurrentLaunch {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.id === "string"
    && typeof raw.at === "number"
    && (raw.settledAt === undefined || typeof raw.settledAt === "number")
    && (raw.retiredEchoId === undefined || typeof raw.retiredEchoId === "string")
    && (raw.retiredAt === undefined || typeof raw.retiredAt === "number")
    && (raw.terminalReason === undefined
      || raw.terminalReason === "live-adopted"
      || raw.terminalReason === "response-started"
      || raw.terminalReason === "delivered-ttl");
}

function readCurrentLaunch(cardId: string): PersistedCurrentLaunch | null {
  if (currentLaunches.has(cardId)) return currentLaunches.get(cardId) ?? null;
  if (typeof window === "undefined") return null;
  try {
    const raw = JSON.parse(sessionStorage.getItem(currentLaunchStorageKey(cardId)) ?? "null") as unknown;
    const restored = isPersistedCurrentLaunch(raw) ? raw : null;
    currentLaunches.set(cardId, restored);
    return restored;
  } catch {
    currentLaunches.set(cardId, null);
    return null;
  }
}

function persistCurrentLaunch(cardId: string, launch: PersistedCurrentLaunch | null): void {
  currentLaunches.set(cardId, launch);
  try {
    if (launch) sessionStorage.setItem(currentLaunchStorageKey(cardId), JSON.stringify(launch));
    else sessionStorage.removeItem(currentLaunchStorageKey(cardId));
  } catch {
    /* quota / opaque origin: the in-memory slot still protects this mount */
  }
}

function selectCurrentLaunch(
  current: PersistedCurrentLaunch | null,
  candidate: PersistedCurrentLaunch,
): PersistedCurrentLaunch {
  if (!current) return candidate;
  if (current.id === candidate.id) {
    const latest = candidate.at > current.at ? candidate : current;
    const settledAt = Math.max(current.settledAt ?? -Infinity, candidate.settledAt ?? -Infinity);
    const terminal = [current, candidate]
      .filter((launch) => launch.retiredEchoId || launch.terminalReason)
      .sort((left, right) => (left.retiredAt ?? left.at) - (right.retiredAt ?? right.at))
      .at(-1);
    return {
      ...latest,
      ...(Number.isFinite(settledAt) ? { settledAt } : {}),
      ...(terminal
        ? {
          ...(terminal.retiredEchoId ? { retiredEchoId: terminal.retiredEchoId } : {}),
          ...(terminal.retiredAt !== undefined ? { retiredAt: terminal.retiredAt } : {}),
          ...(terminal.terminalReason ? { terminalReason: terminal.terminalReason } : {}),
        }
        : {}),
    };
  }
  if (candidate.at !== current.at) return candidate.at > current.at ? candidate : current;
  return candidate.id > current.id ? candidate : current;
}

function recordCurrentLaunch(cardId: string, candidate: PersistedCurrentLaunch): void {
  persistCurrentLaunch(cardId, selectCurrentLaunch(readCurrentLaunch(cardId), candidate));
}

function recordCurrentLaunchRetirement(
  cardId: string,
  candidate: PersistedCurrentLaunch & (
    { retiredEchoId: string }
    | { terminalReason: CurrentLaunchTerminalReason }
  ),
): void {
  const current = readCurrentLaunch(cardId);
  if (current && current.id !== candidate.id) return;
  recordCurrentLaunch(cardId, candidate);
}

function terminalReasonForLaunch(
  launch: Pick<PersistedCurrentLaunch, "settledAt" | "terminalReason">,
  nowMs: number,
): CurrentLaunchTerminalReason | undefined {
  if (launch.terminalReason) return launch.terminalReason;
  if (
    launch.settledAt !== undefined
    && nowMs - launch.settledAt >= OUTBOX_DELIVERED_TTL_MS
  ) return "delivered-ttl";
  return undefined;
}

function recordCurrentLaunchEntry(cardId: string, entry: OutboxEntry, nowMs = Date.now()): void {
  if (!entry.launchOwned) return;
  const settledAt = entry.settledAt ?? (entry.state === "delivered" ? entry.at : undefined);
  let terminalReason = terminalReasonForLaunch({ settledAt }, nowMs);
  let retiredAt = terminalReason ? (settledAt ?? entry.at) + OUTBOX_DELIVERED_TTL_MS : undefined;
  if (entry.responseStartedAt !== undefined) {
    terminalReason = "response-started";
    retiredAt = entry.responseStartedAt;
  }
  if (entry.adoptedAt !== undefined) {
    terminalReason = "live-adopted";
    retiredAt = entry.adoptedAt;
  }
  const candidate = {
    id: entry.id,
    at: entry.at,
    ...(settledAt !== undefined ? { settledAt } : {}),
  };
  if (terminalReason) {
    recordCurrentLaunchRetirement(cardId, {
      ...candidate,
      terminalReason,
      ...(retiredAt !== undefined ? { retiredAt } : {}),
    });
    return;
  }
  recordCurrentLaunch(cardId, candidate);
}

function readEchoLedger(cardId: string): readonly PersistedEchoObservation[] {
  const cached = echoLedgers.get(cardId);
  if (cached) return cached;
  if (typeof window === "undefined") return EMPTY_ECHO_LEDGER;
  try {
    const raw = JSON.parse(sessionStorage.getItem(echoStorageKey(cardId)) ?? "[]") as unknown;
    const restored = Array.isArray(raw)
      ? raw.filter(isPersistedEcho).slice(-ECHO_LEDGER_LIMIT)
      : EMPTY_ECHO_LEDGER;
    echoLedgers.set(cardId, restored);
    return restored;
  } catch {
    echoLedgers.set(cardId, EMPTY_ECHO_LEDGER);
    return EMPTY_ECHO_LEDGER;
  }
}

function persistEchoLedger(cardId: string, ledger: readonly PersistedEchoObservation[]): void {
  echoLedgers.set(cardId, ledger);
  try {
    if (ledger.length) sessionStorage.setItem(echoStorageKey(cardId), JSON.stringify(ledger));
    else sessionStorage.removeItem(echoStorageKey(cardId));
  } catch {
    /* quota / opaque origin: the in-memory ledger still protects this mount */
  }
}

function isOccurrenceTombstone(value: unknown): value is PersistedOccurrenceTombstone {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.id === "string"
    && typeof raw.key === "string"
    && typeof raw.at === "number"
    && (raw.echoBaseline === undefined || typeof raw.echoBaseline === "number")
    && (raw.echoBaselineIds === undefined
      || (Array.isArray(raw.echoBaselineIds) && raw.echoBaselineIds.every((id) => typeof id === "string")))
    && (raw.retiredEchoId === undefined || typeof raw.retiredEchoId === "string")
    && (raw.retiredAt === undefined || typeof raw.retiredAt === "number")
    && (raw.launchOwned === undefined || raw.launchOwned === true);
}

function readOccurrenceTombstones(cardId: string): readonly PersistedOccurrenceTombstone[] {
  const cached = occurrenceTombstones.get(cardId);
  if (cached) return cached;
  if (typeof window === "undefined") return EMPTY_OCCURRENCE_TOMBSTONES;
  try {
    const raw = JSON.parse(sessionStorage.getItem(occurrenceStorageKey(cardId)) ?? "[]") as unknown;
    const restored = Array.isArray(raw)
      ? boundOccurrenceTombstones(raw.filter(isOccurrenceTombstone))
      : EMPTY_OCCURRENCE_TOMBSTONES;
    occurrenceTombstones.set(cardId, restored);
    return restored;
  } catch {
    occurrenceTombstones.set(cardId, EMPTY_OCCURRENCE_TOMBSTONES);
    return EMPTY_OCCURRENCE_TOMBSTONES;
  }
}

function persistOccurrenceTombstones(
  cardId: string,
  tombstones: readonly PersistedOccurrenceTombstone[],
): void {
  const retained = boundOccurrenceTombstones(tombstones);
  occurrenceTombstones.set(cardId, retained);
  try {
    if (retained.length) {
      sessionStorage.setItem(occurrenceStorageKey(cardId), JSON.stringify(retained));
    } else {
      sessionStorage.removeItem(occurrenceStorageKey(cardId));
    }
  } catch {
    /* quota / opaque origin: the in-memory reservations still protect this mount */
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

function write(cardId: string, queue: readonly OutboxEntry[]): void {
  queues.set(cardId, queue);
  persist(cardId, queue);
  emit();
}

function mergeOccurrenceTombstones(
  current: readonly PersistedOccurrenceTombstone[],
  additions: readonly PersistedOccurrenceTombstone[],
): readonly PersistedOccurrenceTombstone[] {
  const merged = new Map(current.map((tombstone) => [tombstone.id, tombstone]));
  for (const addition of additions) {
    const existing = merged.get(addition.id);
    if (existing?.retiredEchoId && !addition.retiredEchoId) continue;
    merged.set(addition.id, addition);
  }
  return boundOccurrenceTombstones([...merged.values()]);
}

function occurrenceTombstone(entry: OutboxEntry): PersistedOccurrenceTombstone | null {
  if (
    entry.state !== "delivered"
    && entry.responseStartedAt === undefined
    && entry.adoptedAt === undefined
    && !entry.retiredEchoId
  ) return null;
  const key = echoKey(entry.echoText ?? entry.text);
  /* A submission with no words of its own — a send that was nothing but an
     attachment — still owns its record, because the record NAMES it. Only a
     row with neither a text to be recognised by nor a claimed record has
     nothing left to remember. */
  if (!key && !entry.retiredEchoId) return null;
  return {
    id: entry.id,
    key,
    at: entry.at,
    ...(entry.echoBaseline !== undefined ? { echoBaseline: entry.echoBaseline } : {}),
    ...(entry.echoBaselineIds?.length ? { echoBaselineIds: entry.echoBaselineIds } : {}),
    ...(entry.retiredEchoId ? { retiredEchoId: entry.retiredEchoId } : {}),
    ...(entry.retiredAt !== undefined ? { retiredAt: entry.retiredAt } : {}),
    ...(entry.launchOwned ? { launchOwned: true as const } : {}),
    ...(entry.deliveryUncertain ? { uncertain: true as const } : {}),
  };
}

/**
 * Whether an entry is still the operator's to see through (#1538). Anything
 * in flight (`queued`/`delivering`, including held and turn-boundary parking),
 * anything actionable (`failed`: local retry/cancel or original-operation
 * recovery/discard) and any possibly-dispatched submission whose fate is still
 * unknown is unresolved. It carries the only copy of the submission's
 * immutable payload, key and receipt evidence, so recent-history compaction
 * must never evict it. Everything else is disposable history: delivered rows,
 * rows retired by their transcript echo, rows whose turn already started or
 * was adopted live, and launch rows, which the spawn owns through the
 * current-launch record.
 */
export function outboxEntryUnresolved(entry: OutboxEntry): boolean {
  if (entry.launchOwned) return false;
  if (entry.retiredEchoId || entry.adoptedAt !== undefined || entry.responseStartedAt !== undefined) return false;
  /* An injection cannot be retried or discarded, so an unconfirmed or failed
     one is terminal: holding a slot for it would only ever block the next send. */
  if (entry.intent === "context") return (entry.state === "queued" || entry.state === "delivering") && !entry.deliveryUncertain;
  if (entry.state === "queued" || entry.state === "delivering") return true;
  /* A failed row is actionable (retry/cancel or original-operation recovery)
     unless its operation was explicitly discarded: that outcome is absorbing,
     the row keeps only a Remove control, and it is history like a delivered row. */
  if (entry.state === "failed") return !(entry.deliveryReceipt && receiptHasAbsorbingOutcome(entry.deliveryReceipt));
  return entry.deliveryUncertain === true;
}

/**
 * Bound a queue to {@link OUTBOX_LIMIT} by evicting the OLDEST settled entries
 * first, in queue order. Unresolved entries are never evicted, so a queue whose
 * unresolved population alone exceeds the limit is returned intact; only
 * {@link enqueueOutbox} adds operator submissions, and it refuses admission in
 * that state instead of compacting. Relative order of the kept entries is
 * preserved.
 */
export function compactOutboxQueue(
  queue: readonly OutboxEntry[],
): { kept: OutboxEntry[]; evicted: OutboxEntry[] } {
  let overflow = queue.length - OUTBOX_LIMIT;
  if (overflow <= 0) return { kept: [...queue], evicted: [] };
  const kept: OutboxEntry[] = [];
  const evicted: OutboxEntry[] = [];
  for (const entry of queue) {
    if (overflow > 0 && !outboxEntryUnresolved(entry)) {
      evicted.push(entry);
      overflow -= 1;
      continue;
    }
    kept.push(entry);
  }
  return { kept, evicted };
}

/**
 * Whether one more operator submission may enter the queue without evicting an
 * unresolved operation: there is a free slot, or a settled entry that
 * compaction can retire. False means every slot holds an unresolved operation;
 * the composer must refuse the submission BEFORE clearing the draft or its
 * attachments, and the operator frees a slot by resolving, retrying, recovering
 * or removing one of the existing entries.
 */
export function outboxCanAdmit(queue: readonly OutboxEntry[]): boolean {
  if (queue.length < OUTBOX_LIMIT) return true;
  return queue.some((entry) => !outboxEntryUnresolved(entry));
}

/** Compact recent queue/history while preserving older terminal occurrence owners
    and every unresolved operation. */
function writeBounded(cardId: string, queue: readonly OutboxEntry[]): void {
  const { kept, evicted } = compactOutboxQueue(queue);
  if (evicted.length) {
    for (const entry of evicted) recordCurrentLaunchEntry(cardId, entry);
    const additions = evicted
      .map(occurrenceTombstone)
      .filter((entry): entry is PersistedOccurrenceTombstone => entry !== null);
    if (additions.length) {
      persistOccurrenceTombstones(
        cardId,
        mergeOccurrenceTombstones(readOccurrenceTombstones(cardId), additions),
      );
    }
  }
  write(cardId, kept);
}

/** The queue for a conversation, hydrating from sessionStorage on first read. */
export function readOutbox(cardId: string): readonly OutboxEntry[] {
  const cached = queues.get(cardId);
  if (cached) return cached;
  if (typeof window === "undefined") return EMPTY;
  const restored = persistedQueue(cardId);
  queues.set(cardId, restored);
  return restored;
}

/**
 * Submit a draft into the queue. Returns the entry the dispatcher will send, or
 * `null` when the queue is at capacity with only unresolved operations
 * ({@link outboxCanAdmit}): admitting would evict one of them, so the
 * submission is refused and the queue is left untouched. Callers check
 * admission before discarding the draft; the `null` is the store's own fence
 * against a stale caller.
 */
export function enqueueOutbox(cardId: string, entry: Omit<OutboxEntry, "state">): OutboxEntry | null {
  const current = readOutbox(cardId).filter((item) => item.id !== entry.id);
  if (!outboxCanAdmit(current)) return null;
  const key = echoKey(entry.echoText ?? entry.text);
  const baselineIds = entry.echoBaselineIds
    ?? readEchoLedger(cardId).filter((echo) => echo.key === key).map((echo) => echo.id);
  const queued: OutboxEntry = {
    ...entry,
    echoBaseline: entry.echoBaseline ?? baselineIds.length,
    ...(baselineIds.length ? { echoBaselineIds: baselineIds } : {}),
    state: "queued",
  };
  writeBounded(cardId, [...current, queued]);
  return queued;
}

/**
 * The optimistic row of an injection into the thread's context (#1560).
 *
 * Written directly in `delivering`, never `queued`: the request leaves this
 * browser in the same tick, and the serial dispatcher only ever takes `queued`.
 * `null` when every slot holds an unresolved operation.
 */
export function enqueueContextOutbox(
  cardId: string,
  entry: Omit<OutboxEntry, "state" | "intent">,
): OutboxEntry | null {
  const current = readOutbox(cardId).filter((item) => item.id !== entry.id);
  if (!outboxCanAdmit(current)) return null;
  const key = echoKey(entry.echoText ?? entry.text);
  const baselineIds = entry.echoBaselineIds
    ?? readEchoLedger(cardId).filter((echo) => echo.key === key).map((echo) => echo.id);
  const row: OutboxEntry = {
    ...entry,
    echoBaseline: entry.echoBaseline ?? baselineIds.length,
    ...(baselineIds.length ? { echoBaselineIds: baselineIds } : {}),
    state: "delivering",
    intent: "context",
  };
  writeBounded(cardId, [...current, row]);
  return row;
}

/** Remove an injection's row without an occurrence tombstone: the request was
    refused before anything durable existed, so no row may claim it was sent. */
export function withdrawContextOutbox(cardId: string, id: string): void {
  const queue = readOutbox(cardId);
  const next = queue.filter((entry) => entry.id !== id || entry.intent !== "context");
  if (next.length !== queue.length) write(cardId, next);
}

/** Take a PROVEN-failed injection's row away so its words can go back to the
    draft. Sending them again mints a new key, which is a fresh injection. */
export function editContextOutbox(cardId: string, id: string): OutboxEntry | null {
  const queue = readOutbox(cardId);
  const entry = queue.find((item) => item.id === id);
  if (!entry || entry.intent !== "context" || entry.state !== "failed" || entry.deliveryUncertain) return null;
  write(cardId, queue.filter((item) => item.id !== id));
  return entry;
}

/**
 * Seed the initial launch prompt as the conversation's first optimistic user
 * bubble (round-1 P1#2). Idempotent: a re-render or reload-replay that seeds the
 * same launch id updates that row with authoritative echo, owner, and receipt
 * state while preserving stronger delivery/response evidence. The entry is
 * `launchOwned` — delivered by the spawn, so it is never dispatched and never
 * blocks the operator's follow-up messages.
 */
export function seedLaunchOutbox(
  cardId: string,
  entry: {
    id: string;
    text: string;
    images: number;
    at: number;
    echoText?: string;
    owner?: OutboxOwner;
    state?: Extract<OutboxState, "delivering" | "delivered" | "failed">;
    settledAt?: number;
    error?: string;
  },
): void {
  const currentLaunch = readCurrentLaunch(cardId);
  if (currentLaunch?.id === entry.id) {
    const terminalReason = terminalReasonForLaunch(currentLaunch, Date.now());
    if (terminalReason && !currentLaunch.terminalReason) {
      recordCurrentLaunchRetirement(cardId, {
        ...currentLaunch,
        terminalReason,
        retiredAt: (currentLaunch.settledAt ?? currentLaunch.at) + OUTBOX_DELIVERED_TTL_MS,
      });
    }
    if (currentLaunch.retiredEchoId || terminalReason) return;
  }
  const queue = readOutbox(cardId);
  const existing = queue.find((item) => item.id === entry.id);
  if (existing) {
    const projectedState = entry.state ?? "delivering";
    const nextState = reconciledLaunchState(existing.state, projectedState);
    const updated: OutboxEntry = {
      ...existing,
      ...(entry.echoText && entry.echoText !== existing.echoText ? { echoText: entry.echoText } : {}),
      ...(entry.owner && !sameOutboxOwner(existing.owner, entry.owner) ? { owner: entry.owner } : {}),
      ...(nextState !== existing.state ? { state: nextState } : {}),
      ...(nextState === "delivered" && existing.settledAt === undefined
        ? { settledAt: entry.settledAt ?? entry.at }
        : {}),
      ...(nextState === "failed" && entry.error && entry.error !== existing.error ? { error: entry.error } : {}),
    };
    const changed = updated.echoText !== existing.echoText
      || updated.owner !== existing.owner
      || updated.state !== existing.state
      || updated.settledAt !== existing.settledAt
      || updated.error !== existing.error;
    if (changed) write(cardId, queue.map((item) => (item.id === entry.id ? updated : item)));
    recordCurrentLaunchEntry(cardId, updated);
    if (updated.retiredEchoId) {
      recordCurrentLaunchRetirement(cardId, {
        id: entry.id,
        at: entry.at,
        retiredEchoId: updated.retiredEchoId,
        ...(updated.retiredAt !== undefined ? { retiredAt: updated.retiredAt } : {}),
      });
    }
    /* The browser seeds before the server knows canonical ownership, echo text,
       or terminal receipt state. The projection upgrades that same row in one
       join, so an ownerless stale copy cannot survive and a settled launch can
       never be repainted as delivering. */
    if (updated.echoText !== existing.echoText) {
      reconcileEchoRetirements(cardId, readEchoLedger(cardId));
    }
    return;
  }
  /* An adopted live fact can carry only `echoText`: its display fields have
     already retired because the transcript owns the visible row. Such a fact
     may reconcile an existing raw 202 seed and must never create an empty row. */
  if (!entry.text.trim() && !entry.images) return;
  /* Recurring LogFeed projections can outlive the recent queue entry. Durable
     retirement under this submission id keeps the compacted launch terminal
     across refresh and identity adoption. */
  const terminalTombstone = readOccurrenceTombstones(cardId).find(
    (tombstone) => tombstone.id === entry.id && tombstone.retiredEchoId,
  );
  if (terminalTombstone?.retiredEchoId) {
    recordCurrentLaunch(cardId, {
      id: entry.id,
      at: terminalTombstone.at,
      retiredEchoId: terminalTombstone.retiredEchoId,
      retiredAt: terminalTombstone.retiredAt,
    });
    return;
  }
  const projectedState = entry.state ?? "delivering";
  /* A delivered launch compacted out of the recent queue keeps its settlement
     only in the current-launch slot. A reseed inside the TTL window restores
     that delivered state so the bubble stays visibly delivered and still
     retires at the TTL — never a fresh `delivering` entry that no echo or TTL
     could ever retire. */
  const settledAt = currentLaunch?.id === entry.id
    ? currentLaunch.settledAt ?? entry.settledAt
    : entry.settledAt;
  const state: OutboxEntry["state"] = settledAt !== undefined ? "delivered" : projectedState;
  recordCurrentLaunch(cardId, {
    id: entry.id,
    at: entry.at,
    ...(state === "delivered" ? { settledAt: settledAt ?? entry.at } : {}),
  });
  const seeded: OutboxEntry = {
    ...entry,
    state,
    ...(state === "delivered" ? { settledAt: settledAt ?? entry.at } : {}),
    launchOwned: true,
  };
  writeBounded(cardId, [...queue, seeded]);
  /* A refreshed surface can see the canonical transcript row before the launch
     projection effect seeds its optimistic bubble. Reconcile the persisted row
     immediately so retirement becomes durable during that same mount. */
  reconcileEchoRetirements(cardId, readEchoLedger(cardId));
}

export function updateOutbox(cardId: string, id: string, patch: Partial<Omit<OutboxEntry, "id">>): void {
  const queue = readOutbox(cardId);
  if (!queue.some((entry) => entry.id === id)) return;
  const next = queue.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
  const updated = next.find((entry) => entry.id === id);
  if (updated) recordCurrentLaunchEntry(cardId, updated);
  write(cardId, next);
}

/** Settle one submission when the assistant starts its matching runtime turn.
    The entry remains in recent history while its optimistic bubble retires. */
export function markOutboxResponded(cardId: string, id: string, at: number): void {
  const queue = readOutbox(cardId);
  const entry = queue.find((item) => item.id === id);
  if (!entry || entry.responseStartedAt !== undefined) return;
  const next = queue.map((item) => (item.id === id ? {
    ...item,
    state: "delivered" as const,
    settledAt: item.settledAt ?? at,
    responseStartedAt: at,
  } : item));
  const updated = next.find((item) => item.id === id);
  if (updated) recordCurrentLaunchEntry(cardId, updated, at);
  write(cardId, next);
}

/**
 * Settle a launch-owned bubble from the server-projected delivery receipt
 * (issue #648). A structured / MCP spawn delivers its first message through the
 * runtime, and the agent journals that user record with SDK / agent provenance —
 * so the transcript renders it as a system row, never a `user` echo, and the
 * echo-text retirement path can never fire. The delivered receipt is the
 * independent proof the prompt reached the agent: it settles the bubble to
 * `delivered` with the receipt time as `settledAt`, so it renders delivered and
 * retires on the delivered TTL exactly like a composer-delivered bubble, whether
 * or not any echo ever matches.
 *
 * Idempotent and monotonic. The settlement is also recorded into the durable
 * current-launch slot, so a compaction reseed inside the TTL restores the
 * `delivered` state (issue #644) and the slot still retires at the delivered TTL
 * even after the recent entry is evicted. A launch already responded, retired,
 * or settled keeps its earlier settlement; a newer launch owning the slot is
 * left untouched.
 */
export function settleLaunchOutboxDelivered(
  cardId: string,
  launch: { id: string; at: number; settledAt: number; owner?: OutboxOwner },
): void {
  const current = readCurrentLaunch(cardId);
  if (current && current.id !== launch.id) return;
  /* Fold the receipt settlement into the durable slot first: this is the only
     carrier once the recent entry is compacted out, and it is what a within-TTL
     reseed reads to restore `delivered` rather than a fresh `delivering` entry. */
  recordCurrentLaunch(cardId, {
    id: launch.id,
    at: current?.at ?? launch.at,
    settledAt: launch.settledAt,
  });
  const queue = readOutbox(cardId);
  const existing = queue.find((item) => item.id === launch.id);
  if (!existing || !existing.launchOwned) return;
  const owned = launch.owner && !sameOutboxOwner(existing.owner, launch.owner)
    ? { ...existing, owner: launch.owner }
    : existing;
  if (
    owned.retiredEchoId
    || owned.responseStartedAt !== undefined
    || owned.state === "delivered"
  ) {
    if (owned !== existing) write(cardId, queue.map((item) => (item.id === launch.id ? owned : item)));
    recordCurrentLaunchEntry(cardId, owned);
    return;
  }
  const next = queue.map((item) => (item.id === launch.id
    ? {
        ...owned,
        state: "delivered" as const,
        settledAt: owned.settledAt ?? launch.settledAt,
        error: undefined,
      }
    : item));
  const updated = next.find((item) => item.id === launch.id);
  if (updated) recordCurrentLaunchEntry(cardId, updated);
  write(cardId, next);
}

/** Settle a launch that died before its first message could start. This covers
    pathless promote-race failures as well as a terminalized attempts-zero held
    delivery. Delivered/response evidence remains monotonic and wins. */
export function settleLaunchOutboxFailed(
  cardId: string,
  launch: { id: string; at: number; error?: string; owner?: OutboxOwner },
): void {
  const current = readCurrentLaunch(cardId);
  if (current && current.id !== launch.id) return;
  recordCurrentLaunch(cardId, { id: launch.id, at: current?.at ?? launch.at });
  const queue = readOutbox(cardId);
  const existing = queue.find((item) => item.id === launch.id);
  if (!existing || !existing.launchOwned) return;
  const owned = launch.owner && !sameOutboxOwner(existing.owner, launch.owner)
    ? { ...existing, owner: launch.owner }
    : existing;
  if (owned.retiredEchoId || owned.responseStartedAt !== undefined || owned.state === "delivered") {
    if (owned !== existing) write(cardId, queue.map((item) => (item.id === launch.id ? owned : item)));
    recordCurrentLaunchEntry(cardId, owned);
    return;
  }
  const updated: OutboxEntry = {
    ...owned,
    state: "failed",
    ...(launch.error ? { error: launch.error } : {}),
  };
  recordCurrentLaunchEntry(cardId, updated);
  write(cardId, queue.map((item) => (item.id === launch.id ? updated : item)));
}

/** Retire the optimistic launch bubble when its live transcript is adopted.
    Adoption is the causal hand-off from the starting window to the materialized
    conversation, including image-only launches whose transcript has no text
    echo. The terminal row stays in recent history to reserve any later matching
    scaffold echo ahead of younger identical submissions. */
export function retireLaunchOutboxOnAdoption(
  cardId: string,
  launch: { id: string; adoptedAt: number; owner: OutboxOwner },
): void {
  const current = readCurrentLaunch(cardId);
  if (current && current.id !== launch.id) return;
  const queue = readOutbox(cardId);
  const existing = queue.find((item) => item.id === launch.id);
  const at = current?.at ?? existing?.at ?? launch.adoptedAt;
  if (!current?.retiredEchoId && !current?.terminalReason) {
    recordCurrentLaunchRetirement(cardId, {
      id: launch.id,
      at,
      terminalReason: "live-adopted",
      retiredAt: launch.adoptedAt,
    });
  }
  if (!existing || !existing.launchOwned) return;
  const adopted: OutboxEntry = {
    ...existing,
    owner: launch.owner,
    adoptedAt: existing.adoptedAt ?? launch.adoptedAt,
  };
  write(cardId, queue.map((item) => (item.id === launch.id ? adopted : item)));
}

/**
 * Retire a launch-owned bubble against the transcript the launch CREATED
 * (issue #1793), on the same evidence the server used to retire that launch's
 * facts.
 *
 * The bubble's delivery state has exactly one carrier: the transient launch
 * facts the projection rides on the live row. Those facts retire the moment the
 * launch has succeeded and its row carries an assistant turn (issue #1138), and
 * a single poll can cross the whole distance — no transcript, then a transcript
 * that has already answered. A bubble seeded before that poll then never sees
 * its own receipt again: nothing settles it, nothing adopts it, and it reads
 * "Delivering" under a finished turn until some later poll happens to carry the
 * facts once more.
 *
 * The pane itself proves what the facts would have said. A transcript that
 * BEGAN at or after this launch's admission is the transcript this launch
 * created, so its first user record IS this launch's message — matched by the
 * launch's own conversation and generation, with no text to compare. An
 * assistant turn at or after the same admission proves the agent has answered
 * since, so the message is in. Both together, and only then, the bubble is
 * history and retires through the ordinary adoption path.
 *
 * Neither half alone would do. A launch reseeded into a conversation that
 * already had a transcript (board task 226e7bb5 / issue #641) is exactly the
 * opposite case — its message may still be queued behind a running turn — and
 * it is fenced out here by the transcript predating the admission. A launch
 * that FAILED keeps its own word too: its error and its retry are the point of
 * the row, and no transcript reading may take them away.
 */
export function retireLaunchOutboxOnTranscriptTurn(
  cardId: string,
  evidence: { owner: OutboxOwner; startedAt: number; assistantTurnAt: number },
): void {
  if (!Number.isFinite(evidence.startedAt) || !Number.isFinite(evidence.assistantTurnAt)) return;
  const launch = readOutbox(cardId).find((entry) => entry.launchOwned
    && entry.state !== "failed"
    && entry.adoptedAt === undefined
    && entry.retiredEchoId === undefined
    && entry.responseStartedAt === undefined
    && sameOutboxOwner(entry.owner, evidence.owner)
    && entry.at <= evidence.startedAt
    && entry.at <= evidence.assistantTurnAt);
  if (!launch) return;
  retireLaunchOutboxOnAdoption(cardId, {
    id: launch.id,
    adoptedAt: evidence.assistantTurnAt,
    owner: evidence.owner,
  });
}

/**
 * Level-triggered release of switch-held submissions (P1: held messages never
 * released after the switch completed). Whenever the card's account state no
 * longer holds deliveries — the migration annotation vanished, or its target
 * already IS the active account — every entry still parked as held returns to
 * `queued` under its ORIGINAL id, which is its idempotency key, so the serial
 * dispatcher replays it: the server dedupes a message that WAS delivered to
 * the successor and delivers one that never was. Entries with delivery proof
 * of their own (a transcript echo, a started response) are left to their
 * normal retirement, and the requeued entry keeps its cancel affordance.
 * `except` lets the caller damp the level to one replay per hold transition,
 * so a fence that outlives the annotation cannot start a replay loop.
 * Returns the ids it requeued.
 */
export function releaseHeldOutbox(cardId: string, except?: ReadonlySet<string>): string[] {
  const queue = readOutbox(cardId);
  const released: string[] = [];
  const next = queue.map((entry) => {
    if (entry.intent === "context" || entry.deliveryUncertain || !entry.heldForSwitch || entry.state !== "delivering") return entry;
    if (entry.retiredEchoId || entry.responseStartedAt !== undefined) return entry;
    if (except?.has(entry.id)) return entry;
    released.push(entry.id);
    const requeued: OutboxEntry = { ...entry, state: "queued" };
    delete requeued.heldForSwitch;
    return requeued;
  });
  if (released.length) write(cardId, next);
  return released;
}

/** Remove an entry outright — the operator cancelled a message that never left. */
export function cancelOutbox(cardId: string, id: string): void {
  const queue = readOutbox(cardId);
  const next = queue.filter((entry) => entry.id !== id || entry.deliveryUncertain);
  if (next.length !== queue.length) write(cardId, next);
}

/**
 * Hand a PROVEN-unsent submission's words back to the composer and drop its row.
 *
 * The one rule that governs this (round-3 P1, superseding #1593's escape
 * hatch): a delivery whose outcome nobody established is never dropped from
 * here. Removing such a row looks like tidying and is not — the row IS the
 * record of key K, and once it is gone the composer mints K2 for the same
 * words, so a message the server may already hold is admitted a second time. An
 * independent probe reproduced exactly that: two admitted operations, one text,
 * zero lookups of the original key. So `deliveryUncertain` is refused outright,
 * whether or not an operation id was ever minted; those rows keep their whole
 * payload under K and settle by ASKING (see the row's Check status).
 *
 * What is left is what the word "parked" always should have meant: a settled
 * failure the server proved it did not execute. Its attachment bytes are gone
 * (`needsReattach`), or nothing was ever admitted, or the receipt itself says
 * the replay is `safe`. There the message is provably not in the journal, so
 * its text can go back to the field and the row can go.
 */
export function clearParkedOutbox(cardId: string, id: string): OutboxEntry | null {
  const queue = readOutbox(cardId);
  const entry = queue.find((item) => item.id === id);
  if (!entry || entry.deliveryUncertain || entry.state !== "failed") return null;
  const provenUnsent = Boolean(entry.needsReattach)
    || (!entry.operationId && !entry.deliveryReceipt)
    || entry.deliveryReceipt?.resend === "safe";
  if (!provenUnsent) return null;
  write(cardId, queue.filter((item) => item.id !== id));
  return entry;
}

/**
 * Retry a failed submission (round-1 P1#4). The entry returns to `queued` under
 * its ORIGINAL id — which is its idempotency key — so the serial dispatcher
 * re-sends it with the same key: an idempotent replay, never a second distinct
 * message. An entry whose payload cannot be replayed (`needsReattach` — its
 * images were memory-only) is left for the operator to re-attach instead.
 */
export function retryOutbox(cardId: string, id: string): void {
  const queue = readOutbox(cardId);
  const entry = queue.find((item) => item.id === id);
  if (!entry || entry.intent === "context" || entry.deliveryUncertain || entry.deliveryReceipt?.reason === "delivery-discarded" || entry.state !== "failed" || entry.needsReattach || entry.originalOperationOnly) return;
  write(cardId, queue.map((item) => (item.id === id ? { ...item, state: "queued", error: undefined } : item)));
}

/**
 * Re-bind a queued submission's echo identity to the text the dispatcher will
 * actually deliver. The composer composes the wire payload at dispatch time —
 * a viewer-context prelude or a drained bridge turn can scaffold the operator's
 * draft — and the transcript echoes THAT text, not the raw draft the bubble
 * displays. Without the re-bind the echo can never match and the delivered
 * bubble lingers in the tail until the TTL. The submission watermark is
 * recomputed against the composed key: every current ledger occurrence of the
 * composed text predates this delivery, so only a LATER echo may retire it.
 */
export function rebindOutboxEchoText(cardId: string, id: string, echoText: string): void {
  const queue = readOutbox(cardId);
  const entry = queue.find((item) => item.id === id);
  if (!entry || entry.retiredEchoId) return;
  const key = echoKey(echoText);
  if (!key || echoKey(entry.echoText ?? entry.text) === key) return;
  const baselineIds = readEchoLedger(cardId)
    .filter((echo) => echo.key === key)
    .map((echo) => echo.id);
  write(cardId, queue.map((item) => {
    if (item.id !== id) return item;
    const rebound = { ...item, echoText, echoBaseline: baselineIds.length };
    if (baselineIds.length) rebound.echoBaselineIds = baselineIds;
    else delete rebound.echoBaselineIds;
    return rebound;
  }));
}

/** Move a whole queue onto a new conversation identity (provisional-id adoption,
    a materialized launch, a migration successor). Records already filed under
    the new identity win, so an adoption is idempotent. */
export function adoptOutbox(from: string, to: string): void {
  if (from === to) return;
  const sourceLaunch = readCurrentLaunch(from);
  if (sourceLaunch) {
    persistCurrentLaunch(to, selectCurrentLaunch(readCurrentLaunch(to), sourceLaunch));
    persistCurrentLaunch(from, null);
  }
  const sourceTombstones = readOccurrenceTombstones(from);
  if (sourceTombstones.length) {
    persistOccurrenceTombstones(
      to,
      mergeOccurrenceTombstones(readOccurrenceTombstones(to), sourceTombstones),
    );
    persistOccurrenceTombstones(from, EMPTY_OCCURRENCE_TOMBSTONES);
  }
  const sourceEchoes = readEchoLedger(from);
  if (sourceEchoes.length) {
    const targetEchoes = readEchoLedger(to);
    const merged = new Map(sourceEchoes.map((echo) => [echo.id, echo]));
    for (const echo of targetEchoes) {
      merged.delete(echo.id);
      merged.set(echo.id, echo);
    }
    persistEchoLedger(to, [...merged.values()].slice(-ECHO_LEDGER_LIMIT));
    persistEchoLedger(from, EMPTY_ECHO_LEDGER);
  }
  const source = readOutbox(from);
  if (source.length) {
    const target = readOutbox(to);
    const merged = new Map(target.map((entry) => [entry.id, entry]));
    for (const entry of source) {
      const existing = merged.get(entry.id);
      if (!existing) {
        merged.set(entry.id, entry);
        continue;
      }
      if (entry.retiredEchoId && !existing.retiredEchoId) {
        merged.set(entry.id, {
          ...existing,
          retiredEchoId: entry.retiredEchoId,
          retiredAt: entry.retiredAt,
        });
      }
    }
    writeBounded(
      to,
      [...merged.values()]
        .sort((left, right) => left.at - right.at),
    );
    write(from, EMPTY);
  }
  reconcileEchoRetirements(to, readEchoLedger(to));
}

/** The trimmed text of a bubble, used to match its transcript echo. */
function echoKey(text: string): string {
  return text.trim();
}

/**
 * Collision-free durable identity for one row inside one transcript generation.
 *
 * Exported because the feed needs to read the binding back: an entry retired by
 * an echo records THAT anchor in {@link OutboxEntry.retiredEchoId}, and the row
 * the transcript paints has to recognise itself in it to keep the submitted
 * row's key — which is what stops the message's node being replaced when its
 * own record arrives (send-latency slice 3).
 */
export function transcriptEchoObservationId(observation: TranscriptEchoObservation): string {
  return echoObservationId(observation);
}

function echoObservationId(observation: TranscriptEchoObservation): string {
  const anchor = observation.id.trim();
  if (!anchor) return "";
  return observation.generation
    ? JSON.stringify([observation.generation, anchor])
    : anchor;
}

/** Occurrence counts of the trimmed user-message texts in a rendered transcript,
    keyed by {@link echoKey}. Causal retirement needs the counts: two identical
    user messages are two echoes that retire two bubbles. */
export type TranscriptEchoCounts = ReadonlyMap<string, number>;

/**
 * Per-conversation snapshot of the transcript's user-echo counts, published by
 * the feed (LogFeed) and read by the composer at submit time so a new entry can
 * record how many identical echoes already existed — its {@link
 * OutboxEntry.echoBaseline} watermark (round-2 finding 2). Module state keyed on
 * the same stable conversation identity as the queue itself.
 */
const echoSnapshots = new Map<string, TranscriptEchoCounts>();
const echoListeners = new Set<() => void>();
const EMPTY_ECHO_COUNTS: TranscriptEchoCounts = new Map();

function countsFromLedger(ledger: readonly PersistedEchoObservation[]): TranscriptEchoCounts {
  const counts = new Map<string, number>();
  for (const echo of ledger) {
    if (!echo.key) continue;
    counts.set(echo.key, (counts.get(echo.key) ?? 0) + 1);
  }
  return counts;
}

function sameCounts(left: TranscriptEchoCounts | undefined, right: TranscriptEchoCounts): boolean {
  if (!left || left.size !== right.size) return false;
  for (const [key, count] of right) if (left.get(key) !== count) return false;
  return true;
}

interface EchoOwner {
  id: string;
  at: number;
  key: string;
  echoBaseline?: number;
  echoBaselineIds?: string[];
  retiredEchoId?: string;
  launchOwned?: true;
  /**
   * This browser can name the delivery behind the submission — it was
   * admitted and handed back an operation (#1950 round 3). Such a submission
   * already HAS an identity, and a record is its own only when it names that
   * identity: no count or occurrence of its words can take it.
   */
  identified?: true;
  /** Targeted input that no receipt for its key and turn has confirmed: it
      joins its transcript record for display, and that record retires nothing. */
  awaitsReceipt?: true;
  /**
   * Nobody could establish what happened to this submission. It may claim a
   * record the delivery path NAMES as its own, and nothing else: an outcome
   * that is unknown is not made known by another message happening to carry
   * the same words (round-2 P1). Its own receipt settles it elsewhere; here
   * it simply waits.
   */
  uncertain?: true;
}

/** Everything in this conversation that can own a transcript echo, oldest
    first: the live queue plus the terminal occurrence tombstones of rows that
    already aged out of it. One walk, so the retirement writer and the feed's
    own row binding can never disagree about which echo belongs to whom. */
function echoOwners(cardId: string): { owners: EchoOwner[]; queue: readonly OutboxEntry[]; tombstones: readonly PersistedOccurrenceTombstone[] } {
  const queue = readOutbox(cardId);
  const tombstones = readOccurrenceTombstones(cardId);
  const representations: EchoOwner[] = [
    ...tombstones.map((entry) => ({
      id: entry.id,
      at: entry.at,
      key: entry.key,
      echoBaseline: entry.echoBaseline,
      echoBaselineIds: entry.echoBaselineIds,
      retiredEchoId: entry.retiredEchoId,
      launchOwned: entry.launchOwned,
      uncertain: entry.uncertain,
    })),
    /* Every live submission owns echoes, INCLUDING one whose acknowledgement
       was lost. Excluding those was how a message with an unknown outcome got
       a second visible copy of itself: the transcript's own record of it could
       not be bound to the row the operator already had, so the feed mounted
       the canonical row beside the spinning one (round-4 P1).

       Nothing about identity is relaxed to do it. An echo is claimed by the
       submission watermark, one echo per owner, in submission order, so two
       submissions of the same text still own two different records and
       identical text alone never merges them. */
    ...queue.map((entry) => ({
      id: entry.id,
      at: entry.at,
      key: echoKey(entry.echoText ?? entry.text),
      echoBaseline: entry.echoBaseline,
      echoBaselineIds: entry.echoBaselineIds,
      retiredEchoId: entry.retiredEchoId,
      launchOwned: entry.launchOwned,
      ...(submissionNamesItsDelivery(entry) ? { identified: true as const } : {}),
      ...(awaitsTargetReceipt(entry) ? { awaitsReceipt: true as const } : {}),
      ...(entry.deliveryUncertain ? { uncertain: true as const } : {}),
    })),
  ];
  // Compaction and a recurring launch seed can leave two representations of
  // one submission. Preserve the original occurrence watermark and propagate
  // its claim to both; another submission with identical text remains separate.
  const byId = new Map<string, EchoOwner>();
  for (const entry of representations) {
    const original = byId.get(entry.id);
    byId.set(entry.id, original ? {
      ...original,
      key: entry.key,
      retiredEchoId: original.retiredEchoId ?? entry.retiredEchoId,
      identified: original.identified || entry.identified,
      awaitsReceipt: original.awaitsReceipt || entry.awaitsReceipt,
      uncertain: original.uncertain || entry.uncertain,
    } : entry);
  }
  const owners = [...byId.values()].sort((left, right) => left.at - right.at);
  return { owners, queue, tombstones };
}

/**
 * Which submitted message each transcript echo belongs to (send-latency slice
 * 3): the observation's durable id mapped to the outbox entry id — the
 * message's own idempotency key.
 *
 * The feed keys the operator's row on that key, so the row the composer
 * created at submit and the row the transcript's own record paints are ONE
 * keyed row and React never replaces the node. It has to be computable in the
 * same render the echo first appears in, which is why it takes the feed's live
 * observations rather than the persisted ledger: `publishTranscriptEchoes`
 * writes `retiredEchoId` from an effect, one frame too late to key a render.
 *
 * Same claim rule as retirement — baseline watermark, one echo per owner, in
 * submission order — so identical text never merges two submissions and an
 * echo that predates a submission never binds it.
 */
export function transcriptEchoBindings(
  cardId: string,
  observations: readonly TranscriptEchoObservation[],
): ReadonlyMap<string, string> {
  const { owners } = echoOwners(cardId);
  const bindings = new Map<string, string>();
  if (!owners.length) return bindings;
  const ledger = observations.flatMap((observation) => persistedEcho(observation) ?? []);
  const claimed = new Set(owners.flatMap((owner) => owner.retiredEchoId ? [owner.retiredEchoId] : []));
  for (const owner of owners) {
    /* Tombstones bind too. An entry that aged out of the bounded queue leaves
       one behind carrying its id and its claimed echo, so the row the operator
       submitted keeps its key — and its node — long after the queue itself has
       forgotten the submission. */
    if (owner.retiredEchoId) {
      bindings.set(owner.retiredEchoId, owner.id);
      continue;
    }
    const echo = claimEcho(owner, ledger, claimed);
    if (!echo) continue;
    claimed.add(echo.id);
    bindings.set(echo.id, owner.id);
  }
  return bindings;
}

/**
 * The record this owner may claim.
 *
 * Identity first, and identity alone where there is any (#1950 round 2). The
 * delivery path records WHICH submission it wrote — the client message id it
 * was admitted under, which is this owner's own id — and the feed carries that
 * onto the observation. So:
 *
 *  - a record that names a submission belongs to THAT submission and to no
 *    other. It is never handed to a row because their words agree, which is
 *    what let an unrelated arrival settle somebody else's send, and it binds
 *    a record whose words do NOT agree — the document whose delivered text
 *    carries the inbox paths the row never showed, the send that is nothing
 *    but a picture and has no words at all;
 *  - a record that names nothing keeps the occurrence rule it always had: the
 *    oldest unclaimed record of this owner's text past its own watermark…
 *  - …but only for an owner that has no identity to be named by. A submission
 *    this browser can name the delivery of is taken by a record that names
 *    it, by its turn, or by its native item, and never by its words (#1950
 *    round 3): the words are the one thing a second send of the same message
 *    shares with it. Nor does an owner whose outcome was never established
 *    settle on text: an unknown fate is not resolved by a message that
 *    happens to repeat its words, and its own receipt is the other way out;
 *  - a record that carries an identity nobody here has resolved is somebody's
 *    delivery, so text never claims it for anybody.
 */
function claimEcho(
  owner: EchoOwner,
  ledger: readonly PersistedEchoObservation[],
  claimed: ReadonlySet<string>,
): PersistedEchoObservation | undefined {
  const named = ledger.find((echo) => echo.submissionId === owner.id && !claimed.has(echo.id));
  if (named) return named;
  if (owner.uncertain || owner.identified || !owner.key) return undefined;
  const baseline = new Set(owner.echoBaselineIds ?? []);
  let remainingBaseline = baseline.size ? 0 : (owner.echoBaseline ?? 0);
  return ledger.find((echo) => {
    /* A record that names a DIFFERENT submission is that submission's, even
       while the queue has not reached it yet — the out-of-order case, where
       the second send's record lands first and the first send must not eat
       it. A record that names nothing names nothing. */
    if (echo.submissionId) return false;
    /* A record with an identity nobody resolved is somebody's delivery. The
       one owner allowed to read it by its words is the launch prompt: the
       spawn delivers it, not the composer, so no composer submission maps its
       token, and it is the conversation's first message — there is nobody
       earlier whose record it could be. */
    if (echo.unresolvedSubmission && !owner.launchOwned) return false;
    if (echo.key !== owner.key || baseline.has(echo.id)) return false;
    if (remainingBaseline > 0) {
      remainingBaseline -= 1;
      return false;
    }
    return !claimed.has(echo.id);
  });
}

function reconcileEchoRetirements(
  cardId: string,
  ledger: readonly PersistedEchoObservation[],
): void {
  const { owners, queue, tombstones } = echoOwners(cardId);
  if (!queue.length && !tombstones.length) return;
  const claimed = new Set(owners.flatMap((owner) => owner.retiredEchoId ? [owner.retiredEchoId] : []));
  const retirements = new Map<string, { echoId: string; retiredAt: number }>();
  for (const entry of owners) {
    if (entry.retiredEchoId) {
      retirements.set(entry.id, { echoId: entry.retiredEchoId, retiredAt: Date.now() });
      continue;
    }
    /* The record may be joined to the row for display, but a targeted
       submission is retired only through its own receipt. */
    if (entry.awaitsReceipt) continue;
    const owner = claimEcho(entry, ledger, claimed);
    if (!owner) continue;
    claimed.add(owner.id);
    retirements.set(entry.id, {
      echoId: owner.id,
      retiredAt: Date.now(),
    });
  }

  let tombstonesChanged = false;
  const nextTombstones = tombstones.map((entry) => {
    const retirement = retirements.get(entry.id);
    if (!retirement || entry.retiredEchoId === retirement.echoId) return entry;
    tombstonesChanged = true;
    return {
      ...entry,
      retiredEchoId: retirement.echoId,
      retiredAt: retirement.retiredAt,
    };
  });
  if (tombstonesChanged) persistOccurrenceTombstones(cardId, nextTombstones);

  const reservedByKey = new Map<string, { at: number; echoId: string }[]>();
  /* A newly consumed active owner can age out of an already-full completed tier
     in this same turn. Its claimed echo still advances every live successor
     before that completed history is discarded. */
  for (const tombstone of nextTombstones) {
    if (!tombstone.retiredEchoId) continue;
    const reservations = reservedByKey.get(tombstone.key) ?? [];
    reservations.push({ at: tombstone.at, echoId: tombstone.retiredEchoId });
    reservedByKey.set(tombstone.key, reservations);
  }

  let queueChanged = false;
  const nextQueue = queue.map((entry) => {
    const retirement = retirements.get(entry.id);
    if (retirement && entry.retiredEchoId !== retirement.echoId) {
      queueChanged = true;
      return {
        ...entry,
        retiredEchoId: retirement.echoId,
        retiredAt: retirement.retiredAt,
      };
    }
    if (entry.retiredEchoId) return entry;
    const key = echoKey(entry.echoText ?? entry.text);
    const baselineIds = new Set(entry.echoBaselineIds ?? []);
    for (const reservation of reservedByKey.get(key) ?? []) {
      if (reservation.at <= entry.at) baselineIds.add(reservation.echoId);
    }
    if (baselineIds.size === (entry.echoBaselineIds?.length ?? 0)) return entry;
    queueChanged = true;
    return {
      ...entry,
      echoBaseline: Math.max(entry.echoBaseline ?? 0, baselineIds.size),
      echoBaselineIds: [...baselineIds],
    };
  });
  for (const entry of nextTombstones) {
    if (!entry.launchOwned || !entry.retiredEchoId) continue;
    recordCurrentLaunchRetirement(cardId, {
      id: entry.id,
      at: entry.at,
      retiredEchoId: entry.retiredEchoId,
      retiredAt: entry.retiredAt,
    });
  }
  for (const entry of nextQueue) {
    if (!entry.launchOwned || !entry.retiredEchoId) continue;
    recordCurrentLaunchRetirement(cardId, {
      id: entry.id,
      at: entry.at,
      retiredEchoId: entry.retiredEchoId,
      retiredAt: entry.retiredAt,
    });
  }
  if (queueChanged) write(cardId, nextQueue);
}

/**
 * Publish stable transcript user-row observations. The absolute row anchors
 * form a bounded durable occurrence ledger; matching entries persist the exact
 * anchor that retired them. The count-map overload keeps older callers and
 * fixtures compatible while production feeds publish anchor observations.
 */
export function publishTranscriptEchoes(
  cardId: string,
  observations: TranscriptEchoCounts | readonly TranscriptEchoObservation[],
): void {
  if (!Array.isArray(observations)) {
    const counts = observations as TranscriptEchoCounts;
    if (sameCounts(echoSnapshots.get(cardId), counts)) return;
    echoSnapshots.set(cardId, counts);
    for (const listener of echoListeners) listener();
    return;
  }

  const merged = new Map(readEchoLedger(cardId).map((echo) => [echo.id, echo]));
  for (const observation of observations) {
    const echo = persistedEcho(observation);
    if (echo) merged.set(echo.id, echo);
  }
  const ledger = [...merged.values()].slice(-ECHO_LEDGER_LIMIT);
  const previous = readEchoLedger(cardId);
  /* Identity is part of the record: one that was unresolved when first seen
     and is named now has changed, and the durable ledger must say so. */
  const ledgerChanged = previous.length !== ledger.length
    || previous.some((echo, index) => echo.id !== ledger[index]?.id
      || echo.key !== ledger[index]?.key
      || echo.submissionId !== ledger[index]?.submissionId
      || echo.unresolvedSubmission !== ledger[index]?.unresolvedSubmission);
  if (ledgerChanged) persistEchoLedger(cardId, ledger);
  const counts = countsFromLedger(ledger);
  const countsChanged = !sameCounts(echoSnapshots.get(cardId), counts);
  if (countsChanged) echoSnapshots.set(cardId, counts);
  reconcileEchoRetirements(cardId, ledger);
  if (countsChanged) for (const listener of echoListeners) listener();
}

/** How many transcript echoes of `text` the feed has published for a
    conversation — the submission watermark a new entry stamps onto itself. */
export function transcriptEchoCount(cardId: string, text: string): number {
  let counts = echoSnapshots.get(cardId);
  if (!counts) {
    counts = countsFromLedger(readEchoLedger(cardId));
    echoSnapshots.set(cardId, counts);
  }
  return counts.get(echoKey(text)) ?? 0;
}

/** Reactive transcript-echo snapshot for the composer. Delivery success can
    arrive after its user bubble was already written, so exact feed evidence
    retires the temporary receipt row immediately. */
export function useTranscriptEchoes(cardId: string): TranscriptEchoCounts {
  return useSyncExternalStore(
    (listener) => {
      echoListeners.add(listener);
      return () => echoListeners.delete(listener);
    },
    () => echoSnapshots.get(cardId) ?? EMPTY_ECHO_COUNTS,
    () => EMPTY_ECHO_COUNTS,
  );
}

/**
 * The entries that still render as optimistic bubbles (round-1 P1#4, round-2
 * finding 2). A bubble retires the moment ITS OWN echo lands in the transcript,
 * resolved causally through occurrence consumption of the echo counts.
 *
 * Each transcript echo of a text retires exactly ONE entry with that text,
 * oldest-first, and only echoes BEYOND an entry's submission watermark
 * (`echoBaseline` — the echoes that already existed when it was queued) can
 * retire it. So a pre-existing identical user message leaves a freshly queued
 * bubble (and its cancel affordance) visible; the entry's own later echo retires
 * it; and a second identical send waits for a second echo. An entry with no
 * watermark (legacy/reloaded) treats the baseline as 0, so it still retires once
 * its text is present — preserving reload retirement.
 *
 * A `delivered` bubble whose echo never arrives (a lost poll, a finished pane)
 * still retires at a hard TTL so nothing lingers forever.
 *
 * A `delivered` bubble also retires the moment the rendered transcript holds a
 * record NEWER than its delivery (`newestTranscriptAtMs` past `settledAt` plus
 * {@link OUTBOX_MTIME_GRACE_MS}). The window tail renders outbox bubbles after
 * every flushed transcript row, so a delivered bubble whose echo was missed —
 * a scaffolded payload, a tail window attached after the echo, a capped tail —
 * would otherwise pin the operator's message BELOW the agent's newer tool
 * calls and reply until the TTL. Delivery is already proven; once the
 * transcript grew past it the bubble must leave the tail. Pending and failed
 * entries are untouched: they carry state the transcript cannot show.
 *
 * `transcriptEchoCounts` maps each trimmed transcript user-text to its occurrence
 * count in the rendered transcript. It answers only for a submission with no
 * identity of its own (#1950 round 3): one this browser can name the delivery
 * of leaves on `bound` — the submissions {@link transcriptEchoBindings} gave a
 * record in this same render, the one binding the feed also adopts rows by —
 * or on its persisted retirement, its turn, or its settled receipt. Counting
 * words for it was how a second send's record hid the first send's row while
 * the first was still delivering.
 */
export function visibleOutbox(
  queue: readonly OutboxEntry[],
  transcriptEchoCounts: TranscriptEchoCounts,
  nowMs: number,
  paneOwner?: OutboxOwner | null,
  newestTranscriptAtMs?: number,
  bound?: ReadonlySet<string>,
): OutboxEntry[] {
  const consumed = new Map<string, number>();
  const visible: OutboxEntry[] = [];
  for (const entry of queue) {
    /* Production passes an exact canonical conversation+generation owner. A
       launch row with a foreign, legacy string, or missing owner fails closed;
       the server projection upgrades a legitimate ownerless optimistic seed on
       its own pane. Ordinary composer rows remain scoped by their queue. */
    if (paneOwner !== undefined && entry.launchOwned) {
      if (!paneOwner || !sameOutboxOwner(entry.owner, paneOwner)) continue;
    }
    /* A bubble retires on ITS canonical transcript echo — the delivered text,
       which for a role launch is the scaffold-plus-draft carried on `echoText`,
       not the raw draft it displays (issue #615). */
    const key = echoKey(entry.echoText ?? entry.text);
    if (entry.retiredEchoId || bound?.has(entry.id)) {
      const floor = Math.max(entry.echoBaseline ?? 0, consumed.get(key) ?? 0);
      consumed.set(key, floor + 1);
      continue;
    }
    /* An outcome nobody could establish keeps its row until something can
       establish it. Three things can, and a count of matching texts is not
       among them (#1950 round 2): a transcript record the delivery path NAMES
       as this submission's — which retires the row above, through
       `retiredEchoId` — the assistant output of the turn it created, or the
       server's own answer under its original key. Another message repeating
       its words establishes nothing, and reading it as proof was how a
       message whose fate was unknown went quietly confirmed while it was
       still marked uncertain, taking its Check status away with it.

       It consumes no occurrence either: the record it did not claim belongs
       to whichever submission did send it. */
    if (entry.deliveryUncertain && entry.responseStartedAt === undefined && entry.adoptedAt === undefined) {
      visible.push(entry);
      continue;
    }
    /* Echoes below this floor belong to messages submitted before this entry
       (its own baseline) or to earlier queued siblings that already consumed
       them — neither retires this bubble. A submission with an identity takes
       no part in the count, neither retiring on it nor consuming from it. */
    if (!submissionNamesItsDelivery(entry)) {
      const total = transcriptEchoCounts.get(key) ?? 0;
      const floor = Math.max(entry.echoBaseline ?? 0, consumed.get(key) ?? 0);
      if (total > floor) {
        consumed.set(key, floor + 1);
        continue;
      }
    }
    if (entry.adoptedAt !== undefined) continue;
    if (entry.responseStartedAt !== undefined) continue;
    if (entry.state === "delivered" && entry.receiptSettlement !== "unknown") {
      const settledAt = entry.receiptSettlement === "known" ? entry.settledAt : entry.settledAt ?? entry.at;
      if (settledAt !== undefined && Number.isFinite(settledAt)) {
        if (nowMs - settledAt >= OUTBOX_DELIVERED_TTL_MS) continue;
        if (
          newestTranscriptAtMs !== undefined
          && newestTranscriptAtMs >= settledAt + OUTBOX_MTIME_GRACE_MS
        ) continue;
      }
    }
    visible.push(entry);
  }
  return visible;
}

/** Submitted texts newest first, for empty-composer ArrowUp/ArrowDown recall:
    queued messages first (they have not been said yet), then what was sent.
    Consecutive duplicates collapse so repeated acknowledgements do not fill
    the history with the same string. */
export function outboxHistory(queue: readonly OutboxEntry[]): string[] {
  const pending = queue.filter((entry) => entry.state === "queued" || entry.state === "delivering");
  const settled = queue.filter((entry) => entry.state === "delivered" || entry.state === "failed");
  const ordered = [...pending, ...settled]
    .sort((left, right) => right.at - left.at)
    .map((entry) => entry.text)
    .filter((text) => text.trim().length > 0);
  return ordered.filter((text, index) => text !== ordered[index - 1]);
}

/** Serialize browser requests through admission. The journal orders admitted
    sends while the engine finishes its turn. Waiting for the final echo here
    would keep every following message out of that same turn boundary.
    Unknown outcomes remain protected from replay by their own row. */
function holdsLocalWireFence(entry: OutboxEntry): boolean {
  if (entry.state !== "delivering" || entry.launchOwned || entry.intent === "context" || entry.deliveryUncertain) return false;
  if (entry.heldForSwitch || entry.acceptedHeld) return true;
  const receipt = entry.deliveryReceipt;
  return !receipt || !receiptIsAdmitted(receipt.status);
}

export function nextDispatch(queue: readonly OutboxEntry[]): OutboxEntry | null {
  if (queue.some(holdsLocalWireFence)) return null;
  const first = queue.find(entry => entry.state === "queued" && entry.intent !== "context" && !entry.originalOperationOnly);
  return first && !first.preparing ? first : null;
}

/** Recheck the head when a dispatcher acts on a possibly stale render. */
export function claimOutboxDispatch(cardId: string, id: string): OutboxEntry | null {
  const queue = readOutbox(cardId);
  const entry = nextDispatch(queue);
  if (!entry || entry.id !== id) return null;
  /* The wire fence belongs to one attempt. A replay starts unfenced so that a
     refresh between this claim and the request still replays it. */
  const claimed: OutboxEntry = { ...entry, state: "delivering" };
  delete claimed.dispatchedAt;
  write(cardId, queue.map((candidate) => candidate.id === id ? claimed : candidate));
  return claimed;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React binding. Returns the stable array identity so an unchanged queue never
    re-renders the feed. */
export function useOutbox(cardId: string): readonly OutboxEntry[] {
  return useSyncExternalStore(
    subscribe,
    () => readOutbox(cardId),
    () => EMPTY,
  );
}

/** Test seam: drops in-memory state so each case starts from a clean queue. */
export function resetOutboxForTests(): void {
  queues.clear();
  unstoredQueues.clear();
  operationReads.clear();
  listeners.clear();
  echoSnapshots.clear();
  echoListeners.clear();
  echoLedgers.clear();
  occurrenceTombstones.clear();
  currentLaunches.clear();
}
