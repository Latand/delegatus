"use client";

import type { ComposerFilePayload } from "@/lib/filePolicy";

import type { MessageTextAttachment } from "@/lib/messageTextAttachment";

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import {
  deriveSessionState,
  emptyStore,
  hasBlockingAttention,
  openAttentions,
  sessionByArtifact,
  type ConnectionState,
  type OperationKind,
  type RuntimeAttention,
  type RuntimeReceipt,
  type RuntimeSession,
  type RuntimeStore,
  type SessionUiState,
} from "@/components/runtime/runtimeModel";

import type { AttachmentDeliveryOutcome } from "@/lib/attachmentRetention";
import type { Flow } from "@/lib/flows/types";
import type { SelectedContextRef } from "@/lib/selection/selectedContext";
import { INGRESS_BOUNDARIES, INGRESS_STOP_REASONS, type IngressBoundary, type IngressStopReason } from "@/lib/runtime/ingressStop";

import { awaitingReplies, type ReplyPolicy } from "@/lib/audio/fleetCues";

import { GLOBAL_RUNTIME_GATES, WITH_RUNTIME_ACTIVITY } from "./runtimeSubscriptions";
import { getRuntimeBus, isRuntimeUiEnabled, type RuntimeBus, type RuntimeBusState, type RuntimeSubscription } from "./runtimeBus";

const INERT: RuntimeBusState = {
  store: emptyStore(),
  connection: "offline",
  resyncedAt: null,
  lastEventAt: null,
  enabled: false,
  structuredHostsEnabled: false,
};
const EMPTY_RECEIPTS: RuntimeReceipt[] = [];

/**
 * Subscribe to the facts the selector reads. Snapshot and authority changes
 * invalidate every keyed reader, including readers without a current row.
 */
export function useRuntimeSelector<T>(
  selector: (state: RuntimeBusState) => T,
  inert: T,
  equal: (left: T, right: T) => boolean = Object.is,
  active = true,
  interest?: RuntimeSubscription,
): T {
  const enabled = isRuntimeUiEnabled();
  const bus: RuntimeBus | null = enabled && typeof window !== "undefined" ? getRuntimeBus() : null;
  const committed = useRef<{ bus: RuntimeBus | null; value: T } | null>(null);

  useEffect(() => {
    if (bus) bus.start();
  }, [bus]);

  const subscribe = useCallback(
    (listener: () => void) => (bus && active ? bus.subscribe(listener, interest) : () => {}),
    [bus, active, interest],
  );
  // A suspended render can select another conversation. The subscription still
  // on screen must keep its own selector until that render actually commits.
  const getSnapshot = useMemo(() => {
    let memo: { value: T } | undefined;
    return () => {
      if (!bus) return inert;
      const next = selector(bus.getState());
      const previous = memo ?? (committed.current?.bus === bus ? committed.current : null);
      const value = previous && equal(previous.value, next) ? previous.value : next;
      memo = { value };
      return value;
    };
  }, [bus, inert, selector, equal]);
  const value = useSyncExternalStore(subscribe, getSnapshot, () => inert);
  useEffect(() => { committed.current = { bus, value }; }, [bus, value]);
  return value;
}

/**
 * Subscribe React to the tab-wide runtime bus. Inert (and never connects) while
 * the landing-disabled flag is off, so mounting this in the tree is a no-op
 * until slice-one is switched on. Starts the singleton on first mount and
 * leaves it running for the tab (other consumers share it).
 */
export function useRuntimeBusState(active = true): RuntimeBusState {
  const enabled = isRuntimeUiEnabled();
  const bus: RuntimeBus | null = enabled && typeof window !== "undefined" ? getRuntimeBus() : null;

  useEffect(() => {
    if (bus) bus.start();
  }, [bus]);

  const subscribe = useCallback(
    (listener: () => void) => (bus && active ? bus.subscribe(listener, WITH_RUNTIME_ACTIVITY) : () => {}),
    [bus, active],
  );
  const getSnapshot = useCallback(() => (bus ? bus.getState() : INERT), [bus]);
  return useSyncExternalStore(subscribe, getSnapshot, () => INERT);
}

