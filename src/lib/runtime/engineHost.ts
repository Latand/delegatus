import type { AgentScopeIdentity } from "./agentScope";
import type { HostMemoryState } from "./agentMemory";
import type { AgentSignalDomain, SignalBoundaryOff } from "./agentSignalSandbox";
import type { HostEndCause } from "./hostEndCause";
import type { NativeQueueHost } from "./nativeQueueExecutor";

import type { SelectedContextRef } from "@/lib/selection/selectedContext";

import type { MessageOrigin } from "./messageOrigin";
import type { PendingPermissionRequest, PendingQuestionRequest, PendingToolUse } from "./permissionRequests";
import type { RuntimeSendSettings, RuntimeHostDiagnostics } from "./contracts";
import type { RuntimeVoiceDelivery, RuntimeVoiceResponse } from "./voiceDelivery";
import {
  structuredContent,
  type StructuredImageRef,
  type StructuredMessageContent,
} from "./structuredContent";

/** An owned release can wait for a protocol reply or durable custody.
 * Refusal must also stop the caller's process-group fallback. */
export type ReleaseGuard = (() => Promise<{ status: 403 | 409 | 500; error: string } | null>) & {
  signal?: AbortSignal;
};
export class StructuredReleaseRefusedError extends Error {}

export async function authorizeRelease(guard: ReleaseGuard): Promise<void> {
  try {
    guard.signal?.throwIfAborted();
    const denied = await guard();
    if (denied) throw new Error(denied.error);
    guard.signal?.throwIfAborted();
  } catch (error) {
    throw new StructuredReleaseRefusedError(error instanceof Error ? error.message : "host release authority unavailable");
  }
}

/** A callback result that must survive control-executor retries. */
export class StructuredAnswerError extends Error {
  constructor(message: string, readonly outcome: "uncertain" | "unavailable") { super(message); }
}

export interface InboxBatchPart {
  operationId: string;
  contentDigest: string;
  admittedAt: string;
  headerStart: number;
  textStart: number;
  textEnd: number;
  imageStart: number;
  imageEnd: number;
  origin?: MessageOrigin;
  selectedContext?: SelectedContextRef;
  referenceTo?: string;
  escaped?: boolean;
}

export interface QueueEntry {
  parts?: InboxBatchPart[];
  id: string;
  content?: StructuredMessageContent;
  contentDigest?: string;
  /** Compatibility input for text-only host callers during journal migration. */
  text?: string;
  images?: StructuredImageRef[];
  /** Optional caller fence. A mismatch is rejected before any engine write. */
  expectedTurnId?: string | null;
  /** Broker-local observation for this attempt; excluded from durable identity
      and public command parsing. A moved turn refuses the unwritten attempt. */
  attemptTurnId?: string | null;
  /** Per-turn runtime settings snapshotted on the durable send effect (issue
      #390 §10). A host applies what its protocol can honor and ignores the
      rest; absent = the host's own configuration, exactly as before. */
  runtime?: RuntimeSendSettings;
  /** #844: the Viewer card the operator had selected when this turn was
      submitted. Hosts that can persist it write it onto the canonical
      structured-user record; the rest ignore it, exactly as with `runtime`. */
  selectedContext?: SelectedContextRef;
  /** #1117: who authored this message, stamped at admission. The Claude
      broker journals it on the delivery ledger's queued record; the Codex
      host stamps it onto the structured-user marker. Absent = unknown, and
      the feed keeps its current rendering. */
  origin?: MessageOrigin;
}

/** Internal journal evidence, never accepted from a send request body. The
 * delivery executor supplies this only after taking the first queued receipt
 * into delivering under a known writer claim. A retry gets no such evidence. */
export interface FirstDispatchEvidence {
  readonly operationId: string;
  readonly writerClaim: string;
  readonly firstDispatch: true;
}

/** Local observations only; callbacks never cross the engine protocol. */
export type DeliveryTimingMark = "queue-kick" | "host-send" | "codex-prepare"
  | "codex-confirmed-read" | "codex-confirmed" | "codex-input-ready" | "codex-rpc-start"
  | "codex-rpc-end" | "claude-prepare-start" | "claude-prepare-end"
  | "claude-write-start" | "claude-write-end" | "echo-received" | "echo-attached";
export type DeliveryTimingObserver = (mark: DeliveryTimingMark) => void;

