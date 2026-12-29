import { registryOpenSpawnReceipts } from "@/lib/agent/registry";
import path from "node:path";
import { restoreStageGitGuard } from "@/lib/git/stageAttemptGuard";
import { realExec } from "@/lib/workflows/provision";
import { stageGitEnvironment } from "./stageGitEnvironment";
import { withHostStopOrigin } from "./hostExit";
import { checkoutMergerCustody, checkoutMergerHostKey, checkoutMergerOperationId, checkoutMergerTurn, checkoutMergerWithinWindow, currentCheckoutMerger,
  readCheckoutMergerCuts, CHECKOUT_MERGER_BOUNDARY, CHECKOUT_MERGER_WINDOW_MS, type CheckoutMergerCut } from "./checkoutMergerRecovery";
import { hasRuntimeSwitchKill } from "@/lib/pipelines/runtimeSwitch";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { sessionOriginFor } from "@/lib/agent/pluginAllowlist";
import { startupSnapshot, startupHostSnapshot, startupStructuredHostEntries, withStartupRowScope, startupHostInScope, startupStructuredHostKeys, startupWorkKeys, withStartupWork, outsideStartupWork, type StartupWorkKeys } from "./startupSnapshot";
import { startupClaimLedger, readStartupPendingOperationSet, startupPendingOperationSetDigest, type StartupOperationEvidence } from "./deploymentLedger";
import { startupRowRetries, startupRowReason, startupRowNotice, type StartupRowReason } from "./startupRowRetries";
import { verifiedCodexSocketOwner } from "./codexSocketTransport";
import { orphanedHostNoticeContext, unreachableOrphanedHost } from "./orphanedHost";
import { ORPHAN_FOLLOW_UP_DELAYS_MS, surfaceOrphanedHosts, orphanedHostAlarmKeys } from "./orphanedHostAlarm";
import { waitForStateLock } from "@/lib/state/lockWait";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { launchedWorkerFromRecords } from "@/lib/agent/launchedWorker";
import { readOnlyRoleProfile } from "@/lib/agent/readOnlyRole";
import { operatorDecisionFormsRequired } from "@/lib/orchestrator/operatorDecisionForms";
import { learnedRulesForLaunchProfile, memoryStartIdentity, roleMemoryProfileForIdentity } from "@/lib/memory/roleLaunch";
import type { MemoryDeliveryReceipt } from "@/lib/memory/deliveryLedger";
import { storedOperatorRoot } from "@/lib/memory/operatorMemory";
import { codexNativeMemoryEnabled } from "@/lib/agent/codexSpawnPolicy";
import fs from "node:fs";
import { recordedHostHeld } from "@/lib/recordedChecks/store";
import { AsyncLocalStorage } from "node:async_hooks";
import { forEachCooperatively, yieldToRuntime } from "@/lib/cooperative";
import { performanceSpans } from "@/lib/performanceSpans";

import { withoutUnsupportedApiCredentials } from "@/lib/environmentIsolation";