export interface RuntimeView {
  enabled: boolean;
  structuredHostsEnabled: boolean;
  connection: ConnectionState;
  resyncedAt: number | null;
  store: RuntimeStore;
}

export function useRuntime(): RuntimeView {
  const state = useRuntimeBusState();
  return {
    enabled: state.enabled,
    structuredHostsEnabled: state.structuredHostsEnabled,
    connection: state.connection,
    resyncedAt: state.resyncedAt,
    store: state.store,
  };
}

function useSessionSubscription(conversation: string | null | undefined, artifact?: string | null): RuntimeSubscription {
  return useMemo(() => ({ keys: { conversation, artifact } }), [conversation, artifact]);
}

export function useRuntimeEnabled(): boolean {
  return useRuntimeSelector((state) => state.enabled, false, Object.is, true, GLOBAL_RUNTIME_GATES);
}

export interface RuntimeSessionView {
  session: RuntimeSession;
  uiState: SessionUiState;
  attentions: RuntimeAttention[];
  receipts: RuntimeReceipt[];
  structuredControlsEnabled: boolean;
}

/** Build the derived view for a resolved session record. */
function sessionViewFor(
  store: RuntimeStore,
  session: RuntimeSession,
  structuredControlsEnabled: boolean,
): RuntimeSessionView {
  return {
    session,
    uiState: deriveSessionState(session, hasBlockingAttention(store, session)),
    attentions: openAttentions(store, session),
    receipts: session.recentReceipts,
    structuredControlsEnabled,
  };
}

function sameRuntimeSessionView(
  left: RuntimeSessionView | null,
  right: RuntimeSessionView | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.session !== right.session
    || left.structuredControlsEnabled !== right.structuredControlsEnabled
    || left.attentions.length !== right.attentions.length) return false;
  return left.attentions.every((attention, index) => attention === right.attentions[index]);
}

function runtimeSessionView(
  state: RuntimeBusState,
  conversationId: string | null | undefined,
  artifactPath: string | null,
): RuntimeSessionView | null {
  const session = sessionForConversation(state.store.sessions, conversationId, artifactPath);
  return session ? sessionViewFor(state.store, session, state.structuredHostsEnabled) : null;
}

/** Derived view for one hosted session, or null when the bus doesn't carry it. */
export function useRuntimeSession(conversationId: string | null): RuntimeSessionView | null {
  return useRuntimeSelector(
    (state) => runtimeSessionView(state, conversationId, null),
    null,
    sameRuntimeSessionView, true, useSessionSubscription(conversationId),
  );
}

/**
 * One fact read from a conversation's hosted session, for a reader that draws
 * nothing else of it. A streamed answer replaces the session record with every
 * piece of text; this reader renders only when `read` answers something new.
 */
export function useRuntimeSessionFact<T extends string | number | boolean | null>(
  conversationId: string | null,
  read: (view: RuntimeSessionView | null, runtimeEnabled: boolean) => T,
): T {
  return useRuntimeSelector(
    (state) => read(runtimeSessionView(state, conversationId, null), state.enabled),
    read(null, false), Object.is, true, useSessionSubscription(conversationId),
  );
}

/**
 * The runtime session hosting a given transcript artifact (its `artifactPath`),
 * or null. Used to resolve a Claude subagent's canonical ROOT host liveness: the
 * scanner leaves child `proc`/`pid` null because the root process writes the
 * child transcript, so the child's liveness *is* the root host's (issue #241
 * finding 2). Keyed on the root transcript path — a subagent's `parent`.
 */
export function useRuntimeSessionByArtifact(artifactPath: string | null): RuntimeSessionView | null {
  return useRuntimeSelector(
    (state) => runtimeSessionView(state, null, artifactPath),
    null,
    sameRuntimeSessionView, true, useSessionSubscription(null, artifactPath),
  );
}

/**
 * The runtime session hosting a conversation (round-1 P1#3). The bus indexes
 * sessions by conversation identity, so during launch — when the file's path is
 * still `spawn:<launchId>` and no transcript artifact exists yet — a
 * conversation-id lookup finds the live host and its streaming `liveTurn`,
 * where an artifact-path lookup would return null until materialization. The
 * artifact path stays a fallback so a Claude subagent (whose root process writes
 * the child transcript, and whose child carries no own conversation id on the
 * bus) still resolves via its transcript path (issue #241 finding 2).
 */
