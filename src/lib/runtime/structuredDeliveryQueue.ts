import { CLAUDE_BACKGROUND_TURN_PREFIX } from "./claudeNativeDelivery";
import { createHash } from "node:crypto";
import { hostControlFactsFromHealth, sameHostControlRoute, type HostControlFacts } from "@/lib/agentState/control";
import { DELIVERY_ATTEMPT_LIMIT } from "@/lib/accounts/migration/contracts";
import type { ConfirmedSendEvidence } from "./confirmedSend";
import { operatorResumeDeadline, protectedOrphanWorking, resumingHere, SEND_LOST_REASON, SEND_SETTLEMENT_WINDOW_MS } from "./sendSettlement";
import { DELIVERY_NEVER_HANDED_OVER, DELIVERY_UNVERIFIED_AFTER_ACTUATION, INJECTION_UNVERIFIED_AFTER_ACTUATION } from "./unverifiedDeliveryReasons";
import { withHostStopOrigin } from "./hostExit";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { composeBatch, type InboxMember } from "./inboxBatch";
import type { SeatRecipientVerdict } from "@/lib/orchestrator/seatChannel";
import { blockingHostActivityFlags } from "./hostActivityFlags";
import { NativeQueueProtocolRefusal } from "./nativeCodexQueue";
import { RetryBackoff } from "./retryBackoff";
import { hedgedRead } from "./hedgedRead";
import { isRuntimeHostTransportFailure } from "./client";
import { REGISTRY_WRITER_BUSY } from "@/lib/agent/registry";
import type { NativeQueueCommand } from "./nativeQueueContracts";
import type { NativeQueueExecution } from "./nativeQueueExecutor";
import { parseRuntimeCommand, parseRuntimeIdleKillFence, parseRuntimeKillTargets, parseRuntimeProviderRecoveryRef, parseRuntimeSendSettings } from "./commands";
import { withConversationActuation, type ActuationLease } from "@/lib/deliveryActuation";
import { parseSelectedContextRef, type SelectedContextRef } from "@/lib/selection/selectedContext";

import { parseMessageOrigin, type MessageOrigin } from "./messageOrigin";
import { relayBinding } from "@/lib/monitor/legatusRelay";
import { SEAT_QUOTA_RECOVERY_ROLE } from "./recoveryNotices";
import { CHECKOUT_MERGER_OPERATION_PREFIX } from "./checkoutMergerRecovery";
import type { RuntimeKillTarget, RuntimeRetirementClaim, RuntimeTransitionOptions, RuntimeInjectionBinding, RuntimeSendSettings, RuntimeTransitionDetails } from "./contracts";
import { DELIVERY_REASON_LIMIT, INPUT_WINDOW_RECHECK_MS, pristineJournalAdmission, MODEL_CHANGE_AWAITS_CONTEXT } from "./contracts";
import { captureProcessIdentity, processIdentityProvenDead, sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { evidenceAgrees, readEvidence, readEvidenceSync, readEvidenceWithin, readOptionalEvidence, type Evidence } from "./evidence";
import type { CompactCapableHost, DeliveryAcceptanceObservation, DeliveryReceipt, DeliveryTimingMark, DeliveryTimingObserver, EngineHost, FirstDispatchEvidence, QueueEntry, RuntimeInjectOutcome, RuntimeSteerOutcome } from "./engineHost";
import { NATIVE_INJECT_CAPABILITY } from "./codexCapabilityFlags";
import { hostSupportsCompact, hostSupportsInject, StructuredDispatchDeferredError, StructuredAnswerError, StructuredCompactError, StructuredInjectError, StructuredSendRefusedError } from "./engineHost";
import {
  parseStructuredImageRefs,
  structuredContent,
  type StructuredMessageContent,
} from "./structuredContent";
import { StructuredRecoveryContendedError } from "./structuredRecoveryContention";
import { withLiveReconfigureHost } from "./structuredReconfigure";
import { waitingForOrchestrator, StructuredOrphanGraceError, StructuredOrphanStopRefusedError, StructuredStageHostGoneError, StructuredRecoveryHeldForUpdateError, StructuredRecoverySynchronizingError, type StructuredRecoveryRequest } from "./structuredRecovery";
import { StageAttemptSettledError } from "./stageGitEnvironment";
import type { DeliveryProgressNote, DeliveryProgressRecord, DeliveryProgressSink } from "./deliveryProgress";
import { ACTIVE_DELIVERY_PHASES, type DeliveryWaitReason } from "./deliveryWaitReason";
import { roleMemoryRevisionToken, ROLE_MEMORY_CHANGED_MESSAGE, RoleMemoryRefusal } from "@/lib/memory/roleStore";

export interface StructuredDeliveryEffect {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  eventSeq: number;
}

export type StructuredDeliveryTransition = "queued" | "delivering" | "applying" | "delivered" | "applied" | "answered" | "interrupted" | "failed" | "uncertain";

interface StructuredOperationStatus {
  kind?: string;
  retirementClaim?: RuntimeRetirementClaim | null;
  status: string;
  revision?: number;
  reason?: string | null;
  turnId?: string | null;
  deliveryUnverified?: boolean;
  /** Immutable admission time on current receipts; `at` supports older rows. */
  admittedAt?: string;
  at?: string;
  /** The interrupt-and-resend route recorded when this send's delivery began,
      so an executor that did not issue the interrupt still reports it. */
  delivery?: string | null;
  interruptedTurnId?: string | null;
  /** The send this operation retries. */
  presentationOperationId?: string;
}

export interface StructuredDeliveryQueuePort {
  /** Restore the immutable admission cohort before a recovered kill can end. */
  fencePendingSends?(operationIds: readonly string[]): Promise<void>;
  /** Only affirmative current-seat authority opts a conversation in. */
  coalescesConversation?(conversationId: string): boolean | undefined;
  bindDeliveryBatch?(batchId: string, operationIds: readonly string[], generationId: string): boolean | Promise<boolean>;
  seatRecipient?(conversationId: string): SeatRecipientVerdict;
  seatRecipientAsync?(conversationId: string): Promise<SeatRecipientVerdict>;
  /** Durable withdrawal of a pipeline attempt, including after replacement. */
  conversationRetired?(conversationId: string): string | null;
  /** Re-read the idle revision after claiming an automatic continuation. */
  idleContinuationCurrent?(conversationId: string, fence: import("./contracts").RuntimeIdleKillFence): Promise<boolean>;
  seatQuotaDispatchGuard?(operationId: string, conversationId: string, project: string): Promise<() => void>;
  checkoutMergerDispatchGuard?(operationId: string, conversationId: string): Promise<() => void>;
  /** Pause durable effects while an automatic release handoff owns admission. */
  handoffHeld?(): boolean;
  /** Hold a fresh autonomous turn while original accepted work settles. */
  autonomousTurnHeld?(operationId: string, admittedAt?: string): boolean;
  /** A terminal provider turn engages an account pick immediately (#1983).
      Live host health still fences a newer turn before applying it. */
  terminalTurn?(conversationId: string): boolean;
  nativeQueueExecute?(
    command: NativeQueueCommand & { operationId: string; eventSeq: number },
    refusalReason?: string,
    note?: (reason: DeliveryWaitReason, detail?: string | null) => void,
    /** Tracks one read the entry waits on as the lane's `checking` step. */
    step?: <T>(detail: string, wait: () => Promise<T>) => Promise<T>,
    /** The durable settlement fence an add's first actuation must pass. */
    settled?: () => Promise<Evidence<boolean>>,
  ): Promise<NativeQueueExecution>;
  /** Whether an add stays in this queue until the conversation is idle, and
      then opens its own turn, instead of entering Codex's queue. */
  holdsNativeAdd?(origin?: MessageOrigin): boolean;
  nativeQueueReconcile?(): Promise<void>;
  /** Startup owns recovery for hosts it has not registered yet. Leave their
   * original operations pending while already registered hosts keep serving. */
  deferTarget?(conversationId: string): boolean | Promise<boolean>;
  /** After restart-cut recognition, explicit sends may use normal keyed
   * recovery without waiting for unrelated startup rows. This grants no
   * engine-write authority and never admits automatic idle continuations. */
  canRecoverDeferredTarget?(conversationId: string): boolean | Promise<boolean>;
  /** A reconfigure withdrawn before its claim, or whose claimed switch was cancelled (#1705). */
  reconfigureCancelled?(effect: StructuredReconfigureEffect): boolean;
  /** The failed account switch holding this conversation's messages, or null (#1846). */
  switchHold?(conversationId: string): { accountId: string; reason: string } | null;
  /** Records that the account switch a message engaged failed, so that message and the ones after it stay held.
   * `false` means the registry refused the write: nothing was held. */
  holdForFailedSwitch?(effect: StructuredReconfigureEffect, reason: string): void | boolean | Promise<void | boolean>;
  effects(kinds?: readonly string[], afterEventSeq?: number): Promise<StructuredDeliveryEffect[]>;
  /** Live recipient listing for fresh admission; legacy ports can page globally. */
  effectsForConversation?(conversationId: string, kinds?: readonly string[], afterEventSeq?: number): Promise<StructuredDeliveryEffect[]>;
  /** A cached page can keep serving while refresh failed; preserve poll backoff. */
  takeEffectsReadFailure?(): boolean;
  transition(
    operationId: string,
    status: StructuredDeliveryTransition,
    details?: RuntimeTransitionDetails,
    options?: RuntimeTransitionOptions,
  ): Promise<void>;
  /** Persist the concrete generation a fresh retry is about to reach. */
  bindDeliveryGeneration?(operationId: string, generationId: string): boolean | Promise<boolean>;
  /** The durable receipt state, when the port can read it. The compact control
      needs it to tell a control it must issue from one an earlier executor
      already issued and never settled (#862), and the message path reads the
      ownership its own `delivering` write recorded back off the reason.

      Every one of the three reads below is FAILABLE — as is the live host's
      own state, read through the same type — and none of them may be converted
      into a definite answer when it fails. An unreadable fence is not an open
      one: it blocks this pass instead of authorising it (#1131). */
  status?(operationId: string): Promise<StructuredOperationStatus | null>;
  /** Whether the durable DELIVERY RECORD has already ended this send (#1131).
      The journal cannot answer that during the outage in which it is written,
      which is exactly when it has to be honoured. */
  settled?(operationId: string): boolean | Promise<boolean>;
  /** Synchronous live cutoff at the engine call, after all journal/health waits. */
  authorizeDispatch?(operationId: string, conversationId: string, origin?: MessageOrigin, opensTurn?: boolean): void;
  /** Whether this input may run on the host's current Telegram connector:
      `restart` needs a host started without it, `refused` ends the input. */
  telegramFence?(conversationId: string, origin?: MessageOrigin): "restart" | "refused" | null;
  /** Release exactly this idle host, so the next pass starts another. */
  releaseHost?(conversationId: string, host: EngineHost): Promise<void>;
  /** Durable caller attribution for background queue diagnostics. */
  diagnosticError?(...args: unknown[]): void;
  /** The writer claim that currently owns this conversation's structured host —
      the durable answer to "who may write to the engine right now" (#1131).
      Recorded when a send enters delivery and compared when one is found still
      there, so a `delivering` row is called abandoned on evidence that
      ownership CHANGED rather than on its mere existence. Absent port, absent
      claim, or a read that throws: no evidence either way, which leaves the row
      with the executor that holds it rather than ending its send. */
  hostClaim?(conversationId: string): string | null | Promise<string | null>;
  currentHostClaim?(conversationId: string): string | null;
  currentHostSessionKey?(conversationId: string): import("./contracts").RuntimeSession["sessionKey"] | null;
  /** Carries the outcome of a transition whose ACKNOWLEDGEMENT was lost into
      the durable delivery record (#1612).
   *
   * `transition` writes the journal and the delivery record in that order, so a
   * transport failure between them commits the outcome and drops the projection
   * — and the completing transition clears the effect in the same transaction,
   * which means no later drain pass can rediscover it. This queue holds the one
   * moment where that is still known, so it hands the operation back rather than
   * dropping it. The implementation reads the journal's own answer instead of
   * trusting what this call meant to write, and settles nothing it cannot read;
   * it must never throw and never actuate the message again.
   *
   * Answers whether the fate was ESTABLISHED — settled, or read and shown to
   * settle nothing. False means only that the journal could not be read, which
   * is what brings the operation back on the next pass. */
  projectTerminal?(operationId: string): Promise<boolean>;
  injectionBinding?(conversationId: string): RuntimeInjectionBinding | null;
  /** Where each held message's wait reason, attempt, progress and next wake are
      recorded (incident 2026-10-06). Absent records nothing. */
  progress?: DeliveryProgressSink;
  /** Open records whose wake is overdue for a message the journal does not
      hold yet: an accepted send still held before it, which another drain
      delivers. Absent leaves them to that drain's own schedule. */
  unlistedWakeDue?(records: readonly DeliveryProgressRecord[]): void;
  /** The host's own evidence that this operation's message reached the
      recipient, read by original key and never written by it: the Claude
      delivery ledger and transcript, the Codex thread. False when nothing
      proves it; a throw is unreadable evidence. */
  confirmedDelivery?(operationId: string): Promise<boolean | ConfirmedSendEvidence | null>;
}

/** The clocks of the bounds below; tests shorten them. */
export interface StructuredDeliveryQueueTiming {
  /** How long one drain pass waits on its conversation lanes before it ends
      and leaves the slow ones running on their own. */
  passBudgetMs: number;
  /** An active phase (handing over, interrupting) that has lasted this long is
      recorded as stalled. */
  stallMs: number;
  /** An interrupt-active send without progress this long starts original-key
      reconciliation. */
  interruptReconcileMs: number;
  /** The watchdog runs a light pass at least this often while it is bound. */
  safetyPassMs: number;
  /** The delay of the controller's scheduled retry, recorded as the next wake. */
  retryMs: number;
  /** How long one original-key evidence read may stay unanswered before its
      lane may be reconciled again. */
  reconcileReadMs: number;
  /** A keyed journal read still unanswered after this long is asked again
      beside the first request. */
  readHedgeMs: number;
  now: () => number;
}

/** A teammate's input that met an engine started with the owner's Telegram and
    could not wait for a restart. Nothing was written to the engine. */
export const TELEGRAM_HELD_FOR_OWNER = "this agent is running with the owner's Telegram, so a teammate's input was not delivered; send it as a new message";
export const TEAMMATE_EDIT_HELD = "Codex already holds this queued message and starts it itself, so a teammate cannot edit it; send a new message";

/** An interrupt that found the host running no turn: nothing was written to the engine. */
export const NO_RUNNING_TURN_REASON = "no-running-turn";

export const STRUCTURED_DELIVERY_TIMING: StructuredDeliveryQueueTiming = {
  passBudgetMs: 5_000,
  stallMs: 4_000,
  interruptReconcileMs: 30_000,
  safetyPassMs: 5_000,
  retryMs: 1_000,
  reconcileReadMs: 10_000,
  readHedgeMs: 1_000,
  now: Date.now,
};

/** How often one open progress record of an unlisted operation is checked. */
const UNLISTED_CHECK_MS = 30_000;
/** Lost-wake detection tolerates this much lateness before it calls a wake lost. */
const WAKE_GRACE_MS = 2_000;
/** The longest wait between attempts to list the journal after a failed one. */
const LISTING_RETRY_MAX_MS = 2_000;
/** How long the watchdog leaves a message that waits for a turn alone after a
    pass looked at it: one whose host says it is idle, and one whose host
    (Codex) answers only a health read. */
const ENDED_TURN_RECHECK_MS = 2_000;
const UNKNOWN_TURN_RECHECK_MS = 3_000;
const BACKGROUND_REFUSAL = "claude-native-broker/admission: background-turn";
const BACKGROUND_RECHECK_MS = 4 * 60_000;
// Keep the refusal local to the transport and capabilities seen at dispatch.
// Old reasons lack this binding and cannot veto a newly writable recipient.
function backgroundBinding(host: EngineHost, facts: HostControlFacts): string {
  const identity = createHash("sha256").update(JSON.stringify([facts.sessionKey, facts.transport,
    host.acceptsInputDuringTurn, host.supportsQueuedSend])).digest("hex").slice(0, 24);
  return `turn=${facts.turnId}; host=${identity}`;
}

interface NativeWrite { written: boolean; waitingConversation?: string }
const KILL_BOUNDARY_KIND = "runtime.kill-boundary";
const DELIVERY_EFFECT_KINDS = ["runtime.native-queue", "runtime.send", "runtime.steer", "runtime.inject", "runtime.answer",
  "runtime.interrupt", "runtime.kill", KILL_BOUNDARY_KIND, "runtime.reconfigure", "runtime.compact"];

/**
 * One conversation's drain, running on its own (incident 2026-10-06).
 *
 * The queue used to await every conversation inside one global pass, and the
 * next admission awaited that pass, so one host that did not answer held every
 * other conversation's next delivery. Each conversation now drains in its own
 * lane: a pass starts the lanes that are free, waits for them only up to
 * {@link StructuredDeliveryQueueTiming.passBudgetMs}, and a lane that is still
 * running keeps its conversation to itself until it ends. Two lanes never
 * drain one conversation at once, and the durable `delivering` row fences an
 * operation even across executors.
 */
interface DeliveryLane {
  conversationId: string;
  startedAt: number;
  /** The message this lane is acting on, and since when in which phase. */
  current: {
    operationId: string;
    phase: DeliveryWaitReason;
    since: number;
    replacesTurn: boolean;
    /** A `checking` phase: the read or write the lane is waiting on, and the
        effect it is for. Kept here until it lasts long enough to record. */
    step?: { effect: DeliveryEffect; detail: string; recorded: boolean };
  } | null;
  /** A pass found more work for this conversation while the lane ran. */
  rerun: boolean;
  /** The lane held an operation that settled elsewhere and was let go; it
      acts on nothing further when it resumes. */
  released: boolean;
  /** When original-key reconciliation last looked at its current operation. */
  reconciledAt: number | null;
  /** The evidence read in flight for this lane; one at a time. */
  reconciling: object | null;
}

export type StructuredHostResolver = (conversationId: string) => EngineHost | null;
/** Starts a successor host for a conversation whose host is gone, answering
    whether it started one. A {@link StructuredRecoveryContendedError} says the
    attempt was refused before it reserved anything; the queue keeps the
    operation queued and tries again on a bounded schedule (#1716). */
export type StructuredHostRecovery = (conversationId: string, admission?: Pick<StructuredRecoveryRequest, "origin" | "operationId" | "admittedAt">) => Promise<boolean>;
export type StructuredKillRefusal = (conversationId: string) => string | null | Promise<string | null>;

const STRUCTURED_DELIVERY_BATCH_SIZE = 100;
const THREAD_READ_ATTEMPTS = 2;
/** Controls carry no message reservation to settle them outside the journal,
    so the queue itself gives every accepted control a terminal ceiling. */
export const CONTROL_SETTLEMENT_WINDOW_MS = 2 * 60_000;
/** How many terminal projections may be owed at once before the oldest is
    given up (#1612). The Viewer's side of the same bound the runtime journal
    keeps on the receipts themselves. */
const UNPROJECTED_TERMINAL_LIMIT = 128;
/** How many attempts a host recovery gets while account-mutation contention
    keeps refusing its successor reservation before the reservation exists
    (#1716). Attempts are spaced 1s, 2s, 4s, 8s and then 15s apart, about two
    minutes in all, after which the operation settles failed with the busy
    reason. */
const CONTENDED_RECOVERY_ATTEMPTS = DELIVERY_ATTEMPT_LIMIT;
const CONTENDED_RECOVERY_FIRST_SPACING_MS = 1_000;
const CONTENDED_RECOVERY_MAX_SPACING_MS = 15_000;
const TERMINAL_DELIVERY_STATUSES = new Set([
  "turn-started",
  "steered",
  "delivered",
  "applied",
  "interrupted",
  "answered",
  "rejected",
  "failed",
  "uncertain",
]);

interface SendEffect {
  /** Derived from the durable relay, never from the journal payload. */
  urgentRelayHost?: EngineHost;
  operationId: string;
  conversationId: string;
  content: StructuredMessageContent;
  contentDigest: string;
  roleMemoryRevision?: string;
  turnId?: string | null;
  onlyIfIdle?: import("./contracts").RuntimeIdleKillFence;
  policy?: "queue" | "context-or-queue" | "steer-if-active" | "steer-or-queue" | "interrupt-active";
  kind: "send" | "steer";
  runtime?: RuntimeSendSettings;
  /** #844: the selected-card reference the operator submitted with. Replayed
      from the durable payload, never re-read from a live view. */
  selectedContext?: SelectedContextRef;
  /** #1117: authorship stamped at admission, replayed from the durable payload. */
  origin?: MessageOrigin;
  eventSeq: number;
}

/** What a send's settlement reads from the pass that handed it over. */
interface SendSettlementContext {
  priorDeliveryUnverified: boolean;
  steerOrQueue: boolean;
  steersIntoTurn: boolean;
  steerByInterrupt: boolean;
  activeTurnRef: string | null;
  backgroundBinding?: string;
  interruptedTurnId: string | null;
  clearedRoute: RuntimeTransitionDetails;
}

/**
 * One native history injection (#1560).
 *
 * Deliberately its OWN effect type rather than a `SendEffect` with a third
 * kind: the send effect carries a delivery policy and an image list, and
 * injection has neither. Keeping them apart is what makes it impossible for a
 * policy to be read off an injection and acted on, which is the exact mistake
 * that would turn "add this without interrupting" into an interrupt.
 */
interface InjectEffect {
  binding: RuntimeInjectionBinding | null;
  operationId: string;
  conversationId: string;
  kind: "inject";
  text: string;
  contentDigest: string;
  /** The caller's fence, replayed verbatim. A string requires that turn to
      still be running; `null` requires an idle thread; absent accepts either. */
  turnId?: string | null;
  selectedContext?: SelectedContextRef;
  origin?: MessageOrigin;
  eventSeq: number;
}

interface ControlEffect {
  operationId: string;
  conversationId: string;
  kind: "answer" | "interrupt" | "kill";
  binding?: { engine?: import("./contracts").RuntimeSession["sessionKey"]["engine"]; sessionId: string; writerClaim: string };
  onlyIfIdle?: import("./contracts").RuntimeIdleKillFence;
  providerRecovery?: import("./contracts").RuntimeProviderRecoveryRef;
  attentionId?: string;
  resolution?: unknown;
  /** `answer` only: who answered. */
  origin?: MessageOrigin;
  turnId?: string | null;
  sessionKey?: { engine: "codex" | "claude" | "copilot" | "antigravity"; sessionId: string };
  pendingSendIds?: string[];
  targets?: RuntimeKillTarget[];
  eventSeq: number;
}

/** A manual compaction (#862): a control fenced to one owned generation that
    carries no content, so nothing on it can be replayed as user input. */
interface CompactEffect {
  operationId: string;
  conversationId: string;
  kind: "compact";
  sessionKey: { engine: "codex" | "claude"; sessionId: string };
  eventSeq: number;
}

export interface StructuredReconfigureEffect {
  operationId: string;
  conversationId: string;
  kind: "reconfigure";
  sessionKey?: { engine: "codex" | "claude" | "copilot" | "antigravity"; sessionId: string };
  model: string;
  effort: string;
  fast: boolean | null;
  accountId?: string;
  previousProfile?: { model: string | null; effort: string | null; fast: boolean | null };
  eventSeq: number;
}

export interface StructuredReconfigureOwnership {
  isCurrent(): Promise<boolean>;
  /** The conversation's sends this switch holds back that no host was ever
      handed: the switch carries them to the successor. */
  carriedSends?: readonly string[];
}

export type StructuredReconfigureHandler = (
  effect: StructuredReconfigureEffect,
  ownership: StructuredReconfigureOwnership,
) => Promise<void | "applied" | "pending" | "writer-busy">;

type NativeEffect = NativeQueueCommand & { operationId: string; eventSeq: number };
type DeliveryEffect = NativeEffect | SendEffect | InjectEffect | ControlEffect | CompactEffect | StructuredReconfigureEffect;

interface ControlDrainResult {
  blocked: boolean;
  terminated: boolean;
}

interface SuccessfulKillBoundary {
  operationId: string;
  conversationId: string;
  eventSeq: number;
}

function urgentSeatSend(effect: DeliveryEffect): boolean {
  return effect.kind === "send" && effect.policy === "steer-or-queue" && effect.turnId === undefined
    && effect.origin?.kind === "agent" && effect.origin.urgent === true;
}

function isControlEffect(effect: DeliveryEffect): effect is ControlEffect | CompactEffect {
  return effect.kind === "answer" || effect.kind === "interrupt" || effect.kind === "kill" || effect.kind === "compact";
}

function isCompactEffect(effect: DeliveryEffect): effect is CompactEffect {
  return effect.kind === "compact";
}

function isReconfigureEffect(effect: DeliveryEffect): effect is StructuredReconfigureEffect {
  return effect.kind === "reconfigure";
}

/** An account pick that has not started moving the conversation: it waits for the next engagement (#1846). */
function isParkableSwitch(effect: DeliveryEffect, receipt: StructuredOperationStatus | null): boolean {
  return isReconfigureEffect(effect) && Boolean(effect.accountId) && receipt?.status !== "applying";
}

/** What engages a conversation: a message for its next turn. */
function isEngagement(effect: DeliveryEffect): boolean {
  return effect.kind === "send" || effect.kind === "steer" || effect.kind === "native-queue";
}

function isRuntimeControlEffect(
  effect: DeliveryEffect,
): effect is ControlEffect | CompactEffect | StructuredReconfigureEffect {
  return isControlEffect(effect) || isReconfigureEffect(effect);
}

function controlSettlementDeadlineAt(receipt: StructuredOperationStatus | null): number | null {
  if (!receipt) return null;
  const admittedAt = Date.parse(receipt.admittedAt ?? receipt.at ?? "");
  return Number.isFinite(admittedAt) ? admittedAt + CONTROL_SETTLEMENT_WINDOW_MS : null;
}

function expiredControlSettlement(
  effect: ControlEffect | CompactEffect | StructuredReconfigureEffect,
  receipt: StructuredOperationStatus | null,
  now: number,
): { status: "failed" | "uncertain"; reason: string } | null {
  if (!receipt) return null;
  const deadlineAt = controlSettlementDeadlineAt(receipt);
  if (deadlineAt === null || now < deadlineAt) return null;
  const action = effect.kind;
  const wait = effect.kind === "kill" && effect.targets && receipt.reason ? ` (last wait: ${receipt.reason})` : "";
  if (receipt.status === "delivering" || receipt.status === "applying"
    || receipt.reason?.startsWith(CONTROL_RECOVERY_PREFIX)) {
    return {
      status: "uncertain",
      reason: `${action} control exceeded its 2-minute settlement deadline after actuation began; verify the conversation state before retrying`,
    };
  }
  return {
    status: "failed",
    reason: `${action} control exceeded its 2-minute settlement deadline; retry from the current conversation state${wait}`.slice(0, 240),
  };
}

function sendEffect(effect: StructuredDeliveryEffect): SendEffect | null {
  if (effect.kind !== "runtime.send" && effect.kind !== "runtime.steer") return null;
  const operationId = typeof effect.payload.operationId === "string" ? effect.payload.operationId : "";
  const conversationId = typeof effect.payload.conversationId === "string" ? effect.payload.conversationId : "";
  const text = typeof effect.payload.text === "string" ? effect.payload.text : "";
  const images = effect.payload.images === undefined ? [] : parseStructuredImageRefs(effect.payload.images, 16);
  if (!operationId || !conversationId || !images) return null;
  let content;
  try { content = structuredContent(text, images); } catch { return null; }
  if (typeof effect.payload.contentDigest === "string" && effect.payload.contentDigest !== content.contentDigest) return null;
  const turnId = typeof effect.payload.turnId === "string" || effect.payload.turnId === null
    ? effect.payload.turnId
    : undefined;
  const policy = effect.payload.policy === "queue"
    || effect.payload.policy === "context-or-queue"
    || effect.payload.policy === "steer-if-active"
    || effect.payload.policy === "steer-or-queue"
    || effect.payload.policy === "interrupt-active"
    ? effect.payload.policy
    : undefined;
  let runtime: RuntimeSendSettings | undefined;
  /* A SETTINGS BLEMISH MUST NEVER STRAND THE MESSAGE ITSELF (#390 §10). The
     admission validated this payload with this same function, so a throw here
     can only describe a durable record no admission produced; absent settings
     mean today's behaviour, and dropping the words with them would lose the one
     thing the outbox exists to keep. */
  try { runtime = parseRuntimeSendSettings(effect.payload.runtime); } catch { runtime = undefined; }
  /* A malformed selection reference is omitted; the message retains its
     independent content and runtime profile. */
  const selectedContext = parseSelectedContextRef(effect.payload.selectedContext);
  const origin = parseMessageOrigin(effect.payload.origin);
  const roleMemoryRevision = effect.payload.roleMemoryRevision;
  if (roleMemoryRevision !== undefined
    && (!operationId.startsWith("spawn_message_") || typeof roleMemoryRevision !== "string" || !/^[a-f0-9]{64}$/.test(roleMemoryRevision))) return null;
  let onlyIfIdle: import("./contracts").RuntimeIdleKillFence | undefined;
  try {
    if (effect.payload.onlyIfIdle !== undefined && origin?.role !== "owner-relay") onlyIfIdle = parseRuntimeIdleKillFence(effect.payload.onlyIfIdle);
  } catch { return null; }
  if (onlyIfIdle && (effect.kind !== "runtime.send" || policy !== "queue" || turnId !== null)) return null;
  return {
    operationId,
    conversationId,
    content: content.content,
    contentDigest: content.contentDigest,
    kind: effect.kind === "runtime.steer" ? "steer" : "send",
    eventSeq: effect.eventSeq,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(policy ? { policy } : {}),
    ...(runtime ? { runtime } : {}),
    ...(selectedContext ? { selectedContext } : {}),
    ...(origin ? { origin } : {}),
    ...(typeof roleMemoryRevision === "string" ? { roleMemoryRevision } : {}),
    ...(onlyIfIdle ? { onlyIfIdle } : {}),
  };
}

function parseInjectionBinding(value: unknown): RuntimeInjectionBinding | null {
  if (!value || typeof value !== "object") return null;
  const binding = value as Partial<RuntimeInjectionBinding>;
  return typeof binding.threadId === "string" && !!binding.threadId
    && (typeof binding.accountId === "string" || binding.accountId === null)
    && typeof binding.writerClaim === "string" && !!binding.writerClaim
    ? binding as RuntimeInjectionBinding : null;
}

function injectEffect(effect: StructuredDeliveryEffect): InjectEffect | null {
  if (effect.kind !== "runtime.inject") return null;
  const operationId = typeof effect.payload.operationId === "string" ? effect.payload.operationId : "";
  const conversationId = typeof effect.payload.conversationId === "string" ? effect.payload.conversationId : "";
  const text = typeof effect.payload.text === "string" ? effect.payload.text : "";
  if (!operationId || !conversationId || !text) return null;
  /* An injection that somehow carries images is DROPPED, not stripped: the
     operator asked for that payload, and executing a silently reduced version
     of it is worse than leaving the operation for its admission-time refusal.
     Admission refuses images, so a record reaching here with them is corrupt. */
  if (Array.isArray(effect.payload.images) && effect.payload.images.length > 0) return null;
  let content;
  try { content = structuredContent(text, []); } catch { return null; }
  if (typeof effect.payload.contentDigest === "string" && effect.payload.contentDigest !== content.contentDigest) return null;
  const turnId = typeof effect.payload.turnId === "string" || effect.payload.turnId === null
    ? effect.payload.turnId
    : undefined;
  const selectedContext = parseSelectedContextRef(effect.payload.selectedContext);
  const origin = parseMessageOrigin(effect.payload.origin);
  return {
    operationId,
    conversationId,
    kind: "inject",
    binding: parseInjectionBinding(effect.payload.binding),
    text: content.content.text,
    contentDigest: content.contentDigest,
    eventSeq: effect.eventSeq,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(selectedContext ? { selectedContext } : {}),
    ...(origin ? { origin } : {}),
  };
}

function controlEffect(effect: StructuredDeliveryEffect): ControlEffect | null {
  if (effect.kind !== "runtime.answer" && effect.kind !== "runtime.interrupt" && effect.kind !== "runtime.kill") return null;
  const operationId = typeof effect.payload.operationId === "string" ? effect.payload.operationId : "";
  const conversationId = typeof effect.payload.conversationId === "string" ? effect.payload.conversationId : "";
  if (!operationId || !conversationId) return null;
  const value = effect.payload.controlBinding as Partial<NonNullable<ControlEffect["binding"]>> | null | undefined;
  if (value != null && (typeof value.sessionId !== "string" || typeof value.writerClaim !== "string")) return null;
  if (value?.engine !== undefined && value.engine !== "codex" && value.engine !== "claude"
    && value.engine !== "copilot" && value.engine !== "antigravity") return null;
  const binding = value as ControlEffect["binding"];
  if (effect.kind === "runtime.answer") {
    const attentionId = typeof effect.payload.attentionId === "string" ? effect.payload.attentionId : "";
    if (!attentionId || !("resolution" in effect.payload)) return null;
    const origin = parseMessageOrigin(effect.payload.origin);
    return { operationId, conversationId, kind: "answer", attentionId, resolution: effect.payload.resolution, ...(origin ? { origin } : {}), ...(binding ? { binding } : {}), eventSeq: effect.eventSeq };
  }
  if (effect.kind === "runtime.kill") {
    if (effect.payload.providerRecovery !== undefined && effect.payload.onlyIfIdle === undefined) return null;
    if (effect.payload.targets !== undefined && effect.payload.onlyIfIdle !== undefined) return null;
    const key = effect.payload.sessionKey;
    if (!key || typeof key !== "object" || Array.isArray(key)) return null;
    const candidate = key as Record<string, unknown>;
    if ((candidate.engine !== "codex" && candidate.engine !== "claude" && candidate.engine !== "copilot" && candidate.engine !== "antigravity")
      || typeof candidate.sessionId !== "string") return null;
    const pendingSendIds = effect.payload.pendingSendIds;
    if (pendingSendIds !== undefined && (!Array.isArray(pendingSendIds)
      || pendingSendIds.some(id => typeof id !== "string" || !id || id.length > 200))) return null;
    const sessionKey = { engine: candidate.engine, sessionId: candidate.sessionId } as const;
    let targets: RuntimeKillTarget[] | undefined;
    try {
      if (effect.payload.targets !== undefined) targets = parseRuntimeKillTargets(effect.payload.targets, sessionKey);
    } catch { return null; }
    return {
      operationId,
      conversationId,
      kind: "kill",
      sessionKey,
      ...(targets ? { targets } : {}),
      ...(pendingSendIds !== undefined ? { pendingSendIds: [...new Set(pendingSendIds as string[])] } : {}),
      ...(effect.payload.onlyIfIdle !== undefined
        ? { onlyIfIdle: parseRuntimeIdleKillFence(effect.payload.onlyIfIdle) } : {}),
      ...(effect.payload.providerRecovery !== undefined
        ? { providerRecovery: parseRuntimeProviderRecoveryRef(effect.payload.providerRecovery) } : {}),
      eventSeq: effect.eventSeq,
    };
  }
  const turnId = typeof effect.payload.turnId === "string" || effect.payload.turnId === null
    ? effect.payload.turnId
    : undefined;
  return { operationId, conversationId, kind: "interrupt", eventSeq: effect.eventSeq, ...(binding ? { binding } : {}), ...(turnId !== undefined ? { turnId } : {}) };
}

function compactEffect(effect: StructuredDeliveryEffect): CompactEffect | null {
  if (effect.kind !== "runtime.compact") return null;
  const operationId = typeof effect.payload.operationId === "string" ? effect.payload.operationId : "";
  const conversationId = typeof effect.payload.conversationId === "string" ? effect.payload.conversationId : "";
  const key = effect.payload.sessionKey;
  if (!operationId || !conversationId || !key || typeof key !== "object" || Array.isArray(key)) return null;
  const candidate = key as Record<string, unknown>;
  if ((candidate.engine !== "codex" && candidate.engine !== "claude") || typeof candidate.sessionId !== "string") return null;
  return {
    operationId,
    conversationId,
    kind: "compact",
    sessionKey: { engine: candidate.engine, sessionId: candidate.sessionId },
    eventSeq: effect.eventSeq,
  };
}

function reconfigureEffect(effect: StructuredDeliveryEffect): StructuredReconfigureEffect | null {
  if (effect.kind !== "runtime.reconfigure") return null;
  const operationId = typeof effect.payload.operationId === "string" ? effect.payload.operationId : "";
  const conversationId = typeof effect.payload.conversationId === "string" ? effect.payload.conversationId : "";
  const model = typeof effect.payload.model === "string" ? effect.payload.model : "";
  const effort = typeof effect.payload.effort === "string" ? effect.payload.effort : "";
  const fast = typeof effect.payload.fast === "boolean" || effect.payload.fast === null ? effect.payload.fast : undefined;
  const accountId = typeof effect.payload.accountId === "string" ? effect.payload.accountId : undefined;
  const key = effect.payload.sessionKey;
  const sessionKey = key && typeof key === "object" && !Array.isArray(key)
    && ((key as Record<string, unknown>).engine === "codex" || (key as Record<string, unknown>).engine === "claude" || (key as Record<string, unknown>).engine === "copilot" || (key as Record<string, unknown>).engine === "antigravity")
    && typeof (key as Record<string, unknown>).sessionId === "string"
    ? key as StructuredReconfigureEffect["sessionKey"]
    : undefined;
  if (key !== undefined && !sessionKey) return null;
  const previous = effect.payload.previousProfile;
  const previousProfile = previous && typeof previous === "object" && !Array.isArray(previous)
    ? previous as StructuredReconfigureEffect["previousProfile"]
    : undefined;
  if (!operationId || !conversationId || !model || !effort || fast === undefined) return null;
  return {
    operationId,
    conversationId,
    kind: "reconfigure",
    ...(sessionKey ? { sessionKey } : {}),
    model,
    effort,
    fast,
    ...(accountId ? { accountId } : {}),
    ...(previousProfile ? { previousProfile } : {}),
    eventSeq: effect.eventSeq,
  };
}

function deliveryEffect(effect: StructuredDeliveryEffect): DeliveryEffect | null {
  if (effect.kind === "runtime.native-queue") {
    try {
      // Effects were admitted before they were persisted. Parse them with the
      // narrow legacy compatibility allowance rather than rejecting an
      // already-admitted colon-delimited idempotency key as fresh API input.
      const command = parseRuntimeCommand("native-queue", effect.payload, { durableReplay: true }) as NativeQueueCommand;
      if (!command.operationId) return null;
      return { ...command, operationId: command.operationId, eventSeq: effect.eventSeq };
    } catch { return null; }
  }
  return injectEffect(effect) ?? controlEffect(effect) ?? compactEffect(effect) ?? reconfigureEffect(effect) ?? sendEffect(effect);
}

function successfulKillBoundary(effect: StructuredDeliveryEffect): SuccessfulKillBoundary | null {
  if (effect.kind !== "runtime.kill-boundary") return null;
  const operationId = typeof effect.payload.operationId === "string" ? effect.payload.operationId : "";
  const conversationId = typeof effect.payload.conversationId === "string" ? effect.payload.conversationId : "";
  const admissionEventSeq = effect.payload.admissionEventSeq;
  if (!operationId || !conversationId
    || !Number.isSafeInteger(admissionEventSeq)
    || admissionEventSeq !== effect.eventSeq) return null;
  return { operationId, conversationId, eventSeq: effect.eventSeq };
}

/**
 * Written when a send was handed to the engine and the executor could not learn
 * what became of it. Both say the same thing to a reader and to the receipt:
 * actuation started, the outcome is unknown, and re-sending the same
 * instruction may deliver it twice.
 *
 * They are also what makes the journal's own words exact for a message effect:
 * `failed` is written only where the send never reached the engine, and
 * `uncertain` wherever it may have. Settlement reads that distinction back —
 * it is the difference between telling a caller a resend is safe and telling
 * them to verify the recipient first.
 */
export const DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR =
  "delivery was started by an earlier executor; whether it reached the recipient is unverified";
/**
 * The four reasons a native injection ends with (#1560), kept as constants
 * because the composer, the receipt projection and the MCP surface all have to
 * say the same thing about the same outcome.
 *
 * The split that matters is between the last two. `delivered` with
 * INJECTION_INTO_RUNNING_TURN or INJECTION_INTO_HISTORY means the insertion was
 * found in canonical history; neither says the model has read it, and the
 * operator-facing wording keeps that distinction. The unobserved reason is
 * written on `uncertain`, because an empty acknowledgement is a statement about
 * the request and not about the thread.
 */
export const INJECTION_INTO_RUNNING_TURN =
  "injected input was observed in canonical history for the running turn";
export const INJECTION_INTO_HISTORY =
  "injected input was observed in conversation history; no turn was started";
export const INJECTION_ACKNOWLEDGED_BUT_UNOBSERVED =
  "injection was acknowledged and did not appear in canonical history; whether it reached the thread is unverified";
export { DELIVERY_UNVERIFIED_AFTER_ACTUATION, INJECTION_UNVERIFIED_AFTER_ACTUATION } from "./unverifiedDeliveryReasons";
/**
 * Written when the durable delivery record has already ended this send.
 *
 * That happens while the runtime host is unreachable: a caller asks what became
 * of an accepted send, the settlement cannot ask the journal, and past the
 * deadline it answers `failed` rather than leaving `queued` as the last word.
 * Delivering the effect once the socket comes back would put the instruction in
 * front of the recipient long after the sender was told it had not arrived, so
 * the settled record fences it here (#1131).
 */
export const DELIVERY_FENCED_BY_SETTLEMENT =
  "delivery was settled before this executor reached it; whether it reached the recipient is unverified";

/**
 * Who took a send into delivery, written where the durable row can carry it.
 *
 * A `delivering` row is the fence that stops a send from being written to the
 * engine twice, and it used to be read as proof of an ABANDONED executor on its
 * own. It is not: a send another executor is actuating right now looks exactly
 * the same, and terminalizing it drops work that is still going somewhere —
 * during a release succession, where two executors are briefly alive over one
 * journal, that is the ordinary case rather than the rare one.
 *
 * So the executor stamps itself and the writer claim it is delivering under
 * onto the transition, and a later executor calls the row abandoned only when
 * that ownership has actually CHANGED: a different executor whose claim on the
 * host is no longer the current one can no longer write to the engine at all,
 * so nothing is left to settle the row but this pass. The receipt reason is the
 * carrier — the journal already persists it per transition, and inventing a
 * durable column for one token would be a schema for a fact one string holds.
 *
 * The comparison has three outcomes, not two, and the third is the one that
 * bites: a claim that cannot be READ is not a claim that has moved. A transient
 * gap in the projection used to read as a handover and terminalize a send
 * another executor was actuating at that moment, so only an explicitly named
 * differing claim proves abandonment now; unreadable evidence leaves the row
 * where it is.
 *
 * That has to hold at the WRITE too, and it is where the rule was still
 * escaping: the stamp used to be omitted whenever the claim could not be read,
 * so a claim projection that was unavailable for the one moment this row was
 * written produced a row carrying no ownership at all — and an unstamped row
 * read as abandoned, which is the same unreadable evidence deciding the same
 * question, one step earlier. The executor identity is always recorded now, and
 * the claim beside it is recorded as UNKNOWN when it could not be read. An
 * unknown recorded claim is nothing to compare against, so it leaves the row
 * with its executor exactly as an unreadable current claim does.
 *
 * The absorbing rule is untouched by any of it: no branch here sends anything
 * again and no branch returns the row to `queued`. Ownership only decides
 * whether this pass ends the send as unverified or leaves it to its owner —
 * and a send left to an owner that never comes back is still ended by the
 * settlement deadline a receipt query applies, so leaving it can delay an
 * answer but can never withhold one.
 */
const DELIVERING_OWNERSHIP_PREFIX = "delivering-owner:";
const CONTROL_RECOVERY_PREFIX = "control-recovery:";

/** The recorded claim of a row whose writer could not read one. Not a claim any
    projection can ever produce — claims are `<owner>:<epoch>` — so it can never
    be mistaken for one that matches or one that differs. */
const UNKNOWN_HOST_CLAIM = "?";

interface DeliveringOwnership {
  executorId: string;
  /** The claim the row was written under, or null when it was unreadable then. */
  hostClaim: string | null;
}

function deliveringOwnershipReason(executorId: string, hostClaim: Evidence<string | null>): string {
  const recorded = hostClaim.readable ? hostClaim.value ?? UNKNOWN_HOST_CLAIM : UNKNOWN_HOST_CLAIM;
  return `${DELIVERING_OWNERSHIP_PREFIX}${executorId}@${recorded}`;
}

/** Ownership off a durable reason, or null where the row carries none — a row
    written before this evidence existed, or by a path that recorded none. */
function deliveringOwnership(reason: string | null | undefined): DeliveringOwnership | null {
  if (typeof reason !== "string" || !reason.startsWith(DELIVERING_OWNERSHIP_PREFIX)) return null;
  const recorded = reason.slice(DELIVERING_OWNERSHIP_PREFIX.length);
  const separator = recorded.indexOf("@");
  if (separator < 1) return null;
  const hostClaim = recorded.slice(separator + 1);
  if (!hostClaim) return null;
  return {
    executorId: recorded.slice(0, separator).replace(/^context:/, ""),
    hostClaim: hostClaim === UNKNOWN_HOST_CLAIM ? null : hostClaim,
  };
}

function isMessageEffect(effect: DeliveryEffect): effect is SendEffect | InjectEffect {
  return effect.kind === "send" || effect.kind === "steer" || effect.kind === "inject";
}

/** The operator's own words, by the authorship recorded at admission. */
function isOperatorSend(effect: DeliveryEffect): effect is SendEffect {
  return effect.kind === "send" && effect.origin?.kind === "operator";
}

/**
 * The order one recipient's messages are taken in: the operator's first, in the
 * order they were sent, then everybody else's in theirs.
 *
 * `servedThrough` is set once an operator message went ahead of a waiting one.
 * The operator messages up to it still go first; the oldest other message then
 * goes before any the operator sent later, so a steady stream from the operator
 * delays it by one round and never forever.
 *
 * Only plain sends trade places, among the slots they already hold. A spawned
 * conversation's first prompt keeps its slot, and nothing passes it.
 */
export function orderByAuthor<T extends DeliveryEffect>(effects: readonly T[], movable: (effect: T) => boolean, servedThrough?: number): T[] {
  const first = effects.findLastIndex(effect => effect.operationId.startsWith("spawn_message_")) + 1;
  const slots = effects.flatMap((effect, index) => index >= first && effect.kind === "send" && movable(effect) ? [index] : []);
  const operator = slots.map(index => effects[index]!).filter(isOperatorSend) as T[];
  const others = slots.map(index => effects[index]!).filter(effect => !isOperatorSend(effect));
  if (operator.length === 0 || others.length === 0) return [...effects];
  const ahead = servedThrough === undefined ? operator : operator.filter(effect => effect.eventSeq <= servedThrough);
  const later = operator.slice(ahead.length);
  const taken = later.length > 0 ? [...ahead, others[0]!, ...later, ...others.slice(1)] : [...ahead, ...others];
  const ordered = [...effects];
  slots.forEach((slot, index) => { ordered[slot] = taken[index]!; });
  return ordered;
}

function mayRetrySendTurn(effect: SendEffect, steerByInterrupt: boolean): boolean {
  return typeof effect.turnId !== "string"
    && ((effect.kind === "send" && effect.policy !== "steer-if-active") || steerByInterrupt);
}

/** A message handed to Codex's own queue: an ordinary queue send the journal
    converted, or a Queue-for-Codex hand-off. Its add operation carries the
    message's progress record (A6). */
function isNativeAddEffect(effect: DeliveryEffect): boolean {
  return effect.kind === "native-queue" && effect.action === "add";
}

function progressTerminalState(status: string): "delivered" | "failed" | "uncertain" {
  if (status === "uncertain") return "uncertain";
  return status === "failed" || status === "rejected" ? "failed" : "delivered";
}

function failureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (message.trim() || "structured host delivery failed").slice(0, DELIVERY_REASON_LIMIT);
}