import { accountManager } from "@/lib/accounts/manager";
import { turnStateFromRecords } from "@/lib/accounts/migration/turnState";
import { launchProfileEngineReadOnly, type ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { agentRegistry, conversationIdsResolvingTo, normalizeRegistry, resolveConversationAlias, structuredClaimIdentity, type AgentRegistry, type AgentRegistryEntry, type StructuredHostClaimDecision, type ProcessIdentity, type RegistryFile, type SpawnReceipt } from "@/lib/agent/registry";
import { registryKeysMatching, registryRowsMatching, registryConversationsForEntryKey, hotRegistryRows, registryStartupSelectionProof, registryStartupSelectionUnchanged, registryStartupSnapshotChanges } from "@/lib/agent/sqliteRegistryStore";
import { readClaudePermissionMode } from "@/lib/agent/claudePermissionMode";
import { effectiveClaudePermissionMode } from "@/lib/agent/cli";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { activeOrchestratorSeats, type OrchestratorSeat } from "@/lib/orchestrator/seats";
import { captureProcessIdentity, processIdentityMayOwn, processIdentityStatus, sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { assertDarwinStructuredRuntime } from "@/lib/proc/darwinIdentity";
import { readStableTailRecords, type StableTailRead } from "@/lib/scanner/activity";
import { stateLockProcessKind } from "@/lib/state/lockWait";
import { statePath } from "@/lib/configDir";
import { recipientPipelineEvidenceRevision, type PipelineRecipientSelection } from "@/lib/state/sqliteStateStore";
import { loadPipelineOwnershipForStartupAsync, pipelineRegistryHealthAsync, withPipelineStartupAdmission } from "@/lib/pipelines/store";

import {
  adoptClaudeRegistryHosts,
  adoptCodexRegistryHosts,
  codexBootAdoptionRetired,
  detachCodexHostForViewerRestart,
  flushStructuredHostPersistence,
  demoteSkippedStructuredRegistryHosts,
  reconcileDeadStructuredRegistryHostsOffLoop,
  type AdoptedClaudeHost,
  type AdoptedCodexHost,
  type AdoptedHostCustody,
  type StructuredHostAdoptionFilter,
  matchesStructuredHostCustody,
  structuredHostCustody,
} from "./registry";
import { isRuntimeHostTransportFailure, RuntimeHostUnavailableError, runtimeHostClient, type RuntimeHostClient } from "./client";
import { RUNTIME_RPC_DEADLINE_MS, RUNTIME_STARTUP_READ_DEADLINE_MS } from "./deadlines";
import { forEachStartupBatch, STRUCTURED_STARTUP_PASS_DEADLINE_MS, StructuredStartupDeadlineError, type StructuredStartupDeadline } from "./startupWork";
import type { RuntimeSession } from "./contracts";
import { STARTUP_SESSION_VERSION_BATCH, terminalRetryOperationId, type RuntimeOperationResult, type RuntimeStartupOperationCursor, type StartupRuntimeSession } from "./contracts";
import {
  bindStructuredDeliveryQueue,
  completeStructuredDeliveryQueueStartup,
  publishStructuredDeliveryHost,
  updateStructuredStartupDeferral,
  allowStructuredStartupRecovery,
  hasStructuredDeliveryController,
  requireStructuredDeliveryControllerPublication,
  hasStructuredDeliveryHost,
  structuredDeliveryRegistration,
  structuredDeliveryRegistrations,
  handOverHostForDemotion,
  releaseClaudeHostForDemotion,
  onStructuredDeliveryHostReleased,
  releaseStructuredDeliveryHostsForDemotion,
  releaseStructuredDeliveryHost,
  type DemotionInterruptionOptions,
} from "./structuredDeliveryController";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { enqueueStructuredMessage } from "./structuredMessageDelivery";
import { INTERRUPTED_CODEX_CONTINUATION_OPERATION_PREFIX, INTERRUPTED_CODEX_CONTINUATION_TEXT, RECOVERY_NOTICE_ORIGIN } from "./recoveryNotices";
import { ownedDeliveryProgressStore, type DeliveryProgressRecord } from "./deliveryProgress";
import { admissionRecordStanding, recordDirectWait, stillAtStep, stillOwnsRecord } from "./recordWait";
import { sendReceiptFor } from "./sendSettlement";
import { structuredContentDigest } from "./structuredContent";
import { STRUCTURED_DELIVERY_TIMING } from "./structuredDeliveryQueue";
import { delegatusOriginForRecipient } from "./agentMessageAuthor";
import { claudeHostLaunchPaths, materializeOwnedStructuredHostAccess, tempOwnerForConversation, recoverPendingStructuredSpawns, structuredHostAccessPolicy, structuredHostCell, prepareDiskCleanerHost, assertReadOnlyRoleSandbox } from "./structuredSpawn";
import { backgroundWorkAwaitedAtCut, conversationTurnLiveness, engineRecordSince, hostTurnReading, readTranscriptEvidence, restartCutDecision, transcriptCutEvidenceFromRecords, transcriptEvidenceFromRecords, type EngineRecordState, type TranscriptCutEvidence, type TranscriptEventKind, type TurnLivenessDependencies } from "./liveness";
import { drainRuntimeEventSyncs, hostTurnRecordIdentity, hostTurnRecordModifiedAt, readHostTurnRecord } from "./eventStore";
import type { CutIdentity } from "@/lib/selfUpdate/protectedWorkInventory";
import { holdRestartCutRow, recordRestartCutRecognition, releaseRestartCutRow, setRestartCutHeldRows } from "./restartCutHold";
import { markStructuredHostStartupProgress, type StructuredHostStartupPhase } from "./startupStatus";
import { startupDiagnostic } from "../startupDiagnostics";
import { launchServiceTier } from "./codexTurnProfile";
import { TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH, type TelegramGrantCheck } from "./telegramConnectorEnv";
import { carryCutTurn, telegramWithheld, turnHasTeammateInput } from "./telegramAuthority";
import {
  interruptionBackgroundDescriptions,
  interruptionContinuationText,
  ORPHAN_STOP_BOUNDARY,
  interruptionObligationDirectory,
  interruptionObligationStore,
  InterruptionJournalBusyError,
  readInterruptionObligations,
  withInterruptionObligationAdmission,
  initializeRecipientInterruptionIndex,
  recipientInterruptionEvidence,
  recipientInterruptionObligationStore,
  RecipientInterruptionEvidenceError,
  interruptionObligationUnresolved,
  interruptionStageOf,
  restartCutProposal,
  REVIEWER_CUT_RESOLUTION,
  STAGE_CUT_RESOLUTION,
  submittedContinuationOutcome,
  type InterruptionObligation,
  type InterruptionObligationStore,
  type InterruptionStage,
} from "./interruptionObligations";

type AdoptedStructuredHost = AdoptedCodexHost | AdoptedClaudeHost;
let adoptedHosts: AdoptedStructuredHost[] = [];
let retryAdoptedHosts: AdoptedStructuredHost[] = [];
/* The retry runner logs each failure; this diagnostic names the deferred work once. */
let deferredAdoptionLogged = false;
type RecipientStartupAuthority = Required<Pick<import("./structuredRecovery").StructuredRecoveryRequest,
  "admissionGuard" | "authorityGuard" | "acceptSuccessorClaim">> & {
    /** Renews a refused proof once the startup pass has moved on, or at
        once with `force` while that pass is stuck. */
    refreshForRetry: (options?: { force?: boolean }) => Promise<void>;
  };
type StartupPassState = {
  restartCutObservations?: Map<string, { owner: string; at: number; transcript: string; workAt: number | null }>;
  recipients?: Map<string, Promise<RecipientStartupAuthority>>;
  reportedInterruptionRefusals?: Set<RecipientInterruptionEvidenceError["category"]>;
  recipientDependencies?: StructuredStartupDependencies;
  recipientAttempt?: object;
  /** The host rows this process has found cut. The set silences the generic
      Codex nudge for them and gates nothing else. */
  cutHostKeys?: Set<string>;
  generation?: string | null;
  checkpoint?: StartupPassCheckpoint;
  replacedHosts?: Map<string, SessionKey>;
  retained?: AdoptedStructuredHost[];
  recoveries?: OrchestratorRestartRecoveryTarget[];
  pending?: Promise<AdoptedStructuredHost[]>;
  pendingScope?: "full" | "rows";
  ready?: AdoptedStructuredHost[];
};

interface StartupPassCheckpoint extends StartupMembershipCheckpoint {
  generation: string | null;
  signal?: AbortSignal;
  restartCuts: Map<string, RestartCutTranscriptRead>;
  transcripts: Map<string, TranscriptRefreshCheckpoint>;
  runtime?: RuntimeStartupCheckpoint;
  continuationSessions?: RuntimeStartupCheckpoint;
  finalization?: {
    controller: ReturnType<typeof requireStructuredDeliveryControllerPublication>;
    client: RuntimeHostClient;
    work: StartupWorkKeys;
    phase: "delivery" | "continuations" | "spawns" | "cleanup";
    current: () => boolean;
    resume: () => Promise<AdoptedStructuredHost[]>;
  };
}
// Instrumentation and routes can load separate module instances in standalone.
const processStartup = process as typeof process & {
  __llvStructuredStartupPasses?: WeakMap<AgentRegistry, StartupPassState>;
};
const startupPasses = processStartup.__llvStructuredStartupPasses ??= new WeakMap<AgentRegistry, StartupPassState>();
/* The pass states this module made, weakly, so a released host can be taken
   out of the hosts they carry to the next pass. */
const startupPassStates = new Set<WeakRef<StartupPassState>>();

function startupPassState(registry: AgentRegistry): StartupPassState {
  let state = startupPasses.get(registry);
  if (!state) {
    state = {};
    startupPasses.set(registry, state);
    startupPassStates.add(new WeakRef(state));
  }
  return state;
}

/** A host the delivery controller released, terminated or detached after
    retirement is gone for good: no later pass may retain or publish it.
    Held here, every host adopted at boot stayed reachable for the life of
    the process with all it kept in memory. */
const releasedStartupHosts = new WeakSet<object>();
const startupHostCustody = new WeakMap<object, AdoptedHostCustody>();
type StartupHostHandle = { key: SessionKey; host: object };

/** The hosts of a pass, less any released while the pass was running. */
function unreleasedStartupHosts(hosts: AdoptedStructuredHost[]): AdoptedStructuredHost[] {
  return hosts.some((item) => releasedStartupHosts.has(item.host)) ? hosts.filter((item) => !releasedStartupHosts.has(item.host)) : hosts;
}

function forgetReleasedStartupHost(host: object): void {
  releasedStartupHosts.add(host);
  const kept = (item: AdoptedStructuredHost) => item.host !== host;
  adoptedHosts = adoptedHosts.filter(kept);
  retryAdoptedHosts = retryAdoptedHosts.filter(kept);
  for (const reference of startupPassStates) {
    const state = reference.deref();
    if (!state) { startupPassStates.delete(reference); continue; }
    if (state.ready) state.ready = state.ready.filter(kept);
    if (state.retained) state.retained = state.retained.filter(kept);
  }
}
onStructuredDeliveryHostReleased(forgetReleasedStartupHost);

/** Rows a completed pass left exactly as they were because their pipeline's
    evidence (an alive or unverifiable survivor, an unreadable record) does not
    yet admit a replacement, or because their restart cut evidence could not be
    decided or moved after it was (`held`). The pass itself is complete: the
    boot is ready, every unrelated host is published and pending-spawn recovery
    has run. What remains is a re-probe of this evidence alone, on a bounded
    backoff, and the adoption pass runs again only when that evidence has
    changed. */
interface DeferredStructuredStartup {
  checkpoint?: StartupPassCheckpoint;
  hostKeys: readonly string[];
  pipelineHostKeys: readonly string[];
  conversationIds: ReadonlySet<string>;
  fencedReceipts: number;
  /** Rows held for their restart cut evidence, by the stamp last seen. */
  held: Map<string, RestartCutStamp>;
  retryHostKeys: ReadonlySet<string>;
  /** The delay reached its cap with nothing moving, and pending work was
      admitted to the held rows once. */
  capAdmitted: boolean;
  message: string;
  delayMs: number;
  /** A row retry may add evidence while this re-probe is already scheduled. */
  probeScheduled?: boolean;
}
const DEFERRED_STARTUP_REPROBE_INITIAL_MS = 1_000;
const DEFERRED_STARTUP_REPROBE_MAX_MS = 30_000;
let deferredStartup: DeferredStructuredStartup | null = null;

export function structuredStartupDeferral(): {
  hostKeys: readonly string[];
  fencedReceipts: number;
  message: string;
  nextProbeMs: number;
} | null {
  if (!deferredStartup) return null;
  const { hostKeys, fencedReceipts, message, delayMs } = deferredStartup;
  return { hostKeys, fencedReceipts, message, nextProbeMs: delayMs };
}

function retainAdoptedHosts(
  retained: readonly AdoptedStructuredHost[],
  adopted: readonly AdoptedStructuredHost[],
): AdoptedStructuredHost[] {
  const hosts = new Map(retained.map((item) => [sessionKeyId(item.key), item]));
  for (const item of adopted) {
    const key = sessionKeyId(item.key);
    if (!hosts.has(key)) hosts.set(key, item);
  }
  return [...hosts.values()];
}

function retainedStartupHostIsCurrent(
  snapshot: RegistryFile,
  item: StartupHostHandle,
  retainedTerminalHostKeys: ReadonlySet<string> = new Set(),
  seats: readonly OrchestratorSeat[] = [],
): boolean {
  const key = sessionKeyId(item.key);
  const entry = snapshot.entries[key];
  if (releasedStartupHosts.has(item.host) || !entry?.structuredHost || entry.status === "dead" || entry.status === "unhosted"
    || !startupHostOwnsEntry(item, entry)) return false;
  const conversation = registryConversationsForEntryKey(snapshot, key).find((candidate) =>
    candidate.engine === item.key.engine
      && candidate.generations.at(-1)?.id === item.key.sessionId);
  // A surviving current seat is adopted without a restart obligation. Its
  // terminal turn must remain hosted through every later reconciliation.
  const currentIdleSeat = conversation && item.key.engine === "codex"
    && seats.some(seat => seat.state === "active"
      && resolveConversationAlias(snapshot, seat.conversationId as ViewerConversationId) === conversation.id);
  return Boolean(conversation
    && !conversation.supersededBy
    && (conversation.turn.state !== "terminal" || retainedTerminalHostKeys.has(key) || currentIdleSeat));
}

function rememberStartupHostCustody(registry: AgentRegistry, item: AdoptedStructuredHost): void {
  if (startupHostCustody.has(item.host)) return;
  if (item.custody) {
    startupHostCustody.set(item.host, item.custody);
    return;
  }
  // Injected adopters may omit the binding evidence. Capture it on their
  // first callback or return, before that adapter can be carried to a retry.
  const entry = startupHostSnapshot(registry, item.key).entries[sessionKeyId(item.key)];
  const custody = structuredHostCustody(entry);
  if (custody) startupHostCustody.set(item.host, custody);
}

function startupHostOwnsEntry(item: StartupHostHandle, entry: AgentRegistryEntry | undefined): boolean {
  return matchesStructuredHostCustody(startupHostCustody.get(item.host), entry);
}

async function revalidateRetainedStartupHosts(
  registry: AgentRegistry,
  retained: readonly AdoptedStructuredHost[],
  retainedTerminalHostKeys: ReadonlySet<string> = new Set(),
  currentSeats: () => readonly OrchestratorSeat[] = () => [],
  onReplacement?: (key: SessionKey) => void,
): Promise<AdoptedStructuredHost[]> {
  let remaining = [...retained];
  for (;;) {
    const current: AdoptedStructuredHost[] = [];
    const retired: Array<{ item: AdoptedStructuredHost; ownsEntry: boolean }> = [];
    for (const item of remaining) {
      const key = sessionKeyId(item.key);
      const snapshot = startupHostSnapshot(registry, item.key);
      if (!startupHostInScope(registry, key)
        || retainedStartupHostIsCurrent(snapshot, item, retainedTerminalHostKeys, currentSeats())) current.push(item);
      else {
        const entry = snapshot.entries[key];
        const ownsEntry = startupHostOwnsEntry(item, entry);
        if (!ownsEntry && entry?.structuredHost && entry.status !== "dead" && entry.status !== "unhosted") onReplacement?.(item.key);
        retired.push({ item, ownsEntry });
      }
    }
    // Return a fresh set without a cleanup await after its retention checks.
    // Each cleanup pass removes at least one candidate, bounding rechecks.
    if (retired.length === 0) return current;
    await forEachStartupBatch(retired, async ({ item, ownsEntry }) => {
      const stillOwns = ownsEntry
        && startupHostOwnsEntry(item, startupHostSnapshot(registry, item.key).entries[sessionKeyId(item.key)]);
      if (!stillOwns && "detachAfterStartupCustodyLoss" in item.host) item.host.detachAfterStartupCustodyLoss();
      const release = () => withHostStopOrigin({ path: "startup-retained-host-release", operationId: sessionKeyId(item.key) }, async () => {
        if (!await releaseStructuredDeliveryHost(item.key, item.host)) {
          await item.host.release();
          await flushStructuredHostPersistence(item.host);
        }
        forgetReleasedStartupHost(item.host);
      });
      if (item.key.engine === "claude" && stillOwns) {
        const budget = startupReadBudget.getStore();
        await releaseClaudeHostForDemotion(registry, item.key, item.host, {
          signal: budget?.signal, deadline: budget?.deadline, assertActive: assertStartupReadActive,
        }, release, assertStartupReadActive);
      }
      else await release();
    }, assertStartupReadActive);
    remaining = current;
  }
}

const RUNTIME_EFFECT_PAGE_SIZE = 100;
const STRUCTURED_HOST_OPERATION_EFFECT_KINDS = [
  "runtime.send",
  "runtime.steer",
  /* #1560. Startup already re-hosts a conversation holding a pending injection
     through the `recentOperations` status filter, which admits any kind but
     `kill`; this list is the other source and only diverges once an operation
     has aged out of that window. Keeping the two consistent is the point. */
  "runtime.inject",
  "runtime.interrupt",
  "runtime.answer",
  "runtime.spawn",
  "runtime.reconfigure",
  "runtime.compact",
] as const;

interface StructuredStartupSignals {
  hostedRunningConversationIds: ReadonlySet<string>;
  pendingOperationConversationIds: ReadonlySet<string>;
  pendingCodexContinuationConversationIds: ReadonlySet<string>;
  /** Ordered send evidence, including pending and unknown outcomes that
      must settle before an interrupted turn can be continued. */
  admittedMessages: ReadonlyMap<string, readonly {
    idempotencyKey: string;
    deliveredAt: number | null;
    pending: boolean;
  }[]>;
  evidenceIsCurrent?: () => Promise<boolean>;
  claimProofs?: Map<string, { stamps: Map<string, string | number | null>; listener?: string | null; witness: StartupRuntimeWitness }>;
  changedForAdoption?: (candidates: ReadonlySet<string>) => Promise<Set<string>>;
}

const TRANSCRIPT_REFRESH_CONCURRENCY = 16;
/** A batched startup demotion releases the pipeline lease once its hold
    reaches this; the lease budget warns at 100 ms. */
const STARTUP_DEMOTION_HOLD_MS = 40;
/** Owed continuations older than this are retired unsent: a turn cut that
    long ago has been looked at by someone, and a paid turn resuming it now
    would act on a stale picture. */
const INTERRUPTION_OBLIGATION_MAX_AGE_MS = 24 * 3_600_000;

/** The turn a restart cut off, as the transcript recorded it. Captured once at
    boot and carried across startup retries so the message a seat receives never
    changes underneath its own delivery reservation. */
interface SeveredTurnEvidence {
  kind: TranscriptEventKind | null;
  at: number | null;
  /** The liveness decision's own words, for the startup log. */
  reason: string;
}

interface OrchestratorRestartRecoveryTarget {
  statusAtCapture: AgentRegistryEntry["status"];
  project: string;
  conversationId: ViewerConversationId;
  path: string;
  seatEpoch: number;
  hostKey: string;
  /** The process the registry recorded as owning the severed turn, and its
      turn: with the evidence below, the identity of the cut (#1835). */
  owner: ProcessIdentity | null;
  claimOwner: string | null;
  endpoint: string;
  turnRef: string | null;
  claimEpoch: number;
  severed: SeveredTurnEvidence;
}

let retryOrchestratorRecoveries: OrchestratorRestartRecoveryTarget[] = [];

function mergeOrchestratorRestartRecoveries(
  retained: readonly OrchestratorRestartRecoveryTarget[],
  captured: readonly OrchestratorRestartRecoveryTarget[],
): OrchestratorRestartRecoveryTarget[] {
  const targets = new Map<string, OrchestratorRestartRecoveryTarget>();
  for (const target of [...retained, ...captured]) {
    const key = `${target.project}\0${target.seatEpoch}\0${target.hostKey}`;
    const previous = targets.get(key);
    /* The recapture wins on identity — a path can be rekeyed between passes —
       but the evidence stays the one that was captured before this boot's own
       host was adopted. It is what the message says, and a message whose text
       moved between retries would collide with its own delivery reservation. */
    targets.set(key, previous ? { ...target, severed: previous.severed } : target);
  }
  return [...targets.values()];
}

function rememberStructuredStartupRetry(
  registry: AgentRegistry,
  hosts: AdoptedStructuredHost[],
  recoveries: readonly OrchestratorRestartRecoveryTarget[],
): void {
  hosts = unreleasedStartupHosts(hosts);
  retryAdoptedHosts = hosts;
  const retainedHostKeys = new Set(hosts.map((item) => sessionKeyId(item.key)));
  retryOrchestratorRecoveries = recoveries.filter((target) => retainedHostKeys.has(target.hostKey));
  const pass = startupPasses.get(registry);
  if (pass) { pass.retained = hosts; pass.recoveries = retryOrchestratorRecoveries; }
}

/**
 * The seats a restart actually owes a message (#1276).
 *
 * The predicate used to be `structuredHost && host === null && (status ===
 * "live" || status === "idle")`, which is a status word twice over: `idle`
 * named a seat with nothing in flight, so every dormant project was re-hosted
 * and spent a paid turn answering "no change" on every redeploy. Neither word
 * is evidence, so this asks the evidence instead (#1281): the process the
 * registry recorded as owning the turn is gone, or its stdio Viewer owner
 * is proven dead, and the transcript leaves a turn open. A surviving native
 * callback owner retains its stream and is excluded from this capture.
 * A seat whose transcript ends on a settled turn is owed nothing, gets no
 * message, and is not adopted, so no host is started for it either.
 */
async function orchestratorRestartRecoveryTargets(
  registry: AgentRegistry,
  seats = activeOrchestratorSeats(),
  prepared: RegistryFile | undefined = undefined,
  dependencies: TurnLivenessDependencies = {},
  currentSeats: () => readonly OrchestratorSeat[] = () => seats,
  onUndecided?: (hostKey: string) => void,
): Promise<OrchestratorRestartRecoveryTarget[]> {
  const snapshot = prepared ?? await preparedStartupSnapshot(registry);
  const targets: OrchestratorRestartRecoveryTarget[] = [];
  for (const capturedSeat of seats) {
    const seat = { ...capturedSeat };
    if (!seat.conversationId?.startsWith("conversation_")) continue;
    const conversationId = registry.canonicalConversationId(seat.conversationId as ViewerConversationId);
    const conversation = snapshot.conversations[conversationId];
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation || conversation.supersededBy) continue;
    const hostKey = sessionKeyId({ engine: conversation.engine, sessionId: generation.id });
    const entry = snapshot.entries[hostKey];
    /* A pane-hosted seat is somebody else's transport; only a structured seat
       has a host this Viewer severed by restarting. */
    if (!entry?.structuredHost || entry.host !== null) continue;
    // A surviving native callback owner keeps its turn across this restart.
    if (entry.structuredHost.process && verifiedCodexSocketOwner({ endpoint: entry.structuredHost.endpoint, process: entry.structuredHost.process })) continue;
    const liveness = await conversationTurnLiveness(registry, conversationId, { ...dependencies, snapshot });
    if ((!liveness || liveness.state === "unknown") && (conversation.turn.state === "busy"
      || entry.status === "live" || entry.structuredHost.activeTurnRef)) onUndecided?.(hostKey);
    if (liveness?.turn !== "busy") continue;
    // A stdio engine cannot survive its Viewer's lost stream. Secure its
    // continuation before the adopter ends the verified orphan tree.
    const claimant = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
    if (claimant && processIdentityStatus(claimant) !== "dead") continue;
    const orphanedStream = conversation.engine === "claude"
      && entry.structuredHost.endpoint.startsWith("stdio:")
      && claimant !== null && processIdentityStatus(claimant) === "dead"
      && entry.structuredHost.process !== null
      && processIdentityStatus(entry.structuredHost.process) === "alive";
    if (liveness.state !== "severed" && !orphanedStream) continue;
    // Liveness reads await the transcript. A changed owner or generation
    // belongs to the newer claimant and cannot create a cut for this one.
    const current = startupHostSnapshot(registry, entry.key, true);
    const currentEntry = current.entries[hostKey];
    const currentSeat = currentSeats().find(candidate => candidate.project === seat.project);
    if (!currentSeat || currentSeat.state !== "active" || currentSeat.seatEpoch !== seat.seatEpoch
      || currentSeat.conversationId !== seat.conversationId) continue;
    if (current.conversations[conversationId]?.generations.at(-1)?.id !== generation.id
      || current.conversations[conversationId]?.supersededBy
      || currentEntry?.claimEpoch !== entry.claimEpoch
      || currentEntry.claimOwner !== entry.claimOwner
      || currentEntry.structuredHost?.endpoint !== entry.structuredHost.endpoint
      || (entry.structuredHost.process
        ? !currentEntry.structuredHost?.process || !sameRecordedProcessIdentity(currentEntry.structuredHost.process, entry.structuredHost.process)
        : currentEntry.structuredHost?.process !== null)) continue;
    /* One line per seat this boot decided to resume, carrying the evidence it
       decided on: a nudge is a paid turn, so what bought it stays readable. */
    console.error("[structured hosts] resuming an orchestrator seat whose turn was severed", {
      project: seat.project,
      conversationId,
      evidence: liveness.reason,
    });
    targets.push({
      statusAtCapture: entry.status,
      project: seat.project,
      conversationId,
      path: generation.path,
      seatEpoch: seat.seatEpoch,
      hostKey,
      owner: entry.structuredHost.process ? { ...entry.structuredHost.process } : null,
      claimOwner: entry.claimOwner,
      endpoint: entry.structuredHost.endpoint,
      turnRef: entry.structuredHost.activeTurnRef ?? null,
      claimEpoch: entry.claimEpoch,
      severed: { kind: liveness.lastEvent.kind, at: liveness.lastEvent.at, reason: liveness.reason },
    });
  }
  return targets;
}

/** Recheck the captured ownership fences immediately before writing its durable
    restart obligation. Transcript reads for later seats may have awaited while
    this target was held in memory. */
function orchestratorRestartRecoveryCaptureIsCurrent(
  registry: AgentRegistry,
  target: OrchestratorRestartRecoveryTarget,
  seats: readonly OrchestratorSeat[],
  snapshot: RegistryFile,
): boolean {
  const seat = seats.find((candidate) => candidate.project === target.project);
  if (!seat || seat.state !== "active" || seat.seatEpoch !== target.seatEpoch
    || !seat.conversationId?.startsWith("conversation_")
    || registry.canonicalConversationId(seat.conversationId as ViewerConversationId) !== target.conversationId) return false;
  const conversation = snapshot.conversations[target.conversationId];
  const generation = conversation?.generations.at(-1);
  if (!conversation || conversation.supersededBy || !generation || generation.path !== target.path
    || sessionKeyId({ engine: conversation.engine, sessionId: generation.id }) !== target.hostKey) return false;
  const entry = snapshot.entries[target.hostKey];
  const currentOwner = entry?.structuredHost?.process ?? null;
  const sameOwner = target.owner === null
    ? currentOwner === null
    : currentOwner !== null && sameRecordedProcessIdentity(currentOwner, target.owner);
  return Boolean(entry?.structuredHost
    && entry.host === null
    && entry.claimEpoch === target.claimEpoch
    && entry.claimOwner === target.claimOwner
    && entry.structuredHost.endpoint === target.endpoint
    && sameOwner
    && (entry.status === "live" || entry.status === "idle"));
}

/**
 * Whether a captured target still names the same seat, conversation, generation
 * and host row.
 *
 * Identity only: the severed judgement was made once, at boot, against the
 * evidence the restart left behind, and it cannot be re-asked here — this pass
 * adopts the host itself, so by the time it runs again the process is alive,
 * fresh, and would answer `unknown` on its own liveness. What must stay true is
 * that the target still points at what it was captured for.
 */
function orchestratorRestartRecoveryTargetIsCurrent(
  registry: AgentRegistry,
  target: OrchestratorRestartRecoveryTarget,
  seats: readonly OrchestratorSeat[],
  snapshot: RegistryFile = registry.livenessConversationSnapshot(target.conversationId),
): boolean {
  if (!startupHostInScope(registry, target.hostKey)) return false;
  const seat = seats.find((candidate) => candidate.project === target.project);
  if (!seat
    || seat.state !== "active"
    || seat.seatEpoch !== target.seatEpoch
    || !seat.conversationId?.startsWith("conversation_")
    || registry.canonicalConversationId(seat.conversationId as ViewerConversationId) !== target.conversationId) return false;
  const conversation = snapshot.conversations[target.conversationId];
  const generation = conversation?.generations.at(-1);
  if (!conversation
    || !generation
    || conversation.supersededBy
    || generation.path !== target.path
    || sessionKeyId({ engine: conversation.engine, sessionId: generation.id }) !== target.hostKey) return false;
  const entry = snapshot.entries[target.hostKey];
  return Boolean(entry?.structuredHost
    && entry.host === null
    && (entry.status === "live" || entry.status === "idle"));
}

function currentOrchestratorRestartRecoveryHostKeys(
  registry: AgentRegistry,
  targets: readonly OrchestratorRestartRecoveryTarget[],
  seats: readonly OrchestratorSeat[],
  snapshot?: RegistryFile,
): Set<string> {
  return new Set(targets
    .filter((target) => orchestratorRestartRecoveryTargetIsCurrent(registry, target, seats, snapshot))
    .map((target) => target.hostKey));
}

function orchestratorRestartRecoveriesByHostKey(
  targets: readonly OrchestratorRestartRecoveryTarget[],
): Map<string, OrchestratorRestartRecoveryTarget[]> {
  const byHostKey = new Map<string, OrchestratorRestartRecoveryTarget[]>();
  for (const target of targets) {
    const existing = byHostKey.get(target.hostKey) ?? [];
    existing.push(target);
    byHostKey.set(target.hostKey, existing);
  }
  return byHostKey;
}

/** A seat this boot found severed is owed the same durable continuation a
    release records (#1835): keyed by the cut itself, so a successor boot that
    finds the same severed turn lands on the same record and the same delivery
    key, and a cut the release already recorded is not recorded twice. */
function recordOrchestratorRestartObligations(
  store: InterruptionObligationStore,
  targets: readonly OrchestratorRestartRecoveryTarget[],
): void {
  for (const target of targets) {
    store.record({
      conversationId: target.conversationId,
      engine: target.hostKey.startsWith("claude:") ? "claude" : "codex",
      hostKey: target.hostKey,
      path: target.path,
      owner: target.owner ? { pid: target.owner.pid, startIdentity: target.owner.startIdentity } : null,
      claimEpoch: target.claimEpoch,
      turnRef: target.turnRef,
      boundary: `viewer-restart:${target.severed.at ?? "unrecorded"}`,
      reason: "viewer-restart",
      checkpoint: { lastEventKind: target.severed.kind, lastEventAt: target.severed.at },
      seat: { project: target.project, seatEpoch: target.seatEpoch },
    });
  }
}

/**
 * A turn this boot's restart cut in a conversation that is no orchestrator
 * seat (seats have their own capture above).
 *
 * A restart of the service (a deploy, a self-update, a crash) ends every
 * engine process the previous Viewer hosted: the claim below re-hosts the row
 * on a resumed, idle process, or the process dies with its stdin. Whatever
 * the conversation was doing goes with it.
 *
 * Whether a turn was cut is decided by one rule
 * (docs/design/restart-cut-recognition.md): the engine host's own ledger says
 * which turn it started and whether it closed it, and the transcript records
 * tied to that turn by identity say whether the engine ended it by itself.
 * A Claude turn that had ended on harness background work still running is
 * cut too, since the work was a child of the old process and its completion
 * notice never arrives. A row whose host recorded no turn is decided from
 * the transcript and the row, as before the ledger was read.
 *
 * Evidence that cannot be read whole, or that moves under the read, decides
 * nothing: the row is held and asked again, and no record is written. A
 * record is what authorizes a stage's fresh attempt and what the deploy
 * verdict lists, and neither may rest on a guess.
 */
interface RestartCutTarget {
  conversationId: ViewerConversationId;
  engine: "claude" | "codex";
  hostKey: string;
  path: string;
  claimEpoch: number;
  /** The turn the cut is named by: the newest turn the host started, or the
      turn the row names as active where the host recorded none. */
  turnRef: string | null;
  /** `turn` for a cut the host ledger names; the transcript's newest work or
      `launch` for one decided without it. */
  boundary: string;
  lastEvent: { kind: TranscriptEventKind | null; at: number | null };
  backgroundTasks: string[];
  stage: InterruptionStage | null;
  /** Who answers the cut instead of its own continuation, or null when the
      continuation is what resumes it: a pipeline stage is retried by its
      controller, and a review round's reviewer is relaunched by its flow. */
  answeredBy: string | null;
}

interface RestartCutRecognition {
  cuts: RestartCutTarget[];
  /** Rows whose evidence could not be decided: held, re-probed, never recorded. */
  undecided: Set<string>;
  /** Rows decided "no cut" from durable evidence that the turn ended: no
      continuation answers them, the generic Codex nudge included. A "no cut"
      on an uncorroborated turn word (row 12) is left to the nudge. */
  settled: Set<string>;
  /** The evidence each row was decided from, or not asked for its age:
      compared wherever this pass would replace the predecessor's ownership of
      the row. */
  stamps: Map<string, RestartCutStamp>;
  continuing: Set<string>;
  /** Proposals the evidence no longer supports: restart records of a row no
      successor has taken, which this pass decided "no cut" from durable
      evidence that the turn ended. */
  disproved: InterruptionObligation[];
}

interface RestartCutStamp {
  sessionId: string;
  path: string;
  endpoint: string;
  /** The row's claim epoch when it was decided: a record written under it is
      still a proposal. */
  claimEpoch: number;
  /** The ledger and the transcript alone. */
  files: string;
  value: string;
}

interface RestartCutTranscriptRead {
  path: string;
  files: string;
  evidence: TranscriptCutEvidence;
  record: EngineRecordState;
}

function transcriptIdentity(transcriptPath: string): string {
  try {
    const stats = fs.statSync(transcriptPath, { bigint: true });
    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
}

function transcriptGrewSince(before: string, after: string): boolean {
  const [beforeDevice, beforeInode, beforeSize] = before.split(":");
  const [device, inode, size] = after.split(":");
  return device === beforeDevice && inode === beforeInode && Number(size) > Number(beforeSize);
}

function fileModifiedAt(filename: string): number | "absent" | "unknown" {
  try {
    return fs.statSync(filename).mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
  }
}

function restartCutStampFiles(ledger: string, transcript: string): string {
  return [ledger, transcript].join("|");
}

function restartCutStampValue(files: string, entry: AgentRegistryEntry): string {
  return [files, entry.status, entry.structuredHost?.activeTurnRef ?? ""].join("|");
}

/** The files of a held or stamped row as they stand now. */
function currentRestartCutStampFiles(stamp: Pick<RestartCutStamp, "sessionId" | "path">): string {
  return restartCutStampFiles(hostTurnRecordIdentity(stamp.sessionId), transcriptIdentity(stamp.path));
}

/** The stamp of a held or stamped row as its evidence stands now. */
function currentRestartCutStamp(stamp: Pick<RestartCutStamp, "sessionId" | "path">, entry: AgentRegistryEntry): string {
  return restartCutStampValue(currentRestartCutStampFiles(stamp), entry);
}

/**
 * Decides, for every predecessor row in scope, whether the restart cut a turn
 * (docs/design/restart-cut-recognition.md). Every pass asks before it adopts,
 * demotes or nudges any row, and a decision belongs to the pass that made it.
 */
type StartupReadBudget = { signal?: AbortSignal; deadline?: number; assertActive?: () => void };
const startupReadBudget = new AsyncLocalStorage<StartupReadBudget>();

function assertStartupBudget(budget: StartupReadBudget = {}, deadline: StructuredStartupDeadline, hostKey?: string): void {
  budget.signal?.throwIfAborted();
  budget.assertActive?.();
  if (budget.deadline !== undefined && performance.now() >= budget.deadline) throw new StructuredStartupDeadlineError(deadline, hostKey);
}

function assertStartupReadActive(hostKey?: string): void {
  assertStartupBudget(startupReadBudget.getStore(), "structured startup read deadline exceeded", hostKey);
}

async function readStartupRegistry(registry: AgentRegistry, budget: StartupReadBudget = {}, deadline: StructuredStartupDeadline) {
  assertStartupBudget(budget, deadline);
  const remaining = budget.deadline === undefined ? undefined : Math.ceil(budget.deadline - performance.now());
  const cutoff = remaining === undefined ? undefined : AbortSignal.timeout(Math.max(1, remaining));
  const signal = budget.signal && cutoff ? AbortSignal.any([budget.signal, cutoff]) : budget.signal ?? cutoff;
  try {
    const file = typeof registry.prepareReadOnlySnapshot === "function"
      ? await registry.prepareReadOnlySnapshot(signal) : registry.readOnlySnapshot();
    assertStartupBudget(budget, deadline);
    return file;
  } catch (error) {
    budget.signal?.throwIfAborted();
    if (cutoff?.aborted) throw new StructuredStartupDeadlineError(deadline);
    throw error;
  }
}

/** Bulk selection at an asynchronous phase boundary; effects still recheck
    their individual host or operation under its writer admission. */
async function preparedStartupSnapshot(registry: AgentRegistry): Promise<RegistryFile> {
  const file = await readStartupRegistry(registry, startupReadBudget.getStore(), "structured startup read deadline exceeded");
  return startupSnapshot(registry, file);
}

/** Keep retained conversations visible without decoding their payloads in one
    turn. The pass owns the deadline and cancellation across every census. */
export async function* startupConversationRows(snapshot: RegistryFile, options?: StartupReadBudget) {
  const budget = options ?? startupReadBudget.getStore() ?? {};
  const check = () => assertStartupBudget(budget, "structured startup read deadline exceeded");
  let slice = performance.now(), count = 0;
  check();
  for (const id of Object.keys(snapshot.conversations)) {
    if (count >= 16 || performance.now() - slice >= 8) {
      await yieldToRuntime(); check(); count = 0; slice = performance.now();
    }
    const conversation = performanceSpans.sync("runtime.startup.conversations", () => snapshot.conversations[id]);
    if (conversation) yield conversation;
    count++;
  }
  check();
}

/** These phases only inspect conversations whose current generation has a
    structured host. Resolve those generations through the existing index. */
async function* startupHostedConversationRows(snapshot: RegistryFile) {
  for (const entry of await startupStructuredHostEntries(snapshot, assertStartupReadActive)) {
    const key = sessionKeyId(entry.key);
    for (const conversation of registryConversationsForEntryKey(snapshot, key)) {
      assertStartupReadActive();
      const generation = conversation.generations.at(-1);
      if (generation && sessionKeyId({ engine: conversation.engine, sessionId: generation.id }) === key) yield conversation;
    }
  }
}

async function restartCutTargets(
  registry: AgentRegistry,
  seats: readonly OrchestratorSeat[],
  /** Every record on file, arrivals already settled. */
  obligations: readonly InterruptionObligation[],
  scope: ReadonlySet<string> | null,
  readLedger: typeof readHostTurnRecord,
  prepared: RegistryFile | undefined = undefined,
  checkpoint?: Map<string, RestartCutTranscriptRead>,
  onProgress?: (completed: number) => void,
  checkoutMergerKeys?: ReadonlySet<string>,
): Promise<RestartCutRecognition> {
  const now = Date.now();
  const snapshot = prepared ?? await preparedStartupSnapshot(registry);
  if (checkpoint?.size) await forEachStartupBatch(checkpoint.keys(), async key => {
    if (!snapshot.entries[key]?.structuredHost) checkpoint.delete(key);
  }, assertStartupReadActive);
  const observations = startupPassState(registry).restartCutObservations ??= new Map();
  if (!scope && observations.size) await forEachStartupBatch(observations.keys(), async key => {
    if (!snapshot.entries[key]?.structuredHost) observations.delete(key);
  }, assertStartupReadActive);
  const seated = new Set(seats.flatMap((seat) => seat.conversationId?.startsWith("conversation_")
    ? [registry.canonicalConversationId(seat.conversationId as ViewerConversationId)]
    : []));
  /* A conversation whose continuation is still owed or on its way is covered
     by it: whatever its transcript gained since is the provider's bookkeeping
     or that continuation's turn. One that already arrived was settled before
     this capture and covers nothing. This only postpones the question, and a
     record that is still a proposal postpones nothing: its row is asked again
     for as long as no successor has taken it. */
  const recorded = new Map<string, InterruptionObligation[]>();
  for (const obligation of obligations) {
    const id = registry.canonicalConversationId(obligation.conversationId);
    recorded.set(id, [...recorded.get(id) ?? [], obligation]);
  }
  const recognition: RestartCutRecognition = { cuts: [], undecided: new Set(), settled: new Set(), stamps: new Map(), continuing: new Set(), disproved: [] };
  const self = captureProcessIdentity(process.pid);
  let inSlice = 0;
  for await (const conversation of startupHostedConversationRows(snapshot)) {
    if (checkpoint && inSlice++ === 16) {
      await yieldToRuntime();
      assertStartupReadActive();
      inSlice = 1;
    }
    const generation = conversation.generations.at(-1);
    if ((conversation.engine !== "claude" && conversation.engine !== "codex") || !generation || conversation.supersededBy) continue;
    const conversationId = registry.canonicalConversationId(conversation.id);
    /* A seat has its own capture and is not stamped by this one. */
    if (seated.has(conversationId)) continue;
    const hostKey = sessionKeyId({ engine: conversation.engine, sessionId: generation.id });
    if (checkoutMergerKeys?.has(hostKey)) continue;
    const entry = snapshot.entries[hostKey];
    const proposals = entry
      ? (recorded.get(conversationId) ?? []).filter((obligation) => restartCutProposal(obligation, { hostKey, claimEpoch: entry.claimEpoch }))
      : [];
    const unresolved = (recorded.get(conversationId) ?? []).filter(interruptionObligationUnresolved);
    if (unresolved.some((obligation) => !proposals.includes(obligation))) continue;
    if (scope && !scope.has(hostKey)) continue;
    /* Only a structured row a previous Viewer hosted: a pane belongs to its
       terminal, and a row this process already claimed is its own work. The
       whole identity is compared: a predecessor whose pid this process was
       given is still a predecessor. An idle row is a Claude turn that ended. */
    if (!entry?.structuredHost || entry.host !== null) continue;
    // A deploy can checkpoint the engine as gone before startup observes it.
    // Its busy conversation still needs cut recognition; durable turn evidence
    // below decides whether work was interrupted or completed.
    const releasedBusy = (entry.status === "dead" || entry.status === "unhosted")
      && conversation.turn.state === "busy";
    const live = entry.status === "live" || releasedBusy;
    if (entry.structuredHost.process && verifiedCodexSocketOwner({ endpoint: entry.structuredHost.endpoint, process: entry.structuredHost.process })) continue;
    if (!live && !(entry.status === "idle" && conversation.engine === "claude")) continue;
    const claimant = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
    if (claimant && sameRecordedProcessIdentity(self, claimant)) continue;
    assertStartupReadActive(hostKey);
    const transcript = transcriptIdentity(generation.path);
    const ledger = readLedger(generation.id, { frames: conversation.engine === "claude" });
    const files = restartCutStampFiles(
      ledger.state === "read" ? ledger.identity : ledger.state === "absent" ? "absent" : hostTurnRecordIdentity(generation.id),
      transcript,
    );
    const saved = checkpoint?.get(hostKey);
    let evidence: TranscriptCutEvidence | null;
    let record: EngineRecordState;
    if (saved?.files === files && saved.path === generation.path && ledger.state !== "unreadable") {
      ({ evidence, record } = saved);
    } else {
      checkpoint?.delete(hostKey);
      const tail: StableTailRead = transcript === "absent"
        ? { integrity: "complete", prefixTruncated: false, records: [] }
        : await readStableTailRecords(generation.path).catch((): StableTailRead => ({ integrity: "uncertain", records: [] }));
      assertStartupReadActive(hostKey);
      evidence = tail.integrity === "complete" ? transcriptCutEvidenceFromRecords(tail.records, conversation.engine) : null;
      record = engineRecordSince(conversation.engine, ledger, tail);
      // Keep compact transcript evidence. The current row, obligations,
      // ledger and background work still decide whether a turn was cut.
      if (checkpoint && evidence && ledger.state !== "unreadable" && transcript !== "unreadable"
        && transcriptIdentity(generation.path) === transcript) {
        checkpoint.set(hostKey, { path: generation.path, files, evidence, record });
      }
    }
    const at = evidence?.lastWork?.at ?? null;
    // Keep the first observation of this owner across full retries and
    // deferred re-probes. A cached read still has to prove later work.
    const owner = JSON.stringify([generation.path, entry.claimEpoch, entry.claimOwner,
      entry.structuredHost.endpoint, entry.structuredHost.process]);
    const observation = observations.get(hostKey);
    const engine = entry.structuredHost.process;
    if (!observation || observation.owner !== owner) {
      observations.set(hostKey, { owner, at: now, transcript, workAt: at });
    } else if (live && engine && at !== null && at > observation.at && at > (observation.workAt ?? -Infinity)
      && transcriptGrewSince(observation.transcript, transcript) && transcriptIdentity(generation.path) === transcript) {
      const latest = startupHostSnapshot(registry, entry.key).entries[hostKey];
      if (latest?.claimEpoch === entry.claimEpoch && latest.claimOwner === entry.claimOwner
        && latest.updatedAt === entry.updatedAt && latest.artifactPath === generation.path
        && latest.structuredHost?.endpoint === entry.structuredHost.endpoint
        && latest.structuredHost?.process && sameRecordedProcessIdentity(engine, latest.structuredHost.process)
        && processIdentityStatus(engine) === "alive") {
        recognition.settled.add(hostKey);
        recognition.continuing.add(hostKey);
        recognition.disproved.push(...proposals);
        onProgress?.(recognition.stamps.size + recognition.continuing.size);
        continue;
      }
    }
    const stamp: RestartCutStamp = {
      sessionId: generation.id,
      path: generation.path,
      endpoint: entry.structuredHost.endpoint,
      claimEpoch: entry.claimEpoch,
      files,
      value: restartCutStampValue(files, entry),
    };
    /* The same window bounds every adoption a turn claim alone asks for. It
       dates the newest durable activity: the host ledger's last write or the
       transcript's newest work, and the row where the conversation has neither.
       Evidence whose records cannot be read is dated by its file's last write,
       and evidence that cannot be dated at all is never provably old: either
       is asked, and an undecided row is held, never aged out (C1). */
    const ledgerWrite = ledger.state === "read" ? ledger.mtimeMs
      : ledger.state === "absent" ? "absent" : hostTurnRecordModifiedAt(generation.id);
    const transcriptWork = transcript === "absent" ? "absent"
      : evidence ? at ?? "absent" : fileModifiedAt(generation.path);
    if (ledgerWrite !== "unknown" && transcriptWork !== "unknown") {
      const activity = Math.max(...[ledgerWrite, transcriptWork].map((date) => date === "absent" ? -Infinity : date));
      if (now - (Number.isFinite(activity) ? activity : Date.parse(entry.updatedAt)) > startupTurnMaxAgeMs()) {
        recognition.stamps.set(hostKey, stamp);
        onProgress?.(recognition.stamps.size + recognition.continuing.size);
        continue;
      }
    }
    const stage = interruptionStageOf(snapshot.memberships, conversationId);
    const host = hostTurnReading(ledger);
    const background = evidence
      ? await backgroundWorkAwaitedAtCut(conversation.engine, generation.path, evidence, now, host.state === "closed")
      : { state: "read" as const, names: [] };
    assertStartupReadActive(hostKey);
    const backgroundTasks = background.state === "read" ? background.names : [];
    const turnWord = live ? entry.structuredHost.activeTurnRef ?? null : null;
    const decided = restartCutDecision({
      host,
      record,
      row: { status: live ? "live" : "idle", turnRef: turnWord, neverObserved: conversation.turn.source === "empty" },
      stage: stage !== null,
      backgroundWork: background.state === "read" ? backgroundTasks.length > 0 : "unreadable",
    });
    /* Every row decided here is stamped, a cut one included: what is written
       for it is a proposal until the row is taken. */
    recognition.stamps.set(hostKey, stamp);
    onProgress?.(recognition.stamps.size + recognition.continuing.size);
    /* An undecided row is held whatever stands for it. A proposal read from
       evidence that was whole is kept, and its continuation waits with the
       row: the evidence that cannot be read now may show the turn ended. */
    if (decided.decision === "undecided") {
      recognition.undecided.add(hostKey);
      continue;
    }
    if (decided.decision === "no-cut") {
      /* The turn's own evidence now says it ended by itself. Row 12 is the
         absence of evidence and disproves nothing. */
      if (decided.row !== 12) {
        recognition.settled.add(hostKey);
        recognition.disproved.push(...proposals);
      }
      continue;
    }
    /* A proposal still owed owns the conversation's next message, and the
       evidence still supports it. */
    if (unresolved.length > 0) continue;
    const memberships = snapshot.memberships[conversationId] ?? [];
    recognition.cuts.push({
      conversationId,
      engine: conversation.engine,
      hostKey,
      path: generation.path,
      claimEpoch: entry.claimEpoch,
      turnRef: decided.namedBy === "turn" ? decided.turnId : turnWord,
      boundary: decided.namedBy === "turn" ? "viewer-restart:turn" : `viewer-restart:${at ?? "launch"}`,
      lastEvent: { kind: evidence?.lastWork?.kind ?? null, at },
      backgroundTasks,
      stage,
      answeredBy: stage ? STAGE_CUT_RESOLUTION
        : memberships.some((membership) => membership.kind === "flow" && membership.role === "reviewer")
          ? REVIEWER_CUT_RESOLUTION
          : null,
    });
  }
  return recognition;
}

type StartupInterruptionAdmission = <T>(operation: (store: InterruptionObligationStore) => T) => Promise<T>;

async function checkoutMergersForStartup(registry: AgentRegistry, read: () => Promise<InterruptionObligation[]>,
  admit: StartupInterruptionAdmission, scope: ReadonlySet<string> | null, client: RuntimeHostClient | null) {
  const cuts = readCheckoutMergerCuts(path.dirname(registry.filename));
  const captured = new Map<string, CheckoutMergerCut>();
  const waiting = new Set<string>();
  if (!cuts.length) return { captured, waiting };
  const records = await read();
  const existing = new Map(records.filter(row => row.boundary.startsWith(CHECKOUT_MERGER_BOUNDARY))
    .map(row => [`${row.conversationId}:\0${row.boundary}`, row]));
  const releaseCuts = new Map<string, InterruptionObligation[]>();
  for (const row of records) {
    if (row.reason !== "viewer-release" || row.seat || row.stage || row.state !== "owed") continue;
    const group = releaseCuts.get(row.hostKey) ?? [];
    group.push(row);
    releaseCuts.set(row.hostKey, group);
  }
  await forEachStartupBatch(cuts, async cut => {
    const key = checkoutMergerHostKey(cut);
    if (scope && !scope.has(key)) return;
    const current = () => registry.livenessConversationSnapshot(cut.conversationId);
    const resolveReleaseCuts = (store: InterruptionObligationStore) => {
      for (const row of releaseCuts.get(key) ?? []) {
        if (row.conversationId === cut.conversationId && row.claimEpoch === cut.claimEpoch
          && row.owner && sameRecordedProcessIdentity(cut.process, row.owner)
          && (registry.deliveryAdmissionForKey(cut.conversationId, row.id).outcome === "not-executed"
            || row.state === "owed" && row.attempts === 0)) {
          store.update(row.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "the checkout cut accounts for this predecessor" },
            current => current.state === row.state && current.attempts === row.attempts);
        }
      }
    };
    const uncertainRelease = (releaseCuts.get(key) ?? []).some(row => row.conversationId === cut.conversationId
      && row.claimEpoch === cut.claimEpoch && row.owner && sameRecordedProcessIdentity(cut.process, row.owner)
      && row.state === "owed" && (() => {
        const admission = registry.deliveryAdmissionForKey(cut.conversationId, row.id);
        return admission.outcome === "admitted" || admission.outcome === "unknown" && row.attempts > 0;
      })());
    if (uncertainRelease) { waiting.add(key); return; }
    const prior = existing.get(`${cut.conversationId}:\0${cut.boundary}`);
    if (prior) {
      await admit(store => {
        const entry = currentCheckoutMerger(current(), cut);
        const latest = store.list().find(row => row.id === prior.id);
        if (latest && (entry?.claimEpoch === cut.claimEpoch
          || entry?.claimEpoch === cut.claimEpoch + 1 && interruptionObligationUnresolved(latest))) {
          captured.set(key, cut);
          resolveReleaseCuts(store);
        }
      });
      return;
    }
    const custody = checkoutMergerCustody(current(), cut);
    if (custody === "changed") return;
    captured.set(key, cut);
    // Expiry ends the unattended continuation and keeps the generic startup
    // nudge from reopening this same captured predecessor under another key.
    if (!checkoutMergerWithinWindow(cut)) return;
    let explicitlyStopped = false;
    if (custody === "ended") {
      if (!client) { waiting.add(key); return; }
      try {
        explicitlyStopped = await hasRuntimeSwitchKill(client, cut.conversationId, cut.capturedAt, [], true, true);
      } catch {
        waiting.add(key);
        return;
      }
      assertStartupReadActive();
    }
    const turn = custody === "ended" && !explicitlyStopped ? await checkoutMergerTurn(cut) : null;
    assertStartupReadActive();
    if (!checkoutMergerWithinWindow(cut)) return;
    if (custody === "ended" && !explicitlyStopped) {
      if (!client) { waiting.add(key); return; }
      try {
        explicitlyStopped = await hasRuntimeSwitchKill(client, cut.conversationId, cut.capturedAt, [], true, true);
      } catch {
        waiting.add(key);
        return;
      }
      assertStartupReadActive();
    }
    await admit(store => {
      // Read again at the record write, including explicit stop and a successor
      // claim acquired while the transcript was being read.
      const latest = checkoutMergerCustody(current(), cut);
      if (latest === "changed") {
        captured.delete(key);
        return;
      }
      if (latest === "wait" || latest === "ended" && !explicitlyStopped && (turn === null || turn === "wait")) {
        waiting.add(key);
        return;
      }
      const answeredBy = latest === "stopped" || explicitlyStopped ? "the merger was explicitly stopped"
        : turn === "finished" ? "the captured merger turn settled" : undefined;
      const { obligation } = store.record({
        conversationId: cut.conversationId, engine: cut.engine, hostKey: key, path: cut.path,
        owner: cut.process, claimEpoch: cut.claimEpoch, turnRef: null, boundary: cut.boundary,
        reason: "viewer-restart", recordedAt: cut.capturedAt, checkpoint: { lastEventKind: null, lastEventAt: null },
        seat: null, ...(answeredBy ? { answeredBy } : {}),
      });
      if (obligation.boundary === cut.boundary) resolveReleaseCuts(store);
    });
  }, assertStartupReadActive);
  return { captured, waiting };
}

/** Records each cut once. A cut the host ledger decided is named by the turn
    its host started, so a late echo of that turn's records moves only the
    checkpoint; one decided without a ledger is named by the row's turn word
    and the newest record the agent's work wrote. Either way a later pass that
    finds the same cut lands on the record this one wrote, and a turn started
    since gets its own. Every engine's continuation is keyed by that record. */
function recordRestartCuts(
  store: InterruptionObligationStore,
  targets: readonly RestartCutTarget[],
  found: Set<string>,
): void {
  for (const target of targets) {
    found.add(target.hostKey);
    const { obligation, created } = store.record({
      conversationId: target.conversationId,
      engine: target.engine,
      hostKey: target.hostKey,
      path: target.path,
      owner: null,
      claimEpoch: target.claimEpoch,
      turnRef: target.turnRef,
      boundary: target.boundary,
      reason: "viewer-restart",
      checkpoint: {
        lastEventKind: target.lastEvent.kind,
        lastEventAt: target.lastEvent.at,
        ...(target.backgroundTasks.length > 0 ? { backgroundTasks: target.backgroundTasks } : {}),
      },
      seat: null,
      stage: target.stage,
      ...(target.answeredBy ? { answeredBy: target.answeredBy } : {}),
    });
    if (created) {
      console.error("[structured hosts] recorded a turn the restart cut", {
        conversationId: target.conversationId, obligation: obligation.id, state: obligation.state,
        ...(target.stage ? { stage: target.stage } : {}),
      });
    }
  }
}

/** Removes proposals the evidence no longer supports. The row is decided
    again from what the evidence says now, and a cut found again is recorded
    again under the same name. Returns the rows whose proposal is still on
    file because the store could not remove it: those are held and asked
    again, so the withdrawal is retried. */
function withdrawRestartCutProposals(
  store: InterruptionObligationStore,
  proposals: readonly InterruptionObligation[],
  found: Set<string>,
  reason: string,
): Set<string> {
  const standing = new Set<string>();
  for (const proposal of proposals) {
    if (!store.withdraw(proposal.id)) {
      if (store.list().some((obligation) => obligation.id === proposal.id)) {
        console.error("[structured hosts] a restart cut record the evidence disproves could not be withdrawn; holding its row", {
          conversationId: proposal.conversationId, obligation: proposal.id, reason,
        });
        standing.add(proposal.hostKey);
      }
      continue;
    }
    found.delete(proposal.hostKey);
    console.error("[structured hosts] withdrew a restart cut record", {
      conversationId: proposal.conversationId, obligation: proposal.id, reason,
      ...(proposal.stage ? { stage: proposal.stage } : {}),
    });
  }
  return standing;
}

/**
 * Why an unresolved obligation is no longer owed, or null while it still is.
 *
 * Identity first: the conversation, its generation's host row and — for a
 * seat — the seat itself must still be what was cut. Then evidence that the
 * turn was already taken up: a message delivered to the conversation after the
 * cut resumed it, so another continuation would be a second prompt. Provider bookkeeping written into the transcript on
 * resume (a replayed continuation, a synthetic no-response) is not admitted
 * work and is never read here.
 */
function interruptionObligationDischarge(
  registry: AgentRegistry,
  obligation: InterruptionObligation,
  snapshot: RegistryFile,
  seats: readonly OrchestratorSeat[],
  admittedMessages: StructuredStartupSignals["admittedMessages"],
  settledStageConversationIds: ReadonlySet<string>,
  now = Date.now(),
): string | null {
  const conversationId = registry.canonicalConversationId(obligation.conversationId);
  const conversation = snapshot.conversations[conversationId];
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return "the conversation no longer exists";
  if (conversation.supersededBy) return "the conversation was superseded";
  if (obligation.reason !== "account-guard" && sessionKeyId({ engine: conversation.engine, sessionId: generation.id }) !== obligation.hostKey) {
    return "the conversation moved to another generation";
  }
  if (obligation.seat) {
    const seat = seats.find((candidate) => candidate.project === obligation.seat!.project);
    if (!seat
      || seat.state !== "active"
      || seat.seatEpoch !== obligation.seat.seatEpoch
      || !seat.conversationId?.startsWith("conversation_")
      || registry.canonicalConversationId(seat.conversationId as ViewerConversationId) !== conversationId) {
      return "the orchestrator seat was rotated";
    }
  }
  if (settledStageConversationIds.has(conversationId)) return "its pipeline stage is already settled";
  const recordedAt = Date.parse(obligation.recordedAt);
  const maxAge = obligation.boundary.startsWith(CHECKOUT_MERGER_BOUNDARY) ? CHECKOUT_MERGER_WINDOW_MS : INTERRUPTION_OBLIGATION_MAX_AGE_MS;
  if (now - recordedAt > maxAge) return "the interruption is too old to resume unattended";
  /* An admitted continuation is replayed under its own key until it reports
     arrival; a later message cannot un-send it. */
  if (obligation.state !== "owed") return null;
  if (obligation.reason === "account-guard") return null; // The live credit guard owns its migration and continuation.
  /* A stage's cut is its controller's to answer with one fresh attempt,
     whoever recorded it: a continuation would resume the attempt it replaces. */
  if (interruptionStageOf(snapshot.memberships, conversationId)) return STAGE_CUT_RESOLUTION;
  /* This one reports work that was cut; a letter delivered since says nothing
     about it. */
  if (obligation.boundary === ORPHAN_STOP_BOUNDARY) return null;
  /* The conversation's deliveries by index, under every id that resolves to
     it; walking every retained delivery per obligation held the event loop
     for most of a second each (#2761). */
  const newerDelivered = newerInterruptionMessages(registry, obligation, snapshot, admittedMessages)
    .some(message => message.delivered);
  return newerDelivered ? "a newer message already resumed the conversation" : null;
}

/** Pending and ambiguous sends hold the cut regardless of admission time;
    only positively timed post-cut delivery discharges it. */
function newerInterruptionMessages(
  registry: AgentRegistry,
  obligation: InterruptionObligation,
  snapshot: RegistryFile,
  messages: StructuredStartupSignals["admittedMessages"],
): { delivered: boolean; pending: boolean }[] {
  const conversationId = registry.canonicalConversationId(obligation.conversationId);
  const recordedAt = Date.parse(obligation.recordedAt);
  const conversationIds = conversationIdsResolvingTo(snapshot, conversationId);
  const held = registryRowsMatching(snapshot, "heldDeliveries", "conversationId", conversationIds).filter(delivery =>
    (delivery.command.kind === "send" || delivery.command.kind === "steer")
      && delivery.clientMessageId !== obligation.id);
  const journal = (messages.get(conversationId) ?? []).filter(message => message.idempotencyKey !== obligation.id);
  const owners = registryRowsMatching(snapshot, "deliveryOperationOwners", "conversationId", conversationIds).filter(owner =>
    (owner.command.kind === "send" || owner.command.kind === "steer")
      && owner.clientMessageId !== obligation.id);
  return [
    ...journal.map(message => ({
      delivered: message.deliveredAt !== null && message.deliveredAt > recordedAt,
      pending: message.pending,
    })),
    ...held.map(delivery => {
      const deliveredAt = delivery.deliveredAt ? Date.parse(delivery.deliveredAt) : NaN;
      return {
        delivered: delivery.state === "delivered" && Number.isFinite(deliveredAt) && deliveredAt > recordedAt,
        pending: delivery.state !== "delivered"
          && !(delivery.state === "failed" && sendReceiptFor(snapshot, delivery.command.operationId)?.resend === "safe"),
      };
    }),
    ...owners.map(owner => {
      const receipt = sendReceiptFor(snapshot, owner.command.operationId);
      const settledAt = owner.settledAt ? Date.parse(owner.settledAt) : NaN;
      return {
        delivered: owner.terminalState === "delivered" && Number.isFinite(settledAt) && settledAt > recordedAt,
        pending: receipt?.state !== "delivered" && receipt?.resend !== "safe",
      };
    }),
  ];
}

/**
 * Settles each `submitted` obligation from the delivery its continuation was
 * admitted as: arrival or refusal of that reservation is the obligation's own.
 *
 * The queue reports a first admission as queued; nothing in that send comes
 * back to say it arrived, so a later boot is where it is read. A reservation
 * whose row is gone was compacted after it settled — compaction drops only
 * settled rows — so the continuation went out and is never sent again: a
 * replay under its key would find no reservation to answer it and mint a
 * second one. Returns what stays unresolved.
 */
function settleSubmittedInterruptionObligations(
  registry: AgentRegistry,
  store: InterruptionObligationStore,
  obligations: readonly InterruptionObligation[],
): InterruptionObligation[] {
  const unresolved: InterruptionObligation[] = [];
  for (const obligation of obligations) {
    const snapshot = typeof registry.livenessConversationSnapshot === "function"
      ? registry.livenessConversationSnapshot(obligation.conversationId) : startupSnapshot(registry);
    const outcome = obligation.state === "submitted"
      ? submittedContinuationOutcome(obligation, snapshot, (id) => registry.canonicalConversationId(id))
      : null;
    const checkout = outcome && obligation.boundary.startsWith(CHECKOUT_MERGER_BOUNDARY)
      ? registry.deliveryAdmissionForKey(obligation.conversationId, obligation.id) : null;
    if (!outcome || checkout && (checkout.outcome !== "admitted" || checkout.state !== outcome.state)) {
      unresolved.push(obligation);
      continue;
    }
    store.update(obligation.id, { state: outcome.state, resolvedAt: outcome.at ?? new Date().toISOString(), resolution: outcome.resolution });
  }
  return unresolved;
}

function dischargeInterruptionObligations(
  registry: AgentRegistry,
  store: InterruptionObligationStore,
  obligations: readonly InterruptionObligation[],
  seats: readonly OrchestratorSeat[],
  admittedMessages: StructuredStartupSignals["admittedMessages"],
  settledStageConversationIds: ReadonlySet<string>,
): InterruptionObligation[] {
  const owed: InterruptionObligation[] = [];
  /* One conversation is resumed once, by its newest cut: a restart that found
     the turn in flight and a release that cut it again before the first
     continuation went out describe one interrupted turn. The list is oldest
     first, so the last record per conversation wins. */
  const newest = new Map(obligations.map((obligation) =>
    [registry.canonicalConversationId(obligation.conversationId), obligation.id] as const));
  for (const obligation of obligations) {
    const snapshot = typeof registry.livenessConversationSnapshot === "function"
      ? registry.livenessConversationSnapshot(obligation.conversationId) : startupSnapshot(registry);
    const reason = obligation.state === "owed"
      && newest.get(registry.canonicalConversationId(obligation.conversationId)) !== obligation.id
      ? "a newer cut of this conversation owes its one continuation"
      : interruptionObligationDischarge(
        registry, obligation, snapshot, seats, admittedMessages, settledStageConversationIds,
      );
    if (reason === null) {
      owed.push(obligation);
      continue;
    }
    store.update(obligation.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: reason });
    console.error("[structured hosts] interrupted turn needs no continuation", {
      conversationId: obligation.conversationId, obligation: obligation.id, reason,
    });
  }
  return owed;
}

/**
 * Delivers the one continuation each still-owed obligation is owed (#1835).
 *
 * Only through a host this pass published, and only once the process that
 * owned the cut turn no longer owns the row: a survivor the release could not
 * stop keeps the obligation owed until adoption has taken the row from it.
 * The obligation id is the delivery's client message id, so a retry, a
 * replay after an unknown outcome, and a successor boot all converge on one
 * reservation; the queue answers a repeat with the delivery it already made.
 */