export function useRuntimeSessionForConversation(
  conversationId: string | null | undefined,
  artifactPath: string | null,
): RuntimeSessionView | null {
  return useRuntimeSelector(
    (state) => runtimeSessionView(state, conversationId, artifactPath),
    null,
    sameRuntimeSessionView, true, useSessionSubscription(conversationId, artifactPath),
  );
}

/** Pure resolution (round-1 P1#3): the hosted session for a conversation, by
    conversation identity first, then transcript-artifact fallback. Extracted so
    the launch-time `spawn:<launchId>` → conversation-id resolution and the
    subagent artifact fallback are directly testable. */
export function sessionForConversation(
  sessions: Record<string, RuntimeSession>,
  conversationId: string | null | undefined,
  artifactPath: string | null,
): RuntimeSession | null {
  if (conversationId && sessions[conversationId]) return sessions[conversationId];
  if (artifactPath) return sessionByArtifact(sessions, artifactPath);
  return null;
}

/**
 * Durable receipts for the hosted session backing a transcript path, newest
 * first. Empty while the bus is off or no hosted session carries that artifact
 * — so a legacy/unhosted composer shows nothing new.
 */
export function useRuntimeReceiptsForArtifact(path: string | null, conversationId?: string | null): RuntimeReceipt[] {
  return useRuntimeSelector((state) => {
    if (!state.enabled || (!path && !conversationId)) return EMPTY_RECEIPTS;
    const session = sessionForConversation(state.store.sessions, conversationId, path);
    return session?.recentReceipts ?? EMPTY_RECEIPTS;
  }, EMPTY_RECEIPTS, Object.is, true, useSessionSubscription(conversationId, path));
}

/**
 * The runtime bus's copy of a flow, or null when the bus is off or doesn't
 * carry it. Event-driven flow progression (`flow.state`) lands here first;
 * consumers overlay it on the polled flow so the strip moves on each push
 * without waiting out the poll interval (bus revision wins — Fable precedence).
 */
export function useRuntimeFlow(flowId: string | null): Flow | null {
  const interest = useMemo(() => ({ keys: { flow: flowId } }), [flowId]);
  return useRuntimeSelector(
    (state) => (state.enabled && flowId ? state.store.flows[flowId] ?? null : null),
    null, Object.is, Boolean(flowId), interest,
  );
}

/* ------------------------------------------------------------------ *
 * Command helpers (idempotent) — the composers mint the key           *
 * ------------------------------------------------------------------ */

export interface CommandResult {
  ok: boolean;
  textAttachment?: MessageTextAttachment;
  operationId?: string;
  held?: true;
  receipt?: RuntimeReceipt;
  status?: number;
  error?: string;
  /** The route's machine code for a refusal, when it sent one. */
  code?: string;
  /** The route's own three-valued classification of this command's fate
      (#1593), when it published one. `refused` means the route turned the
      message away above the delivery attempt — nothing journaled, no operation
      minted, nothing on any wire — so the caller may treat it as not sent;
      `uncertain` is the one 503 that may already be on the wire. Absent from
      an older server, and then the caller reads the status as it always did. */
  delivery?: AttachmentDeliveryOutcome;
}

