import { runtimeControlFacts } from "@/lib/agentState/control";
import { createHash, randomUUID } from "node:crypto";

import type { Flow } from "@/lib/flows/types";
import type { CandidatePerformanceEvidence } from "@/runtime-host/candidatePerformance";
import type { CandidateTimingChange } from "@/runtime-host/candidatePerformanceMetrics";
import type { CandidateLocalCheck, CandidateRehearsalOutcome } from "@/runtime-host/candidateStateRehearsal";
import type { BoardTask } from "@/lib/tasks/types";
import type { Workflow } from "@/lib/workflows/types";
import type { RuntimeLiveTurn } from "@/lib/runtime/liveTurn";
import type { RuntimeVoiceDelivery } from "@/lib/runtime/voiceDelivery";
import type { SelectedContextRef } from "@/lib/selection/selectedContext";
import type { NativeQueueCommand } from "./nativeQueueContracts";
import type { MessageOrigin } from "./messageOrigin";
import type { RuntimeImageCapability, StructuredImageRef } from "./structuredContent";
export { LIVE_CONTEXT_NOT_ACKNOWLEDGED, LIVE_CONTEXT_PLACEMENT_UNAVAILABLE, MODEL_CHANGE_CONTEXT_UNAVAILABLE } from "./injectionReasons";

export const RUNTIME_SCHEMA_VERSION = 1;
export const RUNTIME_SCOPE_KINDS = ["session", "flow", "workflow", "task", "operation", "deployment", "edge", "account", "system"] as const;
export type RuntimeScopeKind = (typeof RUNTIME_SCOPE_KINDS)[number];

export interface RuntimeScope {
  type: RuntimeScopeKind;
  id: string;
}

export type RuntimeScopeString = `${RuntimeScopeKind}:${string}`;
export type RuntimeScopeInput = RuntimeScope | RuntimeScopeString;

export type RuntimeEngine = "codex" | "claude" | "copilot" | "antigravity";
export type RuntimeHostKind = "codex-app-server" | "claude-broker" | "copilot-acp" | "antigravity-acp" | "unhosted";

/** The structured host kind each engine runs under. */
export function runtimeHostKindForEngine(
  engine: RuntimeEngine,
): Extract<RuntimeHostKind, "codex-app-server" | "claude-broker" | "copilot-acp" | "antigravity-acp"> {
  if (engine === "codex") return "codex-app-server";
  if (engine === "copilot") return "copilot-acp";
  if (engine === "antigravity") return "antigravity-acp";
  return "claude-broker";
}

/** Whether a host kind is a structured (pane-less) engine host. */
export function isStructuredHostKind(
  kind: string | null | undefined,
): kind is "codex-app-server" | "claude-broker" | "copilot-acp" | "antigravity-acp" {
  return kind === "codex-app-server" || kind === "claude-broker" || kind === "copilot-acp" || kind === "antigravity-acp";
}

/** The engine a structured host kind belongs to, or null for a non-structured one. */
export function runtimeEngineForHostKind(kind: string | null | undefined): RuntimeEngine | null {
  if (kind === "codex-app-server") return "codex";
  if (kind === "copilot-acp") return "copilot";
  if (kind === "antigravity-acp") return "antigravity";
  if (kind === "claude-broker") return "claude";
  return null;
}

/**
 * How a message for a running turn reaches this engine (docs/design/copilot-engine.md 3.4,
 * docs/design/antigravity-engine.md 3.3).
 * Codex steers into the turn. Copilot and Antigravity ACP have no documented steer,
 * so a steer is delivered by interrupt-and-resend. Claude's broker declares neither
 * and refuses a steer.
 */
export function runtimeSteerCapability(engine: RuntimeEngine): { steer: boolean; steerMode?: "interrupt" } {
  if (engine === "codex") return { steer: true };
  if (engine === "copilot" || engine === "antigravity") return { steer: false, steerMode: "interrupt" };
  return { steer: false };
}
export type RuntimeHostAxis = "registering" | "hosted" | "recovering" | "unhosted" | "conflict" | "dead";
export type RuntimeTurnAxis = "unknown" | "idle" | "running" | "interrupt_requested";
export type RuntimeProvenance = "structured" | "derived" | "replayed";
export type RuntimeAttentionAxis = "none" | "approval" | "permission" | "question" | "waiting_heuristic";
export type ScopeType = RuntimeScopeKind;
export type EventScope = RuntimeScope;
export type HostKind = RuntimeHostKind;
export type HostAxis = RuntimeHostAxis;
export type TurnAxis = RuntimeTurnAxis;
export type Provenance = RuntimeProvenance;

export interface RuntimeSessionAxes {
  host: RuntimeHostAxis;
  turn: RuntimeTurnAxis;
  attention: RuntimeAttentionAxis;
  freshness: RuntimeProvenance | "stale";
}

export type RuntimeAttentionKind = "approval" | "permission" | "question" | "waiting_heuristic";
export type RuntimeAttentionState = "open" | "resolving" | "resolved" | "expired-confirmed" | "cancelled" | "resolution-unknown";
export type RuntimeOperationKind = "send" | "steer" | "inject" | "interrupt" | "answer" | "kill" | "spawn" | "reconfigure" | "compact" | "native-queue";
export const RUNTIME_RECEIPT_STATUSES = [
  "pending", "delivering", "applying", "turn-started", "steered", "queued",
  "delivered", "applied", "interrupted", "answered", "rejected", "failed", "uncertain",
] as const;
export type RuntimeReceiptStatus = (typeof RUNTIME_RECEIPT_STATUSES)[number];
/** Absorbing terminal reason written when the operator discards a send. */
export const RUNTIME_DELIVERY_DISCARDED_REASON = "delivery-discarded";
export const MODEL_CHANGE_AWAITS_CONTEXT = "model change is waiting for current-turn context delivery";
/**
 * The longest idempotency key the runtime journal will admit (#1771).
 *
 * The journal refuses a longer one inside `assertOperation`, BEFORE it opens a
 * transaction — so an over-bound key creates no operation, no outbox effect
 * and no ledger entry, and the refusal reaches the caller as a throw from the
 * send rather than as a receipt it can settle. Every layer that composes a key
 * of its own has to be bounded by this number, and the only way to keep them
 * bounded by the SAME number is for there to be one.
 */
/** The operation id the runtime journal gives the new attempt of a terminal
    operation: deterministic, so the Viewer writes the attempt's owner row and
    record under it before the retry command leaves the process
    (docs/design/delivery-progress-and-drain.md, A2). The journal computes the
    same id itself; a test pins the two together. */
export function terminalRetryOperationId(operationId: string): string {
  return `retry_${createHash("sha256").update(operationId).digest("hex")}`;
}

export const RUNTIME_IDEMPOTENCY_KEY_LIMIT = 200;

/** Whether the runtime journal would admit an operation under this key. The
    journal's own rule, exported so a composer can ask before it sends. */
export function runtimeIdempotencyKeyAdmissible(key: string): boolean {
  return !!key && key.length <= RUNTIME_IDEMPOTENCY_KEY_LIMIT;
}
export type OperationKind = RuntimeOperationKind;
export type ReceiptStatus = RuntimeReceiptStatus;

export type RuntimeEventKind =
  | "session-status"
  | "turn-started"
  | "turn-ended"
  | "item"
  | "attention"
  | "attention-resolved"
  | "limits"
  | "receipt"
  | "edge.created"
  | "flow.state"
  | "workflow.state"
  | "task.state"
  | "reconcile.drift"
  | "files.revision"
  | (string & {});