function isThreadReadTimeout(error: unknown): boolean {
  return /thread\/read.*timed out|request timed out:\s*thread\/read/i.test(failureReason(error));
}

async function sendWithReadRetry(host: EngineHost, entry: QueueEntry, firstDispatch?: FirstDispatchEvidence, authorize?: () => void, observeTiming?: DeliveryTimingObserver): Promise<DeliveryReceipt> {
  for (let attempt = 1; attempt <= THREAD_READ_ATTEMPTS; attempt += 1) {
    try {
      authorize?.();
      observeTiming?.("host-send");
      return await host.send(entry, attempt === 1 ? firstDispatch : undefined, authorize, observeTiming);
    } catch (error) {
      if (attempt > 1 && error instanceof RoleMemoryRefusal && error.message === ROLE_MEMORY_CHANGED_MESSAGE) {
        // An earlier call may have written before its confirmation read failed.
        // This authorization refusal proves only that the retry did not write.
        throw new Error(`${DELIVERY_UNVERIFIED_AFTER_ACTUATION}: ${ROLE_MEMORY_CHANGED_MESSAGE}`);
      }
      // A failed confirmation read can follow a successful write.
      if (entry.origin?.kind === "operator" || attempt === THREAD_READ_ATTEMPTS || !isThreadReadTimeout(error)) throw error;
    }
  }
  throw new Error("structured delivery retry budget exhausted");
}

interface RetirementExecutor {
  claim: RuntimeRetirementClaim;
  retired: boolean;
  draining: boolean;
  pendingClaims: Set<string>;
}

// Keep unfinished claim custody across controller/module replacement in this
// Viewer process. A retired executor cannot drain again; its final drain's
// completion proves that none of its signal ladders can still act.
const retirementProcess = process as typeof process & {
  __llvStructuredRetirementExecutors?: Map<string, RetirementExecutor>;
};
const retirementExecutors = retirementProcess.__llvStructuredRetirementExecutors ??= new Map<string, RetirementExecutor>();

function forgetRetirementOperation(operationId: string, executorId?: string): void {
  for (const [id, executor] of retirementExecutors) {
    if (executorId !== undefined && executorId !== id) continue;
    executor.pendingClaims.delete(operationId);
    if (!executor.draining && executor.pendingClaims.size === 0) retirementExecutors.delete(id);
  }
}

interface InputWindowWatch {
  host: EngineHost;
  due: number;
  unsubscribe?: () => void;
  cancel(): void;
}

export class StructuredDeliveryQueue {
  private activeDrain: Promise<void> | null = null;
  private postAdmissionDrain: Promise<void> | null = null;
  private postAdmissionPredecessor: Promise<void> | null = null;
  private rerun = false;
  private readonly targetErrors = new Map<string, string>();
  private readonly passRetry = new RetryBackoff(LISTING_RETRY_MAX_MS);
  private readonly reconfigureRetries = new Map<string, RetryBackoff>();
  /** Failed switches whose hold is still owed, by operation: the reason to hold with. */
  private readonly owedSwitchHolds = new Map<string, string>();
  private readonly nativeExecutionRetries = new Map<string, RetryBackoff>();
  private lastPassError: string | null = null;
  /** This executor's identity, minted per instance and never persisted beyond
      the `delivering` rows it writes. A successor instance — in this process or
      in the one that replaced it — is a different executor by construction,
      which is what a recovered row has to be able to tell (#1131). */
  private readonly executorId = crypto.randomUUID();
  private readonly retirementClaim: RuntimeRetirementClaim = { executorId: this.executorId, process: captureProcessIdentity(process.pid) };
  private readonly retirementExecutor: RetirementExecutor = {
    claim: this.retirementClaim, retired: false, draining: false, pendingClaims: new Set(),
  };
  private readonly interruptAcknowledged = new Set<string>();
  private readonly refusedSteerTurns = new Map<string, string | null>();
  /** Steers and native queued sends whose arrival is observed after their lane ended. */
  private readonly activeSteers = new Map<string, { conversationId: string; turnId: string; settling: Promise<void>;
    /** This host binds each admitted input to durable native identity. */
    nativeHost?: EngineHost;
    /** Shared by all members of one host input. Admission may still refuse
        without writing until the broker reports the end of the write. */
    nativeWrite?: NativeWrite;
    /** A later native input reached the same engine, ending the boundary wait. */
    confirmationDue?: number;
    /** Written to a running turn that reads it at its next tool boundary. */
    awaitsToolBoundary?: boolean }>();
  /** An interrupt can need several drain passes before any message is handed
   * over. Keep that first-dispatch evidence only in this executor and claim;
   * eviction or restart returns to the conservative recovery path. */
  private readonly firstDispatches = new Map<string, FirstDispatchEvidence>();
  /** Operations whose `delivering` write this executor sent and got no answer
      to (incident 2026-12-22). Nothing was handed to the engine, because the
      hand-over follows that answer. A row that carries this executor's stamp
      and is named here is continued from the fence it already holds. It is
      never put back to `queued`: an unanswered write back could land after the
      hand-over and send the message twice. Memory only, so a restart keeps the
      ordinary rule for a fence nobody can answer for. */
  private readonly unansweredFences = new Set<string>();
  private readonly successfulKillBoundaries = new Map<string, SuccessfulKillBoundary>();
  /** Reconfigures listed with a deferred kill retain that decision until their
   * own receipt settles; a later drain must not recover the stopped host. */
  private readonly killedReconfigures = new Set<string>();
  /** Compactions whose engine control is issued and whose evidence has not
      arrived. The effect stays pending in the journal meanwhile, so every later
      drain pass must find it here and leave it alone (#862). */
  private readonly activeCompactions = new Map<string, Promise<void>>();
  /** Operations the journal ended and whose projection is still owed (#1612).
      Nothing else remembers them: the completing transition cleared their
      effects, so they can never come back through `effects()`. Bounded, and
      restarted at the head of every later pass — the drain is the clock — and
      each repair runs on its own, so one that hangs delays no conversation's
      delivery and no other repair. */
  private readonly unprojectedTerminals = new Set<string>();
  /** The repair attempt in flight for each owed projection; one at a time,
      and one that outlasts its bound gives the next pass a fresh attempt. */
  private readonly projectingTerminals = new Map<string, object>();
  /** Operations whose host recovery contention refused before the successor
      reservation existed (#1716): the attempts made so far and when the next
      one is due. Executor memory, like the first-dispatch evidence: a successor
      executor starts its own bounded count. The map has no size cap: dropping
      an entry while its operation is pending would hand that operation a fresh
      count and an immediate attempt. Each pass drops the entries of operations
      the journal no longer lists. */
  private readonly contendedRecoveries = new Map<string, { attempts: number; nextAt: number }>();
  /** #1560: injections whose engine write is done and whose canonical evidence
      is still being read, detached from the pass that issued them. */
  private readonly activeInjections = new Map<string, Promise<void>>();
  private readonly injectionAcks = new Map<string, { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void }>();
  private readonly requestedInjectionAcks = new Set<string>();
  /** The conversations those compactions belong to. Reads block on this rather
      than on a whole-group barrier, so an unfinished compaction holds messages
      without holding kill, interrupt, or answer. */
  private readonly compactingConversations = new Set<string>();
  private readonly lanes = new Map<string, DeliveryLane>();
  /** Recipients whose operator went ahead of a waiting message: the last
      operator message of that round. See {@link orderByAuthor}. */
  private readonly operatorRounds = new Map<string, number>();
  /** When a pass last looked at each conversation with an open record. */
  private readonly lookedAt = new Map<string, number>();
  private readonly freshDrains = new Map<string, Promise<void>>();
  private readonly freshReruns = new Set<string>();
  private generalReadFailed = false;
  /** Open progress records whose operation left the listing, and when this
      executor last asked the journal how they ended. */
  private readonly unlistedChecks = new Map<string, number>();
  /** The operations the last pass listed: what the watchdog compares open
      progress records against. */
  private lastListed: ReadonlySet<unknown> | null = null;
  /** Only a validated complete listing can prove that older work is absent. */
  private lastListedStartedAt = 0;
  /** When the interrupt for an interrupt-active send was last issued (or last
      reconciled): the clock of the thirty-second reconciliation. */
  private readonly interruptIssuedAt = new Map<string, number>();
  private readonly timing: StructuredDeliveryQueueTiming;
  private lastPassStartedAt = 0;

  constructor(
    private readonly port: StructuredDeliveryQueuePort,
    private readonly resolveHost: StructuredHostResolver,
    private readonly terminateHost: (
      conversationId: string,
      sessionKey: { engine: "codex" | "claude" | "copilot" | "antigravity"; sessionId: string },
      onlyIfIdle?: import("./contracts").RuntimeIdleKillFence,
      authority?: { operationId: string; claim: RuntimeRetirementClaim },
      providerRecovery?: import("./contracts").RuntimeProviderRecoveryRef,
      explicit?: { target: RuntimeKillTarget; operationId: string; deadlineAt: number | null;
        canActuate(): boolean; onFirstEffect(): void },
    ) => Promise<boolean> = async () => false,
    private readonly retrySoon: () => void = () => {},
    private readonly recoverHost: StructuredHostRecovery | null = null,
    private readonly reconfigure: StructuredReconfigureHandler = async () => {
      throw new Error("structured host reconfigure is unavailable");
    },
    /** Why this conversation's turn is severed, when evidence says it is
        (#1281). Null means "not shown to be severed", which is what every
        caller here treats as a reason to keep waiting — and so is a read that
        could not be made at all, which {@link readSeveredHostReason} keeps
        separate rather than letting it out as a thrown drain pass (#1131). */
    private readonly severedHostReason: (conversationId: string) => string | null | Promise<string | null> = () => null,
    /** Refuses historical branch kills during recovery before host resolution. */
    private readonly killRefusal: StructuredKillRefusal = () => null,
    timing: Partial<StructuredDeliveryQueueTiming> = {},
  ) {
    this.timing = { ...STRUCTURED_DELIVERY_TIMING, ...timing };
  }

  drain(options: { safety?: boolean; freshAdmission?: boolean } = {}): Promise<void> {
    if (this.retirementExecutor.retired) return Promise.resolve();
    // Fresh admitted work owns a new wake, even when an older listing failed.
    // Preserve the failure budget; a successful pass still resets it below.
    if (!options.freshAdmission && !this.canStartPass()) { this.retrySoon(); return Promise.resolve(); }
    if (this.activeDrain) {
      /* A watchdog pass is a safety net: one already running covers it. */
      if (options.safety) return this.activeDrain;
      this.rerun = true;
      return this.activeDrain;
    }
    this.retirementExecutor.draining = true;
    this.activeDrain = this.drainUntilSettled(options.safety === true).finally(() => {
      this.activeDrain = null;
      this.retirementExecutor.draining = this.freshDrains.size > 0;
      if (!this.retirementExecutor.draining && this.retirementExecutor.pendingClaims.size === 0) retirementExecutors.delete(this.executorId);
    });
    return this.activeDrain;
  }

  /** Whether an observer kick can replace an already scheduled retry wake. */
  canStartPass(): boolean {
    return this.passRetry.ready(this.timing.now());
  }

  // One short-lived subscription per blocked recipient. The watchdog also
  // checks these independently of the global pass, even under constant load.
  private readonly windows = new Map<string, InputWindowWatch>();

  private watchWindow(id: string, host: EngineHost): void {
    const current = this.windows.get(id);
    if (current?.host === host) return;
    current?.cancel();
    const oldest = this.windows.keys().next().value;
    if (oldest !== undefined && this.windows.size >= 1024) this.windows.get(oldest)?.cancel();
    const watch: InputWindowWatch = { host, due: this.timing.now() + INPUT_WINDOW_RECHECK_MS, cancel: () => {
      this.windows.delete(id);
      watch.unsubscribe?.();
    } };
    this.windows.set(id, watch);
    // Leave the deadline armed until a pass actually observes the vacancy.
    let signaled = false;
    const check = () => {
      if (this.windows.get(id) !== watch) return;
      if (host.inputWindowFull) { signaled = false; return; }
      if (signaled) return;
      signaled = true;
      void this.wakeConversation(id).catch(() => this.retrySoon());
    };
    watch.unsubscribe = host.onStateChange?.(check);
    // A listener can fire synchronously during registration.
    if (this.windows.get(id) !== watch) watch.unsubscribe?.();
    else check();
  }

  retire(): void {
    for (const watch of this.windows.values()) watch.cancel();
    this.retirementExecutor.retired = true;
    this.rerun = false;
  }

  lastTargetError(conversationId: string): string | null {
    return this.targetErrors.get(conversationId) ?? this.lastPassError;
  }

  /** Guarantees a drain pass whose journal read starts after this request. */
  drainAfterAdmission(freshAdmission = false): Promise<void> {
    const precedingDrain = this.activeDrain;
    if (this.postAdmissionDrain && this.postAdmissionPredecessor === precedingDrain) return this.postAdmissionDrain;
    /* The preceding drain owner reports its own failure. This barrier still
       evaluates the journal state created by the completed admission. */
    const run = (async () => {
      if (precedingDrain) await precedingDrain.catch(() => undefined);
      await this.drain({ freshAdmission });
    })().finally(() => { if (this.postAdmissionDrain === run) this.postAdmissionDrain = null; });
    this.postAdmissionPredecessor = precedingDrain;
    this.postAdmissionDrain = run;
    return run;
  }

  /** Admission names its recipient. Share the ordinary target lane and all
      its fences, without joining the general listing or native sweep. */
  drainFreshAdmission(conversationId: string, operationId?: string): Promise<void> {
    if (this.retirementExecutor.retired) return Promise.resolve();
    if (operationId) this.requestedInjectionAcks.add(operationId);
    const running = this.freshDrains.get(conversationId);
    if (running) {
      this.freshReruns.add(conversationId);
      return running.then(() => this.waitInjectionAck(operationId)).finally(() => {
        if (operationId) {
          this.requestedInjectionAcks.delete(operationId);
          this.injectionAcks.delete(operationId);
        }
      });
    }
    this.retirementExecutor.draining = true;
    const run = (async () => {
      do {
        this.freshReruns.delete(conversationId);
        await this.drainPass(true, conversationId, this.timing.now());
        // A lane outliving the pass takes over the owed wake when it ends.
        if (this.lanes.has(conversationId)) break;
      } while (this.freshReruns.has(conversationId) && !this.retirementExecutor.retired);
    })().then(() => this.waitInjectionAck(operationId)).finally(() => {
      if (operationId) {
        this.requestedInjectionAcks.delete(operationId);
        this.injectionAcks.delete(operationId);
      }
      this.freshDrains.delete(conversationId);
      this.retirementExecutor.draining = this.activeDrain !== null || this.freshDrains.size > 0;
      if (!this.retirementExecutor.draining && this.retirementExecutor.pendingClaims.size === 0) retirementExecutors.delete(this.executorId);
      this.resumeFreshAdmission(conversationId);
    });
    this.freshDrains.set(conversationId, run);
    return run;
  }

  /**
   * The recipient's turn ended: its waiting messages are looked at now.
   *
   * It reads this conversation alone, so it waits neither for a general pass
   * that is still listing nor for another conversation's read. A wake that
   * arrives while this conversation is being drained runs one more pass after.
   */
  wakeConversation(conversationId: string): Promise<void> {
    return this.drainFreshAdmission(conversationId);
  }