async function postCommand(url: string, body: unknown): Promise<CommandResult> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload: unknown = await res.json().catch(() => null);
    const json = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown> : {};
    const candidate = json.receipt;
    const receipt = candidate && typeof candidate === "object" && !Array.isArray(candidate)
      && "operationId" in candidate && typeof candidate.operationId === "string"
      && "idempotencyKey" in candidate && typeof candidate.idempotencyKey === "string"
      && "conversationId" in candidate && typeof candidate.conversationId === "string"
      && "status" in candidate && typeof candidate.status === "string"
      ? candidate as RuntimeReceipt : undefined;
    /* Narrowed off the wire rather than cast: an unknown word is no
       classification at all, and reads exactly like a server that sends none. */
    const delivery = json.delivery === "refused" || json.delivery === "uncertain" || json.delivery === "accepted"
      ? json.delivery satisfies AttachmentDeliveryOutcome : undefined;
    const request = body as { conversationId?: string; idempotencyKey?: string; operationId?: string };
    const operationId = typeof json.operationId === "string" ? json.operationId : receipt?.operationId;
    const contradictory = receipt && (receipt.conversationId !== request.conversationId
      || (request.idempotencyKey !== undefined && receipt.idempotencyKey !== request.idempotencyKey)
      || (request.operationId !== undefined && receipt.operationId !== request.operationId)
      || (operationId !== undefined && receipt.operationId !== operationId));
    if (contradictory) return { ok: false, status: res.status, error: "receipt-identity-mismatch" };
    // HTTP failure can follow dispatch. Keep the complete receipt so callers
    // can reconcile its original operation without treating the request as OK.
    return {
      ok: res.ok,
      status: res.status,
      operationId,
      receipt,
      ...(json.textAttachment && typeof json.textAttachment === "object"
        && "name" in json.textAttachment && typeof json.textAttachment.name === "string"
        && "path" in json.textAttachment && typeof json.textAttachment.path === "string"
        && "text" in json.textAttachment && typeof json.textAttachment.text === "string"
        ? { textAttachment: { name: json.textAttachment.name, path: json.textAttachment.path, text: json.textAttachment.text } } : {}),
      ...(res.ok && json.held === true ? { held: true as const } : {}),
      ...(delivery ? { delivery } : {}),
      ...(!res.ok ? { error: typeof json.error === "string" ? json.error : undefined } : {}),
      ...(!res.ok && typeof json.code === "string" ? { code: json.code } : {}),
    };
  } catch {
    return { ok: false, error: "network" };
  }
}

export interface SendOptions {
  conversationId: string;
  text: string;
  idempotencyKey: string;
  policy?: "queue" | "steer-if-active" | "interrupt-active";
  images?: { base64: string; mime: string }[];
  /** Non-image attachments (#1224): the server writes them to the
      conversation's inbox and names their paths in the delivered text, so they
      need no engine image capability at all. */
  files?: ComposerFilePayload[];
  kind?: OperationKind;
  /** The conversation's selected per-turn runtime snapshot (issue #390 §10):
      rides the send so a replay re-delivers with identical settings. Only
      explicitly selected fields are present; omitted entirely = today. */
  runtime?: { model?: string; effort?: string; fast?: boolean };
  /** The Viewer card selected when the operator submitted (#844). Captured
      atomically with the text, so it travels in the SAME request rather than
      being re-read server-side from a view that has since moved. */
  selectedContext?: SelectedContextRef;
}

/**
 * This tab is about to write to (or launch) a conversation: its next answer
 * plays the reply sound (S8 of docs/design/sound-redesign.md §4.4). The turn
 * ids the session shows NOW are recorded, because the default send interrupts
 * a running turn and the answer comes in a newer one. Returns the undo.
 */
export function awaitReply(conversationId: string, policy: ReplyPolicy): () => void {
  const session = getRuntimeBus().getState().store.sessions[conversationId];
  return awaitingReplies.expect(conversationId, {
    activeTurnId: session?.activeTurnId ?? null,
    settledTurnId: session?.settledTurnId ?? null,
  }, policy);
}

/** Send/steer a message. Replaying the same key returns the original receipt
 *  server-side — never a second send. */
export async function sendRuntimeMessage(options: SendOptions): Promise<CommandResult> {
  const policy = options.policy ?? "interrupt-active";
  const forget = awaitReply(options.conversationId, policy);
  const result = await postCommand("/api/runtime/send", {
    conversationId: options.conversationId,
    text: options.text,
    images: options.images,
    ...(options.files?.length ? { files: options.files } : {}),
    idempotencyKey: options.idempotencyKey,
    policy,
    ...(options.runtime ? { runtime: options.runtime } : {}),
    ...(options.selectedContext ? { selectedContext: options.selectedContext } : {}),
  });
  /* A refused send asked nothing of anyone; one that may be on the wire
     (`uncertain`) can still be answered. */
  if (!result.ok && result.delivery !== "uncertain") forget();
  return result;
}