export interface RuntimeProducer {
  kind: string;
  accountId?: string | null;
  eventKey?: string;
  hostEpoch?: number;
}

export interface RuntimeEffect {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
}

export interface RuntimePendingEffect extends RuntimeEffect {
  eventSeq: number;
}

export interface RuntimeEventInput {
  scope: RuntimeScopeInput;
  kind: string;
  payload: Record<string, unknown>;
  producer?: RuntimeProducer;
  producerKey?: string;
  operationId?: string;
  effect?: RuntimeEffect;
  occurredAt?: string;
  causationId?: string | null;
  correlationId?: string | null;
  /** Binds a session-scope event to the session row its writer read (#2515):
      the journal records it only while that row still has this revision. A
      writer that decides from a reading, with no host of its own behind the
      event, names the reading here so a row a new owner has published since
      is left as that owner wrote it. */
  expectedSessionRevision?: number | null;
  /** A delta folded from consecutive engine deltas names the text length of
      each one, oldest first; the last belongs to the sequence in its producer
      key and each earlier one to the sequence before. The journal keeps only
      the text after the sequence it already recorded, so a group that overlaps
      an earlier writer's append is recorded exactly once. */
  foldedTextLengths?: number[];
}

/** A fenced event met a session row that moved on after its writer read it. */
export class RuntimeSessionFenceError extends Error {
  readonly code = "session-fence";
}

export interface NormalizedRuntimeEventInput extends Omit<RuntimeEventInput, "scope" | "kind" | "producer"> {
  scope: RuntimeScope;
  kind: RuntimeEventKind;
  producer: RuntimeProducer;
}

export interface RuntimeEvent {
  schemaVersion: number;
  seq: number;
  eventId: string;
  scope: RuntimeScope;
  revision: number;
  kind: RuntimeEventKind;
  occurredAt: string;
  recordedAt: string;
  producer: RuntimeProducer;
  causationId: string | null;
  correlationId: string | null;
  payload: Record<string, unknown>;
}

export type RuntimeEnvelope<P = Record<string, unknown>> = Omit<RuntimeEvent, "payload"> & { payload: P };

export interface RuntimeAttentionRequest {
  title?: string;
  command?: string;
  tool?: string;
  detail?: string;
  question?: {
    header?: string;
    "prompt": string;
    options?: Array<{ label: string; description?: string; recommended?: boolean }>;
    multiSelect?: boolean;
    isOther?: boolean;
    isSecret?: boolean;
  };
  questions?: Array<{
    header?: string;
    "prompt": string;
    options?: Array<{ label: string; description?: string; recommended?: boolean }>;
    multiSelect?: boolean;
    isOther?: boolean;
    isSecret?: boolean;
  }>;
  protocol?: {
    engine: RuntimeEngine;
    method: string;
    questionId?: string;
    questionIds?: string[];
    questionOptions?: string[][];
    /** Digest of the full host-owned request used to expand indexed answers. */
    responseRef?: string;
    input?: Record<string, unknown>;
    actions?: import("./codexAttentionActions").CodexAttentionAction[];
  };
}

export interface RuntimeAttention {
  codexReceipt?: import("./codexRequestReceipt").CodexRequestReceipt;
  id: string;
  conversationId: string;
  kind: RuntimeAttentionKind;
  state: RuntimeAttentionState;
  unowned: boolean;
  createdAt: string;
  request: RuntimeAttentionRequest;
  isBlocking?: boolean;
  autoResolutionMs?: number | null;
  turnId?: string | null;
}

export interface RuntimeRetirementClaim {
  executorId: string;
  process: import("@/lib/processIdentity").ProcessIdentity;
}

/** The longest reason a failed delivery or launch keeps: room for a refusal
    code and the five processes it may name. */
export const DELIVERY_REASON_LIMIT = 1_200;

/** The journal's original refusal, retained beside the canonical settlement reason. */
export interface RuntimeDeliveryFailure { status: "failed" | "rejected"; reason: string | null }
export function normalizeRuntimeDeliveryFailure(value: unknown): RuntimeDeliveryFailure | undefined {
  if (!value || typeof value !== "object") return undefined;
  const failure = value as Partial<RuntimeDeliveryFailure>;
  return (failure.status === "failed" || failure.status === "rejected") && (failure.reason === null || typeof failure.reason === "string")
    ? { status: failure.status, reason: failure.reason?.slice(0, 2048) ?? null } : undefined;
}

export const INPUT_WINDOW_RECHECK_MS = 30_000;

export interface RuntimeOperationReceipt {
  /** Computed on read, without rewriting the queued receipt on a timer. */
  inputWindowOverdue?: true;
  redirectedTo?: { operationId: string; conversationId: string };
  /** Exclusive automatic teardown authority, held until actuation ends. */
  retirementClaim?: RuntimeRetirementClaim | null;
  nativeQueue?: {
    entryId: string;
    nativeSubmissionId: string | null;
    revision: number;
    dispatchedRevision: number | null;
    profilePolicy: "thread-at-dispatch";
  };
  operationId: string;
  /** The terminal attempt this operation replaces, when it was created by Retry. */
  retryOfOperationId?: string | null;
  /** Stable reducer identity used to replace the visible retry ancestor. */
  presentationOperationId?: string;
  /** Monotonic revision across every attempt sharing the presentation identity. */
  presentationRevision?: number;
  idempotencyKey: string;
  conversationId: string;
  kind: RuntimeOperationKind;
  /** Stop authorship, derived from the admitted idle fence or authenticated control actor. */
  origin?: "system" | "operator";
  /** Distinguishes an authenticated actor/fence from legacy inferred custody. */
  originAuthenticated?: true;
  status: RuntimeReceiptStatus;
  turnId?: string | null;
  queuePosition?: number | null;
  reason?: string | null;
  primaryFailure?: RuntimeDeliveryFailure;
  text?: string | null;
  /** A send may already have reached the engine. Retained across requeues;
      the current reason only describes the latest wait or transition. */
  deliveryUnverified?: boolean;
  /** Pending sends captured by the first kill admission, retained on replay. */
  pendingSendIds?: string[];
  imageCount?: number;
  /** The per-turn runtime settings snapshot a send/steer was admitted with
      (issue #499): the durable audit record that the selected model/effort/fast
      rode this exact message. Absent when the send carried no selection. */
  runtime?: RuntimeSendSettings;
  at: string;
  /** When the journal ADMITTED this operation, stamped once and never rewritten
      (issue #1213). `at` moves with every transition — a parked send that the
      queue bounces `delivering`→`queued` restarts it — so it cannot answer "how
      long has this message been waiting". Absent on receipts written before
      this field existed; readers fall back to `at`. */
  admittedAt?: string;
  /** Retry guidance from the durable delivery settlement. `verify-first`
      selects the explicit same-identity retry path for an unknown fate. */
  resend?: "not-needed" | "safe" | "verify-first";
  /** How a delivered message reached the engine, when it took more than a
      plain send. Never `steered`: an engine without steer (Copilot) delivers
      a message for a running turn by interrupt-and-resend. Recorded with the
      `delivering` transition that precedes the interrupt; null once withdrawn
      because the interrupt did not happen. */
  delivery?: RuntimeDeliveryMode | null;
  /** The running turn the delivery interrupted to make room for this one. */
  interruptedTurnId?: string | null;
  /** When a runtime switch has to have settled: its window from the turn boundary that first
      took it. Stamped with the first `applying` transition and kept through every later one,
      so neither the turn it waited for nor a restarted Viewer changes it. */
  settleBy?: string;
  revision: number;
}
export type RuntimeReceipt = RuntimeOperationReceipt;

