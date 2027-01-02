import { finishRelayPredecessor, LEGATUS_ACCESS_CHANGED, legatusDispatchAllowed, refuseTickLegatusAgenda } from "@/lib/monitor/legatusRelay";
import { checkpointControlFacts, hostControlFactsFromHealth } from "@/lib/agentState/control";
import { controlProjectionForEntry } from "@/lib/agentState/controlStore";
import { viewerMcpOwnerForEntry, type SeatTickConversation } from "@/lib/agent/registry";
import { boardFor } from "@/lib/board/store";
import { readOrchestratorSeatFileOrNull } from "@/lib/orchestrator/seats";
import { assertProjectStartLaunch, assertProjectStartSend } from "@/lib/projects/startAuthority";
import { cancelSendFailureNotice, initializeSendFailureNotices, recordSendFailureNotice, sendFailureWarningSuppressed, sweepSendFailureNotices } from "./sendFailureNotice";
import { recordedAgentScope, recordedScopeProcess, sameAgentScope } from "./agentScope";
import { withHostStopOrigin } from "./hostExit";
import { checkoutMergerCutForOperation, currentCheckoutMerger } from "./checkoutMergerRecovery";
import { prepareSeatQuotaDispatch } from "@/lib/monitor/seatQuotaRecovery";
import { performanceSpans } from "@/lib/performanceSpans";
import { startupHostSnapshot, startupStructuredHostKeys } from "./startupSnapshot";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { runtimeJournalPath } from "./deploymentLedger";
import { verifiedBackgroundWork, type VerifiedBackgroundWorkCache, BACKGROUND_TASK_WAIT_CEILING_MS } from "@/lib/pipelines/backgroundTasks";
import { AgentTranscriptCache } from "@/lib/agentState/transcript";
import { registryRowsMatching, registryStartupSelectionUnchanged } from "@/lib/agent/sqliteRegistryStore";
import { seatRecipientVerdict, seatRecipientVerdictAsync, setSeatChannelNativeWithdrawal } from "@/lib/orchestrator/seatChannel";
import { conversationIdsResolvingTo, readOnlyConversationLookupFromSnapshot } from "@/lib/agent/registry";
import { detachCodexHostForViewerRestart, flushStructuredHostPersistence, matchesStructuredHostCustody, structuredHostCustody, type AdoptedHostCustody } from "./registry";
import { spawnDiagnosticErrorForRegistry } from "@/lib/agent/spawnDiagnostics";
import { accountCreditGuardBlock } from "@/lib/accounts/creditPolicy";
import { turboCreditExemptFor } from "@/lib/accounts/turboCreditExemption";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { urgentSeatRecipient } from "./agentMessageAuthor";
import { assertPipelineTurnAllowed, enforceAccountCreditGuard, pipelineRequiresReaderUpgrade } from "./accountCreditGuard";
import { assertProactiveTaskExecution, proactiveConversationContext, proactiveConversationTaskIds, proactiveTasksRequireDispatchGuard, ProactiveExecutionFenced } from "@/lib/tasks/proactiveExecution";
import { hasRuntimeSwitchKill } from "@/lib/pipelines/runtimeSwitch";
import { runtimeSwitchRetirementReason } from "@/lib/pipelines/runtimeSwitchFence";
import { isLegatusHandoffKey, LEGATUS_HANDOFF_REVOKED, ownerRelayOperationAuthorized, ownerRelaySpawnAuthorized } from "@/lib/externalRelay/ownerAuthority";
import { DEAD_STAGE_HOST_REASON, deadStageHostReason, StructuredStageHostGoneError } from "./structuredRecovery";
import { STAGE_ATTEMPT_SETTLED_PREFIX } from "./stageGitEnvironment";
import { findPipelineRecord } from "@/lib/pipelines/store";
import { pipelineRetirementReader, type RetirementTarget } from "@/lib/pipelines/retirementEvidence";
import { cancelRecordedHost } from "@/lib/recordedChecks/service";
import { recordedHostHeld } from "@/lib/recordedChecks/store";
import { withRecordedHostFence } from "@/lib/recordedChecks/hostFence";
import { wakeRecordedChecks } from "@/lib/recordedChecks/signal";
import { providerRecoveryAttempt, readProviderRecoveryTurnProof, stageLaunchMatches } from "@/lib/pipelines/hostRetirement";
import { handoffQueue } from "./handoffQueueStore";
import { blockingHostActivityFlags } from "./hostActivityFlags";
import { runtimeIdleKillMatches } from "./contracts";
import { settleNativeQueueEntry } from "./nativeQueueSettlement";
import { conversationActorRunning, recordObservedWait, recordWait, restoreMissingRecordsThrough } from "./recordWait";

/** How many times a failed switch's hold is asked for before it is given up
    and logged; each attempt waits up to the registry's lock deadline. */
const SWITCH_HOLD_WRITE_ATTEMPTS = 6;
import { NativeQueueExecutor, withdrawNativeSeatMessage } from "./nativeQueueExecutor";
import { RetryBackoff } from "./retryBackoff";
import crypto from "node:crypto";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { readStableTailRecords, type StableTailRead } from "@/lib/scanner/activity";
import { activeRestartGate } from "@/lib/selfUpdate/restartGate";
import { activeDrain } from "@/lib/selfUpdate/drain";

import { ACCOUNT_MIGRATION_PASS_INTERVAL_MS, HELD_DELIVERY_DRAIN_ABSENT, requestAccountMigrationTick } from "@/lib/accounts/migration/controllerSignal";
import type { HeldDelivery, ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { actingOperation } from "@/lib/deliveryActuation";
import { agentRegistry, MISSING_DELIVERY_TRANSCRIPT, terminalDeliveryPage, REGISTRY_WRITER_BUSY, RegistryWriterBusyError, resolveConversationAlias, type AgentRegistry, type AgentRegistryEntry, type ProcessIdentity, type RegistryFile, type StructuredTerminationCapture } from "@/lib/agent/registry";
import { registryConversationsForEntryKey } from "@/lib/agent/sqliteRegistryStore";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { forEachStartupBatch } from "./startupWork";
import { hostlessConversations, hostlessConversationEvidence } from "./hostlessRegistryEvidence";
import { BRANCH_SHARED_HOST_ERROR, branchSharesRootHost } from "@/lib/conversation/branchControl";
import { captureProcessIdentity, processIdentityStatus, sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { canonicalOrchestratorProject, isCurrentOrchestratorSeat, readOrchestratorSeatRetirementEvidenceOrNull, type OrchestratorSeat } from "@/lib/orchestrator/seats";

import { isRuntimeHostTransportFailure, readRuntimeSession, runtimeHostClient, RuntimeHostUnavailableError, type RuntimeHostClient } from "./client";
import { runtimeHostKindForEngine, runtimeSettingsCapability, runtimeSteerCapability, type RuntimeEventInput, type RuntimeOperationReceipt, type RuntimeSession } from "./contracts";
import { DELIVERY_NEVER_HANDED_OVER } from "./unverifiedDeliveryReasons";
import { MissingDeliveryTranscript, readConfirmedSendEvidence, type ConfirmationPage } from "./confirmedSend";
import { readEvidence } from "./evidence";
import { hostFinished } from "./hostEventWindow";
import { normalizeViewerMcpObservation, type ViewerMcpObservation, StructuredDispatchDeferredError, StructuredSendRefusedError, type EngineHost, type HostState } from "./engineHost";
import { StructuredDeliveryQueue, TEAMMATE_EDIT_HELD, TELEGRAM_HELD_FOR_OWNER, type StructuredDeliveryQueueTiming } from "./structuredDeliveryQueue";
import type { MessageOrigin } from "./messageOrigin";
import { isTeammateInput, recordTurnInput, teammateInputHeldFromNativeQueue, telegramWithheld } from "./telegramAuthority";
import { deliveryProgressStore, type DeliveryProgressSink, type DeliveryProgressStore } from "./deliveryProgress";
import { cancelDeliveryWakeForKick, DeliveryHostPage, DeliveryWake } from "./deliveryWake";
import { DeliveryEffectPages } from "./deliveryEffectPages";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { withoutOperationLease } from "@/lib/operationLease";
import { applyStructuredReconfigure, type StructuredReconfigureDependencies } from "./structuredReconfigure";
import { coalesceReadyEngineDeltas, createEngineHostLedgerProjection, projectEngineHostEvent } from "./engineHostEvents";
import { observeCodexSubagentEvent } from "./codexSubagentDetection";
import { PermissionRequestGuard } from "./permissionGuard";
import type { RuntimeEvent } from "./engineHost";
import { permissionDenialRecorder, resolvePermissionAttendance } from "./permissionDenials";
import { backgroundWorkAwaitedAtCut, engineRecordSince, hostTurnReading, readTranscriptCutEvidence, transcriptCutEvidenceFromRecords } from "./liveness";
import { FileRuntimeEventStore, hostTurnRecordIdentity, readHostTurnRecord } from "./eventStore";
import { restartCutEvidenceHolds } from "./restartCutHold";
import {
  interruptionObligationDirectory,
  InterruptionJournalBusyError,
  interruptionStageOf,
  withInterruptionObligationAdmission,
  type InterruptionObligation, type InterruptionObligationStore,
} from "./interruptionObligations";
import { stopConversationReleasedScopes, structuredHostKillRefFromRegistry, terminateStructuredHostTree } from "./structuredHostControl";
import { publishFilesRevision } from "./filesRevision";
import { setStructuredDeliveryKick } from "./structuredDeliverySignal";
import { confirmJournalDelivery, deliveryRouteOf, fencePendingSends, journalVerdict, mirrorSettledReceiptsAsync, SEND_DISCARDED_REASON, sendIsSettled, sendReceiptFor, settleDueSends, settleEchoedSend } from "./sendSettlement";
import { runtimeImageCapability } from "./runtimeImageStore";
import { noteVoiceWorkBoundary, realtimeBoundConversationIds } from "./voiceViewBinding";
import { STRUCTURED_IMAGE_CAPABILITY } from "./structuredContent";
import { NATIVE_INJECT_CAPABILITY, NATIVE_QUEUE_CAPABILITY, NATIVE_TURN_PROFILE_CAPABILITY } from "./codexCapabilityFlags";
import {
  markStructuredDeliveryControllerReady,
  markStructuredDeliveryControllerUnavailable,
  type StructuredHostStartupPhase,
} from "./startupStatus";

type ObservableEngineHost = EngineHost & { onStateChange(listener: (state: HostState) => void): () => void };
type IdentityBoundEngineHost = ObservableEngineHost & {
  releaseIfOwned?(expected: Readonly<ProcessIdentity>, authorizeAsync?: () => Promise<{ status: 403 | 409 | 500; error: string } | null>): Promise<boolean>;
  detachAfterStartupCustodyLoss?(): void;
};
type StructuredConversationRecovery = typeof import("./structuredRecovery")["recoverDeadStructuredConversation"];
export interface StructuredDeliveryHost {
  key: SessionKey;
  host: ObservableEngineHost;
  /** The writer epoch of the entry this host was registered under, read once
      at registration and carried through a controller swap. A host publishes
      only while its entry is still at that epoch, so a registration that
      outlives its claim never publishes under a successor's fence. */
  writerEpoch?: number | null;
  mcpOwner?: SeatTickConversation["viewerMcpOwner"];
  custody?: AdoptedHostCustody | null;
}

interface HostAttachment {
  unsubscribe: () => void;
  stopEvents: () => Promise<void>;
}

type PreparedStartupPublication = {
  work?: ReadonlySet<string>;
  deferUnselected?: boolean;
  registry: AgentRegistry;
  snapshot: RegistryFile;
  ownsHost?: (item: StructuredDeliveryHost) => boolean;
};

type RegisterStructuredDeliveryHost = (
  item: StructuredDeliveryHost,
  ownsOperation?: () => Promise<boolean>,
  ownsStartupHost?: () => boolean,
  stagedLaunchId?: string,
) => Promise<() => Promise<void>>;

/* One lifecycle per host (#1191). The seat a delivery resolves the host from
   and the registration that owns its state subscription, event pump and
   projection are the same record. A host carried over from the predecessor
   takes its seat with `attachment` still null: resolvable from the instant the
   successor goes live, and filled in by the registration that follows. Giving
   the seat up sets `cancelled`, which that registration can no longer commit
   past — so a host released or terminated mid-registration stays gone. */
interface HostRegistration extends StructuredDeliveryHost {
  attachment: HostAttachment | null;
  stopWatchingReap?: () => void;
  cancelled: boolean;
}

const DELIVERY_DRAIN_COALESCE_MS = 25;
/** Echo settlements one controller runs at once; an echo past the bound is
    settled by the next receipt read instead. */
const ECHO_SETTLEMENT_CAPACITY = 64;
const DELIVERY_DRAIN_MAX_BACKOFF_MS = 1_000;
/** How often the delivery watchdog looks for stalls, overdue wakes and lanes
    to reconcile. */
const DELIVERY_WATCHDOG_MS = 1_000;
const GUARD_RETRY_LOG_INTERVAL_MS = 60_000;
/** A send whose recipient's startup proof stays refused this long settles
    `failed` with {@link STARTUP_RECIPIENT_UNAVAILABLE}: never handed to the
    engine, so a resend is safe and a seat tick can raise a fresh wake. */
export const STARTUP_RECIPIENT_REFUSAL_BOUND_MS = 5 * 60_000;
/** A refused startup proof is renewed against the current state this long
    after the refusal, and then at most this often, while the startup pass
    that issued it has not moved on. */
export const STARTUP_RECIPIENT_RENEW_INTERVAL_MS = 15_000;
/** Operations one conversation's refused proof keeps a refusal window for. */
const STARTUP_RECIPIENT_REFUSAL_CAPACITY = 256;
export const STARTUP_RECIPIENT_UNAVAILABLE =
  "recipient startup authority stayed unavailable; the message was not handed to the engine and is safe to resend";
/** How often accepted sends past their settlement deadline are ended with no
    reader asking (incident 2026-10-06). */
const DELIVERY_SETTLEMENT_SWEEP_MS = 15_000;
const TERMINAL_RECONCILIATION_PAGE_SIZE = 16;
/** One socket frame's worth of acknowledgements (#1612). */
const TERMINAL_ACKNOWLEDGEMENT_BATCH_SIZE = 128;
const TERMINAL_RECONCILIATION_SETTLEMENT_BATCH_SIZE = 256;

/* Next standalone can evaluate instrumentation and route handlers in separate
   bundle realms inside one Node process. Realm-local globals cannot carry the
   controller registration between those bundles. The injected `process`
   object is shared by the realms, so it owns the process-scoped controller. */
interface ControllerState {
  activeQueue: StructuredDeliveryQueue | null;
  activeRegistry: AgentRegistry | null;
  activeHosts: Map<string, EngineHost> | null;
  /** Per registry file, then per session key. */
  publishChains?: Map<string, Map<string, Promise<void>>>;
  eventJournal?: { client: RuntimeHostClient };
  heapCounts?: (() => { registrations: number; attachments: number; pendingPublishChains: number }) | null;
  readMcpObservation?: ((conversationId: string) => ViewerMcpObservation | undefined) | null;
  registerActiveHost: RegisterStructuredDeliveryHost | null;
  /* The hosts this generation currently serves, as re-registrable items. A
     successor takes them over at the swap, so a rebind never leaves a
     conversation without a resolvable host (#1191). */
  activeRegistrations: (() => readonly StructuredDeliveryHost[]) | null;
  activeRegistration?: ((key: SessionKey) => StructuredDeliveryHost | undefined) | null;
  republishActiveHost: ((key: SessionKey) => Promise<boolean>) | null;
  releaseActiveHost: ((key: SessionKey) => Promise<boolean>) | null;
  terminateActiveHost: ((key: SessionKey, expected?: Readonly<ProcessIdentity>, authorizeAsync?: () => Promise<{ status: 403 | 409 | 500; error: string } | null>, onAccepted?: () => void) => Promise<boolean>) | null;
  detachRetiredActiveHost: ((key: SessionKey) => Promise<boolean>) | null;
  /* Optional: a controller published by a bundle realm built before #2515
     shares this object and has no such hook. */
  settleHostlessSessions?: ((conversationId?: string, idleLaunchId?: string) => Promise<number>) | null;
  updateStartupDeferral?: ((conversationId: string, deferred: boolean) => void) | null;
  history?: DeliveryHistory;
  reconcileOlderFailures?: ((assertActive: () => void) => Promise<void>) | null;
  allowStartupRecovery?: (() => void) | null;
  completeActive: ((adopted: readonly StructuredDeliveryHost[], progress?: (phase: StructuredHostStartupPhase) => void, assertActive?: () => void, deferredConversationIds?: ReadonlySet<string>, prepared?: PreparedStartupPublication) => Promise<void>) | null;
  stopActive: () => void;
  lastDrainError?: string | null;
  /* Distinguishes "this process hosts the controller and is between
     publications" from "this process never hosted one at all" (#1191). */
  everPublished?: boolean;
}
const controllerStore = process as typeof process & { __llvStructuredDeliveryController?: ControllerState };
const state: ControllerState = controllerStore.__llvStructuredDeliveryController ??= {
  activeQueue: null,
  activeRegistry: null,
  activeHosts: null,
  registerActiveHost: null,
  activeRegistrations: null,
  republishActiveHost: null,
  releaseActiveHost: null,
  terminateActiveHost: null,
  detachRetiredActiveHost: null,
  completeActive: null,
  stopActive: () => {},
  lastDrainError: null,
  everPublished: false,
};

/* Told about each host the controller has released, terminated or detached
   after its retirement. Shared like the controller state, across the bundle
   copies of this module in one process. */
const releasedHostListeners: Set<(host: EngineHost) => void> = (process as typeof process & {
  __llvStructuredHostReleaseListeners?: Set<(host: EngineHost) => void>;
}).__llvStructuredHostReleaseListeners ??= new Set();

/** Hear about every host whose lifecycle the controller ended, so a module
    that also held it can let it go. Returns the unsubscribe. */
export function onStructuredDeliveryHostReleased(listener: (host: EngineHost) => void): () => void {
  releasedHostListeners.add(listener);
  return () => { releasedHostListeners.delete(listener); };
}

function announceHostReleased(host: EngineHost): void {
  for (const listener of releasedHostListeners) {
    try { listener(host); } catch { /* A listener cannot keep a host's lifecycle from ending. */ }
  }
}

// All structured adapters replay current state to a new subscriber, including
// a reap at the last durable cursor when health() rejects. The replay can be
// synchronous, so only unsubscribe once the listener has been installed.
function watchReap(host: ObservableEngineHost, finished: () => void): () => void {
  let watching = true;
  const unsubscribe = host.onStateChange(state => {
    if (hostFinished(state)) queueMicrotask(() => {
      if (!watching) return;
      stop();
      finished();
    });
  });
  function stop() {
    if (!watching) return;
    watching = false;
    unsubscribe();
  }
  return stop;
}

async function releaseTakenHost(host: ObservableEngineHost, id: string, path: string): Promise<void> {
  try {
    await withHostStopOrigin({ path, operationId: id }, () => host.release());
  } catch (error) {
    // Delivery has already detached. Keep startup custody until confirmed
    // close, even if the release failed before sending its first signal.
    watchReap(host, () => announceHostReleased(host));
    throw error;
  }
  announceHostReleased(host);
}

const CONTROLLER_UNAVAILABLE_CODE = "structured-delivery-controller-unavailable";
/** Names this controller's kills in the host termination journal. */
const CONTROLLER_STOP_SOURCE = "controller-stop";

export class StructuredDeliveryControllerUnavailableError extends Error {
  readonly code = CONTROLLER_UNAVAILABLE_CODE;

  constructor() {
    super("structured delivery controller is unavailable");
    this.name = "StructuredDeliveryControllerUnavailableError";
  }
}

export function isStructuredDeliveryControllerUnavailable(error: unknown): boolean {
  return error instanceof StructuredDeliveryControllerUnavailableError
    || (typeof error === "object" && error !== null && "code" in error
      && error.code === CONTROLLER_UNAVAILABLE_CODE);
}

export function requireStructuredDeliveryControllerPublication(): NonNullable<ControllerState["registerActiveHost"]> {
  const publish = state.registerActiveHost;
  if (!publish) throw new StructuredDeliveryControllerUnavailableError();
  return publish;
}

/**
 * Whether THIS process can publish a structured host right now.
 *
 * `unbound` is the load-bearing case (#1191): a process that never bound the
 * queue — the account-migration inventory sidecar reconciles files, and
 * therefore ticks pipelines, in a child process — can never publish one, so a
 * caller there must hand the work to the process that owns the controller
 * instead of retrying into a failure that cannot resolve.
 */
export function structuredDeliveryPublicationState(): "ready" | "rebinding" | "unbound" {
  if (state.registerActiveHost) return "ready";
  return state.everPublished ? "rebinding" : "unbound";
}

/** Drops the current publication and stops the queue behind it. Only a bind
    with no replacement to install takes this path. */
function retireStructuredDeliveryPublication(): void {
  state.eventJournal = undefined;
  state.stopActive();
  state.stopActive = () => {};
  state.activeQueue = null;
  state.activeRegistry = null;
  state.activeHosts = null;
  state.heapCounts = null;
  state.readMcpObservation = null;
  state.registerActiveHost = null;
  state.activeRegistrations = null;
  state.activeRegistration = null;
  state.republishActiveHost = null;
  state.releaseActiveHost = null;
  state.terminateActiveHost = null;
  state.settleHostlessSessions = null;
  state.completeActive = null;
  state.updateStartupDeferral = null;
  state.allowStartupRecovery = null;
  setStructuredDeliveryKick(null);
  markStructuredDeliveryControllerUnavailable();
}

function entryForHost(registry: AgentRegistry, adopted: StructuredDeliveryHost): AgentRegistryEntry | null {
  return registry.hostEntry(adopted.key);
}

function conversationIdForEntry(registry: AgentRegistry, entry: AgentRegistryEntry): string | null {
  return registry.conversationForPath(entry.artifactPath)?.id ?? null;
}

/** Migration phases that still have work left for an executor to do. Mirrors
    the coordinator's own in-flight set; a terminal phase wakes nothing. */
const IN_FLIGHT_MIGRATION_PHASES = new Set(["waiting-turn", "requested", "preparing", "successor-starting", "verifying"]);

function pendingAccountSwitch(registry: AgentRegistry, conversationId: string): boolean {
  if (!conversationId.startsWith("conversation_")) return false;
  const phase = registry.conversation(conversationId as `conversation_${string}`)?.migration?.phase;
  return phase !== undefined && IN_FLIGHT_MIGRATION_PHASES.has(phase);
}

function controllerDiagnosticError(...args: unknown[]): void {
  spawnDiagnosticErrorForRegistry(state.activeRegistry, ...args);
}

function deliveryStateKey(state: HostState): string {
  return JSON.stringify([state.status, state.activeTurnRef, state.nativeQueueRevision]);
}

function hostProjectionKey(state: HostState): string {
  return JSON.stringify([state.status, state.activeTurnRef, state.pendingAttention, state.activeFlags, state.diagnostics]);
}

export async function publishStructuredHostProjection(
  client: RuntimeHostClient,
  event: RuntimeEventInput,
  invalidateFiles = true,
): Promise<void> {
  await client.append(event);
  if (invalidateFiles) await publishFilesRevision(client);
}

const stagedFilesInvalidations = new WeakMap<RuntimeHostClient, { pending: boolean }>();

function invalidateStagedHostFiles(client: RuntimeHostClient): void {
  const queued = stagedFilesInvalidations.get(client);
  if (queued) {
    queued.pending = true;
    return;
  }
  const batch = { pending: false };
  stagedFilesInvalidations.set(client, batch);
  withoutOperationLease(() => {
    void publishFilesRevision(client).catch(() => {
      controllerDiagnosticError("[structured delivery] staged host file invalidation failed");
    }).finally(() => {
      stagedFilesInvalidations.delete(client);
      if (batch.pending) invalidateStagedHostFiles(client);
    });
  });
}

function hostResolver(
  registry: AgentRegistry,
  hosts: ReadonlyMap<string, EngineHost>,
): (conversationId: string) => EngineHost | null {
  return (conversationId) => {
    const conversation = registry.conversation(conversationId as `conversation_${string}`);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation) return null;
    return hosts.get(sessionKeyId({ engine: conversation.engine, sessionId: generation.id })) ?? null;
  };
}

/**
 * The writer claim that owns a conversation's structured host right now
 * (#1131).
 *
 * The registry already records exactly one owner per host — the claim a writer
 * must still hold for its engine writes to be accepted — so "may this executor
 * still write to that host" is a fact the durable record already answers, and
 * the delivery queue reads it here rather than growing an ownership model of
 * its own. A conversation with no claimed structured host answers null: nothing
 * to compare against, which the queue reads as evidence of neither a live owner
 * nor a departed one, and a read that throws says exactly as much.
 */
function structuredHostClaim(
  registry: AgentRegistry,
): (conversationId: string) => string | null {
  return (conversationId) => {
    const conversation = registry.conversation(conversationId as `conversation_${string}`);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation) return null;
    const entry = registry.hostEntry({ engine: conversation.engine, sessionId: generation.id });
    if (!entry?.claimOwner || !entry.structuredHost) return null;
    return `${entry.claimOwner}:${entry.structuredHost.writerClaimEpoch}`;
  };
}