export interface NormalizedQueueEntry {
  parts?: InboxBatchPart[];
  id: string;
  content: StructuredMessageContent;
  contentDigest: string;
  expectedTurnId?: string | null;
  runtime?: RuntimeSendSettings;
  selectedContext?: SelectedContextRef;
  origin?: MessageOrigin;
}

export function normalizeQueueEntry(entry: QueueEntry): NormalizedQueueEntry {
  const envelope = structuredContent(entry.content?.text ?? entry.text ?? "", entry.content?.images ?? entry.images ?? []);
  if (entry.contentDigest && entry.contentDigest !== envelope.contentDigest) throw new Error("queue entry content digest mismatch");
  return {
    id: entry.id,
    content: envelope.content,
    contentDigest: envelope.contentDigest,
    ...(entry.expectedTurnId !== undefined ? { expectedTurnId: entry.expectedTurnId } : {}),
    ...(entry.runtime ? { runtime: entry.runtime } : {}),
    ...(entry.selectedContext ? { selectedContext: entry.selectedContext } : {}),
    ...(entry.origin ? { origin: entry.origin } : {}),
    ...(entry.parts ? { parts: structuredClone(entry.parts) } : {}),
  };
}

export type DeliveryAcceptanceObservation =
  | { outcome: "accepted"; turnId: string }
  | { outcome: "rejected"; reason: string }
  | { outcome: "uncertain"; reason: string };

export type DeliveryReceipt =
  | { outcome: "steered"; turnId: string }
  | { outcome: "turn-started"; turnId: string; observeAcceptance?: () => Promise<DeliveryAcceptanceObservation> }
  | { outcome: "queued-next-turn"; turnId: string }
  | { outcome: "rejected"; reason: "stale-turn" | "dead-host"; refusal?: string };

export type RuntimeEvent =
  /** One canonical realtime transcript segment, from the app-server's own
      `thread/realtime/*` notifications rather than the browser's data channel
      (#1629). Carries the whole segment so far, never a delta. */
  | {
    kind: "voice-transcript";
    realtimeSessionId: string;
    segmentId: string;
    role: "user" | "assistant";
    text: string;
    final: boolean;
    seq: number;
  }
  | { kind: "native-queue-changed"; threadId: string;
    /** Canonical readback invalidated earlier retained items for this exact client. */
    evidenceRejectedFor?: string; seq: number }
  | { kind: "turn-started"; turnId: string; seq: number; accountingAt?: string }
  | { kind: "delta"; turnId: string; text: string; seq: number;
    /** The engine's text part this fragment belongs to: a Claude message id
        with its content-block index, a Codex agent-message item id. The live
        reducer cuts rows on it, where the transcript cuts them. */
    partKey?: string; codexSilence?: import("./turnSilence").CodexSilenceReceipt }
  | { kind: "item"; accountingAt?: string; viewerMcp?: ViewerMcpObservation; turnId: string | null; item: unknown; phase: "started" | "completed"; voiceResponse?: RuntimeVoiceResponse | null;
    /** Native receipt, including buffered notifications excluded from accounting. */
    codexSilence?: import("./turnSilence").CodexSilenceReceipt;
    /** Explicit identity from a Codex user-message or Viewer MCP notification; projection fallbacks supply none. */
    codexItemIdentity?: { threadId: string; turnId: string };
    /** Raw live user-echo observation, retained through event replay. */
    deliveryEcho?: { operationId: string; at: string; attachedAt?: string; memberOperationIds?: string[] };
    /** Original native activity observation time; null for history whose time needs transcript evidence. */
    activityAt?: string | null; seq: number }
  | { kind: "voice-chunk"; turnId: string; delivery: RuntimeVoiceDelivery; seq: number }
  /** History can infer interruption after a lost process; it carries no operator pause intent. */
  | { kind: "turn-ended"; accountingAt?: string; turnId: string; status: "completed" | "interrupted" | "error"; interruptionSource?: "history"; claudeResultUuid?: string; seq: number }
  | { kind: "attention"; id: string; method: string; attention: unknown; codexReceipt?: import("./codexRequestReceipt").CodexRequestReceipt; seq: number }
  | { kind: "attention-resolved"; id: string; resolution: "answered" | "host-restarted" | "server-resolved" | "turn-ended"; codexReceipt?: import("./codexRequestReceipt").CodexRequestReceipt; seq: number }
  | { kind: "limits"; snapshot: unknown; seq: number }
  | { kind: "realtime-delivery-progress"; deliveryId: string; digest: string; responseIndex: number; offset: number; seq: number }
  | { kind: "realtime-delivery-acknowledged"; deliveryId: string; digest: string; seq: number }
  | { kind: "session-status"; status: "active" | "idle" | "unhosted" | "dead"; activeFlags?: string[]; seq: number };