/** A window annotation can be the sole transition since admission. A claim
 * followed by any requeue costs at least two revisions, even if it carries
 * the same wait reason. Keep older ambiguous receipts fenced. */
export function pristineJournalAdmission(receipt: {
  kind?: string; status: string; revision?: number; reason?: string | null; deliveryUnverified?: boolean;
} | null | undefined): boolean {
  if (!receipt || receipt.deliveryUnverified === true || receipt.reason === "delivery-auto-retry") return false;
  if (receipt.revision === 1) return receipt.status === "pending" || receipt.status === "queued";
  return receipt.revision === 2 && receipt.kind === "send" && receipt.status === "queued"
    && receipt.reason === "input-window-full" && receipt.deliveryUnverified === false;
}

/** `interrupt-then-turn-started`: the running turn was interrupted and this
    message started the next one (docs/design/copilot-engine.md 3.4). */
export type RuntimeDeliveryMode = "interrupt-then-turn-started";

/** What a receipt transition may record beside its status. */
export interface RuntimeTransitionDetails {
  turnId?: string | null;
  queuePosition?: number | null;
  reason?: string | null;
  /** Monotonic evidence of an earlier send without confirmation. */
  deliveryUnverified?: true;
  /** null withdraws a route recorded by an earlier transition. */
  delivery?: RuntimeDeliveryMode | null;
  interruptedTurnId?: string | null;
  /** See {@link RuntimeOperationReceipt.settleBy}. */
  settleBy?: string;
}

export interface RuntimeTransitionOptions {
  /** Canonical recipient evidence can resolve an uncertain message. Its
      acknowledgement competes with discard inside the journal transaction. */
  confirmedDelivery?: boolean;
  /** Competing transitions cannot release a live automatic teardown executor. */
  retirementClaim?: RuntimeRetirementClaim;
  /** Compare-and-set fence evaluated inside the journal write transaction. */
  fromStatuses?: readonly RuntimeReceiptStatus[];
  /** A dead-host failure is safe only while the admission remains unclaimed.
      Checked atomically against the journal receipt revision. */
  requirePristineAdmission?: boolean;
  /** A pristine recipient-expiry fence is refused when its admitted inject
      writer has been replaced. Checked with the receipt CAS in the journal. */
  preserveOnWriterReplacement?: boolean;
  /** Marks a terminal transition as owed a durable projection, inside the same
      write transaction that commits it (#1612). The caller is saying: the
      answer to this call is what carries the outcome into the delivery record,
      so the receipt has to outlive compaction until the projection is
      acknowledged — the acknowledgement is the one thing that can be lost
      while the outcome itself is already committed. A runtime host from before
      this option ignores it and retains nothing extra. */
  awaitProjection?: boolean;
}

export function runtimePresentationReceipt(receipt: RuntimeOperationReceipt): RuntimeOperationReceipt {
  if (!receipt.presentationOperationId || receipt.presentationRevision === undefined) return receipt;
  const {
    presentationOperationId,
    presentationRevision,
    ...durable
  } = receipt;
  return {
    ...durable,
    operationId: presentationOperationId,
    revision: presentationRevision,
  };
}

interface RuntimeCommandBase {
  kind: RuntimeOperationKind;
  conversationId: string;
  operationId?: string;
  idempotencyKey: string;
}

/** Per-turn runtime settings a send may carry (issue #390 decision record §10):
    the composer snapshots the conversation's selected model/effort/fast onto the
    send so a replay re-delivers with identical settings. Absent field = today's
    behaviour, keeping the durable format forward-compatible. */
/**
 * One canonical realtime transcript segment, projected to the browser (#1629).
 *
 * The app-server's own record of what was said, carried over the runtime bus so
 * the panel shows what the backend committed rather than only what one WebRTC
 * data channel happened to deliver.
 */
export interface RuntimeVoiceTranscriptSegment {
  segmentId: string;
  realtimeSessionId: string;
  role: "user" | "assistant";
  text: string;
  final: boolean;
}

export interface RuntimeSendSettings {
  model?: string;
  effort?: string;
  fast?: boolean;
  serviceTier?: string | null;
  serviceTierForTurn?: string | null;
}

export interface RuntimeSendCommand extends RuntimeCommandBase {
  /** `inject` is native Codex `thread/inject_items` (#1560): the operator's raw
      text is appended to the thread's model-visible input WITHOUT interrupting
      the running turn and WITHOUT starting one. It shares this command shape
      because it carries the same immutable payload, fence and authorship as a
      message — it is not a control — but it carries no `policy`: there is no
      interrupt to choose and no queue to fall back to. */
  kind: "send" | "steer" | "inject";
  text: string;
  images?: StructuredImageRef[];
  contentDigest?: string;
  /** Privacy revision that must still be current when a pipeline first prompt dispatches. */
  roleMemoryRevision?: string;
  /** context-or-queue chooses native context only when the active host can
   * bind that write to its live turn; otherwise it waits for idle. */
  policy?: "queue" | "context-or-queue" | "steer-if-active" | "steer-or-queue" | "interrupt-active";
  turnId?: string | null;
  /** Automatic continuation requires this same idle revision and writer at admission and execution. */
  onlyIfIdle?: RuntimeIdleKillFence;
  runtime?: RuntimeSendSettings;
  /** The Viewer card selected when this turn was submitted (#844). Admitted
      atomically with the text and never re-read afterwards, so board movement
      cannot rewrite what the operator was pointing at. Absent when the client
      offered none — an EXPLICIT empty selection is the `none` variant, which is
      present. */
  selectedContext?: SelectedContextRef;
  /** #1117: who authored this message, stamped by the admitting surface and
      carried on the durable send effect so delivery evidence (ledger record,
      structured-user marker) can say operator vs inter-agent. */
  origin?: MessageOrigin;
}

/**
 * A host's negotiated per-turn runtime-settings capability (issue #390 §7),
 * mirroring `imageInput`: whether it can honor a model/effort supplied on a
 * single send. A false axis drives an honest disabled-with-reason row in the
 * composer pill instead of a silent no-op.
 */
export interface RuntimeSettingsCapability {
  perTurnEffort: boolean;
  perTurnModel: boolean;
}

/** Model overrides require an observed native protocol/catalog capability.
 * Claude's stream broker retains its process-level profile. */
export function runtimeSettingsCapability(engine: RuntimeEngine, nativeTurnProfile = false): RuntimeSettingsCapability {
  return { perTurnEffort: engine === "codex", perTurnModel: engine === "codex" && nativeTurnProfile };
}

export interface RuntimeInterruptCommand extends RuntimeCommandBase {
  kind: "interrupt";
  turnId?: string | null;
  /** Authenticated caller, stamped by the admission surface. */
  origin?: MessageOrigin;
}

/** Automatic retirement is bound to one observed idle session revision and writer. */
export interface RuntimeIdleKillFence {
  revision: number;
  writerClaim: string;
  /** Explicitly fences the dead/unhosted registry fallback projection. */
  releasedSession?: true;
}

/** Engine recovery authority for one provider-cut attempt. Requires an idle fence. */
export interface RuntimeProviderRecoveryRef {
  pipelineId: string;
  stageId: string;
  attempt: number;
  turnTs: number;
  controlGeneration: string | null;
  /** Required for a parked refusal's original structured launch. */
  launchId?: string;
  /** Session and transcript are pinned so admission cannot retarget a newer generation. */
  sessionId?: string;
  transcriptPath?: string;
}