/**
 * What became of a message whose send response never arrived, asked under the
 * ORIGINAL key and answered without sending anything.
 *
 * A lost response is not evidence of a lost message. Posting the send again to
 * find out is the one recovery that is never allowed: under a key the server
 * already admitted, a second POST is a second request against a message that
 * is already on its way. So this is a GET, and the three answers it can give
 * are the three the caller must distinguish —
 *
 * - `admitted`: a durable record exists under the key. The operation id, and
 *   whatever is known of its fate, come back with it. Nothing may be resent.
 * - `not-executed`: the record was READ and holds nothing under the key, which
 *   is affirmative evidence the message never started. Only this answer
 *   authorizes a later attempt.
 * - `unknown`: nothing could be read. The attempt keeps its uncertainty and
 *   all its bytes, and the caller may simply ask again.
 *
 * A transport failure is `unknown` too: a lookup that could not be made has
 * observed nothing, and reading it as absence is how a delivered message gets
 * sent twice.
 */
export type RuntimeAdmissionOutcome = "admitted" | "not-executed" | "unknown";

/** Where the route stopped a message it never admitted, as recorded by the
    Viewer that served it (2026-11-09). Absent on a `not-executed` answer, it
    means the request never finished reaching the route. */
export interface RuntimeAdmissionStop {
  boundary: IngressBoundary;
  reason: IngressStopReason;
  status: number;
  at: string;
}

export interface RuntimeAdmissionLookup {
  outcome: RuntimeAdmissionOutcome;
  operationId?: string;
  receipt?: RuntimeReceipt;
  reason?: string;
  stop?: RuntimeAdmissionStop;
}

function admissionStop(value: unknown): RuntimeAdmissionStop | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const stop = value as Record<string, unknown>;
  return INGRESS_BOUNDARIES.includes(stop.boundary as IngressBoundary)
    && INGRESS_STOP_REASONS.includes(stop.reason as IngressStopReason)
    && Number.isSafeInteger(stop.status) && typeof stop.at === "string"
    ? { boundary: stop.boundary as IngressBoundary, reason: stop.reason as IngressStopReason, status: stop.status as number, at: stop.at }
    : null;
}

export async function lookupRuntimeAdmission(
  conversationId: string,
  clientMessageId: string,
  signal?: AbortSignal,
): Promise<RuntimeAdmissionLookup> {
  try {
    const response = await fetch(`/api/runtime/send?conversationId=${encodeURIComponent(conversationId)}`
      + `&clientMessageId=${encodeURIComponent(clientMessageId)}`,
      { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) });
    const payload: unknown = await response.json().catch(() => null);
    const json = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown> : {};
    if (!response.ok) return { outcome: "unknown", reason: typeof json.error === "string" ? json.error : undefined };
    if (json.outcome === "admitted") {
      const candidate = json.receipt;
      const receipt = candidate && typeof candidate === "object" && !Array.isArray(candidate)
        && "operationId" in candidate && typeof candidate.operationId === "string"
        && "idempotencyKey" in candidate && typeof candidate.idempotencyKey === "string"
        && "conversationId" in candidate && typeof candidate.conversationId === "string"
        && "status" in candidate && typeof candidate.status === "string"
        ? candidate as RuntimeReceipt : undefined;
      const operationId = typeof json.operationId === "string" ? json.operationId : receipt?.operationId;
      if (!operationId || (candidate && (!receipt || receipt.conversationId !== conversationId
        || receipt.idempotencyKey !== clientMessageId || receipt.operationId !== operationId
        || !["send", "inject"].includes(receipt.kind)))) return { outcome: "unknown" };
      return {
        outcome: "admitted",
        ...(typeof json.operationId === "string" ? { operationId: json.operationId } : {}),
        ...(receipt ? { receipt } : {}),
      };
    }
    if (json.outcome === "not-executed") {
      const stop = admissionStop(json.stop);
      return stop ? { outcome: "not-executed", stop } : { outcome: "not-executed" };
    }
    return { outcome: "unknown", reason: typeof json.reason === "string" ? json.reason : undefined };
  } catch {
    return { outcome: "unknown" };
  }
}