/** Bounded engine evidence. Absence preserves legacy transport-only health. */
export interface ViewerMcpObservation {
  seq: number;
  observedAt: string;
  denied: { tool: string; seq: number }[];
  /** Missing correlation or invalid/overflowed evidence cannot prove recovery. */
  unverified: boolean;
}

export function normalizeViewerMcpObservation(value: unknown): ViewerMcpObservation | undefined {
  if (value === undefined) return undefined;
  const invalid: ViewerMcpObservation = { seq: 0, observedAt: "1970-01-01T00:00:00.000Z", denied: [], unverified: true };
  if (!value || typeof value !== "object") return invalid;
  const row = value as Partial<ViewerMcpObservation>;
  if (!Number.isSafeInteger(row.seq) || row.seq! < 0 || typeof row.observedAt !== "string"
    || row.observedAt.length > 32 || !Number.isFinite(Date.parse(row.observedAt))
    || typeof row.unverified !== "boolean" || !Array.isArray(row.denied) || row.denied.length > 32) return invalid;
  const denied: ViewerMcpObservation["denied"] = [];
  for (const item of row.denied) {
    if (!item || typeof item.tool !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(item.tool)
      || !Number.isSafeInteger(item.seq) || item.seq < 0 || item.seq > row.seq!
      || denied.some(previous => previous.tool === item.tool)) return invalid;
    denied.push({ tool: item.tool, seq: item.seq });
  }
  return { seq: row.seq!, observedAt: row.observedAt, denied, unverified: row.unverified };
}

export interface HostState {
  agentStateAttention?: { pending: string[]; unverified: boolean };
  agentStateTurnStartedAt?: number | null;
  agentStateNativeTurnId?: string | null;
  agentStateNativePromptOrdinal?: number | null;
  agentStateNativePromptAnchor?: import("@/lib/agentState/model").NativePromptAnchor | null;
  viewerMcp?: ViewerMcpObservation;
  exitProcess?: import("@/lib/processIdentity").ProcessIdentity;
  supportProcesses?: readonly import("@/lib/processIdentity").ProcessIdentity[];
  signalDomain?: AgentSignalDomain;
  /** Present when this launch runs without the signal boundary. */
  signalBoundary?: SignalBoundaryOff;
  memory?: HostMemoryState;
  scope?: AgentScopeIdentity;
  /** Why the host ended; absent while it runs and for hosts that record none. */
  ended?: HostEndCause;
  status: "active" | "attention" | "idle" | "unhosted" | "dead";
  sessionKey: string;
  endpoint: string;
  pid: number | null;
  processStartIdentity: string | null;
  eventCursor: number;
  protocolVersion: string | null;
  activeTurnRef: string | null;
  /** Includes every answerable request; only validated blocking requests affect status. */
  pendingAttention: string[];
  /** The pending attentions that are tool permission requests (#2215), with
      what the tool would do and why the engine asked. A subset of
      `pendingAttention`; absent from hosts that raise none. */
  pendingPermissions?: PendingPermissionRequest[];
  /** Native questions with their choices and receipt time. */
  pendingQuestions?: PendingQuestionRequest[];
  /** The pending attentions that are native questions or plans, each with
      the transcript tool use it answers. A subset of `pendingAttention`;
      absent from hosts that raise none. */
  pendingToolUses?: PendingToolUse[];
  /** The provider retry the engine announced for the running turn (#2215): the
      only evidence that a quiet turn is waiting on the provider. Cleared once
      the provider produces output again or the turn ends. */
  providerRetry?: ProviderRetryEvidence | null;
  nativeQueueRevision?: number;
  diagnostics?: RuntimeHostDiagnostics;
  activeFlags: string[];
  account: { type: string | null; planType: string | null } | null;
}

/** One provider retry the engine reported on its own stream (Claude's
    `system`/`api_retry`): when, until when, and what the provider answered. */