export function runtimeIdleKillMatches(
  session: RuntimeSession | null | undefined,
  key: RuntimeKillCommand["sessionKey"],
  fence: RuntimeIdleKillFence,
): boolean {
  if (!session || session.sessionKey.engine !== key.engine || session.sessionKey.sessionId !== key.sessionId
    || session.revision !== fence.revision || session.retirementBlocked === true) return false;
  const control = runtimeControlFacts(session);
  if (control.attentionPending) return false;
  return fence.releasedSession === true
    ? fence.writerClaim === "released-session" && session.writerClaim === null
      && (session.host === "dead" || session.host === "unhosted") && control.turn === "unknown" && control.turnId === null
    : session.host === "hosted" && control.idle && session.writerClaim === fence.writerClaim;
}

export interface RuntimeKillCommand extends RuntimeCommandBase {
  kind: "kill";
  /** Viewer-derived cohort; the first admission owns it across retries. */
  pendingSendIds?: string[];
  /** Viewer admission snapshot for an explicit conversation stop. Older and
      idle-only commands retain their single-generation fence. */
  targets?: RuntimeKillTarget[];
  /** Authenticated control authorship; an automatic recovery is system custody. */
  origin?: MessageOrigin;
  onlyIfIdle?: RuntimeIdleKillFence;
  providerRecovery?: RuntimeProviderRecoveryRef;
  sessionKey: { engine: RuntimeEngine; sessionId: string };
}

export interface RuntimeKillTarget {
  sessionId: string;
  claimEpoch: number | null;
  process: import("@/lib/processIdentity").ProcessIdentity | null;
}

export interface RuntimeReconfigureCommand extends RuntimeCommandBase {
  kind: "reconfigure";
  sessionKey?: { engine: RuntimeEngine; sessionId: string };
  model: string;
  effort: string;
  fast: boolean | null;
  accountId?: string;
  previousProfile?: { model: string | null; effort: string | null; fast: boolean | null; serviceTier?: string | null };
}

export type RuntimePendingReconfigure = Omit<RuntimeReconfigureCommand, "kind" | "operationId" | "conversationId" | "idempotencyKey" | "previousProfile"> & {
  operationId: string;
};

/**
 * A manual context compaction requested against one owned structured
 * generation (issue #862, extended by #1214). The command itself carries no
 * text and no images: it names a generation to compact and nothing else, so no
 * caller can smuggle a prompt through this channel. How the compaction then
 * reaches the engine is the host's business — the Codex host sends
 * `thread/compact/start`, the Claude host types `/compact` into the
 * conversation because its transport offers no control subtype.
 * `sessionKey` fences the compaction to the exact generation the caller was
 * looking at. There is deliberately no turn fence: a compaction is only ever
 * admitted against an idle generation, so any turn a caller could name would
 * already have made the request a `busy-turn` rejection.
 */
export interface RuntimeCompactCommand extends RuntimeCommandBase {
  kind: "compact";
  sessionKey: { engine: RuntimeEngine; sessionId: string };
}

/**
 * An engine's truthful support for one client-originated engine control, and
 * how far its outcome can be trusted. `confirmation` is the honest half:
 * `observed` means the engine reports completion on its own channel, while
 * `best-effort` means the control reaches the engine but its completion can
 * only be witnessed indirectly — and may not be witnessed at all.
 */
export interface RuntimeControlCapability {
  control: "compact";
  engine: RuntimeEngine;
  supported: boolean;
  confirmation?: "observed" | "best-effort";
  reason?: string;
}

/**
 * Both engines can compact; they differ in what the Viewer can promise about
 * the outcome (#1214).
 *
 * Codex app-server exposes `thread/compact/start` and reports completion
 * through the `contextCompaction` item lifecycle, so the receipt terminalizes
 * on the engine's own evidence. The Claude stream-json transport has no
 * compact subtype at all — `interrupt` and `can_use_tool` are the whole
 * control channel — so the host types `/compact` into the conversation, the
 * way the operator does in the terminal, and witnesses the outcome only if a
 * compaction boundary appears in the transcript. That is best-effort
 * confirmation, and it is stated rather than hidden: the alternative, refusing
 * to compact at all, leaves the operator with a full context window and a
 * button that lies about the engine.
 */
export function runtimeCompactCapability(engine: RuntimeEngine): RuntimeControlCapability {
  if (engine === "copilot" || engine === "antigravity") {
    return { control: "compact", engine, supported: false, reason: `the ${engine === "antigravity" ? "Antigravity" : "Copilot"} ACP host exposes no compact control` };
  }
  return engine === "codex"
    ? { control: "compact", engine, supported: true, confirmation: "observed" }
    : { control: "compact", engine, supported: true, confirmation: "best-effort" };
}

export interface RuntimeAnswerCommand extends RuntimeCommandBase {
  kind: "answer";
  attentionId: string;
  resolution: unknown;
  /** Who answered, stamped by the admission surface. Absent on answers
      journaled before it was recorded. */
  origin?: MessageOrigin;
}

export interface RuntimeSpawnCommand extends RuntimeCommandBase {
  kind: "spawn";
  engine: RuntimeEngine;
  cwd: string;
  "prompt": string;
  images?: StructuredImageRef[];
  contentDigest?: string;
  roleMemoryRevision?: string;
  accountId?: string | null;
  parentConversationId?: string | null;
  sessionId?: string | null;
}

export type RuntimeOperationCommand = RuntimeSendCommand | RuntimeInterruptCommand | RuntimeAnswerCommand | RuntimeKillCommand | RuntimeSpawnCommand | RuntimeReconfigureCommand | RuntimeCompactCommand | NativeQueueCommand;

export interface RuntimeOperationResult {
  operationId: string;
  receipt: RuntimeOperationReceipt;
  replayed: boolean;
}

export interface RuntimeRetryOptions {
  requireHostedConversationId?: string;
}

export type RuntimeDeliveryAction = "discard" | "retry";

export interface RuntimeDeliveryActionClaim {
  operationId: string;
  winner: RuntimeDeliveryAction;
  replayed: boolean;
}

export class RuntimeIdempotencyConflictError extends Error {
  readonly code = "idempotency-conflict";
}

export interface RuntimeEdge {
  id: string;
  kind: string;
  parentConversationId: string;
  childConversationId: string;
  createdByOperationId?: string | null;
  revision: number;
  createdAt: string;
}

export interface RuntimeDrift {
  conversationId: string;
  evidence: string;
  at: string;
}

export interface RuntimeHostDiagnostics {
  executable: string;
  version: string | null;
  nativeQueue: boolean;
  queueCapability: "unknown" | "supported" | "unsupported";
  /** Whether this host generation can append model-visible input without a turn
      (#1560). `unknown` is fail-closed: the composer offers no injection action
      and an admitted one is refused rather than delivered as a steer. */
  injectCapability: "unknown" | "supported" | "unsupported";
  authRecovery: "unknown" | "started" | "completed-unverified";
  protocol?: {
    schemaVersion: string;
    schemaDigest: string;
    experimentalApi: boolean;
    provider: { webSearch: boolean; imageGeneration: boolean } | null;
    models: Array<{ id: string; inputModalities: string[] }>;
    modelsTruncated?: boolean;
    anomalies: number;
    /** Set when the executable has no pin of its own and runs under
        `schemaVersion` because its generated schema extends that pin additively. */
    unpinnedCli?: { cliVersion: string; cliSchemaDigest: string };
  };
}

export interface RuntimeInjectionBinding {
  threadId: string;
  accountId: string | null;
  writerClaim: string;
}