  private async waitInjectionAck(operationId?: string): Promise<void> {
    if (!operationId) return;
    const ack = this.injectionAcks.get(operationId);
    this.requestedInjectionAcks.delete(operationId);
    if (!ack) throw new Error("context injection writer acknowledgement is unavailable");
    try { await ack.promise; }
    finally { this.injectionAcks.delete(operationId); }
  }

  private resumeFreshAdmission(conversationId: string): void {
    if (!this.freshReruns.has(conversationId) || this.freshDrains.has(conversationId)
      || this.lanes.has(conversationId) || this.retirementExecutor.retired) return;
    this.freshReruns.delete(conversationId);
    queueMicrotask(() => { void this.drainFreshAdmission(conversationId).catch(() => this.retrySoon()); });
  }

  private async drainUntilSettled(safety = false): Promise<void> {
    let first = true;
    let passes = 0;
    do {
      this.rerun = false;
      try {
        await this.drainPass(safety && first);
        first = false;
        if (this.generalReadFailed || this.port.takeEffectsReadFailure?.()) {
          this.passRetry.fail(this.timing.now());
          this.retrySoon();
          break;
        }
        this.passRetry.reset();
      } catch (error) {
        this.passRetry.fail(this.timing.now());
        this.lastPassError = failureReason(error);
        throw error;
      }
    } while (this.rerun && ++passes < 2 && !this.retirementExecutor.retired);
    if (this.rerun && !this.retirementExecutor.retired) this.retrySoon();
  }