export interface ProviderRetryEvidence {
  at: string;
  retryAt: string;
  status: number | null;
  error: string | null;
}

export class RuntimeReplayGapError extends Error {
  constructor(readonly requestedAfterSeq: number, readonly firstAvailableSeq: number) {
    super(`runtime replay begins at sequence ${firstAvailableSeq}; requested after ${requestedAfterSeq}`);
    this.name = "RuntimeReplayGapError";
  }
}

/** Shared structured-host boundary from the issue 25 spike. */
export interface EngineHost {
  /** The engine process was started with the owner's Telegram connector. */
  readonly telegramConnector?: boolean;
  /** Active context placement is rejected when the native write cannot bind
      the message to the live turn; context-or-queue sends then wait for idle. */
  readonly supportsActiveTurnInject?: boolean;
  /** Viewer-composed input at a current seat, only after its turn ends. */
  readonly coalescesQueuedInput?: boolean;
  readonly nativeQueue?: NativeQueueHost;
  readonly supportsSteer?: boolean;
  /** send() accepts input into the engine's own queue while a turn is active
      or awaiting attention, preserving that turn until it finishes. */
  readonly supportsQueuedSend?: boolean;
  /** A full native window keeps new sends in the journal until a vacancy. */
  readonly inputWindowFull?: boolean;
  onStateChange?(listener: (state: HostState) => void): () => void;
  /** The broker persists per-input native identity even with admission off.
      Queue attempts must keep observed turn fences out of payload identity. */
  readonly usesNativeInputIdentity?: boolean;
  /** The host's resume is held by unresolved native arrival or turn recovery. */
  readonly resumeDeliveryUnresolved?: boolean;
  /** How a host without steer takes a message meant for its running turn.
      `interrupt`: the delivery queue interrupts that turn and sends the
      message as the next one (Copilot's ACP has no steer). Absent keeps the
      host's own steer handling, or the `unsupported-steering` refusal. */
  readonly steerFallback?: "interrupt";
  /** An `interrupt-active` send never cuts a turn that is running or awaiting
      an answer: the delivery queue holds it until the turn ends and then
      starts the next turn with it. Only an explicit interrupt stops the turn.
      Absent keeps the replacement: the running turn is interrupted first. */
  readonly sendWaitsForRunningTurn?: boolean;
  /** The engine reads an input written during a running turn at that turn's
      next tool boundary, without cutting the tool call; an input the turn
      never reads starts the next turn. The delivery queue hands such a host
      an operator's ordinary send while the turn runs, one input at a time.
      The receipt is `steered` when the running turn took it. */
  readonly acceptsInputDuringTurn?: boolean;
  /** Why this host cannot take an agent's queued send while its turn runs,
      when it would otherwise read input at a tool boundary: an engine version
      nobody verified for that, a setting that turned it off, or unresolved
      evidence of an earlier input. The delivery queue records it as the reason
      the send is waiting for the turn to end, so a sender whose recipient
      stays in one turn for hours reads why its message has not arrived. Null
      or absent when nothing stops such input or the host has no reason to give. */
  readonly midTurnInputUnavailable?: string | null;
  /** Drops idle payloads while the caller still owns this host and its
      conversation remains outside a realtime binding. */
  releaseIdleEventWindow?(canRelease: () => boolean): Promise<boolean>;
  attach(afterSeq: number): AsyncIterable<RuntimeEvent>;
  send(entry: QueueEntry, firstDispatch?: FirstDispatchEvidence, authorizeDispatch?: () => void, observeTiming?: DeliveryTimingObserver): Promise<DeliveryReceipt>;
  /** Acknowledges the write before waiting for input to land in the running turn. */
  steer?(entry: QueueEntry, firstDispatch?: FirstDispatchEvidence, authorizeDispatch?: () => void): Promise<RuntimeSteerOutcome>;
  interrupt(turnRef: string): Promise<void>;
  answer(attentionRef: string, value: unknown): Promise<void>;
  /** Applies an in-place model/effort change while the host is idle, without restarting the child. */
  reconfigure?(settings: { model?: string | null; effort?: string | null }): Promise<void>;
  reconcileAgentStateTerminal?(turnRef: string, nativeId: string | null, at: number, outcome?: "completed" | "interrupted" | "error"): boolean;
  agentStateMemory?(): { activeTurnRef: string | null; pendingAttention: string[]; eventCursor: number; nativeTurnId?: string | null; deliveredNativeTurnId?: string | null; promptOrdinal?: number | null; startedAt?: number | null; lastActivityAt?: number; attentionUnverified?: boolean; terminalPending?: boolean };
  agentControlState?(): import("@/lib/agentState/control").HostControlFacts;
  /** In-memory request identity, including replacements that reuse a ref. */
  agentAttentionRequest?(id: string): object | undefined;
  health(): Promise<HostState>;
  /** Current owner memory, synchronously read under its fence at automatic wake dispatch. */
  readViewerMcpObservation?(): ViewerMcpObservation | undefined;
  release(): Promise<void>;
  /** Engine-backed persistence evidence for a fresh session's first message.
      A logical session may exist before its canonical transcript does. */
  sessionMaterializationEvidence?(clientMessageId: string): Promise<SessionMaterializationEvidence>;
}