export interface RuntimeWriterStatus {
  sessionKey: { engine: RuntimeEngine; sessionId: string };
  writerClaim: string;
  host: RuntimeHostAxis;
  turn: RuntimeTurnAxis;
  activeTurnId: string | null;
}

export interface RuntimeSession {
  /** Sticky dispatch evidence survives compaction of the turn event pair. */
  nativeTurnSeen?: true;
  /** Unsettled native admissions, retained independently of events and display
      receipts. Only a matching terminal from the recorded writer clears one.
      Absence or null means the journal predates this custody checkpoint. */
  nativeTurnClaims?: Array<{
    sessionKey: RuntimeSession["sessionKey"];
    writerClaim: string | null;
    turnId: string | null;
    revision: number;
  }> | null;
  /** Fresh keyed session reads derive this from all open operations and native
      queue entries. Absence is insufficient evidence for automatic retirement. */
  retirementBlocked?: boolean;
  /** Structured writer identity published with this session generation. */
  writerClaim?: string | null;
  /** What the row's writer last published: its session key, its fence and the
      three status fields it left on the row. Set only by a publication that
      names a writer and carries all three; every other write keeps it, so the
      statement stays that writer's whatever a later write did to the row's own
      status. The update drain reads it while the row still carries the same
      fence (docs/design/update-drain-liveness.md, R5). */
  writerStatus?: RuntimeWriterStatus;
  diagnostics?: RuntimeHostDiagnostics;
  conversationId: string;
  sessionKey: { engine: RuntimeEngine; sessionId: string };
  hostKind: RuntimeHostKind;
  host: RuntimeHostAxis;
  turn: RuntimeTurnAxis;
  provenance: RuntimeProvenance;
  revision: number;
  attentionIds: string[];
  recentReceipts: RuntimeOperationReceipt[];
  accountId: string | null;
  parentConversationId: string | null;
  flowId: string | null;
  workflowId: string | null;
  cwd: string | null;
  artifactPath: string | null;
  /** `steerMode: "interrupt"` marks an engine without steer whose steer is
      delivered by interrupt-and-resend (Copilot). */
  capabilities: { steer: boolean; steerMode?: "interrupt"; structuredAttention: boolean; nativeQueue?: boolean; inject?: boolean; imageInput?: RuntimeImageCapability; runtimeSettings?: RuntimeSettingsCapability };
  activeTurnId: string | null;
  pendingReconfigure?: RuntimePendingReconfigure | null;
  drift?: RuntimeDrift | null;
  /** In-flight assistant text accumulated from live `delta` events, rendered
      as a streaming bubble until the transcript materializes the item. */
  liveTurn?: RuntimeLiveTurn | null;
  /** Canonical terminal assistant items retained independently from the
      bounded live UI projection until Live Mode acknowledges delivery. */
  voiceDeliveries?: RuntimeVoiceDelivery[];
  /** Bodies omitted only on the opted-in browser summary; hydrate before voice reconciliation. */
  voiceDeliverySnapshotRevision?: number;
  /** The canonical realtime transcript this session has published (#1629), as a
      bounded tail. Distinct from `voiceDeliveries`, which is worker output being
      spoken INTO the call. */
  voiceTranscript?: RuntimeVoiceTranscriptSegment[];
  /** Bumped by every native `thread/queue/changed` (#1629); the signal a queue
      reader refreshes on, never the queue itself. */
  nativeQueueRevision?: number;
  /** Bounded durable tombstones prevent terminal-event replay from recreating
      deliveries already acknowledged by Live Mode. */
  acknowledgedVoiceDeliveryIds?: string[];
}

export interface ScopedEntity<T> {
  revision: number;
  value: T;
}

export interface RuntimeSnapshot {
  workspaceCursor?: string;
  schemaVersion: number;
  snapshotSeq: number;
  retentionFloorSeq: number;
  serverTime: string;
  runtime: { hostEpoch: number; health: string };
  filesRevision: number;
  sessions: RuntimeSession[];
  attentions: RuntimeAttention[];
  recentOperations: RuntimeOperationReceipt[];
  edges: RuntimeEdge[];
  flows: ScopedEntity<Flow>[];
  workflows: ScopedEntity<Workflow>[];
  tasks: ScopedEntity<BoardTask>[];
  deployments: ViewerDeploymentStatus[];
}

export type ViewerDeploymentPhase =
  | "admitted"
  | "building"
  | "candidate-starting"
  | "candidate-health"
  | "promoting"
  | "post-promotion-health"
  | "host-handoff"
  | "rolling-back"
  | "succeeded"
  | "rolled-back"
  | "failed";

export interface ViewerMcpRuntimeIdentity {
  source: "legacy" | "managed";
  revision: string;
  releaseId: string | null;
  artifactDigest: string;
  stagedAt: string | null;
}

export interface ViewerMcpRuntimePublicationEvidence extends ViewerMcpRuntimeIdentity {
  action: "activate" | "restore";
  publishedAt: string;
  durable: true;
  /** What the SQLite hot-state hand-over did during an activate promote: the
      incumbent's release outcome and how long activation took (#1216). Absent
      on releases that never ran one. */
  hotStateHandOver?: string;
}

export interface ViewerDeploymentMcpRuntimeStatus {
  candidate: ViewerMcpRuntimeIdentity | null;
  previous: ViewerMcpRuntimeIdentity | null;
  publications: ViewerMcpRuntimePublicationEvidence[];
  health: ViewerMcpRuntimeHealthEvidence[];
}

export interface ViewerReleaseIdentity {
  image: string;
  container: string;
  endpoint: string;
  revision: string;
  hotStateBackend?: "sqlite-v1";
  mcpRuntime?: ViewerMcpRuntimeIdentity;
  /** The candidate was built under the per-artifact evidence protocol. */
  artifactEvidence?: boolean;
}

/** What one refused probe read actually answered. `calls` says which read
    failed; without this the deployment record cannot say why, and the tool's
    own account of the refusal dies with the candidate (#790). Bounded and
    redacted at the point of capture, like `containerLog`. */
export interface ViewerMcpRuntimeCallFailure {
  tool: string;
  /** The MCP failure envelope's code, when the refusal carried one. */
  code?: string;
  /** The refusal text, single-line, redacted and length-bounded. */
  error: string;
}

export interface ViewerMcpRuntimeHealthEvidence {
  checkedAt: string;
  revision: string;
  artifactDigest: string;
  processReady: boolean;
  tools: string[];
  calls: {
    deploymentStatus: boolean;
    boardSnapshot: boolean;
  };
  /** Every read that did not answer `ok`, in call order. Absent when they all
      passed. */
  callFailures?: ViewerMcpRuntimeCallFailure[];
  ok: boolean;
  detail?: string;
}

export interface ViewerMcpRuntimeReconciliation {
  publication: ViewerMcpRuntimePublicationEvidence;
  health: ViewerMcpRuntimeHealthEvidence;
}

/** What one runtime-host rehearsal saw (#1254). The Viewer and the runtime
    host run under the same Bun, and only the Viewer was ever verified before a
    runtime change was promoted; this is the host's half of that answer. */
export interface ViewerRuntimeHostSuccessionEvidence {
  /** How long the first generation took to hold the stable listener. */
  predecessorReadyMs: number;
  /** How long the successor took to hold it after the predecessor exited. */
  successorTookOverMs: number;
  completed: boolean;
}

/** How one endpoint answered while it was held under observation. */
export interface ViewerRuntimeHostProbeEvidence {
  polls: number;
  answered: number;
  /** Polls whose caller vanished mid-answer, the write that took #1254 down. */
  abandoned: number;
}