  private async drainPass(safety = false, freshConversationId?: string, kickAt?: number): Promise<void> {
    const listingStartedAt = this.timing.now();
    if (freshConversationId === undefined) {
      this.lastPassStartedAt = listingStartedAt;
      this.generalReadFailed = false;
    }
    const precedingLanes = freshConversationId === undefined ? new Set(this.lanes.values())
      : new Set([this.lanes.get(freshConversationId)]);
    let rawEffects: StructuredDeliveryEffect[];
    try {
      /* A watchdog pass reads only the journal: native queue reconciliation reads
         every Codex thread, and that stays with the regular drain. */
      if (!safety) await this.port.nativeQueueReconcile?.();
      if (freshConversationId === undefined) this.projectOwedTerminals();
      rawEffects = await this.listEffects(freshConversationId);
      if (freshConversationId === undefined) this.generalReadFailed = this.port.takeEffectsReadFailure?.() === true;
    } catch (error) {
      this.noteUnlisted(error, freshConversationId);
      throw error;
    }
    /* #1716: contention history lasts as long as its operation is pending. One
       the journal no longer lists has settled, whether through recovery or
       another path such as a discard, a kill or delivery on a host that came
       back, and its entry goes with it. */
    if (freshConversationId === undefined && !this.generalReadFailed) {
      if (this.contendedRecoveries.size > 0) {
        const listed = new Set(rawEffects.map((effect) => effect.payload.operationId));
        for (const operationId of this.contendedRecoveries.keys()) {
          if (!listed.has(operationId)) this.contendedRecoveries.delete(operationId);
        }
      }
      const listed = new Set(rawEffects.map((effect) => effect.payload.operationId));
      for (const operationId of this.reconfigureRetries.keys()) {
        if (!listed.has(operationId)) this.reconfigureRetries.delete(operationId);
      }
      for (const operationId of this.owedSwitchHolds.keys()) {
        if (!listed.has(operationId)) this.owedSwitchHolds.delete(operationId);
      }
      const pendingIds = new Set(rawEffects.map(effect => effect.payload.operationId));
      for (const id of this.killedReconfigures) if (!pendingIds.has(id)) this.killedReconfigures.delete(id);
      for (const id of this.refusedSteerTurns.keys()) if (!pendingIds.has(id)) this.refusedSteerTurns.delete(id);
      for (const id of this.interruptIssuedAt.keys()) if (!pendingIds.has(id)) this.interruptIssuedAt.delete(id);
      /* A lane still running may have fenced its message after this listing. */
      for (const id of this.unansweredFences) if (!pendingIds.has(id) && this.lanes.size === 0) this.unansweredFences.delete(id);
      this.releaseSettledLanes(pendingIds, precedingLanes);
      this.lastListed = pendingIds;
      this.lastListedStartedAt = listingStartedAt;
      if (rawEffects.length === 0) this.nativeExecutionRetries.clear();
    } else if (freshConversationId !== undefined) {
      this.releaseSettledLanes(new Set(rawEffects.map(effect => effect.payload.operationId)), precedingLanes, freshConversationId);
    }
    if (rawEffects.length === 0) return;
    const grouped = new Map<string, DeliveryEffect[]>();
    const targetPreparations = new Map<string, Array<() => Promise<void>>>();
    const prepareTarget = (conversationId: string, prepare: () => Promise<void>) => {
      const preparations = targetPreparations.get(conversationId) ?? [];
      preparations.push(prepare);
      targetPreparations.set(conversationId, preparations);
    };
    const effects: DeliveryEffect[] = [];
    for (const rawEffect of rawEffects) {
      if (rawEffect.kind === "runtime.kill-boundary") {
        if (!this.recordKillBoundary(rawEffect)) {
          const conversationId = typeof rawEffect.payload.conversationId === "string"
            ? rawEffect.payload.conversationId
            : `effect-${rawEffect.eventSeq}`;
          prepareTarget(conversationId, async () => {
            throw new Error(`structured kill boundary ${rawEffect.eventSeq} is invalid`);
          });
        }
        continue;
      }
      const effect = deliveryEffect(rawEffect);
      if (effect) {
        effects.push(effect);
        continue;
      }
      const operationId = typeof rawEffect.payload.operationId === "string" ? rawEffect.payload.operationId : "";
      const conversationId = typeof rawEffect.payload.conversationId === "string"
        ? rawEffect.payload.conversationId
        : `effect-${rawEffect.eventSeq}`;
      prepareTarget(conversationId, async () => {
        if (!operationId) throw new Error(`structured delivery effect ${rawEffect.eventSeq} is invalid`);
        await this.transitionUnlessSettled(operationId, "failed", { reason: "structured delivery effect is invalid" });
      });
    }
    effects.sort((left, right) => {
      const leftControl = isControlEffect(left);
      const rightControl = isControlEffect(right);
      const leftReconfigure = isReconfigureEffect(left);
      const rightReconfigure = isReconfigureEffect(right);
      return Number(rightControl) - Number(leftControl)
        || Number(rightReconfigure) - Number(leftReconfigure)
        || Number(urgentSeatSend(right)) - Number(urgentSeatSend(left))
        || (leftReconfigure && rightReconfigure
          ? right.eventSeq - left.eventSeq
          : left.eventSeq - right.eventSeq);
    });
    const effectKinds = new Map<string, DeliveryEffect["kind"]>();
    for (const effect of effects) {
      effectKinds.set(effect.operationId, effect.kind);
      this.markTiming(effect.operationId, "queue-kick", new Date(kickAt ?? listingStartedAt).toISOString());
      const target = grouped.get(effect.conversationId) ?? [];
      target.push(effect);
      grouped.set(effect.conversationId, target);
    }
    const nativeTargets = new Set(effects.filter(effect => effect.kind === "native-queue").map(effect => effect.conversationId));
    for (const id of freshConversationId === undefined && !this.generalReadFailed ? this.nativeExecutionRetries.keys() : []) {
      if (!nativeTargets.has(id)) this.nativeExecutionRetries.delete(id);
    }
    /* Conversations where the operator waits are started first. */
    const operatorWaits = [...grouped].filter(([, waiting]) => waiting.some(isOperatorSend)).map(([id]) => id);
    const conversationIds = new Set([...operatorWaits, ...grouped.keys(), ...targetPreparations.keys()]);
    if (safety) this.noteLostWakes(effects);
    const targets: Array<[string, Promise<boolean>]> = [];
    for (const conversationId of conversationIds) {
      const busy = this.lanes.get(conversationId);
      if (busy) {
        /* The conversation's previous drain is still running. It keeps the
           conversation; this pass leaves it alone and its end runs another. */
        busy.rerun = true;
        if (conversationId === freshConversationId) this.freshReruns.add(conversationId);
        for (const effect of grouped.get(conversationId) ?? []) {
          if (effect.operationId !== busy.current?.operationId) {
            // The lane's completion owes this wake. A slow check in that
            // lane is not a missed retry timer for every message behind it.
            this.noteWait(effect, "conversation-busy", { wake: "none", detail:
              `earlier ${effectKinds.get(busy.current?.operationId ?? "") ?? "delivery"} is still settling in ${busy.current?.phase ?? "host observation"}` });
          }
        }
        continue;
      }
      targets.push([conversationId, this.startLane(conversationId, async (lane) => {
        const waiting = grouped.get(conversationId) ?? [];
        if (freshConversationId === undefined && waiting.length > 0 && !await this.readKillBoundaries(conversationId)) {
          for (const effect of waiting) {
            this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "the conversation's kill boundary is unavailable" });
          }
          return this.fenceUnavailable();
        }
        if (await this.port.deferTarget?.(conversationId)) {
          const deferred = grouped.get(conversationId) ?? [];
          // Termination uses the recorded session identity without adopting
          // its host. Conditional kills still prove idleness and ownership at
          // actuation. Holding them here also holds settled stage retirement
          // after a restart. Sends and configuration retain their startup fence.
          const admitted: DeliveryEffect[] = [];
          // Never send past a configuration change or another held effect
          // that the ordinary per-conversation drain would process first. An
          // explicit interrupt rides with the sends: the ordinary drain gives
          // it its settlement ceiling, so it cannot hold them indefinitely.
          const recoverSends = await this.port.canRecoverDeferredTarget?.(conversationId)
            && deferred.every(effect => (effect.kind === "send" && !effect.onlyIfIdle)
              || (effect.kind === "kill" && !effect.onlyIfIdle) || effect.kind === "interrupt");
          const heldControls: ControlEffect[] = [];
          for (const effect of deferred) {
            if (effect.kind === "kill"
              || (((effect.kind === "send" && !effect.onlyIfIdle) || effect.kind === "interrupt") && recoverSends)) admitted.push(effect);
            else if (effect.kind === "interrupt" || effect.kind === "answer") heldControls.push(effect);
            else this.noteWait(effect, "startup", { wake: "event" });
          }
          // A held interrupt or answer still has the ceiling every accepted
          // control has: past it, it settles with its reason during startup.
          let settledControls = 0;
          for (const control of heldControls) {
            if (await this.settleExpiredDeferredControl(control, lane)) settledControls += 1;
          }
          const owned = () => !lane.released && !this.retirementExecutor.retired && !this.port.handoffHeld?.();
          const settleKilledReconfigures = async () => {
            for (const effect of deferred) {
              if (!owned()) return;
              if (isReconfigureEffect(effect) && this.killedReconfigures.has(effect.operationId)) {
                await this.transitionReconfigure(effect, "failed", { reason: "conversation-killed" }, effect, owned);
                if (!owned()) return;
              }
            }
          };
          if (admitted.length === 0) {
            await settleKilledReconfigures();
            return settledControls < deferred.length;
          }
          const killedGenerations = new Set<string>();
          let blocked: boolean;
          try {
            blocked = await this.drainTarget(admitted, lane, undefined, killedGenerations);
          } finally {
            for (const effect of deferred) {
              if (isReconfigureEffect(effect) && (effect.sessionKey
                ? killedGenerations.has(`${effect.sessionKey.engine}:${effect.sessionKey.sessionId}`)
                : killedGenerations.size > 0)) this.killedReconfigures.add(effect.operationId);
            }
          }
          await settleKilledReconfigures();
          return blocked || admitted.length + settledControls < deferred.length;
        }
        for (const prepare of targetPreparations.get(conversationId) ?? []) await prepare();
        return this.drainTarget(grouped.get(conversationId) ?? [], lane);
      })]);
    }
    /* Bounded: a lane that outlasts the budget keeps running, and only its own
       conversation waits for it. */
    const settledLanes = Promise.allSettled(targets.map(([, run]) => run));
    let budgetTimer: ReturnType<typeof setTimeout> | null = null;
    const budget = new Promise<null>((resolve) => {
      budgetTimer = setTimeout(() => resolve(null), this.timing.passBudgetMs);
      (budgetTimer as { unref?: () => void }).unref?.();
    });
    const raced = await Promise.race([settledLanes, budget]);
    if (budgetTimer) clearTimeout(budgetTimer);
    if (raced === null) {
      /* Lanes still running report their own errors and wake the queue when
         they end; the conversations that finished are judged below. */
      this.retrySoon();
      return;
    }
    // The fresh native handoff still owes canonical reconciliation. Move that
    // maintenance behind this pass, so a lost native event keeps its retry.
    if (freshConversationId !== undefined && nativeTargets.has(freshConversationId)) this.retrySoon();
    const outcomes = raced;
    const failures = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failures.length === outcomes.length && failures.length > 0) {
      const reason = failures.at(-1)!.reason;
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        `structured delivery failed for every target: ${failureReason(reason)}`,
      );
    }
    if (failures.length > 0) this.retrySoon();
  }

  /** A message is being handed over: an operator one ahead of others opens a
      round, and any other closes it. */
  private noteAuthorRound(effect: SendEffect, effects: readonly DeliveryEffect[]): void {
    const { conversationId } = effect;
    if (!isOperatorSend(effect)) { this.operatorRounds.delete(conversationId); return; }
    if (this.operatorRounds.has(conversationId)) return;
    if (!effects.some(other => other.kind === "send" && !isOperatorSend(other))) return;
    this.operatorRounds.set(conversationId, Math.max(...effects.filter(isOperatorSend).map(other => other.eventSeq)));
  }

  /** False when the row is no valid boundary. */
  private recordKillBoundary(effect: StructuredDeliveryEffect): boolean {
    const boundary = successfulKillBoundary(effect);
    if (!boundary) return false;
    const current = this.successfulKillBoundaries.get(boundary.conversationId);
    if (!current || boundary.eventSeq > current.eventSeq) this.successfulKillBoundaries.set(boundary.conversationId, boundary);
    return true;
  }

  /**
   * One conversation's retained kill boundaries, read before its messages are
   * judged. False when they could not be read.
   *
   * The journal keeps a boundary for every killed conversation forever. The
   * general listing used to page through all of them on every pass: 85 requests
   * in a row for 14 pending operations in the incident of 2026-12-22, which
   * held every conversation's wake for up to four minutes.
   */
  private async readKillBoundaries(conversationId: string): Promise<boolean> {
    if (!this.port.effectsForConversation) return true;
    let effects: StructuredDeliveryEffect[];
    try { effects = await this.listEffects(conversationId, [KILL_BOUNDARY_KIND]); }
    catch { return false; }
    for (const effect of effects) {
      if (!this.recordKillBoundary(effect)) throw new Error(`structured kill boundary ${effect.eventSeq} is invalid`);
    }
    return true;
  }

  private async listEffects(conversationId?: string, kinds = conversationId === undefined && this.port.effectsForConversation
    ? DELIVERY_EFFECT_KINDS.filter(kind => kind !== KILL_BOUNDARY_KIND) : DELIVERY_EFFECT_KINDS): Promise<StructuredDeliveryEffect[]> {
    if (conversationId === undefined) this.port.takeEffectsReadFailure?.();
    const rawEffects: StructuredDeliveryEffect[] = [];
    let afterEventSeq = 0;
    while (true) {
      const cursor = afterEventSeq;
      const page = conversationId !== undefined && this.port.effectsForConversation
        ? await hedgedRead(async () => this.port.effectsForConversation!(conversationId, kinds, cursor), { afterMs: this.timing.readHedgeMs })
        : await this.port.effects(kinds, afterEventSeq);
      if (page.length === 0) break;
      // An older runtime may ignore the optional key. Page its complete reply
      // before filtering, so a foreign page cannot hide this recipient's work.
      rawEffects.push(...(conversationId === undefined ? page : page.filter(effect => effect.payload.conversationId === conversationId)));
      const nextCursor = Math.max(...page.map((effect) => effect.eventSeq));
      if (!Number.isSafeInteger(nextCursor) || nextCursor <= afterEventSeq) {
        throw new Error("structured delivery effect page did not advance");
      }
      if (page.length < STRUCTURED_DELIVERY_BATCH_SIZE) break;
      afterEventSeq = nextCursor;
    }
    return rawEffects;
  }

  private diagnosticError(...args: unknown[]): void {
    if (this.port.diagnosticError) this.port.diagnosticError(...args);
    else console.error(...args);
  }

  /**
   * A pass that could not list the journal reached no message, so every open
   * record says so, with the moment the next pass will try (incident
   * 2026-10-06: an accepted send must never wait without a reason). A lane
   * still running from an earlier pass keeps its own phase.
   */
  private noteUnlisted(error: unknown, conversationId?: string): void {
    const progress = this.port.progress;
    if (!progress) return;
    const held = new Set([...this.lanes.values()].filter((lane) => !lane.released).map((lane) => lane.current?.operationId));
    const note: DeliveryProgressNote = {
      waitReason: "evidence-unreadable",
      detail: `the delivery journal could not be listed: ${failureReason(error)}`,
      nextWakeMs: this.passRetry.nextDelayMs(),
      executorId: this.executorId,
    };
    try {
      for (const record of progress.open()) {
        if (conversationId !== undefined && record.conversationId !== conversationId) continue;
        if (held.has(record.operationId) || this.activeSteers.has(record.operationId)
          || this.activeInjections.has(record.operationId)) continue;
        progress.note(record.operationId, record.conversationId, note);
      }
    } catch (noteError) {
      this.diagnosticError("[structured delivery] progress record failed", { error: failureReason(noteError) });
    }
  }

  /** Starts one conversation's lane; it leaves the lane map when it ends. */
  private startLane(conversationId: string, drain: (lane: DeliveryLane) => Promise<boolean>): Promise<boolean> {
    const lane: DeliveryLane = {
      conversationId, startedAt: this.timing.now(), current: null, rerun: false, released: false, reconciledAt: null,
      reconciling: null,
    };
    this.lanes.set(conversationId, lane);
    this.lookedAt.set(conversationId, lane.startedAt);
    return (async () => {
      try {
        const blocked = await drain(lane);
        if (blocked === false) this.targetErrors.delete(conversationId);
        return blocked;
      } catch (error) {
        this.targetErrors.set(conversationId, failureReason(error));
        this.diagnosticError("[structured delivery] conversation drain failed", {
          conversationId,
          error: failureReason(error),
        });
        throw error;
      } finally {
        if (this.lanes.get(conversationId) === lane) this.lanes.delete(conversationId);
        /* Work found while it ran, or a lane that outlived its pass, gets a
           pass of its own as soon as it ends. */
        if (lane.rerun || this.timing.now() - lane.startedAt >= this.timing.passBudgetMs) this.retrySoon();
        this.resumeFreshAdmission(conversationId);
      }
    })();
  }

  /**
   * Lets go of a lane whose operation the journal no longer lists.
   *
   * A completing transition clears an operation's effect in the same commit,
   * so an operation absent from the listing has ended — settled by the
   * background deadline, by reconciliation, or by the lane's own late answer.
   * A lane still holding it past the stall bound is waiting on a host that has
   * not answered; its conversation's next messages need not wait with it. The
   * released lane acts on nothing else when it resumes, so the conversation is
   * never drained twice at once.
   */
  private releaseSettledLanes(listed: ReadonlySet<unknown>, preceding: ReadonlySet<DeliveryLane | undefined>, conversationId?: string): void {
    const now = this.timing.now();
    for (const lane of [...this.lanes.values()]) {
      if (conversationId !== undefined && lane.conversationId !== conversationId) continue;
      // Absence cannot end a lane that began after this listing started.
      if (!preceding.has(lane)) continue;
      const current = lane.current;
      if (!current || listed.has(current.operationId) || now - current.since < this.timing.stallMs) continue;
      lane.released = true;
      if (this.lanes.get(lane.conversationId) === lane) this.lanes.delete(lane.conversationId);
      console.warn("[structured delivery] released a lane whose operation settled while its host call ran", {
        conversationId: lane.conversationId, operationId: current.operationId, heldMs: now - current.since,
      });
    }
  }

  /** Open progress records whose operation left the journal's listing ended
      somewhere this executor did not see; their record says so. */
  private settleUnlistedProgress(listed: ReadonlySet<unknown>): void {
    const progress = this.port.progress;
    if (!progress) return;
    const now = this.timing.now();
    for (const [operationId, checkedAt] of this.unlistedChecks) {
      if (now - checkedAt >= UNLISTED_CHECK_MS) this.unlistedChecks.delete(operationId);
    }
    for (const record of progress.open()) {
      if (listed.has(record.operationId) || this.unlistedChecks.has(record.operationId)) continue;
      const laneHolds = [...this.lanes.values()].some((lane) => lane.current?.operationId === record.operationId && !lane.released);
      if (laneHolds) continue;
      /* One journal read per record per interval: the record says how it
         ended, and nothing waits on it. */
      this.unlistedChecks.set(record.operationId, now);
      void this.readStatus(record.operationId).then((durable) => {
        if (!durable.readable || !durable.value || !TERMINAL_DELIVERY_STATUSES.has(durable.value.status)) return;
        this.settleProgress(record.operationId, durable.value.status, durable.value.reason);
      });
    }
  }

  /** A watchdog pass that finds a message nobody looked at when it was due
      records that its wake was lost. A conversation whose lane is running was
      looked at: whatever that lane waits on is its own phase. So was a message
      already handed over whose arrival is still being read back. */
  private noteLostWakes(effects: readonly DeliveryEffect[]): void {
    const progress = this.port.progress;
    if (!progress) return;
    const now = this.timing.now();
    for (const effect of effects) {
      if (!isMessageEffect(effect) || this.lanes.has(effect.conversationId)
        || this.activeSteers.has(effect.operationId) || this.activeInjections.has(effect.operationId)) continue;
      const record = progress.get(effect.operationId);
      const due = record?.nextWakeAt ? Date.parse(record.nextWakeAt) : null;
      // An event wait has no promised timer to lose. The safety pass still
      // checks it, and the host's next state change wakes it independently.
      if (record?.waitReason === "awaiting-turn") continue;
      if (record && (due === null || due + WAKE_GRACE_MS > now)) continue;
      this.noteWait(effect, "wake-lost", { wake: "retry", detail: record ? `due ${Math.round((now - due!) / 1000)}s earlier` : "admitted without a wake" });
    }
  }

  /** The recipient was just seen in a turn, so every message waiting for that
      turn's end keeps a full settlement window from now. The first one alone
      had it: a message behind it aged from its own admission and could be
      closed as never executed while it was only waiting its turn. */
  private renewTurnBoundary(waiting: readonly DeliveryEffect[]): void {
    const deadlineAt = new Date(this.timing.now() + SEND_SETTLEMENT_WINDOW_MS).toISOString();
    for (const effect of waiting) {
      if (isMessageEffect(effect)) this.port.progress?.deadline(effect.operationId, deadlineAt, "turn-boundary");
    }
  }

  // The controller wakes this recipient on turn changes. Unrelated passes
  // must not advance the refusal count, next wake or settlement window.
  private waitForBackground(waiting: readonly DeliveryEffect[], binding: string): void {
    const now = this.timing.now();
    const detail = `waiting for Claude to accept input; ${binding}`;
    for (const effect of waiting) {
      if (!isMessageEffect(effect)) continue;
      const prior = this.port.progress?.get(effect.operationId);
      if (prior?.waitReason === "awaiting-turn" && prior.executorId === this.executorId && prior.detail?.endsWith(binding)
        && Date.parse(prior.nextWakeAt ?? "") > now) continue;
      this.noteWait(effect, "awaiting-turn", { detail, wake: "background" });
      this.renewTurnBoundary([effect]);
    }
  }

  /** Records why a message effect is waiting. Controls carry no reservation and
      are not recorded. */
  private noteWait(
    effect: DeliveryEffect,
    reason: DeliveryWaitReason,
    options: {
      wake?: "retry" | "event" | "none" | "background";
      detail?: string | null;
      attempted?: boolean;
      progressed?: boolean;
      lane?: DeliveryLane;
      /** When the wait began, for one recorded after the fact. */
      sinceMs?: number;
    } = {},
  ): void {
    const message = isMessageEffect(effect);
    if (!message && !isNativeAddEffect(effect)) return;
    if (options.lane) {
      const current = options.lane.current;
      if (!current || current.operationId !== effect.operationId || current.phase !== reason) {
        options.lane.current = {
          operationId: effect.operationId,
          phase: reason,
          since: this.timing.now(),
          replacesTurn: message && effect.kind !== "inject" && effect.policy === "interrupt-active",
        };
      }
    }
    const progress = this.port.progress;
    if (!progress) return;
    const note: DeliveryProgressNote = {
      waitReason: reason,
      ...(message ? { kind: effect.kind } : {}),
      executorId: this.executorId,
      /* A wait the queue scheduled a retry for is looked at within the retry
         delay; every other wait ends with an event, and the watchdog's
         safety pass looks at it if that event never comes. */
      nextWakeMs: options.wake === "none" ? null
        : options.wake === "background" ? BACKGROUND_RECHECK_MS
        : options.wake === "retry" ? this.timing.retryMs : this.timing.safetyPassMs,
      ...(options.detail !== undefined ? { detail: options.detail } : {}),
      ...(options.attempted ? { attempted: true } : {}),
      ...(options.progressed ? { progressed: true } : {}),
      ...(options.sinceMs !== undefined ? { sinceMs: options.sinceMs } : {}),
    };
    try { progress.note(effect.operationId, effect.conversationId, note); }
    catch (error) { this.diagnosticError("[structured delivery] progress record failed", { error: failureReason(error) }); }
  }

  private observeWrite(write: NativeWrite, mark: DeliveryTimingMark): void {
    if (mark !== "claude-write-end" || write.written) return;
    write.written = true;
    if (this.retirementExecutor.retired) return;
    // A window vacancy can wake two followers together. The second may
    // have found the first still preparing its write and no further vacancy
    // event will fire. Resume that recipient when the write actually lands.
    if (write.waitingConversation) void this.wakeConversation(write.waitingConversation).catch(() => this.retrySoon());
    else this.retrySoon();
  }

  private markTiming(operationId: string, mark: DeliveryTimingMark, at = new Date(this.timing.now()).toISOString()): void {
    try { this.port.progress?.mark?.(operationId, mark, at); }
    catch { /* Diagnostics cannot affect delivery. */ }
  }

  private settleProgress(operationId: string, status: string, reason: string | null | undefined): void {
    const progress = this.port.progress;
    // A native add is "applied" while Codex can still edit or remove it.
    // Only the subsequent proof or removal ends the message.
    if (!progress || status === "applied" || !TERMINAL_DELIVERY_STATUSES.has(status)) return;
    try { progress.settle(operationId, progressTerminalState(status), reason ?? null); }
    catch (error) { this.diagnosticError("[structured delivery] progress record failed", { error: failureReason(error) }); }
  }

  /**
   * Runs one read or write a message's delivery depends on, with the lane
   * saying which one it is waiting on.
   *
   * Journal status, the durable record, host state, the writer claim, the
   * generation binding and the `delivering` write all come before the first
   * recorded phase of a hand-over, and any of them can stay unanswered. The
   * step is kept on the lane, which costs nothing on the ordinary pass where
   * each answers at once; the watchdog records one that outlasts the stall
   * bound, with the moment it actually began.
   */
  private async checking<T>(lane: DeliveryLane | undefined, effect: DeliveryEffect, detail: string, wait: () => Promise<T>): Promise<T> {
    /* A native add carries its message's record (A6), so its steps are
       tracked too; it never replaces a turn. */
    const message = isMessageEffect(effect);
    if (!lane || (!message && !isNativeAddEffect(effect))) return wait();
    const previous = lane.current;
    const mine: NonNullable<DeliveryLane["current"]> = {
      operationId: effect.operationId,
      phase: "checking",
      since: this.timing.now(),
      replacesTurn: message && effect.kind !== "inject" && effect.policy === "interrupt-active",
      step: { effect, detail, recorded: false },
    };
    lane.current = mine;
    try {
      return await wait();
    } finally {
      if (lane.current === mine) lane.current = previous;
    }
  }

  /**
   * The watchdog, run every couple of seconds by the controller and never
   * dependent on a browser being open.
   *
   * It marks an active phase that ran past the stall bound, starts original-key
   * reconciliation for a lane that made no progress for the reconciliation
   * bound, and runs a light pass when a recorded wake is overdue or no pass ran
   * for {@link StructuredDeliveryQueueTiming.safetyPassMs}: a turn-end event
   * or an admission wake that never arrived costs a few seconds, and nothing
   * waits for the next unrelated message.
   *
   * Marking and starting are synchronous and awaited by nothing, so one
   * conversation's unanswered evidence read never delays another's stall
   * mark, reconciliation or replacement wake.
   */
  async tick(): Promise<void> {
    if (this.retirementExecutor.retired) return;
    const now = this.timing.now();
    const progress = this.port.progress;
    for (const lane of [...this.lanes.values()]) {
      const current = lane.current;
      if (!current) continue;
      const held = now - current.since;
      /* A step is kept off the record until it lasts; one that did is
         recorded from when it began. */
      if (held >= this.timing.stallMs && current.step && !current.step.recorded) {
        current.step.recorded = true;
        this.noteWait(current.step.effect, "checking", { detail: current.step.detail, sinceMs: current.since });
      }
      /* A lane still checking has handed nothing to a host. */
      if (held >= this.timing.interruptReconcileMs && current.phase !== "checking"
        && (lane.reconciledAt === null || now - lane.reconciledAt >= this.timing.interruptReconcileMs)) {
        this.reconcileHeldLane(lane);
      }
    }
    /* The stall mark reads the record, the one thing that outlives the lane
       and the executor that wrote it: an acknowledged interrupt whose turn
       keeps running, a hand-over whose arrival is still being read back, an
       inherited `delivering` fence. Each is dated from its own phase and last
       progress, and marking it changes nothing about the delivery itself. */
    for (const record of progress?.open() ?? []) {
      if (!ACTIVE_DELIVERY_PHASES.has(record.waitReason) || record.stalledSince) continue;
      const quietSince = Math.max(Date.parse(record.phaseSince), Date.parse(record.lastProgressAt));
      if (!(now - quietSince >= this.timing.stallMs)) continue;
      try { progress?.stalled(record.operationId); }
      catch (error) { this.diagnosticError("[structured delivery] progress record failed", { error: failureReason(error) }); }
    }
    if (this.lastListed) this.settleUnlistedProgress(this.lastListed);
    let wake = now - this.lastPassStartedAt >= this.timing.safetyPassMs;
    const unlistedDue: DeliveryProgressRecord[] = [];
    const freshWakes = new Set<string>();
    for (const [id, watch] of this.windows) {
      if (now < watch.due) continue;
      watch.cancel();
      freshWakes.add(id);
    }
    const open = progress?.open() ?? [];
    if (this.lookedAt.size > 0) {
      const waiting = new Set(open.map(record => record.conversationId));
      for (const id of this.lookedAt.keys()) if (!waiting.has(id)) this.lookedAt.delete(id);
    }
    for (const record of open) {
      if (this.lanes.has(record.conversationId) || !record.nextWakeAt) continue;
      /* The turn this message waits for may have ended with its wake lost. */
      if ((record.waitReason === "awaiting-turn" || record.waitReason === "conversation-busy")
        && this.turnEndRecheckDue(record.conversationId, now)) {
        freshWakes.add(record.conversationId);
        continue;
      }
      const movedAt = Math.max(Date.parse(record.phaseSince), Date.parse(record.lastProgressAt));
      const unlisted = this.lastListed && !this.lastListed.has(record.operationId) && movedAt < this.lastListedStartedAt;
      if (!unlisted && record.kind === "send" && this.resolveHost(record.conversationId)
        && Date.parse(record.nextWakeAt) <= now
        && (record.waitReason === "queued" || record.waitReason === "wake-lost" || record.waitReason === "evidence-unreadable")) {
        freshWakes.add(record.conversationId);
        continue;
      }
      if (Date.parse(record.nextWakeAt) + WAKE_GRACE_MS > now) continue;
      /* A record the last listing did not hold, and that has not moved
         since, is a message the journal does not have yet: a pass of this
         queue cannot reach it, and its wake belongs to the drain that holds it. */
      if (unlisted) unlistedDue.push(record);
      else wake = true;
    }
    if (unlistedDue.length > 0) {
      try { this.port.unlistedWakeDue?.(unlistedDue); }
      catch (error) { this.diagnosticError("[structured delivery] unlisted wake failed", { error: failureReason(error) }); }
    }
    /* Started together: one conversation's unanswered read must not hold the
       general pass the others wait for. */
    const fresh = Promise.all([...freshWakes].map(conversationId => this.drainFreshAdmission(conversationId).catch(() => this.retrySoon())));
    if (wake) {
      // A wake discovered during an in-flight listing belongs to its next
      // pass. Keep it owed now, even if no later watchdog tick arrives.
      if (this.activeDrain) { this.rerun = true; this.retrySoon(); }
      else await this.drain({ safety: true }).catch(() => undefined);
    }
    await fresh;
  }

  private turnEndRecheckDue(conversationId: string, now: number): boolean {
    const quietMs = now - (this.lookedAt.get(conversationId) ?? 0);
    if (quietMs < ENDED_TURN_RECHECK_MS) return false;
    const host = this.resolveHost(conversationId);
    if (!host) return false;
    const state = host.agentControlState?.();
    return state ? state.idle : quietMs >= UNKNOWN_TURN_RECHECK_MS;
  }

  /**
   * Original-key reconciliation for a lane whose host call has not answered.
   *
   * Reads the host's own evidence for this operation and nothing else: when
   * it proves the message arrived the operation settles delivered, and the
   * next pass lets the lane go. When it proves nothing the operation keeps its
   * `delivering` fence — execution cannot be disproved, so nothing is sent
   * again and the settlement deadline still ends it.
   *
   * Started and never awaited. One read per lane is in flight at a time; one
   * that has not answered within
   * {@link StructuredDeliveryQueueTiming.reconcileReadMs} frees the lane for
   * its next reconciliation, and its answer is still honoured when it comes:
   * it settles the same operation under the same key and writes no input.
   */
  private reconcileHeldLane(lane: DeliveryLane): void {
    const current = lane.current;
    if (!current || !this.port.confirmedDelivery || lane.reconciling) return;
    const fence = {};
    lane.reconciling = fence;
    lane.reconciledAt = this.timing.now();
    const { operationId, phase } = current;
    const note = (detail: string, attempted: boolean) => {
      /* The lane moved on: its record says what it waits on now. */
      if (lane.current?.operationId !== operationId || lane.current.phase !== phase) return;
      try { this.port.progress?.note(operationId, lane.conversationId, { waitReason: phase, detail, attempted }); }
      catch (error) { this.diagnosticError("[structured delivery] progress record failed", { error: failureReason(error) }); }
    };
    const release = () => { if (lane.reconciling === fence) lane.reconciling = null; };
    let overdue = false;
    const bound = setTimeout(() => {
      overdue = true;
      note("reconciling: host evidence has not answered; the send is still held", true);
      release();
    }, this.timing.reconcileReadMs);
    (bound as { unref?: () => void }).unref?.();
    void readEvidence(() => this.port.confirmedDelivery!(operationId), "host delivery evidence is unavailable")
      .then(async (evidence) => {
        clearTimeout(bound);
        note(!evidence.readable ? "reconciling: host evidence unreadable"
          : evidence.value ? "reconciling: host evidence shows it arrived" : "reconciling: no host evidence yet; the send is still held",
        !overdue);
        if (evidence.readable && evidence.value) {
          await this.transitionUnlessSettled(operationId, "delivered", confirmationDetails(evidence.value));
          this.retrySoon();
        }
      })
      .catch((error) => {
        this.diagnosticError("[structured delivery] lane reconciliation failed", { operationId, error: failureReason(error) });
      })
      .finally(() => { clearTimeout(bound); release(); });
  }

  /**
   * Original-key reconciliation for an interrupt-active send whose interrupt
   * made no progress for {@link StructuredDeliveryQueueTiming.interruptReconcileMs}.
   *
   * The interrupt was issued and the turn kept running, so nothing was handed
   * to the engine under this operation by this executor. The host's evidence is
   * read first, because an earlier executor may have handed it over: proof of
   * arrival settles it delivered. Without proof the interrupt is issued again,
   * on the turn running now, under the same operation, which the host
   * deduplicates; a message is never written twice by this path.
   *
   * The evidence read waits at most
   * {@link StructuredDeliveryQueueTiming.reconcileReadMs}. One that has not
   * answered by then is unreadable evidence: the lane ends, the operation
   * keeps its fences, and the next pass takes it from there under the same
   * key — interrupting again while the turn runs, handing it over once the
   * host is idle. The late answer is still honoured: proof of arrival settles
   * the same operation, and the `delivering` write's
   * `fromStatuses` fence refuses any later hand-over of it.
   */
  private async reconcileStalledInterrupt(effect: SendEffect): Promise<"delivered" | "reissue" | "wait"> {
    const now = this.timing.now();
    const issuedAt = this.interruptIssuedAt.get(effect.operationId);
    if (issuedAt === undefined) {
      this.interruptIssuedAt.set(effect.operationId, now);
      return "wait";
    }
    if (now - issuedAt < this.timing.interruptReconcileMs) return "wait";
    this.interruptIssuedAt.set(effect.operationId, now);
    let evidence: Evidence<boolean | ConfirmedSendEvidence | null> | null = null;
    if (this.port.confirmedDelivery) {
      this.noteWait(effect, "interrupt-reconciling", {
        attempted: true, wake: "retry", detail: "reading the host's evidence for this message",
      });
      const read = readEvidence(() => this.port.confirmedDelivery!(effect.operationId), "host delivery evidence is unavailable");
      let bound: ReturnType<typeof setTimeout> | null = null;
      const overdue = new Promise<null>((resolve) => {
        bound = setTimeout(() => resolve(null), this.timing.reconcileReadMs);
        (bound as { unref?: () => void }).unref?.();
      });
      const answered = await Promise.race([read, overdue]);
      if (bound) clearTimeout(bound);
      if (answered === null) {
        void read.then(async (late) => {
          if (late.readable && late.value && await this.transitionUnlessSettled(effect.operationId, "delivered", confirmationDetails(late.value)).catch(() => false)) {
            this.retrySoon();
          }
        });
        evidence = { readable: false, reason: "host delivery evidence did not answer in time" };
      } else {
        evidence = answered;
      }
    }
    if (evidence?.readable && evidence.value) {
      if (await this.transitionUnlessSettled(effect.operationId, "delivered", confirmationDetails(evidence.value))) return "delivered";
      return "wait";
    }
    this.interruptAcknowledged.delete(effect.operationId);
    this.noteWait(effect, "interrupt-reconciling", {
      ...(evidence === null ? { attempted: true } : {}),
      wake: "retry",
      detail: evidence === null ? "no host evidence reader; interrupting the running turn again"
        : evidence.readable ? "no host evidence it arrived; interrupting the running turn again"
          : "host evidence unreadable or unanswered; interrupting the running turn again",
    });
    this.retrySoon();
    return "reissue";
  }

  /** Native execution has its own target budget: a parked pick or a successful
      send elsewhere must not reset a failed journal read. Keep the original
      effect/receipt in custody, and let controls reach their own drain. */
  private async executeNative(effect: Extract<DeliveryEffect, { kind: "native-queue" }>, reason?: string, lane?: DeliveryLane): Promise<boolean | "host-gone"> {
    const retry = this.nativeExecutionRetries.get(effect.conversationId) ?? new RetryBackoff();
    this.nativeExecutionRetries.set(effect.conversationId, retry);
    if (!retry.ready()) { this.retrySoon(); return false; }
    try {
      if (!this.port.nativeQueueExecute) throw new Error("native queue executor is unavailable");
      const note = (wait: DeliveryWaitReason, detail?: string | null) =>
        this.noteWait(effect, wait, { wake: wait === "awaiting-turn" ? "event" : "retry", ...(detail !== undefined ? { detail } : {}) });
      /* The executor's own reads (status, the native journal, the input, the
         host's health) come before its first recorded phase, and each is
         tracked on the lane the same way the queue's own reads are. */
      const step = <T>(detail: string, wait: () => Promise<T>) => this.checking(lane, effect, detail, wait);
      /* The fence every message send passes before its first actuation, asked
         under the add's own operation id (#1131). */
      const settled = () => this.checking(lane, effect, "reading the durable delivery record", async () => {
        const seat = effect.action === "add" ? await (this.port.seatRecipientAsync?.(effect.conversationId) ?? this.port.seatRecipient?.(effect.conversationId)) : undefined;
        if (seat?.kind === "unknown") return { readable: false as const, reason: seat.reason };
        if (seat?.kind === "revoked") throw new StructuredSendRefusedError(seat.reason);
        const retired = await readEvidence(() => !!this.port.conversationRetired?.(effect.conversationId), "runtime switch retirement is unavailable");
        return !retired.readable || retired.value ? retired : this.readSettled(effect.operationId);
      });
      const execution = await this.port.nativeQueueExecute(effect, reason, note, step, settled);
      if (execution === false) {
        this.retrySoon();
        return false;
      }
      this.nativeExecutionRetries.delete(effect.conversationId);
      return execution ?? true;
    } catch (error) {
      retry.fail();
      this.retrySoon();
      throw error;
    }
  }

  private async drainTarget(effects: DeliveryEffect[], lane?: DeliveryLane, guardedLease?: ActuationLease,
    killedGenerations = new Set<string>()): Promise<boolean> {
    let updateHeld = false;
    /* An add this queue holds for the end of the running turn. Later effects
       may still join, end or replace that turn; none may open one before it. */
    let turnOwed = false;
    const waitAll = (reason: DeliveryWaitReason, wake: "retry" | "event" = "event", detail?: string | null) => {
      for (const effect of effects) this.noteWait(effect, reason, { wake, ...(detail !== undefined ? { detail } : {}) });
    };
    if (this.port.handoffHeld?.()) { waitAll("update-handoff"); return true; }
    if (effects.length > 0 && effects.every(effect => effect.kind === "native-queue")
      && this.nativeExecutionRetries.get(effects[0]!.conversationId)?.ready() === false) {
      this.retrySoon();
      return true;
    }
    // A general safety pass can see the same wait many times. A matching
    // live turn needs no journal round trip until its fallback is due.
    const only = effects.length === 1 ? effects[0] : undefined;
    if (only?.kind === "send") {
      const prior = this.port.progress?.get(only.operationId);
      if (prior?.executorId === this.executorId && prior.waitReason === "awaiting-turn"
        && prior.detail?.includes(CLAUDE_BACKGROUND_TURN_PREFIX) && Date.parse(prior.nextWakeAt ?? "") > this.timing.now()) {
        const host = this.resolveHost(only.conversationId);
        const current = host?.agentControlState?.();
        if (host && current?.status === "active" && current.turnId?.startsWith(CLAUDE_BACKGROUND_TURN_PREFIX)
          && prior.detail.endsWith(backgroundBinding(host, current))) return true;
      }
    }
    const latestSwitch = effects.filter(isReconfigureEffect).reduce<StructuredReconfigureEffect | null>(
      (latest, effect) => !latest || effect.eventSeq > latest.eventSeq ? effect : latest, null);
    const switchDeferred = latestSwitch
      && this.reconfigureRetries.get(latestSwitch.operationId)?.ready() === false;
    if (switchDeferred && latestSwitch?.accountId) {
      this.retrySoon();
      waitAll("switching-accounts", "retry");
      effects = effects.filter(isControlEffect);
      if (effects.length === 0) return true;
    }
    const openEffects: DeliveryEffect[] = [];
    const durableStatuses = new Map<string, StructuredOperationStatus | null>();
    let nativeReceiptUnavailable = false;
    for (const effect of effects) {
      if (effect.kind === "native-queue" && this.nativeExecutionRetries.get(effect.conversationId)?.ready() === false) {
        nativeReceiptUnavailable = true;
        continue;
      }
      const durable = await this.checking(lane, effect, "reading the delivery journal status", () => this.readStatus(effect.operationId));
      if (!durable.readable) {
        if (isReconfigureEffect(effect)) {
          const retry = this.reconfigureRetries.get(effect.operationId) ?? new RetryBackoff();
          retry.fail();
          this.reconfigureRetries.set(effect.operationId, retry);
        }
        if (effect.kind === "native-queue") {
          const retry = this.nativeExecutionRetries.get(effect.conversationId) ?? new RetryBackoff();
          retry.fail();
          this.nativeExecutionRetries.set(effect.conversationId, retry);
          nativeReceiptUnavailable = true;
          this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "delivery journal status is unavailable" });
          continue;
        }
        this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "delivery journal status is unavailable" });
        return this.fenceUnavailable();
      }
      if (durable.value && TERMINAL_DELIVERY_STATUSES.has(durable.value.status)) {
        this.settleProgress(effect.operationId, durable.value.status, durable.value.reason);
        forgetRetirementOperation(effect.operationId);
        this.firstDispatches.delete(effect.operationId);
        this.contendedRecoveries.delete(effect.operationId);
        continue;
      }
      // The acknowledgement may have vanished after journal admission. Recover
      // an unconditional kill's saved cohort before expiry or any actuation.
      // A refused fence leaves the kill owed, including across another restart.
      if (effect.kind === "kill" && !effect.targets && !effect.onlyIfIdle && effect.pendingSendIds?.length) {
        const fenced = await readEvidence(async () => {
          if (!this.port.fencePendingSends) throw new Error("pending delivery fence is unavailable");
          await this.port.fencePendingSends(effect.pendingSendIds!);
        }, "pending delivery fence is unavailable");
        if (!fenced.readable) return this.fenceUnavailable();
        if (lane?.released || this.retirementExecutor.retired || this.port.handoffHeld?.()) return true;
      }
      if (effect.kind === "kill" && effect.onlyIfIdle && durable.value?.status === "delivering") {
        const owner = durable.value.retirementClaim;
        const localOwner = owner ? retirementExecutors.get(owner.executorId) : undefined;
        const finishedLocalOwner = !!owner && !!localOwner && localOwner.retired && !localOwner.draining
          && localOwner.pendingClaims.has(effect.operationId)
          && sameRecordedProcessIdentity(owner.process, localOwner.claim.process);
        if (!owner || (owner.executorId !== this.executorId && !finishedLocalOwner && !processIdentityProvenDead(owner.process))) {
          this.retrySoon();
          return true;
        }
        await this.port.transition(effect.operationId, "queued", { reason: "retirement executor ended" },
          { retirementClaim: finishedLocalOwner ? localOwner!.claim : this.retirementClaim, fromStatuses: ["delivering"] });
        forgetRetirementOperation(effect.operationId, owner.executorId);
        this.retrySoon();
        return true;
      }
      /* An account pick is an intent, and it waits for the next engagement however long that is (#1846):
         the settlement window is for a control that got stuck, which a switch nobody has engaged is not. */
      const expired = isRuntimeControlEffect(effect) && !isParkableSwitch(effect, durable.value)
        ? expiredControlSettlement(effect, durable.value, this.timing.now())
        : null;
      if (expired) {
        if (isReconfigureEffect(effect)) {
          await this.transitionReconfigure(effect, expired.status, { reason: expired.reason }, latestSwitch ?? effect);
        } else {
          await this.transitionUnlessSettled(effect.operationId, expired.status, { reason: expired.reason });
        }
        continue;
      }
      durableStatuses.set(effect.operationId, durable.value);
      // Direct relays (including redirects) carry a next-turn fence even
      // when urgent. Keep their place in the inbox. Only the matching relay
      // can join a supported turn, with authority rechecked at the write.
      if (effect.kind === "send" && effect.policy === "steer-or-queue" && effect.turnId === null
        && effect.origin?.role === "legatus" && effect.origin.project && this.port.authorizeDispatch
        && (effect.operationId.startsWith("legatus_") || effect.operationId.startsWith("seat_redirect_"))) {
        const binding = relayBinding(effect.operationId);
        const host = this.resolveHost(effect.conversationId);
        if (binding?.urgent === 1 && binding.sender === effect.origin.conversationId && binding.recipient === effect.conversationId
          && host?.acceptsInputDuringTurn && host.sendWaitsForRunningTurn && host.supportsSteer === false) {
          openEffects.push({ ...effect, turnId: undefined, urgentRelayHost: host });
          continue;
        }
      }
      // Effects persisted before the turn was stamped into their payload
      // still have their original live-turn binding on the admission receipt.
      openEffects.push(effect.kind === "inject" && effect.turnId === undefined && typeof durable.value?.turnId === "string"
        ? { ...effect, turnId: durable.value.turnId } : effect);
    }
    // An unreadable native receipt retains the message/switch barrier, while
    // interrupt/answer/kill can still use their independently readable receipts.
    effects = nativeReceiptUnavailable ? openEffects.filter(isControlEffect) : openEffects;
    if (nativeReceiptUnavailable) this.retrySoon();
    const reconfigures = effects.filter(isReconfigureEffect);
    const currentReconfigure = reconfigures.reduce<StructuredReconfigureEffect | null>(
      (current, effect) => !current || effect.eventSeq > current.eventSeq ? effect : current,
      null,
    );
    // Controls keep their precedence. Only a queued model change yields to
    // live context: ordinary sends still wait for the chosen profile, and an
    // applying switch already owns the writer handoff.
    const liveContextBeforeSwitch = currentReconfigure && !currentReconfigure.accountId
      && durableStatuses.get(currentReconfigure.operationId)?.status !== "applying"
      ? effects.filter(effect => effect.kind === "inject" && typeof effect.turnId === "string") : [];
    if (liveContextBeforeSwitch.length) {
      const contextIds = new Set(liveContextBeforeSwitch.map(effect => effect.operationId));
      const priority = (effect: DeliveryEffect) =>
        isControlEffect(effect) ? 0 : contextIds.has(effect.operationId) ? 1 : 2;
      effects.sort((left, right) => priority(left) - priority(right));
    }
    /* A pick after a terminal provider turn applies now (#1983). Other idle
       picks retain the next-engagement behavior from #1846. */
    const engaged = effects.some(isEngagement)
      || Boolean(currentReconfigure && this.port.terminalTurn?.(currentReconfigure.conversationId));
    const conversationId = effects[0]?.conversationId;
    const readHold = () => conversationId ? this.port.switchHold?.(conversationId) ?? null : null;
    let hold = readHold();
    const canCoalesce = (effect: DeliveryEffect): boolean => {
      if (effect.kind !== "send" || urgentSeatSend(effect)) return false;
      const host = this.resolveHost(effect.conversationId);
      return !effect.operationId.startsWith(CHECKOUT_MERGER_OPERATION_PREFIX) && !effect.onlyIfIdle && (effect.turnId === undefined || effect.turnId === null)
        && ["queue", "steer-or-queue", "interrupt-active"].includes(effect.policy ?? "")
        && host?.coalescesQueuedInput === true && host.sendWaitsForRunningTurn === true
        && host.supportsSteer === false
        && this.port.coalescesConversation?.(effect.conversationId) === true && !!this.port.bindDeliveryBatch;
    };
    // Terminal receipts disappear from the outbox. Verify their own key
    // before retiring an observer whose original host promise never answered.
    for (const [id, active] of this.activeSteers) {
      if (!active.nativeWrite || active.conversationId !== conversationId || durableStatuses.has(id)) continue;
      const status = await readEvidenceWithin(() => this.port.status?.(id), this.timing.reconcileReadMs);
      if (this.activeSteers.get(id) !== active || !status.readable || !status.value
        || !TERMINAL_DELIVERY_STATUSES.has(status.value.status)) continue;
      this.activeSteers.delete(id);
      this.settleProgress(id, status.value.status, status.value.reason);
    }
    // Select before claiming. Overflow stays queued for the next turn.
    // A previous handover keeps its receipt check below, but takes no
    // bytes or member slots from the next writable batch.
    const coalescingEffects = effects.filter(effect => !this.activeSteers.has(effect.operationId) && canCoalesce(effect)) as SendEffect[];
    let urgentThrough: number | undefined;
    const coalescingBacklog = new Map(coalescingEffects.map(effect => [effect.operationId, effect] as const));
    if (coalescingEffects.length) {
      const { coalescingIds, selectedIds } = await withViewerOperation("delivery.inbox-batch", async () => {
        const coalescingIds = new Set(coalescingEffects.map(effect => effect.operationId));
        const membership = composeBatch(coalescingEffects.map(effect => {
          const status = durableStatuses.get(effect.operationId);
          const entry: QueueEntry = {
            id: effect.operationId,
            content: effect.content,
            contentDigest: effect.contentDigest,
            text: effect.content.text,
            images: effect.content.images,
            expectedTurnId: null,
            ...(effect.runtime ? { runtime: effect.runtime } : {}),
            ...(effect.selectedContext ? { selectedContext: effect.selectedContext } : {}),
            ...(effect.origin ? { origin: effect.origin } : {}),
          };
          return { entry, admittedAt: status?.admittedAt ?? status?.at ?? "", eventSeq: effect.eventSeq,
            priority: isOperatorSend(effect) };
        }));
        return { coalescingIds, selectedIds: new Set(membership.members.map(member => member.entry.id)) };
      });
      effects = effects.filter(effect => !coalescingIds.has(effect.operationId) || selectedIds.has(effect.operationId));
      urgentThrough = coalescingEffects.findLast(effect => effect.urgentRelayHost && selectedIds.has(effect.operationId))?.eventSeq;
    }
    if (conversationId) {
      if (!effects.some(isOperatorSend)) this.operatorRounds.delete(conversationId);
      effects = orderByAuthor(effects, effect => !canCoalesce(effect), this.operatorRounds.get(conversationId));
    }
    type Prepared = { member: InboxMember; effect: SendEffect; host: EngineHost; context: SendSettlementContext; generationId: string; assertCurrent: () => void };
    let pendingBatch: Prepared[] = [];
    const releaseBatch = async (reason: string) => {
      const pending = pendingBatch; pendingBatch = [];
      for (const p of pending) {
        this.firstDispatches.delete(p.effect.operationId);
        await this.transitionUnlessSettled(p.effect.operationId, "queued", { reason });
      }
    };
    const flushBatch = async (): Promise<boolean> => withViewerOperation("delivery.inbox-batch", async () => {
      if (!pendingBatch.length) return false;
      const pending = pendingBatch;
      if (lane?.released || this.retirementExecutor.retired || this.port.handoffHeld?.()) {
        await releaseBatch("inbox hand-over deferred"); return true;
      }
      const lastSelectedSeq = Math.max(...pending.map(p => p.member.eventSeq));
      const selectedOrdinaryBefore = pending.filter(p => !p.member.priority && p.member.eventSeq < lastSelectedSeq).length;
      const backlogOrdinaryBefore = [...coalescingBacklog.values()].filter(effect => effect.eventSeq < lastSelectedSeq
        && !isOperatorSend(effect)).length;
      const composed = composeBatch(pending.map(p => p.member), Math.max(0, backlogOrdinaryBefore - selectedOrdinaryBefore));
      const selectedIds = new Set(composed.members.map(m => m.entry.id));
      const selected = pending.filter(p => selectedIds.has(p.effect.operationId));
      const remaining = pending.filter(p => !selectedIds.has(p.effect.operationId));
      // Unselected members keep their own original slot for the next turn.
      for (const p of remaining) await this.transitionUnlessSettled(p.effect.operationId, "queued", { reason: "inbox message bound" });
      pendingBatch = selected;
      const first = selected[0]!;
      // composeBatch supplies an idle helper default. Native active admission
      // keeps caller identity separate from this attempt's observed turn.
      const attemptTurnId = first.member.entry.attemptTurnId;
      if (first.host.usesNativeInputIdentity === true || attemptTurnId !== undefined) {
        composed.entry.expectedTurnId = first.effect.turnId;
        composed.entry.attemptTurnId = attemptTurnId;
      }
      const priorityRuntime = selected.find(p => p.member.priority && p.effect.runtime)?.effect.runtime;
      if (priorityRuntime) composed.entry.runtime = priorityRuntime;
      try {
        if (composed.entry.parts && !await this.checking(lane, first.effect, "binding delivery.inbox-batch", async () =>
          this.port.bindDeliveryBatch!(composed.entry.id, selected.map(p => p.effect.operationId), first.generationId))) {
          await releaseBatch("inbox membership could not be bound"); this.retrySoon(); return true;
        }
      } catch {
        await releaseBatch("inbox membership could not be bound"); this.retrySoon(); return true;
      }
      // The bind may have waited. Refresh every durable fence before actuation.
      for (const p of selected) {
        const state = await this.readStatus(p.effect.operationId);
        const settled = await this.readSettled(p.effect.operationId);
        if (!state.readable || (state.value && state.value.status !== "delivering") || !settled.readable || settled.value) {
          await releaseBatch("inbox member changed before hand-over"); this.retrySoon(); return true;
        }
      }
      let memberRefused: Prepared | undefined;
      const authorize = () => {
        if (lane?.released || this.retirementExecutor.retired || this.port.handoffHeld?.()
          || this.resolveHost(first.effect.conversationId) !== first.host) throw new StructuredDispatchDeferredError("inbox hand-over deferred");
        const seat = this.port.seatRecipient?.(first.effect.conversationId);
        if (seat?.kind === "unknown") throw new StructuredDispatchDeferredError(seat.reason);
        if (seat?.kind === "revoked") throw new StructuredSendRefusedError(seat.reason);
        const retired = this.port.conversationRetired?.(first.effect.conversationId);
        if (retired) throw new StructuredSendRefusedError(retired);
        for (const p of selected) {
          try { p.assertCurrent(); } catch (error) {
            if (error instanceof StructuredSendRefusedError && error.message === SEND_LOST_REASON) memberRefused = p;
            throw error;
          }
          if (p.effect.roleMemoryRevision && roleMemoryRevisionToken() !== p.effect.roleMemoryRevision) {
            memberRefused = p;
            throw new RoleMemoryRefusal("LESSON_PRIVACY_UNAVAILABLE", ROLE_MEMORY_CHANGED_MESSAGE);
          }
          try { this.port.authorizeDispatch?.(p.effect.operationId, p.effect.conversationId, p.effect.origin); }
          catch (error) { memberRefused = p; throw error; }
        }
      };
      const nativeWrite = { written: false };
      const receive = async (): Promise<{ receipt: DeliveryReceipt } | { error: unknown }> => {
        try {
          authorize();
          const observeTiming: DeliveryTimingObserver = mark => {
            this.observeWrite(nativeWrite, mark);
            for (const p of selected) this.markTiming(p.effect.operationId, mark);
          };
          observeTiming("host-send");
          return { receipt: await first.host.send(composed.entry, undefined, authorize, observeTiming) };
        } catch (error) { return { error }; }
      };
      pendingBatch = [];
      const settle = async (outcome: { receipt: DeliveryReceipt } | { error: unknown }): Promise<boolean> => {
        if (memberRefused && "error" in outcome) {
          for (const p of selected) {
            if (p === memberRefused) await this.settleSendOutcome(p.effect, p.host, outcome, p.context);
            else await this.transitionUnlessSettled(p.effect.operationId, "queued", { reason: "inbox member authorization refused" });
          }
          this.retrySoon(); return true;
        }
        let stopped = remaining.length > 0;
        for (const p of selected) {
          if ((attemptTurnId != null || nativeDetached) && this.activeSteers.get(p.effect.operationId)?.nativeWrite !== nativeWrite) continue;
          this.firstDispatches.delete(p.effect.operationId);
          if (nativeWrite.written || !attemptTurnId?.startsWith(CLAUDE_BACKGROUND_TURN_PREFIX)) {
            this.noteWait(p.effect, "dispatching", { lane, detail: `handed over in one message with ${selected.length - 1} others` });
          }
          if ("error" in outcome && !(outcome.error instanceof StructuredDispatchDeferredError)
            && !(outcome.error instanceof StructuredSendRefusedError) && !(outcome.error instanceof NativeQueueProtocolRefusal)
            && !(outcome.error instanceof RoleMemoryRefusal && outcome.error.message === ROLE_MEMORY_CHANGED_MESSAGE)) {
            await this.settleUnanswered(p.effect.operationId, `${DELIVERY_UNVERIFIED_AFTER_ACTUATION}: ${failureReason(outcome.error)}`);
            stopped = true;
          } else if (await this.settleSendOutcome(p.effect, p.host, outcome, p.context) === "stop") stopped = true;
        }
        return stopped;
      };
      const nativeDetached = first.host.supportsQueuedSend === true && first.host.coalescesQueuedInput === true
        && first.host.sendWaitsForRunningTurn === true;
      if (attemptTurnId != null || nativeDetached) {
        const settling = receive().then(settle).then(() => undefined).finally(() => {
          for (const p of selected) {
            if (this.activeSteers.get(p.effect.operationId)?.nativeWrite === nativeWrite) this.activeSteers.delete(p.effect.operationId);
          }
          this.retrySoon();
        });
        for (const p of selected) {
          this.firstDispatches.delete(p.effect.operationId);
          this.activeSteers.set(p.effect.operationId, { conversationId: p.effect.conversationId,
            turnId: attemptTurnId ?? composed.entry.id, nativeHost: first.host, nativeWrite, awaitsToolBoundary: true, settling });
          this.noteWait(p.effect, "dispatching", { wake: "none", detail: "waiting for native admission or its receipt" });
        }
        void settling.catch(() => undefined);
        return remaining.length > 0;
      }
      return settle(await receive());
    });
    const operatorReplacementAfter = (index: number) => effects.slice(index + 1).some(later => {
      const status = durableStatuses.get(later.operationId)?.status;
      return later.kind === "send" && later.conversationId === effects[index]!.conversationId
        && later.policy === "interrupt-active" && later.origin?.kind === "operator"
        && (status === "queued" || status === "pending");
    });
    try {
    for (const [index, effect] of effects.entries()) {
      const priorityRuntimeCanJoin = effect.kind === "send" && effect.policy === "interrupt-active" && effect.origin?.kind === "operator"
        && effect.runtime && pendingBatch.every(p => !p.effect.runtime);
      if (pendingBatch.length && (!canCoalesce(effect)
        || pendingBatch[0]!.host !== this.resolveHost(effect.conversationId)
        || effect.kind === "send" && pendingBatch[0]!.effect.turnId !== effect.turnId
        || (JSON.stringify(pendingBatch[0]!.effect.runtime) !== JSON.stringify(effect.kind === "send" || effect.kind === "steer" ? effect.runtime : undefined)
          && !priorityRuntimeCanJoin))) {
        if (await flushBatch()) return true;
      }
      /* Everything after a blocking step waits on this conversation. */
      const blockRest = (reason: DeliveryWaitReason, wake: "retry" | "event" = "event", detail?: string | null) => {
        for (const later of effects.slice(index + 1)) {
          this.noteWait(later, reason, { wake, ...(detail !== undefined ? { detail } : {}) });
        }
      };
      /* A released lane, or an executor a successor replaced, leaves the rest
         of the conversation to whoever drains it now. */
      if (lane?.released || this.retirementExecutor.retired) return true;
      /* The lane is on this message now; a phase it records below replaces this. */
      if (lane && isMessageEffect(effect) && lane.current?.operationId !== effect.operationId) {
        lane.current = { operationId: effect.operationId, phase: "conversation-busy", since: this.timing.now(),
          replacesTurn: effect.kind !== "inject" && effect.policy === "interrupt-active" };
      }
      if (this.port.handoffHeld?.()) { blockRest("update-handoff"); this.noteWait(effect, "update-handoff"); return true; }
      const seat = !isControlEffect(effect) && !isReconfigureEffect(effect)
        && !(effect.kind === "native-queue" && (effect.action === "delete" || effect.action === "reorder")) ? await (this.port.seatRecipientAsync?.(effect.conversationId) ?? this.port.seatRecipient?.(effect.conversationId)) : undefined;
      if (seat?.kind === "unknown") {
        this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: seat.reason });
        blockRest("evidence-unreadable", "retry", seat.reason);
        this.retrySoon();
        return true;
      }
      const retired = seat?.kind === "revoked" ? seat.reason : this.port.conversationRetired?.(effect.conversationId);
      if (retired && !isControlEffect(effect) && !isReconfigureEffect(effect)) {
        if (effect.kind === "native-queue") {
          if (!await this.executeNative(effect, retired, lane)) return true;
        } else await this.transitionUnlessSettled(effect.operationId, "failed", { reason: retired });
        continue;
      }
      if (effect.kind === "send" && effect.onlyIfIdle && !guardedLease) {
        const blocked = await withConversationActuation(effect.conversationId,
          lease => this.drainTarget([effect], lane, lease));
        if (blocked) return true;
        continue;
      }
      /* #862: a compaction in flight holds back everything that would write to
         the thread — messages and reconfigures — but never another control.
         Kill is the operator's safety valve and interrupt/answer are how a turn
         is reached at all; leaving them inert for the length of a compaction
         would be a worse failure than the one the barrier prevents. Controls
         sort ahead of these, so by here every one of them has already run. */
      if (!isControlEffect(effect) && this.compactingConversations.has(effect.conversationId)) {
        this.noteWait(effect, "compacting");
        blockRest("compacting");
        return true;
      }
      if (isReconfigureEffect(effect)) {
        if (effect !== currentReconfigure) continue;
        // Controls above have independent receipts and must remain usable even
        // when clearing an older choice cannot reach the journal.
        for (const previous of reconfigures) {
          if (previous !== effect) {
            await this.transitionReconfigure(previous, "failed", { reason: "superseded" }, effect);
          }
        }
        const killBoundary = this.successfulKillBoundaries.get(effect.conversationId);
        if ((killBoundary && effect.eventSeq <= killBoundary.eventSeq)
          || this.killedReconfigures.has(effect.operationId) || (effect.sessionKey
          ? killedGenerations.has(`${effect.sessionKey.engine}:${effect.sessionKey.sessionId}`)
          : killedGenerations.size > 0)) {
          await this.transitionReconfigure(effect, "failed", { reason: "conversation-killed" });
          continue;
        }
        if (effect.accountId && !engaged && !this.port.reconfigureCancelled?.(effect)
          && durableStatuses.get(effect.operationId)?.status !== "applying") continue;
        if (!this.port.reconfigureCancelled?.(effect)
          && liveContextBeforeSwitch.some(inject => this.activeInjections.has(inject.operationId))) {
          this.scheduleControlSettlementCheck(durableStatuses.get(effect.operationId) ?? null);
          blockRest("conversation-busy", "event", MODEL_CHANGE_AWAITS_CONTEXT);
          return true;
        }
        /* Every later message of this conversation waits behind the switch, so
           a send already claimed on the predecessor that was never dispatched
           can only go out after it. The switch carries those to the successor
           (2026-10-07, run 3: ten minutes of neither moving). */
        const carriedSends = effect.accountId
          ? effects.filter((later) => (later.kind === "send" || later.kind === "steer")
            && pristineJournalAdmission(durableStatuses.get(later.operationId))).map((later) => later.operationId)
          : [];
        const blocked = await this.drainReconfigure(effect, carriedSends);
        if (blocked) {
          this.scheduleControlSettlementCheck(durableStatuses.get(effect.operationId) ?? null);
          blockRest("switching-accounts");
          return true;
        }
        /* A switch that moved releases the hold an earlier failed one left. */
        hold = readHold();
        continue;
      }
      if (isControlEffect(effect)) {
        const result = isCompactEffect(effect)
          ? await this.drainCompact(effect)
          : effect.kind === "kill" && effect.targets && effect.sessionKey
            ? await this.drainConversationKill(effect, effect.sessionKey, effect.targets,
              durableStatuses.get(effect.operationId) ?? null,
              () => !lane?.released && !this.retirementExecutor.retired && !this.port.handoffHeld?.())
            : await this.drainControl(effect, durableStatuses.get(effect.operationId), lane);
        if (result.blocked) {
          this.scheduleControlSettlementCheck(durableStatuses.get(effect.operationId) ?? null);
          blockRest("conversation-busy", "event", `a ${effect.kind} control on this conversation is still settling`);
          return true;
        }
        if (result.terminated && effect.kind === "kill") {
          if (effect.sessionKey) {
            for (const target of effect.targets ?? [effect.sessionKey]) {
              killedGenerations.add(`${effect.sessionKey.engine}:${target.sessionId}`);
            }
          }
          const current = this.successfulKillBoundaries.get(effect.conversationId);
          if (!current || effect.eventSeq > current.eventSeq) {
            this.successfulKillBoundaries.set(effect.conversationId, {
              operationId: effect.operationId,
              conversationId: effect.conversationId,
              eventSeq: effect.eventSeq,
            });
          }
        }
        continue;
      }
      /* Failed switches settle unactuated messages with the hold's explanation.
         The operator can clear the hold and explicitly resend (#1983). */
      if (hold && isEngagement(effect)) {
        const reason = `account switch failed: ${hold.reason}`;
        if (effect.kind === "native-queue") {
          if (!await this.executeNative(effect, reason, lane)) return true;
        } else if (!pristineJournalAdmission(durableStatuses.get(effect.operationId))) {
          // The receipt sweep reconciles an earlier actuation by its original
          // operation and fences it when the failed-switch admission window ends.
          const admission = durableStatuses.get(effect.operationId);
          const previousProgress = this.port.progress?.get(effect.operationId);
          const acceptedAt = Date.parse(previousProgress?.admittedAt ?? admission?.admittedAt ?? admission?.at ?? "");
          const persistedDeadline = previousProgress?.deadlinePolicy === "failed-switch"
            ? Date.parse(previousProgress.deadlineAt ?? "") : NaN;
          const deadlineAt = Number.isFinite(persistedDeadline) ? persistedDeadline
            : Number.isFinite(acceptedAt) ? acceptedAt + SEND_SETTLEMENT_WINDOW_MS
              : this.timing.now() + SEND_SETTLEMENT_WINDOW_MS;
          this.port.progress?.deadline(effect.operationId, new Date(deadlineAt).toISOString(), "failed-switch");
          this.noteWait(effect, "switch-failed", { detail: hold.reason });
          return true;
        } else {
          await this.transitionUnlessSettled(effect.operationId, "failed", { reason },
            { fromStatuses: ["pending", "queued"], requirePristineAdmission: true });
        }
        continue;
      }
      /* A failed-switch wait is a durable dispatch fence. The operator may
         release the visible hold before the receipt sweep runs, and the
         queue may have restarted since the switch failed. Its persisted
         progress record still prevents a possibly-started operation from
         being claimed by a replacement host. */
      const progress = isMessageEffect(effect) ? this.port.progress?.get(effect.operationId) : null;
      if (isMessageEffect(effect) && (progress?.waitReason === "switch-failed"
        || progress?.deadlinePolicy === "failed-switch")) {
        this.noteWait(effect, "switch-failed", { detail: "awaiting the original delivery receipt or settlement deadline" });
        const settled = await this.checking(lane, effect, "reconciling the failed-switch receipt", () => this.readSettled(effect.operationId));
        if (!settled.readable) {
          this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "durable delivery record is unavailable" });
          return this.fenceUnavailable();
        }
        if (settled.value) {
          await this.terminalizeUnverified(effect.operationId, DELIVERY_FENCED_BY_SETTLEMENT);
          continue;
        }
        return true;
      }
      const fencedHost = this.resolveHost(effect.conversationId);
      const telegram = fencedHost && durableStatuses.get(effect.operationId)?.status !== "delivering"
        && !(effect.kind === "native-queue" && (effect.action === "delete" || effect.action === "reorder"))
        ? this.port.telegramFence?.(effect.conversationId, effect.origin) : null;
      if (fencedHost && telegram === "refused") {
        if (effect.kind === "native-queue") {
          if (!await this.executeNative(effect, TELEGRAM_HELD_FOR_OWNER, lane)) return true;
        } else await this.transitionUnlessSettled(effect.operationId, "failed", { reason: TELEGRAM_HELD_FOR_OWNER });
        continue;
      }
      if (fencedHost && telegram === "restart") {
        await releaseBatch("the host restarts without the owner's Telegram");
        const facts = await this.checking(lane, effect, "reading the host state", () => this.readHealth(fencedHost));
        const ended = facts.readable && (facts.value.status === "dead" || facts.value.status === "unhosted");
        if (!facts.readable || !ended && !facts.value.idle) {
          // The running turn is the owner's; the restart waits for its end.
          this.noteWait(effect, "awaiting-turn", { wake: facts.readable ? "event" : "retry" });
          blockRest("awaiting-turn");
          if (facts.readable) this.renewTurnBoundary(effects.slice(index)); else this.retrySoon();
          return true;
        }
        if (!ended) {
          this.noteWait(effect, "recovering-host", { lane, detail: "the host restarts without the owner's Telegram" });
          blockRest("awaiting-host");
          await this.port.releaseHost?.(effect.conversationId, fencedHost);
          this.retrySoon();
          return true;
        }
      }
      if (effect.kind === "native-queue") {
        const admission = durableStatuses.get(effect.operationId);
        const startsWork = effect.action === "add" || effect.action === "start" || effect.action === "send-now";
        if (startsWork && effect.origin?.kind === "agent" && admission?.status !== "delivering"
          && this.port.autonomousTurnHeld?.(effect.operationId, admission?.admittedAt ?? admission?.at)) {
          updateHeld = true;
          continue;
        }
        const boundary = this.successfulKillBoundaries.get(effect.conversationId);
        const killed = boundary && effect.eventSeq <= boundary.eventSeq ? "conversation was intentionally terminated" : undefined;
        if (effect.action === "add" && turnOwed) {
          this.noteWait(effect, "awaiting-turn");
          continue;
        }
        const held = !killed && effect.action === "add" && this.port.holdsNativeAdd?.(effect.origin) === true;
        const heldHost = held ? this.resolveHost(effect.conversationId) : null;
        const facts = heldHost ? await this.checking(lane, effect, "reading the host state", () => this.readHealth(heldHost)) : null;
        const behindReplacement = held && operatorReplacementAfter(index);
        if (behindReplacement) { this.noteWait(effect, "awaiting-turn"); this.retrySoon(); }
        const executed = behindReplacement ? false : await this.executeNative(effect, killed, lane);
        if (executed === "host-gone") {
          // Codex never had this input, so only this queue can bring its host back.
          if (this.awaitingContendedRecovery(effect.operationId)) this.noteWait(effect, "recovery-contended", { wake: "retry" });
          else await this.recoverUnavailableHost(effect, admission);
          blockRest("awaiting-host");
          return true;
        }
        if (!executed) {
          if (!behindReplacement && !(facts?.readable && facts.value.turnId)) return true;
          turnOwed = true;
        }
        continue;
      }
      const killBoundary = this.successfulKillBoundaries.get(effect.conversationId);
      if (killBoundary && effect.eventSeq <= killBoundary.eventSeq) {
        await this.transitionUnlessSettled(effect.operationId, "failed", {
          reason: "structured host was intentionally terminated; retry the operation",
        });
        continue;
      }
      /* An executor already handed this effect to the engine. Delivering it
         again would be a SECOND instruction on a channel that carries
         deployment control, so this pass never writes it — the durable
         `delivering` row IS the fence, and it holds across a Viewer restart, a
         runtime-host restart, and a socket that was gone for hours.
         What it settles depends on WHO holds it, and that is a question with
         THREE answers rather than two. An executor that still owns the writer
         claim on this host can answer for the send, so its row is left where it
         is. One whose claim has explicitly moved on cannot write to the engine
         and cannot settle the row either, so this pass ends it unverified. And
         where the claim cannot be read at all the row is left alone too: a gap
         in the claim projection says nothing about who is delivering, and the
         receipt deadline ends the send anyway if its owner never comes back.

         The fence itself is a failable read, and a fence that could not be read
         is not an open one. It used to become `null` here and fall straight
         through to the engine call, so a send an executor was already
         delivering could be delivered a SECOND time by whichever pass caught
         the journal at a bad moment. */
      let durable = durableStatuses.get(effect.operationId) ?? null;
      if (this.activeInjections.has(effect.operationId)) continue;
      const handedOver = this.activeSteers.get(effect.operationId);
      if (handedOver) {
        if (handedOver.nativeWrite && !handedOver.nativeWrite.written) {
          if (effects.slice(index + 1).some(next => durableStatuses.get(next.operationId)?.reason === "input-window-full")) {
            handedOver.nativeWrite.waitingConversation = effect.conversationId;
          }
          blockRest("conversation-busy", "event", "an earlier native input is awaiting admission");
          return true;
        }
        if (handedOver.confirmationDue !== undefined) {
          if (this.timing.now() >= handedOver.confirmationDue && durable?.status === "delivering") {
            await this.settleUnanswered(effect.operationId, DELIVERY_UNVERIFIED_AFTER_ACTUATION, undefined,
              () => !this.retirementExecutor.retired && this.activeSteers.get(effect.operationId) === handedOver);
            if (this.activeSteers.get(effect.operationId) === handedOver) this.activeSteers.delete(effect.operationId);
          }
          continue;
        }
        /* A tool call can outlast the settlement window. The host settles the
           write when the engine reads it or the host ends; until then the
           receipt keeps a fresh boundary. */
        if (handedOver.awaitsToolBoundary) {
          if (handedOver.turnId.startsWith(CLAUDE_BACKGROUND_TURN_PREFIX) && progress?.deadlinePolicy === "turn-boundary"
            && Date.parse(progress.deadlineAt ?? "") > this.timing.now() + SEND_SETTLEMENT_WINDOW_MS - BACKGROUND_RECHECK_MS) continue;
          this.port.progress?.deadline(effect.operationId,
            new Date(this.timing.now() + SEND_SETTLEMENT_WINDOW_MS).toISOString(), "turn-boundary");
        }
        continue;
      }
      if (durable?.status === "delivering") {
        /* A detached steer observer may have settled this operation while this
           pass was awaiting an earlier control. Its initial status snapshot
           still says `delivering`; only a fresh read can distinguish a live
           delivery from the newly queued retry. */
        const current = await this.checking(lane, effect, "refreshing the delivering fence", () => this.readStatus(effect.operationId));
        if (!current.readable) {
          this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "delivery journal status is unavailable" });
          return this.fenceUnavailable();
        }
        durable = current.value;
        durableStatuses.set(effect.operationId, durable);
        if (durable && TERMINAL_DELIVERY_STATUSES.has(durable.status)) {
          this.settleProgress(effect.operationId, durable.status, durable.reason);
          forgetRetirementOperation(effect.operationId);
          this.firstDispatches.delete(effect.operationId);
          this.contendedRecoveries.delete(effect.operationId);
          continue;
        }
      }
      if (durable?.status === "delivering" && !this.holdsUnansweredFence(effect.operationId, durable)) {
        if (await this.checking(lane, effect, "reading who holds the delivering fence",
          () => this.deliveringOwnerDisposition(effect.conversationId, durable.reason)) !== "abandoned") {
          /* Another executor, or an earlier step of this one, is handing it over. */
          this.noteWait(effect, "dispatching", { wake: "event", detail: "held by the executor that began its delivery" });
          continue;
        }
        // Losing the executor says nothing about input already visible at the
        // recipient. Reconcile that exact operation before ending it unknown.
        const arrived = this.port.confirmedDelivery ? await readEvidenceWithin(
          () => this.port.confirmedDelivery!(effect.operationId), this.timing.reconcileReadMs,
          "host delivery evidence is unavailable") : null;
        if (arrived?.readable && arrived.value) {
          await this.transitionUnlessSettled(effect.operationId, "delivered", confirmationDetails(arrived.value),
            effect.kind === "inject" ? { fromStatuses: ["delivering"] } : { confirmedDelivery: true });
        } else {
          const echo = await readEvidence(() => this.port.progress?.get(effect.operationId) ?? null,
            "delivery timing evidence is unavailable");
          if (!echo.readable || echo.value?.conversationId === effect.conversationId && echo.value.engineEchoAt) {
            // A recorded recipient acknowledgement cannot become unknown
            // because its canonical history is temporarily unreadable. Keep
            // the delivering fence until journal arbitration can finish.
            this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: echo.readable
              ? "recipient acknowledgement recorded; awaiting canonical delivery settlement" : echo.reason });
            this.retrySoon();
          } else {
            await this.terminalizeUnverified(effect.operationId, DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR);
          }
        }
        continue;
      }
      /* And the same fence from the other store: a receipt query already ended
         this send — the only answer available while the runtime host was
         unreachable — so actuating it now would deliver an instruction the
         sender was told had not arrived (#1131). Asked under the effect's OWN
         operation id, which is what makes a deliberate retry a different send:
         it is admitted as a new operation, so the settled record of the attempt
         it replaces does not fence it. Unreadable for the same reason as above:
         a record that cannot be read has not said this send is unsettled. */
      const settled = await this.checking(lane, effect, "reading the durable delivery record", () => this.readSettled(effect.operationId));
      if (!settled.readable) {
        this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "durable delivery record is unavailable" });
        return this.fenceUnavailable();
      }
      if (settled.value) {
        await this.fenceSettled(effect.operationId, durableStatuses.get(effect.operationId));
        continue;
      }
      if (isOperatorSend(effect) && durable?.reason === "delivery-auto-retry") {
        await this.terminalizeUnverified(effect.operationId, DELIVERY_UNVERIFIED_AFTER_ACTUATION);
        continue;
      }
      let resumeDeadline = isOperatorSend(effect) ? operatorResumeDeadline(progress, progress?.admittedAt ?? durable?.admittedAt ?? durable?.at) : null;
      if (resumeDeadline !== null && this.timing.now() >= resumeDeadline && await protectedOrphanWorking(effect.operationId))
        resumeDeadline = this.timing.now() + SEND_SETTLEMENT_WINDOW_MS;
      const expired = () => resumeDeadline !== null && this.timing.now() >= resumeDeadline;
      const checkAge = () => {
        if (expired()) throw new StructuredSendRefusedError(SEND_LOST_REASON);
      };
      if (expired()) {
        await this.fenceSettled(effect.operationId, durable, SEND_LOST_REASON);
        continue;
      }
      const host = this.resolveHost(effect.conversationId);
      if (effect.kind === "send" && effect.urgentRelayHost && effect.urgentRelayHost !== host) {
        this.retrySoon();
        return true;
      }
      if (!host && resumeDeadline !== null && resumingHere(effect.conversationId)) {
        this.noteWait(effect, "recovering-host", { wake: "retry" });
        this.retrySoon();
        return true;
      }
      const watch = this.windows.get(effect.conversationId);
      if (watch && (watch.host !== host || !host?.inputWindowFull)) watch.cancel();
      const heldForUpdate = () => (effect.kind === "send" || effect.kind === "steer") && effect.origin?.kind === "agent"
        && !!this.port.autonomousTurnHeld?.(effect.operationId, durableStatuses.get(effect.operationId)?.admittedAt
          ?? durableStatuses.get(effect.operationId)?.at);
      if (!host) {
        if (effect.kind === "send" && effect.onlyIfIdle) {
          await this.transitionUnlessSettled(effect.operationId, "failed", { reason: "idle-continuation-cancelled" });
          continue;
        }
        if (heldForUpdate()) { updateHeld = true; this.noteWait(effect, "update-drain"); continue; }
        if (this.awaitingContendedRecovery(effect.operationId)) {
          this.noteWait(effect, "recovery-contended", { wake: "retry" });
          blockRest("awaiting-host");
          return true;
        }
        if (resumeDeadline === null && !await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "dead-host" })) continue;
        this.noteWait(effect, "recovering-host", { lane });
        blockRest("awaiting-host");
        const wait = await this.recoverUnavailableHost(effect, durableStatuses.get(effect.operationId));
        if (wait) blockRest(wait, "retry");
        else this.noteWait(effect, "awaiting-host", { lane });
        return true;
      }
      /* The live host's state, and the fence that decides whether this message
         may be handed over at all. Unreadable is not idle and not dead: it
         proves neither that the host can take the message nor that recovery is
         owed one, so the pass writes nothing and comes back. */
      const assertOwner = this.captureHostOwner(effect.conversationId, host);
      const state = await this.checking(lane, effect, "reading the host state", () => this.readHealth(host));
      if (!state.readable) {
        this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "structured host state is unavailable" });
        blockRest("conversation-busy", "retry");
        return this.fenceUnavailable();
      }
      let health = state.value;
      if (health.status === "dead" || health.status === "unhosted") {
        if (effect.kind === "send" && effect.onlyIfIdle) {
          await this.transitionUnlessSettled(effect.operationId, "failed", { reason: "idle-continuation-cancelled" });
          continue;
        }
        if (heldForUpdate()) { updateHeld = true; this.noteWait(effect, "update-drain"); continue; }
        if (this.awaitingContendedRecovery(effect.operationId)) {
          this.noteWait(effect, "recovery-contended", { wake: "retry" });
          blockRest("awaiting-host");
          return true;
        }
        if (resumeDeadline === null && !await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "dead-host" })) continue;
        this.noteWait(effect, "recovering-host", { lane });
        blockRest("awaiting-host");
        const wait = await this.recoverUnavailableHost(effect, durableStatuses.get(effect.operationId));
        if (wait) blockRest(wait, "retry");
        else this.noteWait(effect, "awaiting-host", { lane });
        return true;
      }
      /* #1560: injection leaves the group here, before a single line of the
         steer/interrupt machinery below can look at it. That machinery decides
         between ending the running turn and joining it; injection does neither,
         so running it through those branches is how a "do not interrupt" action
         would quietly acquire an interrupt. Any state the host can take the
         write in — active, attention, idle — is a state injection can be
         executed in, because it does not contend for the turn. */
      if (effect.kind === "inject") {
        if (!await this.executeInjection(effect, host, health, lane, false, undefined, this.holdsUnansweredFence(effect.operationId, durable))) return true;
        continue;
      }
      if (effect.kind === "send" && effect.policy === "context-or-queue" && heldForUpdate()) {
        updateHeld = true;
        this.noteWait(effect, "update-drain");
        continue;
      }
      if (effect.kind === "send" && effect.policy === "context-or-queue"
        && effect.turnId === undefined && !effect.content.images.length && !effect.runtime
        && health.status === "active" && health.turnId && health.activeFlags.includes(NATIVE_INJECT_CAPABILITY)
        && hostSupportsInject(host) && host.supportsActiveTurnInject !== false) {
        const binding = await this.checking(lane, effect, "reading context injection ownership",
          () => readEvidence(() => this.port.injectionBinding?.(effect.conversationId) ?? null));
        if (!binding.readable || !binding.value) {
          this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "context injection ownership is unavailable" });
          return this.fenceUnavailable();
        }
        if (!await this.executeInjection({ kind: "inject", operationId: effect.operationId,
          conversationId: effect.conversationId, text: effect.content.text, contentDigest: effect.contentDigest,
          binding: binding.value, turnId: health.turnId, eventSeq: effect.eventSeq,
          selectedContext: effect.selectedContext, origin: effect.origin }, host, health, lane, true, () => {
          assertOwner();
          if (heldForUpdate() || this.port.handoffHeld?.()) throw new StructuredDispatchDeferredError("automatic-update-handoff");
          if (effect.roleMemoryRevision && roleMemoryRevisionToken() !== effect.roleMemoryRevision)
            throw new StructuredSendRefusedError(ROLE_MEMORY_CHANGED_MESSAGE);
        }, this.holdsUnansweredFence(effect.operationId, durable))) return true;
        continue;
      }
      const steerOrQueue = effect.policy === "steer-or-queue";
      const steerRequested = effect.kind === "steer" || effect.policy === "steer-if-active"
        // An explicit next-turn fence queues until idle, including after recovery.
        || (steerOrQueue && effect.turnId !== null && host.supportsSteer === true
          && this.refusedSteerTurns.get(effect.operationId) !== health.turnId);
      const maySteer = health.status === "active" && steerRequested;
      /* A host without steer that DECLARED an interrupt fallback (Copilot over
         ACP) takes a steer the way `interrupt-active` takes a send: the running
         turn is interrupted and the message starts the next one; a turn that
         already ended leaves nothing to interrupt and the message simply starts
         one. It is never delivered as `steered` (docs/design/copilot-engine.md 3.4). */
      const steerByInterrupt = !steerOrQueue && steerRequested && host.steerFallback === "interrupt";
      const retryTurnChange = mayRetrySendTurn(effect, steerByInterrupt);
      // Only in-turn steering joins the original cohort. Interrupt fallback
      // replaces that turn and must wait along with other fresh turn starts.
      if ((!maySteer || steerByInterrupt) && heldForUpdate()) { updateHeld = true; this.noteWait(effect, "update-drain"); continue; }
      /* A host that DECLARED it cannot steer, which is the Claude broker,
         refuses an explicit steer before dispatch. Its queued sends preserve
         the running turn and cannot promise in-turn steering.
         An undeclared capability is unknown and is no refusal — a host that says
         nothing about steering keeps the delivery path it has always had. */
      if (maySteer && host.supportsSteer === false && !steerByInterrupt) {
        await this.transitionUnlessSettled(effect.operationId, "failed", { reason: "unsupported-steering" });
        continue;
      }
      /* A host whose engine reads an interrupt as the operator refusing the
         running tool call (Claude) takes an `interrupt-active` send as the
         next turn's input: it waits for the turn, and never interrupts it. */
      const waitsForTurn = (effect.policy === "context-or-queue" && host.supportsActiveTurnInject === false
        || (effect.policy === "interrupt-active" && !steerByInterrupt && host.sendWaitsForRunningTurn === true));
      const replacesTurn = (effect.policy === "interrupt-active" && !waitsForTurn) || steerByInterrupt;
      const replacementIsActive = replacesTurn
        && (health.status === "active" || health.status === "attention")
        && Boolean(health.turnId);
      const shouldInterrupt = replacementIsActive
        && (effect.turnId === undefined || effect.turnId === health.turnId)
        && !this.interruptAcknowledged.has(effect.operationId);
      const steersIntoTurn = maySteer && !steerByInterrupt;
      if (turnOwed && !steersIntoTurn && !replacesTurn) {
        this.noteWait(effect, "awaiting-turn");
        if (health.turnId) this.renewTurnBoundary([effect]);
        continue;
      }
      /* An engine without steer (Copilot) reports a message that interrupted
         the running turn as interrupt-then-turn-started. The route is written
         with the `delivering` transition that precedes the interrupt, so it is
         durable before the interrupt is issued and a successor executor reads
         it back from the receipt; Claude and Codex receipts carry no route. */
      const recordsRoute = host.steerFallback === "interrupt";
      const clearedRoute: RuntimeTransitionDetails = recordsRoute ? { delivery: null, interruptedTurnId: null } : {};
      if (effect.onlyIfIdle && (!health.idle)) {
        await this.transitionUnlessSettled(effect.operationId, "failed", { reason: "idle-continuation-cancelled" });
        continue;
      }
      /* An operator's ordinary send to a host that reads input at a tool
         boundary (Claude) is written while the turn runs: the turn takes it
         without losing its tool call, where waiting for the turn's end kept a
         stage's operator waiting for the whole stage. A turn awaiting an
         answer keeps the wait, and a seat keeps its combined inbox. */
      // Older urgent tick sends lack the explicit next-turn fence. Their
      // Legatus attribution still requires a revocable journal hold.
      const legatusRelay = effect.origin?.role === "legatus" && !!effect.origin.project && !effect.urgentRelayHost;
      const nativeJoinsRunningTurn = host.supportsQueuedSend === true && host.coalescesQueuedInput === true
        && host.sendWaitsForRunningTurn === true && host.acceptsInputDuringTurn === true && effect.kind === "send"
        && effect.policy !== "context-or-queue"
        && (effect.turnId === undefined || effect.turnId === health.turnId) && !effect.onlyIfIdle
        && effect.origin?.role !== "owner-relay" && !legatusRelay
        && (effect.policy === "queue" || steerOrQueue || waitsForTurn)
        && health.status === "active" && Boolean(health.turnId);
      /* A `steer-or-queue` send asks to reach the running turn. Where the
         engine has no steer but reads input at a tool boundary and native
         admission is off (a CLI version outside the verified set), the same
         bounded one-input join an operator's send takes is that turn's only
         way in. Without it a seat's direction change waited for the end of a
         stage-long turn (2026-12-17: nine messages over 90 minutes). Seat
         recipients keep their combined inbox and relays keep their hold. */
      const followUpJoinsRunningTurn = steerOrQueue && host.supportsQueuedSend !== true
        && host.sendWaitsForRunningTurn === true && host.acceptsInputDuringTurn === true
        && effect.origin?.role !== "owner-relay" && !legatusRelay;
      // Claude can accept one live input even without the native batch
      // protocol; an urgent seat send reuses its tool-boundary write and echo
      // confirmation.
      // A single-input broker can take the ordered inbox as one write.
      // Leave explicit next-turn requests and unrelated inboxes untouched.
      const joinInbox = urgentThrough !== undefined && effect.eventSeq <= urgentThrough && canCoalesce(effect)
        && followUpJoinsRunningTurn && effect.turnId === undefined && health.status === "active" && !!health.turnId;
      const joinsRunningTurn = nativeJoinsRunningTurn || joinInbox || ((urgentSeatSend(effect) || waitsForTurn && effect.origin?.kind === "operator" || followUpJoinsRunningTurn)
        && host.acceptsInputDuringTurn === true && effect.kind === "send"
        && effect.policy !== "context-or-queue"
        && effect.turnId === undefined && !effect.onlyIfIdle && !canCoalesce(effect)
        && health.status === "active" && Boolean(health.turnId));
      const queuesDuringTurn = joinsRunningTurn || (host.supportsQueuedSend === true && effect.kind === "send"
        && host.sendWaitsForRunningTurn !== true && effect.turnId !== null && !legatusRelay
        && (effect.policy === "queue" || steerOrQueue)
        && (health.status === "active" || health.status === "attention") && Boolean(health.turnId));
      if (host.supportsQueuedSend === true && host.coalescesQueuedInput === true && effect.kind === "send"
        && typeof effect.turnId === "string" && effect.turnId !== health.turnId) {
        await this.transitionUnlessSettled(effect.operationId, "failed", { reason: "stale-turn" });
        continue;
      }
      const laterOperatorReplacement = operatorReplacementAfter(index);
      if (effect.kind === "send" && (effect.policy === "queue" || steerOrQueue)
        && !steersIntoTurn && !queuesDuringTurn
        && laterOperatorReplacement && !canCoalesce(effect)) {
        /* Keep this follow-up in its original journal slot until the explicit
           operator replacement has completed. This applies across the
           interrupt boundary too: an idle host must not let the earlier note
           start a turn before the replacement is written. */
        this.noteWait(effect, "awaiting-turn");
        continue;
      }
      const background = health.turnId?.startsWith(CLAUDE_BACKGROUND_TURN_PREFIX) ? health.turnId : null;
      if (background && health.status === "active" && effect.kind === "send" && !steersIntoTurn && !shouldInterrupt) {
        const binding = backgroundBinding(host, health);
        const refused = durable?.status === "queued" && durable.reason === `${BACKGROUND_REFUSAL}; ${binding}`
          && !(progress?.waitReason === "awaiting-turn" && progress.detail?.includes(CLAUDE_BACKGROUND_TURN_PREFIX)
            && !progress.detail.endsWith(binding));
        if (!queuesDuringTurn && host.acceptsInputDuringTurn === false || refused) {
          this.waitForBackground(effects.slice(index), binding);
          return true;
        }
      }
      if (!health.idle && !steersIntoTurn && !shouldInterrupt && !queuesDuringTurn) {
        const interrupted = replacementIsActive && this.interruptAcknowledged.has(effect.operationId);
        const reconciled = interrupted ? await this.reconcileStalledInterrupt(effect) : "wait";
        if (reconciled === "delivered") continue;
        if (reconciled === "wait") this.noteWait(effect, interrupted ? "interrupting" : "awaiting-turn", interrupted ? { lane }
          : { detail: awaitingTurnDetail(effect, host, health, { seatInbox: canCoalesce(effect), relay: legatusRelay || effect.origin?.role === "owner-relay" }) });
        blockRest("awaiting-turn");
        if (health.turnId) this.renewTurnBoundary(effects.slice(index));
        return true;
      }
      if (effect.kind === "send" && !shouldInterrupt && !steersIntoTurn && host.inputWindowFull
        && (!durable || durable.status === "pending" || durable.status === "queued")) {
        this.watchWindow(effect.conversationId, host);
        const waiting = effects.slice(index);
        this.renewTurnBoundary(waiting);
        // Followers can outwait the safety interval before reaching the head.
        // Expose their wait too, without claiming or changing an in-flight send.
        for (const send of waiting) {
          if (send.kind !== "send") break;
          const prior = durableStatuses.get(send.operationId);
          if (!prior || (prior.status !== "pending" && prior.status !== "queued")) continue;
          if (prior.reason === "input-window-full") continue;
          if (lane?.released || this.retirementExecutor.retired || !host.inputWindowFull
            || this.resolveHost(send.conversationId) !== host) break;
          await this.transitionUnlessSettled(send.operationId, "queued", { reason: "input-window-full" },
            { fromStatuses: ["pending", "queued"] });
        }
        this.noteWait(effect, "awaiting-turn", { wake: "event", detail: "input-window-full" });
        blockRest("awaiting-turn", "event", "input-window-full");
        return true;
      }
      const blocking = !replacesTurn && [...this.activeSteers.values()].find(steer =>
        steer.conversationId === effect.conversationId
        && !(nativeJoinsRunningTurn && steer.nativeHost === host && steer.nativeWrite?.written)
        && (!steersIntoTurn || steer.turnId !== health.turnId));
      if (blocking) {
        if (durable?.reason === "input-window-full" && blocking.nativeWrite && !blocking.nativeWrite.written) {
          blocking.nativeWrite.waitingConversation = effect.conversationId;
        }
        this.noteWait(effect, "conversation-busy", { detail: "a message handed to the running turn is still settling" });
        blockRest("conversation-busy");
        if (!health.idle && health.turnId) this.renewTurnBoundary(effects.slice(index));
        return true;
      }
      if (health.idle) this.interruptAcknowledged.delete(effect.operationId);
      const deliveryFence = shouldInterrupt
        ? effect.turnId ?? health.turnId
        : joinsRunningTurn
          ? health.turnId
        : replacesTurn || waitsForTurn
          ? effect.turnId ?? null
          : effect.turnId !== undefined
            ? effect.turnId
            : health.turnId;
      // Native queued sends can follow the next turn after a pre-write refusal.
      // Keep an observed fence on this attempt; only caller fences are durable.
      const attemptTurnFenceOnly = (host.usesNativeInputIdentity === true && effect.turnId === undefined)
        || (joinsRunningTurn && effect.turnId === undefined) || (host.supportsQueuedSend === true && effect.kind === "send"
        && effect.policy === "queue" && effect.turnId === undefined);
      const entry: QueueEntry = {
        id: effect.operationId,
        content: effect.content,
        contentDigest: effect.contentDigest,
        text: effect.content.text,
        images: effect.content.images,
        expectedTurnId: host.usesNativeInputIdentity === true || nativeJoinsRunningTurn ? effect.turnId
          : (replacesTurn || waitsForTurn) && !joinsRunningTurn ? null : deliveryFence,
        ...(host.usesNativeInputIdentity === true || nativeJoinsRunningTurn || joinInbox ? { attemptTurnId: health.turnId } : {}),
        ...(effect.runtime ? { runtime: effect.runtime } : {}),
        ...(effect.selectedContext ? { selectedContext: effect.selectedContext } : {}),
        ...(effect.origin ? { origin: effect.origin } : {}),
      };
      /* Always stamped, claim or no claim: the executor identity is what tells
         a row this instance is actuating right now from one it dropped, and
         omitting the whole stamp because the claim read failed produced an
         unstamped row that a later pass read as abandonment. An unreadable
         claim is recorded as unknown instead, which proves nothing to anybody
         and is exactly what it should prove. */
      const claim = await this.checking(lane, effect, "reading the host writer claim", () => this.readHostClaim(effect.conversationId));
      const retainedDispatch = this.firstDispatches.get(effect.operationId);
      const firstDispatch: FirstDispatchEvidence | undefined = claim.readable && typeof claim.value === "string"
        && !!claim.value && claim.value !== UNKNOWN_HOST_CLAIM
        && (pristineJournalAdmission(durable)
          || retainedDispatch?.writerClaim === claim.value)
        ? {operationId: effect.operationId, writerClaim: claim.value, firstDispatch: true}
        : undefined;
      if (!firstDispatch) this.firstDispatches.delete(effect.operationId);
      const routedTurnId = recordsRoute && shouldInterrupt ? health.turnId! : null;
      const priorDeliveryUnverified = durable?.deliveryUnverified === true || durable?.reason === "delivery-auto-retry"
        // Older receipts may already have lost their retry reason. Only a
        // pristine admission or explicit retained evidence proves no prior send.
        || (!!effect.roleMemoryRevision && durable?.deliveryUnverified !== false && !pristineJournalAdmission(durable));
      if (this.port.bindDeliveryGeneration) {
        try {
          if (!await this.checking(lane, effect, "binding the host generation in the delivery record",
            async () => this.port.bindDeliveryGeneration!(effect.operationId, health.sessionKey))) {
            this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "the delivery record would not bind the host generation" });
            this.retrySoon();
            return true;
          }
        } catch (error) {
          this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: `the delivery record could not be written: ${failureReason(error)}` });
          this.retrySoon();
          return true;
        }
      }
      if (expired()) { this.retrySoon(); return true; }
      if (!this.holdsUnansweredFence(effect.operationId, durable)
        && !await this.checking(lane, effect, "writing the delivering fence to the journal", () => this.writeDeliveringFence(
        effect.operationId,
        firstDispatch,
        {
          ...(attemptTurnFenceOnly ? {} : { turnId: deliveryFence }),
          reason: deliveringOwnershipReason(this.executorId, claim),
          // Promote older receipts whose only evidence is the retry reason
          // before this fence replaces it with the current executor's claim.
          ...(priorDeliveryUnverified ? { deliveryUnverified: true as const } : {}),
          ...(routedTurnId ? { delivery: "interrupt-then-turn-started" as const, interruptedTurnId: routedTurnId } : {}),
        },
        /* Only from a state nobody is delivering it in: a second executor that
           read the same queued row is refused here, so its write can never be
           taken as a replay and send the message again. */
        { fromStatuses: ["pending", "queued"] },
      ))) {
        if (this.unansweredFences.has(effect.operationId)) {
          this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "the journal did not answer the delivering write" });
          this.retrySoon();
          return true;
        }
        coalescingBacklog.delete(effect.operationId);
        continue;
      }
      this.unansweredFences.delete(effect.operationId);
      if (effect.kind === "send" && !canCoalesce(effect)) this.noteAuthorRound(effect, effects);
      this.noteWait(effect, shouldInterrupt ? "interrupting" : "dispatching", { lane, attempted: true, wake: "event" });
      if (effect.onlyIfIdle) {
        const claimed = await this.readStatus(effect.operationId);
        if (!claimed.readable || claimed.value?.status !== "delivering") {
          if (!claimed.readable) this.retrySoon();
          continue;
        }
        const current = await readEvidence(() => this.port.idleContinuationCurrent?.(effect.conversationId, effect.onlyIfIdle!) ?? false);
        if (!current.readable) {
          // The claim succeeded and no host call began. Retry this same fenced
          // operation when its session evidence is readable again.
          await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "idle continuation fence unavailable" });
          this.retrySoon();
          return true;
        }
        if (!current.value) {
          await this.transitionUnlessSettled(effect.operationId, "failed", { reason: "idle-continuation-cancelled" });
          continue;
        }
      }
      if (firstDispatch) {
        this.firstDispatches.set(effect.operationId, firstDispatch);
        while (this.firstDispatches.size > 128) this.firstDispatches.delete(this.firstDispatches.keys().next().value!);
      }
      if (shouldInterrupt) {
        if (lane?.released) return true;
        try {
          checkAge();
          assertOwner();
          this.assertHostRoute(host, health, { retryTurnChange });
        } catch (error) {
          const refused = error instanceof StructuredSendRefusedError;
          const reason = failureReason(error);
          await this.transitionUnlessSettled(effect.operationId, refused ? "failed" : "queued",
            { reason, ...clearedRoute }, { fromStatuses: ["delivering"] });
          if (refused) continue;
          this.noteWait(effect, "awaiting-turn", { wake: "retry", detail: reason });
          this.retrySoon();
          return true;
        }
        try {
          this.port.authorizeDispatch?.(effect.operationId, effect.conversationId, effect.origin);
          await host.interrupt(health.turnId!);
          this.interruptAcknowledged.add(effect.operationId);
          this.interruptIssuedAt.set(effect.operationId, this.timing.now());
        } catch (error) {
          this.interruptAcknowledged.delete(effect.operationId);
          const reason = failureReason(error);
          /* Nothing was handed to the engine yet — the interrupt that would
             have cleared the way for it is what failed — so both branches only
             put the message back in the queue it came from, and an unreadable
             state is grouped with the one that waits rather than retries. No
             branch here converts it into a claim about the host. */
          const afterFailure = await this.readHealth(host);
          /* The interrupt did not happen, so the route written with
             `delivering` is withdrawn with it. */
          if (!afterFailure.readable
            || afterFailure.value.status === "dead"
            || afterFailure.value.status === "unhosted") {
            await this.transitionUnlessSettled(effect.operationId, "queued", { reason, ...clearedRoute });
            this.noteWait(effect, afterFailure.readable ? "awaiting-host" : "evidence-unreadable", { detail: `interrupt failed: ${reason}` });
            return true;
          }
          await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "interrupt-auto-retry", ...clearedRoute });
          this.noteWait(effect, "awaiting-turn", { wake: "retry", detail: `interrupt failed: ${reason}` });
          this.retrySoon();
          return true;
        }
        /* The interrupt was issued; whether the turn it ended left the host
           idle is the question this read answers. Unreadable answers nothing,
           so the message is not handed over on it: the row stays `delivering`
           and this instance's own next pass ends it as unverified rather than
           sending after an interrupt whose outcome nothing established. */
        const afterInterruptState = await this.readHealth(host);
        if (!afterInterruptState.readable) {
          this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "host state after the interrupt is unavailable" });
          return this.fenceUnavailable();
        }
        const afterInterrupt = afterInterruptState.value;
        if (afterInterrupt.status === "dead" || afterInterrupt.status === "unhosted") {
          this.interruptAcknowledged.delete(effect.operationId);
          this.interruptIssuedAt.delete(effect.operationId);
          if (!await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "dead-host" })) continue;
          this.noteWait(effect, "awaiting-host");
          return true;
        }
        if (!afterInterrupt.idle) {
          await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "interrupt-requested" });
          this.noteWait(effect, "interrupting", { lane });
          return true;
        }
        this.interruptAcknowledged.delete(effect.operationId);
        health = afterInterrupt;
      }
      /* The route this pass recorded, or the one an earlier pass or executor
         recorded before this message went back to the queue. */
      const settlement: SendSettlementContext = {
        priorDeliveryUnverified,
        steerOrQueue, steersIntoTurn, steerByInterrupt, activeTurnRef: health.turnId, clearedRoute,
        ...(background && health.turnId === background ? { backgroundBinding: backgroundBinding(host, health) } : {}),
        interruptedTurnId: routedTurnId
          ?? (recordsRoute && durable?.delivery === "interrupt-then-turn-started" ? durable.interruptedTurnId ?? null : null),
      };
      let sent: { receipt: DeliveryReceipt } | { error: unknown };
      let recoveryGuard: (() => void) | undefined;
      const checkoutMerger = effect.operationId.startsWith(CHECKOUT_MERGER_OPERATION_PREFIX);
      if (checkoutMerger || effect.origin?.role === SEAT_QUOTA_RECOVERY_ROLE) {
        try {
          recoveryGuard = await this.checking(lane, effect, checkoutMerger ? "revalidating checkout merger recovery" : "revalidating seat quota recovery", () => {
            if (checkoutMerger) {
              if (!this.port.checkoutMergerDispatchGuard) throw new StructuredSendRefusedError("checkout merger dispatch authority unavailable");
              return this.port.checkoutMergerDispatchGuard(effect.operationId, effect.conversationId);
            }
            if (!effect.onlyIfIdle || !effect.origin?.project || !this.port.seatQuotaDispatchGuard) {
              throw new StructuredSendRefusedError("seat quota dispatch authority unavailable");
            }
            return this.port.seatQuotaDispatchGuard(effect.operationId, effect.conversationId, effect.origin.project);
          });
        } catch (error) {
          // Preparation has not called the host. Unreadable authority is a
          // deferred check, with the same key and no uncertain native effect.
          const refusal = error instanceof StructuredSendRefusedError || error instanceof StructuredDispatchDeferredError
            ? error : new StructuredDispatchDeferredError(failureReason(error));
          await this.settleSendOutcome(effect, host, { error: refusal }, settlement);
          continue;
        }
      }
      const deferOnAttentionChange = effect.kind === "send" && !effect.onlyIfIdle
        && (effect.policy === "queue" || steerOrQueue || waitsForTurn);
      const assertCurrent = () => {
        checkAge();
        assertOwner();
        this.assertHostRoute(host, health, { retryTurnChange, deferOnAttentionChange });
      };
      const authorize = () => {
        recoveryGuard?.();
        assertCurrent();
        if (host.coalescesQueuedInput === true && (lane?.released || this.retirementExecutor.retired
          || this.port.handoffHeld?.() || this.resolveHost(effect.conversationId) !== host)) {
          throw new StructuredDispatchDeferredError("native hand-over deferred");
        }
        const seat = this.port.seatRecipient?.(effect.conversationId);
        if (seat?.kind === "unknown") throw new StructuredDispatchDeferredError(seat.reason);
        if (seat?.kind === "revoked") throw new StructuredSendRefusedError(seat.reason);
        const retired = this.port.conversationRetired?.(effect.conversationId);
        if (retired) throw new StructuredSendRefusedError(retired);
        if (effect.roleMemoryRevision && roleMemoryRevisionToken() !== effect.roleMemoryRevision) {
          throw new RoleMemoryRefusal("LESSON_PRIVACY_UNAVAILABLE", ROLE_MEMORY_CHANGED_MESSAGE);
        }
        this.port.authorizeDispatch?.(effect.operationId, effect.conversationId, effect.origin, health.idle);
      };
      if (canCoalesce(effect)) {
        try { authorize(); }
        catch (error) {
          coalescingBacklog.delete(effect.operationId);
          await this.settleSendOutcome(effect, host, { error }, settlement);
          await releaseBatch("inbox member authorization refused");
          return true;
        }
        pendingBatch.push({ effect, host, context: settlement, generationId: health.sessionKey, assertCurrent,
          member: { entry, admittedAt: durable?.admittedAt ?? durable?.at ?? "", eventSeq: effect.eventSeq,
            priority: isOperatorSend(effect) } });
        // A later next-turn wait must not release an already prepared relay.
        if (effect.eventSeq === urgentThrough && await flushBatch()) return true;
        continue;
      }
      try {
        if (this.port.handoffHeld?.()) {
          this.firstDispatches.delete(effect.operationId);
          await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "automatic-update-handoff" });
          this.noteWait(effect, "update-handoff");
          return true;
        }
        /* A lane let go while it waited must not hand anything over. */
        if (lane?.released) return true;
        const nativeDetached = host.supportsQueuedSend === true && host.coalescesQueuedInput === true
          && host.sendWaitsForRunningTurn === true && effect.kind === "send";
        const observeAdmission = nativeDetached && !shouldInterrupt && !steersIntoTurn;
        this.noteWait(effect, "dispatching", observeAdmission
          ? { lane, wake: "none", detail: "waiting for Claude to accept the input" }
          : { lane, progressed: true, wake: "event" });
        // Consume before entering the host. A read retry, thrown result or
        // later queued retry must establish its own canonical evidence.
        this.firstDispatches.delete(effect.operationId);
        if (steersIntoTurn && host.steer) {
          authorize();
          const outcome = await host.steer(entry, firstDispatch, authorize);
          const settling = this.settleObservedSteer(effect, outcome).finally(() => {
            this.activeSteers.delete(effect.operationId);
            this.retrySoon();
          });
          this.activeSteers.set(effect.operationId, { conversationId: effect.conversationId, turnId: outcome.turnId, settling });
          /* The lane ends here and the observation carries on without it. It
             has no wake of its own to lose: its own answer ends it. */
          this.noteWait(effect, "dispatching", { wake: "none", detail: "handed over; its arrival has not been confirmed yet" });
          void settling.catch(() => undefined);
          continue;
        }
        const nativeWrite = { written: false };
        const receiving = sendWithReadRetry(host, entry, firstDispatch, authorize, mark => {
          if (observeAdmission && mark === "claude-write-end") this.noteWait(effect, "dispatching", {
            wake: "none", detail: joinsRunningTurn ? "waiting for the engine to read this input at its next tool boundary"
              : "input written to Claude, awaiting confirmation",
          });
          this.observeWrite(nativeWrite, mark);
          this.markTiming(effect.operationId, mark);
        });
        if ((queuesDuringTurn || nativeDetached) && !shouldInterrupt && !steersIntoTurn) {
          /* The engine confirms a queued input only when its own turn starts,
             which may wait on an answer to this conversation's attention. The
             lane ends here, so controls keep flowing; later messages wait
             behind it like they wait behind a settling steer. */
          const settling: Promise<void> = receiving
            .then((receipt) => ({ receipt }), (error: unknown) => ({ error }))
            .then(async settled => {
              if (this.activeSteers.get(effect.operationId)?.settling === settling)
                await this.settleSendOutcome(effect, host, settled, settlement);
            })
            .finally(() => {
              if (this.activeSteers.get(effect.operationId)?.settling === settling) this.activeSteers.delete(effect.operationId);
              this.retrySoon();
            });
          this.activeSteers.set(effect.operationId, { conversationId: effect.conversationId, turnId: health.turnId ?? entry.id, settling,
            ...(nativeDetached ? { nativeHost: host, nativeWrite } : {}),
            ...(joinsRunningTurn ? { awaitsToolBoundary: true } : {}) });
          if (joinsRunningTurn) this.port.progress?.deadline(effect.operationId,
            new Date(this.timing.now() + SEND_SETTLEMENT_WINDOW_MS).toISOString(), "turn-boundary");
          if (!observeAdmission) this.noteWait(effect, "dispatching", { wake: "none", detail: joinsRunningTurn
            ? "waiting for the engine to read this input at its next tool boundary"
            : "queued in the engine behind the running turn; confirmed when its own turn starts" });
          void settling.catch(() => undefined);
          continue;
        }
        sent = { receipt: await receiving };
      } catch (error) {
        sent = { error };
      }
      if (await this.settleSendOutcome(effect, host, sent, settlement) === "stop") return true;
    }
    return await flushBatch() || Boolean(switchDeferred) || nativeReceiptUnavailable || updateHeld || turnOwed;
    } finally {
      // A failed/unknown check while gathering can never dispatch a partial run.
      if (pendingBatch.length) await releaseBatch("inbox preparation deferred");
    }
  }

  /** Settles one handed-over send from the host's answer, inline or after the
      lane let go of a native queued send. */
  private async settleSendOutcome(
    effect: SendEffect,
    host: EngineHost,
    outcome: { receipt: DeliveryReceipt } | { error: unknown },
    context: SendSettlementContext,
  ): Promise<"next" | "stop"> {
    if ("error" in outcome) {
      const error = outcome.error;
      const reason = failureReason(error);
      if (error instanceof RoleMemoryRefusal && reason === ROLE_MEMORY_CHANGED_MESSAGE) {
        // The queued snapshot can predate another executor's retry. Read the
        // evidence retained by our committed fence before claiming non-execution.
        const current = await this.readStatus(effect.operationId);
        if (!current.readable || !current.value) {
          this.retrySoon();
          return "stop";
        }
        if (context.priorDeliveryUnverified || current.value?.deliveryUnverified === true
          || current.value?.reason === "delivery-auto-retry") {
          await this.terminalizeUnverified(effect.operationId, `${DELIVERY_UNVERIFIED_AFTER_ACTUATION}: ${reason}`, context.clearedRoute);
          return "next";
        }
        // This refusal is raised by the last authorization check before the
        // host dispatches the message. The persisted prompt and revision are
        // immutable: replay cannot authorize them. Record non-execution so
        // launch recovery can retire this launch and prepare a current one;
        // other callers receive the same truthful, safely failed receipt.
        await this.transitionUnlessSettled(effect.operationId, "failed", { reason, ...context.clearedRoute });
        return "next";
      }
      if (error instanceof StructuredDispatchDeferredError) {
        await this.transitionUnlessSettled(effect.operationId, "queued", { reason });
        this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: reason });
        this.retrySoon();
        return "stop";
      }
      if (error instanceof StructuredSendRefusedError && reason === "stale-turn"
        && mayRetrySendTurn(effect, context.steerByInterrupt)) {
        // A pre-write refusal lets the send retry under its original fence.
        const current = await this.readStatus(effect.operationId);
        if (!current.readable || !current.value) { this.retrySoon(); return "stop"; }
        if (context.priorDeliveryUnverified || current.value.deliveryUnverified === true) {
          await this.terminalizeUnverified(effect.operationId, `${DELIVERY_UNVERIFIED_AFTER_ACTUATION}: ${reason}`, context.clearedRoute);
          return "next";
        }
        if (context.steerOrQueue && context.steersIntoTurn) {
          this.refusedSteerTurns.set(effect.operationId, context.activeTurnRef);
        }
        await this.transitionUnlessSettled(effect.operationId, "queued", { reason });
        this.noteWait(effect, "awaiting-turn", { wake: "retry", detail: "the turn changed before the hand-over" });
        this.retrySoon();
        return "stop";
      }
      if (error instanceof StructuredSendRefusedError || error instanceof NativeQueueProtocolRefusal) {
        if (context.steerOrQueue && context.steersIntoTurn && reason !== "stale-turn") {
          this.refusedSteerTurns.set(effect.operationId, context.activeTurnRef);
          await this.transitionUnlessSettled(effect.operationId, "queued", { reason: `steer-refused: ${reason}` });
          this.retrySoon();
          return "stop";
        }
        await this.transitionUnlessSettled(effect.operationId, "failed", { reason, ...context.clearedRoute });
        return "next";
      }
      /* The one resend below is allowed only where the host is READ to be
         alive, so an unreadable state is grouped with the host being gone:
         the grouping that resends nothing. It costs a drain pass on a
         conversation whose host may be fine, and buys never issuing a second
         delivery on evidence nobody could read. */
      const afterFailure = await this.readHealth(host);
      const hostIsGone = !afterFailure.readable
        || afterFailure.value.status === "dead"
        || afterFailure.value.status === "unhosted";
      if (effect.origin?.kind !== "operator" && !hostIsGone && isThreadReadTimeout(error)) {
        /* The one resend this path issues, and the host dedupes it by
           queue-entry id: it reads the thread back and returns the confirmed
           receipt rather than writing a second message. Its own operation is
           retried, so this is the one failure after actuation that may go
           back to `queued`. */
        await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "delivery-auto-retry", deliveryUnverified: true });
        this.noteWait(effect, "dispatching", { wake: "retry", detail: "the host's thread read timed out; retried under the same key" });
        this.retrySoon();
        return "stop";
      }
      /* The message was handed to the engine and the engine did not answer.
         It may have been taken — whether the host then died or is still
         standing, the only thing that could say is the confirmed-delivery
         record this call failed to get — so it must not go back to `queued`,
         which says the send was never executed and is what let a later resend
         look safe on a send the recipient had already received (#1131), and
         it must not settle `failed`, which the receipt reads as fenced and
         answers `resend: "safe"`. A resend is issued under a NEW request id,
         so nothing on the host side would dedupe it against this attempt.
         `uncertain` is absorbing — the journal refuses every transition out
         of it and clears the outbox row in the same transaction — so no
         drain and no fresh request can produce a second delivery, and the
         receipt says the fate is unknown instead of inventing one. That is
         what keeps `failed` on a message effect meaning "never reached the
         engine": the distinction settlement reads to decide whether a resend
         is safe. The cost is that a precondition the host refused by throwing
         reads as unverified too; one verification is the cheaper error. */
      await this.settleUnanswered(effect.operationId, `${DELIVERY_UNVERIFIED_AFTER_ACTUATION}: ${reason}`, context.clearedRoute);
      /* A host that is gone takes the rest of this conversation's queue with
         it; a live one keeps draining behind the send it could not answer. */
      if (hostIsGone) return "stop";
      return "next";
    }
    const receipt = outcome.receipt;
    if (receipt.outcome === "rejected") {
      const refusal = receipt.refusal ?? receipt.reason;
      if (receipt.reason === "stale-turn") {
        // The journal can stamp the running turn onto ordinary sends. A host
        // can refuse that same turn as backpressure and accept on the next pass.
        if ((effect.kind === "send" && effect.policy !== "steer-if-active") || context.steerByInterrupt) {
          if (receipt.refusal?.startsWith(BACKGROUND_REFUSAL) && context.backgroundBinding) {
            const reason = `${BACKGROUND_REFUSAL}; ${context.backgroundBinding}`;
            await this.transitionUnlessSettled(effect.operationId, "queued", { reason });
            this.noteWait(effect, "awaiting-turn", { wake: "background", detail: reason });
            return "stop";
          }
          await this.transitionUnlessSettled(effect.operationId, "queued", { reason: refusal });
          const evidenceUnresolved = receipt.refusal?.startsWith("claude-native-broker/admission: native-evidence-uncertain");
          this.noteWait(effect, evidenceUnresolved ? "evidence-unreadable" : "awaiting-turn",
            { detail: receipt.refusal ?? "the turn changed before the hand-over" });
          return "stop";
        }
        await this.transitionUnlessSettled(effect.operationId, "failed", { reason: refusal });
        return "next";
      }
      await this.transitionUnlessSettled(effect.operationId, "queued", { reason: refusal });
      this.noteWait(effect, "awaiting-turn", { detail: receipt.refusal ?? receipt.reason ?? "the host declined the hand-over" });
      return "stop";
    }
    if (receipt.outcome === "turn-started" && receipt.observeAcceptance) {
      const settling = this.settleObservedAcceptance(effect, receipt.observeAcceptance, context).finally(() => {
        this.activeSteers.delete(effect.operationId);
        this.retrySoon();
      });
      this.activeSteers.set(effect.operationId, { conversationId: effect.conversationId, turnId: receipt.turnId, settling });
      this.noteWait(effect, "dispatching", { wake: "none", detail: "handed over; awaiting engine delivery confirmation" });
      void settling.catch(() => undefined);
      return "next";
    }
    // A confirmed later input proves the broker passed the earlier write.
    // Let late acknowledgements arrive, then reconcile each predecessor by
    // its own key. The later receipt alone cannot confirm an earlier input.
    if (effect.urgentRelayHost) {
      const current = this.activeSteers.get(effect.operationId);
      if (current?.nativeHost === host) {
        for (const prior of this.activeSteers.values()) {
          if (prior === current) break;
          if (prior.nativeHost === host && prior.conversationId === effect.conversationId && prior.settling !== current.settling)
            prior.confirmationDue ??= this.timing.now() + SEND_SETTLEMENT_WINDOW_MS;
        }
      }
    }
    await this.transitionUnlessSettled(effect.operationId, "delivered", {
      turnId: receipt.turnId,
      /* A message that ended a running turn to start its own says so; the
         Copilot path never reads `steered`. */
      ...(context.interruptedTurnId
        ? receipt.outcome === "turn-started"
          ? { delivery: "interrupt-then-turn-started" as const, interruptedTurnId: context.interruptedTurnId }
          : context.clearedRoute
        : {}),
    });
    return "next";
  }

  private async settleObservedAcceptance(
    effect: SendEffect,
    observe: () => Promise<DeliveryAcceptanceObservation>,
    context: SendSettlementContext,
  ): Promise<void> {
    let observed: DeliveryAcceptanceObservation;
    try { observed = await observe(); }
    catch (error) { observed = { outcome: "uncertain", reason: failureReason(error) }; }
    if (observed.outcome === "accepted") {
      await this.transitionUnlessSettled(effect.operationId, "delivered", {
        turnId: observed.turnId,
        ...(context.interruptedTurnId
          ? { delivery: "interrupt-then-turn-started" as const, interruptedTurnId: context.interruptedTurnId }
          : {}),
      });
    } else if (observed.outcome === "rejected") {
      await this.transitionUnlessSettled(effect.operationId, "failed", {
        reason: observed.reason,
        ...context.clearedRoute,
      });
    } else {
      await this.terminalizeUnverified(
        effect.operationId,
        `${DELIVERY_UNVERIFIED_AFTER_ACTUATION}: ${observed.reason}`,
        context.clearedRoute,
      );
    }
  }

  private async settleObservedSteer(effect: SendEffect, outcome: RuntimeSteerOutcome): Promise<void> {
    let observed: "landed" | "dropped" | "unknown";
    try { observed = await outcome.observe(); }
    catch { observed = "unknown"; }
    if (observed === "landed") {
      await this.transitionUnlessSettled(effect.operationId, "delivered", { turnId: outcome.turnId });
    } else if (observed === "dropped") {
      if (effect.policy === "steer-or-queue") this.refusedSteerTurns.set(effect.operationId, outcome.turnId);
      await this.transitionUnlessSettled(effect.operationId, effect.policy === "steer-or-queue" ? "queued" : "failed", {
        reason: "steer-dropped",
      });
    } else {
      await this.terminalizeUnverified(effect.operationId, `${DELIVERY_UNVERIFIED_AFTER_ACTUATION}: steer observation unknown`);
    }
  }

  /**
   * Executes a durable compact receipt (#862). The pass never waits for the
   * compaction itself: it issues the control, records the conversation as
   * compacting so no message can slip past an unfinished compaction, and lets
   * the evidence terminalize the receipt out of band. Duplicate execution is
   * impossible because the operation is registered in flight before the control
   * is issued and the outbox row is only cleared by the terminal transition.
   *
   * It never reports the group blocked, in any branch: compact is the first
   * control that can occupy this slot for minutes, and a kill sorted behind it
   * must still run in the same pass. Messages are held by the per-conversation
   * barrier instead, which is read only for non-control effects.
   */
  private async drainCompact(effect: CompactEffect): Promise<ControlDrainResult> {
    if (this.activeCompactions.has(effect.operationId)) return { blocked: false, terminated: false };
    /* A second compaction admitted for a thread that is already compacting is
       left pending, untouched. The operator's second request is legitimate once
       the first lands — journal admission cannot refuse it, because a
       compaction is not a turn — but issuing both would compact the thread
       twice and settle both receipts on one piece of evidence. The `retrySoon`
       fired when the first settles brings this effect back. Holding it does not
       block the group: kill must still get through. */
    if (this.compactingConversations.has(effect.conversationId)) return { blocked: false, terminated: false };
    /* An unreadable receipt is not evidence of anything, and this control is a
       second COMPACTION if the row it cannot read is already `delivering` — the
       same duplicate actuation the message path is fenced against. The pass
       issues nothing and comes back; the group is not reported blocked, because
       a kill sorted behind this effect must still run. */
    const status = await this.readStatus(effect.operationId);
    if (!status.readable) {
      this.retrySoon();
      return { blocked: false, terminated: false };
    }
    const durable = status.value;
    if (durable?.status === "delivering") {
      /* An earlier executor issued this control and never settled it — a Viewer
         restart, or a terminal transition that never landed. This process
         cannot know whether the thread was compacted, and issuing the control
         again could compact it twice, so the receipt terminalizes unverified. */
      await this.terminalizeUnverified(
        effect.operationId,
        "compaction was issued by an earlier executor; its outcome is unverified",
      );
      return { blocked: false, terminated: false };
    }
    /* A conversation the operator deliberately terminated must not be brought
       back to compact it. A compact admitted between a kill's admission and its
       execution is still pending afterwards — kill admission does not move the
       session's host axis — and the recovery below would otherwise respawn the
       host purely to run this control. Sends are fenced the same way. */
    const killBoundary = this.successfulKillBoundaries.get(effect.conversationId);
    if (killBoundary && effect.eventSeq <= killBoundary.eventSeq) {
      await this.transitionUnlessSettled(effect.operationId, "failed", {
        reason: "structured host was intentionally terminated; retry the operation",
      });
      return { blocked: false, terminated: false };
    }
    const host = this.resolveHost(effect.conversationId);
    /* Controls sort ahead of sends, and a compaction can hold that slot for
       minutes, so an unavailable host must start the same recovery a send would
       — otherwise every message queued behind this control waits on a host
       nobody asked to come back. The group is not reported blocked: recovery is
       asynchronous, and a kill behind this effect must not wait a whole pass
       for it. */
    if (!host) {
      if (this.awaitingContendedRecovery(effect.operationId)) return { blocked: false, terminated: false };
      if (!await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "dead-host" })) {
        return { blocked: false, terminated: false };
      }
      await this.recoverUnavailableHost(effect);
      return { blocked: false, terminated: false };
    }
    if (!hostSupportsCompact(host)) {
      await this.transitionUnlessSettled(effect.operationId, "failed", { reason: "unsupported-capability" });
      return { blocked: false, terminated: false };
    }
    /* Same fence as the message path, and the same answer to an unreadable
       one: a compaction is issued against a host this pass could read as idle,
       never against one it could not read at all. */
    const state = await this.readHealth(host);
    if (!state.readable) {
      this.retrySoon();
      return { blocked: false, terminated: false };
    }
    const health = state.value;
    if (health.status === "dead" || health.status === "unhosted") {
      if (this.awaitingContendedRecovery(effect.operationId)) return { blocked: false, terminated: false };
      if (!await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "dead-host" })) {
        return { blocked: false, terminated: false };
      }
      await this.recoverUnavailableHost(effect);
      return { blocked: false, terminated: false };
    }
    /* Admission fenced the durable turn axis; this re-reads the live host, so a
       turn that started in between fails the control instead of racing it. */
    if (!health.idle) {
      await this.transitionUnlessSettled(effect.operationId, "failed", { reason: "busy-turn" });
      return { blocked: false, terminated: false };
    }
    /* Durable marker first: a restart that finds the receipt in `delivering`
       knows the control may already have reached the engine and terminalizes it
       as unverified instead of compacting the thread a second time. */
    if (!await this.transitionUnlessSettled(effect.operationId, "delivering")) {
      return { blocked: false, terminated: false };
    }
    /* Marked before the run exists: a compaction that settles immediately would
       otherwise clear the barrier before it was ever raised. */
    this.compactingConversations.add(effect.conversationId);
    const run = this.runCompaction(host, effect).finally(() => {
      this.activeCompactions.delete(effect.operationId);
      this.compactingConversations.delete(effect.conversationId);
      this.retrySoon();
    });
    this.activeCompactions.set(effect.operationId, run);
    void run.catch(() => undefined);
    return { blocked: false, terminated: false };
  }

  private async runCompaction(host: CompactCapableHost, effect: CompactEffect): Promise<void> {
    try {
      const outcome = await host.compact({
        operationId: effect.operationId,
        threadId: effect.sessionKey.sessionId,
      });
      /* The receipt records which compaction closed it: the only durable place
         the lifecycle evidence survives alongside the operation. */
      await this.transitionUnlessSettled(effect.operationId, "delivered", {
        reason: outcome.compactionId ? `compaction:${outcome.compactionId}` : null,
      });
    } catch (error) {
      if (error instanceof StructuredCompactError && error.phase === "unverified") {
        await this.terminalizeUnverified(effect.operationId, failureReason(error));
        return;
      }
      await this.transitionUnlessSettled(effect.operationId, "failed", { reason: failureReason(error) });
    }
  }

  /**
   * The five failable reads this queue decides on, each keeping whether it
   * could be read at all.
   *
   * A port method that is not wired answers as a completed read: the fence does
   * not exist in that deployment, which is a fact about the configuration. Only
   * an attempted read that threw is unreadable, and the callers above never let
   * one of those authorise anything.
   */
  private readStatus(operationId: string): Promise<Evidence<StructuredOperationStatus | null>> {
    const read = this.port.status?.bind(this.port);
    return readOptionalEvidence(read && (() => hedgedRead(async () => read(operationId), { afterMs: this.timing.readHedgeMs })), null, "delivery journal status is unavailable");
  }

  private readSettled(operationId: string): Promise<Evidence<boolean>> {
    const read = this.port.settled?.bind(this.port);
    return readOptionalEvidence(read && (() => read(operationId)), false, "durable delivery record is unavailable");
  }

  private async transitionUnlessSettled(
    operationId: string,
    status: StructuredDeliveryTransition,
    details?: RuntimeTransitionDetails,
    options?: RuntimeTransitionOptions,
    canContinue: () => boolean = () => true,
  ): Promise<boolean> {
    if (!canContinue()) return false;
    try {
      await this.port.transition(operationId, status, details, options);
      if (!canContinue()) return false;
      this.settleProgress(operationId, status, details?.reason);
      return true;
    } catch (error) {
      if (!canContinue()) return false;
      const durable = await this.readStatus(operationId);
      if (!canContinue()) return false;
      if (durable.readable && durable.value && TERMINAL_DELIVERY_STATUSES.has(durable.value.status)) {
        this.settleProgress(operationId, durable.value.status, durable.value.reason);
        /* The journal ended this operation and only the answer was lost, so the
           delivery record's projection — which rides on that answer — never
           happened. Nothing else will come back for it: the effect is cleared
           and this pass is the last one that sees the operation at all (#1612).
           Owed from here and repaired on its own, so its conversation's next
           message does not wait on the store that lost the answer. */
        this.repairTerminalProjection(operationId);
        return false;
      }
      /* Unreadable: whether the transition applied at all is unknown, and an
         unknown is not settled here. The repair is asked for anyway — it reads
         the journal itself and settles only what it can prove — and this pass
         still fails exactly as before. */
      this.repairTerminalProjection(operationId);
      throw error;
    }
  }

  /**
   * Owes the projection of an operation whose terminal acknowledgement was
   * lost, and starts one bounded repair attempt unless one is in flight.
   *
   * Never awaited: the repair goes to the same journal and registry whose
   * answer was just lost, and a pass that waited on it would hold every
   * conversation's next delivery and the watchdog's replacement pass behind
   * one slow store. The operation stays owed until a repair says its fate is
   * established; an attempt that has not answered within
   * {@link StructuredDeliveryQueueTiming.reconcileReadMs} frees the slot for
   * the next pass, and its own late answer still counts. A repair never
   * actuates the message, so running it beside delivery changes no input.
   */
  private repairTerminalProjection(operationId: string): void {
    /* The cap releases the OLDEST owed projection, which has had every pass
       since it was recorded to be established and is the one the journal's own
       bounded retention gives up on first. */
    if (!this.unprojectedTerminals.has(operationId) && this.unprojectedTerminals.size >= UNPROJECTED_TERMINAL_LIMIT) {
      const oldest = this.unprojectedTerminals.values().next();
      if (!oldest.done) {
        this.unprojectedTerminals.delete(oldest.value);
        this.projectingTerminals.delete(oldest.value);
        this.diagnosticError("[structured delivery] owed terminal projection released at the retry cap", { operationId: oldest.value });
      }
    }
    this.unprojectedTerminals.add(operationId);
    if (this.projectingTerminals.has(operationId)) return;
    const attempt = {};
    this.projectingTerminals.set(operationId, attempt);
    const release = () => {
      if (this.projectingTerminals.get(operationId) === attempt) this.projectingTerminals.delete(operationId);
    };
    /* Nothing else will wake an owed repair: the effect is gone, so without a
       scheduled pass a quiet queue would wait for the next message to repair
       the last. */
    const bound = setTimeout(() => { release(); this.retrySoon(); }, this.timing.reconcileReadMs);
    (bound as { unref?: () => void }).unref?.();
    void (async () => {
      let established = false;
      try {
        established = await this.port.projectTerminal?.(operationId) ?? true;
      } catch (error) {
        this.diagnosticError("[structured delivery] terminal projection after a lost acknowledgement failed", {
          operationId,
          error: failureReason(error),
        });
      }
      clearTimeout(bound);
      release();
      if (established) {
        this.unprojectedTerminals.delete(operationId);
        return;
      }
      this.retrySoon();
    })();
  }

  /** The owed projections, restarted once per pass in the order they were
      recorded. Reported unreadable again, they simply stay owed. */
  private projectOwedTerminals(): void {
    for (const operationId of [...this.unprojectedTerminals]) this.repairTerminalProjection(operationId);
  }

  private readHostClaim(conversationId: string): Promise<Evidence<string | null>> {
    const read = this.port.hostClaim?.bind(this.port);
    return readOptionalEvidence(read && (() => read(conversationId)), null, "host claim projection is unavailable");
  }

  /**
   * The live host's own state, which is a read like any other.
   *
   * It decides whether a message may be handed over at all, whether a control
   * may be issued, and — after an actuation that threw — whether the host is
   * gone. It used to be read bare, so a throw took the whole pass down with it,
   * or converted at the call site with `.catch(() => null)` into the host being
   * GONE, which is a fact nothing read. Being gone is what lets a control be
   * issued a second time, so that conversion was the same duplicate-actuation
   * hazard as an unreadable journal fence one step further along.
   */
  private readHealth(host: EngineHost): Promise<Evidence<HostControlFacts>> {
    return readEvidence(() => host.agentControlState?.() ?? host.health().then(hostControlFactsFromHealth),
      "structured host state is unavailable");
  }

  private captureHostOwner(conversationId: string, host: EngineHost): () => void {
    const claim = this.port.currentHostClaim?.(conversationId);
    const key = this.port.currentHostSessionKey?.(conversationId);
    return () => {
      const currentKey = this.port.currentHostSessionKey?.(conversationId);
      if (this.retirementExecutor.retired || ((host.agentControlState || this.port.currentHostClaim) && this.resolveHost(conversationId) !== host)
        || key?.engine !== currentKey?.engine || key?.sessionId !== currentKey?.sessionId
        || (this.port.currentHostClaim && claim !== this.port.currentHostClaim(conversationId))) {
        throw new StructuredDispatchDeferredError("structured host writer changed before dispatch");
      }
    };
  }

  private assertHostRoute(host: EngineHost, observed: HostControlFacts,
    { retryTurnChange, deferOnAttentionChange = false }: { retryTurnChange: boolean; deferOnAttentionChange?: boolean },
  ): void {
    const current = host.agentControlState?.();
    if (!current || sameHostControlRoute(observed, current)) return;
    if (deferOnAttentionChange && current.sessionKey === observed.sessionKey && current.turnId && current.turnId === observed.turnId
      && ((observed.status === "active" && current.status === "attention")
        || (observed.status === "attention" && current.status === "active"))) {
      throw new StructuredDispatchDeferredError("attention changed before queued delivery");
    }
    if (retryTurnChange) throw new StructuredDispatchDeferredError("stale-turn");
    throw new StructuredSendRefusedError("stale-turn");
  }

  /** Keep a synchronous registry decision in the same turn as settlement. */
  private readSeveredHostReason(conversationId: string): Evidence<string | null> | Promise<Evidence<string | null>> {
    const unavailable = "structured host liveness evidence is unavailable";
    const evidence = readEvidenceSync(() => this.severedHostReason(conversationId), unavailable);
    if (!evidence.readable) return evidence;
    const reason = evidence.value;
    return typeof reason === "string" || reason === null
      ? { readable: true, value: reason }
      : readEvidence(() => reason, unavailable);
  }

  /** A blocked control may produce no journal or host event of its own. Keep
      one bounded retry alive so a later pass observes its settlement deadline;
      a control settled in this pass never reaches this helper. */
  private scheduleControlSettlementCheck(receipt: StructuredOperationStatus | null): void {
    if (controlSettlementDeadlineAt(receipt) !== null) this.retrySoon();
  }

  /** A control held by startup deferral keeps its settlement ceiling. Answers
      whether the control is settled; one that is still open waits for startup
      with a bounded wake toward its deadline.

      This shortcut runs outside `drainTarget`, so it carries that drain's
      ownership fences itself: a released lane, a retired executor or an
      update handoff writes nothing for the control, neither before the status
      read nor after it, because the read can outlast this executor's
      authority while a successor or the release takes the conversation. */
  private async settleExpiredDeferredControl(effect: ControlEffect, lane: DeliveryLane): Promise<boolean> {
    const owned = () => !lane.released && !this.retirementExecutor.retired && !this.port.handoffHeld?.();
    if (!owned()) return false;
    const durable = await this.readStatus(effect.operationId);
    if (!owned()) return false;
    if (!durable.readable) {
      this.noteWait(effect, "evidence-unreadable", { wake: "retry", detail: "delivery journal status is unavailable" });
      this.retrySoon();
      return false;
    }
    if (durable.value && TERMINAL_DELIVERY_STATUSES.has(durable.value.status)) {
      this.settleProgress(effect.operationId, durable.value.status, durable.value.reason);
      return true;
    }
    const expired = expiredControlSettlement(effect, durable.value, this.timing.now());
    if (expired) {
      return await this.transitionUnlessSettled(effect.operationId, expired.status, { reason: expired.reason }, undefined, owned);
    }
    this.scheduleControlSettlementCheck(durable.value);
    this.noteWait(effect, "startup", { wake: "event" });
    return false;
  }

  /**
   * What the drain does with a fence it could not read: nothing, and again
   * shortly.
   *
   * Reporting the group blocked leaves the effect exactly as it was — no
   * transition, no engine write, nothing durable to undo — and the scheduled
   * retry brings the pass back once the store answers. A send whose executor
   * never returns is ended by the receipt deadline meanwhile, so a fence that
   * stays unreadable delays an answer without ever withholding one.
   */
  private fenceUnavailable(): boolean {
    this.retrySoon();
    return true;
  }

  /**
   * Executes one native injection (#1560). Returns whether the pass may carry
   * on with the rest of this conversation's queue.
   *
   * Three things this deliberately does NOT do, each because the operator asked
   * for injection and not for something adjacent to it:
   *
   * - It never interrupts, steers or starts a turn. A host that cannot inject
   *   ends the operation with that reason. There is no fallback, because a
   *   fallback here would silently deliver a different action than the one the
   *   label promised.
   * - It never settles on the acknowledgement. `thread/inject_items` answers
   *   `{}`, and on the active path it can answer while the items are still only
   *   pending input with the rollout flush still to come. `delivered` therefore
   *   requires the insertion to have been READ BACK out of canonical history;
   *   an accepted-but-unobserved insertion settles `uncertain`, which is the
   *   status that means exactly "this may have landed and nothing proved it".
   * - It never issues a second insertion. The engine does not deduplicate, so
   *   an unknown outcome is absorbed rather than retried: the host scans for
   *   this operation's dedup marker before writing, and `uncertain` is a
   *   terminal the journal refuses to transition out of.
   */
  private async executeInjection(effect: InjectEffect, host: EngineHost, health: HostControlFacts, lane?: DeliveryLane, wakeIfIdle = false, beforeWrite?: () => void,
    holdsFence = false): Promise<boolean> {
    /* Its acknowledgement already came back and its evidence is still being
       read. Re-issuing here would be a second insertion, which the engine does
       not deduplicate. */
    if (this.activeInjections.has(effect.operationId)) return true;
    /* Hold model-only reconfiguration from the beginning of this attempt,
       including the native RPC interval before it acknowledges or refuses. */
    this.activeInjections.set(effect.operationId, Promise.resolve());
    let acknowledge: (() => void) | null = null;
    if (this.requestedInjectionAcks.has(effect.operationId)) {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const acknowledgement = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
      void acknowledgement.catch(() => {});
      acknowledge = resolve;
      this.injectionAcks.set(effect.operationId, { promise: acknowledgement, resolve, reject });
    }
    const releaseAttempt = () => {
      if (acknowledge) {
        this.injectionAcks.get(effect.operationId)?.reject(new Error("context injection writer did not acknowledge the native write"));
        if (!this.requestedInjectionAcks.has(effect.operationId)) this.injectionAcks.delete(effect.operationId);
      }
      this.activeInjections.delete(effect.operationId);
    };
    const transitionAttempt = (
      status: StructuredDeliveryTransition,
      details?: RuntimeTransitionDetails,
      options?: RuntimeTransitionOptions,
    ): Promise<boolean> => this.transitionUnlessSettled(effect.operationId, status, details, options).catch(error => {
      releaseAttempt();
      throw error;
    });
    const assertOwner = this.captureHostOwner(effect.conversationId, host);
    const binding = effect.binding;
    const current = await readEvidence(() => this.port.injectionBinding?.(effect.conversationId) ?? null);
    if (!current.readable) {
      releaseAttempt();
      this.retrySoon();
      return false;
    }
    if (!binding || !current.value || binding.threadId !== health.sessionKey
      || binding.threadId !== current.value.threadId || binding.accountId !== current.value.accountId
      || binding.writerClaim !== current.value.writerClaim) {
      await transitionAttempt(wakeIfIdle ? "queued" : "failed", { reason: "stale-generation" });
      releaseAttempt();
      if (wakeIfIdle) this.retrySoon();
      return true;
    }
    if (!hostSupportsInject(host)) {
      await transitionAttempt("failed", { reason: "unsupported-injection" });
      releaseAttempt();
      return true;
    }
    /* The fence is re-read here because admission's verdict is older than this
       pass. `null` asks for the idle placement and a running turn refuses it;
       a named turn must still be the one running. Refused BEFORE `delivering`,
       so a stale fence costs no durable actuation record at all. */
    if (effect.turnId !== undefined && effect.turnId !== health.turnId) {
      await transitionAttempt("failed", { reason: "stale-turn" });
      releaseAttempt();
      return true;
    }
    /* The reads above can outlast this executor: a successor that replaced it,
       or a pass that let its lane go, may be handing this operation over now. */
    if (lane?.released || this.retirementExecutor.retired) { releaseAttempt(); return false; }
    let deliveryClaimed: boolean;
    try {
      deliveryClaimed = holdsFence || await this.writeDeliveringFence(effect.operationId, undefined, {
        turnId: health.turnId,
        reason: deliveringOwnershipReason(wakeIfIdle ? `context:${this.executorId}` : this.executorId, { readable: true, value: binding.writerClaim }),
      },
      /* Only from a state nobody is delivering it in, as for a send: the journal
         answers a second `delivering` write as a replay, and the engine does not
         deduplicate an insertion, so a second executor has to be refused here. */
      { fromStatuses: ["pending", "queued"] });
    } catch (error) {
      /* Journal refusal can arrive after the acknowledgement budget. Drop this
         operation's in-memory attempt on every exit so a later pass can retry
         its queued row and the request waiter cannot remain parked forever. */
      releaseAttempt();
      throw error;
    }
    if (!deliveryClaimed) {
      releaseAttempt();
      if (this.unansweredFences.has(effect.operationId)) this.retrySoon();
      return true;
    }
    this.unansweredFences.delete(effect.operationId);
    if (lane?.released) { releaseAttempt(); return false; }
    if (this.retirementExecutor.retired) {
      /* Replaced while the fence was being written. Nothing was handed over,
         so the operation goes back to the queue for the executor that drains
         this conversation now. */
      await transitionAttempt("queued", { reason: "executor-retired" }, { fromStatuses: ["delivering"] });
      releaseAttempt();
      return false;
    }
    this.noteWait(effect, "dispatching", { lane, attempted: true, wake: "event" });
    const authorize = () => {
      assertOwner();
      if (lane?.released || this.port.handoffHeld?.()) throw new StructuredDispatchDeferredError("context injection dispatch is paused");
      let owner: RuntimeInjectionBinding | null | undefined;
      try { owner = this.port.injectionBinding?.(effect.conversationId); }
      catch { throw new StructuredDispatchDeferredError("context injection ownership is unavailable"); }
      if (!owner) throw new StructuredDispatchDeferredError("context injection ownership is unavailable");
      if (owner.threadId !== binding.threadId || owner.accountId !== binding.accountId || owner.writerClaim !== binding.writerClaim) {
        throw new StructuredInjectError("stale-generation", "refused");
      }
      const current = host.agentControlState?.();
      if (current && !sameHostControlRoute(health, current)) {
        const reason = current.status === "attention" && current.turnId === health.turnId
          ? "blocking attention must be answered before injecting context" : "stale-turn";
        throw new StructuredInjectError(reason, "refused");
      }
      const seat = this.port.seatRecipient?.(effect.conversationId);
      if (seat?.kind === "unknown") throw new StructuredDispatchDeferredError(seat.reason);
      if (seat?.kind === "revoked") throw new StructuredSendRefusedError(seat.reason);
      const retired = this.port.conversationRetired?.(effect.conversationId);
      if (retired) throw new StructuredSendRefusedError(retired);
      this.port.authorizeDispatch?.(effect.operationId, effect.conversationId, effect.origin);
      beforeWrite?.();
    };
    let outcome;
    try {
      authorize();
      outcome = await host.inject({
        operationId: effect.operationId,
        threadId: binding.threadId,
        text: effect.text,
        contentDigest: effect.contentDigest,
        ...(effect.turnId !== undefined ? { expectedTurnId: effect.turnId } : {}),
        ...(effect.selectedContext ? { selectedContext: effect.selectedContext } : {}),
        ...(effect.origin ? { origin: effect.origin } : {}),
      }, authorize);
      acknowledge?.();
    } catch (error) {
      const reason = failureReason(error);
      /* A REFUSED injection wrote nothing and can say so plainly. Anything else
         may have written, and saying `failed` there would tell a caller the
         context is absent when it may be sitting in the thread. */
      if (error instanceof StructuredDispatchDeferredError) {
        await transitionAttempt("queued", { reason });
        releaseAttempt();
        this.retrySoon();
        return true;
      }
      if (error instanceof StructuredSendRefusedError) {
        await transitionAttempt("failed", { reason });
        releaseAttempt();
        return true;
      }
      if (error instanceof StructuredInjectError && error.phase === "refused") {
        if (wakeIfIdle) {
          await transitionAttempt("queued", { reason });
          releaseAttempt();
          this.retrySoon();
          return true;
        }
        await transitionAttempt("failed", { reason });
        releaseAttempt();
        return true;
      }
      try { await this.terminalizeUnverified(effect.operationId, `${INJECTION_UNVERIFIED_AFTER_ACTUATION}: ${reason}`); }
      catch (settlementError) { releaseAttempt(); throw settlementError; }
      releaseAttempt();
      return true;
    }
    /* THE ENGINE WRITE IS DONE; WHAT IS LEFT IS READING IT BACK.
       That read waits for the turn to reach its next model request, which can
       be minutes into a single tool call — and this pass must not be inside it.
       `drainAfterAdmission` awaits the drain already running, so an observation
       held here would make every later admission, on every OTHER conversation,
       wait out the window before it was even looked at. A compaction is
       detached for the same reason.

       No conversation barrier goes with it, unlike compaction: a compaction is
       still MUTATING the thread, while this is a read of history that has
       already been written. Ordering on the thread was fixed when the request
       returned, so a send admitted a moment later neither overtakes the
       injection nor needs to wait for its evidence. */
    const settle = this.settleObservedInjection(effect, outcome, wakeIfIdle).finally(() => {
      this.activeInjections.delete(effect.operationId);
      this.retrySoon();
    });
    this.activeInjections.set(effect.operationId, settle);
    /* This operation now belongs to the detached observer. Keep its active
       fence until that owner settles, while the admission waiter is released. */
    this.noteWait(effect, "dispatching", { wake: "none", detail: "handed over; its arrival has not been confirmed yet" });
    void settle.catch(() => undefined);
    return true;
  }

  /**
   * Records what the canonical transcript turned out to say about one
   * injection (#1560). Runs detached from the delivery pass; see the note at
   * its call site for why that is required rather than merely tidy.
   */
  private async settleObservedInjection(effect: InjectEffect, outcome: RuntimeInjectOutcome, wakeIfIdle = false): Promise<void> {
    let observed: boolean;
    try {
      observed = await outcome.observe();
    } catch (error) {
      /* The evidence read failed. The insertion itself was acknowledged, so its
         fate is unknown rather than failed. */
      await this.terminalizeUnverified(
        effect.operationId,
        `${INJECTION_ACKNOWLEDGED_BUT_UNOBSERVED}: ${failureReason(error)}`,
      );
      return;
    }
    if (!observed) {
      await this.terminalizeUnverified(effect.operationId, INJECTION_ACKNOWLEDGED_BUT_UNOBSERVED);
      return;
    }
    await this.transitionUnlessSettled(effect.operationId, "delivered", {
      turnId: outcome.turnId,
      reason: outcome.placement === "pending-input"
        ? INJECTION_INTO_RUNNING_TURN
        : INJECTION_INTO_HISTORY,
    }, wakeIfIdle ? { confirmedDelivery: true } : undefined);
  }

  /** Whether this row is a fence of this executor whose write went unanswered. */
  private holdsUnansweredFence(operationId: string, durable: StructuredOperationStatus | null | undefined): boolean {
    return durable?.status === "delivering" && this.unansweredFences.has(operationId)
      && deliveringOwnership(durable.reason)?.executorId === this.executorId;
  }

  /** Writes the fence that precedes a hand-over. False when the operation has
      settled, and when the journal did not answer: whether the fence committed
      is then unknown, so nothing is handed over in this pass, and
      {@link unansweredFences} lets the next one continue. A refusal the journal
      did answer still throws. */
  private async writeDeliveringFence(operationId: string, firstDispatch: FirstDispatchEvidence | undefined,
    details: RuntimeTransitionDetails, options: RuntimeTransitionOptions): Promise<boolean> {
    try {
      return await this.transitionUnlessSettled(operationId, "delivering", details, options);
    } catch (error) {
      if (!isRuntimeHostTransportFailure(error)) throw error;
      this.unansweredFences.add(operationId);
      // The message is still to be sent for the first time.
      if (firstDispatch) this.firstDispatches.set(operationId, firstDispatch);
      return false;
    }
  }

  /**
   * What a `delivering` row's recorded ownership proves about its executor.
   *
   * Three answers, because two were one too few. The row says actuation began;
   * whether the executor that began it is still there is a separate question,
   * and an unreadable answer to that question is not a `no`.
   *
   * - `live`: a DIFFERENT executor wrote the row and the writer claim it wrote
   *   under is still the claim that owns the host. It can still write to the
   *   engine, so the row is its to settle.
   * - `abandoned`: the host is owned by a DIFFERENT, explicitly named claim, so
   *   the recorded executor can no longer write to the engine and nothing but
   *   this pass is left to end the row. A row this executor wrote itself is
   *   abandoned too: no other pass of this instance can be actuating it, so
   *   finding it here means an earlier pass of ours dropped it.
   * - `unproven`: the two claims could not be COMPARED — the row carries no
   *   ownership at all, it was written under a claim its writer could not read,
   *   or the claim now cannot be read. That is a gap in the evidence and not a
   *   handover, so the row stays with the executor that holds it. Nothing is
   *   withheld by waiting: an owner that never comes back leaves the send to
   *   the receipt deadline, which ends it from the durable record alone, and no
   *   branch here sends anything again.
   *
   * A row carrying no ownership used to be `abandoned` — every row looked like
   * that before this evidence existed, and terminalizing them was how the
   * evidence was rolled out. It is `unproven` now, because the only rows that
   * can still look like that are ones whose writer could not read the claim,
   * which is the projection gap this fence exists for.
   */
  private async deliveringOwnerDisposition(
    conversationId: string,
    reason: string | null | undefined,
  ): Promise<"live" | "abandoned" | "unproven"> {
    const owner = deliveringOwnership(reason);
    if (!owner) return "unproven";
    if (owner.executorId === this.executorId) return "abandoned";
    switch (evidenceAgrees(await this.readHostClaim(conversationId), owner.hostClaim)) {
      case "matches": return "live";
      case "differs": return "abandoned";
      default: return "unproven";
    }
  }

  /**
   * Ends a send the delivery record settled first. One the journal still holds
   * as admitted was never handed to anybody and is named as not sent. A retry
   * keeps the unverified ending: it is reported under the send it replaces,
   * and that one may have arrived.
   */
  private async fenceSettled(operationId: string, durable: StructuredOperationStatus | null | undefined, reason = DELIVERY_NEVER_HANDED_OVER): Promise<void> {
    if (pristineJournalAdmission(durable) && !durable?.presentationOperationId) {
      try {
        await this.transitionUnlessSettled(operationId, "failed", { reason },
          { fromStatuses: ["pending", "queued"], requirePristineAdmission: true });
        return;
      } catch {
        // At age expiry another executor may already be delivering. Leave
        // its claim alone and read the journal again on the next pass.
        if (reason === SEND_LOST_REASON) { this.retrySoon(); return; }
      }
    }
    await this.terminalizeUnverified(operationId, DELIVERY_FENCED_BY_SETTLEMENT);
  }

  /**
   * Terminalizes an operation whose outcome nothing proved — a send an executor
   * took and could not answer for, a compaction an earlier one issued. `uncertain` is a
   * newer transition than the rest of this channel, so a runtime-host from
   * before #862 rejects it; the operation must still settle rather than wedge
   * the conversation's queue behind a receipt no pass can ever clear.
   */
  private async terminalizeUnverified(operationId: string, reason: string, extra?: RuntimeTransitionDetails): Promise<void> {
    const details: RuntimeTransitionDetails = { ...extra, reason };
    try {
      await this.transitionUnlessSettled(operationId, "uncertain", details);
    } catch {
      await this.transitionUnlessSettled(operationId, "failed", details);
    }
  }

  /** Ends a send its host never answered for. The recipient's own record may
   * already show it arrived: a host can stop between the read and its report. */
  private async settleUnanswered(operationId: string, reason: string, extra?: RuntimeTransitionDetails, current?: () => boolean): Promise<void> {
    const arrived = this.port.confirmedDelivery ? await readEvidenceWithin(
      () => this.port.confirmedDelivery!(operationId), this.timing.reconcileReadMs, "host delivery evidence is unavailable") : null;
    if (current && !current()) return;
    if (arrived?.readable && arrived.value) {
      await this.transitionUnlessSettled(operationId, "delivered", confirmationDetails(arrived.value), { confirmedDelivery: true });
    } else await this.terminalizeUnverified(operationId, reason, extra);
  }

  /** Journal failure leaves the switch's outcome unknown. Every transition,
   * including cleanup of an older choice, consumes the pending choice's budget.
   * Healthy/parked peers cannot reset that operation's deadline. */
  private async transitionReconfigure(
    effect: StructuredReconfigureEffect,
    status: StructuredDeliveryTransition,
    details?: { turnId?: string | null; reason?: string | null },
    retryOwner = effect,
    canContinue: () => boolean = () => true,
  ): Promise<boolean> {
    try {
      return await this.transitionUnlessSettled(effect.operationId, status, details, undefined, canContinue);
    } catch (error) {
      if (!canContinue()) return false;
      if (status === "applying" && failureReason(error) === MODEL_CHANGE_AWAITS_CONTEXT) throw error;
      const retry = this.reconfigureRetries.get(retryOwner.operationId) ?? new RetryBackoff();
      retry.fail();
      this.reconfigureRetries.set(retryOwner.operationId, retry);
      this.retrySoon();
      throw error;
    }
  }

  private async drainReconfigure(effect: StructuredReconfigureEffect, carriedSends: readonly string[] = []): Promise<boolean> {
    const retry = this.reconfigureRetries.get(effect.operationId) ?? new RetryBackoff();
    this.reconfigureRetries.set(effect.operationId, retry);
    if (!retry.ready()) { this.retrySoon(); return true; }
    /* #1705: cancellation settles without waiting for a turn boundary. The
       claim checks the same record again in its own transaction. */
    if (this.port.reconfigureCancelled?.(effect)) {
      this.owedSwitchHolds.delete(effect.operationId);
      await this.transitionReconfigure(effect, "failed", { reason: "cancelled" });
      return false;
    }
    /* A switch that already failed here and whose hold the lock refused is
       not applied again: only its hold and its failure are still owed. */
    const owedHold = this.owedSwitchHolds.get(effect.operationId);
    if (owedHold !== undefined) return this.failSwitch(effect, owedHold, true, retry);
    const host = this.resolveHost(effect.conversationId);
    if (host) {
      /* A switch is applied at a turn boundary, and an unreadable state is not
         one: it cannot show the host busy, and treating it as idle would apply
         the switch across a turn that may be running. */
      const state = await this.readHealth(host);
      if (!state.readable) { retry.fail(); this.retrySoon(); return true; }
      const health = state.value;
      if (health.status === "active" || health.status === "attention" || health.turnId) return true;
    }
    try {
      if (!await this.transitionReconfigure(effect, "applying")) return false;
    } catch (error) {
      if (failureReason(error) !== MODEL_CHANGE_AWAITS_CONTEXT) throw error;
      this.retrySoon();
      return true;
    }
    let outcome: Awaited<ReturnType<typeof this.reconfigure>>;
    try {
      outcome = await withLiveReconfigureHost(host, () => this.reconfigure(effect, {
        isCurrent: () => this.isCurrentReconfigure(effect),
        ...(carriedSends.length ? { carriedSends } : {}),
      }));
    } catch (error) {
      /* A registry write the lock refused changed nothing: the switch is
         neither failed nor applied, and it stays listed for a later pass
         (docs/design/delivery-progress-and-drain.md, C3). */
      if (error instanceof Error && error.message === REGISTRY_WRITER_BUSY) {
        await this.transitionReconfigure(effect, "queued", { reason: REGISTRY_WRITER_BUSY });
        retry.fail();
        this.retrySoon();
        return true;
      }
      /* Keep the failed account hold; the unactuated messages below settle
         with its reason. Supersedence and cancellation create no failure hold. */
      const holds = Boolean(effect.accountId && !this.port.reconfigureCancelled?.(effect)
        && error instanceof Error && error.name !== "StructuredReconfigureSupersededError" && error.name !== "StructuredReconfigureCancelledError");
      return this.failSwitch(effect, failureReason(error), holds, retry);
    }
    // Journal timeouts after the executor returns cannot turn its outcome into
    // a failed switch. Read/reconcile the original receipt on a bounded retry.
    /* `writer-busy`: the switch found the delivery record's write lock held
       past its bound and wrote nothing. The reason rides on the switch's own
       receipt, so the composer says why the switch is waiting. */
    if (outcome === "pending" || outcome === "writer-busy") {
      await this.transitionReconfigure(effect, "queued", { reason: outcome === "writer-busy" ? "switch-writer-busy" : "turn-boundary" });
      retry.fail();
      this.retrySoon();
      return true;
    }
    await this.transitionReconfigure(effect, "applied");
    this.reconfigureRetries.delete(effect.operationId);
    return false;
  }

  /**
   * Ends a failed switch: its hold first, then its failure. The hold is the
   * barrier the conversation's later messages wait on once the effect is no
   * longer listed, so a hold the registry refused leaves the effect listed as
   * it is (`applying`), still blocking them, and owed for the next pass. A
   * restart before then finds the same listed effect and applies it again,
   * as after a crash inside the switch (docs/design/delivery-progress-and-drain.md, C3).
   */
  private async failSwitch(effect: StructuredReconfigureEffect, reason: string, holds: boolean, retry: RetryBackoff): Promise<boolean> {
    if (holds) {
      this.owedSwitchHolds.set(effect.operationId, reason);
      if (this.port.holdForFailedSwitch && await this.port.holdForFailedSwitch(effect, reason) === false) {
        retry.fail();
        this.retrySoon();
        return true;
      }
    }
    await this.transitionReconfigure(effect, "failed", { reason });
    this.owedSwitchHolds.delete(effect.operationId);
    return false;
  }

  private async isCurrentReconfigure(effect: StructuredReconfigureEffect): Promise<boolean> {
    let latest = effect;
    let afterEventSeq = 0;
    while (true) {
      const page = await this.port.effects(["runtime.reconfigure"], afterEventSeq);
      for (const raw of page) {
        const candidate = reconfigureEffect(raw);
        if (candidate?.conversationId === effect.conversationId && candidate.eventSeq > latest.eventSeq) {
          latest = candidate;
        }
      }
      if (page.length < STRUCTURED_DELIVERY_BATCH_SIZE) break;
      const nextCursor = Math.max(...page.map((item) => item.eventSeq));
      if (!Number.isSafeInteger(nextCursor) || nextCursor <= afterEventSeq) {
        throw new Error("structured reconfigure ownership page did not advance");
      }
      afterEventSeq = nextCursor;
    }
    return latest.operationId === effect.operationId && latest.eventSeq === effect.eventSeq;
  }

  /**
   * Starts recovery for a conversation whose host is unavailable, and settles
   * the operation that asked for it when recovery cannot start.
   *
   * Account-mutation contention gets a bounded retry (#1716). When the lock
   * refused the successor reservation before it existed, recovery left nothing
   * behind: no receipt, no process, no engine write. The operation stays
   * `queued` exactly as it was admitted, and the retry wake brings recovery
   * back on a doubling spacing until the attempts run out. The recovery layer
   * marks that case at the reservation call; the same busy error raised later
   * in recovery arrives unmarked and settles failed with every other failure,
   * since trying again there could reserve a second successor.
   */
  private async recoverUnavailableHost(effect: DeliveryEffect & { origin?: MessageOrigin }, status?: StructuredOperationStatus | null): Promise<"awaiting-orchestrator" | void> {
    if (!this.recoverHost) return;
    // A native entry ends through its own journal, or it would stay open there.
    const fail = (reason: string, options?: Parameters<StructuredDeliveryQueue["transitionUnlessSettled"]>[3]) => effect.kind === "native-queue"
      ? this.executeNative(effect, reason) : this.transitionUnlessSettled(effect.operationId, "failed", { reason }, options);
    // The progress ledger survives executor replacement. The local map below
    // controls spacing; it cannot grant a fresh budget after a Viewer restart.
    const recordedAttempts = this.port.progress?.get(effect.operationId)?.attempt ?? 0;
    if (recordedAttempts >= CONTENDED_RECOVERY_ATTEMPTS) {
      // A working engine may still own this turn without a registered
      // transport. Stop attempting recovery; its durable settlement deadline
      // decides expiry and can be renewed by verified native work.
      this.noteWait(effect, "awaiting-host", { wake: "retry",
        detail: `host recovery reached its ${CONTENDED_RECOVERY_ATTEMPTS} attempt limit; awaiting host publication or settlement` });
      this.retrySoon();
      return;
    }
    this.noteWait(effect, "recovering-host", { attempted: true, wake: "retry" });
    if (this.port.progress?.flush && ((this.port.progress.get(effect.operationId)?.attempt ?? 0) <= recordedAttempts
      || !this.port.progress.flush())) { this.retrySoon(); return; }
    const reserved = this.port.progress?.get(effect.operationId);
    const releaseAdmissionWait = () => {
      if (reserved) this.port.progress?.releaseRecoveryAttempt?.(effect.operationId, reserved.attempt, reserved.executorId);
    };
    try {
      const recovered = await this.recoverHost(effect.conversationId, {
        operationId: effect.operationId,
        origin: effect.origin,
        admittedAt: status?.admittedAt ?? status?.at,
      });
      this.contendedRecoveries.delete(effect.operationId);
      if (recovered) {
        this.rerun = true;
        return;
      }
      if (await this.port.deferTarget?.(effect.conversationId)) {
        releaseAdmissionWait();
        // A live predecessor may still be on its way to registration. A
        // refused competing recovery must not fail its original message.
        this.noteWait(effect, "startup", { wake: "retry" });
        this.retrySoon();
        return;
      }
      await fail("structured host recovery did not start; retry the operation");
    } catch (error) {
      if (error instanceof StructuredStageHostGoneError || error instanceof StageAttemptSettledError) {
        try {
          await fail(error instanceof StageAttemptSettledError ? error.refusal : error.message,
            { fromStatuses: ["pending", "queued"], requirePristineAdmission: true });
        } catch {
          // Recovery awaited; the earlier receipt may have been overtaken by
          // another executor. The journal's transactional pristine check
          // refuses failure after any intervening transition. Preserve the
          // ambiguous outcome so the sender cannot safely resend it.
          await this.terminalizeUnverified(effect.operationId, DELIVERY_UNVERIFIED_AFTER_ACTUATION);
        }
        return;
      }
      if (error instanceof StructuredRecoverySynchronizingError && await this.port.deferTarget?.(effect.conversationId)) {
        releaseAdmissionWait();
        this.noteWait(effect, "startup", { wake: "retry" });
        this.retrySoon();
        return;
      }
      if (error instanceof StructuredRecoveryHeldForUpdateError) {
        releaseAdmissionWait();
        this.retrySoon();
        return;
      }
      if (waitingForOrchestrator(error)) {
        releaseAdmissionWait();
        this.noteWait(effect, "awaiting-orchestrator", { wake: "retry" });
        this.retrySoon();
        return "awaiting-orchestrator";
      }
      /* An orphan with work in flight is stopped once its grace ends; the
         operation stays queued and names the wait. */
      if (error instanceof StructuredOrphanGraceError) {
        releaseAdmissionWait();
        this.noteWait(effect, "recovering-host", { wake: "retry", detail: error.message });
        this.retrySoon();
        return;
      }
      /* An orphan whose stop was refused holds the send for a bounded time,
         in case the refusal clears (a pending action ends, survivors exit);
         past it the send fails with that refusal as its reason. */
      if (error instanceof StructuredOrphanStopRefusedError && error.holding) {
        releaseAdmissionWait();
        this.noteWait(effect, "recovering-host", { wake: "retry", detail: error.message });
        this.retrySoon();
        return;
      }
      let reason = `structured host recovery failed: ${failureReason(error)}`;
      if (error instanceof StructuredRecoveryContendedError) {
        const attempts = this.port.progress?.get(effect.operationId)?.attempt
          ?? (this.contendedRecoveries.get(effect.operationId)?.attempts ?? 0) + 1;
        if (attempts < CONTENDED_RECOVERY_ATTEMPTS) {
          this.deferContendedRecovery(effect, attempts);
          return;
        }
        reason = `structured host recovery failed after ${attempts} contended attempts: ${failureReason(error)}`;
      }
      this.contendedRecoveries.delete(effect.operationId);
      await fail(reason.slice(0, DELIVERY_REASON_LIMIT));
    }
  }

  /**
   * Whether the operation is still inside the spacing before its next contended
   * recovery attempt (#1716). Such a pass writes nothing for it, neither the
   * `dead-host` requeue nor a recovery attempt, and asks for the retry wake. A
   * due time further out than the largest spacing can only come from a clock
   * that moved backwards, and counts as due.
   */
  private awaitingContendedRecovery(operationId: string): boolean {
    const contended = this.contendedRecoveries.get(operationId);
    if (!contended) return false;
    const remainingMs = contended.nextAt - Date.now();
    if (remainingMs <= 0 || remainingMs > CONTENDED_RECOVERY_MAX_SPACING_MS) return false;
    this.retrySoon();
    return true;
  }

  /** Records one contended recovery attempt and asks for the wake that brings
      the next one (#1716). */
  private deferContendedRecovery(effect: Pick<DeliveryEffect, "conversationId" | "operationId">, attempts: number): void {
    const spacingMs = Math.min(CONTENDED_RECOVERY_FIRST_SPACING_MS * 2 ** (attempts - 1), CONTENDED_RECOVERY_MAX_SPACING_MS);
    this.contendedRecoveries.set(effect.operationId, { attempts, nextAt: Date.now() + spacingMs });
    this.diagnosticError("[structured delivery] host recovery deferred by account mutation contention", {
      conversationId: effect.conversationId,
      operationId: effect.operationId,
      attempts,
      retryInMs: spacingMs,
    });
    this.retrySoon();
  }

  private async drainConversationKill(
    effect: ControlEffect,
    sessionKey: NonNullable<ControlEffect["sessionKey"]>,
    targets: RuntimeKillTarget[],
    receipt: StructuredOperationStatus | null,
    owned: () => boolean,
  ): Promise<ControlDrainResult> {
    const deadlineAt = controlSettlementDeadlineAt(receipt);
    const canActuate = () => owned() && (deadlineAt === null || this.timing.now() < deadlineAt);
    const transition = (status: StructuredDeliveryTransition, details?: RuntimeTransitionDetails) =>
      this.transitionUnlessSettled(effect.operationId, status, details, undefined, owned);
    const refusal = await this.killRefusal(effect.conversationId);
    if (refusal) {
      await transition("failed", { reason: refusal });
      return { blocked: false, terminated: false };
    }
    if (!canActuate() || !await transition("delivering")) return { blocked: true, terminated: false };
    let reason: string | undefined;
    let terminationStarted = false;
    try {
      if (effect.pendingSendIds?.length && canActuate()) {
        if (!this.port.fencePendingSends) throw new Error("pending delivery fence is unavailable");
        await this.port.fencePendingSends(effect.pendingSendIds);
      }
    } catch (error) {
      reason = failureReason(error);
    }
    if (!reason) {
      for (const target of targets) {
        if (!canActuate()) break;
        try {
          const stopped = await withHostStopOrigin({ path: "kill-action", operationId: effect.operationId },
            () => this.terminateHost(effect.conversationId, { engine: sessionKey.engine, sessionId: target.sessionId },
              undefined, undefined, undefined, { target, operationId: effect.operationId, deadlineAt, canActuate,
                onFirstEffect: () => { terminationStarted = true; } }));
          if (!stopped) reason ??= "waiting for the admitted structured host termination target";
        } catch (error) {
          reason ??= failureReason(error);
        }
      }
    }
    // A lock refusal can arrive at the deadline. Keep the wait durable when
    // the pass ended without a stop effect. A pass that began a stop and ran
    // out of time still needs the journal's uncertain settlement.
    const beforeDeadline = canActuate();
    if (reason || !beforeDeadline) {
      if (beforeDeadline || !terminationStarted) {
        await transition("queued", { reason: reason ?? receipt?.reason });
      }
      return { blocked: true, terminated: false };
    }
    const settled = await transition("delivered");
    return { blocked: !settled, terminated: settled };
  }

  private async drainControl(
    effect: ControlEffect,
    durable: StructuredOperationStatus | null | undefined,
    lane: DeliveryLane | undefined,
  ): Promise<ControlDrainResult> {
    if (effect.kind === "kill") {
      if (effect.onlyIfIdle && this.retirementExecutor.retired) return { blocked: true, terminated: false };
      if (effect.onlyIfIdle) {
        this.retirementExecutor.pendingClaims.add(effect.operationId);
        retirementExecutors.set(this.executorId, this.retirementExecutor);
        // Acquire before awaited health/refusal reads. A CAS loser cannot
        // actuate or settle the winner, even if both observed queued together.
        try {
          await this.port.transition(effect.operationId, "delivering", undefined,
            { retirementClaim: this.retirementClaim, fromStatuses: ["pending", "queued"] });
        } catch { this.retrySoon(); return { blocked: true, terminated: false }; }
        const claimed = await this.readStatus(effect.operationId);
        if (!claimed.readable || !claimed.value) { this.retrySoon(); return { blocked: true, terminated: false }; }
        if (claimed.value.status !== "delivering") {
          forgetRetirementOperation(effect.operationId, this.executorId);
          return { blocked: false, terminated: false };
        }
        if (claimed.value.retirementClaim?.executorId !== this.executorId) {
          forgetRetirementOperation(effect.operationId, this.executorId);
          // An older host cannot grant exclusivity; no actuation has begun.
          if (!claimed.value.retirementClaim) await this.transitionUnlessSettled(effect.operationId, "failed",
            { reason: "retirement claim protocol unavailable" });
          return { blocked: true, terminated: false };
        }
      }
      const transition = async (status: StructuredDeliveryTransition, details?: RuntimeTransitionDetails) => {
        const settled = await this.transitionUnlessSettled(effect.operationId, status, details,
          effect.onlyIfIdle ? { retirementClaim: this.retirementClaim } : undefined);
        if (effect.onlyIfIdle && settled && status !== "delivering") forgetRetirementOperation(effect.operationId, this.executorId);
        return settled;
      };
      const authority = effect.onlyIfIdle ? { operationId: effect.operationId, claim: this.retirementClaim } : undefined;
      // An idle-only retirement can still be refused at the signal boundary.
      // Its cohort may be cancelled only after termination is confirmed.
      const fenceRetiredSends = async () => {
        if (effect.onlyIfIdle && effect.pendingSendIds?.length) {
          if (!this.port.fencePendingSends) throw new Error("pending delivery fence is unavailable");
          await this.port.fencePendingSends(effect.pendingSendIds);
        }
      };
      const refusal = await this.killRefusal(effect.conversationId);
      if (refusal) {
        await transition("failed", { reason: refusal });
        return { blocked: false, terminated: false };
      }
      const host = this.resolveHost(effect.conversationId);
      if (effect.onlyIfIdle && host) {
        const state = await this.readHealth(host);
        if (!state.readable || !state.value.idle
          || state.value.attentionPending || blockingHostActivityFlags(state.value.activeFlags).length > 0) {
          await transition("failed", { reason: "idle-retirement-deferred" });
          return { blocked: false, terminated: false };
        }
      }
      if (!effect.sessionKey) {
        await transition("failed", { reason: "structured host termination target is unavailable" });
        return { blocked: false, terminated: false };
      }
      if (!host) {
        try {
          if (!await withHostStopOrigin({ path: effect.onlyIfIdle ? "idle-delivery-retirement" : "kill-action", operationId: effect.operationId }, () => this.terminateHost(effect.conversationId, effect.sessionKey!, effect.onlyIfIdle, authority, effect.providerRecovery))) {
            if (effect.onlyIfIdle) {
              await transition("failed", { reason: "idle-retirement-deferred" });
              return { blocked: false, terminated: false };
            }
            return { blocked: true, terminated: false };
          }
          if (!effect.onlyIfIdle && !await transition("delivering")) {
            return { blocked: false, terminated: true };
          }
          await fenceRetiredSends();
          await transition("delivered");
          return { blocked: false, terminated: true };
        } catch (error) {
          await transition("queued", { reason: failureReason(error) });
          throw error;
        }
      }
      if (!effect.onlyIfIdle && !await transition("delivering")) {
        return { blocked: false, terminated: false };
      }
      try {
        if (!await withHostStopOrigin({ path: effect.onlyIfIdle ? "idle-delivery-retirement" : "kill-action", operationId: effect.operationId }, () => this.terminateHost(effect.conversationId, effect.sessionKey!, effect.onlyIfIdle, authority, effect.providerRecovery))) {
          await transition("failed", { reason: "structured host termination is unavailable" });
          return { blocked: false, terminated: false };
        }
        await fenceRetiredSends();
        await transition("delivered");
        return { blocked: false, terminated: true };
      } catch (error) {
        await transition("queued", { reason: failureReason(error) });
        throw error;
      }
    }
    const ownsLane = () => !lane?.released && !this.retirementExecutor.retired && !this.port.handoffHeld?.();
    const wasDelivering = durable?.status === "delivering";
    const requeuedRecovery = durable?.status === "queued" && durable.reason?.startsWith(CONTROL_RECOVERY_PREFIX);
    const recovering = wasDelivering || requeuedRecovery;
    if (wasDelivering && deliveringOwnership(durable.reason)
      && await this.deliveringOwnerDisposition(effect.conversationId, durable.reason) !== "abandoned") {
      return { blocked: true, terminated: false };
    }
    const unverified = `${effect.kind} control outcome is unverified after an earlier delivery attempt; verify the conversation state before retrying`;
    const settleRecovery = async (status: "queued" | "uncertain", reason: string): Promise<ControlDrainResult> => {
      if (!ownsLane()) return { blocked: true, terminated: false };
      try {
        await this.transitionUnlessSettled(effect.operationId, status, { reason },
          { fromStatuses: [wasDelivering ? "delivering" : "queued"] }, ownsLane);
      } catch {
        // Settlement or a retry can win while ownership is being read.
        this.retrySoon();
        return { blocked: true, terminated: false };
      }
      if (status === "queued") this.retrySoon();
      return { blocked: status === "queued", terminated: false };
    };
    const host = this.resolveHost(effect.conversationId);
    if (!host) {
      /* Holding the control was right while a host might still come back to
         answer it, and wrong once nothing can: the effect stays pending, the
         group never drains, and every message queued behind it waits on a turn
         no process is running (#1281). Evidence of a severed turn settles it
         instead — an interrupt has nothing left to interrupt, and an attention
         nothing left to answer. Evidence is also all it is: `unknown` and a
         read that could not be made both leave the control held, which is what
         this queue does with every other unreadable fence (#1131). */
      const evidence = this.readSeveredHostReason(effect.conversationId);
      const severed = "readable" in evidence ? evidence : await evidence;
      if (!severed.readable) {
        this.retrySoon();
        return { blocked: true, terminated: false };
      }
      if (!ownsLane() || !severed.value || this.resolveHost(effect.conversationId)) return { blocked: true, terminated: false };
      await this.transitionUnlessSettled(
        effect.operationId,
        effect.kind === "interrupt" ? "interrupted" : "failed",
        { reason: `structured host is severed: ${severed.value}`.slice(0, 240) },
      );
      return { blocked: false, terminated: false };
    }
    /* An answer and an interrupt are engine writes like a message, so the same
       rule holds one step earlier: a state that could not be read authorises
       neither the control nor the `dead-host` requeue that would reissue it. */
    const assertOwner = this.captureHostOwner(effect.conversationId, host);
    const request = effect.kind === "answer" ? host.agentAttentionRequest?.(effect.attentionId!) : undefined;
    const state = await this.readHealth(host);
    if (!state.readable) {
      this.retrySoon();
      return { blocked: true, terminated: false };
    }
    const health = state.value;
    if (health.status === "dead" || health.status === "unhosted") {
      if (recovering) return settleRecovery("uncertain", unverified);
      await this.transitionUnlessSettled(effect.operationId, "queued", { reason: "dead-host" });
      return { blocked: true, terminated: false };
    }
    const writer = this.port.currentHostClaim
      ? { readable: true as const, value: this.port.currentHostClaim(effect.conversationId) }
      : await this.readHostClaim(effect.conversationId);
    if ((effect.binding || recovering) && !writer.readable) {
      this.retrySoon();
      return { blocked: true, terminated: false };
    }
    const writerChanged = !!effect.binding && writer.readable && writer.value !== effect.binding.writerClaim;
    if (effect.binding && writer.readable) {
      const key = this.port.currentHostSessionKey?.(effect.conversationId);
      // A successor can recover a control on the same live session. The
      // recovery fence below binds its retry to the successor's writer claim.
      if ((key?.sessionId ?? health.sessionKey) !== effect.binding.sessionId
        || (key && effect.binding.engine && key.engine !== effect.binding.engine)
        || (writerChanged && (!writer.value || health.sessionKey !== effect.binding.sessionId
          || (recovering && effect.binding.engine && !key)))) {
        if (recovering) return settleRecovery("uncertain", unverified);
        await this.transitionUnlessSettled(effect.operationId, "failed", { reason: "stale-generation" });
        return { blocked: false, terminated: false };
      }
    }
    const verifyPendingTarget = recovering || writerChanged;
    const turnId = effect.turnId ?? (verifyPendingTarget ? durable?.turnId : health.turnId);
    const pendingTarget = (facts: HostControlFacts) => effect.kind === "answer" ? !!request
      : !!turnId && facts.turnId === turnId && (facts.status === "active" || facts.status === "attention");
    // Legacy effects may carry only their request or turn ID. Retain the host
    // session and writer that proved the target pending across the requeue.
    const recoveryFence = recovering && writer.readable && writer.value
      ? CONTROL_RECOVERY_PREFIX + createHash("sha256").update(JSON.stringify([health.sessionKey, writer.value])).digest("hex")
      : null;
    if (recovering) {
      if (!recoveryFence || !pendingTarget(health) || (requeuedRecovery && durable.reason !== recoveryFence)) {
        return settleRecovery("uncertain", unverified);
      }
      if (wasDelivering) return settleRecovery("queued", recoveryFence);
    }
    if (!ownsLane()) return { blocked: true, terminated: false };
    try {
      if (!await this.transitionUnlessSettled(effect.operationId, "delivering", {
        reason: deliveringOwnershipReason(this.executorId, writer),
        ...(effect.kind === "interrupt" ? { turnId } : {}),
      }, { fromStatuses: ["pending", "queued"] })) return { blocked: false, terminated: false };
    } catch {
      // A concurrent claimant may already be delivering this operation.
      this.retrySoon();
      return { blocked: true, terminated: false };
    }
    const deferControl = async (reason: string): Promise<ControlDrainResult> => {
      // This executor committed the fence and has made no host call.
      await this.transitionUnlessSettled(effect.operationId, "queued", { reason: recoveryFence ?? reason },
        { fromStatuses: ["delivering"] });
      this.retrySoon();
      return { blocked: true, terminated: false };
    };
    if (!ownsLane()) return deferControl("automatic-update-handoff");
    let hostCallStarted = false;
    try {
      // Blocking attention can change while the control still targets the same turn.
      let current = host.agentControlState?.();
      if (verifyPendingTarget && !current) {
        const refreshed = await this.readHealth(host);
        if (!refreshed.readable) return deferControl("structured host state is unavailable");
        current = refreshed.value;
      }
      if (!ownsLane()) return deferControl("automatic-update-handoff");
      assertOwner();
      if (current && (current.sessionKey !== health.sessionKey || current.turnId !== health.turnId
        || (verifyPendingTarget && (current.status === "dead" || current.status === "unhosted"
          || (effect.kind === "interrupt" && !pendingTarget(current)))))) {
        throw new StructuredSendRefusedError("stale-turn");
      }
      if (effect.kind === "answer" && (writerChanged || host.agentAttentionRequest)
        && (!request || request !== host.agentAttentionRequest?.(effect.attentionId!))) {
        throw new StructuredAnswerError("attention changed before dispatch", "unavailable");
      }
      if (effect.kind === "answer") {
        if (this.port.telegramFence?.(effect.conversationId, effect.origin)) throw new StructuredSendRefusedError(TELEGRAM_HELD_FOR_OWNER);
        hostCallStarted = true;
        await host.answer(effect.attentionId!, effect.resolution);
        await this.transitionUnlessSettled(effect.operationId, "answered");
      } else {
        if (!turnId || (health.turnId && health.turnId !== turnId)) {
          /* An interrupt aimed at no turn, on a host running none, found
             nothing to stop: say so rather than call it a stale fence. */
          await this.transitionUnlessSettled(effect.operationId, "failed",
            { reason: !turnId && !health.turnId && health.idle ? NO_RUNNING_TURN_REASON : "stale-turn" });
          return { blocked: false, terminated: false };
        }
        hostCallStarted = true;
        await host.interrupt(turnId);
        await this.transitionUnlessSettled(effect.operationId, "interrupted", { turnId });
      }
      return { blocked: false, terminated: false };
    } catch (error) {
      const reason = failureReason(error);
      if (!hostCallStarted && error instanceof StructuredDispatchDeferredError) return deferControl(reason);
      if (recovering) {
        await this.transitionUnlessSettled(effect.operationId, "uncertain", { reason: unverified }, { fromStatuses: ["delivering"] });
        return { blocked: false, terminated: false };
      }
      if (error instanceof StructuredSendRefusedError || error instanceof StructuredDispatchDeferredError) {
        await this.transitionUnlessSettled(effect.operationId, "failed", { reason });
        return { blocked: false, terminated: false };
      }
      if (effect.kind === "answer" && error instanceof StructuredAnswerError) {
        await this.transitionUnlessSettled(effect.operationId, error.outcome === "uncertain" ? "uncertain" : "failed", { reason });
        return { blocked: false, terminated: false };
      }
      /* The control was issued and threw. `queued` here says it never reached
         the engine and hands it to a later pass to issue AGAIN, which is only
         honest where the host is read to be gone — a departed host answered
         nothing and kept nothing. An unreadable state is not that proof, and
         converting it into one let an answer or an interrupt be delivered a
         second time to a host that was alive the whole time. It settles like
         any other control this host refused instead. */
      const afterFailure = await this.readHealth(host);
      if (afterFailure.readable
        && (afterFailure.value.status === "dead" || afterFailure.value.status === "unhosted")) {
        await this.transitionUnlessSettled(effect.operationId, "queued", { reason });
        return { blocked: true, terminated: false };
      }
      await this.transitionUnlessSettled(effect.operationId, "failed", { reason });
      return { blocked: false, terminated: false };
    }
  }
}