export interface InjectOptions {
  conversationId: string;
  text: string;
  idempotencyKey: string;
  /** The turn fence, evaluated again at actuation. A string requires that turn
      to still be running; `null` requires an idle thread; omitted lets the
      journal choose the placement at admission. */
  turnId?: string | null;
  files?: ComposerFilePayload[];
  selectedContext?: SelectedContextRef;
}

/**
 * Append text to a Codex thread's model-visible input without answering it
 * (#1560, native `thread/inject_items`).
 *
 * Its own endpoint rather than a `policy` on `sendRuntimeMessage`, because it
 * is a different operation with a different receipt vocabulary: it starts no
 * turn, interrupts none, and settles on whether the insertion was found in the
 * thread rather than on whether an answer began. Replaying the same key returns
 * the original receipt, exactly as a send does — which matters more here, since
 * the engine itself does not deduplicate.
 *
 * No `images` and no `policy`: the route refuses both, and offering them here
 * would only move the refusal later.
 */
export function injectRuntimeContext(options: InjectOptions): Promise<CommandResult> {
  return postCommand("/api/runtime/inject", {
    conversationId: options.conversationId,
    text: options.text,
    idempotencyKey: options.idempotencyKey,
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
    ...(options.files?.length ? { files: options.files } : {}),
    ...(options.selectedContext ? { selectedContext: options.selectedContext } : {}),
  });
}

/** True when an interrupt bound to a turn found another turn running, at
    admission or when the queue reached it: nothing was stopped. */
export function interruptFoundTurnMoved(result: CommandResult): boolean {
  return !result.ok && (result.code === "stale-turn" || result.receipt?.reason === "stale-turn");
}

/** Stop the conversation's running turn. With `turnId`, only that turn: the
    server refuses the interrupt once another turn runs (`interruptFoundTurnMoved`). */
export async function interruptRuntime(conversationId: string, operationId: string, turnId?: string): Promise<CommandResult> {
  let result = await postCommand("/api/conversation-host", { conversationId, action: "interrupt", operationId,
    ...(turnId !== undefined ? { turnId } : {}) });
  if (!result.ok) return result;
  // Composer callers keep their pending affordance until the control settles.
  // Read the original operation only; never resend after a lost answer.
  const deadline = Date.now() + 5_000;
  while (result.receipt) {
    const receipt = result.receipt;
    if (receipt.conversationId !== conversationId || receipt.operationId !== operationId || receipt.kind !== "interrupt") {
      return { ...result, ok: false, error: "interrupt receipt identity does not match" };
    }
    if (receipt.status === "interrupted" || receipt.status === "delivered") return result;
    if (receipt.status === "failed" || receipt.status === "rejected") {
      return { ...result, ok: false, error: receipt.reason ?? "interrupt failed" };
    }
    if (Date.now() >= deadline) return { ...result, ok: false, error: "Interrupt outcome is not yet confirmed. Check the conversation controls." };
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      const response = await fetch(`/api/runtime/operations/${encodeURIComponent(operationId)}`, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
      const body = await response.json() as { receipt?: RuntimeReceipt };
      if (!response.ok || !body.receipt) return { ...result, ok: false, error: "Interrupt outcome is not yet confirmed. Check the conversation controls." };
      result = { ...result, receipt: body.receipt };
    } catch {
      return { ...result, ok: false, error: "Interrupt outcome is not yet confirmed. Check the conversation controls." };
    }
  }
  return result;
}

/** Force a fresh runtime snapshot into the tab-wide store (dead-host Re-check,
    §5). Resolves `true` when a snapshot was installed, `false` on failure so the
    caller can surface it. A no-op resolving `false` when the bus is inert. */
export function refreshRuntime(): Promise<boolean> {
  if (typeof window === "undefined" || !isRuntimeUiEnabled()) return Promise.resolve(false);
  return getRuntimeBus().refresh();
}

export function answerRuntime(conversationId: string, attentionId: string, resolution: unknown, operationId: string): Promise<CommandResult> {
  return postCommand("/api/runtime/answer", { conversationId, attentionId, resolution, operationId });
}