/** The bounded observation window the handed-over endpoints were held under. */
export interface ViewerRuntimeHostListenerEvidence extends ViewerRuntimeHostProbeEvidence {
  windowMs: number;
}

export interface ViewerRuntimeHostHealthEvidence {
  checkedAt: string;
  /** The interpreter that was exercised, as it reported itself. */
  runtime: string;
  succession: ViewerRuntimeHostSuccessionEvidence;
  /** The stable endpoint the succession handed over. */
  listener: ViewerRuntimeHostListenerEvidence;
  /** The runtime socket, whose answers are the large ones. */
  socket: ViewerRuntimeHostProbeEvidence;
  /** The rollback the successor carried out at boot, when the rehearsal
      staged one (docs/design/rename-delegatus.md §6.6). */
  recovery?: ViewerRuntimeHostRecoveryEvidence;
  ok: boolean;
  detail?: string;
  /** Bounded tail of the failing generation's own output. */
  log?: string[];
}

/** A runtime-host rollback across the two Docker spellings: the generation that
    served under one name failed, and the retained one under the other name
    found it, stopped it and removed it. */
export interface ViewerRuntimeHostRecoveryEvidence {
  /** The generation the rollback kept; the host that did the work ran as it. */
  retained: RuntimeHostGenerationIdentity;
  /** The generation that failed, which the retained one stopped and removed. */
  failed: RuntimeHostGenerationIdentity;
  /** Every Docker call a generation made, in order, as the stub on its PATH
      recorded it. */
  docker: string[];
}

export interface RuntimeHostGenerationIdentity {
  image: string;
  revision: string;
  container: string;
}

export type ViewerRuntimeHostStartupPhase =
  | "fence-waiting"
  | "fence-acquired"
  | "journal-open"
  | "handoff-cleanup-complete"
  | "consumers-recovered"
  | "socket-listening"
  | "ready";

export interface ViewerRuntimeHostStartupPhaseEvidence {
  phase: ViewerRuntimeHostStartupPhase;
  recordedAt: string;
  generation: RuntimeHostGenerationIdentity;
  pid: number;
  startIdentity: string;
  hostEpoch: number;
}

export interface ViewerRuntimeHostProbeReceipt {
  checkedAt: string;
  requestId: string;
  responseId: string;
  elapsedMs: number;
}

/** Success evidence written only by the generation that took the singleton
    fence and answered an external framed request with its exact identity. */
export interface ViewerRuntimeHostHandoffEvidence {
  generation: RuntimeHostGenerationIdentity;
  pid: number;
  startIdentity: string;
  hostEpoch: number;
  phases: ViewerRuntimeHostStartupPhaseEvidence[];
  probe: ViewerRuntimeHostProbeReceipt;
}

export type ViewerHealthProbeName = "root" | "authenticated" | "unauthorized" | "capability";

/** One readiness request, kept with what the gate asked for. A failed candidate
    is retired before anyone can inspect it, so this record is the whole account
    of the probe that is left afterwards (#790). */
export interface ViewerHealthProbeObservation {
  name: ViewerHealthProbeName;
  url: string;
  /** `0` means no response arrived; `error` then names the transport failure. */
  status: number;
  elapsedMs: number;
  /** What a passing candidate would have answered. */
  expected: string;
  /** Whether this request met `expected`. */
  ok: boolean;
  error?: string;
  /** Bounded single-line body excerpt, kept only when the observation failed. */
  body?: string;
}

/** How much waiting the readiness loop actually spent, so a timeout can be told
    apart from an answer the gate rejected. */
export interface ViewerHealthReadiness {
  attempts: number;
  maxAttempts: number;
  delayMs: number;
  elapsedMs: number;
  /** The first attempt's detail, present only when the symptom changed. */
  firstDetail?: string;
}

export interface ViewerHealthEvidence {
  /** Cold provisioning verified through the candidate's served bundle. */
  provisioning?: { ok: boolean; workerEntry?: string; runtime?: string; readyFrame?: boolean };
  checkedAt: string;
  endpoint: string;
  processReady: boolean;
  rootStatus: number;
  authenticatedStatus: number | null;
  unauthorizedStatus: number | null;
  assets: Array<{ path: string; status: number }>;
  observations?: ViewerHealthProbeObservation[];
  readiness?: ViewerHealthReadiness;
  /** Bounded tail of the candidate's own output, read before it is retired. */
  containerLog?: string[];
  mcpRuntime?: ViewerMcpRuntimeHealthEvidence;
  /** The candidate image's runtime host, rehearsed before promotion (#1254). */
  runtimeHost?: ViewerRuntimeHostHealthEvidence;
  /** The candidate's registry and projection performance against retained
      history, measured before promotion (#2761). */
  performance?: CandidatePerformanceEvidence;
  artifactPerformance?: { expected: false } | {
    expected: true; revision: string; tree: string; measuredImage: string; candidateImage: string;
    scenarioVersion: number; producerRunId: number; notes?: CandidateTimingChange[];
  };
  localChecks?: {
    readiness?: CandidateLocalCheck;
    storage?: CandidateLocalCheck;
    board?: CandidateLocalCheck | null;
    timing?: CandidateRehearsalOutcome["timing"];
    rollback?: CandidateLocalCheck;
    handoff?: CandidateLocalCheck & { completed: number | null; total: number | null };
    rehearsal?: { attempts: CandidateRehearsalOutcome["attempts"]; copyCpuSeconds: number };
  };
  retry?: ViewerDeploymentRetry;
  ok: boolean;
  detail?: string;
}

export interface ViewerDeploymentRetry {
  reason: "artifact-evidence" | "candidate-rehearsal";
  after: string;
}

export class CandidateBuildRefusal extends Error {
  constructor(message: string, readonly retry?: ViewerDeploymentRetry) { super(message); }
}

export interface ViewerDeploymentOwner {
  pid: number;
  startIdentity: string | null;
}

/** Native checkout recovery is observed independently of release health. */
export interface DeploymentWorkItem {
  conversationId: string | null;
  hostKey: string | null;
  stage: { pipelineId: string; stageId: string | null; attempt: number | null } | null;
  owner: "structured startup" | "pipeline controller" | "review flow" | "operator";
  state: "recovered" | "owed" | "given_up" | "closed";
  /** Identifies an unresolved row across preview reordering and late recovery. */
  rowId?: string;
  reason: string;
}

export interface DeploymentWorkVerdict {
  noRestart?: true;
  state: "observing" | "recovered" | "needs_decision" | "closed";
  cutAt: string;
  deadlineAt: string;
  settledAt: string | null;
  recovered: number;
  owed: number;
  givenUp: number;
  closed?: number;
  inventoryError?: string;
  /** Status replies expand the stored preview to every counted identity, unresolved first. */
  items: DeploymentWorkItem[];
  /** Relative to the installation state directory. */
  inventory: string;
}