export interface RuntimeSteerOutcome {
  turnId: string;
  observe(): Promise<"landed" | "dropped" | "unknown">;
}

export type SessionMaterializationEvidence =
  | { state: "materialized" }
  /** The first turn is still live and later persistence reads may advance. */
  | { state: "absent"; reason: string }
  /** The persistence read had no verdict; a readable canonical artifact may still prove success. */
  | { state: "unavailable"; reason: string }
  /** The engine rejected the identity or ended its first turn while still reporting no first message. */
  | { state: "failed"; reason: string };

export class StructuredSessionMaterializationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StructuredSessionMaterializationError";
  }
}

export interface RuntimeCompactRequest {
  /** The durable operation this control belongs to. A repeat for the same id
      joins the in-flight control instead of issuing a second compaction. */
  operationId: string;
  /** The generation the caller admitted the operation against. A mismatch is
      refused so a re-seated host can never compact someone else's thread. */
  threadId: string;
}

/** The compaction the engine actually performed, identified by its lifecycle
    item so the durable receipt records which compaction closed the operation. */
export interface RuntimeCompactOutcome {
  compactionId: string | null;
}

/** A host whose engine exposes a client-originated compact control (#862). */
export interface CompactCapableHost extends EngineHost {
  compact(request: RuntimeCompactRequest): Promise<RuntimeCompactOutcome>;
}

export function hostSupportsCompact(host: EngineHost): host is CompactCapableHost {
  return typeof (host as Partial<CompactCapableHost>).compact === "function";
}

/**
 * A live tier change for the thread this host owns (docs/design/turbo-mode.md
 * §2.6). `thread/settings/update` moves the thread's NEXT turn to the tier
 * without a restart. `cut` decides what happens to a running turn:
 * `none` lets it finish at its old tier; `now` interrupts it; `boundary`
 * interrupts it once no command, patch or tool call is in progress, so a
 * running command is never killed. A turn awaiting an answer is never cut.
 */
export interface RuntimeTierRequest {
  operationId: string;
  /** null clears the thread's tier, as the schema allows. */
  serviceTier: string | null;
  cut: "now" | "boundary" | "none";
  /** Recheck the caller's authority at dispatch and before a delayed cut. */
  authorizeDispatch?: () => void;
  /** Persist the native turn identity before an interrupt can be sent. */
  beforeCut?: (turnId: string) => Promise<void>;
}

export type RuntimeTierCut = "cut" | "turn-ended" | "cancelled" | "host-gone";

export interface RuntimeTierOutcome {
  /** The tier `thread/settings/updated` echoed, or the requested one when no echo arrived first. */
  appliedTier: string | null;
  echoed: boolean;
  /** `cut`: interrupted now. `armed`: waits for the tool item to finish. `none`: nothing cut. */
  cut: "cut" | "armed" | "none";
  /** Why a requested cut was not made (an attention, no running turn). */
  reason?: string;
  /** Settles when an armed cut is made or abandoned. */
  settled?: Promise<RuntimeTierCut>;
}

export interface TierCapableHost extends EngineHost {
  setTier(request: RuntimeTierRequest): Promise<RuntimeTierOutcome>;
  cancelArmedTierCut(operationId: string): boolean;
  tierCutEvidence?(turnId: string): RuntimeTierCut | "armed" | "unknown";
}