function confirmationDetails(evidence: boolean | ConfirmedSendEvidence | null): { turnId?: string } {
  return evidence && typeof evidence === "object" && evidence.turnId ? { turnId: evidence.turnId } : {};
}

/** Why a message waits for the running turn to end, in the words its receipt
    carries. Stable per turn and reason, so a repeated pass rewrites nothing. */
function awaitingTurnDetail(effect: DeliveryEffect, host: EngineHost, health: HostControlFacts,
  route: { seatInbox: boolean; relay: boolean }): string {
  const turn = health.turnId ? `running turn ${health.turnId}` : "the running turn";
  const why = health.status === "attention" ? "that turn awaits an answer"
    : effect.kind === "send" && effect.turnId === null ? "the sender asked for the next turn"
    : route.seatInbox ? "a seat takes its inbox together when its turn ends"
    : route.relay ? "a relayed message keeps its hold until the turn ends"
    : host.acceptsInputDuringTurn !== true ? "this engine host reads no input during a turn"
    : effect.kind === "send" && effect.policy === "queue" ? "it was queued for the next turn"
    : effect.kind === "send" && effect.policy === "interrupt-active" && effect.origin?.kind !== "operator"
      ? "only an operator's message joins a running turn without interrupting it"
    : "it starts the next turn";
  /* A send this host would read at its next tool boundary, had it the
     capability, also names what keeps the host from it: a stage can stay in
     one turn for hours, and its sender reads this on the receipt. Waits the
     route itself explains (an answer, an explicit next turn, a relay hold) keep
     their own reason alone. A seat inbox waits only while the host has no such
     capability, so its receipt names the cause too. */
  const hostHold = health.status !== "attention" && !route.relay
    && effect.kind === "send" && effect.turnId !== null && effect.policy !== "context-or-queue" && !effect.onlyIfIdle
    && host.sendWaitsForRunningTurn === true && typeof host.midTurnInputUnavailable === "string" && host.midTurnInputUnavailable
    ? `; ${host.midTurnInputUnavailable}` : "";
  return `waits for ${turn} to end: ${why}${hostHold}; an interrupt ends the turn sooner`;
}