export interface ViewerDeploymentStatus {
  protectedWork?: DeploymentWorkVerdict;
  /** Live adapter observation; does not authorize readiness or terminal state. */
  servingProgress?: string;
  /** Request keys that joined this deployment while it was already active. */
  idempotencyKeys?: string[];
  /** Exact requested revision paired with each joined checkout key. */
  idempotencyRequests?: Array<{ idempotencyKey: string; requestedRevision: string }>;
  deploymentId: string;
  idempotencyKey: string;
  requestedRevision: string;
  revision: string;
  phase: ViewerDeploymentPhase;
  terminal: boolean;
  candidate: ViewerReleaseIdentity | null;
  previous: ViewerReleaseIdentity | null;
  mcpRuntime: ViewerDeploymentMcpRuntimeStatus;
  health: ViewerHealthEvidence[];
  /** Captured before rollback retires the candidate container. */
  candidateLog?: string[];
  candidateLogError?: string;
  runtimeHostHandoff?: ViewerRuntimeHostHandoffEvidence;
  error: string | null;
  retryReason?: ViewerDeploymentRetry["reason"];
  retryAfter?: string;
  owner: ViewerDeploymentOwner;
  createdAt: string;
  updatedAt: string;
  revisionNumber: number;
}

/** A durable admission refusal: the key is fenced before this is reported. */
export class DeploymentAdmissionClosedError extends Error {
  readonly code = "deploy_not_admitted";
  constructor() { super("Deployment was not admitted; this request key is permanently closed."); }
}

export interface ViewerDeploymentRequest {
  /** Settle the original key without ever starting a deployment. */
  reconcileOnly?: boolean;
  /** Resolve this SHA on the tracked branch, including full-length requests. */
  trackedRevision?: string;
  /** A deployer launch can admit only its granted immutable commit. */
  approvedRevision?: string;
  revision?: string;
  /** A branch of the canonical repository (`refs/heads/<branch>`), resolved to
      its exact commit by the host adapter (#1033). Takes precedence over
      `revision` when both are present. */
  ref?: string;
  idempotencyKey: string;
}

export interface ViewerDeploymentListOptions {
  limit?: number;
  cursor?: string;
  compact?: boolean;
}

export interface ViewerDeploymentSummary {
  protectedWork?: DeploymentWorkVerdict;
  deploymentId: string;
  phase: ViewerDeploymentPhase;
  sha: string;
  terminal: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  /** Adapter notice, including an explicit result when nothing restarted. */
  servingProgress?: string;
}

export interface ViewerDeploymentList {
  deployments: Array<ViewerDeploymentStatus | ViewerDeploymentSummary>;
  nextCursor: string | null;
  hasMore: boolean;
  /** Older hosts expose only their retained snapshot window. */
  legacySnapshot?: true;
}

export function viewerDeploymentListLimit(limit?: number): number {
  return typeof limit === "number" && Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 25;
}

/** Stable keyset cursor; creation time is immutable across deployment updates. */
export function viewerDeploymentListCursor(startedAt: number, id: string, legacySnapshot = false): string {
  return Buffer.from(JSON.stringify([2, startedAt, id, ...(legacySnapshot ? ["snapshot"] : [])])).toString("base64url");
}

/** A v1 cursor carries a key from the rounded julianday ordering; continuing
    it under exact milliseconds can skip a row, so paging restarts instead. */
export const VIEWER_DEPLOYMENT_CURSOR_RESTART = "deployment list cursor predates exact-time ordering; restart pagination";