export async function deliverInterruptionContinuations(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  admit: StartupInterruptionAdmission,
  obligations: readonly InterruptionObligation[],
  publishedHostKeys: ReadonlySet<string>,
  checkoutMergers: ReadonlyMap<string, CheckoutMergerCut>,
  assertActive: () => void,
): Promise<string[]> {
  const failures: string[] = [];
  let journalBusy: InterruptionJournalBusyError | undefined;
  /* Each conversation's continuations are admitted one after another, every
     conversation at once (B2): one host's unanswered admission delays no
     other's, and each is bounded by its own calls' deadlines. */
  const byConversation = new Map<string, InterruptionObligation[]>();
  for (const obligation of obligations) {
    const conversationId = registry.canonicalConversationId(obligation.conversationId);
    byConversation.set(conversationId, [...byConversation.get(conversationId) ?? [], obligation]);
  }
  const deliverOne = async (obligation: InterruptionObligation): Promise<void> => {
    const update = (patch: Parameters<InterruptionObligationStore["update"]>[1]) => admit(store => {
      store.update(obligation.id, patch, current => current.state === obligation.state && current.attempts === obligation.attempts);
    });
    if (obligation.reason === "account-guard") return;
    const checkout = checkoutMergers.get(obligation.hostKey);
    const merger = obligation.boundary.startsWith(CHECKOUT_MERGER_BOUNDARY);
    if (merger ? checkout?.boundary !== obligation.boundary : !publishedHostKeys.has(obligation.hostKey)) return;
    const snapshot = registry.livenessConversationSnapshot(obligation.conversationId);
    const recorded = snapshot.entries[obligation.hostKey]?.structuredHost?.process ?? null;
    if (!merger && obligation.owner && recorded
      && recorded.pid === obligation.owner.pid
      && recorded.startIdentity === obligation.owner.startIdentity) return;
    const checkoutAuthority = checkout && merger ? () => {
      assertActive();
      const latest = registry.livenessConversationSnapshot(checkout.conversationId);
      const current = currentCheckoutMerger(latest, checkout);
      const admission = registry.deliveryAdmissionForKey(checkout.conversationId, obligation.id);
      const sameReservation = admission.outcome === "admitted" && admission.operationId === checkoutMergerOperationId(checkout);
      const freshCutAdmission = admission.outcome === "unknown" && checkout.admissionProof === "fresh-cut-v1";
      const ended = checkoutMergerCustody(latest, checkout) === "ended";
      if (!current || !checkoutMergerWithinWindow(checkout)
        || !(ended && (admission.outcome === "not-executed" || freshCutAdmission)
          || sameReservation && (ended || current.claimEpoch === checkout.claimEpoch + 1))
        || newerInterruptionMessages(registry, obligation, latest, new Map()).some(message => message.pending || message.delivered)) {
        throw new DeliveryAdmissionRefusedError("standalone merger recovery authority changed");
      }
    } : undefined;
    if (checkout && merger) {
      const prior = registry.deliveryAdmissionForKey(checkout.conversationId, obligation.id);
      if (prior.outcome === "unknown" && checkout.admissionProof !== "fresh-cut-v1"
        || prior.outcome === "not-executed" && checkoutMergerCustody(snapshot, checkout) !== "ended") return;
      if (typeof client.effectBatch !== "function") {
        failures.push(`${checkout.conversationId}: stop evidence is unavailable`);
        return;
      }
      const stopped = await hasRuntimeSwitchKill(client, checkout.conversationId, checkout.capturedAt, [], true, true);
      assertActive();
      if (stopped) {
        await update({ state: "discharged", resolvedAt: new Date().toISOString(), resolution: "the merger was explicitly stopped" });
        return;
      }
      checkoutAuthority?.();
      // A send admitted or delivered while we read the journal wins the
      // conversation. The normal continuation probe reconciles it next.
      const latest = registry.livenessConversationSnapshot(checkout.conversationId);
      if (newerInterruptionMessages(registry, obligation, latest, new Map()).some(message => message.pending || message.delivered)) return;
      if (prior.outcome !== "admitted" && checkoutMergerCustody(latest, checkout) !== "ended") return;
    }
    const conversation = snapshot.conversations[registry.canonicalConversationId(obligation.conversationId)];
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation) return;
    const teammate = carryCutTurn(id => registry.conversation(id as ViewerConversationId), conversation.id, obligation.id);
    const result = await enqueueStructuredMessage({
      path: generation.path,
      conversationId: conversation.id,
      clientMessageId: obligation.id,
      text: interruptionContinuationText(obligation, checkout?.batch ? path.join(checkout.batch.directory, "tmp") : undefined,
        await interruptionBackgroundDescriptions(obligation)),
      ...(checkout && merger ? { operationId: checkoutMergerOperationId(checkout), policy: "queue" as const,
        ...(checkout.admissionProof === "fresh-cut-v1" ? { freshCheckoutCutAdmission: true as const } : {}) } : {}),
      images: [],
      origin: { ...delegatusOriginForRecipient(snapshot, conversation.id, RECOVERY_NOTICE_ORIGIN.role ?? "runtime-host"),
        ...(teammate ? { teammate: true as const } : {}) },
      admissionGuard: checkoutAuthority,
      recoveryAuthorityGuard: checkoutAuthority,
    }, {
      enabled: () => true,
      client: () => client,
      registry: () => registry,
      interruptionContinuation: true,
      authorizeDispatch: checkoutAuthority,
    });
    if (result?.ok) {
      await update({
        state: result.outcome === "delivered" ? "delivered" : "submitted",
        operationId: result.operationId,
        attempts: obligation.attempts + 1,
        ...(result.outcome === "delivered" ? { resolvedAt: new Date().toISOString(), resolution: "delivered" } : {}),
      });
      return;
    }
    const error = result?.error ?? "structured delivery unavailable";
    const status = result?.status ?? 503;
    console.error("[structured hosts] interrupted turn continuation was not admitted", {
      conversationId: obligation.conversationId, obligation: obligation.id, status, error,
    });
    /* A refusal the queue will repeat for this key forever is final; anything
       else — an unavailable host, an outcome nobody saw — keeps the obligation
       owed under the same key for the next pass. */
    if (status === 409 && !result?.transportUncertain) {
      await update({
        state: "failed", attempts: obligation.attempts + 1, resolvedAt: new Date().toISOString(), resolution: error,
      });
      return;
    }
    await update({ attempts: obligation.attempts + 1 });
    failures.push(`${obligation.conversationId}: ${error}`);
  };
  await Promise.all([...byConversation.values()].map(async (group) => {
    for (const obligation of group) {
      try {
        await deliverOne(obligation);
      } catch (error) {
        if (error instanceof InterruptionJournalBusyError) {
          journalBusy ??= error;
          break;
        }
        const failure = `${obligation.conversationId}: ${error instanceof Error ? error.message : String(error)}`;
        if (obligation.boundary.startsWith(CHECKOUT_MERGER_BOUNDARY)) console.error("[structured hosts] merger continuation deferred", failure);
        else failures.push(failure);
      }
    }
  }));
  if (journalBusy) throw journalBusy;
  return failures;
}

/**
 * Every host this pass started has to be resolvable before the pass reports
 * success (#1282).
 *
 * A launch that nothing claims is the worst shape this file can produce: the
 * process exists, holds its stdin and its memory, and reads `live` to every
 * consumer, while no owner can ever write a turn into it. Publication runs over
 * the runtime-host socket, so a control-plane seam — a successor generation
 * between the predecessor's last byte and its own listener — can leave a
 * registration uncommitted. Throwing here keeps the hosts in the startup retry
 * set, which re-registers them on the next pass; the alternative is the silence
 * that produced a host parked in `epoll_wait` for half an hour.
 */
function assertAdoptedHostsAreClaimed(
  adopted: readonly AdoptedStructuredHost[],
  claimed: (item: AdoptedStructuredHost) => boolean,
): void {
  const unclaimed = adopted.filter((item) => !claimed(item));
  if (unclaimed.length === 0) return;
  const keys = unclaimed.map((item) => sessionKeyId(item.key));
  console.error("[structured hosts] adopted hosts were left unclaimed by the delivery controller", { keys });
  throw Object.assign(new RuntimeHostUnavailableError(
    `structured delivery controller did not claim ${unclaimed.length} adopted host(s): ${keys.join(", ")}`,
  ), { hostKey: keys[0] });
}

/** Every row selected before adoption must end the pass with a host published
    by this Viewer or cease to be eligible. The durable target appoints the
    candidate before the incumbent's demotion poll releases its engines. A
    candidate that reaches adoption in that window sees the old live process
    and must retry until demotion records and completes the handoff (#1296).

    A live recorded engine process argues that window is open, and so does a
    row the demotion marked handed over and released after the adopter passed
    it. Any other row whose process is gone has nothing left to hand over — its
    adoption attempt ran this pass and produced nothing, and rows with
    permanently pending work (a held delivery for a dead session) stay in that
    shape forever. Failing the pass for them replays full startup every minute
    without end (#1364); their work waits for on-demand hosting instead. */
async function unresolvedEligibleHosts(
  registry: AgentRegistry,
  shouldAdopt: StructuredHostAdoptionFilter,
  adopted: readonly AdoptedStructuredHost[],
  productionAdopter: (key: SessionKey) => boolean,
  claimed: (entry: AgentRegistryEntry) => boolean,
  prepared?: RegistryFile,
  processAlive: (identity: ProcessIdentity) => boolean = processIdentityMayOwn,
): Promise<string[]> {
  const snapshot = prepared && registryStartupSelectionUnchanged(prepared) === true
    ? prepared : await preparedStartupSnapshot(registry);
  const adoptedKeys = new Set(adopted.map((item) => sessionKeyId(item.key)));
  const unresolved: AgentRegistryEntry[] = [];
  await forEachCooperatively(await startupStructuredHostEntries(snapshot, assertStartupReadActive), entry => {
    if (!productionAdopter(entry.key) || adoptedKeys.has(sessionKeyId(entry.key))) return;
    const current = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
    if (current?.structuredHost && !claimed(current) && shouldAdopt(current)) unresolved.push(current);
  }, { batchSize: 16, timeBudgetMs: 8 });
  if (unresolved.length === 0) return [];
  /* An engine whose recorded owner is proven dead has no predecessor to hand
     it over. Counting it contested deferred its sends for as long as it ran
     and quarantined it as incumbent-owned, so a send to a busy orphan was
     never recovered. Its sends go to recovery, which stops it after its grace
     and resumes it, and the pass's orphan scan raises the seat's alarm. A Codex
     orphan whose socket verifies stays contested: an adopter reconnects it. */
  const orphaned = unresolved.filter((entry) => entry.pendingAction !== "handoff" && unreachableOrphanedHost(entry));
  if (orphaned.length > 0) {
    console.error("[structured hosts] eligible hosts outlived their owner; leaving them to send recovery", {
      keys: orphaned.map((entry) => sessionKeyId(entry.key)),
    });
  }
  /* A row the incumbent handed over while this pass ran is contested too: its
     claim came free only after the adopter had passed it, and the next pass
     adopts it. One whose adoption fails ends dead, so this cannot replay
     startup without end the way a permanently pending row would (#1364). */
  const contested = unresolved.filter((entry) => {
    if (orphaned.includes(entry)) return false;
    const process = entry.structuredHost?.process;
    return Boolean(process && processAlive(process)) || (entry.pendingAction === "handoff" && entry.status !== "dead");
  });
  const abandoned = unresolved.filter((entry) => !contested.includes(entry) && !orphaned.includes(entry));
  if (abandoned.length > 0) {
    console.error("[structured hosts] eligible hosts have no live engine process to hand over; leaving them to on-demand hosting", {
      keys: abandoned.map((entry) => sessionKeyId(entry.key)),
    });
  }
  if (contested.length === 0) return [];
  const keys = contested.map((entry) => sessionKeyId(entry.key));
  return keys;
}

/**
 * The host rows the generic Codex nudge below never answers: a row this pass
 * decided cut, could not decide or found ended by itself, a row this process
 * has found cut, and a pipeline stage, whose cuts are its controller's. The
 * nudge is keyed by the claim, which every boot and every generation renews,
 * so it would answer such a cut once more on each of them, and it would
 * resume a turn its host saw complete or interrupted.
 */
async function rowsTheNudgeNeverAnswers(
  registry: AgentRegistry,
  held: ReadonlySet<string>,
  found: ReadonlySet<string>,
  settled: ReadonlySet<string>,
  prepared?: RegistryFile,
): Promise<Set<string>> {
  const snapshot = prepared && registryStartupSelectionUnchanged(prepared) === true
    ? prepared : await preparedStartupSnapshot(registry);
  const answered = new Set([...held, ...found, ...settled]);
  for await (const conversation of startupHostedConversationRows(snapshot)) {
    const generation = conversation.generations.at(-1);
    /* Resolved against the snapshot in hand: a keyed transaction per retained
       conversation held the event loop for a fifth of a second (#2761). */
    if (generation && interruptionStageOf(snapshot.memberships, resolveConversationAlias(snapshot, conversation.id))) {
      answered.add(sessionKeyId({ engine: conversation.engine, sessionId: generation.id }));
    }
  }
  return answered;
}

function codexTurnInterrupted(conversation: RegistryFile["conversations"][string], entry: AgentRegistryEntry | undefined, running: boolean): boolean {
  return conversation.turn.state === "busy"
    || (conversation.turn.state === "unknown" && (Boolean(entry?.structuredHost?.activeTurnRef) || running));
}

function interruptedCodexContinuationOperationId(sessionId: string, claimEpoch: number): string {
  return `${INTERRUPTED_CODEX_CONTINUATION_OPERATION_PREFIX}-${sessionId}-${claimEpoch}`;
}

async function interruptedCodexConversations(
  registry: AgentRegistry,
  shouldAdopt: StructuredHostAdoptionFilter,
  runtimeRunningConversationIds: ReadonlySet<string>,
  unreadableTranscriptHostKeys: ReadonlySet<string>,
  prepared: RegistryFile | undefined = undefined,
): Promise<ReadonlyMap<string, ViewerConversationId>> {
  const snapshot = prepared ?? await preparedStartupSnapshot(registry);
  const selected: Array<readonly [string, ViewerConversationId]> = [];
  for await (const conversation of startupHostedConversationRows(snapshot)) {
    const matches = (() => {
    const generation = conversation.generations.at(-1);
    if (conversation.engine !== "codex" || !generation) return [];
    const key = { engine: "codex" as const, sessionId: generation.id };
    const entry = snapshot.entries[sessionKeyId(key)];
    if (entry?.structuredHost?.process && verifiedCodexSocketOwner({ endpoint: entry.structuredHost.endpoint, process: entry.structuredHost.process })) return [];
    /* A continuation is a paid turn spent telling a seat to resume something.
       When this boot could not read the transcript at all, the word on the row
       is the only thing left saying there is anything to resume — and it is
       inherited from whoever wrote it last, so it says that just as loudly for
       a turn that ended hours ago (#1281). No current evidence, no nudge. */
    if (unreadableTranscriptHostKeys.has(sessionKeyId(key))) return [];
    const interrupted = codexTurnInterrupted(conversation, entry,
      runtimeRunningConversationIds.has(resolveConversationAlias(snapshot, conversation.id)));
    return interrupted && entry?.structuredHost && shouldAdopt(entry)
      ? [[sessionKeyId(key), conversation.id] as const]
      : [];
    })();
    selected.push(...matches);
  }
  return new Map(selected);
}

/**
 * The interrupted-Codex continuation and its one retry (P19), admitted for
 * every adopted host at once (B2) and collected: one host's failure neither
 * delays nor skips another's, and the pass reports them after every host was
 * tried.
 *
 * The continuation is an accepted send like any other: it is admitted through
 * the ordinary structured admission under its deterministic operation id, so
 * it has a reservation, an owner row, a deadline and a progress record before
 * its command leaves the process, and a repeat under the same id is
 * deduplicated by the journal. A retry of a continuation that failed in the
 * journal writes its own row first (A2), adopting the continuation's known
 * identity when older code left nothing durable behind it.
 */