async function yieldControllerTurn(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

interface TerminalDeliveryOutcome {
  conversationId: `conversation_${string}`;
  operationId: string;
  state: "delivered" | "failed";
  error: string | null;
  primaryFailure?: RuntimeOperationReceipt["primaryFailure"];
  disposition: NonNullable<Parameters<AgentRegistry["recordDeliveryOutcomeForOperation"]>[4]>;
  /** The durable operation the journal answered for — the retry leaf, where a
      retry created one. Its retention is what the acknowledgement releases. */
  receiptOperationId: string;
  /** How a delivered send reached a running turn, when the journal recorded it. */
  route: ReturnType<typeof deliveryRouteOf>;
}

/**
 * The one reading of a runtime receipt as a durable delivery outcome.
 *
 * Every repair here goes through it — the startup sweep and the drain-time
 * repair of a lost acknowledgement — so "what does this receipt settle, and
 * against which reservation" has one answer rather than two that can drift.
 * It proves nothing on its own: an open status, an absent receipt, a receipt
 * naming a different conversation all return null, and the caller leaves the
 * record exactly as it found it.
 */
function terminalDeliveryOutcome(
  registry: AgentRegistry,
  result: { operationId: string; receipt: Pick<RuntimeOperationReceipt, "delivery" | "interruptedTurnId" | "primaryFailure"> & { status: RuntimeOperationReceipt["status"]; reason?: string | null; conversationId: string; presentationOperationId?: string } },
  /** The reservation this receipt is being read for. `conversationId` is the
      target it must agree with, and null where the caller came from the receipt
      rather than from a reservation — there the registry's own (conversation,
      operation) keying is what refuses a row under another target. */
  expected: { conversationId: `conversation_${string}` | null; operationId: string },
): TerminalDeliveryOutcome | null {
  /* The same classifier the receipt query reads the journal through: what a
     status PROVES about a send is one question with one answer, and
     `uncertain` — the send was handed to the engine and never answered for —
     is the one whose disposition stops a later receipt from calling a resend
     safe (#1131). */
  const verdict = journalVerdict(result.receipt.status, result.receipt.reason, result.receipt.primaryFailure);
  if (!verdict) return null;
  const receiptConversationId = result.receipt.conversationId;
  if (!receiptConversationId.startsWith("conversation_")) return null;
  const conversationId = receiptConversationId as `conversation_${string}`;
  if (expected.conversationId
    && registry.canonicalConversationId(conversationId) !== registry.canonicalConversationId(expected.conversationId)) {
    controllerDiagnosticError("[structured delivery] terminal receipt conversation mismatch", {
      operationId: expected.operationId,
      deliveryConversationId: expected.conversationId,
      receiptConversationId,
    });
    return null;
  }
  return {
    conversationId,
    /* The identity the reservation was made under, never the retry leaf the
       journal answered from: the delivery record is keyed on what the operator
       submitted. */
    operationId: result.receipt.presentationOperationId ?? expected.operationId,
    state: verdict.state,
    /* The journal's own words where it has them, and the settlement's
       where the status IS the reason. */
    error: verdict.disposition === "unverified" ? verdict.reason : result.receipt.reason ?? null,
    disposition: verdict.disposition,
    ...(verdict.primaryFailure ? { primaryFailure: verdict.primaryFailure } : {}),
    receiptOperationId: result.operationId,
    route: verdict.state === "delivered" ? deliveryRouteOf(result.receipt) : null,
  };
}

/**
 * Releases the journal's retention of receipts whose outcome now lives in the
 * durable delivery record (#1612).
 *
 * Failure is the safe direction and is therefore swallowed: the receipt stays
 * retained, which costs one row and repairs itself at the cap, whereas a throw
 * here would abort a drain over evidence that has already been consumed. A
 * runtime host from before this method answers "unsupported", which is the same
 * no-op — the retention it never took needs no release.
 */
async function acknowledgeTerminalProjection(
  client: RuntimeHostClient,
  operationIds: readonly string[],
  authorize?: () => void,
): Promise<void> {
  if (operationIds.length === 0 || typeof client.acknowledgeTerminalProjection !== "function") return;
  try {
    for (let offset = 0; offset < operationIds.length; offset += TERMINAL_ACKNOWLEDGEMENT_BATCH_SIZE) {
      await client.acknowledgeTerminalProjection(operationIds.slice(offset, offset + TERMINAL_ACKNOWLEDGEMENT_BATCH_SIZE), authorize);
    }
  } catch (error) {
    controllerDiagnosticError("[structured delivery] terminal projection acknowledgement failed", {
      operationIds: operationIds.length,
      error,
    });
  }
}

/**
 * Carries the outcome of ONE operation whose transition acknowledgement was
 * lost into its durable delivery record (#1612).
 *
 * It re-reads the journal rather than trusting the transition the caller
 * believed it wrote: the whole failure is that the caller does not know what
 * landed. An unreadable status, a receipt that is not terminal, a receipt that
 * names another conversation, and a reservation the registry no longer has all
 * leave the record alone — and only the first of those is a reason to ask for
 * another pass, because the others are answers rather than outages.
 *
 * Returns whether the fate was established, which is a different question from
 * whether a reservation moved: an operation with no reservation left to settle
 * is established and acknowledged, because nothing will ever project it.
 */
async function projectLostTerminalAcknowledgement(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  operationId: string,
): Promise<boolean> {
  let result: Awaited<ReturnType<RuntimeHostClient["operationStatus"]>>;
  try {
    result = await client.operationStatus(operationId, { currentRetryLeaf: true });
  } catch (error) {
    controllerDiagnosticError("[structured delivery] lost terminal acknowledgement could not be read", { operationId, error });
    return false;
  }
  if (!result) {
    /* The receipt is gone. Under this repair's own retention it cannot be gone
       while a projection is owed, so this is a receipt that was already
       projected, or one released past the retention cap. Absence proves
       nothing about execution and settles nothing (#1612). */
    return true;
  }
  const outcome = terminalDeliveryOutcome(registry, result, { conversationId: null, operationId });
  if (!outcome) return true;
  try {
    /* Still owed when the write lock stayed held; the next pass asks again. */
    if (!await registry.recordDeliveryOutcomeForOperationOffLoop(
      outcome.conversationId,
      outcome.operationId,
      outcome.state,
      outcome.error,
      outcome.disposition,
      outcome.route,
      outcome.primaryFailure,
    )) return false;
  } catch (error) {
    controllerDiagnosticError("[structured delivery] lost terminal acknowledgement could not be projected", {
      operationId,
      error,
    });
    return false;
  }
  await acknowledgeTerminalProjection(client, [outcome.receiptOperationId]);
  return true;
}

type TerminalCandidate = ReturnType<typeof terminalDeliveryPage>[number];
interface DeliveryHistory {
  pending: Map<string, TerminalCandidate>;
  ready?: () => void;
  scanned?: boolean;
}

async function reconcileTerminalDeliveries(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  isCurrent: () => boolean,
  assertActive: () => void,
  history: DeliveryHistory,
  cutoff?: number,
): Promise<void> {
  const authorize = () => {
    assertActive();
    if (!isCurrent()) throw new StructuredDeliveryControllerUnavailableError();
  };
  authorize();
  const deferred = cutoff === undefined ? history.pending.values() : undefined;
  const fallback = typeof registry.terminalDeliveryCandidates === "function" ? undefined
    : await registry.prepareReadOnlySnapshot(AbortSignal.timeout(30_000));
  const retry = new Set<string>();
  const pendingOutcomes: Parameters<AgentRegistry["recordDeliveryOutcomesForOperations"]>[0][number][] = [];
  const pendingAcknowledgements: string[] = [];
  const flushOutcomes = async () => {
    if (pendingOutcomes.length === 0) return;
    const outcomes = pendingOutcomes.splice(0);
    const acknowledgements = pendingAcknowledgements.splice(0);
    /* Off the loop (rule c). Refused, the outcomes stay owed: nothing is
       acknowledged to the journal, whose retention keeps them, and the drain
       and the sweep project them. */
    const written = await registry.deliveryWrite({ label: "delivery.startup-settle", operationId: outcomes[0]?.operationId ?? null },
      () => {
        assertActive();
        // The writer accepts a compacted legacy failure with no recorded
        // disposition only when its original reservation is still proven.
        if (isCurrent()) return registry.recordDeliveryOutcomesForOperations(outcomes, deferred
          ? (file, _id, operationId, held) => {
            const expected = history.pending.get(operationId);
            return expected ? (held?.id ?? file.deliveryOperationOwners[operationId]?.deliveryId) === expected.id : !!held;
          }
          : undefined);
      });
    if (!written.acquired) {
      for (const outcome of outcomes) retry.add(outcome.operationId);
      return;
    }
    if (!isCurrent()) return;
    assertActive();
    /* Only after the settlement is durable: the journal's retention is what
       stands in for it until then (#1612). */
    await acknowledgeTerminalProjection(client, acknowledgements, authorize);
  };
  // Release the stable reader before any evidence I/O or settlement.
  const recent: TerminalCandidate[] = [];
  if (!deferred) {
    const visit = async (rows: TerminalCandidate[]) => {
      authorize();
      for (const row of rows) {
        // Keep the full page for its cursor, even when every row is closed.
        if (row.transcriptMissing) continue;
        if (row.state === "failed" && Date.parse(row.settledAt ?? "") < cutoff!) {
          if (!history.scanned) history.pending.set(row.operationId, row);
        } else recent.push(row);
      }
      await yieldControllerTurn();
      authorize();
    };
    if (fallback) {
      let after = "";
      for (;;) {
        const rows = terminalDeliveryPage(fallback, after, TERMINAL_RECONCILIATION_PAGE_SIZE);
        if (!rows.length) break;
        after = rows.at(-1)!.id;
        await visit(rows);
      }
    } else await registry.selectTerminalDeliveries(visit, TERMINAL_RECONCILIATION_PAGE_SIZE);
  }
  const candidates = deferred ?? recent.values();
  while (isCurrent()) {
    assertActive();
    const page: TerminalCandidate[] = [];
    while (page.length < TERMINAL_RECONCILIATION_PAGE_SIZE) {
      const next = candidates.next();
      if (next.done) break;
      page.push(next.value);
    }
    if (!page.length) break;
    const evidencePage: ConfirmationPage = { assertActive: authorize, transcripts: new Map() };
    const outcomes = (await Promise.all(page.map(async (delivery) => {
      const { operationId } = delivery;
      try {
        const snapshot = typeof registry.deliverySnapshotForOperation === "function"
          ? registry.deliverySnapshotForOperation(operationId, { recipientEvidence: true }) : fallback!;
        const owner = snapshot.deliveryOperationOwners[operationId];
        const held = snapshot.heldDeliveries[delivery.id];
        if (owner?.terminalReason === MISSING_DELIVERY_TRANSCRIPT) return null;
        if (deferred && (owner?.deliveryId !== delivery.id || owner.terminalState === "delivered"
          || (held && held.state !== "failed" && held.state !== "delivery-uncertain"))) return null;
        let evidence;
        let missing: MissingDeliveryTranscript | undefined;
        try {
          evidence = held?.error !== SEND_DISCARDED_REASON
            ? await readConfirmedSendEvidence(snapshot, operationId, true, evidencePage) : null;
        } catch (error) {
          if (!(error instanceof MissingDeliveryTranscript) || error.owner.deliveryId !== delivery.id) throw error;
          // A legacy owner may encode proven non-execution in its reason
          // alone. Preserve the same retry contract the caller sees.
          if (!sendReceiptFor(snapshot, operationId)?.duplicateRisk) return null;
          missing = error;
          // Wait out writer contention before taking fresh observations.
          // Neither the journal RPC nor filesystem I/O may hold the writer.
          authorize();
          const admitted = await registry.deliveryWrite({ label: "delivery.missing-transcript", operationId }, authorize);
          if (!admitted.acquired) {
            retry.add(operationId);
            return null;
          }
          authorize();
        }
        if (!isCurrent()) return null;
        if (evidence) {
          authorize();
          const confirmed = await confirmJournalDelivery(client, operationId, evidence,
            { authorizeBeforeWrite: authorize }, () => retry.add(operationId));
          if (!confirmed) return null;
          return {
            conversationId: delivery.conversationId,
            operationId,
            state: confirmed.verdict.state,
            error: confirmed.verdict.reason,
            disposition: confirmed.verdict.disposition,
            ...(confirmed.verdict.primaryFailure ? { primaryFailure: confirmed.verdict.primaryFailure } : {}),
            receiptOperationId: confirmed.operationId,
            route: confirmed.route,
          };
        }
        const result = await client.operationStatus(operationId, { currentRetryLeaf: true });
        const outcome = result && terminalDeliveryOutcome(registry, result, {
          conversationId: delivery.conversationId,
          operationId,
        });
        if (outcome && (delivery.state !== "failed" || outcome.state === "delivered"
          || outcome.error === SEND_DISCARDED_REASON || outcome.error === DELIVERY_NEVER_HANDED_OVER)) return outcome;
        if (!missing) return null;
        // An open or mismatched journal receipt cannot settle this attempt.
        // A successful lookup with no retained receipt supplies no proof.
        if ((result && !outcome) || !await missing.stillMissing(authorize)) {
          retry.add(operationId);
          return null;
        }
        authorize();
        // Another wait would invalidate the absence check. A competing
        // writer or changed paths give the next pass a fresh evidence page.
        const { owner: prior, paths } = missing;
        const closed = registry.deliveryWriteNow({ label: "delivery.missing-transcript", operationId }, () => {
          authorize();
          return registry.closeMissingDeliveryTranscript(prior, paths);
        });
        if (!closed.acquired || !closed.value) retry.add(operationId);
        return null;
      } catch (error) {
        retry.add(operationId);
        /* Scoped to this one delivery on purpose (#1131): a status that could
           not be read contributes no outcome, so the row keeps the state it
           has and a later pass asks again. Nothing is terminalized on it,
           and the other rows in the page are still reconciled. */
        controllerDiagnosticError("[structured delivery] terminal receipt reconciliation failed", {
          operationId,
          conversationId: delivery.conversationId,
          error,
        });
        return null;
      }
    }))).filter((outcome): outcome is NonNullable<typeof outcome> => outcome !== null);
    if (!isCurrent()) return;
    assertActive();
    pendingOutcomes.push(...outcomes.map(({ receiptOperationId, ...outcome }) => outcome));
    pendingAcknowledgements.push(...outcomes.map((outcome) => outcome.receiptOperationId));
    if (deferred || pendingOutcomes.length >= TERMINAL_RECONCILIATION_SETTLEMENT_BATCH_SIZE) await flushOutcomes();
    if (!isCurrent()) return;
    for (const row of page) {
      if (retry.has(row.operationId)) history.pending.set(row.operationId, row);
      else if (deferred) history.pending.delete(row.operationId);
    }
    await yieldControllerTurn();
  }
  if (isCurrent()) await flushOutcomes();
  if (isCurrent() && !deferred) history.scanned = true;
}

type RegistrySessionProjection = Pick<RuntimeSession,
  | "conversationId"
  | "sessionKey"
  | "hostKind"
  | "host"
  | "turn"
  | "provenance"
  | "accountId"
  | "parentConversationId"
  | "cwd"
  | "artifactPath"
  | "capabilities"
  | "activeTurnId"> & { writerClaim: null; producerKind: string; entryUpdatedAt: string | null };

/** The one runtime projection a conversation's current durable registry row
    supports while no live host publishes for it. */
export function registrySessionProjection(
  registry: AgentRegistry,
  conversationId: string,
): RegistrySessionProjection | null {
  if (!conversationId.startsWith("conversation_")) return null;
  const conversation = registry.conversation(conversationId as `conversation_${string}`);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return null;
  const sessionKey = { engine: conversation.engine, sessionId: generation.id } as const;
  const entry = startupHostSnapshot(registry, sessionKey).entries[sessionKeyId(sessionKey)] ?? null;
  const host = entry?.status === "dead" ? "dead" : "unhosted";
  const turn = entry?.status === "live" ? "running" : entry?.status === "idle" ? "idle" : "unknown";
  const structuredKind = entry?.structuredHost?.kind ?? null;
  const hostKind = structuredKind ?? "unhosted";
  const provenance = structuredKind ? "structured" : "derived";
  return {
    conversationId,
    sessionKey,
    hostKind,
    host,
    turn,
    provenance,
    accountId: entry?.accountId ?? generation.accountId,
    parentConversationId: generation.launchProfile.parentConversationId ?? null,
    cwd: entry?.cwd ?? generation.launchProfile.cwd,
    artifactPath: generation.path,
    capabilities: {
      ...(structuredKind ? runtimeSteerCapability(sessionKey.engine) : { steer: false }),
      structuredAttention: structuredKind !== null,
      /* This projection is derived from the registry with no live host behind
         it, so it has observed nothing about injection and says so (#1560). */
      inject: false,
      imageInput: runtimeImageCapability(sessionKey.engine, false),
      runtimeSettings: runtimeSettingsCapability(sessionKey.engine),
    },
    activeTurnId: null,
    /* A copy of the registry names no writer, so no writer's fence survives
       onto a row this copy relabels (docs/design/update-drain-liveness.md, R5). */
    writerClaim: null,
    producerKind: structuredKind ?? "structured-delivery-controller",
    entryUpdatedAt: entry?.updatedAt ?? null,
  };
}

/** A session row that says a host is working on a turn, or is about to. */
function sessionClaimsOpenTurn(session: Pick<RuntimeSession, "host" | "turn" | "activeTurnId">): boolean {
  return session.turn === "running" || session.turn === "interrupt_requested" || !!session.activeTurnId
    || session.host === "registering" || session.host === "recovering";
}

/** How often the controller looks for session rows left behind by ended hosts. */
export const HOSTLESS_SETTLE_INTERVAL_MS = 60_000;
/** Keyed session reads one sweep may make. A row ended since the last sweep is
    one read; the rows that were already stale when a Viewer starts are worked
    through newest first, this many a minute. What a sweep has left over goes
    to rows already read, longest ago first. */
const HOSTLESS_SETTLE_BATCH = 64;

/** The runtime host predates the coverage question, and its zero for an ACP
    engine can mean that the receipts expired. Its successor can answer. */
class ReplayCoverageUnansweredError extends Error {}

// Live delivery and cold replay must use the same privacy projection and
// producer keys. A turn's pending text commits before its end does, but the
// cursor can pass a delta whose own end is still held here.
function journalProjection(conversationId: string, key: string, engine: SessionKey["engine"]) {
  const project = createEngineHostLedgerProjection();
  return (event: RuntimeEvent) => {
    const ledgerEvent = project(event);
    const writes: RuntimeEventInput[] = [];
    if (event.kind === "turn-ended") {
      for (const [index, tail] of project.flushPendingEvents(event.turnId).entries()) {
        const projection = projectEngineHostEvent(conversationId, key, tail);
        if (projection) writes.push({ ...projection,
          producer: { kind: runtimeHostKindForEngine(engine), eventKey: `engine-host:${key}:${event.seq}:tail:${index}` },
        });
      }
    }
    const projected = projectEngineHostEvent(conversationId, key, ledgerEvent);
    if (projected) writes.push(projected);
    return writes;
  };
}

async function publishHostState(
  client: RuntimeHostClient,
  registry: AgentRegistry,
  adopted: StructuredDeliveryHost,
  state: HostState | null,
  projectionKey?: string,
  launch?: { id: string; ownsWriter: () => boolean },
): Promise<void> {
  const entry = entryForHost(registry, adopted);
  if (!entry) return;
  const conversationId = conversationIdForEntry(registry, entry);
  if (!conversationId) return;
  if (!state) return;
  /* A successor claimed this row after the host was registered: its writer
     publishes for the row now (docs/design/update-drain-liveness.md, R5). */
  if (typeof adopted.writerEpoch === "number" && entry.structuredHost
    && entry.structuredHost.writerClaimEpoch !== adopted.writerEpoch) return;
  /* #1629: the voice ledger's only authoritative retirement signal for a spoken
     turn no tool call ever claimed. This listener already fires on every change
     to the projected active turn, and it runs in the process that holds the
     ledger, so the running-to-idle transition is observed rather than guessed
     at from elapsed time. */
  const { turnId } = hostControlFactsFromHealth(state);
  noteVoiceWorkBoundary(conversationId, turnId);
  const host = state.status === "dead" ? "dead" : state.status === "unhosted" ? "unhosted" : "hosted";
  const turn = turnId ? "running" : "idle";
  /* A host with no active turn is the turn-end evidence a pending account
     switch has been promised (issue #1028), and for a pane-less structured
     session nothing else will ever produce it. The queue's own drain already
     re-fires the reconfigure that owns a card-requested switch on this same
     transition; this wakes the coordinator for the switches nobody owns — an
     engine drain, an active-account reseat — which otherwise wait on a 60s
     poll. */
  if (turn === "idle" && pendingAccountSwitch(registry, conversationId)) requestAccountMigrationTick();
  const producerKind = runtimeHostKindForEngine(adopted.key.engine);
  const producerKey = [
    "structured-host",
    sessionKeyId(adopted.key),
    entry.claimEpoch,
    state.eventCursor,
    state.status,
    turnId ?? "idle",
    state.pendingAttention.join(","),
    ...(projectionKey ? [projectionKey] : []),
  ].join(":");
  const launchPrefix = launch ? `structured-launch:${launch.id}:${producerKey}:` : null;
  const writerClaim = entry.claimOwner && entry.structuredHost ? `${entry.claimOwner}:${entry.structuredHost.writerClaimEpoch}` : null;
  const event: RuntimeEventInput = {
    scope: { type: "session", id: conversationId },
    kind: "session-status",
    producer: {
      kind: producerKind,
      eventKey: launchPrefix ? `${launchPrefix}1` : producerKey,
    },
    payload: {
      conversationId,
      sessionKey: adopted.key,
      hostKind: producerKind,
      host,
      turn,
      provenance: "structured",
      accountId: entry.accountId,
      writerClaim,
      parentConversationId: entry.launchProfile?.parentConversationId ?? null,
      cwd: entry.cwd,
      artifactPath: entry.artifactPath,
      capabilities: {
        ...runtimeSteerCapability(adopted.key.engine),
        nativeQueue: adopted.key.engine === "codex" && state.activeFlags.includes(NATIVE_QUEUE_CAPABILITY),
        /* #1560: OBSERVED, never inferred. The flag comes from the running
           executable's negotiated protocol, and a host that has not resolved it
           advertises nothing — so the composer offers no injection action and
           an admitted injection is refused, rather than either being delivered
           as a steer. */
        inject: adopted.key.engine === "codex" && state.activeFlags.includes(NATIVE_INJECT_CAPABILITY),
        structuredAttention: true,
        imageInput: runtimeImageCapability(
          adopted.key.engine,
          state.activeFlags.includes(STRUCTURED_IMAGE_CAPABILITY),
        ),
        runtimeSettings: runtimeSettingsCapability(adopted.key.engine, state.activeFlags.includes(NATIVE_TURN_PROFILE_CAPABILITY)),
      },
      activeTurnId: turnId,
      diagnostics: state.diagnostics,
    },
  };
  if (!launch || !launchPrefix) {
    await publishStructuredHostProjection(client, event);
    return;
  }
  const assertWriter = () => {
    if (!launch.ownsWriter()) throw new Error("staged launch writer changed before host projection");
  };
  assertWriter();
  if (!client.readSession || !client.appendSessionFenced) {
    throw new RuntimeHostUnavailableError("staged host projection session fence is unavailable", "HOST_BUSY");
  }
  let observedSession: RuntimeSession | null;
  try { observedSession = await client.readSession({ conversationId }); }
  catch (error) {
    if (!isRuntimeHostTransportFailure(error)) throw error;
    throw new RuntimeHostUnavailableError("staged host projection session read timed out", "HOST_BUSY");
  }
  assertWriter();
  event.expectedSessionRevision = observedSession?.revision ?? null;
  let appendNeedsReconciliation = false;
  try {
    assertWriter();
    await client.appendSessionFenced(event as RuntimeEventInput & { expectedSessionRevision: number | null });
  } catch (error) {
    const revisionFenceRefusal = error instanceof Error
      && error.message.includes("the session row changed after this event's writer read it");
    if ((!isRuntimeHostTransportFailure(error) && !revisionFenceRefusal)
      || !client.readSession || !writerClaim || !launch.ownsWriter()) throw error;
    appendNeedsReconciliation = true;
  }
  if (client.readSession && writerClaim) {
    /* The producer receipt proves this exact append. The session read proves
       that the projection still belongs to the same writer, including when
       append answered from an older idempotency receipt. */
    let receipt: number;
    let session: RuntimeSession | null;
    try {
      [receipt, session] = await Promise.all([
        appendNeedsReconciliation ? client.producerCursor(producerKind, launchPrefix) : 1,
        client.readSession({ conversationId }),
      ]);
    } catch (error) {
      if (!isRuntimeHostTransportFailure(error)) throw error;
      throw new RuntimeHostUnavailableError("staged host projection reconciliation timed out", "HOST_BUSY");
    }
    if (!launch.ownsWriter() || receipt !== 1 || !session || session.writerClaim !== writerClaim
      || session.conversationId !== conversationId || session.artifactPath !== entry.artifactPath
      || session.accountId !== entry.accountId
      || sessionKeyId(session.sessionKey) !== sessionKeyId(adopted.key)
      || session.host !== host || session.turn !== turn || session.activeTurnId !== turnId) {
      throw new RuntimeHostUnavailableError("staged host projection acknowledgement could not be verified", "HOST_BUSY");
    }
  }
}

/* One guard per registry for the life of the process, so a controller swap
   carries its timers and never answers the same request twice (#2215). */
const permissionGuards = new WeakMap<AgentRegistry, PermissionRequestGuard>();

/** Settle receipts owned by a stopped launch. Provider recovery carries a
 * stronger launch fence because a resume successor can be staged on the same
 * conversation/session key while retirement is yielding. */
export async function settleKilledStructuredSpawnReceipts(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  conversationId: string,
  expectedKey: SessionKey,
  reason: string,
  originalLaunchId?: string,
): Promise<void> {
  for (const receipt of registryRowsMatching(registry.readOnlySnapshot(), "receipts", "conversationId", conversationId)) {
    if (receipt.transport !== "structured" || receipt.conversationId !== conversationId
      || !receipt.key || sessionKeyId(receipt.key) !== sessionKeyId(expectedKey)
      || (originalLaunchId && receipt.launchId !== originalLaunchId)
      || receipt.state === "completed" || receipt.state === "conflicted"
      || (receipt.state === "failed" && receipt.error !== reason)) continue;
    // The registry and runtime journal settle separately. A retry must finish
    // the journal write even if the registry already recorded the kill.
    const failure = await registry.failStructuredSpawnOffLoop(receipt.launchId, reason);
    if (failure.receipt?.state !== "failed" || failure.receipt.error !== reason) continue;
    const operation = await client.operationStatus(receipt.launchId);
    if (operation?.receipt.status === "pending" || operation?.receipt.status === "queued" || operation?.receipt.status === "delivering") {
      await client.transitionOperation(receipt.launchId, "failed", { reason });
    }
  }
}

function productionPermissionGuard(registry: AgentRegistry): PermissionRequestGuard {
  let guard = permissionGuards.get(registry);
  if (!guard) {
    guard = new PermissionRequestGuard({
      attendance: (conversationId) => resolvePermissionAttendance(registry, conversationId),
      record: permissionDenialRecorder({ registry }),
    });
    permissionGuards.set(registry, guard);
  }
  return guard;
}

export async function bindStructuredDeliveryQueue(
  adopted: readonly StructuredDeliveryHost[],
  dependencies: {
    registry?: AgentRegistry;
    client?: RuntimeHostClient | null;
    recover?: StructuredConversationRecovery;
    reconfigure?: Omit<StructuredReconfigureDependencies, "registry" | "ownsOperation">;
    deferStartupWork?: boolean;
    /** Answers the Claude tool requests nobody can (#2215); tests pass their own. */
    permissionGuard?: PermissionRequestGuard;
    /** How often session rows of ended hosts are settled; 0 leaves it to a
        direct call. Tests pass their own. */
    hostlessSettleIntervalMs?: number;
    /** Where wait reasons are recorded; tests pass their own store. */
    progress?: DeliveryProgressStore;
    /** The queue's bounds; tests shorten them. */
    queueTiming?: Partial<StructuredDeliveryQueueTiming>;
    /** Watchdog and background settlement cadences; 0 leaves each to a direct call. */
    watchdogIntervalMs?: number;
    settlementSweepMs?: number;
    /** How long a native queue canonical read may stay unanswered before a
        pass logs it and starts its replacement; tests shorten it. */
    nativeReconcileDeadlineMs?: number;
    /** The clock behind that deadline and the startup proof's refusal
        window; tests pass their own. */
    now?: () => number;
  } = {},
): Promise<void> {
  const client = dependencies.client === undefined ? runtimeHostClient() : dependencies.client;
  /* Swap, never reset-then-rebuild (#1191): the publication a spawn reads stays
     the predecessor's until the successor is fully built, and the two change
     hands in one step below. Without a client there is no successor to build,
     so this is the one path that retires the publication outright. */
  if (!client) {
    retireStructuredDeliveryPublication();
    return;
  }
  const retirePredecessor = state.stopActive;
  const registry = dependencies.registry ?? agentRegistry();
  const permissionGuard = dependencies.permissionGuard ?? productionPermissionGuard(registry);
  const hosts = new Map<string, EngineHost>();
  const nativeHostPage = new DeliveryHostPage(hosts);
  const guardHostPage = new DeliveryHostPage(hosts);
  // Registration events can request a drain while startup is still seating
  // the remaining hosts. Their original queued operations must wait for those
  // seats instead of attempting competing recovery and terminalizing them.
  let startupPending = dependencies.deferStartupWork === true;
  let startupRecoveryReady = !startupPending;
  const startupRecipientGuards = new Map<string, {
    check: () => void;
    refreshForRetry?: (options?: { force?: boolean }) => Promise<void>;
    stale?: boolean;
    /** When the proof was first refused, and when it was last renewed
        against the current state; both clear once it holds again. */
    staleSince?: number;
    renewedAt?: number;
    /** First refusal of each operation under this proof, by this process. A
        restart starts every window again, with a proof it prepares itself. */
    refusedSince?: Map<string, number>;
  }>();
  let deferredStartupConversations = new Set<string>();
  let deferUnselected = false;
  const pipelineDeferred = async (id: string) => {
    const canonical = registry.canonicalConversationId(id as ViewerConversationId);
    if (deferredStartupConversations.has(canonical)) return true;
    if (!startupPending && !deferUnselected && !deferredStartupConversations.size) return false;
    const { pipelineStartupTargetDeferred } = await import("./startup");
    const held = await pipelineStartupTargetDeferred(registry, canonical).catch(() => true);
    if (held && !startupPending) scheduleAutomaticRetry();
    return held;
  };
  let scheduleAutomaticRetry = () => {};
  let requestFailureNotices = () => {};
  let requestDrain = () => {};
  /* A canonical read that never answers must not hold the conversation's proof
     forever: past this bound the pass logs it, settles it as a failure and
     starts one replacement. The abandoned read cannot be cancelled, so it is
     counted until it answers: a conversation has at most two reads outstanding
     (the abandoned one and its replacement), never one per pass. */
  const nativeReconcileDeadlineMs = dependencies.nativeReconcileDeadlineMs ?? 60_000;
  const nativeNow = dependencies.now ?? Date.now;
  const nativeReconciliations = new Map<string, { startedAt: number; token: number; read: Promise<void> }>();
  const nativeReadsOutstanding = new Map<string, number>();
  let nativeReadToken = 0;
  const unresolvedNativeHosts = new Set<string>();
  const coolingNativeHosts = new Set<string>();
  const queuelessNativeHosts = new Set<string>();
  const nativeRetries = new Map<string, RetryBackoff>();
  const seatRecipient = (conversationId: string) => {
    const snapshot = registry.conversationDeliverySnapshot({ conversationId });
    const lookup = readOnlyConversationLookupFromSnapshot(snapshot);
    return seatRecipientVerdict(conversationIdsResolvingTo(snapshot, lookup.canonicalConversationId(conversationId as ViewerConversationId)),
      id => lookup.canonicalConversationId(id as ViewerConversationId));
  };
  const authorizeAccountDispatch = (conversationId: string, operationId: string) => {
    const guard = startupRecipientGuards.get(conversationId);
    if (guard) {
      try {
        guard.check();
        guard.stale = false;
        guard.staleSince = guard.renewedAt = undefined;
        guard.refusedSince = undefined;
      } catch {
        guard.stale = true;
        /* The 15.12 deploy: a proof that never renewed deferred one send for
           hours, and the seat tick kept its wake outstanding behind it. Each
           operation gets a bounded window; past it the send ends before the
           engine is called, so its receipt says it can be sent again. */
        const now = nativeNow();
        guard.staleSince ??= now;
        const refused = guard.refusedSince ??= new Map();
        const since = refused.get(operationId);
        if (since === undefined) {
          if (refused.size >= STARTUP_RECIPIENT_REFUSAL_CAPACITY) refused.delete(refused.keys().next().value!);
          refused.set(operationId, now);
        } else if (now - since >= STARTUP_RECIPIENT_REFUSAL_BOUND_MS) {
          refused.delete(operationId);
          throw new StructuredSendRefusedError(STARTUP_RECIPIENT_UNAVAILABLE);
        }
        throw new StructuredDispatchDeferredError("recipient startup authority changed before dispatch");
      }
    }
    assertPipelineTurnAllowed(conversationId, registry);
    const conversation = registry.conversation(conversationId as ViewerConversationId);
    try {
      assertProactiveTaskExecution(proactiveConversationTaskIds([conversationId], registry), undefined,
        () => proactiveConversationContext(conversationId, registry, {
          id: conversation?.generations.at(-1)?.accountId ?? null,
          engine: conversation?.engine as "claude" | "codex",
          model: conversation?.generations.at(-1)?.launchProfile.model,
        }));
    } catch (error) {
      if (error instanceof ProactiveExecutionFenced) throw new StructuredSendRefusedError(error.message);
      throw error;
    }
    if (conversation?.engine !== "codex") return;
    const accountId = conversation.generations.at(-1)?.accountId;
    const observation = registry.quotaObservations("codex").find(item => item.accountId === accountId);
    if (accountCreditGuardBlock("codex", accountId, observation?.limits)
      && !turboCreditExemptFor(conversationProjectKey(conversation.projectOwnership, conversation.generations.at(-1)?.launchProfile), accountId)) {
      throw new StructuredSendRefusedError("Codex paid-credit guard reached; continue on an allowed account with capacity");
    }
  };
  const lookup = (id: string) => registry.conversation(id as ViewerConversationId);
  /* A teammate's turn, or their agent's, never runs on an engine that holds the
     owner's Telegram. Asked before a hand-over, where the queue can restart the host, and again
     at the write, where the answer may have changed. */
  const telegramFence = (conversationId: string, origin?: MessageOrigin): "restart" | "refused" | null => {
    if (!hostResolver(registry, hosts)(conversationId)?.telegramConnector) return null;
    if (telegramWithheld(lookup, conversationId)) return "restart";
    return isTeammateInput(lookup, origin) && telegramWithheld(lookup, conversationId, true) ? "refused" : null;
  };
  const assertTelegramFence = (conversationId: string, origin?: MessageOrigin) => {
    const fence = telegramFence(conversationId, origin);
    if (fence === "refused") throw new StructuredSendRefusedError(TELEGRAM_HELD_FOR_OWNER);
    if (fence) throw new StructuredDispatchDeferredError("the host restarts without the owner's Telegram first");
  };
  /* Last before the write, so a refused input records nothing. */
  const recordTelegramTurn = (conversationId: string, origin?: MessageOrigin, opensTurn = false) => {
    try { recordTurnInput(lookup, conversationId, origin, opensTurn, hostResolver(registry, hosts)(conversationId)?.telegramConnector === true); }
    catch { throw new StructuredDispatchDeferredError("the turn's authorship cannot be recorded"); }
  };
  setSeatChannelNativeWithdrawal((conversationId, operationId) => withdrawNativeSeatMessage(conversationId, operationId, client, nativeQueueExecutor));
  const currentHostClaim = structuredHostClaim(registry);
  const nativeQueueExecutor = new NativeQueueExecutor({
    client,
    writerClaim: currentHostClaim,
    requiresDispatchGuard: (conversationId, origin, id) => id?.startsWith("project-start-message-") === true
      || (origin?.role === "legatus" && !!origin.project)
      || pipelineRequiresReaderUpgrade(conversationId, registry)
      || proactiveTasksRequireDispatchGuard(proactiveConversationTaskIds([conversationId], registry))
      || teammateInputHeldFromNativeQueue(lookup, origin),
    holdsAdd: origin => teammateInputHeldFromNativeQueue(lookup, origin),
    authorizeDispatch: (conversationId, operationId, origin) => {
      if (operationId.startsWith("project-start-message-")) {
        try { assertProjectStartSend(operationId, conversationId, registry); }
        catch { throw new StructuredSendRefusedError("project start authority changed before native dispatch"); }
      }
      const verdict = seatRecipient(conversationId);
      if (verdict.kind === "revoked") throw new StructuredSendRefusedError(verdict.reason);
      if (verdict.kind === "unknown") throw new StructuredDispatchDeferredError(verdict.reason);
      if (!legatusDispatchAllowed(operationId, origin, conversationId, registry)) throw new StructuredSendRefusedError(LEGATUS_ACCESS_CHANGED);
      assertTelegramFence(conversationId, origin);
      authorizeAccountDispatch(conversationId, operationId);
      recordTelegramTurn(conversationId, origin, hostResolver(registry, hosts)(conversationId)?.agentControlState?.().idle);
    },
    dispatchRefused: async (conversationId, operationId, reason) => {
      if (reason !== LEGATUS_ACCESS_CHANGED) return;
      const owner = registry.deliverySnapshotForOperation(operationId).deliveryOperationOwners[operationId];
      if (owner?.clientMessageId) await refuseTickLegatusAgenda(conversationId, owner.clientMessageId, operationId);
    },
    resolveHost: hostResolver(registry, hosts),
    /* Off the loop, a hand-off's own row included (C3, A8). */
    settled: (entry) => settleNativeQueueEntry(registry, entry, progressStore),
    binding: (conversationId) => {
      const conversation = registry.conversation(conversationId as ViewerConversationId);
      const generation = conversation?.generations.at(-1);
      if (!conversation || conversation.engine !== "codex" || !generation) return null;
      return { threadId: generation.id, accountId: generation.accountId };
    },
    succession: (conversationId, binding, admittedAt, unsubmittedAdd) => {
      const conversation = registry.conversation(conversationId as ViewerConversationId);
      if (!conversation || conversation.engine !== "codex") return { status: "refused", reason: "native queue conversation is unavailable" };
      const migration = conversation.migration;
      const generations = conversation.generations;
      const sourceIndex = generations.findIndex(generation => generation.id === binding.threadId && generation.accountId === binding.accountId);
      const migrationSourceIndex = generations.findLastIndex(generation => generation.id === migration?.sourceGenerationId
        && (migration?.phase !== "committed" || generation.archivedAt !== null));
      if (!migration || sourceIndex < 0 || migrationSourceIndex < sourceIndex) return null;
      const source = generations[sourceIndex]!;
      const current = generations.at(-1);
      // Terminal migration residue applies only to entries already admitted
      // when this migration began, regardless of who requested the switch.
      // A reused intent can predate this conversation's migration.
      const terminal = migration.phase === "rolled-back" || migration.phase === "failed-recoverable";
      if (terminal && current === source && !conversation.switchHold && admittedAt !== undefined) {
        const startedAt = migration.startedAt ?? registry.readOnlySnapshot().migrationIntents[migration.intentId]?.createdAt;
        if (Date.parse(admittedAt) > Date.parse(startedAt ?? "")) return null;
      }
      // Each committed edge archives its predecessor at the successor's birth.
      // Keep that evidence when a newer migration replaces the previous receipt.
      for (let index = sourceIndex; index < migrationSourceIndex; index++) {
        if (!generations[index]!.archivedAt || generations[index]!.archivedAt !== generations[index + 1]!.createdAt) {
          return { status: "refused", reason: "runtime switch successor chain is unproven" };
        }
      }
      if (conversation.switchHold) return { status: "refused", reason: `account switch failed: ${conversation.switchHold.reason}` };
      // The delivery-only drain rearmed ordinary sends on this same source.
      // A local add still goes through the idle, writer and authority checks.
      if (migration.phase === "rolled-back" && migration.releasedToSource && current === source && unsubmittedAdd
        && conversation.reconfigure?.status !== "cancelled" && conversation.reconfigure?.status !== "failed") return null;
      if (conversation.reconfigure?.status === "cancelled" || migration.phase === "rolled-back") return { status: "refused", reason: "runtime switch cancelled" };
      if (conversation.reconfigure?.status === "failed" || migration.phase === "failed-recoverable") {
        return { status: "refused", reason: `runtime switch failed: ${conversation.reconfigure?.error ?? migration.error ?? "successor is unavailable"}` };
      }
      if (migration.phase !== "committed" || conversation.reconfigure?.status === "applying") return { status: "pending" };
      if (!source.archivedAt || !current || current.id !== migration.providerReceipt?.nativeId || current.accountId !== migration.targetId) {
        return { status: "refused", reason: "runtime switch successor is unproven" };
      }
      return { status: "committed", binding: { threadId: current.id, accountId: current.accountId } };
    },
  });
  initializeSendFailureNotices();
  const progressStore = dependencies.progress ?? deliveryProgressStore();
  /* An engine echo that arrives after its send already ended unverified
     settles that send from the evidence it left (2026-11-09). One settlement
     per operation at a time, bounded, off the event pump: the pump never waits
     for it, and a retired generation's settlements stop at their next check. */
  const echoSettlements = new Set<string>();
  const settleEcho = (operationId: string) => {
    const retired = () => stopped || state.activeQueue !== queue;
    if (retired() || echoSettlements.has(operationId) || echoSettlements.size >= ECHO_SETTLEMENT_CAPACITY) return;
    echoSettlements.add(operationId);
    const assertActive = () => { if (retired()) throw new Error("echo settlement owner retired"); };
    withoutOperationLease(() => void settleEchoedSend(operationId, {
      registry, client, assertActive,
      progress: { get: id => progressStore.get(id), settle: (...args) => { if (!retired()) progressStore.settle(...args); } },
    }).then(receipt => {
      if (receipt?.state === "delivered" && !retired()) { requestDrain(); requestFailureNotices(); }
    }, error => {
      if (!retired()) controllerDiagnosticError("[structured delivery] echo settlement failed", {
        operationId, error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => { echoSettlements.delete(operationId); }));
  };
  /* The first record of an operation carries its original key and admission
     time off the delivery record, so the record answers for the key the
     operator holds. */
  const progress: DeliveryProgressSink = {
    mark: (operationId, mark, at) => progressStore.mark(operationId, mark, at),
    note: (operationId, conversationId, note) => {
      if (!progressStore.get(operationId)) {
        const owner = registry.readOnlySnapshot().deliveryOperationOwners[operationId];
        note = { ...note, originalKey: owner?.clientMessageId ?? null, admittedAt: owner?.createdAt ?? null };
      }
      progressStore.note(operationId, conversationId, note);
    },
    stalled: (operationId) => progressStore.stalled(operationId),
    flush: () => !stopped && state.activeQueue === queue && progressStore.flush(),
    releaseRecoveryAttempt: (operationId, attempt, executorId) => !stopped && state.activeQueue === queue
      && progressStore.releaseRecoveryAttempt(operationId, attempt, executorId),
    deadline: (operationId, deadlineAt, policy) => {
      if (!stopped && state.activeQueue === queue) progressStore.deadline(operationId, deadlineAt, policy);
    },
    settle: (operationId, terminal, reason) => {
      if (stopped || state.activeQueue !== queue) return;
      if (terminal === "delivered") cancelSendFailureNotice(operationId);
      if (terminal === "failed" || terminal === "uncertain") {
        recordSendFailureNotice(registry, operationId, terminal, reason);
        requestFailureNotices();
      }
      progressStore.settle(operationId, terminal, reason);
    },
    get: (operationId) => progressStore.get(operationId),
    open: () => progressStore.open(),
  };
  const effectPages = new DeliveryEffectPages(client, () => scheduleAutomaticRetry());
  const queue: StructuredDeliveryQueue = new StructuredDeliveryQueue(
    {
      progress,
      /* A send held before the journal is the account-migration drain's: a
         wake of its that passed with nothing looking is lost, and that drain
         is asked for a pass now. */
      /* A4: the reservation is asked before a wake is called lost. The
         operation a lane or section is acting on keeps its own phase and
         stall; another assigned send of a conversation something works on
         gets the observer's note; a send held behind a switch says what the
         switch is doing. Only the rest are lost wakes. */
      unlistedWakeDue: (records) => {
        let lost = false;
        /* Asked at the first lost wake, so its record can name the cause when
           nothing in this process claims a send left assigned. The pass runs
           on a later microtask, after every note below is written. */
        let drainAvailable: boolean | null = null;
        for (const record of records) {
          let reservation: HeldDelivery | null = null;
          try {
            reservation = Object.values(registry.deliverySnapshotForOperation(record.operationId).heldDeliveries)
              .find((candidate) => candidate.command.operationId === record.operationId) ?? null;
          } catch { reservation = null; }
          const conversationId = reservation ? registry.canonicalConversationId(reservation.conversationId) : record.conversationId;
          if (actingOperation(conversationId) === record.operationId) continue;
          if (reservation?.state === "assigned" && conversationActorRunning(conversationId)) {
            recordObservedWait(progressStore, registry, reservation, "an earlier delivery on this conversation is still in progress");
            continue;
          }
          if (reservation?.state === "held") {
            recordWait(progressStore, registry, reservation, { reason: "switching-accounts" });
            continue;
          }
          drainAvailable ??= requestAccountMigrationTick();
          progressStore.note(record.operationId, record.conversationId, {
            waitReason: "wake-lost",
            detail: drainAvailable ? "no delivery pass reached it when due" : HELD_DELIVERY_DRAIN_ABSENT,
            nextWakeMs: ACCOUNT_MIGRATION_PASS_INTERVAL_MS,
          });
          lost = true;
        }
        if (lost && drainAvailable === false) {
          controllerDiagnosticError("[structured delivery] accepted sends wait for a held-delivery drain this process does not run", {
            operations: records.length,
          });
        }
      },
      coalescesConversation: (conversationId) => isCurrentOrchestratorSeat(
        conversationIdsResolvingTo(registry.readOnlySnapshot(), conversationId as ViewerConversationId)),
      bindDeliveryBatch: async (batchId, members, generationId) => {
        const bound = await registry.bindDeliveryBatchOffLoop(batchId, members, generationId);
        if (bound === null) throw new Error(REGISTRY_WRITER_BUSY);
        return bound;
      },
      /* Original-key reconciliation reads the host's own evidence: the Claude
         delivery ledger and transcript, the Codex thread. It never writes input. */
      confirmedDelivery: (operationId) => readConfirmedSendEvidence(registry.readOnlySnapshot(), operationId, true),
      handoffHeld: () => !!activeRestartGate(statePath("self-update", "auto-admission.json")),
      autonomousTurnHeld: (operationId, admittedAt) => {
        const hold = activeDrain();
        if (!hold) return false;
        const acceptedAt = registry.deliveryAdmissionAtForOperation(operationId) ?? admittedAt;
        const accepted = Date.parse(acceptedAt ?? "");
        return !Number.isFinite(accepted) || accepted >= Date.parse(hold.since);
      },
      terminalTurn: (conversationId) => registry.conversation(conversationId as ViewerConversationId)?.turn.state === "terminal",
      deferTarget: async (conversationId) => {
        // An attached host skips recovery. Renew a refused startup proof
        // here, before dispatch, while the conversation lane owns the retry.
        // A census that never completes never advances the pass either, so
        // a refused proof is also renewed on a bounded cadence of its own,
        // starting one interval after the refusal.
        const guard = startupRecipientGuards.get(conversationId);
        if (guard?.stale && guard.refreshForRetry && hostResolver(registry, hosts)(conversationId)) {
          const now = nativeNow();
          const force = now - (guard.renewedAt ?? guard.staleSince ?? now) >= STARTUP_RECIPIENT_RENEW_INTERVAL_MS;
          if (force) guard.renewedAt = now;
          try { await guard.refreshForRetry({ force }); }
          catch { /* The final guard still holds the original admission. */ }
        }
        return hostResolver(registry, hosts)(conversationId) === null
          && (startupPending || await pipelineDeferred(conversationId) && hostResolver(registry, hosts)(conversationId) === null);
      },
      canRecoverDeferredTarget: async (conversationId) => (startupRecoveryReady || startupPending)
        && !await pipelineDeferred(conversationId),
      reconfigureCancelled: (effect) => registry.reconfigureCancelled(effect.conversationId as ViewerConversationId, effect.operationId),
      switchHold: (conversationId) => registry.switchHold(conversationId as ViewerConversationId),
      /* Off the loop (rule c). The hold is written before the switch is
         failed in the journal; a hold every attempt was refused answers
         false, and the queue keeps the switch listed, blocking the
         conversation's unactuated messages, until a later pass writes it. */
      holdForFailedSwitch: async (effect, reason) => {
        const hold = () => registry.deliveryWrite({ label: "delivery.switch-hold", operationId: effect.operationId },
          () => registry.holdForFailedSwitch(effect.conversationId as ViewerConversationId, {
            operationId: effect.operationId,
            accountId: effect.accountId!,
            reason,
          }));
        for (let attempt = 0; attempt < SWITCH_HOLD_WRITE_ATTEMPTS; attempt += 1) {
          if ((await hold()).acquired) return true;
        }
        controllerDiagnosticError("[structured delivery] a failed switch's hold could not be written; it stays owed", { operationId: effect.operationId });
        return false;
      },
      effects: (kinds, afterEventSeq) => effectPages.read(kinds, afterEventSeq),
      effectsForConversation: (conversationId, kinds, afterEventSeq) => client.effectBatch(kinds, afterEventSeq, { conversationId }),
      takeEffectsReadFailure: () => effectPages.takeReadFailure(),
      idleContinuationCurrent: async (conversationId, fence) => {
        const session = await readRuntimeSession(client, { conversationId });
        // This operation itself blocks retirement. Admission and the claim
        // checked other work; the shared actuation section now excludes sends.
        return !!session && runtimeIdleKillMatches({ ...session, retirementBlocked: false }, session.sessionKey, fence);
      },
      seatQuotaDispatchGuard: prepareSeatQuotaDispatch,
      checkoutMergerDispatchGuard: async (operationId, conversationId) => {
        const cut = checkoutMergerCutForOperation(registry.filename, conversationId, operationId);
        if (!cut) throw new StructuredSendRefusedError("checkout merger recovery window or inventory changed");
        if (await hasRuntimeSwitchKill(client, conversationId, cut.capturedAt, [], true, true)) {
          throw new StructuredSendRefusedError("the merger was explicitly stopped");
        }
        return () => {
          const current = currentCheckoutMerger(registry.livenessConversationSnapshot(cut.conversationId), cut);
          if (!checkoutMergerCutForOperation(registry.filename, conversationId, operationId)
            || current?.claimEpoch !== cut.claimEpoch + 1) {
            throw new StructuredSendRefusedError("checkout merger recovery authority changed");
          }
        };
      },
      bindDeliveryGeneration: async (operationId, generationId) => {
        const bound = await registry.bindDeliveryOperationGenerationOffLoop(operationId, generationId);
        /* The queue defers the message and comes back; nothing was handed over. */
        if (bound === null) throw new Error(REGISTRY_WRITER_BUSY);
        return bound;
      },
      nativeQueueExecute: (command, refusalReason, note, step, settled) => nativeQueueExecutor.execute(command,
        // An edit would put the teammate's words into an entry Codex already holds.
        refusalReason ?? (command.action === "update" && teammateInputHeldFromNativeQueue(lookup, command.origin)
          ? TEAMMATE_EDIT_HELD : undefined), note, step, settled),
      holdsNativeAdd: origin => teammateInputHeldFromNativeQueue(lookup, origin),
      nativeQueueReconcile: async () => {
        if (!client.nativeQueueRead) return;
        const readyHosts = nativeHostPage.next().filter(([key, host]) => {
          if (!host.nativeQueue) {
            if (!queuelessNativeHosts.has(key)) {
              queuelessNativeHosts.add(key);
              console.warn("[structured delivery] native queue reconcile skipped: the host has no native queue", { host: key });
            }
            return false;
          }
          queuelessNativeHosts.delete(key);
          const retry = nativeRetries.get(key);
          if (retry && !retry.ready(nativeNow())) {
            if (!coolingNativeHosts.has(key)) {
              coolingNativeHosts.add(key);
              console.warn("[structured delivery] native queue reconcile waits for its retry backoff", { host: key });
            }
            scheduleAutomaticRetry(); return false;
          }
          coolingNativeHosts.delete(key);
          return true;
        });
        // A cooldown wake must not rebuild the registry snapshot either.
        if (readyHosts.length === 0) return;
        for (const [key] of readyHosts) {
          const registration = registrations.get(key);
          if (!registration || hosts.get(key) !== registration.host) continue;
          const entry = registry.hostEntry(registration.key);
          const conversationId = entry ? conversationIdForEntry(registry, entry) : null;
          if (!conversationId) {
            if (!unresolvedNativeHosts.has(key)) {
              unresolvedNativeHosts.add(key);
              console.warn("[structured delivery] native queue reconcile skipped: the host has no conversation", { host: key });
            }
            continue;
          }
          unresolvedNativeHosts.delete(key);
          const running = nativeReconciliations.get(conversationId);
          if (running) {
            if ((nativeReadsOutstanding.get(conversationId) ?? 0) >= 2) continue;
            // A later pass has to come back to find the read past its deadline.
            if (nativeNow() - running.startedAt < nativeReconcileDeadlineMs) { scheduleAutomaticRetry(); continue; }
          }
          const retry = nativeRetries.get(key) ?? new RetryBackoff();
          nativeRetries.set(key, retry);
          if (running) {
            console.warn("[structured delivery] native queue reconcile exceeded its deadline; starting its replacement", { conversationId });
            retry.fail(nativeNow());
          }
          const token = ++nativeReadToken;
          const owns = () => nativeReconciliations.get(conversationId)?.token === token;
          nativeReadsOutstanding.set(conversationId, (nativeReadsOutstanding.get(conversationId) ?? 0) + 1);
          // Canonical reads cannot hold up interrupt/answer or other sends.
          const read: Promise<void> = nativeQueueExecutor.reconcile(conversationId)
            .then(pending => { if (owns()) { retry.reset(); if (pending) scheduleAutomaticRetry(); } })
            .catch(error => {
              if (!owns()) return;
              console.warn("[structured delivery] native queue reconcile failed", { conversationId, error: error instanceof Error ? error.message : String(error) });
              retry.fail(nativeNow()); scheduleAutomaticRetry();
            })
            .finally(() => {
              const left = (nativeReadsOutstanding.get(conversationId) ?? 1) - 1;
              if (left > 0) nativeReadsOutstanding.set(conversationId, left); else nativeReadsOutstanding.delete(conversationId);
              if (owns()) nativeReconciliations.delete(conversationId);
            });
          nativeReconciliations.set(conversationId, { startedAt: nativeNow(), token, read });
        }
      },
      ...(typeof client.events === "function" ? { events: (afterEventSeq: number) => client.events(afterEventSeq) } : {}),
      status: async (operationId: string) => (await client.operationStatus(operationId))?.receipt ?? null,
      fencePendingSends: operationIds => fencePendingSends(operationIds, { registry, client, progress, assertActive: () => {
        if (stopped || state.activeQueue !== queue) throw new Error("delivery executor retired");
      } }),
      /* The durable delivery record's own fence (#1131): a send a receipt query
         already ended — the only answer it could give while this socket was
         unreachable — must not be actuated when the socket comes back. */
      settled: (operationId: string) => {
        const snapshot = registry.deliverySnapshotForOperation(operationId);
        const receipt = operationId.startsWith("spawn_message_") ? registry.spawnReceipt(operationId.slice("spawn_message_".length)) : null;
        const owner = snapshot.deliveryOperationOwners[operationId];
        const delivery = owner ? snapshot.heldDeliveries[owner.deliveryId] : undefined;
        const conversationId = delivery?.conversationId;
        return !ownerRelaySpawnAuthorized(receipt?.clientAttemptId)
          || !!conversationId && operationId.startsWith("relay-owner-") && !ownerRelayOperationAuthorized(operationId, conversationId)
          || sendIsSettled(snapshot, operationId)
          || sendFailureWarningSuppressed(registry, operationId);
      },
      diagnosticError: (...args: unknown[]) => spawnDiagnosticErrorForRegistry(registry, ...args),
      telegramFence,
      releaseHost: async (conversationId, host) => {
        const generation = registry.conversation(conversationId as ViewerConversationId)?.generations.at(-1);
        const engine = registry.conversation(conversationId as ViewerConversationId)?.engine;
        if (engine && generation) await releaseStructuredDeliveryHost({ engine, sessionId: generation.id }, host);
      },
      authorizeDispatch: (operationId: string, conversationId: string, origin, opensTurn) => {
        assertTelegramFence(conversationId, origin);
        if (origin?.urgent && !urgentSeatRecipient(registry, origin.conversationId, conversationId))
          throw new StructuredSendRefusedError("urgent_seat_required");
        if (!legatusDispatchAllowed(operationId, origin, conversationId, registry)) {
          const recipient = seatRecipient(conversationId);
          if (recipient.kind === "unknown") throw new StructuredDispatchDeferredError(recipient.reason);
          throw new StructuredSendRefusedError(recipient.kind === "revoked" ? recipient.reason : LEGATUS_ACCESS_CHANGED);
        }
        try { assertProjectStartSend(operationId, conversationId, registry); }
        catch { throw new StructuredSendRefusedError("project start authority changed"); }
        if (origin?.kind === "agent" && origin.role === "seat-tick") {
          const observation = structuredDeliveryMcpObservation(conversationId, registry);
          if (observation?.unverified || observation?.denied.length) {
            throw new StructuredDispatchDeferredError("seat-mcp-unavailable");
          }
        }
        authorizeAccountDispatch(conversationId, operationId);
        const clientMessageId = origin?.kind === "agent" && origin.role === "owner-relay"
          ? registry.deliverySnapshotForOperation(operationId).deliveryOperationOwners[operationId]?.clientMessageId ?? undefined : undefined;
        if (!ownerRelayOperationAuthorized(operationId, conversationId, clientMessageId))
          throw new StructuredSendRefusedError(isLegatusHandoffKey(clientMessageId ?? operationId)
            ? LEGATUS_HANDOFF_REVOKED : "owner relay continuation authorization revoked");
        if (operationId.startsWith("spawn_message_")) {
          const receipt = registry.spawnReceipt(operationId.slice("spawn_message_".length));
          if (receipt) {
            try { assertProjectStartLaunch(receipt, registry); }
            catch { throw new StructuredSendRefusedError("project start launch authority changed"); }
          }
          if (!ownerRelaySpawnAuthorized(receipt?.clientAttemptId))
            throw new StructuredSendRefusedError("owner relay first prompt authorization revoked");
        }
        recordTelegramTurn(conversationId, origin, opensTurn);
      },
      seatRecipientAsync: async conversationId => {
        const snapshot = registry.conversationDeliverySnapshot({ conversationId });
        const lookup = readOnlyConversationLookupFromSnapshot(snapshot);
        return seatRecipientVerdictAsync(conversationIdsResolvingTo(snapshot, lookup.canonicalConversationId(conversationId as ViewerConversationId)),
          id => lookup.canonicalConversationId(id as ViewerConversationId));
      },
      seatRecipient,
      conversationRetired: conversationId => runtimeSwitchRetirementReason(conversationId, registry),
      /* Who may write to this conversation's engine right now (#1131): the
         evidence a `delivering` row is compared against before it is called
         abandoned, so a send another live executor is actuating is left to it. */
      hostClaim: currentHostClaim,
      currentHostClaim,
      currentHostSessionKey: conversationId => {
        const conversation = registry.conversation(conversationId as ViewerConversationId);
        const generation = conversation?.generations.at(-1);
        return conversation && generation ? { engine: conversation.engine, sessionId: generation.id } : null;
      },
      /* The repair for a lost terminal acknowledgement (#1612). Reading the
         journal is what settles it, so a socket that cannot answer settles
         nothing and says so — the queue keeps the operation and asks again on
         its next pass. */
      projectTerminal: async (operationId) => {
        if (stopped || state.activeQueue !== queue) return false;
        return projectLostTerminalAcknowledgement(registry, client, operationId);
      },
      injectionBinding: (conversationId) => {
        const conversation = registry.conversation(conversationId as `conversation_${string}`);
        const generation = conversation?.generations.at(-1);
        const claim = structuredHostClaim(registry)(conversationId);
        if (!generation || !claim) return null;
        return { threadId: generation.id, accountId: generation.accountId, writerClaim: claim };
      },
      transition: async (operationId, status, details, options) => {
        const terminal = status === "delivered" || status === "failed" || status === "uncertain";
        /* Terminal transitions take out the journal's retention as they commit
           (#1612): the registry write below rides on this call's ANSWER, and an
           answer is the one part of it that can be lost while the outcome is
           already durable. The receipt then has to outlive compaction until
           this Viewer says the outcome reached the delivery record. */
        const result = await client.transitionOperation(
          operationId,
          status,
          details,
          { ...options, ...(terminal ? { awaitProjection: true } : {}) },
        );
        /* The three states a held delivery can settle into. `uncertain` — a
           send an executor actuated and could not answer for — settles the
           reservation HERE, at the moment the queue writes it, rather than
           leaving it for the next receipt query: terminality that needs nothing
           to be healthy beats terminality that has to be asked for. A
           compaction transitions the same way and costs nothing, because this
           projection is keyed on `heldDeliveries`, which only a composer
           message ever creates, so a compact operation has no row here to
           settle (#862). */
        if (!terminal) return;
        const conversationId = result.receipt.conversationId;
        if (!conversationId?.startsWith("conversation_")) return;
        /* The registry's write lock is waited for off the event loop and kept
           for the write. A lock that stays held leaves the outcome owed: the
           journal already has it, the queue reads this throw as a lost
           acknowledgement and projects it on a later pass (#1612). */
        const settled = await registry.deliveryWrite(
          { label: "delivery.outcome", operationId: result.receipt.presentationOperationId ?? operationId },
          () => registry.recordDeliveryOutcomeForOperation(
            conversationId as `conversation_${string}`,
            result.receipt.presentationOperationId ?? operationId,
            status === "uncertain" ? "failed" : status,
            details?.reason ?? null,
            /* The disposition the record has to keep: actuation began, so a
               resend can duplicate it. A failure proves loss only with a
               journal fence that found the send still queued and no earlier
               unverified actuation, of this send or of the one it retries.
               Other failures carry no new disposition. */
            status === "uncertain" ? "unverified"
              : status === "failed" && (details?.reason === DEAD_STAGE_HOST_REASON
                || details?.reason?.startsWith(STAGE_ATTEMPT_SETTLED_PREFIX) === true
                || options?.requirePristineAdmission === true && !result.receipt.presentationOperationId)
                && options?.fromStatuses?.length && options.fromStatuses.every(value => value === "pending" || value === "queued")
                && result.receipt.deliveryUnverified !== true ? "lost" : undefined,
            /* The journal receipt, not these details: it carries the route the
               delivering transition recorded, whichever executor began it. */
            status === "delivered" ? deliveryRouteOf(result.receipt) : null,
            journalVerdict(result.receipt.status, result.receipt.reason, result.receipt.primaryFailure)?.primaryFailure,
          ),
        );
        if (!settled.acquired) throw new Error(REGISTRY_WRITER_BUSY);
        if ((operationId.startsWith("legatus_") || operationId.startsWith("seat_redirect_"))
          && settled.value?.command.origin?.role === "legatus" && (status === "delivered" || details?.reason === LEGATUS_ACCESS_CHANGED))
          await finishRelayPredecessor(operationId);
        const recordedKey = settled.value?.clientMessageId ?? result.receipt.idempotencyKey;
        if (recordedKey && details?.reason === LEGATUS_ACCESS_CHANGED)
          await refuseTickLegatusAgenda(conversationId, recordedKey, result.receipt.presentationOperationId ?? operationId);
        await acknowledgeTerminalProjection(client, [result.operationId]);
        const recorded = /^recorded-check:([a-f0-9]{64})(?:$|:)/.exec(recordedKey);
        if (recorded) wakeRecordedChecks(recorded[1]);
        /* The board reads an operator message's delivery from the files
           projection (the card's needs-you and its first-message chip), so a
           settled delivery invalidates it now. Waiting for the next poll left
           "message not delivered" on the card for 7 to 15 s after the agent
           had answered it (2026-10-07). */
        if (settled.value) void publishFilesRevision(client).catch(() => undefined);
        if (status === "delivered" && operationId.startsWith("spawn_message_")) {
          const launchId = operationId.slice("spawn_message_".length);
          const receipt = registry.readOnlySnapshot().receipts[launchId];
          if (receipt?.conversationId === conversationId && receipt.state !== "completed") {
            const { reconcileStructuredSpawnReplay } = await import("./structuredSpawn");
            await reconcileStructuredSpawnReplay(launchId, registry, client);
            const parent = await client.operationStatus(launchId, { currentRetryLeaf: true });
            const parentStatus = parent?.receipt.status;
            if (parentStatus === "pending" || parentStatus === "queued" || parentStatus === "delivering") {
              await client.transitionOperation(launchId, "delivered");
            }
          }
        }
      },
    },
    hostResolver(registry, hosts),
    async (conversationId, expectedKey, onlyIfIdle, authority, providerRecovery, explicit) => {
      if (providerRecovery && !onlyIfIdle) return false;
      const killConversation = conversationId as ViewerConversationId;
      const stillAuthorized = () => !explicit || (explicit.canActuate() && !stopped && state.activeQueue === queue
        && !branchSharesRootHost(registry, registry.conversation(killConversation)));
      const matchesAdmission = (entry: AgentRegistryEntry | null | undefined) => {
        if (!explicit) return true;
        if ((entry?.claimEpoch ?? null) !== explicit.target.claimEpoch) return false;
        const recorded = recordedScopeProcess(entry?.structuredHost);
        const admitted = explicit.target.process;
        // A resume publishes its claim before setup publishes the process.
        // Bind that later process to the already admitted claim and writer
        // epoch; a reclaimed claim still fails the epoch check above.
        if (!admitted && recorded) {
          return explicit.target.claimEpoch !== null
            && entry?.structuredHost?.writerClaimEpoch === explicit.target.claimEpoch;
        }
        return recorded && admitted
          ? sameRecordedProcessIdentity(recorded, admitted) && recorded.bootEpoch === admitted.bootEpoch
          : recorded === admitted;
      };
      if (!stillAuthorized()) return false;
      if (!onlyIfIdle && recordedHostHeld(conversationId)) {
        await cancelRecordedHost(conversationId);
        // Reconciliation of the original run precedes the host's signal ladder.
        if (explicit) throw new Error("waiting for recorded-check host cancellation");
        return false;
      }
      if (onlyIfIdle) {
        // Re-read the journal after admission and immediately before actuation.
        // Missing evidence leaves retirement deferred, with no process effects.
        const session = await client.readSession?.({ conversationId }).catch(() => null);
        if (session?.retirementBlocked !== false || !runtimeIdleKillMatches(session, expectedKey, onlyIfIdle)) return false;
      }
      let capturedRetirement: { root: ProcessIdentity; claimEpoch: number } | null = null;
      let controllerCapture: StructuredTerminationCapture | null = null;
      let recoveryStartedAt: string | null = null;
      let recoveryTurnCurrent: (() => boolean) | null = null;
      let pipelineReader: Awaited<ReturnType<typeof pipelineRetirementReader>> | null = null;
      const recoveryTarget = (snapshot: ReturnType<typeof registry.readOnlySnapshot>) => {
        const entry = snapshot.entries[sessionKeyId(expectedKey)];
        const target = { conversationId, sessionId: expectedKey.sessionId, engine: expectedKey.engine,
          agentPath: entry?.artifactPath ?? null };
        const launchId = providerRecovery?.launchId;
        if (!launchId) return target;
        const conversation = registry.conversation(killConversation);
        const generation = conversation?.generations.at(-1);
        return conversation?.id === conversationId && conversation.engine === expectedKey.engine
          && generation?.id === expectedKey.sessionId && generation.path === target.agentPath
          && stageLaunchMatches(target, launchId, entry, snapshot.receipts[launchId]) ? { ...target, launchId } : target;
      };
      const durableAuthority = async (): Promise<boolean> => {
        if (!onlyIfIdle) return true;
        if (!authority || stopped || state.activeQueue !== queue) return false;
        recoveryStartedAt = null;
        recoveryTurnCurrent = null;
        try { pipelineReader = await pipelineRetirementReader(); }
        catch { pipelineReader = null; return false; }
        if (providerRecovery) {
          try {
            const snapshot = registry.readOnlySnapshot();
            const pipeline = findPipelineRecord(providerRecovery.pipelineId);
            const attempt = providerRecoveryAttempt(pipeline ? [pipeline] : [], providerRecovery, recoveryTarget(snapshot),
              id => resolveConversationAlias(snapshot, id as ViewerConversationId));
            if (!attempt) return false;
            recoveryTurnCurrent = await readProviderRecoveryTurnProof(attempt, providerRecovery);
            if (!recoveryTurnCurrent) return false;
            recoveryStartedAt = attempt.startedAt;
          } catch { return false; }
        }
        // Read the operation after preparation and native proof. Neither wait
        // may carry a superseded executor claim into the signal boundary.
        const result = await client.operationStatus(authority.operationId).catch(() => null);
        // Rebind may have happened while the socket read was pending.
        return !stopped && state.activeQueue === queue && result?.receipt.status === "delivering"
          && result.receipt.retirementClaim?.executorId === authority.claim.executorId
          && sameRecordedProcessIdentity(result.receipt.retirementClaim.process, authority.claim.process);
      };
      const idleAuthority = (): boolean => {
        if (!onlyIfIdle) return true;
        if (stopped || state.activeQueue !== queue) return false;
        const snapshot = registry.readOnlySnapshot();
        if (registryRowsMatching(snapshot, "heldDeliveries", "conversationId", conversationId).some(delivery => delivery.conversationId === conversationId
          && ["held", "assigned", "delivery-uncertain"].includes(delivery.state))) return false;
        try {
          if (handoffQueue().rows().some(row => (row.conversationId === conversationId
            || (row.engine === expectedKey.engine && row.engineSessionId === expectedKey.sessionId))
            && row.pendingDeliveries.some(delivery => !row.replayedDeliveryIds.includes(delivery.deliveryId)))) return false;
        } catch { return false; }
        const entry = snapshot.entries[sessionKeyId(expectedKey)];
        const conversation = registry.conversation(conversationId as ViewerConversationId);
        const generation = conversation?.generations.at(-1);
        try {
          if (!pipelineReader) return false;
          const resolve = (id: string) => resolveConversationAlias(snapshot, id as ViewerConversationId);
          const pipeline = providerRecovery ? findPipelineRecord(providerRecovery.pipelineId) : null;
          const recoveryAttempt = providerRecovery
            ? providerRecoveryAttempt(pipeline ? [pipeline] : [], providerRecovery, recoveryTarget(snapshot), resolve) : null;
          if (providerRecovery && (!recoveryAttempt || !recoveryStartedAt || recoveryAttempt.startedAt !== recoveryStartedAt
            || recoveryTurnCurrent?.() !== true)) return false;
          const target: RetirementTarget = {
            conversations: conversationIdsResolvingTo(snapshot, resolve(conversationId) as ViewerConversationId),
            sessionId: expectedKey.sessionId, agentPath: entry?.artifactPath ?? null,
          };
          if (pipelineReader(target, recoveryAttempt ? providerRecovery : undefined)) return false;
        } catch { return false; }
        // Turn idleness cannot release a seat. Read designation and revocation
        // epochs together, afresh before each signal; silence defers retirement.
        const seats = readOrchestratorSeatRetirementEvidenceOrNull();
        if (!seats || !conversation) return false;
        const namesConversation = (id: string | null) => id !== null
          && resolveConversationAlias(snapshot, id as ViewerConversationId) === conversation.id;
        const revokedEpochs = new Map<string, number>();
        for (const revocation of seats.revocations) {
          if (namesConversation(revocation.conversationId)) revokedEpochs.set(revocation.project,
            Math.max(revokedEpochs.get(revocation.project) ?? 0, revocation.seatEpoch));
        }
        const designations = [
          ...Object.values(seats.seats),
          ...Object.values(seats.pending).filter(seat => seat.intent.error === null),
          ...(seats.seatLineage ?? []),
        ];
        if (designations.some(seat => namesConversation(seat.conversationId)
          && seat.seatEpoch > (revokedEpochs.get(seat.project) ?? 0))) return false;
        // Memberships persist after rotation. Only that project's durable
        // revocation ends protection; another project's rotation cannot do it.
        if ((snapshot.memberships[conversation.id] ?? []).some(membership => membership.kind === "orchestrator"
          && !revokedEpochs.has(canonicalOrchestratorProject(membership.containerId)))) return false;
        // A host's terminal persistence callback releases its writer when the
        // captured tree prevents it clearing the row. The same captured tree
        // still belongs to this teardown; a replacement writer never does.
        const captured = capturedRetirement;
        const releasedCapturedWriter = captured !== null && entry?.claimOwner === null
          && entry.claimEpoch === captured.claimEpoch
          && entry.structuredHost?.writerClaimEpoch === captured.claimEpoch
          && (entry.structuredTerminationSurvivors ?? []).some(identity => identity.pid === captured.root.pid
            && identity.startIdentity === captured.root.startIdentity && identity.bootEpoch === captured.root.bootEpoch);
        return !!entry?.structuredHost && generation?.id === expectedKey.sessionId
          && !entry.host && entry.status === "idle" && checkpointControlFacts(entry.structuredHost).turnId === null
          && entry.structuredHost.pendingAttention.length === 0 && blockingHostActivityFlags(entry.structuredHost.activeFlags).length === 0
          && (`${entry.claimOwner}:${entry.structuredHost.writerClaimEpoch}` === onlyIfIdle.writerClaim || releasedCapturedWriter);
      };
      if (!await durableAuthority() || !idleAuthority()) return false;
      const settleKilledLaunches = async () => {
        const reason = "structured launch host was intentionally terminated";
        await settleKilledStructuredSpawnReceipts(registry, client, conversationId, expectedKey, reason, providerRecovery?.launchId);
      };
      const readExplicitEntry = () => {
        const current = registry.conversation(killConversation);
        if (!current || current.id !== killConversation || current.engine !== expectedKey.engine
          || !current.generations.some(generation => generation.id === expectedKey.sessionId)) {
          throw new Error("admitted structured kill generation is no longer attributable to the conversation");
        }
        return registry.hostEntry(expectedKey);
      };
      /* An explicit stop also ends what the conversation's exited engines left
         running; an idle retirement leaves that work alone. A refusal is
         thrown, so the kill stays queued and is retried. */
      const endReleasedScopes = async () => {
        if (onlyIfIdle) return;
        await stopConversationReleasedScopes(registry, killConversation, { authorize: () => {
          if (!stillAuthorized()) throw new Error("structured kill authority changed");
        } });
      };
      const stopWrite = (label: string) => ({ label, operationId: explicit?.operationId,
        waitDeadlineAt: explicit?.deadlineAt ?? undefined });
      const entry = explicit ? readExplicitEntry() : registry.readOnlySnapshot().entries[sessionKeyId(expectedKey)];
      const retainedSurvivors = entry?.structuredTerminationSurvivors ?? [];
      if (explicit && !matchesAdmission(entry)) {
        // A completed teardown drops the root from the row. Accept that proof
        // on replay while the claim epoch and the admitted exit still agree.
        const admitted = explicit.target.process;
        if (!admitted || !entry || entry.claimEpoch !== explicit.target.claimEpoch
          || (entry.status !== "dead" && entry.status !== "unhosted") || entry.claimOwner
          || entry.host || recordedScopeProcess(entry.structuredHost) || recordedAgentScope(entry.structuredHost) || retainedSurvivors.length
          || (entry.structuredHost?.signalDomain && !entry.structuredHost.signalDomain.retired)
          || processIdentityStatus(admitted) !== "dead") {
          throw new Error("structured kill target changed since admission");
        }
        if (!stillAuthorized()) return false;
        await endReleasedScopes();
        await state.detachRetiredActiveHost?.(expectedKey);
        await settleKilledLaunches();
        return true;
      }
      if (explicit && !entry) {
        if (!stillAuthorized()) return false;
        await endReleasedScopes();
        return true;
      }
      let terminated = retainedSurvivors.length === 0
        ? await registry.deliveryWriteOrBusy(stopWrite("registry.terminateInactiveStructuredHost"), () => {
          if (explicit && (!stillAuthorized() || !matchesAdmission(readExplicitEntry()))) return false;
          if (providerRecovery?.launchId && !idleAuthority()) return false;
          return registry.terminateInactiveStructuredHost(killConversation, expectedKey);
        })
        : false;
      if (terminated) await endReleasedScopes();
      else {
        // An explicit kill does not depend on idle/severed-turn evidence. A
        // launch host can be alive without a transport owned by this process.
        // Use the recorded process fence and the existing tree termination
        // ladder, then let the durable kill boundary cancel its queued prompt.
        const read = () => structuredHostKillRefFromRegistry(expectedKey, {
          snapshot: () => registry.startupHostSnapshot(expectedKey), conversationId: killConversation,
        });
        const built = read();
        if (!built.ok || built.ref.conversationId !== conversationId) return false;
        const ref = built.ref;
        const targetEntry = registry.hostEntry(expectedKey);
        const targetScope = recordedAgentScope(targetEntry?.structuredHost);
        const targetClaimEpoch = targetEntry?.claimEpoch;
        const authorize = (): { status: 409; error: string } | null => {
          const current = read();
          const entry = registry.hostEntry(expectedKey);
          if (!stillAuthorized() || !matchesAdmission(entry) || !current.ok || entry?.host || entry?.claimEpoch !== targetClaimEpoch
            || !sameAgentScope(recordedAgentScope(entry?.structuredHost), targetScope) || current.ref.conversationId !== conversationId
            || current.ref.pid !== ref.pid || current.ref.startIdentity !== ref.startIdentity
            || current.ref.bootEpoch !== ref.bootEpoch) {
            return { status: 409, error: "structured kill target changed before termination" };
          }
          if (branchSharesRootHost(registry, registry.conversation(conversationId as ViewerConversationId))) {
            return { status: 409, error: BRANCH_SHARED_HOST_ERROR };
          }
          if (!idleAuthority()) return { status: 409, error: "idle-retirement-deferred" };
          return null;
        };
        const refusal = authorize();
        if (refusal) throw new Error(refusal.error);
        const retirementEntry = registry.hostEntry(expectedKey);
        const retirementCustody = retirementEntry ? {
          claimEpoch: retirementEntry.claimEpoch,
          claimOwner: retirementEntry.claimOwner,
          writerClaimEpoch: retirementEntry.structuredHost?.writerClaimEpoch ?? null,
          process: recordedScopeProcess(retirementEntry.structuredHost),
        } : null;
        const outcome = await terminateStructuredHostTree(ref, {
          stopOrigin: { path: onlyIfIdle ? "idle-delivery-retirement" : "delivery-kill-action", operationId: authority?.operationId ?? explicit?.operationId ?? conversationId },
          ...(explicit?.deadlineAt != null ? { fenceWaitMs: Math.min(3_000, Math.max(0, explicit.deadlineAt - Date.now())) } : {}),
          orphanAlarmRegistry: registry,
          retainedSurvivors,
          scope: targetScope,
          registryCustody: retirementCustody,
          authorize,
          onFirstEffect: explicit?.onFirstEffect,
          ...(onlyIfIdle ? { authorizeAsync: async () => await durableAuthority()
            ? null : { status: 409 as const, error: "idle-retirement-authority-lost" } } : {}),
          keepReleasedScopes: Boolean(onlyIfIdle),
          // The automatic path uses the signal ladder's synchronous authority
          // recheck rather than the operator's unconditional release method.
          ...(onlyIfIdle ? { terminateOwnedHost: async () => false } : {}),
          persistCapturedTree: identities => registry.deliveryWriteOrBusy(stopWrite("registry.controller-stop-capture"), () => {
            if (authorize()) return false;
            const current = registry.hostEntry(expectedKey);
            if (!current || current.claimOwner !== retirementCustody?.claimOwner || current.claimEpoch !== retirementCustody?.claimEpoch
              || current.structuredHost?.writerClaimEpoch !== retirementCustody?.writerClaimEpoch) return false;
            controllerCapture = registry.captureStructuredTerminationSurvivors(expectedKey, ref, identities, CONTROLLER_STOP_SOURCE);
            if (controllerCapture && onlyIfIdle) {
              const entry = registry.hostEntry(expectedKey)!;
              capturedRetirement = { root: ref, claimEpoch: entry.claimEpoch };
            }
            return controllerCapture !== null;
          }),
          /* Refused before its first signal, this kill ended nothing: the host
             keeps running and owes the row no capture. Left behind, the capture
             reads as a stopped host's survivors that may still run, refuses the
             host's own writes, and holds every later stage of its lane (lane
             376bce9c, 2026-10-20). */
          withdrawCapturedTree: async () => {
            const capture = controllerCapture;
            if (!capture) return;
            const withdrawn = await registry.deliveryWriteOrBusy(stopWrite("registry.controller-stop-withdraw"),
              () => registry.withdrawStructuredTerminationSurvivors(expectedKey, ref, capture, CONTROLLER_STOP_SOURCE));
            if (!withdrawn) return;
            controllerCapture = null;
            capturedRetirement = null;
          },
          retireRegistryEntry: (key, expected, confirmed, custody, confirmedScope) =>
            registry.deliveryWriteOrBusy(stopWrite("registry.controller-stop-settle"),
              () => registry.terminateStructuredHost(key, expected, confirmed, custody, confirmedScope)),
        });
        if (!outcome.ok) {
          if (outcome.terminationStarted && outcome.survivors.length > 0) {
            (await registry.deliveryWriteOrBusy(stopWrite("registry.recordStructuredTerminationSurvivors"), registry.recordStructuredTerminationSurvivors.bind(registry, expectedKey, ref, outcome.survivors)));
          }
          throw new Error(outcome.error);
        }
        /* terminateStructuredHostTree already retires the exact row after it
           verifies every captured process identity has exited. */
        terminated = "current";
      }
      if (!terminated) return false;
      await state.detachRetiredActiveHost?.(expectedKey);
      await settleKilledLaunches();
      if (terminated === "current") await refreshCurrentProjection(conversationId);
      return true;
    },
    () => scheduleAutomaticRetry(),
    async (conversationId, admission = {}) => {
      if (!conversationId.startsWith("conversation_")) return false;
      const conversation = registry.conversation(conversationId as `conversation_${string}`);
      const generation = conversation?.generations.at(-1);
      if (!conversation || !generation) return false;
      if (admission.operationId && !admission.operationId.startsWith("spawn_message_")) {
        const reason = deadStageHostReason(registry, conversation.id, generation.path, generation.id);
        if (reason) throw new StructuredStageHostGoneError(reason);
      }
      let startupAdmission: Pick<import("./structuredRecovery").StructuredRecoveryRequest,
        "admissionGuard" | "authorityGuard" | "acceptSuccessorClaim"> = {};
      if (startupPending && !startupRecoveryReady) {
        if (!startupRecipientGuards.has(conversation.id) && startupRecipientGuards.size >= 256) {
          throw new (await import("./structuredRecovery")).StructuredRecoveryHeldForUpdateError("recipient startup preparations are at capacity");
        }
        const { prepareStructuredStartupRecipient } = await import("./startup");
        const prepared = await prepareStructuredStartupRecipient(registry, conversation.id, undefined, admission.operationId);
        prepared.admissionGuard();
        startupAdmission = prepared;
        startupRecipientGuards.set(conversation.id, { check: prepared.admissionGuard, refreshForRetry: prepared.refreshForRetry });
      }
      /* Startup holds this row until its restart cut evidence is decided:
         the message stays queued and recovery is asked again. Recovery
         refuses the row itself for every other caller; this answers the
         queue before a transport or a candidate is even looked up. */
      if (restartCutEvidenceHolds(sessionKeyId({ engine: conversation.engine, sessionId: generation.id }))) {
        throw new (await import("./structuredRecovery")).StructuredRecoveryHeldForUpdateError(
          "recovery is held until the conversation's restart cut evidence is decided",
        );
      }
      const recover = dependencies.recover
        ?? (await import("./structuredRecovery")).recoverDeadStructuredConversation;
      const recovered = await recover({
        path: generation.path,
        conversationId: conversation.id,
        ...(startupPending ? { reconnectLiveHost: true } : {}),
        ...admission,
        ...startupAdmission,
      }, {
        registry,
        client,
        requestDeliveryDrain: requestDrain,
      });
      if (startupPending && recovered?.admissionGuard && (recovered.spawned || recovered.reconnected)) {
        startupRecipientGuards.set(conversation.id, {
          check: recovered.admissionGuard, refreshForRetry: startupRecipientGuards.get(conversation.id)?.refreshForRetry,
        });
      }
      return recovered?.spawned === true || recovered?.reconnected === true;
    },
    (effect, ownership) => applyStructuredReconfigure(effect, {
      ...dependencies.reconfigure,
      registry,
      ownsOperation: ownership.isCurrent,
      ...(ownership.carriedSends ? { carriedSends: ownership.carriedSends } : {}),
      ...(dependencies.reconfigure?.reconfigureLiveHost ? {} : {
        reconfigureLiveHost: async (key, settings) => {
          const live = hosts.get(sessionKeyId(key));
          if (!live || typeof live.reconfigure !== "function") return false;
          let health;
          try { health = await live.health(); }
          catch { return false; }
          if (health.status !== "idle" || health.activeTurnRef !== null || health.sessionKey !== key.sessionId) return false;
          await live.reconfigure(settings);
          return true;
        },
      }),
    }),
    (conversationId) => registry.agentStateRead((file, antigravityStates) => {
      const id = resolveConversationAlias(file, conversationId as ViewerConversationId);
      const conversation = file.conversations[id];
      const generation = conversation?.generations.at(-1);
      if (!conversation || !generation) return null;
      const entry = file.entries[sessionKeyId({ engine: conversation.engine, sessionId: generation.id })];
      if (!entry || entry.artifactPath !== generation.path) return null;
      const projection = controlProjectionForEntry(file, entry, id, antigravityStates);
      const process = projection?.facts.process;
      const turn = projection?.facts.turn;
      if (!process?.determined || process.value.status !== "dead" || !turn?.determined) return null;
      return turn.value.state === "open" ? "the process owning the open turn ended" : "the recorded host ended after its turn settled";
    }),
    (conversationId) => conversationId.startsWith("conversation_")
      && branchSharesRootHost(registry, registry.conversation(conversationId as `conversation_${string}`))
      ? BRANCH_SHARED_HOST_ERROR
      : null,
    dependencies.queueTiming,
  );
  // Accepted delivery belongs to this queue's lifetime. Publication may have
  // scheduled its wake inside a controller pass that has since expired.
  const drainWake = new DeliveryWake(() => { if (!stopped) void generalDrain(); });
  let runningGeneralDrain: Promise<void> | null = null;
  let followingGeneralDrain: { preceding: Promise<void>; run: Promise<void> } | null = null;
  let generalWakeOwed = false;
  const generalDrain = (afterAdmission = false, freshAdmission = false): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (runningGeneralDrain) {
      if (!afterAdmission) { generalWakeOwed = true; return runningGeneralDrain; }
      const preceding = runningGeneralDrain;
      if (followingGeneralDrain?.preceding === preceding) return followingGeneralDrain.run;
      // A peer that starts after the preceding owner is already a valid next
      // read. Join it instead of chaining another barrier behind every peer.
      const run = preceding.catch(() => undefined).then(() => generalDrain(false, freshAdmission))
        .finally(() => { if (followingGeneralDrain?.run === run) followingGeneralDrain = null; });
      followingGeneralDrain = { preceding, run };
      return run;
    }
    runningGeneralDrain = withoutOperationLease(() => Promise.resolve().then(() =>
      withViewerOperation("runtime.delivery-wake", () => drainWithRetry(afterAdmission, freshAdmission)),
    )).finally(() => {
      runningGeneralDrain = null;
      if (generalWakeOwed && !stopped) { generalWakeOwed = false; scheduleDrain(); }
    });
    return runningGeneralDrain;
  };
  let settleTimer: ReturnType<typeof setInterval> | null = null;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let settlementSweepTimer: ReturnType<typeof setInterval> | null = null;
  let drainBackoffMs = DELIVERY_DRAIN_COALESCE_MS;
  let stopped = false;
  let guarding: Promise<void> | null = null;
  let diagnosedGuard: Promise<void> | null = null;
  let nextGuardLogAt = 0;
  let suppressedGuardFailures = 0;
  const guardHosts = () => {
    if (!registry.quotaObservations("codex").some(row => accountCreditGuardBlock("codex", row.accountId, row.limits))) {
      guardHostPage.reset();
      return [];
    }
    return guardHostPage.next().flatMap(([id, host]) => {
      const registration = registrations.get(id);
      return registration?.host === host ? [{ key: registration.key, host }] : [];
    });
  };
  const enforceGuard = (onlyIfChanged = false) => guarding ??= enforceAccountCreditGuard(registry,
    guardHosts,
    async (key, host) => hosts.get(sessionKeyId(key)) === host
      && (await state.terminateActiveHost?.(key) ?? false),
    (id, since) => hasRuntimeSwitchKill(client, id, since, [], true), async request => {
      const { enqueueStructuredMessage } = await import("./structuredMessageDelivery");
      const authorize = () => {
        if (stopped || state.activeQueue !== queue) throw new StructuredSendRefusedError("delivery controller changed during credit-guard recovery");
      };
      const authorizeRecovery = () => { authorize(); request.recoveryAuthorityGuard?.(); };
      return enqueueStructuredMessage({ ...request, admissionGuard: authorize, recoveryAuthorityGuard: authorizeRecovery }, { enabled: () => true,
        registry: () => registry, client: () => client, recover: dependencies.recover, kick: requestDrain,
        authorizeDispatch: authorizeRecovery, interruptionContinuation: true });
    }, { onlyIfChanged: onlyIfChanged && !guardHostPage.pending }).finally(() => {
      guarding = null;
      if (guardHostPage.pending && !stopped && state.activeQueue === queue) scheduleDrain();
    });
  const enforceGuardWithDiagnostic = (onlyIfChanged = false): Promise<void> => {
    if (diagnosedGuard) return diagnosedGuard;
    const run = Promise.resolve().then(() => enforceGuard(onlyIfChanged)).then(undefined, error => {
      if (!stopped && state.activeQueue === queue) {
        const now = performance.now();
        if (nextGuardLogAt === 0 || now >= nextGuardLogAt) {
          controllerDiagnosticError("[structured delivery] paid-credit guard retry pending",
            nextGuardLogAt === 0 ? error : { suppressedFailures: suppressedGuardFailures });
          nextGuardLogAt = now + GUARD_RETRY_LOG_INTERVAL_MS;
          suppressedGuardFailures = 0;
        } else suppressedGuardFailures++;
      }
      throw error;
    }).finally(() => { if (diagnosedGuard === run) diagnosedGuard = null; });
    diagnosedGuard = run;
    return run;
  };
  const scheduleDrain = (delayMs = DELIVERY_DRAIN_COALESCE_MS): boolean => !stopped && drainWake.schedule(delayMs);
  const drainWithRetry = async (afterAdmission = false, freshAdmission = false, conversationId?: string, operationId?: string): Promise<void> => {
    if (stopped) return;
    let guardFailed = false;
    try {
      if (!startupPending) {
        try { await enforceGuardWithDiagnostic(); }
        catch (error) { guardFailed = true; throw error; }
      }
      if (freshAdmission && conversationId) await queue.drainFreshAdmission(conversationId, operationId);
      else if (afterAdmission) await queue.drainAfterAdmission(freshAdmission);
      else await queue.drain();
      if (!freshAdmission || !conversationId) drainBackoffMs = DELIVERY_DRAIN_COALESCE_MS;
    } catch (error) {
      if (stopped) return;
      if (state.activeQueue === queue) {
        const message = error instanceof Error ? error.message : String(error);
        state.lastDrainError = (message.trim() || "structured delivery drain failed").slice(0, 240);
      }
      const retryMs = freshAdmission && conversationId ? DELIVERY_DRAIN_COALESCE_MS : drainBackoffMs;
      const retryScheduled = scheduleDrain(retryMs);
      if (retryScheduled && (!freshAdmission || !conversationId)) {
        drainBackoffMs = Math.min(retryMs * 2, DELIVERY_DRAIN_MAX_BACKOFF_MS);
      }
      if (!guardFailed) controllerDiagnosticError(
          retryScheduled
            ? "[structured delivery] queue drain failed; retry scheduled"
            : "[structured delivery] queue drain failed; retry already pending",
          error,
        );
      if (operationId) throw error;
    }
  };
  requestDrain = () => {
    if (state.activeQueue === queue) scheduleDrain();
  };
  const wakeRecipient = (conversationId: string) => {
    if (stopped || superseded()) return;
    void queue.wakeConversation(conversationId).catch(() => scheduleDrain());
  };
  scheduleAutomaticRetry = () => {
    if (state.activeQueue === queue) scheduleDrain(DELIVERY_DRAIN_MAX_BACKOFF_MS);
  };
  const registrations = new Map<string, HostRegistration>();
  const inheritedRetries = new Map<string, ReturnType<typeof setTimeout>>();
  // An accepted append can outlive both its registration and a queue swap.
  // Keep the per-key tail until the last write settles across generations.
  // Another registry can hold the same session key and owes it no order.
  const registryChains = state.publishChains ??= new Map<string, Map<string, Promise<void>>>();
  const publishChains = registryChains.get(registry.filename) ?? new Map<string, Promise<void>>();
  registryChains.set(registry.filename, publishChains);
  // An explicit retry reports its own error. The next writer only waits for
  // settlement, so one refused append cannot poison a resumed conversation.
  const sequencePublication = <T>(key: string, write: () => Promise<T>): Promise<T> => {
    const result = (publishChains.get(key) ?? Promise.resolve()).then(write);
    const clear = () => {
      if (publishChains.get(key) === tail) publishChains.delete(key);
    };
    const tail = result.then(clear, clear);
    publishChains.set(key, tail);
    return result;
  };
  const projectionEpoch = crypto.randomUUID();
  let projectionRevision = 0;
  /**
   * One registration's republish, and what it proves about its conversation.
   *
   * `conversationId` is set whenever this registration IS the conversation's
   * current host — whether or not a projection was published — because a live
   * registration speaks for its conversation and the derived fallback below
   * must not overwrite it. `published` is the narrower answer to "did a
   * projection actually go out", which is what a single-host republish
   * reports to its caller.
   */
  const publishRegistration = async (
    registration: StructuredDeliveryHost,
  ): Promise<{ conversationId: string | null; published: boolean }> => {
    const unclaimed = { conversationId: null, published: false } as const;
    const entry = entryForHost(registry, registration);
    if (!entry) return unclaimed;
    const conversationId = conversationIdForEntry(registry, entry);
    if (!conversationId) return unclaimed;
    const conversation = registry.conversation(conversationId as `conversation_${string}`);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation) return unclaimed;
    if (sessionKeyId({ engine: conversation.engine, sessionId: generation.id }) !== sessionKeyId(registration.key)) return unclaimed;
    /* The host's own state, kept as evidence like every other read in this
       path (#1131). Letting it throw was a conversion of the worst shape: the
       exception answered for the WHOLE loop below, so ONE host that could not
       be read cost every other host its republish AND failed the caller — a
       kill whose host this controller had already retired came back reported
       as un-terminated and was requeued. Unreadable publishes nothing and
       claims the conversation, which leaves the projection exactly as it
       stands: a state nobody read is not published, and it does not invite the
       derived fallback to declare a live host unhosted either. */
    const hostState = await readEvidence(
      () => registration.host.health(),
      "structured host state is unavailable",
    );
    if (!hostState.readable) {
      controllerDiagnosticError("[structured delivery] host state unavailable; projection left as published", {
        conversationId,
        reason: hostState.reason,
      });
      return { conversationId, published: false };
    }
    projectionRevision += 1;
    await publishHostState(
      client,
      registry,
      registration,
      hostState.value,
      `projection:${projectionEpoch}:${projectionRevision}`,
    );
    return { conversationId, published: true };
  };
  const republishRegistration = (registration: HostRegistration) =>
    sequencePublication(sessionKeyId(registration.key), () => publishRegistration(registration));
  const republishCurrentHosts = async (): Promise<Set<string>> => {
    const republished = new Set<string>();
    for (const registration of registrations.values()) {
      const { conversationId } = await republishRegistration(registration);
      if (conversationId) republished.add(conversationId);
    }
    return republished;
  };
  const publishCurrentFallback = async (
    conversationId: string,
    current?: RuntimeSession,
    expectedSessionRevision?: number,
  ): Promise<void> => {
    const projection = registrySessionProjection(registry, conversationId);
    if (!projection) return;
    const { producerKind, entryUpdatedAt: _entryUpdatedAt, ...payload } = projection;
    if (current
      && current.sessionKey.engine === payload.sessionKey.engine
      && current.sessionKey.sessionId === payload.sessionKey.sessionId
      && current.hostKind === payload.hostKind
      && current.host === payload.host
      && current.turn === payload.turn
      && current.provenance === payload.provenance
      && current.accountId === payload.accountId
      && current.parentConversationId === payload.parentConversationId
      && current.cwd === payload.cwd
      && current.artifactPath === payload.artifactPath
      && current.activeTurnId === null
      && (current.writerClaim ?? null) === null) return;
    projectionRevision += 1;
    const event: RuntimeEventInput = {
      scope: { type: "session", id: conversationId },
      kind: "session-status",
      producer: {
        kind: producerKind,
        eventKey: `projection:${projectionEpoch}:${projectionRevision}`,
      },
      payload,
    };
    if (expectedSessionRevision === undefined) await client.append(event);
    else {
      if (!client.appendSessionFenced) throw new Error("runtime host session fence is unavailable");
      await client.appendSessionFenced({ ...event, expectedSessionRevision });
    }
  };
  /* A release changes one conversation's projection, and only the host of its
     current generation can speak for it, so that one host is republished.
     Republishing every registered host, one health read and one journal write
     each, added 10.7 to 19.1 s to each account switch on production and made a
     kill take 16 to 32 s with 13 to 17 hosts registered (2026-10-07). A
     release whose conversation is unknown still republishes them all. */
  const refreshCurrentProjection = async (conversationId: string | null): Promise<void> => {
    if (!conversationId) {
      await republishCurrentHosts();
      return;
    }
    const conversation = conversationId.startsWith("conversation_")
      ? registry.conversation(conversationId as `conversation_${string}`)
      : null;
    const generation = conversation?.generations.at(-1);
    const current = conversation && generation
      ? registrations.get(sessionKeyId({ engine: conversation.engine, sessionId: generation.id }))
      : undefined;
    const hosted = current ? (await republishRegistration(current)).conversationId === conversationId : false;
    if (!hosted) await publishCurrentFallback(conversationId);
  };
  /* Closes the turns nothing else can close (#2515). A session row is written
     by the host that runs the turn, so a row whose host died with this Viewer
     keeps `running` until something republishes it, and nothing did: every
     path that ends a host clears the registry row's host columns, the startup
     pass below publishes only rows that still have them, and the reaper ends
     dead hosts from a sidecar process that publishes no projections at all.
     Such a row then read as an open turn for as long as it existed, and the
     update drain counted it.

     The registry row alone decides, whatever the session row's age: a
     conversation the registry proves hostless has no process that could finish
     the turn, so the registry's verdict is published over the stale one. A row
     served by a host registered here is left alone.

     It runs on this controller's own timer, in the one process that publishes
     projections, and stays out of startup: each ended row costs one keyed
     session read, and startup's budget has no room for a thousand of them.

     One reading never settles a row for good. The journal takes a session row
     from its own writers, on no schedule the registry knows of, so a row that
     was absent or closed when it was read can be published open afterwards
     with the registry row untouched. Rows not read yet go first, newest
     first; the rest of each sweep's batch reads again the rows read longest
     ago, so every ended row is asked about in turn and a sweep never makes
     more than its batch of reads.

     The verdict is old by the time it is written: reading the session row is
     awaited, and so is the write. A launch can take the conversation in
     either gap, and its host then publishes its own turn. So the registry row
     is read again after the session row, and the write names the revision of
     the session row it read, which the journal compares in the transaction
     that records it. A row that gained an owner, or a session row that moved,
     is left to the next sweep. The write uses a dedicated fenced RPC: a host
     from before this fence rejects it, so a new web generation never settles
     through an incumbent's ordinary append. After host succession the next
     sweep retries through the same socket, with no cached capability verdict. */
  const settledRows = new Map<string, { endedAt: string; sweep: number; replayPending?: boolean }>();
  let settleSweep = 0;
  const settleHostlessSessions = async (onlyConversationId?: string, idleLaunchId?: string): Promise<number> => {
    if (superseded() || !client.appendSessionFenced) return 0;
    /* Selection only: every row is read again by key below. A whole snapshot
       here was one 0.3 s slice per sweep on retained history. */
    const registrySnapshot = await registry.prepareReadOnlySnapshot(AbortSignal.timeout(30_000), { recoveryIndexes: false });
    if (superseded()) return 0;
    const hostless = hostlessConversations(registrySnapshot);
    for (const id of settledRows.keys()) if (!hostless.has(id)) settledRows.delete(id);
    const candidates = [...hostless].filter(([id, row]) => (!onlyConversationId || id === onlyConversationId)
      && !registrations.has(row.key));
    const unread = candidates
      .filter(([id, row]) => settledRows.get(id)?.endedAt !== row.endedAt)
      .sort((left, right) => right[1].endedAt.localeCompare(left[1].endedAt))
      .slice(0, HOSTLESS_SETTLE_BATCH);
    const again = candidates
      .filter(([id, row]) => settledRows.get(id)?.endedAt === row.endedAt)
      .sort((left, right) => settledRows.get(left[0])!.sweep - settledRows.get(right[0])!.sweep)
      .slice(0, HOSTLESS_SETTLE_BATCH - unread.length);
    const pending = [...unread, ...again];
    if (pending.length === 0) return 0;
    settleSweep += 1;
    /* A client with no keyed read answers from one snapshot. Only the axes
       are read, so the voice bodies stay in the journal. */
    let listed: Map<string, RuntimeSession> | null = null;
    if (!client.readSession) {
      if (typeof client.snapshot !== "function") return 0;
      try {
        const runtime = await client.snapshot(undefined, { voiceBodiesFor: [] });
        listed = new Map((runtime.sessions ?? []).map((session) => [session.conversationId, session]));
      } catch { return 0; }
    }
    let settled = 0;
    for (const [conversationId, row] of pending) {
      if (superseded()) break;
      const entry = registry.hostEntry(row.key);
      /* The reaper can end a row between startups. Its output is owed from then
         on. A replay that has to wait does not keep the turn open meanwhile. */
      const replay = entry && (settledRows.get(conversationId)?.replayPending || entry.structuredHost?.replayOwed)
        ? await sequencePublication(row.key, () => tryReplay(entry, conversationId, () => {})) : null;
      if (superseded()) break;
      if (replay === "owed") settledRows.set(conversationId, { endedAt: row.endedAt, sweep: settleSweep, replayPending: true });
      let session: RuntimeSession | null;
      /* A read that failed says nothing: the row is asked about again on the
         next sweep, and the rest of this one is left for then too. */
      try { session = listed ? listed.get(conversationId) ?? null : await client.readSession!({ conversationId }); }
      catch { break; }
      const current = hostlessConversationEvidence(registry.conversationRetentionSnapshot(conversationId), conversationId);
      if (!current || current.key !== row.key || current.endedAt !== row.endedAt || registrations.has(row.key)) continue;
      const failedLaunch = idleLaunchId ? registry.spawnReceipt(idleLaunchId) : null;
      const launchOwnsIdleProjection = !!failedLaunch && failedLaunch.state === "failed"
        && failedLaunch.conversationId === conversationId && failedLaunch.key
        && session?.host === "hosted" && sessionKeyId(session.sessionKey) === row.key;
      if (session && (sessionClaimsOpenTurn(session) || launchOwnsIdleProjection)) {
        /* A write the journal refused or never received settles nothing, as
           a failed read does. */
        try { await publishCurrentFallback(conversationId, session, session.revision); }
        catch { break; }
        settled += 1;
      }
      if (replay !== "owed") settledRows.set(conversationId, { endedAt: row.endedAt, sweep: settleSweep });
      if (replay === "done") await settleReplay(entry!);
    }
    return settled;
  };
  /* Taking a seat and giving one up are the only two writers of a host's
     lifecycle, and each writes both of its indexes — what a delivery resolves
     the host from, and the record that owns it — in one step. Every entry of
     one map therefore has its counterpart in the other at every yield point;
     splitting those writes is what let a carried-over host resolve with no
     registration behind it (#1191). */
  const seatRegistration = (key: string, registration: HostRegistration): void => {
    registrations.set(key, registration);
    hosts.set(key, registration.host);
  };
  /* Claiming a seat is one indivisible step, taken before anything awaits: it
     leaves both maps, cancels the registration still in flight behind it and
     drops its retry. A second release, a termination and that registration all
     decide what to do from this one record, so exactly one caller can end a
     host's lifecycle and exactly one releases it (#1191). */
  const takeRegistration = (key: string, host?: EngineHost): HostRegistration | null => {
    const registered = registrations.get(key);
    if (!registered || (host !== undefined && registered.host !== host)) return null;
    registered.cancelled = true;
    registered.stopWatchingReap?.();
    registrations.delete(key);
    hosts.delete(key);
    permissionGuard.forget(key);
    const retry = inheritedRetries.get(key);
    if (retry !== undefined) {
      clearTimeout(retry);
      inheritedRetries.delete(key);
    }
    return registered;
  };
  const detachRegistration = async (key: string, registered: HostRegistration): Promise<void> => {
    const discardedEntry = entryForHost(registry, registered);
    const conversationId = discardedEntry ? conversationIdForEntry(registry, discardedEntry) : null;
    registry.invalidateAccountCreditGuard();
    registered.attachment?.unsubscribe();
    await registered.attachment?.stopEvents();
    const pendingPublications = publishChains.get(key);
    if (pendingPublications) {
      await pendingPublications;
      if (publishChains.get(key) === pendingPublications) publishChains.delete(key);
    }
    await refreshCurrentProjection(conversationId);
  };
  const unregisterHost = async (key: string, host: EngineHost): Promise<void> => {
    const registered = takeRegistration(key, host);
    if (registered) {
      await detachRegistration(key, registered);
    }
  };
  /* This generation no longer owns the publication: a swap installed a
     successor and retired it, or it was retired outright. */
  const superseded = (): boolean => stopped || state.activeQueue !== queue;
  /* A registration that started here and resumed after a swap must not commit
     into maps the retirement already cleared: the successor would not know the
     host while the caller was told it is live (#1191). Re-drive the item
     through whoever owns the publication now; with nobody owning it, the
     caller learns the controller is unavailable and can retry. */
  const registerThroughSuccessor: RegisterStructuredDeliveryHost = async (item, ownsOperation, ownsStartupHost, stagedLaunchId) => {
    const successor = state.registerActiveHost;
    if (!successor || successor === register) throw new StructuredDeliveryControllerUnavailableError();
    return await successor(item, ownsOperation, ownsStartupHost, stagedLaunchId);
  };
  const register: RegisterStructuredDeliveryHost = async (item, ownsOperation, ownsStartupHost, stagedLaunchId) => {
    // Even the first ownership check can yield to another claim.
    const initialEntry = entryForHost(registry, item);
    if (item.writerEpoch === undefined) item = { ...item, writerEpoch: initialEntry?.structuredHost?.writerClaimEpoch ?? null };
    if ((ownsOperation && !await ownsOperation()) || ownsStartupHost?.() === false) return async () => {};
    if (superseded()) return await registerThroughSuccessor(item, ownsOperation, ownsStartupHost, stagedLaunchId);
    const key = sessionKeyId(item.key);
    const current = registrations.get(key);
    const publicationEntry = ownsOperation ? entryForHost(registry, item) : initialEntry;
    if (item.writerEpoch != null && publicationEntry?.structuredHost?.writerClaimEpoch !== item.writerEpoch) return async () => {};
    if (item.mcpOwner === undefined) item = { ...item, mcpOwner: viewerMcpOwnerForEntry(publicationEntry ?? undefined) };
    if (item.custody === undefined) item = { ...item, custody: structuredHostCustody(publicationEntry) };
    const pending = !current && publishChains.get(key);
    if (pending) {
      // Automatic retirement leaves the terminal projection draining. Pin
      // our epoch before waiting, then recheck the seat and ownership.
      await pending;
      return register(item, ownsOperation, ownsStartupHost, stagedLaunchId);
    }
    /* The same host under the same key either already holds a registration of
       this generation, with nothing left to do, or holds a carried-over seat
       this call is filling in. Any other host under that key is replaced. */
    const seat = current && current.host === item.host ? current : null;
    if (seat?.attachment) return async () => {};
    if (current && !seat) {
      if (current.custody && item.custody && matchesStructuredHostCustody(item.custody, publicationEntry)
        && !matchesStructuredHostCustody(current.custody, publicationEntry)) {
        // The successor can own the same native listener. Disconnect only
        // the predecessor adapter before removing its event subscription.
        (current.host as IdentityBoundEngineHost).detachAfterStartupCustodyLoss?.();
      }
      await unregisterHost(key, current.host);
      if (ownsStartupHost?.() === false) return async () => {};
    }
    /* The seat was given up while this registration was in flight — released,
       terminated, replaced, or filled in by another call. Its lifecycle ended
       there, so this call must not commit: the host would come back after its
       caller was told it was gone (#1191). */
    const abandoned = (): boolean => registrations.get(key) !== (seat ?? undefined)
      || (seat !== null && (seat.cancelled || seat.attachment !== null));
    const replaced = () => item.writerEpoch != null
      && entryForHost(registry, item)?.structuredHost?.writerClaimEpoch !== item.writerEpoch;
    const initialState = await item.host.health();
    if (abandoned()) return async () => {};
    if ((ownsOperation && !await ownsOperation()) || ownsStartupHost?.() === false) return async () => {};
    const publicationConversationId = publicationEntry
      ? conversationIdForEntry(registry, publicationEntry)
      : null;
    const launchId = stagedLaunchId && stagedLaunchId === publicationEntry?.structuredHostOperationId ? stagedLaunchId : null;
    const ownsLaunchWriter = () => {
      if (!launchId || !publicationEntry || superseded() || abandoned()) return false;
      const snapshot = registry.spawnRecoverySnapshot([launchId]);
      const receipt = snapshot.receipts[launchId];
      const current = snapshot.entries[key];
      const originalProcess = publicationEntry.structuredHost?.process;
      const process = current?.structuredHost?.process;
      return receipt?.state === "path-pending" && receipt.conversationId === publicationConversationId
        && !!receipt.key && sessionKeyId(receipt.key) === key
        && receipt.artifactPath === publicationEntry.artifactPath && current?.artifactPath === receipt.artifactPath
        && current.structuredHostOperationId === launchId
        && current.claimOwner === publicationEntry.claimOwner && current.claimEpoch === publicationEntry.claimEpoch
        && current.structuredHost?.writerClaimEpoch === item.writerEpoch
        && (originalProcess ? !!process && sameRecordedProcessIdentity(originalProcess, process) : !process);
    };
    let acknowledgedEventCursor = 0;
    if (publicationConversationId) {
      /* A transport failure leaves durable acknowledgement unknown. Pause the
         clean registration attempt so startup retry can try again after the
         control plane recovers; replaying the whole engine ledger here can
         saturate the Viewer loop and keep the runtime response unread. */
      try {
        acknowledgedEventCursor = await client.producerCursor(
          runtimeHostKindForEngine(item.key.engine),
          `engine-host:${key}:`,
        );
      } catch (error) {
        if (isRuntimeHostTransportFailure(error)) throw error;
        controllerDiagnosticError("[structured delivery] producer cursor unavailable; replaying host events");
      }
    }
    if (abandoned()) return async () => {};
    // Order the first append and its acknowledgement with later writers.
    // Re-enter through a successor only after leaving the shared chain.
    const attached = await sequencePublication(key, async () => {
      if ((ownsOperation && !await ownsOperation()) || ownsStartupHost?.() === false
        || abandoned() || replaced()) return async () => {};
      if (superseded()) return null;
      await publishHostState(client, registry, item, initialState, undefined,
        launchId ? { id: launchId, ownsWriter: ownsLaunchWriter } : undefined);
      const owned = !ownsOperation || await ownsOperation();
      // Recheck even an originally empty seat synchronously with installation.
      if (abandoned() || replaced()) return async () => {};
      if (superseded()) return null;
      if (!owned || ownsStartupHost?.() === false) {
        if (!launchId) {
          // No other registration can have landed here. Do not enqueue a
          // republish behind our own write while restoring the previous seat.
          if (seat) await publishRegistration(seat);
          else if (publicationConversationId) await publishCurrentFallback(publicationConversationId);
          return () => refreshCurrentProjection(publicationConversationId);
        }
        const restoreLaunch = async () => {
          if (!publicationConversationId || !client.readSession || !client.appendSessionFenced || !ownsLaunchWriter()) return;
          const session = await client.readSession({ conversationId: publicationConversationId });
          if (!ownsLaunchWriter() || !session || sessionKeyId(session.sessionKey) !== key
            || !publicationEntry?.claimOwner
            || session.writerClaim !== `${publicationEntry.claimOwner}:${item.writerEpoch}`) return;
          await publishCurrentFallback(publicationConversationId, session, session.revision);
        };
        await restoreLaunch().catch(() => {
          controllerDiagnosticError("[structured delivery] refused host projection could not be restored");
        });
        return restoreLaunch;
      }
      if (launchId && !ownsLaunchWriter()) throw new Error("staged launch writer changed before host registration");
      return attachRegistration(key, item, seat, initialState, acknowledgedEventCursor, launchId, publicationConversationId);
    });
    return attached ?? registerThroughSuccessor(item, ownsOperation, ownsStartupHost, stagedLaunchId);
  };

  // Keep the publication guards out of the long-lived subscription scope.
  // A startup guard closes over every other host and the pass's snapshot.
  const attachRegistration = (
    key: string, item: StructuredDeliveryHost, seat: HostRegistration | null,
    initialState: HostState, acknowledgedEventCursor: number, launchId: string | null, publicationConversationId: string | null,
  ) => {
    const registration: HostRegistration = seat ?? { ...item, attachment: null, cancelled: false };
    const retire = () => {
      if (registrations.get(key) !== registration || !takeRegistration(key, item.host)) return;
      registration.attachment?.unsubscribe();
      announceHostReleased(item.host);
      // The child's stream closes after its last output. Let the pump drain it
      // and the queued projections finish. Persistence owns the claim and any
      // tree still holding the terminal checkpoint.
    };
    const observable = item.host as ObservableEngineHost;
    let deliveryState = deliveryStateKey(initialState);
    let awaitingAnswer = initialState.status === "attention";
    let projectedState = hostProjectionKey(initialState);
    let tail: { projection: string; cursors: number[] } | null = null;
    // A published host owns this ongoing projection work through its persisted
    // writer claim, which is checked again by each durable write.
    const unsubscribe = observable.onStateChange((state) => withoutOperationLease(() => {
      // onStateChange can synchronously replay an already reaped host. Wait
      // until the seat is installed, and check its identity again then.
      if (hostFinished(state)) queueMicrotask(retire);
      const nextDeliveryState = deliveryStateKey(state);
      if (nextDeliveryState !== deliveryState) {
        registry.invalidateAccountCreditGuard();
        // A publication failure must not withhold the engine's turn boundary.
        // The drain checks the current writer and host state before dispatch.
        deliveryState = nextDeliveryState;
        requestDrain();
        /* The recipient's own messages do not wait for the general pass, which
           lists every conversation and may be running already. */
        const resumed = awaitingAnswer && state.status === "active" && item.host.acceptsInputDuringTurn;
        awaitingAnswer = state.status === "attention";
        if (publicationConversationId && (state.status === "idle" || resumed)) wakeRecipient(publicationConversationId);
        if (publicationConversationId) wakeRecordedChecks(undefined, true, publicationConversationId);
      }
      const nextProjectedState = hostProjectionKey(state);
      if (!tail && nextProjectedState === projectedState) return;
      // Cursor advances can outrun a journal append. Only the cursor in the
      // producer key differs between equivalent publications. Keep those
      // retry opportunities in order without pinning a health report and a
      // promise chain for every delta. A different projection seals this run.
      if (tail?.projection === nextProjectedState) {
        tail.cursors.push(state.eventCursor);
        return;
      }
      const batch = { projection: nextProjectedState, cursors: [state.eventCursor] };
      tail = batch;
      void sequencePublication(key, async () => {
        try {
          if (batch.projection === projectedState) return;
          // The iterator also sees cursors added during a failed append.
          for (const eventCursor of batch.cursors) {
            try {
              await publishHostState(client, registry, item, eventCursor === state.eventCursor ? state : { ...state, eventCursor });
              projectedState = batch.projection;
              return;
            } catch {
              controllerDiagnosticError("[structured delivery] host state sync failed");
            }
          }
        } finally {
          if (tail === batch) tail = null;
        }
      });
    }));
    const entry = entryForHost(registry, item);
    const conversationId = entry ? conversationIdForEntry(registry, entry) : null;
    if (conversationId) permissionGuard.adopt(key, item.host, conversationId, initialState);
    /* Events are projected into a conversation. A host with none gets no
       stream: one attached and never read stayed subscribed for the host's
       life and kept a reference to every event it emitted after. */
    const events = conversationId
      ? coalesceReadyEngineDeltas(item.host.attach(acknowledgedEventCursor)[Symbol.asyncIterator](), conversationId)
      : null;
    let eventsStopped = false;
    // A reaped host has no seat to inherit. Its one reader follows the
    // journal across live swaps until EOF. Shutdown invalidates that lifetime
    // even if another queue binds before an outstanding append returns.
    const pumping = () => !eventsStopped && state.eventJournal === eventJournal;
    // The accepted host continues consuming its event stream after the
    // controller pass that published it has ended.
    withoutOperationLease(() => void (async () => {
      if (!conversationId || !events) return;
      const project = journalProjection(conversationId, key, item.key.engine);
      while (pumping()) {
        const next = await events.next();
        if (next.done || !pumping()) return;
        if (next.value.kind === "item" && next.value.deliveryEcho) {
          const echo = next.value.deliveryEcho;
          observeDeliveryEcho(progressStore, conversationId, echo, !echo.memberOperationIds || next.value.seq > initialState.eventCursor);
          for (const operationId of echo.memberOperationIds ?? [echo.operationId]) settleEcho(operationId);
        }
        /* Before the journal append, which retries for as long as the runtime
           host is away: a request nobody can answer is answered now. */
        if (!registration.cancelled) permissionGuard.observe(key, item.host, conversationId, next.value);
        const writes = project(next.value);
        let policyObserved = false;
        let policyErrorReported = false;
        while (pumping()) {
          try {
            // A busy lifecycle journal must retry with this durable item;
            // losing its alert must never advance the producer cursor.
            if (!policyObserved && entry?.key.engine === "codex" && entry.artifactPath) {
              observeCodexSubagentEvent(registry, entry.artifactPath, next.value);
            }
            policyObserved = true;
            for (const write of writes) {
              if (!pumping()) return;
              await eventJournal.client.append(write);
            }
            break;
          } catch {
            if (!pumping()) return;
            if (!policyObserved && !policyErrorReported) {
              controllerDiagnosticError("[structured delivery] native sub-agent policy observation could not be recorded; retrying");
              policyErrorReported = true;
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
          }
        }
      }
    })().catch(() => {
      if (pumping()) controllerDiagnosticError("[structured delivery] engine event sync failed");
    }));
    const stopEvents = async () => {
      if (eventsStopped) return;
      eventsStopped = true;
      void events?.return?.().catch(() => {});
    };
    /* The carried-over seat gains its attachment in place, so a concurrent
       registration of the same host sees a seat that is already filled in and
       stands down instead of installing a second subscription and pump. */
    registration.writerEpoch ??= item.writerEpoch;
    registration.mcpOwner ??= item.mcpOwner;
    registry.invalidateAccountCreditGuard();
    registration.stopWatchingReap?.();
    delete registration.stopWatchingReap;
    registration.attachment = { unsubscribe, stopEvents };
    seatRegistration(key, registration);
    const unpublished = unpublishedLaunchHosts.get(key);
    if (unpublished?.host === item.host) unpublished.forget();
    // File observers can wait for an invalidation. Delivery can use the
    // confirmed journal projection and registered writer immediately.
    if (launchId) invalidateStagedHostFiles(client);
    requestDrain();
    if (conversationId) wakeRecordedChecks(undefined, true, conversationId);
    return () => unregisterHost(key, item.host);
  };
  /* A carried-over host whose registration cannot commit yet — a producer-cursor
     transport fault, a control-plane blip — keeps its seat, so deliveries still
     resolve it. Left at that it would be a seat with no state subscription and
     no event pump: nothing wakes the queue when the host turns idle, and a busy
     delivery stays stranded there. Retry until the registration commits, the
     seat is given up, or this generation is retired (#1191). */
  const registerInherited = async (
    item: StructuredDeliveryHost,
    retryDelayMs = DELIVERY_DRAIN_COALESCE_MS,
  ): Promise<void> => {
    const key = sessionKeyId(item.key);
    const seat = registrations.get(key);
    if (!seat || seat.host !== item.host) return;
    const stillPending = () => !superseded() && registrations.get(key) === seat && !seat.cancelled && !seat.attachment;
    if (!stillPending()) return;
    // A changed epoch can also leave a carried seat without an attachment.
    // Keep observing its reap even when registration correctly stands down.
    const observeReap = () => {
      seat.stopWatchingReap ??= watchReap(item.host, () => {
        if (!stillPending()) return;
        takeRegistration(key, item.host);
        announceHostReleased(item.host);
      });
    };
    try {
      await register(item);
      if (stillPending()) observeReap();
    } catch (error) {
      if (!stillPending()) return;
      observeReap();
      controllerDiagnosticError("[structured delivery] carried-over host registration failed; retrying", error);
      const timer = setTimeout(() => {
        inheritedRetries.delete(key);
        void registerInherited(item, Math.min(retryDelayMs * 2, DELIVERY_DRAIN_MAX_BACKOFF_MS));
      }, retryDelayMs);
      timer.unref?.();
      inheritedRetries.set(key, timer);
    }
  };
  /* Host resolution must not gap across the hand-over (#1191). Publishing an
     empty successor and registering its hosts afterwards left every delivery
     admitted in between resolving nothing, which settles the receipt `failed`
     with "structured host recovery did not start". Every host the predecessor
     served takes its seat here synchronously — no await stands between that and
     the installation below — so the successor answers for it from the instant
     it goes live. The seat is that host's whole lifecycle in this generation:
     the registration that follows fills in its state subscription, event pump
     and projection, and a release or a termination ends it whether or not that
     registration has committed yet.

     Only the predecessor's hosts are carried. An adopted host is a publication
     this bind has yet to make, and one whose registration fails — a
     producer-cursor transport fault, an evicted replay window — must stay
     unpublished so the startup retry can make it properly. */
  const inherited = state.activeRegistrations?.() ?? [];
  for (const item of inherited) {
    const id = sessionKeyId(item.key);
    if (registrations.has(id)) continue;
    seatRegistration(id, { ...item, attachment: null, cancelled: false });
  }
  state.activeHosts = hosts;
  state.readMcpObservation = conversationId => {
    const projection = registry.seatTickConversation(conversationId);
    if (!projection) return normalizeViewerMcpObservation(null);
    const owner = projection.viewerMcpOwner;
    if (owner === undefined) return projection.viewerMcp;
    const registration = owner ? registrations.get(owner.key) : undefined;
    if (!owner || !registration || registration.cancelled || !registration.host.readViewerMcpObservation
      || registration.mcpOwner?.identity !== owner.identity) return normalizeViewerMcpObservation(null);
    const observation = normalizeViewerMcpObservation(registration.host.readViewerMcpObservation());
    if (projection.viewerMcp && (!observation || observation.seq < projection.viewerMcp.seq)) {
      return normalizeViewerMcpObservation(null);
    }
    const current = registry.seatTickConversation(conversationId);
    if (state.activeHosts !== hosts || registrations.get(owner.key) !== registration || registration.cancelled
      || current?.id !== projection.id || current.viewerMcpOwner?.key !== owner.key
      || current.viewerMcpOwner.identity !== owner.identity) return normalizeViewerMcpObservation(null);
    return observation;
  };
  state.registerActiveHost = register;
  state.heapCounts = () => {
    let attachments = 0;
    for (const registration of registrations.values()) if (registration.attachment) attachments++;
    return { registrations: registrations.size, attachments, pendingPublishChains: publishChains.size };
  };
  state.activeRegistrations = () => [...registrations.values()].map(({ key, host, writerEpoch, mcpOwner, custody }) => ({ key, host, writerEpoch, mcpOwner, custody }));
  state.activeRegistration = key => registrations.get(sessionKeyId(key));
  state.republishActiveHost = async (key) => {
    const registration = registrations.get(sessionKeyId(key));
    if (!registration) return false;
    return (await republishRegistration(registration)).published;
  };
  /* Both paths claim the seat first, so a host carried over at the swap is
     released here exactly like one this generation registered itself — even
     while its own registration is still in flight behind it (#1191). */
  state.releaseActiveHost = async (key) => {
    const id = sessionKeyId(key);
    const registered = takeRegistration(id);
    if (!registered) {
      const discardedEntry = registry.readOnlySnapshot().entries[id] ?? null;
      await refreshCurrentProjection(discardedEntry ? conversationIdForEntry(registry, discardedEntry) : null);
      return false;
    }
    try {
      await detachRegistration(id, registered);
    } finally {
      await releaseTakenHost(registered.host, id, "structured-delivery-release");
      await flushStructuredHostPersistence(registered.host);
    }
    return true;
  };
  state.terminateActiveHost = async (key, expected, authorizeAsync, onAccepted) => {
    const id = sessionKeyId(key);
    const current = registrations.get(id);
    if (!current) return false;
    /* Bound to the process the caller authorized, never to the seat alone: a
       replacement host that claimed this key since the caller's snapshot is
       somebody else's live work and must survive untouched (#1199). */
    if (expected) {
      const capturedEntry = registry.readOnlySnapshot().entries[id] ?? null;
      const capturedCustody = capturedEntry ? {
        claimEpoch: capturedEntry.claimEpoch,
        claimOwner: capturedEntry.claimOwner,
        writerClaimEpoch: capturedEntry.structuredHost?.writerClaimEpoch ?? null,
        process: capturedEntry.structuredHost?.process ?? null,
      } : null;
      const releaseIfOwned = (current.host as IdentityBoundEngineHost).releaseIfOwned;
      /* A health read can go stale before a later release signal. Real
         structured hosts expose an operation that rechecks the kernel
         identity inside that signal boundary. */
      if (!releaseIfOwned || !await releaseIfOwned.call(current.host, expected, authorizeAsync)) return false;
      onAccepted?.();
      const registered = takeRegistration(id, current.host);
      announceHostReleased(current.host);
      (await registry.deliveryWriteOrBusy({ label: "registry.terminateStructuredHost" },
        () => registry.terminateStructuredHost(key, expected, [], capturedCustody)));
      if (registered) await detachRegistration(id, registered);
      return true;
    }
    const capturedEntry = registry.readOnlySnapshot().entries[id] ?? null;
    const capturedCustody = capturedEntry ? {
      claimEpoch: capturedEntry.claimEpoch,
      claimOwner: capturedEntry.claimOwner,
      writerClaimEpoch: capturedEntry.structuredHost?.writerClaimEpoch ?? null,
      process: capturedEntry.structuredHost?.process ?? null,
    } : null;
    const registered = takeRegistration(id, current.host);
    if (!registered) return false;
    await releaseTakenHost(registered.host, id, "structured-delivery-termination");
    (await registry.deliveryWriteOrBusy({ label: "registry.terminateStructuredHost" },
      () => registry.terminateStructuredHost(key, undefined, [], capturedCustody)));
    await detachRegistration(id, registered);
    return true;
  };
  state.detachRetiredActiveHost = async (key) => {
    const id = sessionKeyId(key);
    const entry = registry.readOnlySnapshot().entries[id];
    if (!entry || entry.status !== "dead" || entry.structuredHost !== null) return false;
    const registration = registrations.get(id);
    if (!registration) return false;
    const taken = takeRegistration(id, registration.host);
    if (!taken) return false;
    announceHostReleased(taken.host);
    await detachRegistration(id, taken);
    return true;
  };
  const history: DeliveryHistory = state.activeRegistry === registry && state.history
    ? state.history : { pending: new Map() };
  const eventJournal = state.activeRegistry === registry && state.eventJournal ? state.eventJournal : { client };
  eventJournal.client = client;
  state.eventJournal = eventJournal;
  state.history = history;
  state.activeQueue = queue;
  state.activeRegistry = registry;
  setStructuredDeliveryKick((freshAdmission = false, conversationId, operationId) => {
    if (stopped) {
      if (freshAdmission) throw new Error("structured delivery controller has stopped before writer acknowledgement");
      return;
    }
    /* A fresh admission always owns its own pass. An observer kick cancels the
       pending wake only when the queue can start a pass; during listing
       backoff, drain() will refuse the pass and its retrySoon callback must not
       replace the earlier accepted deadline. */
    // A scoped pass cannot replace another recipient's pending general retry.
    if (!freshAdmission || !conversationId) cancelDeliveryWakeForKick(drainWake, freshAdmission, queue.canStartPass());
    return freshAdmission && conversationId ? drainWithRetry(true, true, conversationId, operationId) : generalDrain(true, freshAdmission);
  }, async () => {
    if (stopped) return;
    if (!startupPending) await enforceGuardWithDiagnostic();
    // A shared guard may have begun before this cycle's quota observation.
    if (!startupPending && !stopped) await enforceGuardWithDiagnostic(true);
    if (!stopped && state.activeQueue === queue) scheduleDrain();
  });
  let historyRetry: ReturnType<typeof setTimeout> | undefined;
  state.stopActive = () => {
    stopped = true;
    clearTimeout(historyRetry);
    startupRecipientGuards.clear();
    queue.retire();
    drainWake.cancel();
    if (settleTimer) clearInterval(settleTimer);
    settleTimer = null;
    if (watchdogTimer) clearInterval(watchdogTimer);
    watchdogTimer = null;
    if (settlementSweepTimer) clearInterval(settlementSweepTimer);
    settlementSweepTimer = null;
    for (const timer of inheritedRetries.values()) clearTimeout(timer);
    inheritedRetries.clear();
    for (const [key, registration] of registrations) {
      registration.cancelled = true;
      registration.stopWatchingReap?.();
      if (state.activeQueue === queue) permissionGuard.forget(key);
      registration.attachment?.unsubscribe();
      void registration.attachment?.stopEvents();
    }
    registrations.clear();
    hosts.clear();
    if (state.activeQueue === queue) {
      state.activeQueue = null;
      state.activeRegistry = null;
      state.activeHosts = null;
      state.heapCounts = null;
      state.readMcpObservation = null;
      state.registerActiveHost = null;
      state.activeRegistrations = null;
      state.activeRegistration = null;
      state.republishActiveHost = null;
      state.releaseActiveHost = null;
      state.terminateActiveHost = null;
      state.detachRetiredActiveHost = null;
      state.settleHostlessSessions = null;
      state.completeActive = null;
      state.updateStartupDeferral = null;
      state.allowStartupRecovery = null;
      state.reconcileOlderFailures = null;
      state.history = undefined;
      setStructuredDeliveryKick(null);
    }
  };
  const publishedFallbacks = new Map<string, string>();
  let fallbackJournal: string | null = null;
  const isCurrent = () => !stopped && state.activeQueue === queue;
  const failureCutoff = () => nativeNow() - 24 * 60 * 60_000;
  let historyRun: Promise<void> | undefined;
  state.reconcileOlderFailures = (assertActive) => historyRun ??= withoutOperationLease(async () => {
    history.ready = assertActive;
    clearTimeout(historyRetry);
    await yieldControllerTurn();
    try {
      if (!isCurrent() || startupPending) return;
      await reconcileTerminalDeliveries(registry, client, isCurrent, assertActive, history);
      if (!history.pending.size) return;
    } catch (error) {
      if (isCurrent()) controllerDiagnosticError("[structured delivery] historical reconciliation failed", { error });
    } finally {
      historyRun = undefined;
    }
    if (!isCurrent()) return;
    try { assertActive(); } catch { return; }
    historyRetry = setTimeout(() => {
      if (isCurrent()) void state.reconcileOlderFailures?.(assertActive);
    }, 60_000);
    historyRetry.unref?.();
  });
  // The registry can checkpoint a reap while the event pump is still
  // waiting on the runtime host. After a process restart there is no adapter
  // to reattach. Recover from the file ledger under the same per-key order
  // as registration, before acknowledging the startup archive sweep.
  const replayFinishedHost = async (entry: AgentRegistryEntry, conversationId: string, assertActive: () => void): Promise<"done" | "moved"> => {
    const checkpoint = entry.structuredHost;
    if (!checkpoint || (entry.status !== "dead" && entry.status !== "unhosted")
      || entry.claimOwner || checkpoint.process) return "moved";
    const key = sessionKeyId(entry.key);
    const { engine, sessionId } = entry.key;
    const store = new FileRuntimeEventStore();
    const present = await fs.promises.stat(store.ledgerPath(sessionId)).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!present?.isFile()) return "done";
    const stillFinished = () => {
      assertActive();
      if (superseded() || registrations.has(key)) return false;
      const current = registry.hostEntry(entry.key);
      return !!current && current.status === entry.status && !current.claimOwner
        && current.structuredHost?.writerClaimEpoch === checkpoint.writerClaimEpoch
        && !current.structuredHost.process && current.structuredHost.eventCursor === checkpoint.eventCursor
        && conversationIdForEntry(registry, current) === conversationId;
    };
    if (!stillFinished()) return "moved";
    const acp = engine === "copilot" || engine === "antigravity";
    const producer = [runtimeHostKindForEngine(engine), `engine-host:${key}:`] as const;
    const { cursor, attested } = client.producerCoverage ? await client.producerCoverage(...producer, conversationId)
      : { cursor: await client.producerCursor(...producer), attested: false };
    if (!stillFinished()) return "moved";
    // The journal cannot say what it holds. Repeating a whole conversation is
    // worse than leaving its transcript as the only copy.
    if (cursor === null) return "done";
    if (cursor === 0 && acp && !attested) throw new ReplayCoverageUnansweredError();
    // The registry's cursor can lag the file, so the file's own end bounds the
    // replay. Most ledgers end in a status the journal never takes.
    let owed = false;
    await store.scanAfter(sessionId, cursor, event => { owed ||= projectEngineHostEvent(conversationId, key, event) !== null; });
    if (!owed) return "done";
    if (!stillFinished()) return "moved";
    // A dead writer may have left these records unsynced. The journal must
    // never hold output that the ledger can still lose.
    await store.syncExisting(sessionId);
    // ACP ledgers hold the raw text. Read them from the start, so text the live
    // projection held back when its cursor moved is held here too. Codex and
    // Claude ledgers were projected as they were written.
    const project = acp ? journalProjection(conversationId, key, engine) : (event: RuntimeEvent) => {
      const write = projectEngineHostEvent(conversationId, key, event);
      return write ? [write] : [];
    };
    let moved = false;
    await store.scanAfter(sessionId, acp ? 0 : cursor, async event => {
      if (event.seq <= cursor) {
        project(event);
        return;
      }
      if (moved ||= !stillFinished()) return;
      if (event.kind === "item" && event.deliveryEcho) {
        const echo = event.deliveryEcho;
        observeDeliveryEcho(progressStore, conversationId, echo, !echo.memberOperationIds);
        for (const id of echo.memberOperationIds ?? [echo.operationId]) settleEcho(id);
      }
      if (engine === "codex" && entry.artifactPath) observeCodexSubagentEvent(registry, entry.artifactPath, event);
      for (const write of project(event)) {
        if (moved ||= !stillFinished()) return;
        await client.append(write);
      }
    });
    return moved ? "moved" : "done";
  };
  // An unreadable ledger or a refused append must not hold up unrelated
  // hosts. Retry on the existing bounded hostless sweep and leave the archive
  // watermark behind so a restart discovers this work again.
  const tryReplay = async (entry: AgentRegistryEntry, conversationId: string, assertActive: () => void) => {
    try {
      return await replayFinishedHost(entry, conversationId, assertActive);
    } catch (error) {
      assertActive();
      // Expected for every ACP conversation until the runtime host is replaced.
      if (!(error instanceof ReplayCoverageUnansweredError)) {
        controllerDiagnosticError("[structured delivery] finished host replay deferred", { conversationId, error });
      }
      return "owed";
    }
  };
  /* A reap kept this row's columns only for the replay. Left uncleared after a
     refused write, the row is found again by the next sweep. */
  const settleReplay = async (entry: AgentRegistryEntry) => {
    const host = entry.structuredHost;
    if (!host?.replayOwed) return;
    await registry.deliveryWriteOrBusy({ label: "registry.settleStructuredReplay" }, () =>
      !superseded() && registry.settleStructuredReplay(entry.key, host.writerClaimEpoch)).catch(() => {});
  };
  let completion = Promise.resolve();
  const complete = (items: readonly StructuredDeliveryHost[], progress?: (phase: StructuredHostStartupPhase) => void, assertActive: () => void = () => {}, deferredConversationIds: ReadonlySet<string> = new Set(), prepared?: PreparedStartupPublication) => {
    /* Each startup phase begins on a turn of its own, so phases that settle
       without I/O do not hold the event loop as one chain (#2761). */
    const phase = async (name: StructuredHostStartupPhase) => {
      progress?.(name);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    };
    completion = completion.catch(() => {}).then(async () => {
      /* A generation that has been swapped out cannot register anything, but it
         must not answer "done" either: its caller would clear its retry set and
         the hosts it started would be left running with nothing able to claim
         them (#1282). Hand them to whoever owns the publication now, or say the
         controller is unavailable so the startup retry makes them good. */
      if (stopped || state.activeQueue !== queue) {
        const successor = state.completeActive;
        if (!successor || successor === complete) throw new StructuredDeliveryControllerUnavailableError();
        await successor(items, progress, assertActive, deferredConversationIds, prepared);
        return;
      }
      /* A route-recovered structured launch can predate this controller and
         leave its own `spawn` marker behind. Repair only exact, completed,
         live rows while this publication is active; an unavailable/shutting
         down controller never gets to mutate the registry. Do this before
         registering hosts so even a registration-triggered drain sees the
         repaired durable state. */
      deferredStartupConversations = new Set(deferredConversationIds);
      deferUnselected = prepared?.deferUnselected === true;
      // This is a selection only. Marker repair, publication and terminal
      // settlement still read current ownership under their existing guards.
      const markerSnapshot = prepared?.registry === registry && registryStartupSelectionUnchanged(prepared.snapshot) === true
        ? prepared.snapshot : await registry.prepareReadOnlySnapshot();
      assertActive();
      const markerKeys = [...startupStructuredHostKeys(markerSnapshot, prepared?.work)];
      await forEachStartupBatch(markerKeys, async key => {
        const selected = performanceSpans.sync("runtime.startup.select", () => markerSnapshot.entries[key]);
        const entry = selected && startupHostSnapshot(registry, selected.key).entries[key];
        if (entry?.pendingAction !== "spawn" || entry.status === "dead" || entry.status === "unhosted") return;
        await registry.deliveryWriteOrBusy({ label: "registry.repairCompletedStructuredSpawnMarkers" }, () => {
          assertActive();
          if (superseded()) throw new StructuredDeliveryControllerUnavailableError();
          return registry.repairCompletedStructuredSpawnMarkers(entry.key);
        });
      }, assertActive);
      await phase("registering structured delivery hosts");
      for (const item of items) {
        assertActive();
        await register(item, undefined, prepared?.ownsHost ? () => {
          assertActive();
          return prepared.ownsHost!(item);
        } : undefined);
      }
      assertActive();
      if (superseded()) {
        const successor = state.completeActive;
        if (!successor || successor === complete) throw new StructuredDeliveryControllerUnavailableError();
        await successor(items, progress, assertActive, deferredConversationIds, prepared);
        return;
      }
      // Marker repair changes no membership or generation. This selection is
      // reused only to enumerate candidates; publication rechecks each host.
      const journalPath = runtimeJournalPath();
      const journal = databaseFileIdentity(journalPath);
      if (journal !== fallbackJournal) {
        publishedFallbacks.clear();
        fallbackJournal = journal;
      }
      const sweep = registry.startupFallbackSweep?.(journal);
      const startupSnapshot = sweep?.keys.length ? await registry.prepareReadOnlySnapshot() : markerSnapshot;
      const fallbackKeys = new Set([...markerKeys, ...(sweep?.keys ?? [])]);
      /* Read only to skip republishing a projection that already says what
         this pass would say. It decides nothing else: the state published
         below is read off the registry, never off this snapshot, so a read
         that failed costs one redundant publish and authorises nothing
         (#1131). */
      await phase("reading fallback runtime snapshot");
      const runtimeSnapshot = typeof client.snapshot === "function" && !client.readSession
        ? await client.snapshot().catch(() => null)
        : null;
      const runtimeSessions = new Map(
        (runtimeSnapshot?.sessions ?? []).map((session) => [session.conversationId, session]),
      );
      await phase("publishing historical host fallbacks");
      let replayPending = false;
      const conversations = (function* () {
        for (const key of fallbackKeys) {
          for (const conversation of registryConversationsForEntryKey(startupSnapshot, key)) {
            const generation = conversation.generations.at(-1);
            if (generation && sessionKeyId({ engine: conversation.engine, sessionId: generation.id }) === key) {
              yield performanceSpans.sync("runtime.startup.conversations", () => conversation);
            }
          }
        }
      })();
      await forEachStartupBatch(conversations, async (conversation) => {
        assertActive();
        if (superseded()) return;
        const generation = conversation.generations.at(-1);
        if (!generation) return;
        const id = sessionKeyId({ engine: conversation.engine, sessionId: generation.id });
        if (registrations.has(id)) return;
        const entry = startupSnapshot.entries[id];
        if (!entry?.structuredHost) return;
        const publicationKey = JSON.stringify(registrySessionProjection(registry, conversation.id));
        if (publishedFallbacks.get(conversation.id) === publicationKey) return;
        await sequencePublication(id, async () => {
          if (superseded() || registrations.has(id)) return;
          const replay = await tryReplay(entry, conversation.id, assertActive);
          if (replay === "owed") {
            replayPending = true;
            settledRows.set(conversation.id, { endedAt: entry.updatedAt, sweep: 0, replayPending: true });
          }
          const current = client.readSession
            ? await client.readSession({ conversationId: conversation.id }).catch(() => null)
            : runtimeSessions.get(conversation.id);
          assertActive();
          if (superseded() || registrations.has(id)) return;
          await publishCurrentFallback(conversation.id, current ?? undefined);
          if (replay !== "owed") publishedFallbacks.set(conversation.id, publicationKey);
          if (replay === "done") await settleReplay(entry);
        });
      }, assertActive);
      if (superseded()) {
        const successor = state.completeActive;
        if (!successor || successor === complete) throw new StructuredDeliveryControllerUnavailableError();
        await successor(items, progress, assertActive, deferredConversationIds, prepared);
        return;
      }
      if (sweep?.journal && !replayPending) {
        await registry.deliveryWriteOrBusy({ label: "registry.startupFallbackWatermark" }, () => {
          assertActive();
          if (superseded() || databaseFileIdentity(journalPath) !== journal || !registry.finishStartupFallbackSweep(sweep)) {
            throw new StructuredDeliveryControllerUnavailableError();
          }
        });
      }
      publishedFallbacks.clear();
      await phase("reconciling terminal delivery receipts");
      await reconcileTerminalDeliveries(registry, client, isCurrent, assertActive, history, failureCutoff());
      await phase("draining startup delivery queue");
      assertActive();
      startupPending = false;
      startupRecipientGuards.clear();
      await queue.drain();
      if (isCurrent() && history.ready && history.pending.size) void state.reconcileOlderFailures?.(history.ready);
    });
    return completion;
  };
  state.completeActive = complete;
  state.updateStartupDeferral = (conversationId, deferred) => {
    if (stopped || state.activeQueue !== queue) throw new StructuredDeliveryControllerUnavailableError();
    if (deferred) deferredStartupConversations.add(conversationId);
    else deferredStartupConversations.delete(conversationId);
  };
  state.allowStartupRecovery = () => {
    if (stopped || state.activeQueue !== queue) throw new StructuredDeliveryControllerUnavailableError();
    startupRecoveryReady = true;
    requestDrain();
  };
  state.settleHostlessSessions = settleHostlessSessions;
  const settleIntervalMs = dependencies.hostlessSettleIntervalMs ?? HOSTLESS_SETTLE_INTERVAL_MS;
  if (settleIntervalMs > 0) {
    let sweeping = false;
    settleTimer = setInterval(() => {
      if (sweeping) return;
      sweeping = true;
      void settleHostlessSessions()
        .catch(() => { controllerDiagnosticError("[structured delivery] dead-host session settlement failed"); })
        .finally(() => { sweeping = false; });
    }, settleIntervalMs);
    settleTimer.unref?.();
  }
  /* The delivery watchdog and the background settlement run whether or not
     anyone is looking at the conversation (incident 2026-10-06): a stalled
     send is recorded and reconciled, a lost wake is replaced, and a send past
     its deadline is ended, all with the browser closed. */
  const watchdogMs = dependencies.watchdogIntervalMs ?? DELIVERY_WATCHDOG_MS;
  if (watchdogMs > 0) {
    let watchingGuard = false;
    const watchGuard = async () => {
      // Several ticks can share one in-flight guard pass. Report its result once.
      if (watchingGuard) return;
      watchingGuard = true;
      try {
        await enforceGuardWithDiagnostic(true);
      } catch {
        // Guard failures remain pending for the next watchdog or drain attempt.
      } finally {
        watchingGuard = false;
      }
    };
    watchdogTimer = setInterval(() => {
      /* A7: it runs while startup still seats hosts. Marking stalls and lost
         wakes only writes records; an unregistered host's target stays
         deferred by the drain, which notes `startup` on its records. */
      if (stopped || state.activeQueue !== queue) return;
      void watchGuard();
      void queue.tick().catch((error) => {
        controllerDiagnosticError("[structured delivery] watchdog failed", { error: error instanceof Error ? error.message : String(error) });
      });
    }, watchdogMs);
    watchdogTimer.unref?.();
  }
  const sweepMs = dependencies.settlementSweepMs ?? DELIVERY_SETTLEMENT_SWEEP_MS;
  if (sweepMs > 0) {
    /* The conversations a sweep is still settling. Each one settles on its
       own, so a sweep starts whether or not the last one has ended, and a
       conversation whose evidence does not answer holds only itself. */
    const settling = new Set<string>();
    let notices: Promise<void> | null = null;
    requestFailureNotices = () => withoutOperationLease(() => {
      if (stopped || state.activeQueue !== queue || notices) return;
      const assertActive = () => { if (stopped || state.activeQueue !== queue) throw new Error("delivery notice owner retired"); };
      const run = (async () => {
        const [{ resolveSendReceipt }, { spawnNoticeRecipient }, { deliverConversationMessage }] = await Promise.all([
          import("./sendSettlement"), import("@/lib/spawnNotice/production"), import("@/lib/delivery"),
        ]);
        await sweepSendFailureNotices({ registry, receipt: operationId => resolveSendReceipt(operationId, { registry, client, assertActive }),
          recipient: sender => spawnNoticeRecipient(sender, {
            seats: readOrchestratorSeatFileOrNull, conversation: id => registry.conversation(id as ViewerConversationId),
            hiddenPaths: project => boardFor(project).prefs.hidden,
          }), deliver: request => deliverConversationMessage({ ...request, admissionGuard: assertActive, recoveryAuthorityGuard: assertActive }),
          fallback: sender => {
            const conversation = registry.conversation(sender as ViewerConversationId);
            const generation = conversation?.generations.at(-1);
            if (!conversation || !generation) return { kind: "skip" as const };
            const project = conversationProjectKey(conversation.projectOwnership, generation.launchProfile, { cwd: generation.launchProfile.cwd });
            const seat = project ? readOrchestratorSeatFileOrNull()?.seats[project] : null;
            const id = seat?.conversationId;
            const active = id ? registry.conversation(id as ViewerConversationId) : null;
            return active && !active.supersededBy && active.generations.at(-1)
              ? { kind: "deliver" as const, conversationId: active.id }
              : { kind: "skip" as const };
          },
          assertActive });
      })();
      notices = run;
      void run.catch(error => {
        if (!stopped && state.activeQueue === queue) controllerDiagnosticError("[structured delivery] sender notice pending", {
          error: error instanceof Error ? error.message : String(error),
        });
      }).finally(() => { if (notices === run) notices = null; });
    });
    let restoration: Promise<void> | null = null;
    settlementSweepTimer = setInterval(() => {
      if (stopped || state.activeQueue !== queue) return;
      /* A3: an open record or an ending a crash or the inventory sidecar left
         missing is restored first; once the endings are restored up to this
         sweep, a checkpoint is taken, persisted with the records it covers.
         Its margin covers a row stamped just before the snapshot. A sweep
         that could not read the store, or failed a backfill, takes none. */
      const sweptAt = Date.now();
      // A slow settlement belongs only to its conversation. It cannot hold a
      // terminal failure's notification behind the whole sweep.
      requestFailureNotices();
      if (!restoration) restoration = (async () => {
        const active = () => {
          if (stopped || state.activeQueue !== queue) throw new Error("delivery restoration owner retired");
        };
        try {
          const deadline = performance.now() + 30_000;
          const through = await restoreMissingRecordsThrough(registry, progressStore, sweptAt, active, deadline);
          active();
          await mirrorSettledReceiptsAsync(registry, progressStore, sweptAt, active, deadline);
          active();
          if (through !== null) progressStore.checkpoint(through - sweepMs);
        } catch (error) {
          if (!stopped && state.activeQueue === queue) controllerDiagnosticError("[structured delivery] progress restoration failed", { error: error instanceof Error ? error.message : String(error) });
        }
      })().finally(() => { restoration = null; });
      void settleDueSends({
        registry,
        client,
        assertActive: () => {
          if (stopped || state.activeQueue !== queue) throw new Error("delivery settlement owner retired");
        },
        progress: {
          get: operationId => progressStore.get(operationId),
          deadline: (...args) => { if (!stopped && state.activeQueue === queue) progressStore.deadline(...args); },
          settle: (...args) => { if (!stopped && state.activeQueue === queue) progressStore.settle(...args); },
        },
        running: settling,
        onDeadline: (operationId, _conversationId, deadline) => {
          progressStore.deadline(operationId, deadline?.deadlineAt ?? null, deadline?.policy ?? null);
        },
        onSettled: () => { requestDrain(); requestFailureNotices(); },
      }).catch((error) => {
        if (!stopped && state.activeQueue === queue) controllerDiagnosticError("[structured delivery] background settlement failed", { error: error instanceof Error ? error.message : String(error) });
      });
    }, sweepMs);
    settlementSweepTimer.unref?.();
  }
  state.everPublished = true;
  /* The successor now owns every hook, so the predecessor's teardown finds
     `state.activeQueue !== queue` and unwinds only its own timers, host
     subscriptions and event pumps — it cannot null the live publication. */
  retirePredecessor();
  markStructuredDeliveryControllerReady();
  /* The carried-over hosts resolve from their seats already; this gives each one
     a registration in this generation. It runs whether or not startup work is
     deferred, because startup's own completion only covers the set it adopts,
     and a host the predecessor picked up after its adoption pass belongs to
     neither set. One host that cannot be registered — an evicted replay window,
     a control-plane fault — must not take the bind down with it: failing here
     would retire nothing and leave the startup retry re-entering the same
     throw, so the seat keeps serving deliveries and the retry behind it makes
     the registration good. */
  for (const item of inherited) await registerInherited(item);
  if (!dependencies.deferStartupWork) await complete(adopted);
}

export function hasStructuredDeliveryController(registry: AgentRegistry): boolean {
  return state.activeQueue !== null
    && state.activeRegistry === registry
    && state.registerActiveHost !== null
    && state.completeActive !== null;
}

export function hasStructuredDeliveryHost(key: SessionKey): boolean {
  return state.activeHosts?.has(sessionKeyId(key)) ?? false;
}

export function structuredDeliveryRegistration(registry: AgentRegistry, key: SessionKey): StructuredDeliveryHost | undefined {
  return state.activeRegistry === registry ? state.activeRegistration?.(key) : undefined;
}

export function structuredDeliveryRegistrations(registry: AgentRegistry): readonly StructuredDeliveryHost[] {
  return state.activeRegistry === registry ? state.activeRegistrations?.() ?? [] : [];
}

/** Scalar attachment counts from the current publication; reads no payload. */
export function structuredDeliveryHeapCounts() {
  return state.activeHosts ? { hosts: state.activeHosts.size, ...state.heapCounts?.() } : { hosts: 0, registrations: 0, attachments: 0, pendingPublishChains: 0 };
}

/** Only the published controller clears its own hosts. Identity and voice
 * bindings are read again after each host's asynchronous transcript read. */
export async function releaseIdleStructuredHostEventWindows(): Promise<number> {
  const registry = state.activeRegistry;
  const hosts = state.activeHosts;
  if (!registry || !hosts || structuredDeliveryPublicationState() !== "ready") return 0;
  let released = 0;
  for (const item of state.activeRegistrations?.() ?? []) {
    if (!item.host.releaseIdleEventWindow) continue;
    const key = sessionKeyId(item.key);
    const entry = registry.hostEntry(item.key);
    const conversationId = entry ? conversationIdForEntry(registry, entry) : null;
    if (!entry || !conversationId || (typeof item.writerEpoch === "number"
      && item.writerEpoch !== entry.structuredHost?.writerClaimEpoch)) continue;
    const process = recordedScopeProcess(entry.structuredHost);
    const canRelease = () => {
      const current = registry.hostEntry(item.key);
      const currentProcess = recordedScopeProcess(current?.structuredHost);
      return state.activeRegistry === registry && state.activeHosts === hosts
        && structuredDeliveryPublicationState() === "ready" && hosts.get(key) === item.host
        && current !== null && current.claimEpoch === entry.claimEpoch && current.claimOwner === entry.claimOwner
        && current.structuredHost?.writerClaimEpoch === entry.structuredHost?.writerClaimEpoch
        && (process === null ? currentProcess === null : currentProcess !== null && sameRecordedProcessIdentity(currentProcess, process))
        && conversationIdForEntry(registry, current) === conversationId
        && !realtimeBoundConversationIds().has(conversationId);
    };
    if (await item.host.releaseIdleEventWindow(canRelease)) released++;
  }
  return released;
}

/** The hosts this Viewer holds, by session key. The update drain asks each
    one about its own key's host only (docs/design/update-drain-liveness.md, R5). */
export function structuredDeliveryHeldHosts(): ReadonlyMap<string, EngineHost> {
  return state.activeHosts ?? new Map();
}

/**
 * Publishes the registry's verdict over session rows that still claim an open
 * turn for a conversation the registry proves hostless (#2515): one sweep of
 * what the controller does on its own timer. Zero when this process publishes
 * no delivery controller, since only its owner writes projections.
 */
export async function settleHostlessSessionProjections(conversationId?: string, idleLaunchId?: string): Promise<number> {
  return await state.settleHostlessSessions?.(conversationId, idleLaunchId) ?? 0;
}

export function structuredDeliveryHostForConversation(conversationId: string, registry?: AgentRegistry): EngineHost | null {
  if (registry && state.activeRegistry !== registry) return null;
  if (!conversationId.startsWith("conversation_") || !state.activeRegistry || !state.activeHosts) return null;
  return hostResolver(state.activeRegistry, state.activeHosts)(conversationId);
}

/** Read the named live adapter; a missing owner never falls back to an older checkpoint. */
export function structuredDeliveryMcpObservation(conversationId: string, registry: Pick<AgentRegistry, "seatTickConversation">): ViewerMcpObservation | undefined {
  try {
    const projection = registry.seatTickConversation(conversationId);
    if (!projection) return normalizeViewerMcpObservation(null);
    if (projection.viewerMcpOwner === undefined) return projection.viewerMcp;
    if (state.activeRegistry !== registry || !state.readMcpObservation) return normalizeViewerMcpObservation(null);
    return state.readMcpObservation(conversationId);
  } catch { return normalizeViewerMcpObservation(null); }
}

export function structuredDeliveryLastError(conversationId: string): string | null {
  return state.activeQueue?.lastTargetError(conversationId) ?? state.lastDrainError ?? null;
}

type UnpublishedLaunchHost = StructuredDeliveryHost & { registry: AgentRegistry; release: () => Promise<void> };
type PendingLaunch = UnpublishedLaunchHost & { forget(): void; finished: boolean };
type UnpublishedLaunchRelease = { host: EngineHost; promise: Promise<boolean> };
const unpublishedStore = process as typeof process & {
  __llvUnpublishedLaunchHosts?: Map<string, PendingLaunch>;
  __llvUnpublishedLaunchReleases?: Map<string, UnpublishedLaunchRelease>;
};
const unpublishedLaunchHosts = unpublishedStore.__llvUnpublishedLaunchHosts ??= new Map<string, PendingLaunch>();
const unpublishedLaunchReleases = unpublishedStore.__llvUnpublishedLaunchReleases ??= new Map<string, UnpublishedLaunchRelease>();

/** Lifecycle ownership only: an unpublished host must be releasable across
 * controller succession, but cannot resolve as a first-message destination. */
export function retainUnpublishedStructuredLaunchHost(item: UnpublishedLaunchHost): () => void {
  const id = sessionKeyId(item.key);
  const prior = unpublishedLaunchHosts.get(id);
  if (prior && prior.host !== item.host) throw new Error("staged launch host already has a lifecycle owner");
  prior?.forget();
  const pending = { ...item, forget, finished: false };
  function forget() {
    unsubscribe?.();
    if (unpublishedLaunchHosts.get(id) === pending) unpublishedLaunchHosts.delete(id);
  }
  const unsubscribe = item.host.onStateChange?.(state => {
    if (hostFinished(state)) { pending.finished = true; queueMicrotask(forget); }
  });
  unpublishedLaunchHosts.set(id, pending);
  return forget;
}

export async function publishStructuredDeliveryHost(
  item: StructuredDeliveryHost,
  ownsOperation?: () => Promise<boolean>,
  ownsStartupHost?: () => boolean,
  stagedLaunchId?: string,
): Promise<() => Promise<void>> {
  return requireStructuredDeliveryControllerPublication()(item, ownsOperation, ownsStartupHost, stagedLaunchId);
}

/** Adjust one startup row without replaying historical publication or disturbing
 * another row's hand-over fence. */
export function updateStructuredStartupDeferral(registry: AgentRegistry, conversationId: string, deferred: boolean): void {
  if (state.activeRegistry !== registry || !state.updateStartupDeferral) throw new StructuredDeliveryControllerUnavailableError();
  state.updateStartupDeferral(conversationId, deferred);
}

/** Restart-cut recognition has fenced undecided rows. Explicit messages may
 * now use ordinary per-conversation recovery while the historical sweep runs.
 * Recovery still checks each row's cut, custody and pipeline authority. */
export function allowStructuredStartupRecovery(registry: AgentRegistry): void {
  if (state.activeRegistry !== registry || !state.allowStartupRecovery) return;
  state.allowStartupRecovery();
}

/** Called only after the Viewer has published startup readiness. */
export async function reconcileOlderFailedDeliveries(assertActive: () => void): Promise<void> {
  await state.reconcileOlderFailures?.(assertActive);
}

export async function completeStructuredDeliveryQueueStartup(
  adopted: readonly StructuredDeliveryHost[],
  progress?: (phase: StructuredHostStartupPhase) => void,
  assertActive?: () => void,
  deferredConversationIds?: ReadonlySet<string>,
  prepared?: PreparedStartupPublication,
): Promise<void> {
  if (!state.completeActive) throw new StructuredDeliveryControllerUnavailableError();
  await state.completeActive(adopted, progress, assertActive, deferredConversationIds, prepared);
}

export async function republishStructuredDeliveryHost(key: SessionKey): Promise<boolean> {
  return await state.republishActiveHost?.(key) ?? false;
}

export async function reconfigureLiveStructuredDeliveryHost(
  key: SessionKey,
  settings: { model?: string | null; effort?: string | null },
): Promise<boolean> {
  const id = sessionKeyId(key);
  const host = state.activeHosts?.get(id) ?? unpublishedLaunchHosts.get(id)?.host;
  if (!host || typeof host.reconfigure !== "function") return false;
  let health;
  try { health = await host.health(); }
  catch { return false; }
  if (health.status !== "idle" || health.activeTurnRef !== null || health.sessionKey !== key.sessionId) return false;
  await host.reconfigure(settings);
  return true;
}

export async function releaseStructuredDeliveryHost(key: SessionKey, expectedHost?: EngineHost): Promise<boolean> {
  const id = sessionKeyId(key);
  // Startup may finish after another adapter has taken this key. Both release
  // paths claim their host synchronously before awaiting; retain a successor.
  const inFlight = unpublishedLaunchReleases.get(id);
  if (inFlight && (!expectedHost || inFlight.host === expectedHost)) return inFlight.promise;
  const unpublished = unpublishedLaunchHosts.get(id);
  const pending = !expectedHost || unpublished?.host === expectedHost ? unpublished : undefined;
  if (expectedHost && !pending && state.activeHosts?.get(id) !== expectedHost) return false;
  if (!pending) return await state.releaseActiveHost?.(key) ?? false;
  // Claim before awaiting. Pending lifecycle release does not depend on the
  // runtime projection whose outage prevented publication in the first place.
  unpublishedLaunchHosts.delete(id);
  const release = Promise.resolve().then(async () => {
    try {
      await withHostStopOrigin({ path: "unpublished-host-release", operationId: id }, () => pending.release());
      await flushStructuredHostPersistence(pending.host);
      pending.forget();
      return true;
    }
    catch (error) {
      if (!pending.finished && !unpublishedLaunchHosts.has(id)) unpublishedLaunchHosts.set(id, pending);
      throw error;
    }
  });
  const releasing = { host: pending.host, promise: release };
  unpublishedLaunchReleases.set(id, releasing);
  try { return await release; }
  finally { if (unpublishedLaunchReleases.get(id) === releasing) unpublishedLaunchReleases.delete(id); }
}

export interface DemotionInterruptionOptions {
  /** The deployment boundary this release belongs to; part of each
      obligation's identity. */
  boundary?: string;
  onCut?: (cut: InterruptionObligation) => void;
  onCompletedTurn?: (hostKey: string, epoch: number, turnRef: string) => void;
  store?: InterruptionObligationStore;
  /** The active orchestrator seats. Defaults to the durable seat file. */
  seats?: () => readonly Pick<OrchestratorSeat, "project" | "seatEpoch" | "conversationId">[];
  /** Optional cache reader for bounded custody recovery; production uses the shared cache. */
  backgroundWorkCache?: VerifiedBackgroundWorkCache;
  /** Startup-owned handoffs inherit the startup read's cancellation and bound. */
  signal?: AbortSignal;
  deadline?: number;
  assertActive?: () => void;
}

/* A journal lock admission can itself wait five seconds. Leave enough of the
   demotion grace window for a later admission after one bounded refusal. */
const DEMOTION_HANDOFF_WAIT_MS = 15_000;
const DEMOTION_HANDOFF_WRITE = { label: "registry.demotion-handoff" };

function assertDemotionAdmissionActive(options: DemotionInterruptionOptions): void {
  options.assertActive?.();
  if (options.signal?.aborted) throw options.signal.reason ?? new Error("startup authority was cancelled");
  if (options.deadline !== undefined && performance.now() >= options.deadline) {
    throw new Error("demotion handoff deadline exceeded");
  }
}

async function admitDemotionRecord<T>(
  registry: AgentRegistry,
  options: DemotionInterruptionOptions,
  readEvidence: () => T,
  record: (store: InterruptionObligationStore, evidence: T) => boolean,
): Promise<boolean> {
  if (options.store) {
    assertDemotionAdmissionActive(options);
    const store = options.store;
    const evidence = readEvidence();
    assertDemotionAdmissionActive(options);
    return registry.deliveryWriteOrBusy(DEMOTION_HANDOFF_WRITE, () => record(store, evidence));
  }

  const deadline = Math.min(options.deadline ?? Infinity, performance.now() + DEMOTION_HANDOFF_WAIT_MS);
  const directory = interruptionObligationDirectory(registry.filename);
  const registryBusy = new RegistryWriterBusyError(DEMOTION_HANDOFF_WRITE.label);
  let lastBusy: InterruptionJournalBusyError | RegistryWriterBusyError | undefined;
  const pause = (ms: number) => new Promise<void>((resolve, reject) => {
    const finish = () => { options.signal?.removeEventListener("abort", abort); resolve(); };
    const timer = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      reject(options.signal?.reason ?? new Error("startup authority was cancelled"));
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
  });
  for (;;) {
    assertDemotionAdmissionActive(options);
    if (performance.now() >= deadline) throw lastBusy ?? registryBusy;
    // The successor also uses this FIFO journal. Try the registry once
    // inside it and return the journal before any wait for the writer.
    try {
      const result = await withInterruptionObligationAdmission(directory, store => {
        const evidence = readEvidence();
        return registry.deliveryWriteNow(DEMOTION_HANDOFF_WRITE, () => record(store, evidence));
      }, { deadline, signal: options.signal });
      if (result.acquired) return result.value;
      lastBusy = registryBusy;
    } catch (error) {
      if (!(error instanceof InterruptionJournalBusyError)) throw error;
      lastBusy = error;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw lastBusy;
    // Wait outside the journal. The next attempt revalidates the host and turn.
    await pause(Math.ceil(Math.min(50, remaining)));
  }
}

/** The seat holding `conversationId`. A seat may still name an alias of the
    conversation after a migration or rebind, so both sides are compared
    canonically, as the successor's discharge check compares them. */
function orchestratorSeatFor(
  registry: AgentRegistry,
  conversationId: ViewerConversationId,
  seats: NonNullable<DemotionInterruptionOptions["seats"]>,
): { project: string; seatEpoch: number } | null {
  const active = seats();
  const seat = active.find((candidate) => candidate.conversationId?.startsWith("conversation_")
    && registry.canonicalConversationId(candidate.conversationId as ViewerConversationId) === conversationId);
  return seat ? { project: seat.project, seatEpoch: seat.seatEpoch } : null;
}

/**
 * Writes the continuation this release owes a host whose turn is in flight
 * (#1835), before anything releases it. The host's own active turn is the
 * evidence; the registry's turn word only backs it up, so a host that finished
 * its turn before the release is owed nothing unless `backgroundTasks` names
 * work that turn left running or `selfStartedWork` says its engine began
 * again by itself. Every demotion path that releases a host
 * reaches this through `handOverHostForDemotion`. False when
 * `evidenceStands` says the evidence moved after the last awaited read:
 * nothing is written, and the caller decides again.
 */
export async function recordDemotionInterruption(
  registry: AgentRegistry,
  key: SessionKey,
  current: HostState,
  options: DemotionInterruptionOptions,
  backgroundTasks: readonly string[] = [],
  selfStartedWork = false,
  /** Whether the evidence the cut was decided from still stands, asked after
      the last awaited read and before the record is written. */
  evidenceStands: () => boolean = () => true,
  publishCut: (write: () => void) => void = write => write(),
): Promise<boolean> {
  const snapshot = startupHostSnapshot(registry, key);
  const hostKey = sessionKeyId(key);
  const entry = snapshot.entries[hostKey];
  const conversation = registryConversationsForEntryKey(snapshot, hostKey).find((candidate) =>
    candidate.engine === key.engine && candidate.generations.at(-1)?.id === key.sessionId);
  if (!entry || !conversation || conversation.supersededBy) return true;
  /* Interruption obligations re-drive Claude and Codex turns a release cut;
     Copilot and Antigravity turns cut the same way are resumed by the operator. */
  if (conversation.engine === "copilot" || conversation.engine === "antigravity") return true;
  const engine = conversation.engine;
  const turnRef = hostControlFactsFromHealth(current).turnId;
  if (turnRef === null && conversation.turn.state !== "busy" && backgroundTasks.length === 0 && !selfStartedWork) return true;
  const conversationId = registry.canonicalConversationId(conversation.id);
  const generation = conversation.generations.at(-1)!;
  const transcript = await readTranscriptCutEvidence(conversation.engine, generation.path).catch(() => null);
  const seats = options.seats ?? (await import("@/lib/orchestrator/seats")).activeOrchestratorSeats;
  const custody = (row: typeof entry, owner: typeof conversation) => JSON.stringify([
    row.claimOwner, row.claimEpoch, row.structuredHost?.writerClaimEpoch, row.structuredHost?.process,
    owner.generations.at(-1), owner.turn, owner.supersededBy,
  ]);
  const expected = custody(entry, conversation);
  const readSeat = () => {
    try { return orchestratorSeatFor(registry, conversationId, seats); }
    catch (error) {
      controllerDiagnosticError("[viewer release] orchestrator seat lookup failed while recording an interruption", { hostKey, error });
      return null;
    }
  };
  return admitDemotionRecord(registry, options, readSeat, (store, seat) => {
    assertDemotionAdmissionActive(options);
    // Seat discovery can observe a completion. Validate all the evidence
    // under the registry writer before publishing the handoff.
    const fresh = startupHostSnapshot(registry, key);
    const currentEntry = fresh.entries[hostKey];
    const currentConversation = fresh.conversations[conversation.id];
    if (!currentEntry || !currentConversation || custody(currentEntry, currentConversation) !== expected || !evidenceStands()) return false;
    publishCut(() => {
      assertDemotionAdmissionActive(options);
      // The queued reader owns import and damaged-claim recovery.
      const { obligation, created } = store.record({
        conversationId,
        engine,
        hostKey,
        path: generation.path,
        owner: current.pid === null ? null : { pid: current.pid, startIdentity: current.processStartIdentity },
        claimEpoch: entry.claimEpoch,
        turnRef,
        boundary: options.boundary ?? "viewer-release",
        reason: "viewer-release",
        checkpoint: {
          lastEventKind: transcript?.lastWork?.kind ?? null,
          lastEventAt: transcript?.lastWork?.at ?? null,
          ...(backgroundTasks.length > 0 ? { backgroundTasks: [...backgroundTasks] } : {}),
        },
        seat,
        /* Still owed: the stage stays held until the successor boots and hands
           the cut to the stage's controller instead of continuing it. */
        stage: interruptionStageOf(fresh.memberships, conversationId),
      }, { importPending: false });
      options.onCut?.(obligation);
      if (created) {
        controllerDiagnosticError("[viewer release] recorded an interrupted turn owed one continuation", {
          conversationId, hostKey, turnRef, obligation: obligation.id,
        });
      }
    });
    return true;
  });
}

/** How many times a release reads a live CLI's transcript before it gives
    up on a tail that keeps moving. */
const RELEASE_TAIL_READS = 3;

/** What releasing an idle host cuts, and whether the evidence it was decided
    from still stands. */
interface IdleHostCut {
  backgroundTasks: string[];
  selfStartedWork: boolean;
  evidenceStands: () => boolean;
}

const NO_IDLE_HOST_CUT: IdleHostCut = { backgroundTasks: [], selfStartedWork: false, evidenceStands: () => true };

/**
 * What releasing an idle Claude host cuts, decided as a restart decides it
 * (docs/design/restart-cut-recognition.md, rows 5 and 6) from the host's own
 * ledger and transcript: harness background work its ended turn still waits
 * on, and work the engine began by itself after the host recorded the turn's
 * end, which nothing has ended. Releasing the host ends both with its process.
 *
 * This process is the ledger's only writer, so no append can land inside the
 * synchronous read. The CLI is alive and may be writing the transcript, so
 * the tail and the background records are each read up to three times; one
 * still uncertain records nothing, and so does a ledger that cannot be read
 * or a tail that holds no boundary for the ledger's newest turn (rows 1 and 2).
 */
async function idleHostCut(registry: AgentRegistry, key: SessionKey): Promise<IdleHostCut> {
  if (key.engine !== "claude") return NO_IDLE_HOST_CUT;
  const conversation = registryConversationsForEntryKey(startupHostSnapshot(registry, key), sessionKeyId(key)).find((candidate) =>
    candidate.engine === key.engine && candidate.generations.at(-1)?.id === key.sessionId);
  const transcriptPath = conversation && !conversation.supersededBy ? conversation.generations.at(-1)!.path : null;
  if (!transcriptPath) return NO_IDLE_HOST_CUT;
  /* The host keeps writing its ledger, and the CLI its transcript, while the
     reads below await: a decision stands only when neither file moved under
     it, and the evidence it rests on is asked again before the record. */
  for (let read = 0; read < RELEASE_TAIL_READS; read += 1) {
    const before = idleHostEvidenceIdentity(key.sessionId, transcriptPath);
    const decided = await decideIdleHostCut(key, transcriptPath);
    const evidenceStands = () => idleHostEvidenceIdentity(key.sessionId, transcriptPath) === before;
    if (evidenceStands()) return { ...decided, evidenceStands };
  }
  controllerDiagnosticError("[viewer release] an idle host's evidence kept moving under its reads; recording nothing for it", {
    hostKey: sessionKeyId(key),
  });
  return NO_IDLE_HOST_CUT;
}

/** The host ledger and the transcript as they stand, without reading either. */
function idleHostEvidenceIdentity(sessionId: string, transcriptPath: string): string {
  let transcript: string;
  try {
    const stats = fs.statSync(transcriptPath);
    transcript = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  } catch (error) {
    transcript = (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
  return `${hostTurnRecordIdentity(sessionId)}|${transcript}`;
}

/** One decision of `idleHostCut` from one read of each source. */
async function decideIdleHostCut(key: SessionKey, transcriptPath: string): Promise<Omit<IdleHostCut, "evidenceStands">> {
  const nothing = { backgroundTasks: [], selfStartedWork: false };
  const ledger = readHostTurnRecord(key.sessionId);
  let tail: StableTailRead = { integrity: "complete", prefixTruncated: false, records: [] };
  if (fs.existsSync(transcriptPath)) {
    for (let read = 0; read < RELEASE_TAIL_READS; read += 1) {
      tail = await readStableTailRecords(transcriptPath);
      if (tail.integrity === "complete") break;
    }
  }
  if (tail.integrity !== "complete") {
    controllerDiagnosticError("[viewer release] an idle host's transcript could not be read whole; recording nothing for it", {
      hostKey: sessionKeyId(key),
    });
    return nothing;
  }
  /* Rows 1 and 2: a ledger that cannot be read, or a transcript slice that
     cannot be found for its newest turn, decides nothing, and neither does
     the background work that slice would be read for. */
  const host = hostTurnReading(ledger);
  const record = engineRecordSince("claude", ledger, tail);
  if (host.state === "unreadable" || record === "unreadable" || record === "undelimited") {
    controllerDiagnosticError("[viewer release] an idle host's turn evidence could not be decided; recording nothing for it", {
      hostKey: sessionKeyId(key), ledger: host.state, record,
    });
    return nothing;
  }
  const evidence = transcriptCutEvidenceFromRecords(tail.records, "claude");
  const hostClosedTurn = host.state === "closed";
  /* The CLI may be writing while its background records are read, so this
     read is repeated like the tail's. */
  let background = await backgroundWorkAwaitedAtCut("claude", transcriptPath, evidence, Date.now(), hostClosedTurn);
  for (let read = 1; read < RELEASE_TAIL_READS && background.state !== "read"; read += 1) {
    background = await backgroundWorkAwaitedAtCut("claude", transcriptPath, evidence, Date.now(), hostClosedTurn);
  }
  if (background.state !== "read") {
    controllerDiagnosticError("[viewer release] an idle host's background work could not be read whole; recording nothing for it", {
      hostKey: sessionKeyId(key), reason: background.reason,
    });
    return nothing;
  }
  return { backgroundTasks: background.names, selfStartedWork: hostClosedTurn && record === "open" };
}

/**
 * Hands one host over to the successor before its release, recording what the
 * release cuts: a turn in flight, or what an idle Claude host was in the
 * middle of (background work it waits on, work its engine began by itself).
 * False when the release cuts nothing, so the host is simply released. Throws
 * when the host could not be marked or its record written; the caller then
 * leaves it running.
 */
export async function handOverHostForDemotion(
  registry: AgentRegistry,
  key: SessionKey,
  current: HostState,
  options: DemotionInterruptionOptions,
  readState: () => Promise<HostState>,
): Promise<boolean> {
  if (current.pid == null || current.processStartIdentity == null) return false;
  const owner = captureProcessIdentity(current.pid, undefined, current.processStartIdentity);
  const observed = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
  let marked = false;
  const markHandoff = (publishCut?: () => void) => {
    assertDemotionAdmissionActive(options);
    if (marked) return;
    const latest = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
    if (!latest || latest.claimOwner !== observed?.claimOwner || latest.claimEpoch !== observed?.claimEpoch
      || latest.structuredHost?.writerClaimEpoch !== observed?.structuredHost?.writerClaimEpoch) {
      throw new Error(`structured host ${sessionKeyId(key)} changed before Viewer demotion`);
    }
    if (!registry.markStructuredHostHandoff(key, owner, publishCut)) {
      throw new Error(`structured host ${sessionKeyId(key)} changed before Viewer demotion`);
    }
    marked = true;
  };
  /* A completion can arrive during the transcript or seat reads for any
     host. Re-read its health when that evidence moves before recording. */
  for (let attempt = 0; attempt < RELEASE_TAIL_READS; attempt += 1) {
    /* By the generation identity index: a scan of every conversation took
       long enough under retained history for a working engine's transcript
       to move between these reads on every attempt (#2761). */
    const conversation = registryConversationsForEntryKey(startupHostSnapshot(registry, key), sessionKeyId(key)).find((candidate) =>
      candidate.engine === key.engine && candidate.generations.at(-1)?.id === key.sessionId);
    const transcriptPath = conversation?.generations.at(-1)?.path;
    const before = transcriptPath ? idleHostEvidenceIdentity(key.sessionId, transcriptPath) : null;
    const evidenceStands = () => !transcriptPath || idleHostEvidenceIdentity(key.sessionId, transcriptPath) === before;
    const latest = await readState();
    if (latest.pid !== owner.pid || latest.processStartIdentity !== owner.startIdentity) {
      throw new Error(`structured host ${sessionKeyId(key)} changed before Viewer demotion`);
    }
    current = latest;
    if (!evidenceStands()) continue;
    const inFlight = current.status === "active" || current.status === "attention";
    const idle = !inFlight && current.status === "idle" ? await idleHostCut(registry, key) : NO_IDLE_HOST_CUT;
    if (!evidenceStands() || !idle.evidenceStands()) continue;
    if (!inFlight && idle.backgroundTasks.length === 0 && !idle.selfStartedWork) return marked;
    if (await recordDemotionInterruption(
      registry, key, current, options, idle.backgroundTasks, idle.selfStartedWork,
      () => evidenceStands() && idle.evidenceStands(), markHandoff,
    )) {
      if (marked) return true;
      // A conversation with no owed continuation still needs its handoff.
      const published = await registry.deliveryWriteOrBusy(DEMOTION_HANDOFF_WRITE, () => {
        if (!evidenceStands() || !idle.evidenceStands()) return false;
        assertDemotionAdmissionActive(options);
        markHandoff();
        return true;
      });
      if (published) return true;
    }
  }
  throw new Error(`structured host ${sessionKeyId(key)} evidence kept moving before Viewer demotion`);
}

const backgroundCustodyRetryReasons = new Set([
  "background transcript recovery is pending", "background transcript recovery is pending cache capacity",
  "background read concurrency exceeds its bound",
  "the transcript changed under the read", "the transcript shrank under the read",
  "the transcript ends on an unterminated record",
]);
const nativeCustodyRetryReasons = new Set([
  "boundary recovery pending", "transcript changed during read",
  "transcript changed during checkpoint", "incomplete native overlap",
  "incomplete native record", "incomplete appended native record", "short transcript read",
]);

/** Retain the stdio reader through foreground and background settlement.
 * Every planned release (registered or unpublished) uses this same custody
 * loop, including an idle start and a foreground end between health reads. */
async function settleClaudeWorkBeforeDemotion(
  registry: AgentRegistry,
  key: SessionKey,
  host: EngineHost,
  ownerRow: AgentRegistryEntry,
  deadline: number,
  options: DemotionInterruptionOptions,
  assertActive: () => void,
): Promise<{ stands: () => boolean; completedTurn?: string }> {
  const process = ownerRow.structuredHost?.process;
  if (!process) {
    if ((await host.health()).pid !== null) throw new Error(`Claude host ${sessionKeyId(key)} has no recorded process during planned-succession custody`);
    return { stands: () => true };
  }
  let artifactIdentity: string | undefined;
  let waitingFor: string | undefined;
  const assertClaim = () => {
    assertActive();
    const row = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
    if (!row || row.claimOwner !== ownerRow.claimOwner || row.claimEpoch !== ownerRow.claimEpoch
      || row.artifactPath !== ownerRow.artifactPath
      || row.structuredHost?.writerClaimEpoch !== ownerRow.structuredHost?.writerClaimEpoch
      || row.structuredHost?.process?.pid !== process.pid
      || row.structuredHost.process.startIdentity !== process.startIdentity
      || row.structuredHost.process.bootEpoch !== process.bootEpoch) {
      throw new Error(`Claude host ${sessionKeyId(key)} owner changed during planned-succession custody`);
    }
    if (ownerRow.artifactPath) {
      try {
        const stat = fs.statSync(ownerRow.artifactPath, { bigint: true });
        const identity = `${stat.dev}:${stat.ino}`;
        if (artifactIdentity !== undefined && artifactIdentity !== identity) throw new Error("native artifact identity changed");
        artifactIdentity = identity;
      } catch (error) {
        if (artifactIdentity !== undefined || (error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new Error(`Claude host ${sessionKeyId(key)} native artifact changed during planned-succession custody`);
        }
      }
    }
    if (Date.now() >= deadline) throw new Error(`Claude host ${sessionKeyId(key)} planned-succession custody deadline expired${waitingFor ? ` (${waitingFor})` : ""}`);
  };
  assertClaim();
  const initial = await host.health();
  assertClaim();
  const events = host.attach(initial.eventCursor)[Symbol.asyncIterator]();
  let next = events.next();
  let lastTerminal = -1;
  let completedTurn: string | undefined;
  let backgroundAfter: number | null = null;
  const native = new AgentTranscriptCache(1);
  try {
    for (;;) {
      assertClaim();
      if (processIdentityStatus(process) === "dead") return { stands: () => { assertClaim(); return true; } };
      const current = await host.health();
      assertClaim();
      if (current.pid !== process.pid || current.processStartIdentity !== process.startIdentity) {
        throw new Error(`Claude host ${sessionKeyId(key)} process changed during planned-succession custody`);
      }
      if (current.status === "attention") throw new Error(`Claude host ${sessionKeyId(key)} awaits operator input during planned-succession custody`);
      if (current.status === "idle" && current.activeTurnRef === null) {
        const pathname = ownerRow.artifactPath;
        const before = pathname ? idleHostEvidenceIdentity(key.sessionId, pathname) : hostTurnRecordIdentity(key.sessionId);
        const delivered = host.agentStateMemory?.().deliveredNativeTurnId;
        // A broker that has ended a turn needs readable native evidence. A
        // missing artifact cannot erase a background obligation. A fresh
        // broker that has never ended a turn still has no native work to read.
        const work = pathname && (delivered !== undefined || fs.existsSync(pathname))
          ? await (options.backgroundWorkCache
            ? options.backgroundWorkCache.acquire(pathname, Date.now())
            : verifiedBackgroundWork(pathname, Date.now()))
          : delivered !== undefined ? { state: "unreadable" as const, reason: "native background artifact is missing" }
            : { state: "read" as const, names: [] };
        assertClaim();
        // Recovery, capacity and a writer's in-flight append defer this same
        // operation under its original deadline. None authorizes release.
        waitingFor = work.state === "unreadable" ? work.reason : undefined;
        if (work.state === "unreadable" && !backgroundCustodyRetryReasons.has(work.reason)) {
          throw new Error(`Claude host ${sessionKeyId(key)} planned-succession custody: ${work.reason}`);
        }
        const evidenceStands = () => {
          assertClaim();
          return before === (pathname ? idleHostEvidenceIdentity(key.sessionId, pathname) : hostTurnRecordIdentity(key.sessionId));
        };
        const boundary = pathname && fs.existsSync(pathname) ? await native.acquire({ engine: "claude", path: pathname,
          revision: process.startIdentity!, localRef: null, observedAt: Date.now() }) : null;
        assertClaim();
        if (boundary && !boundary.turn.determined) {
          if (!nativeCustodyRetryReasons.has(boundary.turn.why)) {
            throw new Error(`Claude host ${sessionKeyId(key)} planned-succession custody: ${boundary.turn.why}`);
          }
          waitingFor = boundary.turn.why;
        }
        const nativeSettled = !boundary || boundary.turn.determined && boundary.turn.value.state !== "open";
        if (delivered !== undefined && boundary?.turn.determined && boundary.turn.value.state === "absent") {
          throw new Error(`Claude host ${sessionKeyId(key)} native artifact lost its delivered opening during planned-succession custody`);
        }
        // The native writer can finish before stdio delivers even its first
        // background frame. Preserve the broker's last delivered opening so
        // demotion beginning in that window still waits for its result.
        const nativeDelivered = delivered === undefined || !boundary || delivered !== null && boundary.turn.determined
          && boundary.turn.value.nativeId === delivered;
        if (work.state === "read" && (work.names.length || !nativeSettled || !nativeDelivered)) backgroundAfter ??= current.eventCursor;
        if (nativeSettled && nativeDelivered && work.state === "read" && work.names.length === 0 && (backgroundAfter === null || lastTerminal > backgroundAfter)
          && evidenceStands()) return { stands: evidenceStands, completedTurn };
      }
      // One pending stream read survives polling ticks. A transcript completion
      // alone cannot release the broker before it delivers the terminal result.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const event = await Promise.race([next, new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), Math.min(250, Math.max(1, deadline - Date.now())));
      })]).finally(() => clearTimeout(timer));
      assertClaim();
      if (event) {
        if (event.done) {
          // A broken event stream cannot prove settlement. Keep the process
          // and persist the owed interruption before reporting the refusal.
          const current = await host.health();
          assertClaim();
          await handOverHostForDemotion(registry, key, current, options, () => host.health());
          assertClaim();
          throw new Error(`Claude host ${sessionKeyId(key)} event stream ended during planned-succession custody`);
        }
        if (event.value.kind === "turn-ended") {
          lastTerminal = event.value.seq;
          completedTurn = event.value.status === "completed" ? event.value.turnId : undefined;
        }
        next = events.next();
      }
    }
  } finally {
    await events.return?.();
    assertClaim();
  }
}

/** The single release boundary for a Claude handle held by this Viewer,
 * including startup's retained handles before controller registration. The
 * caller supplies its identity-bound release and stop origin; no await may
 * separate the final evidence check from entering that release. */
export async function releaseClaudeHostForDemotion(
  registry: AgentRegistry | null | undefined,
  key: SessionKey,
  host: EngineHost,
  options: DemotionInterruptionOptions,
  release: () => Promise<void>,
  assertActive: () => void = () => {},
): Promise<void> {
  assertActive();
  if (key.engine !== "claude") throw new Error("Claude custody requires a Claude host");
  const deadline = Date.now() + BACKGROUND_TASK_WAIT_CEILING_MS;
  const rowBefore = registry && startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
  if (!rowBefore) {
    const current = await host.health();
    if (current.pid !== null && current.status !== "dead" && current.status !== "unhosted") {
      throw new Error(`Claude host ${sessionKeyId(key)} has no registry custody during planned succession`);
    }
  }
  for (;;) {
    const custody = registry && rowBefore
      ? await settleClaudeWorkBeforeDemotion(registry, key, host, rowBefore, deadline, options, assertActive) : undefined;
    const current = await host.health();
    assertActive();
    if (!rowBefore?.structuredHost?.process && current.pid !== null
      && current.status !== "dead" && current.status !== "unhosted") {
      throw new Error(`Claude host ${sessionKeyId(key)} has no recorded process during planned-succession custody`);
    }
    let handedOver = false;
    if (registry) handedOver = await handOverHostForDemotion(registry, key, current, options, () => host.health());
    else if ((current.status === "active" || current.status === "attention")
      && current.pid !== null && current.processStartIdentity !== null) {
      throw new Error(`Claude host ${sessionKeyId(key)} changed before Viewer demotion`);
    }
    if (custody && !custody.stands()) continue;
    assertActive();
    if (!handedOver && custody?.completedTurn && rowBefore && current.status === "idle") {
      options.onCompletedTurn?.(sessionKeyId(key), rowBefore.claimEpoch, custody.completedTurn);
    }
    await release();
    return;
  }
}

/** Releases every engine host owned by this Viewer before release demotion.
 *
 * Structured engines run outside the Viewer container namespace, so exiting
 * the Viewer does not end them. Release the process-scoped registrations while
 * their transports and writer fences still exist; the promoted Viewer can then
 * claim each durable row on its bounded startup retry. All releases begin in
 * one turn so several slow engine shutdowns consume one grace window.
 *
 * A surviving native Codex listener keeps its turn and callback ownership.
 * Claude brokers retain their pipes through foreground/background settlement
 * and terminal delivery. A cut on another host records the continuation it
 * owes first (#1835); the store retries and falls back to its pending journal.
 * A host whose obligation cannot be written keeps its engine and turn, and
 * the failure is reported with the rest. */
export async function releaseStructuredDeliveryHostsForDemotion(
  options: DemotionInterruptionOptions = {},
): Promise<void> {
  (await import("@/lib/agentState/service")).stopAgentStateService();
  const registered = state.activeRegistrations?.() ?? [];
  const ids = new Set(registered.map(({ key }) => sessionKeyId(key)));
  const registrations = [...registered, ...[...unpublishedLaunchHosts.values()].filter(({ key }) => !ids.has(sessionKeyId(key)))];
  const release = releaseStructuredDeliveryHost;
  if (registrations.length === 0) return;
  const outcomes = await Promise.allSettled(registrations.map(async ({ key, host }) => {
    const registry = unpublishedLaunchHosts.get(sessionKeyId(key))?.registry ?? state.activeRegistry;
    const releaseOwned = () => withHostStopOrigin({ path: "deploy-cut", operationId: options.boundary ?? sessionKeyId(key) }, () => release(key, host));
    try {
      if (key.engine === "claude") {
        await releaseClaudeHostForDemotion(registry, key, host, options, async () => {
          if (!await releaseOwned()) throw new Error(`Claude host ${sessionKeyId(key)} registration changed during planned-succession release`);
        });
        return;
      }
      if (!registry || !await detachCodexHostForViewerRestart(registry, key, host)) {
        const current = await host.health();
        if (registry) await handOverHostForDemotion(registry, key, current, options, () => host.health());
        else if ((current.status === "active" || current.status === "attention")
          && current.pid !== null && current.processStartIdentity !== null) {
          throw new Error(`structured host ${sessionKeyId(key)} changed before Viewer demotion`);
        }
      }
      await releaseOwned();
    } catch (error) {
      controllerDiagnosticError("[viewer release] structured host demotion failed", {
        hostKey: sessionKeyId(key), error,
      });
      throw error;
    }
  }));
  const failures = outcomes.flatMap(outcome => outcome.status === "rejected" ? [outcome.reason] : []);
  if (failures.length > 0) {
    throw new AggregateError(failures, `failed to release ${failures.length} structured host(s) during Viewer demotion`);
  }
}

/**
 * Ends a host this generation still holds, through its own lifecycle: the
 * engine host is released and its registry row retired in one move. `expected`
 * pins that to one process — a registration whose host is a different process
 * is refused rather than terminated. False when no registration owns the key,
 * or when the one that does is not the caller's host: the caller then has only
 * the process to go on (the resources rail's released/orphaned rows, #1199).
 */
export async function terminateStructuredDeliveryHost(
  key: SessionKey,
  expected?: Readonly<ProcessIdentity>,
  authorizeAsync?: () => Promise<{ status: 403 | 409 | 500; error: string } | null>,
  onAccepted?: () => void,
): Promise<boolean> {
  const process = expected ?? (state.activeRegistry ? startupHostSnapshot(state.activeRegistry, key).entries[sessionKeyId(key)]?.structuredHost?.process : undefined);
  if (!process) return await state.terminateActiveHost?.(key, expected, authorizeAsync, onAccepted) ?? false;
  return withRecordedHostFence(process, async () => await state.terminateActiveHost?.(key, expected, authorizeAsync, onAccepted) ?? false);
}


/** Live observations only; history with no observation time never invents one. */
export function observeDeliveryEcho(
  progress: Pick<DeliveryProgressSink, "mark"> & { get(id: string): { conversationId: string } | null | undefined; timing(id: string, fields: { engineEchoAt: string }): unknown },
  conversationId: string,
  echo: { operationId: string; at: string | null; attachedAt?: string; memberOperationIds?: string[] },
  observedLive = true,
): void {
  if (!observedLive || !echo.at) return;
  for (const id of echo.memberOperationIds ?? [echo.operationId]) {
    try {
      if (progress.get(id)?.conversationId === conversationId) {
        try {
          progress.mark?.(id, "echo-received", echo.at);
          if (echo.attachedAt) progress.mark?.(id, "echo-attached", echo.attachedAt);
        } catch { /* Preserve the existing arrival observation if diagnostics fail. */ }
        progress.timing(id, { engineEchoAt: echo.at });
      }
    } catch { /* Observations never delay journal delivery. */ }
  }
}