/** The fourth field marks v1 cursors that predate exact-time SQLite ordering. */
export function parseViewerDeploymentListCursor(cursor?: string): [number, string, boolean, boolean] | null {
  if (cursor === undefined) return null;
  try {
    if (typeof cursor !== "string" || cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (!Array.isArray(value) || (value.length !== 3 && !(value.length === 4 && value[3] === "snapshot")) || (value[0] !== 1 && value[0] !== 2) || !Number.isSafeInteger(value[1])
      || typeof value[2] !== "string" || !value[2] || value[2].length > 512) throw new Error();
    return [value[1], value[2], value[3] === "snapshot", value[0] === 1];
  } catch { throw new Error("deployment list cursor is invalid"); }
}

/** One keyset page of an in-memory ledger, newest first: the snapshot of an
    older host and the ledger of a checkout install page the way the host's
    journal does. */
export function viewerDeploymentPage(rows: ViewerDeploymentStatus[], limit: number, cursor: [number, string, boolean, boolean] | null,
  compact = false, legacySnapshot = false): Pick<ViewerDeploymentList, "deployments" | "nextCursor" | "hasMore"> {
  const after = rows.slice()
    .sort((a, b) => viewerDeploymentStartedAt(b) - viewerDeploymentStartedAt(a) || b.deploymentId.localeCompare(a.deploymentId))
    .filter(row => !cursor || viewerDeploymentStartedAt(row) < cursor[0]
      || (viewerDeploymentStartedAt(row) === cursor[0] && row.deploymentId < cursor[1]));
  const page = after.slice(0, limit);
  const last = page.at(-1);
  return { deployments: compact ? page.map(viewerDeploymentSummary) : page,
    hasMore: after.length > limit,
    nextCursor: after.length > limit && last ? viewerDeploymentListCursor(viewerDeploymentStartedAt(last), last.deploymentId, legacySnapshot) : null };
}

export function viewerDeploymentStartedAt(row: ViewerDeploymentStatus): number {
  const created = Date.parse(row.createdAt);
  const updated = Date.parse(row.updatedAt);
  return Number.isFinite(created) ? created : Number.isFinite(updated) ? updated : -8640000000000000;
}

export function compactViewerDeploymentError(error: string | null): string | null {
  return error == null ? null : error.length > 300 ? error.slice(0, 300) + "…" : error;
}

export function viewerDeploymentSummary(row: ViewerDeploymentStatus): ViewerDeploymentSummary {
  return { deploymentId: row.deploymentId, phase: row.phase, sha: row.revision, terminal: row.terminal,
    startedAt: row.createdAt ?? null, finishedAt: row.terminal ? row.updatedAt ?? null : null,
    error: compactViewerDeploymentError(row.error),
    ...(row.protectedWork ? { protectedWork: row.protectedWork } : {}),
    ...(row.servingProgress ? { servingProgress: compactViewerDeploymentError(row.servingProgress)! } : {}) };
}

export type ViewerDeploymentReceipt =
  | { state: "accepted"; deploymentId: string; revision: string; replayed: boolean }
  | { state: "busy"; deploymentId: string; revision: string };

export interface RuntimeReplay {
  reset: boolean;
  floorSeq: number;
  events: RuntimeEvent[];
}

export const RUNTIME_SNAPSHOT_INACTIVE_SESSION_LIMIT = 128;
export type SessionHead = Pick<RuntimeSession, "conversationId" | "revision"> & { inactive: number };

export interface RuntimeSocketRequest {
  /** Opt in to serial reuse; older listeners close after the answer. */
  keepAlive?: boolean;
  id: string;
  method: "runtime-host-health" | "files-revision" | "session-read" | "launch-dispatch-evidence" | "startup-session-evidence" | "snapshot" | "events" | "wait" | "append" | "append-session-fenced" | "operation" | "command" | "guarded-command" | "staged-launch-command" | "operation-status" | "operation-delivery-action" | "operation-retry" | "effect-batch" | "operation-transition" | "operation-transition-pristine" | "operation-transition-pristine-recipient" | "operation-confirm-delivery" | "operation-projection-ack" | "producer-cursor" | "viewer-deployment-request" | "viewer-deployment-tracked" | "viewer-deployment-reconcile" | "viewer-deployment-read" | "viewer-deployment-list" | "viewer-deployment-find" | "viewer-deployment-cancel" | "mcp-health-probe-admission" | "native-queue-read" | "native-queue-transition" | "native-queue-settle-compacted";
  params?: Record<string, unknown>;
}

export interface RuntimeSocketResponse {
  /** The listener accepted serial reuse for this connection. */
  keepAlive?: boolean;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
}

const KIND_ALIASES: Record<string, RuntimeEventKind> = {
  "host.connected": "session-status",
  "host.disconnected": "session-status",
  "host.degraded": "session-status",
  "session.status": "session-status",
  "turn.started": "turn-started",
  "turn.completed": "turn-ended",
  "turn.interrupted": "turn-ended",
  "turn.recovery-needed": "session-status",
  "item.started": "item",
  "item.completed": "item",
  "attention.requested": "attention",
  "attention.resolved": "attention-resolved",
  "operation.receipt": "receipt",
  "flow.ready": "flow.state",
};

export function canonicalRuntimeKind(kind: string): RuntimeEventKind {
  return KIND_ALIASES[kind] ?? kind;
}

export function runtimeScope(type: RuntimeScopeKind, id: string): RuntimeScope {
  if (!RUNTIME_SCOPE_KINDS.includes(type)) throw new Error("runtime scope type is invalid");
  if (!id || id.length > 200 || id.includes(":") || /\s/.test(id)) throw new Error("runtime scope id is invalid");
  return { type, id };
}

export function parseRuntimeScope(scope: RuntimeScopeInput): RuntimeScope {
  if (typeof scope !== "string") return runtimeScope(scope.type, scope.id);
  const separator = scope.indexOf(":");
  if (separator < 1) throw new Error("runtime event scope is invalid");
  const type = scope.slice(0, separator) as RuntimeScopeKind;
  if (!RUNTIME_SCOPE_KINDS.includes(type)) throw new Error("runtime event scope is invalid");
  return runtimeScope(type, scope.slice(separator + 1));
}

export function runtimeScopeKey(scope: RuntimeScopeInput): RuntimeScopeString {
  const parsed = parseRuntimeScope(scope);
  return `${parsed.type}:${parsed.id}`;
}

function compatibilityPayload(input: RuntimeEventInput, kind: RuntimeEventKind): Record<string, unknown> {
  const payload = { ...input.payload };
  if (kind === "session-status") {
    if (input.kind === "host.connected") Object.assign(payload, { host: "hosted", provenance: "structured" });
    if (input.kind === "host.disconnected") Object.assign(payload, { host: "recovering", turn: "unknown", provenance: "replayed" });
    if (input.kind === "host.degraded") Object.assign(payload, { host: "unhosted", turn: "unknown", provenance: "derived" });
    if (input.kind === "turn.recovery-needed") Object.assign(payload, { turn: "unknown", host: "recovering", provenance: "replayed" });
  }
  if (kind === "turn-ended" && input.kind === "turn.interrupted" && payload.outcome === undefined) payload.outcome = "interrupted";
  if (kind === "item" && payload.phase === undefined) payload.phase = input.kind.endsWith("started") ? "started" : "completed";
  return payload;
}

export function normalizeRuntimeEventInput(input: RuntimeEventInput): NormalizedRuntimeEventInput {
  const kind = canonicalRuntimeKind(input.kind);
  const producer: RuntimeProducer = {
    kind: input.producer?.kind ?? "viewer-compat",
    ...(input.producer?.accountId !== undefined ? { accountId: input.producer.accountId } : {}),
    ...(input.producer?.hostEpoch !== undefined ? { hostEpoch: input.producer.hostEpoch } : {}),
    ...((input.producer?.eventKey ?? input.producerKey) ? { eventKey: input.producer?.eventKey ?? input.producerKey } : {}),
  };
  return {
    ...input,
    scope: parseRuntimeScope(input.scope),
    kind,
    payload: compatibilityPayload(input, kind),
    producer,
  };
}

/** Viewer identity remains stable across host and artifact replacement. */
export function viewerConversationId(engine: RuntimeEngine, transcriptPath: string): string {
  if (!transcriptPath) throw new Error("transcript path is required for a Viewer conversation id");
  return `${engine}_${createHash("sha256").update(transcriptPath).digest("hex").slice(0, 24)}`;
}

export function newOperationId(): string {
  return `op_${randomUUID()}`;
}

export function axesForEvent(current: RuntimeSessionAxes, event: Pick<RuntimeEventInput, "kind" | "payload">): RuntimeSessionAxes {
  const next = { ...current };
  const normalized = normalizeRuntimeEventInput({ ...event, scope: runtimeScope("system", "axes") });
  if (normalized.kind === "session-status") {
    const host = normalized.payload.host;
    if (host === "registering" || host === "hosted" || host === "recovering" || host === "unhosted" || host === "conflict" || host === "dead") next.host = host;
    const turn = normalized.payload.turn;
    if (turn === "unknown" || turn === "idle" || turn === "running" || turn === "interrupt_requested") next.turn = turn;
    const provenance = normalized.payload.provenance;
    if (provenance === "structured" || provenance === "derived" || provenance === "replayed") next.freshness = provenance;
  }
  if (normalized.kind === "turn-started") next.turn = "running";
  if (normalized.kind === "turn-ended") next.turn = "idle";
  if (normalized.kind === "attention") {
    const kind = normalized.payload.kind;
    next.attention = kind === "approval" || kind === "permission" || kind === "question" || kind === "waiting_heuristic" ? kind : "question";
  }
  if (normalized.kind === "attention-resolved") next.attention = "none";
  return next;
}

/** The serialized payload budget of every event without a canonical voice response. */
export const RUNTIME_EVENT_PAYLOAD_LIMIT_BYTES = 16 * 1024;

export function assertRuntimeEvent(input: RuntimeEventInput): void {
  if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) throw new Error("runtime event payload is invalid");
  const normalized = normalizeRuntimeEventInput(input);
  if (!/^[a-z][a-z0-9._-]{1,120}$/.test(normalized.kind)) throw new Error("runtime event kind is invalid");
  const payloadBytes = Buffer.byteLength(JSON.stringify(normalized.payload));
  const carriesCanonicalVoiceResponse = normalized.kind === "item"
    && normalized.payload.voiceResponse !== null
    && typeof normalized.payload.voiceResponse === "object";
  const payloadLimit = carriesCanonicalVoiceResponse ? 16 * 1024 * 1024 : RUNTIME_EVENT_PAYLOAD_LIMIT_BYTES;
  if (payloadBytes > payloadLimit) {
    throw new Error(carriesCanonicalVoiceResponse
      ? "runtime terminal response payload exceeds 16 MiB"
      : "runtime event payload exceeds 16 KiB");
  }
  const folded = input.foldedTextLengths;
  if (folded !== undefined && (normalized.kind !== "delta" || typeof normalized.payload.text !== "string"
    || !Array.isArray(folded) || folded.length === 0 || folded.length > payloadLimit
    || folded.some((length) => !Number.isSafeInteger(length) || length < 0)
    || folded.reduce((total, length) => total + length, 0) !== normalized.payload.text.length)) {
    throw new Error("runtime folded delta lengths are invalid");
  }
}

/** Identity precedence matches snapshot admission: conversation first, artifact fallback. */
export interface RuntimeSessionRead {
  conversationId?: string;
  artifactPath?: string;
}

export const STARTUP_SESSION_VERSION_BATCH = 128;
export type StartupRuntimeSession = Pick<RuntimeSession, "conversationId" | "host" | "turn" | "recentReceipts">;
export type RuntimeStartupOperationCursor = { eventSeq: number; rowId: number };
export interface RuntimeStartupSessionEvidence {
  generation: string;
  version: string;
  effectsVersion: string;
  sessions: (number | null)[];
  evidence?: StartupRuntimeSession | null;
  pendingOperations?: RuntimeOperationReceipt[];
  pendingOperationsNext?: RuntimeStartupOperationCursor;
}