async function enqueueInterruptedCodexContinuations(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  adopted: readonly AdoptedCodexHost[],
  interrupted: ReadonlyMap<string, ViewerConversationId>,
  existingByKey: ReadonlyMap<string, RuntimeOperationResult>,
  pendingContinuationConversationIds: ReadonlySet<string>,
): Promise<string[]> {
  const failures: string[] = [];
  await Promise.all(adopted.map(async (item) => {
    const key = sessionKeyId(item.key);
    const conversationId = interrupted.get(key);
    if (!conversationId) return;
    if (pendingContinuationConversationIds.has(conversationId)) return;
    try {
      const entry = startupHostSnapshot(registry, item.key).entries[key];
      if (!entry) throw new Error(`adopted Codex registry row disappeared: ${key}`);
      const operationId = interruptedCodexContinuationOperationId(item.key.sessionId, entry.claimEpoch);
      const origin = { ...delegatusOriginForRecipient(registry.livenessConversationSnapshot(conversationId), conversationId, RECOVERY_NOTICE_ORIGIN.role ?? "runtime-host"),
        ...(turnHasTeammateInput(id => registry.conversation(id as ViewerConversationId), conversationId) ? { teammate: true as const } : {}) };
      const existing = existingByKey.get(key);
      if (existing) {
        if (existing.receipt.status === "failed" || existing.receipt.status === "rejected") {
          if (!existing.receipt.retryOfOperationId) {
            const failure = await retryInterruptedCodexContinuation(registry, client, conversationId, existing, origin);
            if (failure) failures.push(`${conversationId}: ${failure}`);
          }
          return;
        }
        if (existing.operationId === operationId
          || existing.receipt.status !== "delivered"
          || existing.receipt.retryOfOperationId) return;
      }
      const generation = registry.conversation(conversationId)?.generations.at(-1);
      const result = await enqueueStructuredMessage({
        path: generation?.path ?? "",
        conversationId,
        clientMessageId: operationId,
        operationId,
        kind: "send",
        policy: "queue",
        turnId: null,
        text: INTERRUPTED_CODEX_CONTINUATION_TEXT,
        images: [],
        origin,
      }, {
        enabled: () => true,
        client: () => client,
        registry: () => registry,
        interruptionContinuation: true,
      });
      if (!result) {
        failures.push(`${conversationId}: structured delivery unavailable`);
        return;
      }
      /* A definitive refusal (a 409 the journal or admission will repeat)
         ends this continuation; anything that may have been accepted, or was
         not admitted for now, is the next pass's under the same key. */
      if (!result.ok && (result.transportUncertain || result.status !== 409)) {
        failures.push(`${conversationId}: ${result.error}`);
      }
    } catch (error) {
      failures.push(`${conversationId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }));
  return failures;
}

const STARTUP_RETRY_ADMITTING = "admitting to the runtime journal";
const STARTUP_RETRY_UNACKNOWLEDGED = "the runtime journal did not acknowledge the retry";

/** Whether a startup pass wrote this record: its admission note or its lost
    reply. Neither carries a queue executor. */
function startupRetryWrote(record: DeliveryProgressRecord): boolean {
  return record.executorId === null
    && ((record.waitReason === "checking" && record.detail === STARTUP_RETRY_ADMITTING)
      || (record.waitReason === "evidence-unreadable" && Boolean(record.detail?.startsWith(STARTUP_RETRY_UNACKNOWLEDGED))));
}

/**
 * The one retry of a failed continuation (A2): its row and record exist
 * before `retryOperation` leaves the process, under the deterministic id the
 * journal gives the attempt. A row the settlement already ended is never sent
 * again. Answers the failure to report, or null.
 */
async function retryInterruptedCodexContinuation(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  conversationId: ViewerConversationId,
  existing: RuntimeOperationResult,
  origin: ReturnType<typeof delegatusOriginForRecipient>,
): Promise<string | null> {
  const retryOperationId = terminalRetryOperationId(existing.operationId);
  const text = INTERRUPTED_CODEX_CONTINUATION_TEXT;
  const row = await registry.deliveryWrite({ label: "delivery.direct-admission", operationId: retryOperationId }, () => registry.recordDirectAdmission({
    operationId: retryOperationId,
    retryOf: existing.operationId,
    identity: {
      conversationId,
      clientMessageId: existing.receipt.idempotencyKey || existing.operationId,
      command: { operationId: retryOperationId, kind: "send", policy: "queue", turnId: null, ...(origin ? { origin } : {}) },
      text,
      contentDigest: structuredContentDigest({ text, images: [] }),
      evidenceText: text,
      evidenceImageCount: 0,
    },
  }));
  if (!row.acquired) return "the retry's delivery record could not be written";
  if (!row.value) return "the retried continuation has no durable identity";
  if (row.value.terminalState !== null) return null;
  const progress = ownedDeliveryProgressStore();
  /* A repeated pass, or one whose continuation lookup raced the retry's
     admission, finds the row already written: it carries on the record a
     startup pass wrote and leaves one the queue already leads as it stands
     (rule a, step 4). */
  const standing = admissionRecordStanding(progress, retryOperationId, startupRetryWrote);
  const written = standing.standing === "fresh"
    ? recordDirectWait(progress, registry, row.value, {
      reason: "checking",
      detail: STARTUP_RETRY_ADMITTING,
      nextWakeMs: null,
    })
    : standing.standing === "continue" ? standing.record : null;
  try {
    const result = await client.retryOperation(
      existing.operationId,
      `${existing.receipt.idempotencyKey}-retry-1`,
      { requireHostedConversationId: conversationId },
    );
    const status = result.receipt.status;
    if (status === "queued" || status === "pending") {
      if (progress && written && stillAtStep(progress.get(retryOperationId), written)) {
        recordDirectWait(progress, registry, row.value, { reason: "queued", nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs });
      }
    }
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    /* The journal answered with a refusal: nothing was admitted under the
       attempt's id, so its row ends lost. Anything else may have reached the
       journal; the row stays open for the queue, the next pass and the
       settlement deadline, and its record says why it waits. */
    if (error instanceof RuntimeHostUnavailableError && !isRuntimeHostTransportFailure(error)
      && error.message !== "runtime host request cancelled") {
      await registry.deliveryWrite({ label: "delivery.settle", operationId: retryOperationId },
        () => registry.settleDirectAdmission(retryOperationId, "failed", message, "lost"));
      progress?.settle(retryOperationId, "failed", message);
      return message;
    }
    /* Only over the record written before the command: a queue that already
       listed the retry owns it. */
    if (stillOwnsRecord(progress, retryOperationId, written)) recordDirectWait(progress, registry, row.value, {
      reason: "evidence-unreadable",
      detail: `${STARTUP_RETRY_UNACKNOWLEDGED}: ${message}`,
      attempted: true,
      nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs,
    });
    void kickStructuredDeliveryQueue();
    return message;
  }
}

async function interruptedCodexContinuations(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  adopted: readonly AdoptedCodexHost[],
): Promise<ReadonlyMap<string, RuntimeOperationResult>> {
  const existingByKey = new Map<string, RuntimeOperationResult>();
  await forEachStartupBatch(adopted, async (item) => {
    const key = sessionKeyId(item.key);
    const entry = startupHostSnapshot(registry, item.key).entries[key];
    if (!entry) return;
    const current = await client.operationStatus(
      interruptedCodexContinuationOperationId(item.key.sessionId, entry.claimEpoch),
      { currentRetryLeaf: true },
    );
    if (current) {
      existingByKey.set(key, current);
      return;
    }
    if (entry.claimEpoch <= 0) return;
    const previous = await client.operationStatus(
      interruptedCodexContinuationOperationId(item.key.sessionId, entry.claimEpoch - 1),
      { currentRetryLeaf: true },
    );
    if (previous) existingByKey.set(key, previous);
  });
  return existingByKey;
}

function persistedTurnState(
  records: Record<string, unknown>[],
  engine: "codex" | "claude" | "copilot" | "antigravity",
  prefixTruncated: boolean,
) {
  if (engine === "claude" || engine === "copilot" || engine === "antigravity") return turnStateFromRecords(records, engine);
  if (!prefixTruncated) return turnStateFromRecords(records, "codex", true);

  const turnStartIndex = records.findLastIndex((record) => {
    const payload = record.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const type = (payload as Record<string, unknown>).type;
    return type === "task_started" || type === "turn_started" || type === "user_message";
  });
  if (turnStartIndex < 0) {
    const turn = turnStateFromRecords(records, "codex", true);
    return turn.state === "terminal"
      ? { state: "unknown" as const, source: "empty" as const, terminalAt: null }
      : turn;
  }
  return turnStateFromRecords(records.slice(turnStartIndex), "codex", true);
}

type TranscriptRefreshCheckpoint = {
  identity: string;
  lastEventAt: number | null;
  unreadable: boolean;
};

type TranscriptRefreshCandidate = {
  entry: AgentRegistryEntry;
  conversation: RegistryFile["conversations"][string];
  generation: RegistryFile["conversations"][string]["generations"][number];
  hostKey: string;
};

function transcriptRefreshCandidate(
  snapshot: RegistryFile, hostKey: string, conversationId: string,
): TranscriptRefreshCandidate | null {
  const entry = snapshot.entries[hostKey];
  const conversation = snapshot.conversations[conversationId];
  const generation = conversation?.generations.at(-1);
  return entry?.structuredHost && entry.status === "live" && conversation && !conversation.supersededBy
    && generation && sessionKeyId({ engine: conversation.engine, sessionId: generation.id }) === hostKey
    ? { entry, conversation, generation, hostKey } : null;
}

function transcriptRefreshIdentity(candidate: TranscriptRefreshCandidate, file: string): string {
  const { entry, conversation, generation } = candidate;
  return JSON.stringify([conversation.id, generation.id, generation.path, generation.accountId, generation.launchProfile,
    entry.artifactPath, entry.claimEpoch, entry.claimOwner, entry.structuredHost?.writerClaimEpoch, entry.structuredHost?.endpoint, file]);
}

/**
 * Reconcile stable transcript evidence in small transactions. The retry can
 * reuse an observation after the write returns, while its generation, custody
 * and file still match. An uncertain tail never provides evidence for a launch.
 */
async function refreshStructuredTranscriptState(
  registry: AgentRegistry,
  assertActive: () => void,
  lastEventByHost: Map<string, number | null>,
  hostKeys: ReadonlySet<string> | null,
  prepared: RegistryFile,
  checkpoint = new Map<string, TranscriptRefreshCheckpoint>(),
  onProgress?: (completed: number, total: number) => void,
): Promise<ReadonlySet<string>> {
  const reuse = registryStartupSelectionUnchanged(prepared) === true;
  const snapshot = reuse ? prepared : await preparedStartupSnapshot(registry);
  const candidates: TranscriptRefreshCandidate[] = [];
  for await (const conversation of startupHostedConversationRows(snapshot)) {
    const generation = conversation.generations.at(-1);
    if (!generation) continue;
    const hostKey = sessionKeyId({ engine: conversation.engine, sessionId: generation.id });
    const entry = snapshot.entries[hostKey];
    if (!entry?.structuredHost || (hostKeys && !hostKeys.has(hostKey))) continue;
    const current = reuse ? startupHostSnapshot(registry, entry.key) : snapshot;
    const candidate = transcriptRefreshCandidate(current, hostKey, conversation.id);
    if (candidate) candidates.push(candidate);
  }
  const selected = new Set(candidates.map(candidate => candidate.hostKey));
  for (const key of checkpoint.keys()) if (!selected.has(key)) checkpoint.delete(key);
  const unreadable = new Set<string>();
  const observation = (candidate: TranscriptRefreshCandidate, tail: StableTailRead, observedAt: string) => {
    if (tail.integrity !== "complete") return null;
    const { conversation, generation } = candidate;
    const turn = persistedTurnState(tail.records, conversation.engine, tail.prefixTruncated);
    if (turn.state !== "busy" && turn.state !== "terminal") return null;
    return { engine: conversation.engine, path: generation.path, accountId: generation.accountId,
      launchProfile: generation.launchProfile, turn, expectedTurnObservedAt: conversation.turn.observedAt, observedAt };
  };
  let completed = 0;
  onProgress?.(completed, candidates.length);
  for (let offset = 0; offset < candidates.length; offset += TRANSCRIPT_REFRESH_CONCURRENCY) {
    assertActive();
    const observedAt = new Date().toISOString();
    const outcomes = await Promise.allSettled(candidates.slice(offset, offset + TRANSCRIPT_REFRESH_CONCURRENCY).map(async candidate => {
      const { conversation, generation, hostKey } = candidate;
      const file = transcriptIdentity(generation.path);
      const identity = transcriptRefreshIdentity(candidate, file);
      const saved = checkpoint.get(hostKey);
      if (file !== "unreadable" && saved?.identity === identity) return { candidate, result: saved, write: null, cacheable: true };
      const tail = await readStableTailRecords(generation.path);
      assertStartupReadActive(hostKey);
      const complete = file !== "unreadable" && transcriptIdentity(generation.path) === file && tail.integrity === "complete";
      return { candidate, result: {
        identity,
        lastEventAt: complete ? transcriptEvidenceFromRecords(tail.records, conversation.engine, null).lastEventAt : null,
        unreadable: !complete,
      }, write: complete ? observation(candidate, tail, observedAt) : null, cacheable: complete || file === "absent" };
    }));
    const rows = outcomes.map(outcome => {
      if (outcome.status === "rejected") throw outcome.reason;
      return outcome.value;
    });
    assertActive();
    const validated = () => rows.filter(({ candidate, result }) => {
      const { entry, hostKey, conversation, generation } = candidate;
      const current = transcriptRefreshCandidate(startupHostSnapshot(registry, entry.key), hostKey, conversation.id);
      return current && transcriptRefreshIdentity(current, transcriptIdentity(generation.path)) === result.identity;
    });
    const accepted = rows.some(row => row.write)
      ? await registry.deliveryWriteOrBusy({ label: "registry.reconcileConversations" }, () => {
          assertActive();
          const current = validated();
          const observations = current.flatMap(row => row.write ? [row.write] : []);
          assertActive();
          if (observations.length > 0) registry.reconcileConversations(observations, { snapshot: false });
          return current;
        })
      : validated();
    const acceptedKeys = new Set(accepted.map(({ candidate }) => candidate.hostKey));
    for (const { candidate: { hostKey }, result, cacheable } of rows) {
      const current = acceptedKeys.has(hostKey);
      if (current && cacheable) checkpoint.set(hostKey, result);
      else checkpoint.delete(hostKey);
      if (!current || result.unreadable) unreadable.add(hostKey);
      lastEventByHost.set(hostKey, current ? result.lastEventAt : null);
    }
    completed += rows.length;
    onProgress?.(completed, candidates.length);
    assertActive();
    if (completed < candidates.length) await yieldToRuntime();
  }
  return unreadable;
}

function canonicalConversationId(registry: AgentRegistry, conversationId: string): string {
  return conversationId.startsWith("conversation_")
    ? registry.canonicalConversationId(conversationId as ViewerConversationId)
    : conversationId;
}

/** Every send or steer the runtime snapshot shows admitted, by canonical
    conversation. */
type StartupRuntimeRead = {
  sessions: StartupRuntimeSession[];
  recentOperations: Awaited<ReturnType<RuntimeHostClient["snapshot"]>>["recentOperations"];
};
type StartupRuntimeWitness = { version: string; effectsVersion: string; generation: string | null };
type CheckpointedStartupRuntimeRead = StartupRuntimeRead & { stamps: ReadonlyMap<string, string | number | null> };
type RuntimeStartupCheckpoint = {
  generation?: string | null;
  sessions: Map<string, { stamp: string | number | null; evidence: StartupRuntimeSession | null }>;
  effects?: StartupRuntimeEffects;
  operations?: {
    generation: string;
    effectsVersion: string;
    after: RuntimeStartupOperationCursor | null;
    receipts: StartupOperationEvidence[];
  };
};
type StartupRuntimeEffects = {
  version: string | undefined;
  afterEventSeq: number;
  complete: boolean;
  waitingSwitches: Set<string>;
  pending: Set<string>;
  continuations: Set<string>;
};

async function admittedRuntimeMessages(
  registry: AgentRegistry,
  runtime: StartupRuntimeRead,
): Promise<StructuredStartupSignals["admittedMessages"]> {
  const admittedMessages = new Map<string, { idempotencyKey: string; deliveredAt: number | null; pending: boolean }[]>();
  let snapshot: RegistryFile | undefined;
  for (const receipt of [...runtime.recentOperations, ...runtime.sessions.flatMap((session) => session.recentReceipts ?? [])]) {
    if (receipt.kind !== "send" && receipt.kind !== "steer") continue;
    /* `at` moves with status; only it can prove the send arrived after the
       restart cut. `admittedAt` may be much earlier, during Viewer downtime. */
    const delivered = receipt.status === "delivered"
      || receipt.status === "turn-started"
      || receipt.status === "steered";
    const arrival = delivered ? Date.parse(receipt.at) : NaN;
    const conversationId = canonicalConversationId(registry, receipt.conversationId);
    const messages = admittedMessages.get(conversationId) ?? [];
    // Only an ambiguous failure needs the registry's settlement evidence.
    // Delivered, pending and explicitly safe outcomes consume no registry row.
    if (receipt.status === "failed" && receipt.resend !== "safe") snapshot ??= await preparedStartupSnapshot(registry);
    const safeFailure = receipt.status === "rejected" || (receipt.status === "failed"
      && (receipt.resend === "safe" || sendReceiptFor(snapshot!, receipt.operationId)?.resend === "safe"));
    messages.push({
      idempotencyKey: receipt.idempotencyKey,
      deliveredAt: Number.isFinite(arrival) ? arrival : null,
      pending: !delivered && !safeFailure,
    });
    admittedMessages.set(conversationId, messages);
  }
  return admittedMessages;
}

/** The conversations whose runtime evidence a startup decision can read. The
    signals gate only a row whose current entry has a structured host, and
    admitted messages settle only the obligations this pass holds; every
    registry spelling of such a conversation is read, because receipts are
    matched by canonical id. The rest of the retained history is a read per
    conversation that no decision consumes. */
async function startupRuntimeConversationIds(
  registry: AgentRegistry,
  owedConversationIds: ReadonlySet<string>,
  prepared: RegistryFile | undefined = undefined,
  scope: ReadonlySet<string> | null = null,
): Promise<string[]> {
  const snapshot = prepared ?? await preparedStartupSnapshot(registry);
  const selected = new Set<string>();
  const take = (canonicalId: ViewerConversationId) => {
    for (const id of conversationIdsResolvingTo(snapshot, canonicalId)) {
      if (snapshot.conversations[id]) selected.add(id);
    }
  };
  // Owed conversations need runtime evidence even without a resident host.
  for (const id of owedConversationIds) take(resolveConversationAlias(snapshot, id as ViewerConversationId));
  for await (const conversation of startupHostedConversationRows(snapshot)) {
    const canonicalId = resolveConversationAlias(snapshot, conversation.id);
    const canonical = snapshot.conversations[canonicalId] ?? conversation;
    const generation = canonical.generations.at(-1);
    if (scope && generation && !scope.has(sessionKeyId({ engine: canonical.engine, sessionId: generation.id }))) continue;
    if (generation && snapshot.entries[sessionKeyId({ engine: canonical.engine, sessionId: generation.id })]?.structuredHost) take(canonicalId);
  }
  return [...selected];
}

async function readStartupRuntime(
  client: RuntimeHostClient,
  conversationIds: readonly string[],
): Promise<StartupRuntimeRead> {
  // Compatibility with older embedders; the production client has session-read.
  if (!client.readSession) {
    const { signal, timeoutMs } = startupRuntimeReadOptions();
    const runtime = await client.snapshot(signal, { timeoutMs });
    assertStartupReadActive();
    return runtime;
  }
  const sessions: RuntimeSession[] = [];
  await forEachStartupBatch(conversationIds, async (conversationId) => {
    const session = await client.readSession!({ conversationId }, startupRuntimeReadOptions());
    if (session) sessions.push(session);
  }, assertStartupReadActive);
  return { sessions, recentOperations: sessions.flatMap((session) => session.recentReceipts ?? []) };
}

function startupRuntimeReadOptions(maxMs = RUNTIME_STARTUP_READ_DEADLINE_MS) {
  assertStartupReadActive();
  const budget = startupReadBudget.getStore();
  const remaining = budget?.deadline === undefined ? Infinity : budget.deadline - performance.now();
  return { signal: budget?.signal, timeoutMs: Math.max(1, Math.min(maxMs, Math.ceil(remaining))) };
}

async function startupRuntimeWitness(client: RuntimeHostClient, knownVersion?: string): Promise<StartupRuntimeWitness | null> {
  if (client.startupSessionEvidence) {
    const witness = await client.startupSessionEvidence([], startupRuntimeReadOptions());
    if (witness) return witness;
  }
  // The preceding host protocol has a journal-wide conditional effect
  // witness. It proves unchanged session reads as well, at coarser granularity.
  const page = await client.effectPage?.([], 0, knownVersion, startupRuntimeReadOptions());
  return page?.version ? { version: page.version, effectsVersion: page.version, generation: null } : null;
}

async function startupRuntimeReadIsCurrent(
  client: RuntimeHostClient,
  witness: StartupRuntimeWitness,
  stamps: ReadonlyMap<string, string | number | null>,
  checkEffects: boolean,
): Promise<boolean> {
  if (witness.generation === null) {
    const current = await startupRuntimeWitness(client, witness.version);
    assertStartupReadActive();
    return current?.version === witness.version && current.generation === null;
  }
  // All evidence reads precede this sweep. A stamp that survives through its
  // validation page was current at the start of the sweep, independent of
  // writes to other sessions. The effect revision covers pending work that
  // may have aged out of a session's receipts.
  const ids = [...stamps.keys()];
  for (let offset = 0; offset < Math.max(1, ids.length); offset += STARTUP_SESSION_VERSION_BATCH) {
    const batch = ids.slice(offset, offset + STARTUP_SESSION_VERSION_BATCH);
    const current = await client.startupSessionEvidence!(batch, startupRuntimeReadOptions());
    assertStartupReadActive();
    if (!current || current.generation !== witness.generation
      || (checkEffects && current.effectsVersion !== witness.effectsVersion)
      || batch.some((id, index) => stamps.get(id) !== current.sessions[index])) return false;
  }
  return true;
}

function pruneStartupSessions(checkpoint: RuntimeStartupCheckpoint, conversationIds: readonly string[]) {
  const selected = new Set(conversationIds);
  for (const id of checkpoint.sessions.keys()) {
    if (!selected.has(id)) checkpoint.sessions.delete(id);
  }
}

async function readCheckpointedStartupRuntime(
  client: RuntimeHostClient,
  conversationIds: readonly string[],
  witness: StartupRuntimeWitness,
  checkpoint: RuntimeStartupCheckpoint,
  onProgress?: (completed: number, total: number) => void,
): Promise<CheckpointedStartupRuntimeRead | null> {
  if (checkpoint.generation !== witness.generation) {
    checkpoint.generation = witness.generation;
    checkpoint.sessions.clear();
  }
  const stamps = new Map<string, string | number | null>();
  if (witness.generation !== null) {
    for (let offset = 0; offset < conversationIds.length; offset += STARTUP_SESSION_VERSION_BATCH) {
      const ids = conversationIds.slice(offset, offset + STARTUP_SESSION_VERSION_BATCH);
      const page = await client.startupSessionEvidence!(ids, startupRuntimeReadOptions());
      assertStartupReadActive();
      if (!page || page.generation !== witness.generation) return null;
      for (const [index, id] of ids.entries()) stamps.set(id, page.sessions[index]!);
    }
  } else {
    for (const id of conversationIds) stamps.set(id, witness.version);
  }
  const remaining = conversationIds.filter(id => checkpoint.sessions.get(id)?.stamp !== stamps.get(id));
  let completed = conversationIds.length - remaining.length;
  onProgress?.(completed, conversationIds.length);
  await forEachStartupBatch(remaining, async conversationId => {
    if (witness.generation !== null) {
      const read = await client.startupSessionEvidence!([conversationId], { ...startupRuntimeReadOptions(), includeEvidence: true });
      if (!read || read.generation !== witness.generation) return;
      checkpoint.sessions.set(conversationId, { stamp: read.sessions[0]!, evidence: read.evidence ?? null });
      completed++;
      onProgress?.(completed, conversationIds.length);
      return;
    }
    const session = await client.readSession!({ conversationId }, startupRuntimeReadOptions());
    // Keep only the evidence startup consumes. A later pass must prove this
    // stamp again before it can use the answer, including an absent session.
    const evidence = session && {
      conversationId: session.conversationId, host: session.host, turn: session.turn, recentReceipts: session.recentReceipts,
    };
    checkpoint.sessions.set(conversationId, { stamp: stamps.get(conversationId)!, evidence });
    completed++;
    onProgress?.(completed, conversationIds.length);
  }, assertStartupReadActive);
  if (completed !== conversationIds.length) return null;
  const sessions = conversationIds.flatMap(id => {
    const evidence = checkpoint.sessions.get(id)?.evidence;
    return evidence ? [evidence] : [];
  });
  return {
    sessions,
    recentOperations: sessions.flatMap(session => session.recentReceipts ?? []),
    stamps: new Map(conversationIds.map(id => [id, checkpoint.sessions.get(id)!.stamp])),
  };
}

async function readStartupRuntimeEffects(
  client: RuntimeHostClient,
  witness: StartupRuntimeWitness | null,
  checkpoint: RuntimeStartupCheckpoint,
): Promise<StartupRuntimeEffects> {
  const cached = witness && checkpoint.effects?.version === witness.effectsVersion ? checkpoint.effects : undefined;
  const effects: StartupRuntimeEffects = cached ?? {
    version: witness?.effectsVersion, afterEventSeq: 0, complete: false,
    waitingSwitches: new Set(), pending: new Set(), continuations: new Set(),
  };
  checkpoint.effects = witness ? effects : undefined;
  while (!effects.complete) {
    const batch = await client.effectBatch(STRUCTURED_HOST_OPERATION_EFFECT_KINDS, effects.afterEventSeq, startupRuntimeReadOptions(RUNTIME_RPC_DEADLINE_MS));
    effects.complete = batch.length < RUNTIME_EFFECT_PAGE_SIZE;
    if (!effects.complete) {
      const next = Math.max(...batch.map(effect => effect.eventSeq));
      if (!Number.isSafeInteger(next) || next <= effects.afterEventSeq) {
        throw new Error("structured startup operation page did not advance");
      }
      effects.afterEventSeq = next;
    }
    for (const effect of batch) {
      const { conversationId, accountId, operationId } = effect.payload;
      // An account pick waits for the conversation's next engagement. Its
      // message, once there is one, still counts as work.
      if (effect.kind === "runtime.reconfigure" && typeof accountId === "string" && typeof operationId === "string") {
        effects.waitingSwitches.add(operationId);
        continue;
      }
      if (typeof conversationId !== "string") continue;
      effects.pending.add(conversationId);
      if (effect.kind === "runtime.send" && typeof operationId === "string"
        && operationId.startsWith(`${INTERRUPTED_CODEX_CONTINUATION_OPERATION_PREFIX}-`)) {
        effects.continuations.add(conversationId);
      }
    }
    assertStartupReadActive();
  }
  return effects;
}

async function readStartupContinuationMessages(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  ids: readonly string[],
  checkpoint: RuntimeStartupCheckpoint,
): Promise<StructuredStartupSignals["admittedMessages"]> {
  pruneStartupSessions(checkpoint, ids);
  for (;;) {
    const witness = await startupRuntimeWitness(client);
    const read = witness && (witness.generation !== null || client.readSession)
      ? await readCheckpointedStartupRuntime(client, ids, witness, checkpoint) : undefined;
    if (read === null) continue;
    const runtime = read ?? await readStartupRuntime(client, ids);
    const messages = await admittedRuntimeMessages(registry, runtime);
    if (!witness || await startupRuntimeReadIsCurrent(client, witness, read?.stamps ?? new Map(), false)) return messages;
  }
}

async function startupOperations(
  client: RuntimeHostClient,
  witness: StartupRuntimeWitness | null,
  checkpoint: RuntimeStartupCheckpoint,
) {
  if (!client.startupSessionEvidence || !witness?.generation) return { pendingOperations: [], predecessorOperations: null };
  // The host reads the active receipt page and its effect revision in the
  // same transaction. Session-only writes need not rewind this cursor.
  const held = checkpoint.operations;
  const scan: NonNullable<RuntimeStartupCheckpoint["operations"]> =
    held?.generation === witness.generation && held.effectsVersion === witness.effectsVersion ? held : {
      generation: witness.generation, effectsVersion: witness.effectsVersion,
      after: { eventSeq: 0, rowId: 0 }, receipts: [],
    };
  while (scan.after) {
    const after: RuntimeStartupOperationCursor = scan.after;
    const page = await client.startupSessionEvidence([], { ...startupRuntimeReadOptions(), pendingOperationsAfter: after });
    if (!page?.pendingOperations) {
      // A predecessor has no receipt revision. Read its journal directly
      // and recheck the digest before use, without caching the result.
      checkpoint.operations = undefined;
      if (after.rowId !== 0) return null;
      if (!client.startupListenerIdentity) return { pendingOperations: [], predecessorOperations: null };
      const pendingOperations = readStartupPendingOperationSet();
      return { pendingOperations, predecessorOperations: startupPendingOperationSetDigest(pendingOperations) };
    }
    if (page.generation !== scan.generation) {
      checkpoint.operations = undefined;
      return null;
    }
    // The witness predates the entire session census. Only pages of the
    // same operation scan need to share a revision. Keep the original
    // witness for changedForAdoption so changes during the census are seen.
    if (after.rowId === 0) scan.effectsVersion = page.effectsVersion;
    else if (page.effectsVersion !== scan.effectsVersion) {
      checkpoint.operations = undefined;
      if (client.startupListenerIdentity) {
        // Sustained writes between pages can starve even a short scan.
        // Use the same single read transaction as a predecessor listener.
        const pendingOperations = readStartupPendingOperationSet();
        return { pendingOperations, predecessorOperations: startupPendingOperationSetDigest(pendingOperations) };
      }
      // An embedded client has no local ledger. Rewind only its cursor.
      scan.after = { eventSeq: 0, rowId: 0 };
      scan.receipts.length = 0;
      continue;
    }
    const next = page.pendingOperationsNext;
    if (next && (next.eventSeq < after.eventSeq || next.eventSeq === after.eventSeq && next.rowId <= after.rowId)) {
      throw new Error("structured startup operation cursor did not advance");
    }
    // Keep only the four fields used for selection and validation. Drop
    // message bodies and other payloads with the page.
    for (const { operationId, conversationId, kind, status } of page.pendingOperations) {
      scan.receipts.push({ operationId, conversationId, kind, status });
    }
    scan.after = next ?? null;
    checkpoint.operations = scan;
    assertStartupReadActive();
  }
  return { pendingOperations: scan.receipts, predecessorOperations: null };
}

// The active-operation index has one revision for the journal. Compare its
// small projection per owner so another conversation's send cannot veto a claim.
function startupWorkDigests(
  effects: StartupRuntimeEffects,
  operations: readonly StartupOperationEvidence[],
  canonical: (id: string) => string,
) {
  const groups = new Map<string, StartupOperationEvidence[]>();
  for (const receipt of operations) {
    const id = canonical(receipt.conversationId);
    const group = groups.get(id) ?? [];
    group.push(receipt);
    groups.set(id, group);
  }
  const pending = new Set([...effects.pending].map(canonical));
  const continuations = new Set([...effects.continuations].map(canonical));
  const digests = new Map<string, string>();
  for (const id of new Set([...groups.keys(), ...pending, ...continuations])) {
    const rows = groups.get(id) ?? [];
    digests.set(id, JSON.stringify([pending.has(id), continuations.has(id), startupPendingOperationSetDigest(rows),
      rows.filter(row => effects.waitingSwitches.has(row.operationId)).map(row => row.operationId).sort()]));
  }
  return digests;
}

export async function structuredStartupSignals(
  registry: AgentRegistry,
  client: RuntimeHostClient | null,
  owedConversationIds: ReadonlySet<string> = new Set(),
  scope: ReadonlySet<string> | null = null,
  prepared?: RegistryFile,
  options?: {
    checkpoint?: RuntimeStartupCheckpoint;
    adoption?: { only?: ReadonlySet<string> };
    beforeUse?: () => Promise<void>;
    onProgress?: (completed: number, total: number) => void;
  },
): Promise<StructuredStartupSignals> {
  if (!client) {
    await options?.beforeUse?.();
    return {
      hostedRunningConversationIds: new Set(),
      pendingOperationConversationIds: new Set(),
      pendingCodexContinuationConversationIds: new Set(),
      admittedMessages: new Map(),
    };
  }
  const checkpoint: RuntimeStartupCheckpoint = options?.checkpoint ?? { sessions: new Map() };
  let selection = prepared;
  for (;;) {
    if (!selection || registryStartupSelectionUnchanged(selection) !== true) selection = await preparedStartupSnapshot(registry);
    const listener = client.startupListenerIdentity?.();
    const witness = await startupRuntimeWitness(client, checkpoint.effects?.version);
    // The selected conversations are read first, as before the census
    // change. Journal-wide pending work can then name a conversation outside
    // the selection (an archived row), which one more checkpointed read adds.
    const only = options?.adoption?.only;
    const selectedIds = only
      ? [...only].flatMap(id => conversationIdsResolvingTo(selection!, id as ViewerConversationId).filter(alias => selection!.conversations[alias]))
      : await startupRuntimeConversationIds(registry, owedConversationIds, selection, scope);
    let read = witness && (witness.generation !== null || client.readSession)
      ? await readCheckpointedStartupRuntime(client, selectedIds, witness, checkpoint, options?.onProgress) : undefined;
    if (read === null) continue;
    const effects = await readStartupRuntimeEffects(client, witness, checkpoint);
    const operations = await startupOperations(client, witness, checkpoint);
    if (!operations) continue;
    const { pendingOperations, predecessorOperations } = operations;
    const workConversationIds = new Set(effects.pending);
    for (const receipt of pendingOperations) if (receipt.kind !== "kill") workConversationIds.add(receipt.conversationId);
    const alreadySelected = new Set(selectedIds);
    const workIds = !only && workConversationIds.size
      ? (await startupRuntimeConversationIds(registry, new Set([...owedConversationIds, ...workConversationIds]), selection, scope))
        .filter(id => !alreadySelected.has(id))
      : [];
    const ids = [...selectedIds, ...workIds];
    // Only now is the selection complete. The first read on a retry
    // must keep sessions found through pending work on the previous pass.
    pruneStartupSessions(checkpoint, ids);
    if (read && witness && workIds.length) {
      read = await readCheckpointedStartupRuntime(client, ids, witness, checkpoint, options?.onProgress);
      if (read === null) continue;
    }
    const runtime = read ?? await readStartupRuntime(client, ids);
    await options?.beforeUse?.();
    const admittedMessages = await admittedRuntimeMessages(registry, runtime);
    const selected = selection;
    // The session query depends on host and conversation identities.
    // Pipeline admission checks memberships separately in beforeUse.
    const identitiesCurrent = () => {
      const proof = registryStartupSelectionProof(selected);
      return proof === undefined || (proof !== null && proof.changes.every(change => change.collection === "memberships"));
    };
    const evidenceIsCurrent = async () =>
      (!witness || await startupRuntimeReadIsCurrent(client, witness, read?.stamps ?? new Map(), true))
        && (predecessorOperations === null || startupPendingOperationSetDigest(readStartupPendingOperationSet()) === predecessorOperations)
        && identitiesCurrent();
    // Adoption validates at candidate selection below. Requiring a quiet
    // journal here as well can starve that boundary before it gets a turn.
    if (!options?.adoption && !await evidenceIsCurrent()) continue;
    assertStartupReadActive();
    const canonical = (id: string) => resolveConversationAlias(selected, id as ViewerConversationId);
    const claimProofs: StructuredStartupSignals["claimProofs"] = new Map();
    if (options?.adoption && witness?.generation && read) {
      for (const [key, stamp] of read.stamps) {
        const id = canonical(key);
        let proof = claimProofs.get(id);
        if (!proof) claimProofs.set(id, proof = { stamps: new Map(), listener, witness });
        proof.stamps.set(key, stamp);
      }
    }
    const changedForAdoption = async (candidates: ReadonlySet<string>) => {
      const changed = new Set<string>();
      if (!witness || !read || witness.generation === null) {
        if (!await evidenceIsCurrent()) return new Set(candidates);
        return changed;
      }
      const keys = [...read.stamps.keys()].filter(id => candidates.has(canonical(id)));
      const checkStamps = async () => {
        let latest = witness;
        for (let offset = 0; offset < Math.max(1, keys.length); offset += STARTUP_SESSION_VERSION_BATCH) {
          const batch = keys.slice(offset, offset + STARTUP_SESSION_VERSION_BATCH);
          const page = await client.startupSessionEvidence!(batch, startupRuntimeReadOptions());
          assertStartupReadActive();
          if (!page || page.generation !== witness.generation) return null;
          latest = page;
          for (const [index, id] of batch.entries()) {
            if (read.stamps.get(id) !== page.sessions[index]) changed.add(canonical(id));
          }
        }
        return latest;
      };
      // The listener version covers local and peer commits. If it has
      // not moved since before the census, reserve the keyed reads for
      // the writer boundary. A busy journal still gets the selective sweep.
      const current = keys.length && client.startupListenerIdentity
        ? await client.startupSessionEvidence!([], startupRuntimeReadOptions()) : null;
      assertStartupReadActive();
      const latest = current && current.generation === witness.generation && current.version === witness.version
        ? current : await checkStamps();
      if (!latest) return new Set(candidates);
      if (latest.effectsVersion !== witness.effectsVersion || predecessorOperations !== null) {
        const currentEffects = await readStartupRuntimeEffects(client, latest, checkpoint);
        const current = await startupOperations(client, latest, checkpoint);
        if (!current) return new Set([...candidates, ...[...read.stamps.keys()].map(canonical)]);
        const before = startupWorkDigests(effects, pendingOperations, canonical);
        const after = startupWorkDigests(currentEffects, current.pendingOperations, canonical);
        for (const id of new Set([...before.keys(), ...after.keys()])) {
          if (before.get(id) !== after.get(id) && (!only || only.has(id))) changed.add(id);
        }
        // The operation read can itself span a session write.
        if (keys.some(key => !changed.has(canonical(key))) && !await checkStamps()) return new Set(candidates);
      }
      // Adoption selects rows from a fresh snapshot. A launch outside that
      // candidate set cannot invalidate the completed session census.
      const proof = registryStartupSelectionProof(selected);
      if (proof === null) return new Set(candidates);
      // Journal-only owners have no registry session to stamp. Their
      // pending work is covered by the operation digest above.
      for (const id of candidates) {
        if (!read.stamps.has(id) && registry.conversation(id as ViewerConversationId)) changed.add(id);
      }
      for (const { collection, key } of proof?.changes ?? []) {
        if (collection === "conversations" || collection === "conversationAliases") {
          const prior = canonical(key);
          if (candidates.has(prior)) changed.add(prior);
          const current = registry.canonicalConversationId(key as ViewerConversationId);
          if (candidates.has(current)) changed.add(current);
        }
      }
      return changed;
    };
    const pendingOperationConversationIds = new Set([...effects.pending].map(canonical));
    for (const receipt of [...pendingOperations, ...runtime.recentOperations]) {
      if (receipt.status !== "pending" && receipt.status !== "queued" && receipt.status !== "delivering" && receipt.status !== "applying") continue;
      if (receipt.kind === "kill") continue;
      if (receipt.kind === "reconfigure" && receipt.status !== "applying" && effects.waitingSwitches.has(receipt.operationId)) continue;
      pendingOperationConversationIds.add(canonical(receipt.conversationId));
    }
    return {
      hostedRunningConversationIds: new Set(runtime.sessions
        .filter(session => session.host === "hosted" && (session.turn === "running" || session.turn === "interrupt_requested"))
        .map(session => canonical(session.conversationId))),
      pendingOperationConversationIds,
      pendingCodexContinuationConversationIds: new Set([...effects.continuations].map(canonical)),
      admittedMessages,
      ...(witness ? { evidenceIsCurrent, changedForAdoption, claimProofs } : {}),
    };
  }
}

/** Like LLV_HOST_RETIREMENT_IDLE_HOURS, this bounds speculative host residency.
    Owed work and severed seats bypass this window. Invalid values use six hours. */
/** A turn of the event loop: timers and socket I/O run before the next phase. */
function startupTurn(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function startupTurnMaxAgeMs(): number {
  const hours = Number(process.env.LLV_HOST_ADOPTION_MAX_TURN_AGE_HOURS ?? 6);
  return (Number.isFinite(hours) && hours > 0 ? hours : 6) * 3_600_000;
}

type AdoptionConversation = Pick<RegistryFile["conversations"][string], "id" | "supersededBy"> & {
  terminal: boolean;
  busy: boolean;
};

export async function structuredStartupAdoptionFilter(
  registry: AgentRegistry,
  signals: StructuredStartupSignals,
  prepared: RegistryFile | undefined = undefined,
  orchestratorRecoveries: ReadonlyMap<string, readonly OrchestratorRestartRecoveryTarget[]> = new Map(),
  orchestratorSeats: () => OrchestratorSeat[] = activeOrchestratorSeats,
  unreadableTranscriptHostKeys: ReadonlySet<string> = new Set(),
  settledStageConversationIds: ReadonlySet<string> = new Set(),
  deferredStageConversationIds: ReadonlySet<string> = new Set(),
  lastEventByHost: Map<string, number | null> = new Map(),
  interruptedHostKeys: ReadonlySet<string> = new Set(),
  scope: ReadonlySet<string> | null = null,
): Promise<StartupAdoptionFilter> {
  const snapshot = prepared ?? await preparedStartupSnapshot(registry);
  const conversationsByCurrentEntry = new Map<string, AdoptionConversation>();
  for await (const conversation of startupHostedConversationRows(snapshot)) {
    const generation = conversation.generations.at(-1);
    if (generation) conversationsByCurrentEntry.set(sessionKeyId({ engine: conversation.engine, sessionId: generation.id }), {
      id: conversation.id, supersededBy: conversation.supersededBy,
      terminal: conversation.turn.state === "terminal", busy: conversation.turn.state === "busy",
    });
  }
  const pendingDeliveryConversationIds = new Set(hotRegistryRows(snapshot, "heldDeliveries").map(([, row]) => row)
    .filter((delivery) => delivery.state === "held"
      || delivery.state === "assigned"
      || delivery.state === "delivery-uncertain")
    .map((delivery) => registry.canonicalConversationId(delivery.conversationId)));
  // Reuse the refresh's bounded read across both adoption and publication.
  // An injected refresh or a newly registered host may not have supplied it.
  for (const [key, conversation] of conversationsByCurrentEntry) {
    if (scope && !scope.has(key)) continue;
    const entry = snapshot.entries[key];
    if (entry?.status !== "live" || !entry.structuredHost || conversation.supersededBy || lastEventByHost.has(key)) continue;
    assertStartupReadActive(key);
    const row = snapshot.conversations[conversation.id]!;
    const evidence = await readTranscriptEvidence(row.engine, row.generations.at(-1)!.path);
    assertStartupReadActive(key);
    lastEventByHost.set(key, evidence.lastEventAt);
  }
  // The returned callbacks outlive preparation. Build them outside this async
  // scope so their closure cannot retain the full registry generation. Keep
  // SWC from moving the factory back into this scope during minification.
  return /*#__NOINLINE__*/ startupAdoptionPredicate(registry, { signals, conversationsByCurrentEntry, pendingDeliveryConversationIds, orchestratorRecoveries,
    orchestratorSeats, unreadableTranscriptHostKeys, settledStageConversationIds, deferredStageConversationIds,
    lastEventByHost, interruptedHostKeys });
}

function startupAdoptionPredicate(registry: AgentRegistry, facts: {
  signals: StructuredStartupSignals;
  conversationsByCurrentEntry: ReadonlyMap<string, AdoptionConversation>;
  pendingDeliveryConversationIds: ReadonlySet<string>;
  orchestratorRecoveries: ReadonlyMap<string, readonly OrchestratorRestartRecoveryTarget[]>;
  orchestratorSeats: () => OrchestratorSeat[];
  unreadableTranscriptHostKeys: ReadonlySet<string>;
  settledStageConversationIds: ReadonlySet<string>;
  deferredStageConversationIds: ReadonlySet<string>;
  lastEventByHost: ReadonlyMap<string, number | null>;
  interruptedHostKeys: ReadonlySet<string>;
}): StartupAdoptionFilter {
  const { signals, conversationsByCurrentEntry, pendingDeliveryConversationIds, orchestratorRecoveries,
    orchestratorSeats, unreadableTranscriptHostKeys, settledStageConversationIds, deferredStageConversationIds,
    lastEventByHost, interruptedHostKeys } = facts;
  const now = Date.now();
  const maxAgeMs = startupTurnMaxAgeMs();
  const loggedRefusals = new Set<string>();
  // Every clause that admits a cold host must have a source in StartupWorkKeys.
  const pendingWork = (entry: AgentRegistryEntry, includeDelivery = true): boolean => {
    const conversation = conversationsByCurrentEntry.get(sessionKeyId(entry.key));
    if (!conversation || conversation.supersededBy) return false;
    if (recordedHostHeld(conversation.id)) return true;
    const conversationId = registry.canonicalConversationId(conversation.id);
    return !deferredStageConversationIds.has(conversationId)
      && ((includeDelivery && pendingDeliveryConversationIds.has(conversationId))
        || signals.pendingOperationConversationIds.has(conversationId)
        || entry.pendingAction === "handoff");
  };
  const eligible = (entry: AgentRegistryEntry, includeDelivery = true) => {
    const conversation = conversationsByCurrentEntry.get(sessionKeyId(entry.key));
    if (!conversation || codexBootAdoptionRetired(entry)) return false;
    if (recordedHostHeld(conversation.id)) return !!entry.structuredHost?.process
      && verifiedCodexSocketOwner({ endpoint: entry.structuredHost.endpoint, process: entry.structuredHost.process });
    /* A superseded conversation is terminal (issue #383): a boot can never
       revive a retired round, held work or not — the successor owns it. */
    if (conversation.supersededBy) return false;
    if (deferredStageConversationIds.has(registry.canonicalConversationId(conversation.id))) return false;
    /* A turn a release or restart cut is owed its continuation whatever the
       transcript now reads: provider bookkeeping written on the way down can
       close the turn on disk without anyone having resumed it (#1835). */
    if (interruptedHostKeys.has(sessionKeyId(entry.key))
      && ((entry.status === "live" || entry.status === "idle")
        // A fresh seat capture still obeys its row's liveness fence this pass.
        // A prior durable cut can recover a row already recorded as dead.
        || !orchestratorRecoveries.get(sessionKeyId(entry.key))?.some(target =>
          target.statusAtCapture === "live" || target.statusAtCapture === "idle"))) return true;
    const orchestratorRecoveryTargets = orchestratorRecoveries.get(sessionKeyId(entry.key));
    if (orchestratorRecoveryTargets?.some((target) =>
      orchestratorRestartRecoveryTargetIsCurrent(registry, target, orchestratorSeats()))) {
      return true;
    }
    const conversationId = registry.canonicalConversationId(conversation.id);
    if (pendingWork(entry, includeDelivery)) return true;
    // An idle current seat still needs its surviving native connection. This
    // reconnects its socket without launching a process or a continuation turn.
    if (entry.key.engine === "codex" && (entry.status === "idle" || entry.status === "live")
      && orchestratorSeats().some(seat => seat.state === "active"
        && registry.canonicalConversationId(seat.conversationId as ViewerConversationId) === conversationId)
      && entry.structuredHost?.process
      && verifiedCodexSocketOwner({ endpoint: entry.structuredHost.endpoint, process: entry.structuredHost.process })) return true;
    if (!settledStageConversationIds.has(conversationId) && entry.structuredHost?.pendingAttention.length
      && entry.structuredHost.process && verifiedCodexSocketOwner({ endpoint: entry.structuredHost.endpoint, process: entry.structuredHost.process })) return true;
    if (conversation.terminal) return false;
    /* A stage attempt the pipeline has already settled has no controller
       left to drive it: no verdict will be accepted and no next stage will
       spawn, so re-hosting it on the strength of its turn claim alone starts
       an agent the product runs but will not listen to (#1501). Work owed to
       it — a held delivery, a pending operation — was answered above and
       still hosts it; the turn claim by itself does not. */
    if (settledStageConversationIds.has(conversationId)) return false;
    /* Past this point the only thing left arguing for a launch is the turn the
       row claims is unfinished. When this boot could not read the transcript,
       that claim rests on a word nothing has confirmed since the last writer
       left it, so it starts a CLI process — and, for Codex, a continuation
       nudge — for a turn that may have ended long ago (#1281). Work that is
       actually owed still wins: a held delivery or a pending operation is
       evidence in its own right, and both were answered above. Refusing the
       launch is the whole of it: the row itself is held out of the demotion
       below, so unreadable evidence retires nothing either. */
    if (unreadableTranscriptHostKeys.has(sessionKeyId(entry.key))) return false;
    const runtimeHostedRunning = signals.hostedRunningConversationIds.has(conversationId);
    const unfinishedTurn = conversation.busy
      || Boolean(entry.structuredHost?.activeTurnRef)
      || (entry.status === "live" && runtimeHostedRunning);
    /* Runtime snapshots survive host epochs. A stale hosted/running row cannot
       resurrect an idle or dead registry host by itself; the registry's live
       process evidence remains the startup liveness gate. */
    const liveHost = entry.status === "live";
    if (!liveHost || !unfinishedTurn) return false;
    const key = sessionKeyId(entry.key);
    const lastEventAt = lastEventByHost.get(key) ?? null;
    const ageMs = lastEventAt === null ? null : Math.max(0, now - lastEventAt);
    if (ageMs !== null && ageMs <= maxAgeMs) return true;
    if (!loggedRefusals.has(key)) {
      console.warn("[structured hosts] refusing stale turn-claim adoption", { key, ageMs, maxAgeMs });
      loggedRefusals.add(key);
    }
    return false;
  };
  // Only selection that depends on a send needs a delivery witness. Independent
  // work (including a handoff or a severed seat) can still justify adoption.
  const requiredDelivery = (entry: AgentRegistryEntry, requirePending: boolean) => {
    const conversation = conversationsByCurrentEntry.get(sessionKeyId(entry.key));
    if (!conversation || !pendingDeliveryConversationIds.has(registry.canonicalConversationId(conversation.id))) return;
    if (requirePending ? pendingWork(entry, false) : eligible(entry, false)) return;
    return conversation.id;
  };
  return Object.assign((entry: AgentRegistryEntry) => eligible(entry), { pendingWork, requiredDelivery });
}

/** The adoption filter, and its answer to whether a row has work waiting on
    it: a held delivery, a pending runtime operation, a handoff. */
type StartupAdoptionFilter = StructuredHostAdoptionFilter & {
  pendingWork(entry: AgentRegistryEntry): boolean;
  requiredDelivery(entry: AgentRegistryEntry, requirePending: boolean): ViewerConversationId | undefined;
};

const SETTLED_STAGE_ATTEMPT_STATES = new Set(["passed", "failed", "needs_decision", "skipped"]);

interface PipelineStartupEvidence {
  deferUnselected?: boolean;
  settled: ReadonlySet<string>;
  deferred: ReadonlySet<string>;
  changed?: boolean;
  membershipIdentity?: string;
}

type StartupMembershipPart = {
  canonicalIds: Map<string, ViewerConversationId>;
  memberships: RegistryFile["memberships"];
  bindings: Array<{ id: ViewerConversationId; artifactPath: string; sessionId: string; generationPath?: string }>;
};
type StartupMembershipParts = {
  hosts: Map<string, StartupMembershipPart>;
  receipts: Map<string, StartupMembershipPart>;
};

function projectStartupMembershipRow(snapshot: RegistryFile, key: string, receipt: boolean): StartupMembershipPart {
  const part: StartupMembershipPart = { canonicalIds: new Map(), memberships: {}, bindings: [] };
  const take = (conversationId: ViewerConversationId) => {
    const canonical = resolveConversationAlias(snapshot, conversationId);
    if (part.canonicalIds.has(canonical)) return canonical;
    for (const id of conversationIdsResolvingTo(snapshot, canonical)) {
      part.canonicalIds.set(id, canonical);
      if (snapshot.memberships[id]) part.memberships[id] = snapshot.memberships[id];
    }
    return canonical;
  };
  if (receipt) {
    const row = snapshot.receipts[key];
    if (row) take(row.conversationId);
  } else {
    const entry = snapshot.entries[key];
    if (entry) {
      for (const conversation of registryConversationsForEntryKey(snapshot, key)) {
        const generation = conversation.generations.at(-1);
        part.bindings.push({
          id: take(conversation.id), artifactPath: entry.artifactPath, sessionId: entry.key.sessionId,
          generationPath: generation?.id === entry.key.sessionId ? generation.path : undefined,
        });
      }
    }
  }
  return part;
}

function* pipelineStartupMembershipSteps(
  registry: AgentRegistry,
  host?: AgentRegistryEntry,
  prepared?: RegistryFile,
  onCount?: (total: number) => void,
  parts?: StartupMembershipParts,
) {
  const sourceSnapshot = host ? startupHostSnapshot(registry, host.key) : prepared ?? registry.readOnlySnapshot();
  const snapshot = host ? sourceSnapshot : startupSnapshot(registry, sourceSnapshot);
  const memberships: RegistryFile["memberships"] = {};
  const byPipeline = new Map<string, string[]>();
  const byAgentPath = new Map<string, Set<string>>(), bySessionId = new Map<string, Set<string>>();
  const canonicalIds = new Map<string, ViewerConversationId>();
  const bind = (index: Map<string, Set<string>>, value: string | undefined, id: string) => {
    if (!value) return;
    const ids = index.get(value) ?? new Set<string>(); ids.add(id); index.set(value, ids);
  };
  const add = (key: string, receipt: boolean) => {
    const cache = receipt ? parts?.receipts : parts?.hosts;
    let part = cache?.get(key);
    const examined = !part;
    if (!part) {
      part = projectStartupMembershipRow(snapshot, key, receipt);
      cache?.set(key, part);
    }
    for (const [id, canonical] of part.canonicalIds) {
      if (canonicalIds.has(id)) continue;
      canonicalIds.set(id, canonical);
      const entries = part.memberships[id];
      if (!entries) continue;
      memberships[id] = entries;
      for (const entry of entries) {
        if (entry.kind !== "pipeline") continue;
        const ids = byPipeline.get(entry.containerId) ?? [];
        ids.push(id);
        byPipeline.set(entry.containerId, ids);
      }
    }
    for (const binding of part.bindings) {
      bind(byAgentPath, binding.artifactPath, binding.id);
      bind(bySessionId, binding.sessionId, binding.id);
      bind(byAgentPath, binding.generationPath, binding.id);
    }
    return examined;
  };
  const hostKeys = host ? [sessionKeyId(host.key)] : [...startupStructuredHostKeys(snapshot)];
  // Pending structured spawns need the same unreadable-pipeline fence.
  const receiptKeys = host ? [] : registryKeysMatching(snapshot, "receipts", "state", ["starting", "path-pending", "pane-bound", "host-verified", "prompt-delivered"]);
  onCount?.(hostKeys.length + receiptKeys.length);
  for (const key of hostKeys) {
    yield startupHostInScope(registry, key) ? add(key, false) : true;
  }
  for (const key of receiptKeys) {
    yield add(key, true);
  }
  const resolve = (id: string) => canonicalIds.get(id) ?? resolveConversationAlias(snapshot, id as ViewerConversationId);
  const base = { memberships, byPipeline, selectedIds: new Set(canonicalIds.keys()) };
  return { ...base, base, resolve, byAgentPath, bySessionId, snapshot: sourceSnapshot };
}

function rebaseStartupMembershipParts(census: StartupMembershipCensus, snapshot: RegistryFile): StartupMembershipParts {
  const prior = registryStartupSelectionProof(census.snapshot);
  const { hosts, receipts } = census.parts;
  const current = registryStartupSelectionProof(snapshot);
  let changes: ReturnType<typeof registryStartupSnapshotChanges>;
  if (prior === undefined && current === undefined) {
    changes = registryStartupSnapshotChanges(census.snapshot, snapshot);
  } else {
    if (!prior) return { hosts: new Map(), receipts: new Map() };
    // Both views must describe the same journal cut. A row could have moved
    // away and back between separate currentness checks.
    if (!current || current.identity !== prior.identity || current.revision !== prior.revision || current.changes.length > 0) {
      throw new StartupMembershipChangedError();
    }
    changes = prior.changes;
  }
  const changedIds = new Set<string>();
  for (const { collection, key } of changes) {
    if (collection === "entries") hosts.delete(key);
    else if (collection === "receipts") receipts.delete(key);
    else if (collection === "memberships") changedIds.add(key);
    else if (collection === "conversationAliases") {
      const id = key as ViewerConversationId;
      changedIds.add(id);
      changedIds.add(resolveConversationAlias(census.snapshot, id));
      changedIds.add(resolveConversationAlias(snapshot, id));
    } else {
      // Generation changes can move a conversation into another host's
      // projection, including one which previously had no conversation.
      for (const row of [census.snapshot.conversations[key], snapshot.conversations[key]]) {
        if (!row) continue;
        for (const generation of row.generations) hosts.delete(sessionKeyId({ engine: row.engine, sessionId: generation.id }));
      }
    }
  }
  if (changedIds.size > 0) {
    for (const cache of [hosts, receipts]) {
      for (const [key, part] of cache) {
        if ([...part.canonicalIds.keys()].some(id => changedIds.has(id))) cache.delete(key);
      }
    }
  }
  return census.parts;
}

/** A host, conversation, pending launch, alias or membership changed after
    the startup selection read it. The bulk evidence reads only the selection
    again; the rest of the pass keeps its work. */
export class StartupMembershipChangedError extends Error {
  constructor() { super("startup membership revision changed"); }
}

/** Fresh keyed checks never enumerate the other hosts or pending launches. */
export function pipelineStartupMemberships(registry: AgentRegistry, host?: AgentRegistryEntry) {
  const steps = pipelineStartupMembershipSteps(registry, host);
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
}

type StartupMembershipCensus = {
  snapshot: RegistryFile;
  work: ReadonlySet<string>;
  steps: ReturnType<typeof pipelineStartupMembershipSteps>;
  parts: StartupMembershipParts;
  completed: number;
  total: number | null;
  value?: ReturnType<typeof pipelineStartupMemberships>;
};

interface StartupMembershipCheckpoint {
  census?: StartupMembershipCensus;
}

function membershipSnapshotIsCurrent(registry: AgentRegistry, snapshot: RegistryFile): boolean {
  return registryStartupSelectionUnchanged(snapshot) ?? registry.readOnlySnapshot() === snapshot;
}

/** Membership edits cannot change which hosts, aliases or open receipts
    belong to the census. Apply the bounded journal delta to the original
    indexes each time, including when a later cut restores the original row. */
function currentStartupMemberships(registry: AgentRegistry, selection: ReturnType<typeof pipelineStartupMemberships>) {
  const proof = registryStartupSelectionProof(selection.snapshot);
  if (proof === undefined) return registry.readOnlySnapshot() === selection.snapshot ? selection : null;
  if (!proof) return null;
  const { base } = selection;
  if (!proof.changes.length) return selection.memberships === base.memberships ? selection : { ...selection, ...base };
  // A newly launched host outside this cut gets its own keyed admission.
  // Newly reserved conversations still need their pipeline fence below.
  if (!proof.membershipRows || proof.changes.some(({ collection, key, inserted }) =>
    collection !== "memberships" && (!inserted || base.selectedIds.has(key as ViewerConversationId)
      || inserted.sessions.some(id => selection.bySessionId.has(id))
      || inserted.paths.some(path => selection.byAgentPath.has(path))))) return null;
  const rows = proof.membershipRows();
  const memberships = { ...base.memberships };
  const byPipeline = new Map(base.byPipeline);
  const changed = new Set(proof.changes.filter(change => change.collection === "memberships").map(change => change.key));
  let selectedIds = base.selectedIds;
  for (const { inserted } of proof.changes) {
    if (!inserted?.pending || selectedIds.has(inserted.pending)) continue;
    if (selectedIds === base.selectedIds) selectedIds = new Set(base.selectedIds);
    for (const id of conversationIdsResolvingTo(selection.snapshot, selection.resolve(inserted.pending))) {
      selectedIds.add(id);
      if (changed.has(id)) continue;
      const prior = selection.snapshot.memberships[id];
      if (prior) rows[id] = prior;
      changed.add(id);
    }
  }
  const affected = new Map<string, string[]>();
  for (const id of changed) {
    if (!selectedIds.has(id as ViewerConversationId)) continue;
    if (rows[id]) memberships[id] = rows[id];
    else delete memberships[id];
    for (const member of base.memberships[id] ?? []) {
      if (member.kind === "pipeline" && !affected.has(member.containerId)) affected.set(member.containerId, []);
    }
    for (const member of rows[id] ?? []) {
      if (member.kind !== "pipeline") continue;
      const added = affected.get(member.containerId) ?? [];
      added.push(id);
      affected.set(member.containerId, added);
    }
  }
  for (const [pipeline, added] of affected) {
    const ids = (base.byPipeline.get(pipeline) ?? []).filter(id => !changed.has(id));
    ids.push(...added);
    if (ids.length) byPipeline.set(pipeline, ids);
    else byPipeline.delete(pipeline);
  }
  return { ...selection, memberships, byPipeline, selectedIds };
}

export async function pipelineStartupMembershipsAsync(
  registry: AgentRegistry,
  budget: StartupReadBudget & { checkpoint?: StartupMembershipCheckpoint; onProgress?: (completed: number, remaining: number) => void } = {},
  prepared?: RegistryFile,
) {
  return withViewerOperation("runtime.startup", async () => {
    const deadline = "startup membership deadline exceeded";
    assertStartupBudget(budget, deadline);
    const checkpoint = budget.checkpoint ?? {};
    for (;;) {
      const prior = checkpoint.census;
      const work = startupWorkKeys();
      const workMoved = prior && (prior.work.size !== (work?.size ?? 0) || [...prior.work].some(key => !work?.has(key)));
      const rebase = prior && (workMoved || !membershipSnapshotIsCurrent(registry, prior.snapshot));
      if (!prior || rebase) {
        // Yield before acquiring a new cut. A small delta can then be
        // projected and proved in the same turn, even with a writer every turn.
        if (rebase) await yieldToRuntime();
        assertStartupBudget(budget, deadline);
        const snapshot = prepared && registryStartupSelectionUnchanged(prepared) === true ? prepared
          : await readStartupRegistry(registry, budget, deadline);
        if (!membershipSnapshotIsCurrent(registry, snapshot)) throw new StartupMembershipChangedError();
        const parts = prior ? rebaseStartupMembershipParts(prior, snapshot) : { hosts: new Map(), receipts: new Map() };
        if (prior && workMoved) {
          // A removed work key might now name only a cold host.
          for (const key of prior.work) if (!work?.has(key)) parts.hosts.delete(key);
        }
        prior?.steps.return(undefined as never);
        const steps = pipelineStartupMembershipSteps(registry, undefined, snapshot, total => { census.total = total; }, parts);
        const census: StartupMembershipCensus = { snapshot, work: new Set(work), steps, parts, completed: parts.hosts.size + parts.receipts.size, total: null };
        checkpoint.census = census;
      }
      const census = checkpoint.census!;
      try {
        if (census.total !== null) budget.onProgress?.(census.completed, census.total - census.completed);
        // The indexed readers are pinned to this immutable view. Finish its
        // cursor before considering newer input, including a changed first row.
        let yieldFirst = !rebase;
        while (!census.value) {
          if (yieldFirst) await yieldToRuntime();
          yieldFirst = true;
          assertStartupBudget(budget, deadline);
          performanceSpans.sync("runtime.startup.memberships", () => {
            const began = performance.now();
            for (let projected = 0; projected < 16;) {
              const next = census.steps.next();
              if (next.done) { census.value = next.value; break; }
              if (next.value) { census.completed++; projected++; }
              // Replaying verified index entries also obeys the time slice.
              if (performance.now() - began >= 8) break;
            }
          });
          if (census.total !== null) budget.onProgress?.(census.completed, census.total - census.completed);
          assertStartupBudget(budget, deadline);
        }
        if (!budget.checkpoint) {
          if (membershipSnapshotIsCurrent(registry, census.snapshot)) return census.value;
          throw new StartupMembershipChangedError();
        }
        const current = currentStartupMemberships(registry, census.value);
        if (current) return current;
      } catch (error) {
        if (!budget.checkpoint || !(error instanceof StructuredStartupDeadlineError)) {
          census.steps.return(undefined as never);
          checkpoint.census = undefined;
        }
        throw error;
      }
    }
  });
}

function startupMembershipIdentity(selection: ReturnType<typeof pipelineStartupMemberships>): string {
  return JSON.stringify([[...selection.selectedIds].map(id => [id, selection.resolve(id), selection.memberships[id] ?? []]),
    [...selection.byAgentPath].map(([value, ids]) => [value, [...ids]]), [...selection.bySessionId].map(([value, ids]) => [value, [...ids]])]);
}

function recipientPipelineSelection(selection: ReturnType<typeof pipelineStartupMemberships>): PipelineRecipientSelection {
  return { ids: [...selection.byPipeline.keys()], conversationIds: [...selection.selectedIds],
    agentPaths: [...selection.byAgentPath.keys()], sessionIds: [...selection.bySessionId.keys()] };
}

async function deferredPipelineStartupEvidence(registry: AgentRegistry, host?: AgentRegistryEntry, prepared?: ReturnType<typeof pipelineStartupMemberships>): Promise<PipelineStartupEvidence> {
  const deferred = new Set<string>();
  const selection = prepared ? currentStartupMemberships(registry, prepared)
    : host ? pipelineStartupMemberships(registry, host) : await pipelineStartupMembershipsAsync(registry);
  if (!selection) throw new StartupMembershipChangedError();
  const { memberships, resolve } = selection;
  for (const [id, entries] of Object.entries(memberships)) {
    if (entries.some((membership) => membership.kind === "pipeline")) deferred.add(resolve(id));
  }
  return { settled: new Set(), deferred, deferUnselected: !host, membershipIdentity: host ? startupMembershipIdentity(selection) : undefined };
}

function reportPipelineStartupRefusal(error: unknown): void {
  console.error(`[structured hosts] pipeline registry unreadable; deferring pipeline adoption ${JSON.stringify({
    pid: process.pid, role: process.env.LLV_STATE_OWNER ?? stateLockProcessKind(),
    error: error instanceof Error ? error.message : String(error),
  })}`);
}

/** Pipeline attempts and frozen close hosts determine whether startup may create another writer.
    A failed read retains pipeline members without launch or demotion; a
    captured survivor blocks even pending work until its identity is dead. */
async function pipelineStartupEvidence(registry: AgentRegistry, available = true, host?: AgentRegistryEntry, selection?: ReturnType<typeof pipelineStartupMemberships>, strictRecipient = false): Promise<PipelineStartupEvidence> {
  if (!available) return deferredPipelineStartupEvidence(registry, host, selection);
  const settled = new Set<string>();
  const deferred = new Set<string>();
  const membershipSelection = selection ?? (host ? pipelineStartupMemberships(registry, host) : await pipelineStartupMembershipsAsync(registry));
  const { resolve, byAgentPath, bySessionId, selectedIds } = membershipSelection;
  const recipient = recipientPipelineSelection(membershipSelection);
  let pipelines;
  let preservedIds: Set<string>;
  try {
    pipelines = await loadPipelineOwnershipForStartupAsync(host ? recipient.ids : undefined, host ? selectedIds : undefined, recipient);
    preservedIds = new Set((await pipelineRegistryHealthAsync(host ? recipient : undefined)).map((issue) => issue.id));
  } catch (error) {
    reportPipelineStartupRefusal(error);
    return deferredPipelineStartupEvidence(registry, host, selection);
  }
  if (host) {
    const current = pipelineStartupMemberships(registry, host);
    if (startupMembershipIdentity(current) !== startupMembershipIdentity(membershipSelection)) {
      return { ...await deferredPipelineStartupEvidence(registry, host), changed: true };
    }
  }
  // Bulk admission covers all pipelines. Join the latest membership rows
  // after both awaits, while the pipeline lease still holds.
  const current = host ? membershipSelection : currentStartupMemberships(registry, membershipSelection);
  if (!current) throw new StartupMembershipChangedError();
  const { memberships, byPipeline } = current;
  for (const [id, entries] of Object.entries(memberships)) {
    if (entries.some((entry) => entry.kind === "pipeline" && preservedIds.has(entry.containerId))) {
      deferred.add(resolve(id));
    }
  }
  let deferUnselected = !host && preservedIds.size > 0;
  for (const pipeline of pipelines) {
    const blocked = pipeline.survivors.some(identity => processIdentityStatus(identity) !== "dead");
    // Reviewer synchronization can move survivors off the current attempt
    // into frozen close custody. Either record fences every pipeline writer.
    // Memberships also retain conversations absent from an older attempt row.
    if (blocked) {
      if (!host) deferUnselected = true;
      for (const id of byPipeline.get(pipeline.id) ?? []) deferred.add(resolve(id));
    }
    for (const attempt of pipeline.attempts) {
      const ids = new Set<string>();
      if (attempt.conversationId?.startsWith("conversation_") && current.selectedIds.has(attempt.conversationId)) ids.add(resolve(attempt.conversationId));
      for (const id of byAgentPath.get(attempt.agentPath ?? "") ?? []) ids.add(id);
      for (const id of bySessionId.get(attempt.sessionId ?? "") ?? []) ids.add(id);
      for (const id of ids) {
        if (SETTLED_STAGE_ATTEMPT_STATES.has(attempt.state)) settled.add(id);
        if (blocked || (strictRecipient && attempt.suspended)) deferred.add(id);
      }
    }
  }
  return { settled, deferred, deferUnselected, membershipIdentity: host ? startupMembershipIdentity(membershipSelection) : undefined };
}

/** Preserve the pipeline fence for a conversation left out of the census.
    The addressed recipient supplies its own current membership evidence. */
export async function pipelineStartupTargetDeferred(registry: AgentRegistry, id: string): Promise<boolean> {
  const canonical = registry.canonicalConversationId(id as ViewerConversationId);
  const conversation = registry.conversation(canonical);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return false;
  const key = { engine: conversation.engine, sessionId: generation.id };
  const row = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
  if (!row?.structuredHost || (row.status !== "dead" && row.status !== "unhosted")) return false;
  const selected = pipelineStartupMemberships(registry, row);
  if (!selected.memberships[canonical]?.some(member => member.kind === "pipeline")) return false;
  return withPipelineStartupAdmission(async available => {
    const current = registry.conversation(canonical);
    const entry = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
    if (!entry || current?.generations.at(-1)?.id !== generation.id
      || startupMembershipIdentity(pipelineStartupMemberships(registry, entry)) !== startupMembershipIdentity(selected)) return true;
    const evidence = await pipelineStartupEvidence(registry, available, entry);
    return Boolean(evidence.changed || evidence.deferred.has(canonical)
      || registry.canonicalConversationId(id as ViewerConversationId) !== canonical
      || registry.conversation(canonical)?.generations.at(-1)?.id !== generation.id);
  }, "checking addressed startup deferral", undefined, true, { recipient: recipientPipelineSelection(selected) });
}

export interface StructuredStartupDependencies {
  /** The deployment this process succeeds. It is sealed once every row has been
      asked for its cut; a row still undecided is named on its own. */
  deploymentHandoff?: { onCut: (cut: InterruptionObligation) => void; onUnresolved: (row: CutIdentity) => void; close: (complete: boolean) => void };
  signal?: AbortSignal;
  /** Release retirement stops at awaited phase boundaries. */
  assertActive?: () => void;
  registry?: AgentRegistry;
  client?: RuntimeHostClient | null;
  /** Observe complete lease holds, including state loading and release. */
  observeLeaseHold?: (heldMs: number) => void;
  /** Process and transcript readers behind the restart-recovery evidence. */
  liveness?: TurnLivenessDependencies;
  /** Whether the delivery controller resolves a host this pass adopted. */
  hostClaimed?: (key: SessionKey) => boolean;
  /** Settled stages and conversations deferred by unavailable pipeline state
      or unresolved survivors. Defaults to reading active and archived records. */
  pipelineEvidence?: (registry: AgentRegistry, host?: AgentRegistryEntry) => PipelineStartupEvidence;
  /** Timer behind the deferred-evidence re-probe. Defaults to an unref'd
      setTimeout, so the re-probe never holds a Viewer that is shutting down.
      Injected schedulers can await the callback's work before teardown. */
  schedule?: (callback: () => void | Promise<void>, delayMs: number) => { unref?(): void };
  orchestratorSeats?: typeof activeOrchestratorSeats;
  /** Durable interruption obligations (#1835). Defaults to the directory
      beside the registry file. */
  interruptions?: InterruptionObligationStore;
  /** Reads a session's host ledger for the restart cut decision. Defaults to
      one stable read of the file the engine host writes. */
  readHostTurnRecord?: typeof readHostTurnRecord;
  /** Reconciles transcript state, answering which conversations it could not
      read. A stub that answers nothing reports nothing unreadable. */
  refreshTranscriptState?: (registry: AgentRegistry) => Promise<ReadonlySet<string> | void>;
  adopt?: typeof adoptCodexRegistryHosts;
  /** Starts the engine of one adopted Codex row inside the production
      adoption pass, whose selection, claims and hand-over refusals it keeps;
      the candidate performance gate runs a synthetic engine through it. */
  adoptCodexHost?: NonNullable<Parameters<typeof adoptCodexRegistryHosts>[5]>["adoptHost"];
  adoptClaude?: typeof adoptClaudeRegistryHosts;
  resolveCodexOwner?: (entry: AgentRegistryEntry) => { home: string; kind: "legacy" | "managed" } | null;
  resolveClaudeOwner?: (entry: AgentRegistryEntry) => ClaudeStartupOwner | null;
}

/**
 * The grant a boot re-host replays, read again when the host is about to
 * receive the connector token. Bringing the connection back can take the
 * launch's whole wait, and a grant withdrawn inside that wait refuses the
 * start the way it does on every other launch.
 */
export function startupTelegramGrantCheck(registry: Pick<AgentRegistry, "readOnlySnapshot"> & Partial<Pick<AgentRegistry, "startupHostSnapshot" | "conversation">>, entry: AgentRegistryEntry, conversationId?: string, resumesTurn = false): TelegramGrantCheck | undefined {
  if (!entry.launchProfile?.mcpServers.includes("telegram")) return undefined;
  const lookup = (id: string) => registry.conversation?.(id as ViewerConversationId) ?? null;
  return () => {
    const current = (registry.startupHostSnapshot?.(entry.key) ?? registry.readOnlySnapshot()).entries[sessionKeyId(entry.key)];
    if (!current?.launchProfile?.mcpServers.includes("telegram")) throw new Error(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
    /* A turn the generic Codex nudge resumes has no cut record to carry its
       authority. Once per start: a message sent while this waits is newer. */
    if (resumesTurn && conversationId) carryCutTurn(lookup, conversationId);
    resumesTurn = false;
    if (telegramWithheld(lookup, conversationId)) return "withheld";
  };
}

/** The account a boot re-host resumes one Claude row under. */
export type ClaudeStartupOwner = {
  home: string;
  kind: "legacy" | "managed";
  transcriptRoot: string;
  env: NodeJS.ProcessEnv;
  claudeProvider?: { baseUrl: string; model: string; smallFastModel: string | null };
};

/**
 * The launch options a boot re-host hands the Claude broker for one row.
 *
 * Exported because the guarantee lives here rather than in the adopter. The
 * #1346 fix asserted the relaunched viewer connector against a hand-written
 * option object, so nothing ever ran this builder, and the managed-only
 * `claudeConfigDir` it used to answer went unseen until a legacy-owned seat
 * re-hosted across its own deploy came back with every `mcp__viewer__*` tool
 * retracted as `not_configured` (#1732). An owner of any kind now answers the
 * same launch paths a fresh spawn of that account would use.
 */
export async function claudeStartupHostOptions(
  entry: AgentRegistryEntry,
  owner: ClaudeStartupOwner | null,
  capability: string | null,
  startupEnvironment: NodeJS.ProcessEnv,
  agentRole?: string | null,
  identity?: ReturnType<typeof memoryStartIdentity>,
  tempOwner?: Parameters<typeof materializeOwnedStructuredHostAccess>[3],
) {
  entry = { ...entry, launchProfile: readOnlyRoleProfile(agentRole, "claude", entry.launchProfile) };
  const access = await materializeOwnedStructuredHostAccess(
    structuredHostAccessPolicy(entry.launchProfile),
    { ...withoutUnsupportedApiCredentials(owner?.env ?? startupEnvironment),
      ...await restoreStageGitGuard(entry.structuredHostOperationId, entry.cwd, realExec) },
    capability,
    tempOwner ?? (() => ({ pipelineId: null, launchId: sessionKeyId(entry.key), retainUntilClose: false })),
  );
  /* No owner means no account answered for this transcript, so there is no
     home to read a server definition out of and none is invented here. */
  const launchPaths = owner ? claudeHostLaunchPaths(owner) : null;
  let memoryDelivery: MemoryDeliveryReceipt | undefined;
  return {
    cwd: entry.cwd,
    claudeConfigDir: launchPaths?.claudeConfigDir,
    claudeProjectsDir: owner?.transcriptRoot,
    providerAccount: Boolean(owner?.claudeProvider),
    spawnPolicyBaseSettingsPath: launchPaths?.spawnPolicyBaseSettingsPath ?? null,
    allowSubagents: entry.launchProfile?.allowSubagents ?? false,
    operatorDecisionForms: operatorDecisionFormsRequired(agentRole, entry.artifactPath),
    startContext: entry.launchProfile?.startContext,
    cleanMemory: entry.launchProfile?.cleanMemory === true,
    appendSystemPrompt: await learnedRulesForLaunchProfile(entry.launchProfile, identity ? { engine: "claude", ...identity, cwd: entry.cwd, home: owner?.home, env: access.env, claudeSettingsPath: launchPaths?.spawnPolicyBaseSettingsPath, providerAccount: Boolean(owner?.claudeProvider) } : undefined, receipt => { memoryDelivery = receipt; }),
    memoryDelivery,
    mcpServers: entry.launchProfile?.mcpServers ?? ["viewer"],
    mcpStatePath: launchPaths?.mcpStatePath,
    ...(entry.launchProfile?.ownerRelayHandoffOnly ? { ownerRelayHandoffOnly: true } : {}),
    readOnly: launchProfileEngineReadOnly(entry.launchProfile),
    restricted: entry.launchProfile?.sandbox === "restricted",
    env: access.env,
    ...access.host,
    model: owner?.claudeProvider
      ? entry.launchProfile?.model === "haiku" && owner.claudeProvider.smallFastModel
        ? owner.claudeProvider.smallFastModel
        : owner.claudeProvider.model
      : entry.launchProfile?.model ?? undefined,
    effort: entry.launchProfile?.effort ?? undefined,
    permissionMode: effectiveClaudePermissionMode({ ...entry.launchProfile, permissionMode: entry.launchProfile?.permissionMode
      ?? (entry.launchProfile?.readOnly ? "plan" : await readClaudePermissionMode(entry.artifactPath)) }),
  };
}

/** Prepare one addressed recipient beside the bulk pass. Every read uses the
 * keyed registry view and the existing cut/seat recognizers; no bulk promise or
 * host publication tail belongs to this attempt. The queue coalesces by its
 * original operation and owns retries. */
export function prepareStructuredStartupRecipient(
  registry: AgentRegistry,
  conversationId: ViewerConversationId,
  dependencies: StructuredStartupDependencies = startupPasses.get(registry)?.recipientDependencies ?? {},
  operationId = "operator",
): Promise<RecipientStartupAuthority> {
  const conversation = registry.conversation(conversationId);
  const generation = conversation?.generations.at(-1);
  const key = JSON.stringify([conversation?.id,generation?.id,operationId]);
  const state = startupPassState(registry);
  const recipients = state.recipients ??= new Map();
  const existing = recipients.get(key);
  const verify = (authority: RecipientStartupAuthority) => {
    dependencies.signal?.throwIfAborted(); dependencies.assertActive?.(); authority.admissionGuard(); return authority;
  };
  if (existing) return existing.then(verify);
  if (recipients.size >= 256) return import("./structuredRecovery").then(({StructuredRecoveryHeldForUpdateError}) => {
    throw new StructuredRecoveryHeldForUpdateError("recipient startup preparations are at capacity");
  });
  const release = () => { if (recipients.get(key) === pending) recipients.delete(key); };
  const pending = prepareStructuredStartupRecipientOnce(registry,conversationId,dependencies,release,operationId);
  recipients.set(key,pending);
  return pending.then(verify,error => {
    // An abandoned read keeps its slot until the underlying I/O ends. Retry
    // wakes cannot accumulate more copies of a reader that ignores cancellation.
    if (!(error as { recipientReadPending?: boolean })?.recipientReadPending) release();
    throw error;
  });
}

async function prepareStructuredStartupRecipientOnce(
  registry: AgentRegistry,
  conversationId: ViewerConversationId,
  dependencies: StructuredStartupDependencies,
  onReadSettled: () => void,
  operationId: string,
): Promise<RecipientStartupAuthority> {
  let attempt = startupPassState(registry).recipientAttempt;
  const deadline = performance.now() + STRUCTURED_DELIVERY_TIMING.passBudgetMs;
  const { StructuredRecoveryHeldForUpdateError } = await import("./structuredRecovery");
  dependencies.signal?.throwIfAborted();
  dependencies.assertActive?.();
  const refuse = (reason: string): never => { throw new StructuredRecoveryHeldForUpdateError(reason); };
  const cutoff = new AbortController();
  const signal = dependencies.signal ? AbortSignal.any([dependencies.signal,cutoff.signal]) : cutoff.signal;
  const conversation = registry.conversation(conversationId);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation || conversation.supersededBy) refuse("recipient startup identity is unavailable");
  const generationIdentity = JSON.stringify(generation);
  const key = { engine: conversation!.engine, sessionId: generation!.id };
  const hostKey = sessionKeyId(key);
  const snapshot = startupHostSnapshot(registry, key, true);
  const entry = snapshot.entries[hostKey];
  if (!entry) refuse("recipient startup host evidence is unavailable");
  const fingerprint = (row: AgentRegistryEntry | undefined) => JSON.stringify([row?.claimOwner, row?.claimEpoch,
    row?.structuredHost?.writerClaimEpoch, row?.structuredHost?.endpoint, row?.structuredHost?.process, row?.pendingAction,
    row?.host, row?.artifactPath, row?.accountId, row?.structuredHost?.kind, row?.structuredTerminationSurvivors]);
  let initialOwner = fingerprint(entry);
  const seats = dependencies.orchestratorSeats ?? activeOrchestratorSeats;
  const relevantSeats = () => seats().filter(seat => seat.conversationId?.startsWith("conversation_")
    && registry.canonicalConversationId(seat.conversationId as ViewerConversationId) === conversation!.id);
  const seatIdentity = () => JSON.stringify(relevantSeats().map(seat => [seat.project,seat.conversationId,seat.seatEpoch,seat.state]));
  const capturedSeats = seatIdentity();
  const selection = pipelineStartupMemberships(registry, entry);
  const pipelineSelection = recipientPipelineSelection(selection);
  const evidenceVersion = recipientPipelineEvidenceRevision(statePath("state.sqlite"), pipelineSelection);
  if (!evidenceVersion) refuse("recipient pipeline ownership index is unavailable or incomplete");
  const membershipIdentity = startupMembershipIdentity(selection);
  const interruptionDirectory = interruptionObligationDirectory(registry.filename);
  const holdInterruptionFailure = (cause: unknown): never => {
    let message = "recipient interruption evidence is unavailable or incomplete";
    if (cause instanceof RecipientInterruptionEvidenceError) {
      message = cause.message;
      // Delivery holds retry independently. Emit each redacted reason once.
      const reported = startupPassState(registry).reportedInterruptionRefusals ??= new Set();
      if (!reported.has(cause.category)) {
        reported.add(cause.category);
        console.error(`[structured hosts] ${message}`);
      }
    }
    throw new StructuredRecoveryHeldForUpdateError(message, { cause });
  };
  const interruptionEvidence = () => {
    try { return recipientInterruptionEvidence(interruptionDirectory, selection.selectedIds); }
    catch (cause) { return holdInterruptionFailure(cause); }
  };
  let interruptionRevision = interruptionEvidence().revision;
  let stamp: RestartCutStamp | undefined;
  let prepared = false;
  let renewed: RecipientStartupAuthority | undefined;
  const check = (owner = true) => {
    signal.throwIfAborted(); dependencies.assertActive?.();
    if (renewed) return renewed.admissionGuard();
    if (!prepared && performance.now() >= deadline) refuse("recipient startup preparation deadline exceeded");
    const current = registry.conversation(conversation!.id);
    if (interruptionEvidence().revision !== interruptionRevision) refuse("recipient interruption authority changed during preparation");
    if (!evidenceVersion || recipientPipelineEvidenceRevision(statePath("state.sqlite"), pipelineSelection) !== evidenceVersion
      || JSON.stringify(current?.generations.at(-1)) !== generationIdentity || current?.supersededBy
      || registry.canonicalConversationId(conversationId) !== conversation!.id
      || (owner && fingerprint(startupHostSnapshot(registry,key,true).entries[hostKey]) !== initialOwner)
      || (stamp && currentRestartCutStampFiles(stamp) !== stamp.files)
      || seatIdentity() !== capturedSeats
      || startupMembershipIdentity(pipelineStartupMemberships(registry,entry)) !== membershipIdentity) {
      refuse("recipient startup authority changed during preparation");
    }
  };
  if (dependencies.interruptions) refuse("recipient interruption evidence requires the indexed store");
  const allInterruptions = recipientInterruptionObligationStore(interruptionDirectory, selection.selectedIds);
  const obligations = () => interruptionEvidence().records.filter(item => item.hostKey === hostKey);
  let rejectWait: ((error: unknown) => void) | undefined;
  const stopped = new Promise<never>((_resolve,reject) => { rejectWait=reject; });
  const onAbort = () => rejectWait?.(Object.assign(new StructuredRecoveryHeldForUpdateError(
    signal.reason instanceof Error ? signal.reason.message : "recipient startup preparation cancelled"), { recipientReadPending: true }));
  signal.addEventListener("abort",onAbort,{once:true});
  const timer = setTimeout(() => cutoff.abort(new StructuredRecoveryHeldForUpdateError("recipient startup preparation deadline exceeded")),
    Math.max(0,deadline-performance.now()));
  timer.unref?.();
  const work = withViewerOperation("runtime.startup-row", () => startupReadBudget.run({ signal, assertActive: check, deadline }, () =>
    withStartupRowScope(registry,new Set([hostKey]),async () => {
      check();
      const undecidedSeats = new Set<string>();
      const recoveries = await orchestratorRestartRecoveryTargets(registry,relevantSeats(),snapshot,dependencies.liveness,seats,
        key => undecidedSeats.add(key));
      check();
      if (undecidedSeats.has(hostKey)) refuse("recipient startup seat evidence is undecided");
      const currentSnapshot = startupHostSnapshot(registry,key,true);
      if (recoveries.some(target => !orchestratorRestartRecoveryCaptureIsCurrent(registry,target,seats(),currentSnapshot))) {
        refuse("recipient startup seat evidence changed during preparation");
      }
      try { recordOrchestratorRestartObligations(allInterruptions,recoveries); }
      catch (cause) { return holdInterruptionFailure(cause); }
      settleSubmittedInterruptionObligations(registry,allInterruptions,obligations().filter(interruptionObligationUnresolved));
      interruptionRevision = interruptionEvidence().revision;
      const recognition = await restartCutTargets(registry,relevantSeats(),obligations(),new Set([hostKey]),
        dependencies.readHostTurnRecord ?? readHostTurnRecord,currentSnapshot);
      check();
      stamp = recognition.stamps.get(hostKey);
      if (stamp && currentRestartCutStamp(stamp,entry!) !== stamp.value) refuse("recipient restart cut evidence changed");
      const cutState = startupPasses.get(registry)!;
      const cutKeys = cutState.cutHostKeys ??= new Set<string>();
      try { recordRestartCuts(allInterruptions,recognition.cuts,cutKeys); }
      catch (cause) { return holdInterruptionFailure(cause); }
      const unwithdrawn = withdrawRestartCutProposals(allInterruptions,recognition.disproved,cutKeys,"the turn's own evidence shows it ended by itself");
      interruptionRevision = interruptionEvidence().revision;
      if (recognition.undecided.has(hostKey) || unwithdrawn.has(hostKey)) {
        holdRestartCutRow(hostKey); refuse("recipient restart cut evidence is undecided");
      }
      if (recognition.stamps.has(hostKey)) releaseRestartCutRow(hostKey);
      const evidence = await withPipelineStartupAdmission(async available => {
        check();
        if (!available) refuse("recipient pipeline authority is unavailable");
        return await dependencies.pipelineEvidence?.(registry,entry) ?? pipelineStartupEvidence(registry,true,entry,undefined,true);
      },"preparing addressed startup recipient",dependencies.observeLeaseHold,true,
      { signal, waitMs: Math.max(0,deadline-performance.now()),
        recipient: pipelineSelection });
      check();
      if (evidence.changed || evidence.deferred.has(conversation!.id)) refuse("recipient pipeline authority is unavailable or held");
    })));
  void work.finally(onReadSettled).catch(() => {});
  try { await Promise.race([stopped,work]); }
  finally { clearTimeout(timer); signal.removeEventListener("abort",onAbort); }
  check();
  prepared = true;
  return { refreshForRetry: async ({ force = false } = {}) => {
    const next = startupPassState(registry).recipientAttempt;
    // A census that never converges never starts a new attempt; the caller
    // bounds how often it forces a fresh proof for the same recipient.
    if (next === attempt && !force) return;
    const registration = structuredDeliveryRegistration(registry, key);
    const sameRecipient = () => {
      signal.throwIfAborted(); dependencies.assertActive?.();
      const current = registry.conversation(conversationId);
      const owner = registry.hostEntry(key);
      return registration?.custody && structuredDeliveryRegistration(registry, key)?.host === registration.host
        && matchesStructuredHostCustody(registration.custody, owner) && fingerprint(owner ?? undefined) === initialOwner
        && current?.id === conversation!.id && !current.supersededBy
        && JSON.stringify(current.generations.at(-1)) === generationIdentity && seatIdentity() === capturedSeats;
    };
    if (!sameRecipient()) return;
    const fresh = await prepareStructuredStartupRecipient(registry, conversationId, dependencies, operationId);
    if (startupPassState(registry).recipientAttempt !== next || !sameRecipient()) return;
    fresh.admissionGuard();
    // Replace only the addressed proof. Recovery's reservation, writer and
    // operation guards still wrap this same callback at the final send.
    renewed = fresh;
    attempt = next;
  }, authorityGuard: () => check(false), acceptSuccessorClaim: advanced => {
    if (sessionKeyId(advanced) !== hostKey) refuse("recipient recovery changed its generation");
    check(false);
    // Recovery has synchronously verified the successor's claim. Its attach
    // and subsequent turns may now update these predecessor files; the
    // recovery guard retains the exact successor owner, writer and reservation.
    stamp = undefined;
  }, admissionGuard: advanced => {
    if (advanced) {
      if (sessionKeyId(advanced) !== hostKey) refuse("recipient recovery changed its generation");
      initialOwner = fingerprint(startupHostSnapshot(registry,key,true).entries[hostKey]);
    }
    check();
  } };
}

/** What a pass checkpoint holds: each read it kept, by identity. A read
    replaced by a newer one is a new identity. A resumed membership census
    keeps its object and advances its cursor in place, so its progress is a
    read of its own. */
function startupCheckpointReads(checkpoint: StartupPassCheckpoint): Set<unknown> {
  const reads = new Set<unknown>();
  for (const value of checkpoint.restartCuts.values()) reads.add(value);
  for (const value of checkpoint.transcripts.values()) reads.add(value);
  for (const runtime of [checkpoint.runtime, checkpoint.continuationSessions]) {
    if (!runtime) continue;
    for (const value of runtime.sessions.values()) reads.add(value);
    if (runtime.operations) {
      const { generation, effectsVersion, after } = runtime.operations;
      reads.add(JSON.stringify(["operations", generation, effectsVersion, after]));
    }
    if (runtime.effects) reads.add(`effects:${runtime.effects.version ?? ""}:${runtime.effects.afterEventSeq}:${runtime.effects.complete}`);
  }
  if (checkpoint.finalization) reads.add(checkpoint.finalization.phase);
  const census = checkpoint.census;
  if (census) {
    reads.add(census);
    reads.add(`census:${census.completed}:${census.total ?? ""}:${census.value ? "done" : "open"}`);
  }
  return reads;
}

function startupCheckpointAdvanced(before: ReadonlySet<unknown>, checkpoint: StartupPassCheckpoint): boolean {
  for (const read of startupCheckpointReads(checkpoint)) if (!before.has(read)) return true;
  return false;
}

/** Next instrumentation starts adoption in the background for the active Viewer release. */
export async function adoptStructuredHostsAtStartup(
  dependencies: StructuredStartupDependencies = {},
): Promise<AdoptedStructuredHost[]> {
  return startStructuredHostPass(dependencies);
}

function startStructuredHostPass(
  dependencies: StructuredStartupDependencies,
  resumeDeferred: ReadonlySet<string> | null = null,
  /** The re-probe of rows held for their restart cut evidence reached its
      cap: pending work may adopt them. */
  admitHeldPendingWork = false,
  rowRetry = false,
  deferred?: DeferredStructuredStartup,
): Promise<AdoptedStructuredHost[]> {
  dependencies.assertActive?.();
  const registry = dependencies.registry ?? agentRegistry();
  const state = startupPassState(registry);
  const fullStartup = resumeDeferred === null;
  if (state.pending) {
    if (deferred || rowRetry || (fullStartup && state.pendingScope === "rows")) {
      return state.pending.catch(() => {}).then(() => deferred && deferredStartup !== deferred
        ? state.ready ?? [] : startStructuredHostPass(dependencies, resumeDeferred, admitHeldPendingWork, rowRetry, deferred));
    }
    return state.pending;
  }
  const current = state;
  current.pendingScope = fullStartup ? "full" : "rows";
  if (fullStartup) current.recipientAttempt = {};
  current.recipientDependencies = dependencies;
  // Install before the generation read, which can itself await a host on Windows.
  current.pending = Promise.resolve().then(async () => {
    const budget = { signal: dependencies.signal, assertActive: dependencies.assertActive, deadline: performance.now() + STRUCTURED_STARTUP_PASS_DEADLINE_MS };
    const client = dependencies.client === undefined ? runtimeHostClient() : dependencies.client;
    const generation = await client?.startupGeneration?.() ?? null;
    assertStartupBudget(budget, "structured startup pass deadline exceeded");
    const replaced = Boolean(current.ready && generation && current.generation && generation !== current.generation);
    if (replaced || (current.checkpoint && current.checkpoint.generation !== generation)) current.restartCutObservations?.clear();
    if (current.ready && !resumeDeferred && !replaced) return current.ready;
    if (deferredStartup && (fullStartup || deferredStartup.checkpoint?.generation !== generation)) {
      deferredStartup.checkpoint = undefined;
    }
    const isolatedRowRetry = rowRetry && !replaced;
    // A held launch fences global spawn recovery. Other deferred hosts can
    // use the same targeted publication and registry views as row retries.
    const scoped = isolatedRowRetry || (!!deferred && !deferred.fencedReceipts && !replaced
      && hasStructuredDeliveryController(registry));
    const scope = scoped ? resumeDeferred : null;
    const owner = deferred ?? current;
    const checkpoint: StartupPassCheckpoint | undefined = rowRetry ? undefined
      : owner.checkpoint?.generation === generation && owner.checkpoint.signal === dependencies.signal
        ? owner.checkpoint
        : owner.checkpoint = { generation, signal: dependencies.signal, restartCuts: new Map(), transcripts: new Map() };
    startupDiagnostic("error", isolatedRowRetry ? "[structured hosts] row retry admitted" : "[structured hosts] startup pass admitted", {
      trigger: replaced ? "runtime-host-replaced" : resumeDeferred ? "deferred-evidence-changed" : "startup-retry",
      completed: Boolean(current.ready), generationChanged: replaced,
    });
    // Publish launch admission before the registry census and transcript I/O.
    // Existing queued work stays fenced until startup evidence admits recovery.
    const finish = checkpoint?.finalization;
    const sameController = finish && client && (generation !== null || finish.client === client)
      && hasStructuredDeliveryController(registry) && requireStructuredDeliveryControllerPublication() === finish.controller;
    if (client && !sameController && (replaced || !hasStructuredDeliveryController(registry))) {
      if (fullStartup) markStructuredHostStartupProgress({ phase: "binding structured delivery controller", completedHosts: 0, totalHosts: null });
      assertDarwinStructuredRuntime();
      dependencies.signal?.throwIfAborted();
      dependencies.assertActive?.();
      await withViewerOperation("runtime.startup-bind", () =>
        bindStructuredDeliveryQueue([], { registry, client, deferStartupWork: true }));
      assertStartupBudget(budget, "structured startup pass deadline exceeded");
    }
    const readBefore = checkpoint ? startupCheckpointReads(checkpoint) : null;
    const hosts = await startupReadBudget.run(budget, () => withViewerOperation(scoped ? "runtime.startup-row" : "runtime.startup", async () => {
      if (finish && sameController && finish.current()) {
        return withStartupRowScope(registry, scope, () => withStartupWork(finish.work, finish.resume));
      }
      if (checkpoint) checkpoint.finalization = undefined;
      const retained = replaced ? new Set(current.ready!.map(item => sessionKeyId(item.key))) : null;
      const work: StartupWorkKeys = new Set(resumeDeferred ?? []);
      return withStartupRowScope(registry, scope, () => withStartupWork(work, () =>
        adoptStructuredHostsPass({ ...dependencies, registry, client }, resumeDeferred, admitHeldPendingWork, isolatedRowRetry, dependencies, checkpoint, work, retained, scoped)));
    })).catch((error: unknown) => {
      /* A pass that ran out of budget keeps what it read in the checkpoint.
         When this attempt added to it, the next attempt continues from there
         at the first retry delay, since the pass is making headway. */
      const rpcDeadline = isRuntimeHostTransportFailure(error)
        && (error as Error).message === "runtime host request timed out"
        && performance.now() >= budget.deadline && !budget.signal?.aborted;
      const deadline = rpcDeadline
        ? Object.assign(new StructuredStartupDeadlineError("structured startup pass deadline exceeded"), { cause: error })
        : error;
      if (checkpoint && !(deadline instanceof StructuredStartupDeadlineError) && !(deadline instanceof StartupMembershipChangedError)) {
        checkpoint.finalization = undefined;
        if (deferred) deferred.checkpoint = undefined;
      }
      if (deadline instanceof StructuredStartupDeadlineError && checkpoint && readBefore
        && owner.checkpoint === checkpoint && startupCheckpointAdvanced(readBefore, checkpoint)) {
        throw Object.assign(deadline, { resumable: true });
      }
      throw error;
    });
    if (owner.checkpoint === checkpoint) owner.checkpoint = undefined;
    current.generation = generation;
    // A scoped retry can finish while the first full startup is backed off.
    // Full startup owns the readiness result and the global checkpoints.
    if (fullStartup || current.ready) current.ready = unreleasedStartupHosts(hosts);
    return hosts;
  }).finally(() => {
    current.pending = undefined;
    current.pendingScope = undefined;
    current.recipientDependencies = undefined;
    if (dependencies.signal?.aborted) (deferred ?? current).checkpoint = undefined;
  });
  return current.pending;
}

/** A retry outlives the pass that scheduled it. Its callable must be created
 * outside that pass's lexical scope: otherwise it keeps the registry snapshots,
 * membership projections and all other captured pass locals alive. A class
 * constructor also preserves this boundary in the production minified bundle. */
class StartupRowRetryJob {
  private readonly key: string;
  private readonly entry: Pick<AgentRegistryEntry, "key" | "cwd">;
  constructor(
    private readonly registry: AgentRegistry,
    entry: AgentRegistryEntry,
    private readonly lifetime: Pick<StructuredStartupDependencies, "signal" | "assertActive">,
    private readonly retryDependencies: StructuredStartupDependencies,
    private readonly schedule: NonNullable<StructuredStartupDependencies["schedule"]>,
  ) {
    this.key = sessionKeyId(entry.key);
    this.entry = { key: { ...entry.key }, cwd: entry.cwd };
  }

  private assertActive(deadline: number): void {
    this.lifetime.signal?.throwIfAborted();
    this.lifetime.assertActive?.();
    if (performance.now() >= deadline) throw new StructuredStartupDeadlineError("structured startup pass deadline exceeded", this.key);
  }

  readonly run = async (): Promise<void> => {
    const rowRetries = startupRowRetries(this.registry);
    const deadline = performance.now() + STRUCTURED_STARTUP_PASS_DEADLINE_MS;
    const retryActive = () => this.assertActive(deadline);
    const releaseActive = () => this.assertActive(Number.POSITIVE_INFINITY);
    try { releaseActive(); } catch { return; }
    try {
      const current = startupHostSnapshot(this.registry, this.entry.key).entries[this.key];
      if (!current?.structuredHost || rowRetries.get(this.key)?.resolved) {
        await startupRowNotice(this.entry, null, retryActive);
        await rowRetries.clear(this.key, retryActive);
        return;
      }
      await startStructuredHostPass(this.retryDependencies, new Set([this.key]), false, true);
    } catch (error) {
      try {
        releaseActive();
        if (error instanceof InterruptionJournalBusyError) {
          console.error("[structured hosts] row retry deferred", { category: "registry-contention", message: error.message });
          rowRetries.schedule(this.key, this.schedule, this.run);
          return;
        }
        const failed = await rowRetries.failed(this.key, startupRowReason(error), Date.now(), releaseActive);
        if (failed.quarantined && !failed.resolved && failed.noticePending !== false) {
          try {
            await startupRowNotice(this.entry, failed, retryActive,
              orphanedHostNoticeContext(startupHostSnapshot(this.registry, this.entry.key), this.key));
            await rowRetries.notified(failed, releaseActive);
          } catch { console.error("[structured hosts] quarantine card publication deferred", { key: this.key }); }
        }
      } catch { console.error("[structured hosts] row retry could not be recorded", { key: this.key }); }
      try { releaseActive(); } catch { return; }
      rowRetries.schedule(this.key, this.schedule, this.run);
    }
  };
}

async function adoptStructuredHostsPass(
  dependencies: StructuredStartupDependencies,
  resumeDeferred: ReadonlySet<string> | null = null,
  admitHeldPendingWork = false,
  rowRetry = false,
  retryDependencies = dependencies,
  checkpoint: StartupPassCheckpoint | undefined,
  work: StartupWorkKeys,
  retainedFromPreviousGeneration: ReadonlySet<string> | null,
  scoped: boolean,
): Promise<AdoptedStructuredHost[]> {
  // A resumed phase runs under the new attempt's budget. Work already in
  // flight retains its original async context and cannot borrow that time.
  const initialBudget = startupReadBudget.getStore() ?? {
    signal: dependencies.signal, assertActive: dependencies.assertActive,
    deadline: performance.now() + STRUCTURED_STARTUP_PASS_DEADLINE_MS,
  };
  const passDeadline = () => startupReadBudget.getStore()?.deadline ?? initialBudget.deadline!;
  const assertActive = (hostKey?: string) => assertStartupBudget(
    startupReadBudget.getStore() ?? initialBudget, "structured startup pass deadline exceeded", hostKey,
  );
  let authorityUnavailable = false;
  const admitState = <T>(admit: (available: boolean) => Promise<T>, phase = "startup evidence") => {
    assertActive();
    const checked = (available: boolean, refusal?: unknown) => {
      assertActive();
      if (!available && !authorityUnavailable) {
        authorityUnavailable = true;
        reportPipelineStartupRefusal(refusal);
      }
      return admit(available);
    };
    // A refused deadline belongs to the pass, rather than to every host row.
    // Preserve all pipeline members until the deferred-evidence probe recovers.
    return authorityUnavailable ? checked(false) : withPipelineStartupAdmission(
      checked, phase, dependencies.observeLeaseHold, true,
      { signal: dependencies.signal, waitMs: Math.max(0, passDeadline() - performance.now()) });
  };
  assertActive();
  assertDarwinStructuredRuntime();
  const registry = dependencies.registry ?? agentRegistry();
  const client = dependencies.client === undefined ? runtimeHostClient() : dependencies.client;
  const interruptionDirectory = interruptionObligationDirectory(registry.filename);
  const journalAdmission = { signal: dependencies.signal, get deadline() { return passDeadline(); } };
  const reportCensusPhase = (phase: StructuredHostStartupPhase) => {
    if (!resumeDeferred) markStructuredHostStartupProgress({ phase, completedHosts: 0, totalHosts: null });
  };
  reportCensusPhase("reading structured startup registry");
  const rowRetries = startupRowRetries(registry);
  if (!scoped && !dependencies.interruptions) {
    try { await initializeRecipientInterruptionIndex(interruptionDirectory, { ...journalAdmission, assertActive, recoverDamaged: true }); }
    catch (error) {
      if (error instanceof FileTransactionBusyError) throw new InterruptionJournalBusyError();
      console.error("[structured hosts] recipient interruption index is unavailable", error);
    }
    assertActive();
  }
  const initialSnapshot = await preparedStartupSnapshot(registry);
  const orchestratorSeats = dependencies.orchestratorSeats ?? activeOrchestratorSeats;
  /* Capture hosted seat ownership before any awaited startup work can refresh
     a terminal transcript or reconcile away the predecessor host wrapper. */
  // A predecessor can still hold the interruption journal at appointment.
  // Let the startup retry handle contention so the serving loop stays available.
  const scopeRows = (rows: InterruptionObligation[]) => scoped
    ? rows.filter(item => startupHostInScope(registry, item.hostKey)) : rows;
  const scopedStore = (store: InterruptionObligationStore): InterruptionObligationStore => !scoped && !dependencies.deploymentHandoff ? store : new Proxy(store, {
    get(target, property) {
      if (property === "list") return () => scopeRows(target.list());
      if (property === "record" && dependencies.deploymentHandoff) return (...args: Parameters<typeof store.record>) => {
        const result = target.record(...args);
        dependencies.deploymentHandoff!.onCut(result.obligation);
        return result;
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const interruptions = scopedStore(dependencies.interruptions
    ?? interruptionObligationStore(interruptionDirectory, { tryAdmission: true }));
  const readInterruptions = async () => {
    assertActive();
    const rows = dependencies.interruptions ? dependencies.interruptions.list()
      : await readInterruptionObligations(interruptionDirectory, journalAdmission);
    assertActive();
    return scopeRows(rows);
  };
  const admitInterruptions: StartupInterruptionAdmission = async operation => {
    assertActive();
    if (dependencies.interruptions) return operation(interruptions);
    return withInterruptionObligationAdmission(interruptionDirectory, store => {
      assertActive();
      return operation(scopedStore(store));
    }, journalAdmission);
  };
  const settleInterruptions = async (include: (row: InterruptionObligation) => boolean = interruptionObligationUnresolved) => {
    const rows = (await readInterruptions()).filter(include);
    if (!rows.some(row => row.state === "submitted")) return rows;
    return admitInterruptions(store => settleSubmittedInterruptionObligations(registry, store, store.list().filter(include)));
  };
  const addConversationWork = (snapshot: RegistryFile, id: string) => {
    const conversation = snapshot.conversations[resolveConversationAlias(snapshot, id as ViewerConversationId)];
    const generation = conversation?.generations.at(-1);
    if (conversation && generation) work.add(sessionKeyId({ engine: conversation.engine, sessionId: generation.id }));
  };
  for (const obligation of await readInterruptions()) {
    dependencies.deploymentHandoff?.onCut(obligation);
    if (interruptionObligationUnresolved(obligation)) work.add(obligation.hostKey);
  }
  for (const seat of orchestratorSeats()) {
    if (seat.conversationId) addConversationWork(initialSnapshot, seat.conversationId);
  }
  for (const [, delivery] of hotRegistryRows(initialSnapshot, "heldDeliveries")) {
    if (delivery.state === "held" || delivery.state === "assigned" || delivery.state === "delivery-uncertain") {
      addConversationWork(initialSnapshot, delivery.conversationId);
    }
  }
  for (const key of await rowRetries.discover()) work.add(key);
  for (const key of orphanedHostAlarmKeys(registry)) work.add(key);
  const inSelection = (key: string) => (!resumeDeferred || resumeDeferred.has(key)) && !retainedFromPreviousGeneration?.has(key);
  if (retainedFromPreviousGeneration) {
    resumeDeferred = new Set([...startupStructuredHostKeys(initialSnapshot)].filter(inSelection));
  }
  const retryEntries = (await startupStructuredHostEntries(initialSnapshot, assertActive)).filter(entry => inSelection(sessionKeyId(entry.key)));
  assertActive();
  const delayedRows = new Set(retryEntries.filter(entry => {
    const key = sessionKeyId(entry.key);
    return !codexBootAdoptionRetired(entry) && (rowRetries.get(key)?.resolved || !rowRetries.due(key));
  }).map(entry => sessionKeyId(entry.key)));
  const failures = new Map<string, StartupRowReason>();
  const onFailure = (entry: AgentRegistryEntry, error: unknown) => failures.set(sessionKeyId(entry.key), startupRowReason(error));
  const capturedOrchestratorRecoveries = await orchestratorRestartRecoveryTargets(
    registry,
    orchestratorSeats().filter(seat => !scoped || Boolean(seat.conversationId && initialSnapshot.conversations[seat.conversationId])),
    initialSnapshot,
    dependencies.liveness ?? {},
    orchestratorSeats,
  );
  /* Revalidate every capture after the final awaited transcript read and
     immediately before the durable writes. No later seat's I/O may leave an
     earlier seat's stale claim recorded as owed. */
  const recoveryBoundarySnapshot = capturedOrchestratorRecoveries.length || startupPasses.get(registry)?.recoveries?.length
    ? await preparedStartupSnapshot(registry) : initialSnapshot;
  const recoveryBoundarySeats = orchestratorSeats();
  let orchestratorRecoveries = mergeOrchestratorRestartRecoveries(
    startupPasses.get(registry)?.recoveries ?? [],
    capturedOrchestratorRecoveries,
  ).filter((target) => !startupHostInScope(registry, target.hostKey) || orchestratorRestartRecoveryCaptureIsCurrent(
    registry, target, recoveryBoundarySeats, recoveryBoundarySnapshot,
  ));
  if (orchestratorRecoveries.some(target => startupHostInScope(registry, target.hostKey))) {
    orchestratorRecoveries = await admitInterruptions(store => {
      const seats = orchestratorSeats();
      const current = orchestratorRecoveries.filter(target => !startupHostInScope(registry, target.hostKey)
        || orchestratorRestartRecoveryCaptureIsCurrent(registry, target, seats, registry.livenessConversationSnapshot(target.conversationId)));
      recordOrchestratorRestartObligations(store, current.filter(target => startupHostInScope(registry, target.hostKey)));
      return current;
    });
  }
  const orchestratorRecoveriesByHostKey = orchestratorRestartRecoveriesByHostKey(orchestratorRecoveries);
  for (const key of orchestratorRecoveriesByHostKey.keys()) work.add(key);
  /* Every pass asks the rows in its scope before it adopts, demotes or nudges
     any of them; a decision belongs to the pass that made it. A continuation
     that already arrived covers nothing any more: settle it first, so a turn
     the agent resumed and the restart cut again is seen. */
  await settleInterruptions();
  reportCensusPhase("recognizing interrupted hosts");
  const checkout = await checkoutMergersForStartup(registry, readInterruptions, admitInterruptions, resumeDeferred, client);
  assertActive();
  const checkoutKeys = new Set([...checkout.captured.keys(), ...checkout.waiting]);
  for (const key of checkoutKeys) {
    work.add(key);
    if (retainedFromPreviousGeneration && !retainedFromPreviousGeneration.has(key)) (resumeDeferred as Set<string>).add(key);
  }
  const recognition = await restartCutTargets(
    registry,
    orchestratorSeats(),
    await readInterruptions(),
    resumeDeferred,
    dependencies.readHostTurnRecord ?? readHostTurnRecord,
    recoveryBoundarySnapshot,
    checkpoint?.restartCuts,
    checkpoint && !resumeDeferred ? (completedHosts => markStructuredHostStartupProgress({
      phase: "recognizing interrupted hosts", completedHosts, totalHosts: null,
    })) : undefined,
    checkoutKeys,
  );
  assertActive();
  const passState = startupPasses.get(registry);
  const cutHostKeys = passState ? passState.cutHostKeys ??= new Set<string>() : new Set<string>();
  /* A cut is a proposal until its row is taken: one the turn's own evidence
     has since disproved is withdrawn before anything answers it. */
  const unwithdrawn = recognition.cuts.length || recognition.disproved.length ? await admitInterruptions(store => {
    const moved = new Set<string>();
    const current = ({ hostKey, conversationId }: { hostKey: string; conversationId: ViewerConversationId }) => {
      const stamp = recognition.stamps.get(hostKey);
      const entry = registry.livenessConversationSnapshot(conversationId).entries[hostKey];
      if (entry && (!stamp || currentRestartCutStamp(stamp, entry) === stamp.value)) return true;
      moved.add(hostKey);
      return false;
    };
    const liveProposals = new Map(store.list().map(row => [row.id, row]));
    const disproved = recognition.disproved.filter(row => {
      const live = liveProposals.get(row.id);
      if (!live || !current(row)) return false;
      if (JSON.stringify(live) === JSON.stringify(row)) return true;
      moved.add(row.hostKey);
      return false;
    });
    recordRestartCuts(store, recognition.cuts.filter(current), cutHostKeys);
    return new Set([...withdrawRestartCutProposals(store, disproved, cutHostKeys,
      "the turn's own evidence shows it ended by itself"), ...moved]);
  }) : new Set<string>();
  /* Rows whose evidence is undecided, or moved after it was decided, or whose
     disproved proposal is still on file: left exactly as they were, and asked
     again by the deferral re-probe. */
  const heldHostKeys = new Set([...recognition.undecided, ...unwithdrawn]);
  for (const key of [...recognition.stamps.keys(), ...recognition.continuing, ...recognition.cuts.map((cut) => cut.hostKey)]) {
    if (!heldHostKeys.has(key)) releaseRestartCutRow(key);
  }
  /* A queued message's on-demand recovery waits for these rows as well, until
     the re-probe decides them or reaches its cap. */
  for (const key of heldHostKeys) holdRestartCutRow(key, { admitPendingWork: admitHeldPendingWork });
  const stamps = recognition.stamps;
  const nameUnresolvedRow = (key: string) => {
    const entry = recoveryBoundarySnapshot.entries[key];
    const conversation = registryConversationsForEntryKey(recoveryBoundarySnapshot, key).find(row =>
      !row.supersededBy && row.generations.at(-1)?.id === entry?.key.sessionId);
    if (!dependencies.deploymentHandoff || !entry || !conversation) return;
    const conversationId = registry.canonicalConversationId(conversation.id);
    const stage = interruptionStageOf(recoveryBoundarySnapshot.memberships, conversationId);
    dependencies.deploymentHandoff.onUnresolved({
      conversationId, hostKey: key, stage, owner: stage ? "pipeline controller" : "structured startup",
      process: entry.structuredHost?.process ?? null, claimEpoch: stamps.get(key)?.claimEpoch ?? entry.claimEpoch,
      turnRef: entry.structuredHost?.activeTurnRef ?? null,
      // The census reads idle the same way: only an idle row may settle without a cut.
      watching: conversation.turn.state !== "busy" && !entry.structuredHost?.activeTurnRef,
    });
  };
  /* Every cut this restart made is on file here. What follows (memberships,
     adoption, delivery receipts, rows left for a re-probe) decides none, so the
     deployment's handoff is sealed now and only undecided rows stay open. */
  for (const key of [...heldHostKeys, ...checkout.waiting]) nameUnresolvedRow(key);
  recordRestartCutRecognition(resumeDeferred, checkout.waiting);
  if (!resumeDeferred) dependencies.deploymentHandoff?.close(true);
  const self = captureProcessIdentity(process.pid);
  const withdrawMovedProposals = (key: string, stamp: RestartCutStamp): void => {
    withdrawRestartCutProposals(
      interruptions,
      interruptions.list().filter((obligation) => restartCutProposal(obligation, { hostKey: key, claimEpoch: stamp.claimEpoch })),
      cutHostKeys,
      "its evidence moved before the row was taken",
    );
  };
  const evidenceMoved = (entry: AgentRegistryEntry): boolean => {
    const key = sessionKeyId(entry.key);
    if (heldHostKeys.has(key)) return true;
    const stamp = stamps.get(key);
    if (!stamp) return false;
    /* A row this process claimed and whose endpoint it replaced is its own
       from here on: it opened the host or retired the row. A row that reads
       dead or unhosted was retired by this pass's own cleanup or given up by
       an owner that was alive to say so, and a release records what it cuts. */
    const claimant = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
    const ownRow = Boolean(claimant && sameRecordedProcessIdentity(self, claimant) && entry.structuredHost?.endpoint !== stamp.endpoint);
    if (ownRow || entry.status === "dead" || entry.status === "unhosted") {
      /* An owner that gave the row up wrote its ledger as it did, and what it
         cut is its release's to record: a proposal read before that rests on
         files that have since moved. This pass's own cleanup moves no file. */
      if (!ownRow && currentRestartCutStampFiles(stamp) !== stamp.files) withdrawMovedProposals(key, stamp);
      stamps.delete(key);
      return false;
    }
    if (currentRestartCutStamp(stamp, entry) === stamp.value) return false;
    console.error("[structured hosts] restart cut evidence moved after it was decided; holding the row", { key });
    withdrawMovedProposals(key, stamp);
    heldHostKeys.add(key);
    holdRestartCutRow(key, { admitPendingWork: admitHeldPendingWork });
    nameUnresolvedRow(key);
    return true;
  };
  const controllerBoundEarly = client !== null;
  if (client && !hasStructuredDeliveryController(registry)) {
    await bindStructuredDeliveryQueue([], {
      registry,
      client,
      deferStartupWork: true,
    });
  }
  let membershipSelection: ReturnType<typeof pipelineStartupMemberships> | undefined;
  const membershipCheckpoint = checkpoint ?? {};
  const readEvidence = async (entry?: AgentRegistryEntry) => {
    if (dependencies.pipelineEvidence) return dependencies.pipelineEvidence(registry, entry);
    if (entry) return pipelineStartupEvidence(registry, true, entry);
    return pipelineStartupEvidence(registry, true, undefined, membershipSelection);
  };
  const readBulkEvidence = async (phase?: string) => {
    for (;;) {
      try {
        // Registry I/O and census yields precede pipeline admission. Only the
        // revision proof and current pipeline ownership belong to that lease.
        if (!dependencies.pipelineEvidence && !membershipSelection) {
          assertActive();
          reportCensusPhase("reading startup memberships");
          const value = await pipelineStartupMembershipsAsync(registry, {
            signal: dependencies.signal, assertActive: dependencies.assertActive, deadline: passDeadline(), checkpoint: membershipCheckpoint,
            onProgress: (completed, remaining) => {
              if (!resumeDeferred) markStructuredHostStartupProgress({
                phase: "reading startup memberships", completedHosts: 0, totalHosts: null, membership: { completed, remaining },
              });
            },
          }, recoveryBoundarySnapshot);
          assertActive();
          membershipSelection = value;
        }
        return await admitState(async available => available ? readEvidence()
          : pipelineStartupEvidence(registry, false, undefined, membershipSelection), phase);
      } catch (error) {
        /* A recovery or launch reserved while startup runs changes the
           selection. Read it again under the pass deadline; failing the pass
           repeated every phase before it. */
        if (!(error instanceof StartupMembershipChangedError)) throw error;
        membershipSelection = undefined;
        await yieldToRuntime();
        assertActive();
      }
    }
  };
  if (controllerBoundEarly && !scoped) {
    const recoveryEvidence = await readBulkEvidence();
    assertActive();
    for (const id of recoveryEvidence.deferred) updateStructuredStartupDeferral(registry, id, true);
    allowStructuredStartupRecovery(registry);
  }
  reportCensusPhase("refreshing transcripts");
  const lastEventByHost = new Map<string, number | null>();
  const unreadableTranscripts = await (dependencies.refreshTranscriptState && !resumeDeferred
    ? dependencies.refreshTranscriptState(registry)
    : refreshStructuredTranscriptState(registry, assertActive, lastEventByHost, resumeDeferred, recoveryBoundarySnapshot,
      checkpoint?.transcripts, (completedHosts, totalHosts) => {
        if (!resumeDeferred) markStructuredHostStartupProgress({ phase: "refreshing transcripts", completedHosts, totalHosts });
      }))
    ?? new Set<string>();
  await startupTurn();
  // Read under the existing lease, then release before any host or transcript I/O.
  // Each writer claim below re-resolves pipeline evidence in its own short hold.
  assertActive();
  let pipelineEvidence = await readBulkEvidence();
  if (controllerBoundEarly && !scoped) {
    assertActive();
    for (const id of pipelineEvidence.deferred) updateStructuredStartupDeferral(registry, id, true);
    allowStructuredStartupRecovery(registry);
  }
  {
    assertActive();
    const deferredHostKeys = new Set<string>(checkout.waiting);
    if (pipelineEvidence.deferred.size) {
      const deferralSnapshot = await preparedStartupSnapshot(registry);
      await forEachStartupBatch(pipelineEvidence.deferred, async canonicalId => {
        for (const id of conversationIdsResolvingTo(deferralSnapshot, canonicalId as ViewerConversationId)) {
          const conversation = deferralSnapshot.conversations[id];
          if (!conversation) continue;
          for (const generation of conversation.generations) deferredHostKeys.add(sessionKeyId({ engine: conversation.engine, sessionId: generation.id }));
        }
      }, assertActive);
    }
    let orchestratorHostKeys = currentOrchestratorRestartRecoveryHostKeys(
      registry,
      orchestratorRecoveries,
      orchestratorSeats(),
    );
    /* Every unresolved obligation keeps its row out of the generic Codex nudge
       and out of dead-wrapper cleanup, including one this pass discharges: a
       turn somebody else already resumed is owed nothing more by anyone. */
    const unresolvedInterruptions = await settleInterruptions();
    const interruptionHostKeys = new Set(unresolvedInterruptions.map((obligation) => obligation.hostKey));
    const interruptedHostKeys = new Set(interruptionHostKeys);
    const retainedRecoveryHostKeys = () => new Set([...orchestratorHostKeys, ...interruptedHostKeys]);
    const changedCustody = startupPassState(registry).replacedHosts ??= new Map();
    const onReplacement = (key: SessionKey) => { changedCustody.set(sessionKeyId(key), key); };
    const inPass = (key: string) => !resumeDeferred || resumeDeferred.has(key);
    const hasCurrentRegistration = (entry: AgentRegistryEntry, expected?: object): boolean => {
      const registration = structuredDeliveryRegistration(registry, entry.key);
      if (!registration) return false;
      const current = matchesStructuredHostCustody(registration.custody, entry)
        && registration.writerEpoch === entry.structuredHost?.writerClaimEpoch;
      if (!current && entry.structuredHost && entry.status !== "dead" && entry.status !== "unhosted") onReplacement(entry.key);
      return current && (!expected || registration.host === expected);
    };
    const requireReplacementAdopted = (finishing = false) => {
      if (finishing) {
        for (const { key } of structuredDeliveryRegistrations(registry)) {
          if (!inPass(sessionKeyId(key))) continue;
          const entry = registry.hostEntry(key);
          if (entry) hasCurrentRegistration(entry);
        }
      }
      for (const [key, session] of changedCustody) {
        if (!inPass(key)) continue;
        const entry = registry.hostEntry(session);
        if (entry?.structuredHost && entry.status !== "dead" && entry.status !== "unhosted" && !hasCurrentRegistration(entry)) {
          throw Object.assign(new Error("structured startup host custody changed"), { hostKey: key });
        }
      }
      if (finishing) for (const key of changedCustody.keys()) if (inPass(key)) changedCustody.delete(key);
    };
    const retained = retainAdoptedHosts(startupPasses.get(registry)?.ready ?? [], startupPasses.get(registry)?.retained ?? []);
    let nextAdoptedHosts = retained.length ? await revalidateRetainedStartupHosts(
      registry, retained, retainedRecoveryHostKeys(), orchestratorSeats, onReplacement,
    ) : [];
    rememberStructuredStartupRetry(registry, nextAdoptedHosts, orchestratorRecoveries);
    /* Off the loop (rule c); refused, it is skipped this pass and the next
       startup pass runs it. */
    const superseded = scoped ? [] : registry.deadSupersededHeldDeliveryCandidates();
    if (superseded.length > 0) {
      await registry.deliveryWrite({ label: "delivery.superseded", operationId: null },
        () => registry.drainDeadSupersededHeldDeliveryCandidates(superseded));
    }
    /* Pending work makes a terminal conversation adoption-eligible. Clear any
       provably dead wrapper before that decision so its stale writer fence
       cannot block the startup recovery path. */
    await reconcileDeadStructuredRegistryHostsOffLoop(registry, (entry) => hasCurrentRegistration(entry)
      || changedCustody.has(sessionKeyId(entry.key))
      || orchestratorHostKeys.has(sessionKeyId(entry.key))
      || interruptionHostKeys.has(sessionKeyId(entry.key))
      || checkoutKeys.has(sessionKeyId(entry.key))
      || recognition.continuing.has(sessionKeyId(entry.key))
      || (resumeDeferred !== null && !resumeDeferred.has(sessionKeyId(entry.key)))
      || deferredHostKeys.has(sessionKeyId(entry.key))
      || delayedRows.has(sessionKeyId(entry.key))
      || evidenceMoved(entry), assertActive, recoveryBoundarySnapshot);
    reportCensusPhase("reading runtime startup signals");
    if (checkpoint) checkpoint.runtime ??= { sessions: new Map() };
    const signals = await structuredStartupSignals(
      registry,
      client,
      new Set(unresolvedInterruptions.map((obligation) => canonicalConversationId(registry, obligation.conversationId))),
      resumeDeferred,
      recoveryBoundarySnapshot,
      {
        checkpoint: checkpoint?.runtime,
        adoption: {},
        beforeUse: async () => { pipelineEvidence = await readBulkEvidence("reading startup signals"); },
        onProgress: (completedHosts, totalHosts) => {
          if (!resumeDeferred) markStructuredHostStartupProgress({ phase: "reading runtime startup signals", completedHosts, totalHosts });
        },
      },
    );
    const previousWorkSize = work.size;
    // Resolve runtime work against a current view only when there is some;
    // an idle runtime leaves the validated selection as the pass's view.
    if (signals.pendingOperationConversationIds.size) {
      const runtimeWorkSnapshot = await preparedStartupSnapshot(registry);
      for (const id of signals.pendingOperationConversationIds) addConversationWork(runtimeWorkSnapshot, id);
    }
    if (retainedFromPreviousGeneration) {
      for (const key of work) if (!retainedFromPreviousGeneration.has(key)) (resumeDeferred as Set<string>).add(key);
    }
    if (work.size !== previousWorkSize) {
      membershipSelection = undefined;
      pipelineEvidence = await readBulkEvidence("reading pipeline evidence for runtime work");
    }
    // Select eligibility and candidates from one view. Per-host claims still
    // re-read current state before adopting.
    const adoptionSnapshot = await preparedStartupSnapshot(registry);
    const eligible = await structuredStartupAdoptionFilter(
      registry,
      signals,
      adoptionSnapshot,
      orchestratorRecoveriesByHostKey,
      orchestratorSeats,
      unreadableTranscripts,
      pipelineEvidence.settled,
      pipelineEvidence.deferred,
      lastEventByHost,
      interruptedHostKeys,
      resumeDeferred,
    );
    if (nextAdoptedHosts.length) {
      nextAdoptedHosts = await revalidateRetainedStartupHosts(registry, nextAdoptedHosts, retainedRecoveryHostKeys(), orchestratorSeats, onReplacement);
      rememberStructuredStartupRetry(registry, nextAdoptedHosts, orchestratorRecoveries);
    }
    const retainedHostKeys = new Set(nextAdoptedHosts.map((item) => sessionKeyId(item.key)));
    const skippedHostKeys = new Set<string>();
    const shouldAdopt: StructuredHostAdoptionFilter = (entry) => {
      // Let an adopter return the handles it already created. Throwing from
      // its per-row progress callback would discard that partial result.
      try { assertActive(); } catch { return false; }
      return (!resumeDeferred || resumeDeferred.has(sessionKeyId(entry.key)))
        && !hasCurrentRegistration(entry)
        && !recognition.continuing.has(sessionKeyId(entry.key))
        && (!checkoutKeys.has(sessionKeyId(entry.key)) || Boolean(entry.structuredHost?.process
          && verifiedCodexSocketOwner({ endpoint: entry.structuredHost.endpoint, process: entry.structuredHost.process })))
        && !delayedRows.has(sessionKeyId(entry.key))
        && !retainedHostKeys.has(sessionKeyId(entry.key))
        && !skippedHostKeys.has(sessionKeyId(entry.key))
        /* The stamp is compared before the claim and again on the claimed
           row, where nothing can write the evidence any more. Once the
           re-probe has reached its cap, pending work takes a held row. */
        && (!evidenceMoved(entry) || (admitHeldPendingWork && eligible.pendingWork(entry)))
        && eligible(entry);
    };
    const rows = await startupStructuredHostEntries(adoptionSnapshot, assertActive);
    const movingHosts = new Set<string>();
    if (signals.changedForAdoption) {
      const hosts = new Map<string, string>();
      const candidates = new Set<string>();
      for (const entry of rows) {
        const key = sessionKeyId(entry.key);
        if (!entry.structuredHost || !inPass(key) || hasCurrentRegistration(entry)) continue;
        for (const conversation of registryConversationsForEntryKey(adoptionSnapshot, key)) {
          if (conversation.generations.at(-1)?.id !== entry.key.sessionId) continue;
          const id = resolveConversationAlias(adoptionSnapshot, conversation.id);
          hosts.set(id, key);
          if (shouldAdopt(entry) || interruptionHostKeys.has(key)) candidates.add(id);
        }
      }
      let changed = await signals.changedForAdoption(candidates);
      for (const id of changed) if (!hosts.has(id)) changed.delete(id);
      // Three rounds absorb a short send/receipt burst. A streaming row
      // then yields to the existing scoped retry instead of consuming boot.
      let rereads = 0;
      for (let round = 0; changed.size && round < 3; round++) {
        assertActive();
        rereads += changed.size;
        const fresh = await structuredStartupSignals(registry, client, new Set(), resumeDeferred, adoptionSnapshot,
          { adoption: { only: changed } });
        for (const field of ["hostedRunningConversationIds", "pendingOperationConversationIds", "pendingCodexContinuationConversationIds"] as const) {
          const values = new Set(signals[field]);
          for (const id of changed) {
            if (fresh[field].has(id)) values.add(id);
            else values.delete(id);
          }
          signals[field] = values;
        }
        const messages = new Map(signals.admittedMessages);
        for (const id of changed) {
          const proof = fresh.claimProofs?.get(id);
          if (proof) signals.claimProofs?.set(id, proof);
          else signals.claimProofs?.delete(id);
          const current = fresh.admittedMessages.get(id);
          if (current) messages.set(id, current);
          else messages.delete(id);
        }
        signals.admittedMessages = messages;
        changed = await fresh.changedForAdoption?.(changed) ?? new Set();
      }
      for (const id of changed) {
        const key = hosts.get(id)!;
        movingHosts.add(key);
        skippedHostKeys.add(key);
      }
      startupDiagnostic("error", "[structured hosts] startup evidence reconciled", {
        candidates: candidates.size, rereads, deferred: movingHosts.size,
      });
    }
    /* Only a continuation not yet admitted forces its row's adoption. One the
       queue holds is pending work of its own, which makes the row eligible for
       as long as it stays unsettled. */
    const currentInterruptions = unresolvedInterruptions.length === 0 ? [] : await admitInterruptions(store => dischargeInterruptionObligations(
      registry, store, store.list().filter(row => interruptionObligationUnresolved(row) && interruptionHostKeys.has(row.hostKey) && !movingHosts.has(row.hostKey)),
      orchestratorSeats(), signals.admittedMessages, pipelineEvidence.settled,
    ));
    interruptedHostKeys.clear();
    for (const obligation of currentInterruptions) if (obligation.state === "owed") interruptedHostKeys.add(obligation.hostKey);
    const adoptionCandidates = rows.filter(entry => entry.structuredHost && shouldAdopt(entry));
    /* Before any host starts: a continuation runs with the authority of the
       turn it resumes. A message sent since the cut keeps its own; the cut
       waits for it, and is asked again if it still owes a continuation. */
    const lookup = (id: string) => registry.conversation(id as ViewerConversationId);
    for (const row of new Map(currentInterruptions.map(item => [registry.canonicalConversationId(item.conversationId), item])).values()) {
      if (row.reason !== "account-guard" && !newerInterruptionMessages(registry, row, registry.livenessConversationSnapshot(row.conversationId), signals.admittedMessages)
        .some(message => message.pending || message.delivered)) carryCutTurn(lookup, row.conversationId, row.id);
    }
    /* Nothing is launched that this pass cannot hand to a delivery controller.
       `controllerBoundEarly` is exactly "this pass has a runtime client", and it
       is also the condition on the claim assertion below — so without one, the
       loops that follow would start CLI processes, no publication would claim
       them, and the pass would still answer "adopted" because the only check that
       would have caught it is behind the same condition (#1282). So this pass
       defers its adoption: nothing is launched, the boot's own recovery evidence
       and retained hosts are kept for the next attempt, and the startup retry
       loop runs the pass again once a client exists. */
    if (!controllerBoundEarly && adoptionCandidates.length > 0) {
      retryAdoptedHosts = unreleasedStartupHosts(nextAdoptedHosts);
      retryOrchestratorRecoveries = [...orchestratorRecoveries];
      const keys = adoptionCandidates.map((entry) => sessionKeyId(entry.key));
      if (!deferredAdoptionLogged) {
        deferredAdoptionLogged = true;
        console.error("[structured hosts] deferring adoption until a delivery controller can claim it", { keys });
      }
      throw Object.assign(new RuntimeHostUnavailableError(
        `structured delivery controller is unavailable; deferred adoption of ${keys.length} host(s): ${keys.join(", ")}`,
      ), { hostKey: keys[0] });
    }
    using claimLedger = client?.startupListenerIdentity && signals.claimProofs?.size && adoptionCandidates.length
      ? startupClaimLedger() : null;
    const claimHost = (entry: AgentRegistryEntry, owner: ProcessIdentity) =>
      admitState(async (available) => {
        assertActive(sessionKeyId(entry.key));
        const evidence = await (available ? readEvidence(entry) : pipelineStartupEvidence(registry, false, entry));
        if (evidence.changed) {
          skippedHostKeys.add(sessionKeyId(entry.key));
          deferredHostKeys.add(sessionKeyId(entry.key));
          return null;
        }
        const conversation = registryConversationsForEntryKey(adoptionSnapshot, sessionKeyId(entry.key))
          .find(row => row.generations.at(-1)?.id === entry.key.sessionId && !row.supersededBy);
        if (!conversation) return null;
        const id = conversation.id;
        // Selection deliberately admits owed work on already-settled stages.
        // Only a new settlement invalidates that selection. A new survivor or
        // unreadable authority always defers it, including owed work.
        if (id && (evidence.deferred.has(id)
          || (evidence.settled.has(id) && !pipelineEvidence.settled.has(id)))) {
          const key = sessionKeyId(entry.key);
          skippedHostKeys.add(key);
          if (evidence.deferred.has(id)) deferredHostKeys.add(key);
          return null;
        }
        const current = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
        if (!current || !shouldAdopt(current)) return null;
        const proof = id && signals.claimProofs?.get(id);
        const deferChanged = () => {
          movingHosts.add(sessionKeyId(entry.key));
          skippedHostKeys.add(sessionKeyId(entry.key));
          return null;
        };
        // Embedded clients have no local runtime ledger.
        if (proof && client && !client.startupListenerIdentity
          && !await startupRuntimeReadIsCurrent(client, proof.witness, proof.stamps, false)) return deferChanged();
        const socketOwner = current.structuredHost?.process && verifiedCodexSocketOwner({ endpoint: current.structuredHost.endpoint, process: current.structuredHost.process })
          ? { endpoint: current.structuredHost.endpoint, process: current.structuredHost.process, signalDomain: current.structuredHost.signalDomain, signalBoundary: current.structuredHost.signalBoundary } : undefined;
        return registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, () => {
          assertActive();
          if (evidence.membershipIdentity !== undefined && evidence.membershipIdentity !== startupMembershipIdentity(pipelineStartupMemberships(registry, entry))) {
            skippedHostKeys.add(sessionKeyId(entry.key));
            deferredHostKeys.add(sessionKeyId(entry.key));
            return null;
          }
          const snapshot = startupHostSnapshot(registry, entry.key);
          const latest = snapshot.entries[sessionKeyId(entry.key)];
          if (!latest || !shouldAdopt(latest)) return null;
          if (id && signals.claimProofs?.size) {
            const aliases = conversationIdsResolvingTo(snapshot, id).filter(key => snapshot.conversations[key]);
            if (!proof || aliases.length !== proof.stamps.size || aliases.some(key => !proof.stamps.has(key))
              || (client?.startupListenerIdentity && (client.startupListenerIdentity() !== proof.listener
                || !claimLedger?.matches(proof.stamps)))) return deferChanged();
          }
          const requiredDelivery = eligible.requiredDelivery(latest, evidenceMoved(latest));
          const decision: StructuredHostClaimDecision = { refusal: null };
          const selected = conversation.generations.at(-1)!;
          if (selected.path !== entry.artifactPath || selected.accountId !== entry.accountId) return deferChanged();
          const claimed = registry.claimStructuredHost(entry.key, owner, {
            allowUnhosted: true, reconnectCodex: socketOwner, requiredDelivery, decision,
            startupConversation: { id, path: selected.path, accountId: selected.accountId },
          });
          if (decision.refusal === "work-settled") skippedHostKeys.add(sessionKeyId(entry.key));
          return claimed;
        });
      }, "claiming startup host");
    const codexCandidateCount = adoptionCandidates.filter((entry) => entry.key.engine === "codex").length;
    const claudeCandidateCount = adoptionCandidates.length - codexCandidateCount;
    let totalHosts = adoptionCandidates.length;
    let completedHosts = 0;
    /* Each phase starts on a turn of its own. Phases that settle without real
       I/O ran back to back as one chain of microtasks, which held the Viewer's
       event loop for seconds over a retained registry (#2761). */
    const reportProgress = async (phase: StructuredHostStartupPhase) => {
      assertActive();
      if (!resumeDeferred) markStructuredHostStartupProgress({ phase, completedHosts, totalHosts });
      await startupTurn();
      assertActive();
    };
    // A later row may throw after earlier hosts have launched and acquired
    // writer claims. Keep each handle before the batch can reject, so the
    // retry can publish it instead of waiting on its own engine forever.
    const publicationTails = new Map<string, Promise<void>>();
    const ownsStartupPublication = (item: StartupHostHandle): boolean => {
      assertActive();
      const snapshot = startupHostSnapshot(registry, item.key);
      return retainedStartupHostIsCurrent(snapshot, item, retainedRecoveryHostKeys(), orchestratorSeats());
    };
    const publicationItem = (item: AdoptedStructuredHost) => {
      const custody = startupHostCustody.get(item.host) ?? null;
      return { ...item, custody, writerEpoch: custody?.writerEpoch ?? null };
    };
    const onAdopted = (item: AdoptedStructuredHost) => {
      rememberStartupHostCustody(registry, item);
      nextAdoptedHosts = retainAdoptedHosts(nextAdoptedHosts, [item]);
      rememberStructuredStartupRetry(registry, nextAdoptedHosts, orchestratorRecoveries);
      if (!controllerBoundEarly || scoped) return;
      const key = sessionKeyId(item.key);
      if (!startupHostCustody.get(item.host)?.claimOwner) return;
      const owns = (): boolean => {
        try { assertActive(); } catch { return false; }
        if (heldHostKeys.has(key) || deferredHostKeys.has(key) || skippedHostKeys.has(key)) return false;
        return ownsStartupPublication(item);
      };
      // Keep a host's publications ordered without making another host wait
      // for its health or journal reads. A failed publish retains the adopted
      // handle for the normal completion retry.
      const publication = (publicationTails.get(key) ?? Promise.resolve()).then(async () => {
        await publishStructuredDeliveryHost(publicationItem(item), undefined, owns);
      }).catch(error => {
        console.warn("[structured hosts] early host publication deferred", {
          key, error: error instanceof Error ? error.message : String(error),
        });
      });
      publicationTails.set(key, publication);
    };
    await reportProgress("adopting Codex hosts");
    const resolveCodexOwner = dependencies.resolveCodexOwner ?? ((entry: AgentRegistryEntry) =>
      accountManager.resolveTranscriptOwner("codex", entry.artifactPath));
    const resolveClaudeOwner = dependencies.resolveClaudeOwner ?? ((entry: AgentRegistryEntry) =>
      accountManager.resolveTranscriptOwner("claude", entry.artifactPath));
    const startupEnvironment = withoutUnsupportedApiCredentials(process.env);
    /* An adopted host gets the memory and CPU cell a fresh launch of its
       conversation gets. Work that cannot be contained throws here, and the
       adopter leaves the row dead with the reason. Adoption never waits on CPU
       pressure. */
    const adoptionCell = (entry: AgentRegistryEntry) =>
      structuredHostCell(registry, entry.key.engine, sessionKeyId(entry.key), registry.conversationForPath(entry.artifactPath)?.id);
    const codex = resumeDeferred && codexCandidateCount === 0 ? [] : await (dependencies.adopt ?? adoptCodexRegistryHosts)(
      registry,
      async (entry) => {
        const memoryCell = adoptionCell(entry);
        const conversation = registry.conversationForPath(entry.artifactPath) ?? await withViewerOperation("memory.engine-start", () =>
          waitForStateLock("memory.start-identity", () => registry.deliveryWriteOrBusy({ label: "registry.ensureConversation" }, () => {
            assertActive();
            return registry.ensureConversation(entry.key.engine, entry.artifactPath, entry.accountId);
          })));
        const memoryRole = conversation?.agentRole === "orchestrator" || conversation?.agentRole === "maintainer" || conversation?.agentRole === "legatus"
          ? conversation.agentRole
          : null;
        const memberships = conversation ? startupHostSnapshot(registry, entry.key, true).memberships[conversation.id] : undefined;
        const seatMembership = memberships?.find(row => row.kind === "orchestrator" && row.role === memoryRole) ?? null;
        const seatProject = seatMembership?.containerId ?? null;
        const memoryProject = seatProject ?? conversation?.projectOwnership?.project ?? entry.launchProfile?.project;
        const launchProfile = readOnlyRoleProfile(conversation?.agentRole, "codex", roleMemoryProfileForIdentity(
          entry.launchProfile,
          memoryRole,
          memoryProject,
          Boolean(seatMembership && seatMembership.containerId === memoryProject),
          storedOperatorRoot(conversation, memberships),
        )) ?? undefined;
        const owner = resolveCodexOwner(entry);
        const omitSkillsInstructions = launchProfile?.omitSkillsInstructions === true || sessionOriginFor(conversation) === "delegated";
        const stageEnvironment = { ...startupEnvironment, ...await stageGitEnvironment(registry, conversation.id, entry.structuredHostOperationId, entry.cwd) };
        // The surviving process retains its original MCP capability and launch
        // policy. Rotating its token would strand every tool call after adoption.
        if (entry.structuredHost?.process && verifiedCodexSocketOwner({ endpoint: entry.structuredHost.endpoint, process: entry.structuredHost.process })) {
          return { cwd: entry.cwd, codexHome: owner?.home, memoryCell, omitSkillsInstructions,
            startContext: launchProfile?.startContext, cleanMemory: launchProfile?.cleanMemory === true, ...(launchProfile?.ownerRelayHandoffOnly ? { ownerRelayHandoffOnly: true } : {}), env: stageEnvironment,
            mcpServers: launchProfile?.mcpServers ?? ["viewer"], validateTelegramGrant: startupTelegramGrantCheck(registry, entry, conversation.id), plugins: launchProfile?.plugins ?? [] };
        }
        const capability = (await registry.deliveryWriteOrBusy({ label: "registry.rotateSpawnCapabilityForPath" }, registry.rotateSpawnCapabilityForPath.bind(registry, entry.artifactPath)));
        const access = await materializeOwnedStructuredHostAccess(
          structuredHostAccessPolicy(launchProfile),
          stageEnvironment,
          capability,
          () => tempOwnerForConversation(registry, conversation.id, sessionKeyId(entry.key), stageEnvironment.LLV_STAGE_GIT_RECEIPT),
        );
        const nativeMemoryEnabled = await codexNativeMemoryEnabled(owner?.home, launchProfile?.allowSubagents ?? false, launchProfile?.cleanMemory === true);
        let memoryDelivery: MemoryDeliveryReceipt | undefined;
        const options = {
          cwd: entry.cwd,
          codexHome: owner?.home,
          fileAuthCredentials: owner?.kind === "managed",
          model: launchProfile?.model ?? undefined,
          serviceTier: launchProfile ? launchServiceTier(launchProfile) : undefined,
          effort: launchProfile?.effort ?? undefined,
          approvalPolicy: launchProfile?.permissionMode ?? undefined,
          allowSubagents: launchProfile?.allowSubagents ?? false,
          operatorDecisionForms: operatorDecisionFormsRequired(conversation?.agentRole, entry.artifactPath),
          launchedWorker: launchedWorkerFromRecords(conversation, null, entry.artifactPath),
          startContext: launchProfile?.startContext,
          cleanMemory: launchProfile?.cleanMemory === true,
          omitSkillsInstructions,
          nativeMemoryEnabled,
          ...(launchProfile?.ownerRelayHandoffOnly ? { ownerRelayHandoffOnly: true } : {}),
          developerInstructions: await learnedRulesForLaunchProfile(launchProfile, { engine: "codex", ...memoryStartIdentity(registry, conversation.id), cwd: entry.cwd, home: owner?.home, env: access.env, nativeMemoryEnabled }, receipt => { memoryDelivery = receipt; }),
          memoryDelivery,
          mcpServers: launchProfile?.mcpServers ?? ["viewer"],
          validateTelegramGrant: startupTelegramGrantCheck(registry, entry, conversation.id,
            !interruptionHostKeys.has(sessionKeyId(entry.key)) && !recognition.settled.has(sessionKeyId(entry.key))
              && codexTurnInterrupted(conversation, entry, signals.hostedRunningConversationIds.has(conversation.id))),
          /* Re-adoption replays the durable grant (issue #687) — a session never
             gains or loses Computer Use by being picked up again at startup. */
          plugins: launchProfile?.plugins ?? [],
          ...access.codex,
          ...access.host,
          env: access.env,
          ...(memoryCell ? { memoryCell } : {}),
        };
        const cleanerReceipt = launchProfile?.agentMemoryRoleParams?.mode === "disk"
          ? registry.diskCleanerReceiptForConversation(conversation.id) ?? registry.spawnReceiptForHost(entry.key)
          : null;
        if (launchProfile?.agentMemoryRoleParams?.mode === "disk") {
          if (!cleanerReceipt) throw new Error("disk cleaner launch receipt is unavailable during startup adoption");
          await prepareDiskCleanerHost({ engine: "codex", receipt: cleanerReceipt, spec: { cwd: entry.cwd, launchProfile }, registry }, access, options, cleanerReceipt);
          assertActive();
        }
        try { await assertReadOnlyRoleSandbox(access, options); }
        catch (error) { access.cleanup(); throw error; }
        assertActive();
        return options;
      },
      startupEnvironment,
      shouldAdopt,
      () => {
        completedHosts += 1;
        totalHosts = Math.max(totalHosts, completedHosts);
        if (!resumeDeferred) markStructuredHostStartupProgress({ phase: "adopting Codex hosts", completedHosts, totalHosts });
      },
      { onAdopted, onFailure, claimHost, assertActive, preparedSnapshot: adoptionSnapshot, ...(dependencies.adoptCodexHost ? { adoptHost: dependencies.adoptCodexHost } : {}) },
    );
    completedHosts = Math.max(completedHosts, codexCandidateCount);
    for (const item of codex) rememberStartupHostCustody(registry, item);
    nextAdoptedHosts = retainAdoptedHosts(nextAdoptedHosts, codex);
    rememberStructuredStartupRetry(registry, nextAdoptedHosts, orchestratorRecoveries);
    await reportProgress("adopting Claude hosts");
    const claude = resumeDeferred && claudeCandidateCount === 0 ? [] : await (dependencies.adoptClaude ?? adoptClaudeRegistryHosts)(
      registry,
      async (entry) => {
        const memoryCell = adoptionCell(entry);
        const conversation = registry.conversationForPath(entry.artifactPath) ?? await withViewerOperation("memory.engine-start", () =>
          waitForStateLock("memory.start-identity", () => registry.deliveryWriteOrBusy({ label: "registry.ensureConversation" }, () => {
            assertActive();
            return registry.ensureConversation(entry.key.engine, entry.artifactPath, entry.accountId);
          })));
        const memoryRole = conversation?.agentRole === "orchestrator" || conversation?.agentRole === "maintainer" || conversation?.agentRole === "legatus"
          ? conversation.agentRole
          : null;
        const memberships = conversation ? startupHostSnapshot(registry, entry.key, true).memberships[conversation.id] : undefined;
        const seatMembership = memberships?.find(row => row.kind === "orchestrator" && row.role === memoryRole) ?? null;
        const seatProject = seatMembership?.containerId ?? null;
        const memoryProject = seatProject ?? conversation?.projectOwnership?.project ?? entry.launchProfile?.project;
        const launchProfile = roleMemoryProfileForIdentity(
          entry.launchProfile,
          memoryRole,
          memoryProject,
          Boolean(seatMembership && seatMembership.containerId === memoryProject),
          storedOperatorRoot(conversation, memberships),
        ) ?? undefined;
        const claudeOwner = resolveClaudeOwner(entry);
        const guard = await stageGitEnvironment(registry, conversation.id, entry.structuredHostOperationId, entry.cwd);
        const options = {
          ...await claudeStartupHostOptions(
            { ...entry, launchProfile },
            claudeOwner ? { ...claudeOwner, env: { ...claudeOwner.env, ...guard } } : null,
            (await registry.deliveryWriteOrBusy({ label: "registry.rotateSpawnCapabilityForPath" }, registry.rotateSpawnCapabilityForPath.bind(registry, entry.artifactPath))),
            { ...startupEnvironment, ...guard },
            registry.conversationForPath(entry.artifactPath)?.agentRole,
            memoryStartIdentity(registry, conversation.id),
            () => tempOwnerForConversation(registry, conversation.id, sessionKeyId(entry.key), guard.LLV_STAGE_GIT_RECEIPT),
          ),
          validateTelegramGrant: startupTelegramGrantCheck(registry, entry, conversation.id),
        };
        /* A transcript no live account answers for — a retired account's rows,
           say — gets no config dir, so no `--mcp-config` is written and the
           grant it carries is dropped. Inventing a home would be worse than
           dropping it, but the session only finds out a turn later, when its
           tools are already gone. Say it here instead (#1732). */
        if (!options.claudeConfigDir && options.mcpServers.length > 0) {
          console.error("[structured hosts] resuming a Claude row without the MCP grant it carries", {
            host: sessionKeyId(entry.key),
            mcpServers: options.mcpServers,
            reason: "no Claude account owns this transcript",
          });
        }
        return { ...options, ...(memoryCell ? { memoryCell } : {}) };
      },
      startupEnvironment,
      shouldAdopt,
      () => {
        completedHosts += 1;
        totalHosts = Math.max(totalHosts, completedHosts);
        if (!resumeDeferred) markStructuredHostStartupProgress({ phase: "adopting Claude hosts", completedHosts, totalHosts });
      },
      { onAdopted, onFailure, claimHost, assertActive, preparedSnapshot: adoptionSnapshot },
    );
    completedHosts = Math.max(completedHosts, codexCandidateCount + claudeCandidateCount);
    for (const item of claude) rememberStartupHostCustody(registry, item);
    nextAdoptedHosts = retainAdoptedHosts(nextAdoptedHosts, claude);
    rememberStructuredStartupRetry(registry, nextAdoptedHosts, orchestratorRecoveries);
    const contestedHostKeys = await unresolvedEligibleHosts(
      registry,
      shouldAdopt,
      nextAdoptedHosts,
      /* Boot adopts Codex and Claude hosts. A Copilot host is never adopted at
         boot (slice 1): its next message resumes it on demand, so it can never
         hold startup waiting for a hand-over. */
      (key) => key.engine === "codex" ? dependencies.adopt === undefined
        : key.engine === "claude" ? dependencies.adoptClaude === undefined
          : false,
      entry => dependencies.hostClaimed?.(entry.key) ?? hasCurrentRegistration(entry),
      adoptionSnapshot,
    );
    await reportProgress("reconciling structured hosts");
    orchestratorHostKeys = currentOrchestratorRestartRecoveryHostKeys(
      registry,
      orchestratorRecoveries,
      orchestratorSeats(),
    );
    nextAdoptedHosts = await revalidateRetainedStartupHosts(
      registry,
      nextAdoptedHosts,
      retainedRecoveryHostKeys(),
      orchestratorSeats,
      onReplacement,
    );
    rememberStructuredStartupRetry(registry, nextAdoptedHosts, orchestratorRecoveries);
    const candidateHostKeys = new Set(nextAdoptedHosts.map((item) => sessionKeyId(item.key)));
    const shouldRetainCandidateOrAdopt: StructuredHostAdoptionFilter = (entry) =>
      hasCurrentRegistration(entry) || changedCustody.has(sessionKeyId(entry.key)) || candidateHostKeys.has(sessionKeyId(entry.key))
      || checkoutKeys.has(sessionKeyId(entry.key))
      || codexBootAdoptionRetired(entry)
      || recognition.continuing.has(sessionKeyId(entry.key))
      /* A row this boot could not read a transcript for is left exactly as it
         was. The demotion below retires a skipped row — it releases the endpoint,
         clears the active turn and can signal an unclaimable Claude orphan — and
         an unreadable tail is no more grounds for that than it is for a launch
         (#1281). Whatever can read the artifact next decides. */
      || (resumeDeferred !== null && !resumeDeferred.has(sessionKeyId(entry.key)))
      || deferredHostKeys.has(sessionKeyId(entry.key))
      || delayedRows.has(sessionKeyId(entry.key))
      || skippedHostKeys.has(sessionKeyId(entry.key))
      || unreadableTranscripts.has(sessionKeyId(entry.key))
      || evidenceMoved(entry)
      || shouldAdopt(entry);
    const neverNudged = await rowsTheNudgeNeverAnswers(registry, heldHostKeys, cutHostKeys, recognition.settled, adoptionSnapshot);
    const candidateCodexHosts = nextAdoptedHosts.filter(
      (item): item is AdoptedCodexHost => item.key.engine === "codex"
        && startupHostInScope(registry, sessionKeyId(item.key))
        && !orchestratorHostKeys.has(sessionKeyId(item.key))
        && !checkoutKeys.has(sessionKeyId(item.key))
        && !interruptionHostKeys.has(sessionKeyId(item.key))
        && !neverNudged.has(sessionKeyId(item.key)),
    );
    const existingCodexContinuations = client
      ? await interruptedCodexContinuations(registry, client, candidateCodexHosts)
      : new Map<string, RuntimeOperationResult>();
    const demoteAdmitted = async <T>(available: boolean, entry: AgentRegistryEntry, mutation: () => T): Promise<T | undefined> => {
      assertActive();
      const evidence = await (available ? readEvidence(entry) : pipelineStartupEvidence(registry, false, entry));
      if (evidence.changed) {
        skippedHostKeys.add(sessionKeyId(entry.key));
        deferredHostKeys.add(sessionKeyId(entry.key));
        return;
      }
      const conversation = registry.conversationForPath(entry.artifactPath);
      if (conversation && evidence.deferred.has(registry.canonicalConversationId(conversation.id))) {
        deferredHostKeys.add(sessionKeyId(entry.key));
        skippedHostKeys.add(sessionKeyId(entry.key));
        return;
      }
      /* Before the claim and before the write that retires the row. */
      const current = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
      if (current && evidenceMoved(current)) {
        skippedHostKeys.add(sessionKeyId(entry.key));
        return;
      }
      return registry.deliveryWriteOrBusy({ label: "registry.startup-demote" }, () => {
        assertActive();
        if (evidence.membershipIdentity !== undefined && evidence.membershipIdentity !== startupMembershipIdentity(pipelineStartupMemberships(registry, entry))) {
          deferredHostKeys.add(sessionKeyId(entry.key));
          return;
        }
        assertActive();
        const latest = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
        if (!latest || hasCurrentRegistration(latest) || changedCustody.has(sessionKeyId(latest.key)) || evidenceMoved(latest)) return undefined;
        return mutation();
      });
    };
    await demoteSkippedStructuredRegistryHosts(registry, shouldRetainCandidateOrAdopt, (entry, mutation) =>
      admitState(available => demoteAdmitted(available, entry, mutation), "reconciling structured hosts"),
    undefined, assertActive, rows => admitState(async (available) => {
      /* One lease answers consecutive rows until its hold nears the lease
         budget; each row still reads its own evidence and writes alone. */
      const began = performance.now();
      const answered: Array<boolean | undefined> = [];
      for (const row of rows) {
        if (answered.length > 0 && performance.now() - began >= STARTUP_DEMOTION_HOLD_MS) break;
        answered.push(await demoteAdmitted(available, row.entry, row.mutation));
      }
      return answered;
    }, "reconciling structured hosts"), adoptionSnapshot);
    const publicationSnapshot = await preparedStartupSnapshot(registry);
    orchestratorHostKeys = currentOrchestratorRestartRecoveryHostKeys(
      registry,
      orchestratorRecoveries,
      orchestratorSeats(),
      publicationSnapshot,
    );
    nextAdoptedHosts = await revalidateRetainedStartupHosts(
      registry,
      nextAdoptedHosts,
      retainedRecoveryHostKeys(),
      orchestratorSeats,
      onReplacement,
    );
    rememberStructuredStartupRetry(registry, nextAdoptedHosts, orchestratorRecoveries);
    const finalShouldAdopt = await structuredStartupAdoptionFilter(
      registry,
      signals,
      publicationSnapshot,
      orchestratorRecoveriesByHostKey,
      orchestratorSeats,
      unreadableTranscripts,
      pipelineEvidence.settled,
      pipelineEvidence.deferred,
      lastEventByHost,
      interruptedHostKeys,
      resumeDeferred,
    );
    assertActive();
    const finalHostKeys = new Set(nextAdoptedHosts.map((item) => sessionKeyId(item.key)));
    const shouldPublish: StructuredHostAdoptionFilter = (entry) =>
      finalHostKeys.has(sessionKeyId(entry.key))
      || (!skippedHostKeys.has(sessionKeyId(entry.key)) && finalShouldAdopt(entry));
    const interruptedCodex = await interruptedCodexConversations(
      registry,
      shouldPublish,
      signals.hostedRunningConversationIds,
      unreadableTranscripts,
      publicationSnapshot,
    );
    const finalCodexHosts = nextAdoptedHosts.filter(
      (item): item is AdoptedCodexHost => item.key.engine === "codex"
        && startupHostInScope(registry, sessionKeyId(item.key))
        && !orchestratorHostKeys.has(sessionKeyId(item.key))
        && !checkoutKeys.has(sessionKeyId(item.key))
        && !interruptionHostKeys.has(sessionKeyId(item.key))
        && !neverNudged.has(sessionKeyId(item.key))
        && !heldHostKeys.has(sessionKeyId(item.key)),
    );
    const waitingContinuationHostKeys = new Set(checkout.waiting);
    const completed = { publication: false, reconciliation: false };
    // A row retry can run between attempts. Never replay a failure that
    // the retry resolved or replaced, or charge the same failure twice.
    const scheduledRows = new Map<string, ReturnType<typeof rowRetries.get>>();
    // Keep only one continuation per full pass. Earlier phases have already
    // claimed their hosts. A changed listener, controller or host custody
    // sends the next attempt through normal selection and adoption instead.
    const finish: StartupPassCheckpoint["finalization"] = checkpoint && client ? {
      controller: requireStructuredDeliveryControllerPublication(), client, work, phase: "delivery",
      current: () => [...scheduledRows].every(([key, row]) => rowRetries.get(key) === row)
        && nextAdoptedHosts.every(item =>
          (scoped && !resumeDeferred?.has(sessionKeyId(item.key))) || ownsStartupPublication(item)),
      resume: () => {
        authorityUnavailable = false;
        return finalize(true);
      },
    } : undefined;
    if (checkpoint) checkpoint.finalization = finish;
    const finalize = async (resuming = false): Promise<AdoptedStructuredHost[]> => {
      if (!finish || finish.phase === "delivery") {
        await reportProgress("finalizing structured delivery");
        await Promise.all(publicationTails.values());
        assertActive();
        /* `controllerBoundEarly` is exactly "this pass has a runtime client", so the
           only way past it is a viewer that cannot host at all. Rebinding there would
           retire a publication this pass has no client to replace — and every spawn
           in the process would fail until some later pass rebound it (#1191). */
        if (controllerBoundEarly) {
          const contestedSnapshot = contestedHostKeys.length || delayedRows.size || movingHosts.size
            ? await preparedStartupSnapshot(registry) : undefined;
          const contestedConversations = new Set([...contestedHostKeys, ...delayedRows, ...movingHosts].flatMap(key => {
            const entry = contestedSnapshot!.entries[key];
            /* A row whose retry is not yet due, quarantined as incumbent-owned
               before its owner was known dead, is no less an orphan: its sends
               go to recovery now rather than when the retry comes due. */
            if (entry && delayedRows.has(key) && entry.pendingAction !== "handoff" && unreachableOrphanedHost(entry)) return [];
            const conversation = entry && registry.conversationForPath(entry.artifactPath);
            return conversation ? [registry.canonicalConversationId(conversation.id)] : [];
          }));
          const publicationGuard = async (entry: AgentRegistryEntry, id: ViewerConversationId) => {
            const selected = recipientPipelineSelection(pipelineStartupMemberships(registry, entry));
            const revision = () => recipientPipelineEvidenceRevision(statePath("state.sqlite"), selected);
            const before = dependencies.pipelineEvidence ? null : revision();
            const evidence = await admitState(available => available ? readEvidence(entry)
              : pipelineStartupEvidence(registry, false, entry), "checking deferred host publication");
            return () => {
              assertActive();
              const live = dependencies.pipelineEvidence?.(registry, entry) ?? evidence;
              if (live.changed || live.deferred.has(id) || (live.settled.has(id) && !pipelineEvidence.settled.has(id))
                || (!dependencies.pipelineEvidence && (!before || revision() !== before))
                || (live.membershipIdentity !== undefined
                  && live.membershipIdentity !== startupMembershipIdentity(pipelineStartupMemberships(registry, entry)))) {
                updateStructuredStartupDeferral(registry, id, true);
                throw new StartupMembershipChangedError();
              }
              return true;
            };
          };
          if (scoped) {
            // Registration can outlive the pass that released a pipeline.
            // Keep the hold until this row has passed its last custody check.
            const publications = new Map(nextAdoptedHosts.map(item => [sessionKeyId(item.key), item]));
            for (const entry of retryEntries) {
              const key = sessionKeyId(entry.key);
              const conversation = registry.conversationForPath(entry.artifactPath);
              if (!conversation || !startupHostInScope(registry, key)) continue;
              const id = registry.canonicalConversationId(conversation.id);
              if (contestedConversations.has(id) || pipelineEvidence.deferred.has(id)) {
                updateStructuredStartupDeferral(registry, id, true);
                continue;
              }
              const current = await publicationGuard(entry, id);
              const item = publications.get(key);
              if (item) await publishStructuredDeliveryHost(publicationItem(item), undefined, () => current() && ownsStartupPublication(item));
              if (current() && (!item || ownsStartupPublication(item))) updateStructuredStartupDeferral(registry, id, false);
            }
          } else {
            await completeStructuredDeliveryQueueStartup(nextAdoptedHosts.map(publicationItem), phase => {
              if (!resumeDeferred) markStructuredHostStartupProgress({ phase, completedHosts, totalHosts });
            }, assertActive, contestedConversations, {
              registry, snapshot: publicationSnapshot, ownsHost: ownsStartupPublication, work, completed,
              renewHost: resuming ? async item => {
                const entry = registry.hostEntry(item.key);
                const conversation = entry && registry.conversationForPath(entry.artifactPath);
                if (!entry || !conversation) throw new StartupMembershipChangedError();
                const id = registry.canonicalConversationId(conversation.id);
                updateStructuredStartupDeferral(registry, id, true);
                const current = await publicationGuard(entry, id);
                return {
                  current: () => current() && ownsStartupPublication(item),
                  release: () => updateStructuredStartupDeferral(registry, id, false),
                };
              } : undefined,
              deferUnselected: authorityUnavailable || pipelineEvidence.deferUnselected,
            });
          }
          nextAdoptedHosts = await revalidateRetainedStartupHosts(
            registry, nextAdoptedHosts, retainedRecoveryHostKeys(), orchestratorSeats, onReplacement,
          );
          rememberStructuredStartupRetry(registry, nextAdoptedHosts, orchestratorRecoveries);
          requireReplacementAdopted();
          assertAdoptedHostsAreClaimed(nextAdoptedHosts, item => {
            if (dependencies.hostClaimed) return dependencies.hostClaimed(item.key);
            const entry = registry.hostEntry(item.key);
            return !!entry && hasCurrentRegistration(entry, item.host);
          });
        }
        if (finish) finish.phase = "continuations";
      }
      if (client && (!finish || finish.phase === "continuations")) {
        await reportProgress("recovering orchestrator deliveries");
        /* Re-read: identity, a seat rotation or a message admitted while this
           pass adopted can each discharge an obligation it adopted for. The
           runtime's receipts are read again too — adoption can take tens of
           seconds, and a send it admitted in that time is not in `signals`. A
           pass with nothing owed skips that snapshot. */
        const eligibleInterruption = (obligation: InterruptionObligation) =>
          interruptionObligationUnresolved(obligation)
            && interruptedHostKeys.has(obligation.hostKey)
            && !deferredHostKeys.has(obligation.hostKey)
            /* A held row's proposal waits for its evidence, even where pending
               work took the row after the re-probe's cap. */
            && !heldHostKeys.has(obligation.hostKey);
        const unresolvedAfterAdoption = (await readInterruptions()).filter(eligibleInterruption);
        if (checkpoint && unresolvedAfterAdoption.length > 0) checkpoint.continuationSessions ??= { sessions: new Map() };
        const latestMessages = unresolvedAfterAdoption.length === 0 ? new Map()
          : await readStartupContinuationMessages(registry, client,
            [...new Set(unresolvedAfterAdoption.map(item => item.conversationId))],
            checkpoint?.continuationSessions ?? { sessions: new Map() },
          );
        const readIds = new Set(unresolvedAfterAdoption.map(row => row.id));
        const owedInterruptions = unresolvedAfterAdoption.length === 0 ? [] : await admitInterruptions(store => dischargeInterruptionObligations(
          registry, store, store.list().filter(row => readIds.has(row.id) && eligibleInterruption(row)),
          orchestratorSeats(), latestMessages, pipelineEvidence.settled,
        ));
        const readyInterruptions = owedInterruptions.filter(obligation => {
          if (obligation.state !== "owed") return true;
          const snapshot = typeof registry.livenessConversationSnapshot === "function"
            ? registry.livenessConversationSnapshot(obligation.conversationId) : startupSnapshot(registry);
          if (!newerInterruptionMessages(registry, obligation, snapshot, latestMessages).some(message => message.pending)) return true;
          waitingContinuationHostKeys.add(obligation.hostKey);
          return false;
        });
        const continuationFailures = await deliverInterruptionContinuations(
          registry, client, admitInterruptions, readyInterruptions, finalHostKeys, checkout.captured, assertActive,
        );
        await reportProgress("recovering interrupted deliveries");
        const codexContinuationFailures = await enqueueInterruptedCodexContinuations(
          registry,
          client,
          finalCodexHosts,
          interruptedCodex,
          existingCodexContinuations,
          signals.pendingCodexContinuationConversationIds,
        );
        await reportProgress("kicking recovered deliveries");
        await kickStructuredDeliveryQueue();
        if (checkoutKeys.size) {
          const unresolved = await settleInterruptions(row => checkoutKeys.has(row.hostKey) && interruptionObligationUnresolved(row));
          for (const row of unresolved) waitingContinuationHostKeys.add(row.hostKey);
        }
        /* The pass retries until every owed continuation is admitted; each retry
           replays the same key, so a slow admission never becomes a second one. */
        if (continuationFailures.length > 0) {
          throw new RuntimeHostUnavailableError(
            `interrupted turn continuation admission failed: ${continuationFailures.join("; ")}`,
          );
        }
        if (codexContinuationFailures.length > 0) {
          throw new RuntimeHostUnavailableError(
            `interrupted Codex continuation admission failed: ${codexContinuationFailures.join("; ")}`,
          );
        }
        if (finish) finish.phase = "spawns";
      }
      /* A pending launch receipt reserved for a fenced pipeline conversation is
         provisioning for that pipeline: replaying it would seat a writer beside
         the survivor, and settling it would move the attempt's evidence. Recovery
         is the one place that does either, so while such a receipt exists the
         whole of it waits for the re-probe; without one it runs now, so an
         unrelated lane's queued or superseded launch is reconciled by this boot
         whatever another pipeline's survivor is doing. */
      const pendingReceipts = typeof registry.openSpawnReceipts === "function" ? registry.openSpawnReceipts()
        : registryOpenSpawnReceipts(await preparedStartupSnapshot(registry));
      pipelineEvidence = await readBulkEvidence("recovering pending spawns");
      const fencedReceipts = fencedPendingSpawnReceipts(registry, pipelineEvidence.deferred,
        pendingReceipts);
      if (client && finish?.phase !== "cleanup" && fencedReceipts.length === 0 && !scoped) {
        await reportProgress("recovering pending spawns");
        await withViewerOperation("runtime.spawn-recovery", () => recoverPendingStructuredSpawns(registry, client, {
          assertActive, signal: dependencies.signal,
          reportProgress: async recovery => {
            if (!resumeDeferred) markStructuredHostStartupProgress({ phase: "recovering pending spawns", completedHosts, totalHosts, recovery });
            await startupTurn();
            assertActive();
          },
        }));
      }
      if (finish) finish.phase = "cleanup";
      assertActive();
      const retryEntryKeys = new Map(retryEntries.map(entry => [sessionKeyId(entry.key), entry.key] as const));
      for (const entry of await startupStructuredHostEntries(publicationSnapshot, assertActive)) {
        const key = sessionKeyId(entry.key);
        if (!retryEntryKeys.has(key) && inSelection(key)) {
          retryEntryKeys.set(key, entry.key);
          retryEntries.push(entry);
        }
      }
      for (const key of new Set([...heldHostKeys, ...failures.keys()])) {
        const entry = publicationSnapshot.entries[key] ?? initialSnapshot.entries[key];
        if (entry) retryEntryKeys.set(key, entry.key);
      }
      const heldEntries: RegistryFile["entries"] = {};
      await forEachStartupBatch(retryEntryKeys, async ([key, identity]) => {
        const entry = startupHostSnapshot(registry, identity).entries[key];
        if (entry) heldEntries[key] = entry;
      }, assertActive);
      const held = new Map([...heldHostKeys].flatMap((key) => {
        const stamp = stamps.get(key);
        const entry = heldEntries[key];
        return stamp && entry && !finalHostKeys.has(key)
          ? [[key, { ...stamp, value: currentRestartCutStamp(stamp, entry) }] as const]
          : [];
      }));
      const retryHostKeys = new Set([...waitingContinuationHostKeys, ...movingHosts]);
      const failedRows = [...failures.keys()].filter(key => {
        const entry = heldEntries[key];
        return entry?.key.engine === "codex" && !codexBootAdoptionRetired(entry);
      });
      const blockedRows = new Set([...contestedHostKeys, ...failedRows, ...(rowRetry ? [...deferredHostKeys, ...held.keys(), ...waitingContinuationHostKeys] : [])]);
      const schedule = scheduleOutsidePass(dependencies);
      for (const entry of retryEntries) {
        const key = sessionKeyId(entry.key);
        if (scheduledRows.has(key)) continue;
        const retired = codexBootAdoptionRetired(heldEntries[key] ?? entry);
        if (blockedRows.has(key) && !retired) {
          await rowRetries.failed(key, failures.get(key) ?? "incumbent-owned", Date.now(), assertActive);
        } else if ((!delayedRows.has(key) && rowRetries.get(key))
          || retired) {
          try {
            await startupRowNotice(entry, null, assertActive);
            await rowRetries.clear(key, assertActive);
          } catch {
            await rowRetries.failed(key, rowRetries.get(key)?.reason ?? "missing-rollout", Date.now(), assertActive, true);
            console.error("[structured hosts] quarantine card resolution deferred", { key });
          }
        }
        const row = rowRetries.get(key);
        if (!row) continue;
        if (row.quarantined && !row.resolved && row.noticePending !== false) {
          try {
            await startupRowNotice(entry, row, assertActive, orphanedHostNoticeContext(startupHostSnapshot(registry, entry.key), key));
            await rowRetries.notified(row, assertActive);
          } catch { console.error("[structured hosts] quarantine card publication deferred", { key }); }
        }
        const retry = new StartupRowRetryJob(registry, entry,
          { signal: dependencies.signal, assertActive: dependencies.assertActive }, retryDependencies, schedule);
        rowRetries.schedule(key, schedule, retry.run);
        scheduledRows.set(key, rowRetries.get(key));
      }
      /* An orphan this pass neither adopted nor quarantined would otherwise sit
         unreachable with no card at all: the eligibility filter passes over an
         idle one, and the Claude adopter leaves lost stdio alone. */
      const adoptedKeys = new Set(nextAdoptedHosts.map(item => sessionKeyId(item.key)));
      try {
        const incumbentOwned = await surfaceOrphanedHosts({
          registry, rows: retryEntries,
          adopted: new Set([...adoptedKeys, ...retryEntries.filter(entry => {
            const current = registry.hostEntry(entry.key);
            return current && hasCurrentRegistration(current);
          }).map(entry => sessionKeyId(entry.key))]),
          retry: key => rowRetries.get(key), sweepAbsent: !rowRetry && resumeDeferred === null, assertActive,
        });
        /* A row with a startup retry is looked at again by its own scoped pass,
           whose scan raises the alarm; only the others need a follow-up. */
        scheduleOrphanFollowUp(dependencies, registry, incumbentOwned.filter(key => !rowRetries.get(sessionKeyId(key))), 0);
      } catch (error) {
        assertActive();
        console.error("[structured hosts] orphaned host scan deferred", error);
      }
      // Publication, health and recovery all await. Re-read designation after
      // the final await so a seat changed during those phases leaves no adapter.
      nextAdoptedHosts = await revalidateRetainedStartupHosts(
        registry, nextAdoptedHosts, retainedRecoveryHostKeys(), orchestratorSeats, onReplacement,
      );
      adoptedHosts = unreleasedStartupHosts(nextAdoptedHosts);
      rememberStructuredStartupRetry(registry, nextAdoptedHosts, orchestratorRecoveries);
      assertActive();
      requireReplacementAdopted(true);
      if (rowRetry) {
        if (deferredHostKeys.size > 0 || fencedReceipts.length > 0 || held.size > 0 || retryHostKeys.size > 0) {
          rememberDeferredStructuredStartup(
            dependencies, registry, [...deferredHostKeys], pipelineEvidence.deferred, fencedReceipts.length, held, admitHeldPendingWork, retryHostKeys, true,
          );
        }
        return adoptedHosts;
      }
      if (deferredHostKeys.size > 0 || fencedReceipts.length > 0 || held.size > 0 || retryHostKeys.size > 0) {
        /* The rows are retained exactly as a retry would retain them: the next
           pass continues through the hosts this one published. The pass itself
           completes — throwing here made the boot's retry loop rerun the whole
           adoption every second for as long as one stray process lived, kept the
           startup axis failed and never reached pending-spawn recovery. */
        retryAdoptedHosts = unreleasedStartupHosts(nextAdoptedHosts);
        retryOrchestratorRecoveries = [...orchestratorRecoveries];
        rememberDeferredStructuredStartup(
          dependencies, registry, [...deferredHostKeys], pipelineEvidence.deferred, fencedReceipts.length, held, admitHeldPendingWork, retryHostKeys,
        );
        return adoptedHosts;
      }
      setRestartCutHeldRows([]);
      retryAdoptedHosts = [];
      retryOrchestratorRecoveries = [];
      if (deferredStartup) {
        console.error("[structured hosts] deferred rows admitted", { hosts: deferredStartup.hostKeys });
        deferredStartup = null;
      }
      return adoptedHosts;
    };
    return finalize();
  }
}

/** Launch receipts still on their way to a host whose reserved conversation
    the pipeline evidence fences. Settled, failed and conflicted receipts are
    history; everything else is provisioning the fence covers. */
function fencedPendingSpawnReceipts(registry: AgentRegistry, deferred: ReadonlySet<string>, prepared?: readonly SpawnReceipt[]): SpawnReceipt[] {
  if (deferred.size === 0) return [];
  return (prepared ?? registryOpenSpawnReceipts(startupSnapshot(registry))).filter((receipt) =>
    receipt.state !== "completed"
    && receipt.state !== "failed"
    && receipt.state !== "conflicted"
    && deferred.has(registry.canonicalConversationId(receipt.conversationId)));
}

function rememberDeferredStructuredStartup(
  dependencies: StructuredStartupDependencies,
  registry: AgentRegistry,
  pipelineHostKeys: readonly string[],
  conversationIds: ReadonlySet<string>,
  fencedReceipts: number,
  held: Map<string, RestartCutStamp>,
  capAdmitted: boolean,
  retryHostKeys: ReadonlySet<string>,
  preserveExisting = false,
): void {
  const previous = deferredStartup;
  const mergePrevious = preserveExisting && previous !== null;
  const mergedHeld = mergePrevious ? new Map([...previous.held, ...held]) : held;
  const mergedConversationIds = mergePrevious
    ? new Set([...previous.conversationIds, ...conversationIds]) : new Set(conversationIds);
  const mergedRetryHostKeys = mergePrevious
    ? new Set([...previous.retryHostKeys, ...retryHostKeys]) : new Set(retryHostKeys);
  const mergedPipelineHostKeys = mergePrevious
    ? [...new Set([...previous.pipelineHostKeys, ...pipelineHostKeys])]
    : [...pipelineHostKeys];
  const mergedFencedReceipts = mergePrevious ? Math.max(previous.fencedReceipts, fencedReceipts) : fencedReceipts;
  const hostKeys = [...new Set([...mergedPipelineHostKeys, ...mergedHeld.keys(), ...mergedRetryHostKeys])];
  const pipelineMessage = mergedPipelineHostKeys.length > 0 || mergedFencedReceipts > 0
    ? `pipeline startup evidence is unresolved; deferred ${mergedPipelineHostKeys.length} host(s)`
      + (mergedFencedReceipts > 0 ? ` and ${mergedFencedReceipts} pending launch receipt(s)` : "")
    : null;
  const heldMessage = mergedHeld.size > 0
    ? `restart cut evidence is unresolved; holding ${mergedHeld.size} host(s): ${[...mergedHeld.keys()].join(", ")}`
    : null;
  const retryMessage = mergedRetryHostKeys.size > 0 ? `waiting for ${mergedRetryHostKeys.size} host attachment(s) or interrupted delivery outcome(s)` : null;
  const message = [pipelineMessage, heldMessage, retryMessage].filter((part) => part !== null).join("; ");
  /* Unchanged evidence keeps growing the backoff; evidence that moved (a row
     admitted, another fenced, a held stamp that changed) starts the cadence
     over for what is left. */
  const sameEvidence = previous !== null
    && previous.conversationIds.size === conversationIds.size
    && [...conversationIds].every((id) => previous.conversationIds.has(id))
    && previous.retryHostKeys.size === retryHostKeys.size
    && [...retryHostKeys].every(key => previous.retryHostKeys.has(key))
    && previous.fencedReceipts === fencedReceipts
    && previous.held.size === held.size
    && [...held].every(([key, stamp]) => previous.held.get(key)?.value === stamp.value);
  const delayMs = sameEvidence
    ? Math.min(previous.delayMs * 2, DEFERRED_STARTUP_REPROBE_MAX_MS)
    : DEFERRED_STARTUP_REPROBE_INITIAL_MS;
  const state: DeferredStructuredStartup = mergePrevious ? previous : {
    hostKeys, pipelineHostKeys: mergedPipelineHostKeys, conversationIds: mergedConversationIds, fencedReceipts: mergedFencedReceipts,
    held: mergedHeld, retryHostKeys: mergedRetryHostKeys,
    capAdmitted: capAdmitted || (sameEvidence && previous?.capAdmitted === true), message, delayMs,
  };
  if (mergePrevious) {
    state.checkpoint = undefined;
    state.hostKeys = hostKeys;
    state.pipelineHostKeys = mergedPipelineHostKeys;
    state.conversationIds = mergedConversationIds;
    state.fencedReceipts = mergedFencedReceipts;
    state.held = mergedHeld;
    state.retryHostKeys = mergedRetryHostKeys;
    state.capAdmitted = capAdmitted || previous.capAdmitted;
    state.message = message;
  }
  deferredStartup = state;
  /* Past the cap, pending work takes a row that still cannot be decided, on
     demand as well as in a pass. Automatic stage recovery still waits for
     the evidence to be resolved. */
  if (!mergePrevious) setRestartCutHeldRows(mergedHeld.keys(), { admitPendingWork: state.capAdmitted });
  if (!sameEvidence) console.error(`[structured hosts] ${message}; re-probing the evidence`, { hosts: hostKeys, nextProbeMs: state.delayMs });
  if (!mergePrevious || !state.probeScheduled) scheduleDeferredStartupReprobe(dependencies, registry, state);
}

const orphanFollowUps = new WeakMap<AgentRegistry, Set<string>>();

/** Looks again at rows a pass found engine-alive under another live owner.
    During a release handover that owner is the predecessor, which can exit
    after the successor's pass; once it has, the scan raises the alarm. Each
    row is followed by one timer chain, bounded by the delay ladder. */
function scheduleOrphanFollowUp(
  dependencies: StructuredStartupDependencies,
  registry: AgentRegistry,
  keys: readonly SessionKey[],
  attempt: number,
): void {
  const pending = orphanFollowUps.get(registry) ?? new Set<string>();
  orphanFollowUps.set(registry, pending);
  const fresh = keys.filter(key => attempt > 0 || !pending.has(sessionKeyId(key)));
  if (fresh.length === 0) return;
  if (attempt >= ORPHAN_FOLLOW_UP_DELAYS_MS.length) {
    for (const key of fresh) pending.delete(sessionKeyId(key));
    return;
  }
  for (const key of fresh) pending.add(sessionKeyId(key));
  const assertActive = () => {
    dependencies.signal?.throwIfAborted();
    dependencies.assertActive?.();
  };
  scheduleOutsidePass(dependencies)(async () => {
    try { assertActive(); } catch { for (const key of fresh) pending.delete(sessionKeyId(key)); return; }
    let remaining: SessionKey[] = [];
    try {
      remaining = await withViewerOperation("runtime.startup-row", () => surfaceOrphanedHosts({
        registry, rows: fresh.map(key => ({ key })),
        adopted: new Set(fresh.filter(key => hasStructuredDeliveryHost(key)).map(sessionKeyId)),
        retry: key => startupRowRetries(registry).get(key), sweepAbsent: false, assertActive,
      }));
    } catch (error) {
      console.error("[structured hosts] orphaned host follow-up scan failed", error);
      remaining = [...fresh];
    }
    remaining = remaining.filter(key => !startupRowRetries(registry).get(sessionKeyId(key)));
    const still = new Set(remaining.map(sessionKeyId));
    for (const key of fresh) if (!still.has(sessionKeyId(key))) pending.delete(sessionKeyId(key));
    try { assertActive(); } catch { for (const key of remaining) pending.delete(sessionKeyId(key)); return; }
    scheduleOrphanFollowUp(dependencies, registry, remaining, attempt + 1);
  }, ORPHAN_FOLLOW_UP_DELAYS_MS[attempt]!).unref?.();
}

/** Timers armed inside a pass outlive it. A real timer inherits the pass's
    read budget through async context, so each callback starts outside it and
    the work it starts carries its own deadline. */
function scheduleOutsidePass(dependencies: StructuredStartupDependencies): NonNullable<StructuredStartupDependencies["schedule"]> {
  const schedule = dependencies.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  return (callback, delayMs) => schedule(() => startupReadBudget.exit(() => outsideStartupWork(callback)), delayMs);
}

function scheduleDeferredStartupReprobe(
  dependencies: StructuredStartupDependencies,
  registry: AgentRegistry,
  state: DeferredStructuredStartup,
): void {
  if (state.probeScheduled) return;
  state.probeScheduled = true;
  const schedule = scheduleOutsidePass(dependencies);
  schedule(() => {
    /* A later pass replaced this deferral; its own timer carries it. */
    if (deferredStartup !== state) return;
    state.probeScheduled = false;
    try { dependencies.assertActive?.(); } catch { return; }
    return reprobeDeferredStructuredStartup(dependencies, registry, state);
  }, state.delayMs).unref?.();
}

/** What the rows held for their restart cut evidence look like now: whether
    any of them can be decided, and whether any stamp moved since the last
    probe. Local reads only. */
async function probeHeldRestartCutRows(
  dependencies: StructuredStartupDependencies,
  registry: AgentRegistry,
  state: DeferredStructuredStartup,
): Promise<{ decidable: boolean; moved: boolean; queuedDelivery: boolean }> {
  // This probe decides whether to schedule a new pass. Read only its held
  // rows; every effect in that pass still revalidates current ownership.
  const snapshot = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
  await forEachStartupBatch([...state.held], async ([key, stamp]) => {
    const engine = key.slice(0, key.indexOf(":"));
    if (engine !== "claude" && engine !== "codex") throw new Error("invalid held startup host");
    const selected = startupHostSnapshot(registry, { engine, sessionId: stamp.sessionId }, true);
    for (const collection of ["entries", "conversations", "conversationAliases", "memberships"] as const) {
      Object.assign(snapshot[collection], selected[collection]);
    }
  });
  for (const id of Object.keys(snapshot.conversations)) {
    for (const delivery of registry.pendingDeliveries(id as ViewerConversationId)) snapshot.heldDeliveries[delivery.id] = delivery;
  }
  const interruptions = dependencies.interruptions ? dependencies.interruptions.list()
    : await readInterruptionObligations(interruptionObligationDirectory(registry.filename), { signal: dependencies.signal });
  dependencies.signal?.throwIfAborted();
  dependencies.assertActive?.();
  const recognition = await restartCutTargets(
    registry,
    (dependencies.orchestratorSeats ?? activeOrchestratorSeats)(),
    interruptions,
    new Set(state.held.keys()),
    dependencies.readHostTurnRecord ?? readHostTurnRecord,
    snapshot,
  );
  let moved = false;
  const unsettledLiveRows = new Set<string>();
  for (const [key, stamp] of state.held) {
    const entry = snapshot.entries[key];
    const owner = entry?.structuredHost?.process;
    if (owner && processIdentityMayOwn(owner) && !recognition.settled.has(key)) unsettledLiveRows.add(key);
    const value = entry ? currentRestartCutStamp(stamp, entry) : "gone";
    if (value === stamp.value) continue;
    moved = true;
    state.held.set(key, { ...stamp, value });
  }
  const heldPaths = new Set([...state.held.values()].map((stamp) => stamp.path));
  const heldConversationIds = new Set<string>();
  for await (const conversation of startupConversationRows(snapshot)) {
    if (heldPaths.has(conversation.generations.at(-1)?.path ?? "")) heldConversationIds.add(registry.canonicalConversationId(conversation.id));
  }
  return {
    // A surviving engine can keep working after its Viewer exits. Let its
    // terminal evidence, death, or the existing stable-evidence retry cap
    // trigger adoption instead of replaying startup between its tool calls.
    decidable: [...state.held.keys()].some((key) => !recognition.undecided.has(key) && !unsettledLiveRows.has(key)),
    moved,
    queuedDelivery: hotRegistryRows(snapshot, "heldDeliveries").some(([, delivery]) =>
      (delivery.state === "held" || delivery.state === "assigned" || delivery.state === "delivery-uncertain")
        && heldConversationIds.has(registry.canonicalConversationId(delivery.conversationId))),
  };
}

/** The re-probe reads the deferred evidence alone: the pipeline's survivor
    identities and record, and the ledger and transcript of each row held for
    its restart cut. It reruns the adoption pass only when the pipeline
    evidence no longer fences everything it fenced before, or a held row can
    now be decided; that pass decides the row before its adoption step. A held
    stamp that moved brings the next probe after one second, and the delay
    doubles only while nothing moves. Once it has reached its cap with nothing
    moving, pending work adopts a row that still cannot be decided, and nothing
    is recorded for it. Nothing else about the boot is repeated while a stray
    process merely stays alive. */
async function reprobeDeferredStructuredStartup(
  dependencies: StructuredStartupDependencies,
  registry: AgentRegistry,
  state: DeferredStructuredStartup,
): Promise<void> {
  let unchanged = true;
  try {
    if (state.conversationIds.size > 0 || state.fencedReceipts > 0) {
      const evidence = dependencies.pipelineEvidence ? dependencies.pipelineEvidence(registry)
        : await withStartupRowScope(registry, state.fencedReceipts ? null : new Set(state.hostKeys),
          () => pipelineStartupEvidence(registry));
      unchanged = [...state.conversationIds].every((id) => evidence.deferred.has(id))
        && (!state.fencedReceipts || fencedPendingSpawnReceipts(registry, evidence.deferred).length >= state.fencedReceipts);
    }
  } catch (error) {
    console.error("[structured hosts] deferred pipeline evidence probe failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  let held = { decidable: false, moved: false, queuedDelivery: false };
  /* With no row held this stays one synchronous step, as it was. */
  if (state.held.size > 0) {
    try {
      held = await probeHeldRestartCutRows(dependencies, registry, state);
    } catch (error) {
      console.error("[structured hosts] held restart cut evidence probe failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (deferredStartup !== state) return;
  const atCap = state.held.size > 0 && !held.moved && state.delayMs >= DEFERRED_STARTUP_REPROBE_MAX_MS;
  const admitPendingWork = atCap && (!state.capAdmitted || held.queuedDelivery);
  if ((!state.checkpoint || state.conversationIds.size > 0) && unchanged && !held.decidable && !admitPendingWork && state.retryHostKeys.size === 0) {
    state.delayMs = held.moved
      ? DEFERRED_STARTUP_REPROBE_INITIAL_MS
      : Math.min(state.delayMs * 2, DEFERRED_STARTUP_REPROBE_MAX_MS);
    scheduleDeferredStartupReprobe(dependencies, registry, state);
    return;
  }
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  try {
    await startStructuredHostPass(dependencies, new Set(state.hostKeys), atCap, false, state);
    startupDiagnostic("error", "[structured hosts] deferred adoption pass completed", {
      rows: state.hostKeys.length, durationMs: durationMs(),
    });
  } catch (error) {
    console.error("[structured hosts] deferred adoption pass failed; re-probing", {
      rows: state.hostKeys.length, durationMs: durationMs(),
      error: error instanceof Error ? error.message : String(error),
    });
    if (deferredStartup === state) {
      state.delayMs = Math.min(state.delayMs * 2, DEFERRED_STARTUP_REPROBE_MAX_MS);
      scheduleDeferredStartupReprobe(dependencies, registry, state);
    }
  }
}

export function structuredStartupHosts(): readonly AdoptedStructuredHost[] {
  return adoptedHosts;
}

/** Quiesced startup may have created hosts before reaching controller
 * registration. They belong to this boot and must also cross the release
 * boundary before its mirror acknowledgement. External workers never enter
 * these retained handle sets.
 *
 * Such a host can be running a turn — its engine outlived the previous Viewer
 * — or waiting on background work, so the release records the continuation
 * it owes first, exactly as the published path does (#1835). A host whose
 * record fails is left running and the failure is reported. */
export async function releaseUnpublishedStartupHostsForDemotion(
  options: DemotionInterruptionOptions = {},
): Promise<void> {
  const registry = agentRegistry();
  const unpublished = retainAdoptedHosts(adoptedHosts, retryAdoptedHosts)
    .filter((item) => !hasStructuredDeliveryHost(item.key));
  const released = new Set<string>();
  const outcomes = await Promise.allSettled(unpublished.map(async ({ key, host }) => {
    if (key.engine === "claude") {
      await releaseClaudeHostForDemotion(registry, key, host, options, async () => {
        await withHostStopOrigin({ path: "deploy-cut", operationId: options.boundary ?? sessionKeyId(key) }, () => host.release());
        await flushStructuredHostPersistence(host);
        forgetReleasedStartupHost(host);
      });
      released.add(sessionKeyId(key));
      return;
    }
    if (await detachCodexHostForViewerRestart(registry, key, host)) { released.add(sessionKeyId(key)); return; }
    const state = await host.health();
    try {
      await handOverHostForDemotion(registry, key, state, options, () => host.health());
    } catch (error) {
      console.error("[viewer release] interrupted turn could not be recorded; leaving its unpublished host running", {
        hostKey: sessionKeyId(key), error,
      });
      throw error;
    }
    await withHostStopOrigin({ path: "deploy-cut", operationId: options.boundary ?? sessionKeyId(key) }, () => host.release());
    await flushStructuredHostPersistence(host);
    released.add(sessionKeyId(key));
  }));
  /* A released handle is gone for good: no later pass in this process may
     retain or publish it. */
  const kept = (item: AdoptedStructuredHost) => !released.has(sessionKeyId(item.key));
  adoptedHosts = adoptedHosts.filter(kept);
  retryAdoptedHosts = retryAdoptedHosts.filter(kept);
  const failures = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
  if (failures.length) throw new AggregateError(failures, "unpublished startup hosts did not quiesce");
}

/** Every structured host this Viewer holds crosses the release boundary:
 * the ones startup adopted but had not published, then the published ones.
 * Both steps always run. A host the first step could not hand over must not
 * keep the published hosts from recording what they are owed and being
 * released — left running, the successor's adoption would end their engines
 * as orphans with no obligation on record (#1835). */
export async function releaseStructuredHostsForViewerDemotion(
  options: DemotionInterruptionOptions = {},
): Promise<void> {
  const failures: unknown[] = [];
  for (const step of [releaseUnpublishedStartupHostsForDemotion, releaseStructuredDeliveryHostsForDemotion]) {
    try {
      await step(options);
    } catch (error) {
      failures.push(error);
    }
  }
  try { await drainRuntimeEventSyncs(); } catch (error) { failures.push(error); }
  if (failures.length) throw new AggregateError(failures, "structured hosts did not all cross the release boundary");
  startupPasses.delete(agentRegistry());
}