export function hostSupportsTier(host: EngineHost | null | undefined): host is TierCapableHost {
  return !!host && typeof (host as Partial<TierCapableHost>).setTier === "function";
}

/**
 * One native injection: raw operator input appended to the thread's
 * model-visible history without steering, interrupting or starting a turn
 * (#1560, Codex `thread/inject_items`).
 *
 * Everything the host needs to be idempotent is frozen here at admission. The
 * operation id is what the durable dedup marker is derived from, so a repeated
 * request converges on the insertion that already happened instead of writing
 * a second one — the engine itself does not deduplicate, and a repeated item id
 * was observed producing duplicate rollout records.
 */
export interface RuntimeInjectRequest {
  /** The durable operation this insertion belongs to, and its dedup identity. */
  operationId: string;
  /** The generation the caller admitted against. A mismatch is refused, so a
      re-seated host can never inject into someone else's thread. */
  threadId: string;
  text: string;
  contentDigest: string;
  /** Caller fence. `undefined` accepts whatever the turn axis is at actuation;
      a string requires that exact turn to still be running; `null` requires an
      idle thread. Evaluated before the mutating request. */
  expectedTurnId?: string | null;
  selectedContext?: SelectedContextRef;
  origin?: MessageOrigin;
}

/**
 * What an injection actually did, kept deliberately separate from whether the
 * engine answered.
 *
 * `placement` is the engine's own split: with a turn running the items enter
 * that turn's pending input and are read at its next sampling request; idle,
 * they are written to history and wait for whatever asks next. Neither is a
 * claim that the model has read them — `observed` only says the insertion was
 * found in the canonical transcript, which is as far as evidence goes.
 */
export interface RuntimeInjectOutcome {
  placement: "pending-input" | "history";
  /** The turn the items joined, or null when the thread was idle. */
  turnId: string | null;
  /**
   * The bounded wait for the insertion to appear in canonical history,
   * deliberately SEPARATE from the acknowledgement above.
   *
   * The engine answers `thread/inject_items` with an empty object, which proves
   * the request was accepted and nothing else — so something still has to read
   * the thread back before this operation can be called delivered. But on the
   * active path that evidence only appears when the turn reaches its next model
   * request, which can be minutes into one tool call.
   *
   * Splitting it out is what keeps that wait off the delivery pass. The engine
   * write is already done when this resolves to a function; observing it is a
   * read, so the caller can run it detached without anything else on the thread
   * losing its order. Resolves false when the window closed without evidence,
   * which is "not established", never "did not happen".
   */
  observe(): Promise<boolean>;
}

/** A host whose engine exposes client-originated history injection (#1560). */
export interface InjectCapableHost extends EngineHost {
  inject(request: RuntimeInjectRequest, authorizeDispatch?: () => void): Promise<RuntimeInjectOutcome>;
}

export function hostSupportsInject(host: EngineHost): host is InjectCapableHost {
  return typeof (host as Partial<InjectCapableHost>).inject === "function";
}

/**
 * An injection that did not succeed, with the same two-phase distinction the
 * compact control draws and for the same reason: `refused` means nothing was
 * written and the operator can be told so plainly, while `unverified` means the
 * request may have landed and no evidence settled it. Only the first may ever
 * be retried, and this slice retries neither — the engine does not deduplicate.
 */
export class StructuredInjectError extends Error {
  constructor(message: string, readonly phase: "refused" | "unverified") {
    super(message);
    this.name = "StructuredInjectError";
  }
}

/**
 * A compact control that did not succeed. `phase` is the whole point:
 * `refused` means the engine did not compact the thread and everyone can see
 * why, while `unverified` means the request may have landed and nothing proved
 * what became of it — the two must terminalize differently.
 */
export class StructuredCompactError extends Error {
  constructor(message: string, readonly phase: "refused" | "unverified") {
    super(message);
    this.name = "StructuredCompactError";
  }
}

export class StructuredHostAdoptionCleanupError<Host extends EngineHost = EngineHost> extends Error {
  constructor(message: string, readonly host: Host, options?: ErrorOptions) {
    super(message, options);
    this.name = "StructuredHostAdoptionCleanupError";
  }
}

/** A local precondition refused a send before a mutating engine request. */
export class StructuredDispatchDeferredError extends Error {}

export class StructuredSendRefusedError extends Error {
  constructor(message: string) { super(message); this.name = "StructuredSendRefusedError"; }
}
