import { isWorkerGrant, isWorkerHold, type WorkerGrant, type WorkerHold } from "@/lib/state/workerPolicy";
import { DEPLOY_ADMISSION_BUDGET_MS } from "@/lib/runtime/admissionBudget";
import { RECENT_LAUNCH_MS } from "@/lib/accounts/migration/quotaPolicy";
import { DEPLOYER_GRANT_TTL_MS, normalizeDeployerGrant, type DeployerGrant, type DeployerGrantApproval } from "@/lib/orchestrator/deployerGrant";
import { copyWindows } from "@/lib/decisions/operatorWords";
import { measureRegistryRead } from "./registryReadPerformance";
import { proveSetupExit, validSetupScope, type SetupExitProof, type SetupScope } from "./setupTreeProof";
import { incomingDeliveryOutcome, normalizeIncomingDeliveryHealth, type IncomingDeliveryHealth } from "@/lib/runtime/incomingDeliveryHealth";
import { invalidateAgentState } from "@/lib/agentState/invalidation";
import type { AgentProjection, AgentStateJournal, AgentStateMetrics, AgentStateMetricsRow } from "@/lib/agentState/model";
import { agentStateMetricsForStorage, emptyAgentStateMetrics, validNativePromptAnchor } from "@/lib/agentState/model";
import { copyAgentStateRow, normalizeAgentStateMetrics, normalizeAgentStateRows } from "@/lib/agentState/store";
import { normalizeViewerMcpObservation, type ViewerMcpObservation } from "@/lib/runtime/engineHost";
import { differentKernelBoot, recordedAgentScope, recordedScopeProcess, normalizeAgentScope, sameAgentScope, type AgentScopeIdentity } from "@/lib/runtime/agentScope";
import { registryWriterDetail } from "./registryWriter";
import { STRUCTURED_CLAIM_PREFIX, structuredClaimIdentity } from "./structuredClaimIdentity";
import { normalizeCleanerSandboxObservation, type CleanerSandboxObservation } from "./cleanerLaunchPolicy";
import { assertMemberLaunchAllowed, memberLaunchRevocationId } from "@/lib/team/memberLaunchAuthority";
import { worktreeProtection, type WorktreeProtection } from "./worktreeProtection";
import { agentSignalDomainAlive, normalizeAgentSignalDomain, normalizeSignalBoundaryOff, type AgentSignalDomain, type SignalBoundaryOff } from "@/lib/runtime/agentSignalSandbox";
import { liveRootSession } from "@/lib/root/adopt";
import { hostExitWriterPending, readHostExit, reclaimHostExit, type HostExitRecord } from "@/lib/runtime/hostExit";
import { StateLockDeferredError, stateLockAttempt, stateLockDeferral, waitForStateLock } from "@/lib/state/lockWait";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { performanceSpans } from "@/lib/performanceSpans";
import { recordRetirementSample, RETIREMENT_CYCLE_BATCHES } from "./registryArchiveRetirement";
import { forEachCooperatively, yieldToRuntime } from "@/lib/cooperative";
import { normalizeHostMemory, type HostMemoryState } from "@/lib/runtime/agentMemoryState";
import { structuredSetupStartedAt } from "@/lib/runtime/admissionBudget";
import { normalizeHostEndCause, type HostEndCause } from "@/lib/runtime/hostEndCause";
import { recordBlockingWait, withWaitCorrelation, currentWaitCorrelation, type BlockingWaitCorrelation } from "@/lib/blockingWaits";
import crypto from "node:crypto";
import { parseRuntimeIdleKillFence } from "@/lib/runtime/commands";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, types } from "node:util";

import { statePath } from "@/lib/configDir";
import { stagedLaunchRecovery } from "@/lib/runtime/stagedRecovery";
import { deepFreeze } from "@/lib/deepFreeze";
import { assertNotOperatorStateUnderTest, assertStateStartupMutation, mayRunStateStartupMutation, MCP_PROBE_READ_ONLY_ENV } from "@/lib/stateOwnership";
import { hotStateWriterRevision, withHotStateAuthorityAttempt } from "@/lib/state/hotStateAuthority";
import { writeJsonDurablyIfCurrent } from "@/lib/state/durableJson";
import { assertStateMutationAllowed, stateMutationActivationOpen } from "@/lib/state/stateMutationBarrier";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import {
  bootEpochProvesExit,
  captureProcessIdentity,
  kernelBootedAfter,
  processIdentityMayOwn,
  processIdentityStatus,
  sameRecordedProcessIdentity,
  systemBootEpoch,
  type ProcessIdentity,
} from "@/lib/processIdentity";
import { procBackend } from "@/lib/proc";
import { durableSemanticTitle, firstMeaningfulPromptLine, SPAWN_TITLE_REQUIRED_ERROR } from "@/lib/title";
import { ACCOUNT_MUTATION_ADMISSION_WAIT_MS, AccountMutationBusyError, withAccountMutationLock, withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { claudeAccountsRoot, legacyClaudeHome, sharedClaudeProjectsRoot } from "@/lib/accounts/claude";
import { accountMutationHeld } from "@/lib/accounts/accountMutationContext";
import { readRetiredAccountIds, retiredAccountIds } from "@/lib/accounts/accountsStore";
import { noteWriterAdmitted } from "@/lib/state/admissionWitness";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import type { CarrierSource } from "@/lib/accounts/projectAccountsView";
import { accountProjectBindings, projectAccountRefusalDetail } from "@/lib/accounts/projectBindings";
import { admitAutomaticAccountTarget, placedAccountHolds } from "@/lib/accounts/projectSelection";
import {
  emptyLaunchProfile,
  DELIVERY_ATTEMPT_LIMIT,
  normalizeProjectOwnership,
  validExplicitProject,
  type AutoBalancePolicy,
  type ConversationMigration,
  type ConversationProjectOwnership,
  type DurableQuotaObservation,
  type HeldDelivery,
  type HeldDeliveryCommand,
  type HeldDeliveryCommandInput,
  type LaunchProfile,
  type MigrationEngine,
  type MigrationIntent,
  type MigrationOrigin,
  type MigrationStopSweep,
  type NativeGeneration,
  type ProviderReceipt,
  sameProviderReceiptOutcome,
  type TurnState,
  type ViewerConversationId,
} from "@/lib/accounts/migration/contracts";
import {
  NOT_CARRIED_DELIVERY_REASONS,
  MIGRATION_DELIVERY_CANCELLATION_PREFIX,
  migrationIntentCanEnroll,
  ROLLED_BACK_MIGRATION_DELIVERY_REASON,
  rolledBackMigrationOwnsDelivery,
  STOPPED_MIGRATION_DELIVERY_REASON,
} from "@/lib/accounts/migration/intentLiveness";

import type { AgentEngine, ResumeSpec } from "./cli";
import {
  IDENTITY_WAVE_MIGRATION,
  applyIdentityWaveMigration,
  stampOrchestratorLineage,
  type IdentityWaveMigrationInput,
  type IdentityWaveMigrationResult,
  type IdentityWaveSeat,
} from "./identityWaveMigration";
import { mcpServersForStoredSession, reboundAssembledMcpGrants, reboundEntryMcpGrant, reboundStoredMcpGrants, storedTelegramSeatGrantFor, type McpGrantPolicy } from "./mcpAllowlist";
import {
  accountHasLiveSessions, conversationIsLive, entryIsLive, liveAccountConversationIds, livenessProbe, receiptIsLive,
  staleUndeliverableHeldDeliveryIds, uncertainDeliveryPastGrace, type AccountLivenessOptions,
} from "./accountLiveness";
import { loadSpawnNestingPolicy } from "./nestingPolicy";
import { readOnlyRoleProfile } from "./readOnlyRole";
import {
  SpawnAdmissionError,
  isSpawnDeniedRole,
  nestingDepthGuidance,
  resolveSpawnOrigin,
  reviewerOriginSpawnGuidance,
  type SpawnOrigin,
  type SpawnRejection,
} from "./spawnAdmission";
import { roleIsClean } from "@/lib/memory/eligibility";
import { normalizeAgentMemoryCap, type AgentMemoryCap } from "@/lib/runtime/agentMemoryConfig";
import { applyOperatorMemorySelector, operatorRootConversation } from "@/lib/memory/operatorMemory";
import { sessionKeyFromTranscript, sessionKeyId, type SessionKey } from "./sessionKey";
import {
  defaultRegistrySqliteFilename,
  isDeprecatedRegistryBackendMode,
  publishedRegistryBackendMode,
  publishRegistryBackendIdentity,
  registryBackendModeFromEnvironment,
  REGISTRY_BACKEND_ENV,
  resolveRegistryBackend,
  type RegistryBackendMode,
  type RegistryBackendResolution,
} from "./registryBackendIdentity";
import {
  ANTIGRAVITY_AGENT_STATES_ACCESS,
  ANTIGRAVITY_JSON_STATES,
  antigravityStatesHandleForRecord,
  registryConversationForStorage,
  registryEntryForStorage,
  type AntigravityAgentStatesMutable,
  type AntigravityAgentStatesView,
  SqliteAgentRegistryStore,
  registryCollectionPage, type RowCollection,
  registryRowKeys, registryRowsMatching, registryHotKeysMatching, registryKeysMatching, registryKeysMatchingBounded, registryOpenDeliveryKeys, registryHasDeliveryPredecessor, registryHasLookupIndex, registryConversationsForPath, registryHasPathIndex, registryKeysMentioning,
  registryConversationsForEntryKey, registryConversationKeysForEntryKey, registryHasEntryKeyIndex,
  sqliteRegistryStoreImported, registryLivenessRows, hotRegistryRows, type StartupFallbackSweep, type SpawnMarkerBackup, SpawnMarkerBackupChangedError,
  type RegistryDeliveryCompactionChanges,
  type RegistrySnapshotPreparationOptions, type NativeCallerArtifactPreparationOptions,
  type SqliteRegistryReplacement,
  type SqliteRegistrySnapshot,
} from "./sqliteRegistryStore";
import { structuredTerminationDecision } from "./structuredTerminationDecision";
import { identityMaterializationFence } from "./identityMaterialization";
import type { ResumePaneRecord } from "@/lib/resumePanesFile";
import { DELIVERY_REASON_LIMIT, normalizeRuntimeDeliveryFailure, type RuntimeDeliveryFailure, type RuntimeDeliveryMode } from "@/lib/runtime/contracts";
import { parseMessageOrigin, sameMessageOrigin } from "@/lib/runtime/messageOrigin";
import { normalizePendingPermissions, normalizePendingQuestions, normalizePendingToolUses, type PendingPermissionRequest, type PendingQuestionRequest, type PendingToolUse } from "@/lib/runtime/permissionRequests";
import type { ProviderRetryEvidence } from "@/lib/runtime/engineHost";
import { sendFailureNoticeOpen } from "@/lib/runtime/sendFailureNotice";
import { DELIVERY_NEVER_HANDED_OVER } from "@/lib/runtime/unverifiedDeliveryReasons";
import { assertStructuredTextEnvelope, parseStructuredImageRefs, structuredContent, type StructuredImageRef } from "@/lib/runtime/structuredContent";
import { admitRecoveredLaunch, admitReservedLaunch, productionLaunchMembershipPorts, settleFailedLaunch } from "@/lib/tasks/launchMembership";
import { proactiveConversationTaskIds, proactiveConversationContext } from "@/lib/tasks/proactiveExecution";
import { loadTasksByIds } from "@/lib/tasks/store";
import type { JournaledDeliveries } from "@/lib/lifecycle/journal";
import type { LifecycleDelivery } from "@/lib/lifecycle/projector";
import type { LaunchFailureReporting } from "@/lib/tasks/launchFailureReporting";

export type AgentHostStatus = "starting" | "live" | "idle" | "handoff" | "unhosted" | "dead";

const STRUCTURED_CLAIM_REFUSALS = ["missing-entry", "adoption-pending", "missing-host", "work-settled",
  "termination-survivors", "signal-domain", "agent-scope", "unhosted", "live-native", "writer-owned", "archived-writer"] as const;
export type StructuredHostClaimRefusal = typeof STRUCTURED_CLAIM_REFUSALS[number];

/** Optional per-attempt output, filled at the branch that refuses the claim. */
export interface StructuredHostClaimDecision { refusal: StructuredHostClaimRefusal | null }

const STRUCTURED_TERMINATION_CALLERS = ["claude-adoption", "codex-adoption", "startup-demotion", "terminal-recovery"] as const;
export interface StructuredTerminationDecisionContext {
  caller: typeof STRUCTURED_TERMINATION_CALLERS[number];
  claimRefusal: StructuredHostClaimRefusal | null;
}

export type { ProcessIdentity } from "@/lib/processIdentity";

/** Receipt of one captured termination tree, enough to undo exactly that write. */
export interface StructuredTerminationCapture {
  /** Identities this capture added; ones an earlier capture retained are not listed. */
  added: ProcessIdentity[];
  /** Whether the row carried the survivor field at all before this capture. */
  retainedField: boolean;
  previousUpdatedAt: string;
  updatedAt: string;
  /** The capture fence this write stamped on the row, and the one it replaced. */
  captureId: string;
  previousCaptureId: string | null;
}

export interface TmuxHostEvidence {
  kind: "tmux";
  endpoint: string;
  server: ProcessIdentity;
  paneId: string;
  panePid: ProcessIdentity;
  windowName: string;
  agent: ProcessIdentity;
  argv: string[];
}

export interface StructuredHostColumns {
  /** Stable launcher installation identity, retained around a launcher restart. */
  installId?: string;
  /** Detached transport helpers whose lifetime follows the native host. */
  supportProcesses?: readonly ProcessIdentity[];
  viewerMcp?: ViewerMcpObservation;
  exitProcess?: ProcessIdentity;
  signalDomain?: AgentSignalDomain;
  /** Why this host's engine runs without the signal boundary, if it does. */
  signalBoundary?: SignalBoundaryOff;
  memory?: HostMemoryState;
  scope?: AgentScopeIdentity;
  /** Why the recorded host ended (#2790); kept with the terminal row. */
  ended?: HostEndCause;
  kind: "codex-app-server" | "claude-broker" | "copilot-acp" | "antigravity-acp";
  endpoint: string;
  process: ProcessIdentity | null;
  eventCursor: number;
  protocolVersion: string | null;
  writerClaimEpoch: number;
  activeTurnRef: string | null;
  attentionVerified?: boolean;
  agentStateAttention?: { pending: string[]; unverified: boolean };
  agentStateTurnStartedAt?: number | null;
  agentStateNativeTurnId?: string | null;
  agentStateNativePromptOrdinal?: number | null;
  agentStateNativePromptAnchor?: import("@/lib/agentState/model").NativePromptAnchor | null;
  pendingAttention: string[];
  /** The pending attentions that are tool permission requests (#2215). */
  pendingPermissions?: PendingPermissionRequest[];
  pendingQuestions?: PendingQuestionRequest[];
  /** The pending attentions that are native questions or plans, with the
      transcript tool use each answers. */
  pendingToolUses?: PendingToolUse[];
  /** The provider retry the engine reported for the open turn (#2215). */
  providerRetry?: ProviderRetryEvidence | null;
  activeFlags: string[];
  /** Writer epoch that announced a release hand-off. Incumbent state writes at
      this epoch retain the marker; only a later claimant can complete it. */
  releaseHandoffClaimEpoch?: number;
}

export { structuredClaimIdentity };

function structuredClaimOwner(identity: ProcessIdentity): string {
  // Upgrade only our own verified token; never stamp a foreign legacy identity
  // with this process's boot domain. Every comparison uses this same encoder.
  if (!identity.bootEpoch && identity.pid === process.pid) {
    const current = captureProcessIdentity(process.pid);
    if (current.startIdentity !== null && (identity.startIdentity === null || identity.startIdentity === current.startIdentity)) identity = current;
  }
  return `${STRUCTURED_CLAIM_PREFIX}${JSON.stringify(identity)}`;
}

/** Indexed by generation; cleanup custody survives any change of claimant. */
export function unfinishedStructuredAdoption(file: RegistryFile, key: SessionKey): boolean {
  return registryRowsMatching(file, "receipts", "key.sessionId", key.sessionId).some(receipt =>
    receipt.key?.engine === key.engine && receipt.hostSetup?.adoptionClaimEpoch !== undefined
      && !receipt.hostSetup.cleanupConfirmed);
}

/** Immutable tmux facts captured before readiness polling can expose a new
    pane to the observer. They are the only durable correlation between a
    launch receipt and an externally observed host. */
export interface TmuxSpawnBinding {
  endpoint: string;
  server: ProcessIdentity;
  paneId: string;
  panePid: ProcessIdentity;
  /** Current human-readable coordinates at creation time. */
  display?: string;
  /** Stable actuation target. Normalization upgrades legacy coordinates to paneId. */
  target: string;
}

export interface AgentRegistryEntry {
  key: SessionKey;
  artifactPath: string;
  cwd: string;
  accountId: string | null;
  launchProfile?: LaunchProfile;
  status: AgentHostStatus;
  /** Always null: the column a pane host used to occupy in stored rows. */
  host: null;
  /** The agent process of the pane host a stored row named. While it runs it
      may still write this transcript, so no host is started beside it. */
  paneAgent?: ProcessIdentity;
  structuredHost?: StructuredHostColumns | null;
  /** Original identity retained after the host columns are retired. */
  hostExitProcess?: ProcessIdentity;
  /** Replaced natives whose independent waiter has not completed yet. */
  pendingHostExits?: { process: ProcessIdentity; launchId: string | null }[];
  previousHostExit?: HostExitRecord;
  /** Exact process identities left alive by a partial structured-host kill. */
  structuredTerminationSurvivors?: ProcessIdentity[];
  /** Names the newest capture of those identities. A capture withdrawn after
      a later one re-captured them leaves them to that later stop. */
  structuredTerminationCaptureId?: string;
  claimEpoch: number;
  claimOwner: string | null;
  pendingAction: "spawn" | "resume" | "handoff" | null;
  structuredHostOperationId?: string | null;
  /** A receiptless boot claim has not granted native exec yet. */
  workerPreparation?: { grant: string; epoch: number };
  /** Migration or stage replacement revoked this generation's writer. Its original custody stays
      recorded until native teardown has accounted for the process tree. */
  structuredWriterRetired?: true;
  updatedAt: string;
}

export interface StructuredHostCustody {
  claimEpoch: number;
  claimOwner: string | null;
  writerClaimEpoch: number | null;
  process: Readonly<ProcessIdentity> | null;
}

function hasCompleteProcessIdentity(identity: ProcessIdentity | null): identity is ProcessIdentity & {
  startIdentity: string;
  bootEpoch: string;
} {
  return identity !== null
    && Number.isSafeInteger(identity.pid)
    && identity.pid > 0
    && typeof identity.startIdentity === "string"
    && identity.startIdentity.length > 0
    && typeof identity.bootEpoch === "string"
    && identity.bootEpoch.length > 0;
}

/** Durable input for a quota-delayed pin or a direct structured admission.
    The account is the one already admitted; retaining it does not add a pin.
    Payload, retry deadline and card copy are published atomically. */
export interface QueuedPinnedSpawn {
  version: 1;
  /** Present for direct structured admission, including unpinned accounts.
      Absolute and retained across owner exits and all retry generations. */
  admissionDeadlineAt?: string;
  lastAdmissionError?: string;
  /** A degraded pin keeps accountId as routing authority while this generation
      uses the already-admitted fallback. Legacy queues launch on accountId. */
  launchAccountId?: string;
  retryAt: string;
  accountId: string;
  locale: "en" | "uk";
  spec: ResumeSpec & { launchProfile: LaunchProfile };
  "prompt": string;
  imageRefs: StructuredImageRef[];
  parentArtifactPath: string | null;
  pipelineSourceConversationId: ViewerConversationId | null;
}

export interface SpawnReceipt {
  workerGrant?: WorkerGrant;
  workerHold?: WorkerHold;
  contextDelivery?: import("./startContext").ContextDelivery;
  /** A reservation becomes wakeable when its structured launch payload commits. */
  operatorLaunchWake?: { project: string; state: "reserved" | "pending" | "recorded" };
  /** Immutable invented-task custody, independent from editable membership. */
  proactiveTaskIds?: string[];
  /** Terminal native evidence retained with this launch, including an open
      pipeline attempt whose session row has since acquired another host. */
  hostExit?: HostExitRecord;
  memoryCap?: AgentMemoryCap;
  launchId: string;
  /** Client-owned idempotency key. Legacy callers leave this null. */
  clientAttemptId: string | null;
  /** The authenticated MCP control request that reserved this launch. */
  mcpDispatchId?: string;
  workerProject?: string;
  workerAuthority?: string;
  /** Controller provenance for a scheduled Cleaner launch, derived by the
      spawn route from its durable run record and retained for recovery. */
  scheduledCleanerRunId?: string;
  /** SHA-256 of the public launch shape. Prompt/image contents never enter this identity field. */
  requestDigest: string | null;
  /** The identity wave replaced this receipt's generic launch title. */
  identityWaveTitleBackfill?: true;
  /** Active orchestrator identity captured while an accepted launch still has
      only its reserved conversation id. Settlement consumes it once. */
  pendingOrchestratorSeatIdentity?: IdentityWaveSeat | null;
  /** Launch transport fixed when the idempotent reservation is created. */
  transport: "tmux" | "structured" | null;
  /** Process that owns pre-host structured admission. A replacement may take
      this fence only after the recorded process identity is no longer live. */
  admissionOwner: ProcessIdentity | null;
  /** One-way binding for the caller credential injected into this worker. */
  spawnCapabilityDigest: string | null;
  /** A migration host can identify itself while its predecessor still serves.
      Promoted only in the transaction that commits this operation. */
  pendingSpawnCapability?: { operationId: string; digest: string } | null;
  /** Viewer MCP transport selected for this launch, after HTTP admission. */
  viewerMcpTransport?: "stdio" | "http" | null;
  /** Reserved at receipt birth so path discovery cannot choose the identity. */
  conversationId: ViewerConversationId;
  purpose: "launch" | "migration-successor" | "resume-successor";
  /** Staged supersedence intent (issue #383). The durable predecessor edge
      commits only when this receipt settles, so a failed spawn never hides
      its predecessor behind a dead link. */
  supersedes: { conversationId: ViewerConversationId; reason: SupersedenceReason } | null;
  /** Generation current when a resume receipt was created. A completed
      source observation may advance from this path exactly once. */
  resumeSourcePath: string | null;
  /** Disk-backed Codex session metadata can recover this receipt after its
      pane disappears before transcript discovery completes. */
  pathCorrelation: { cwd: string; startedAt: string } | null;
  engine: AgentEngine;
  cwd: string;
  accountId: string | null;
  /** An explicit launch account is a durable routing authority for this
      conversation. The selected engine account remains a fallback for
      receipts without this marker. */
  accountPin: boolean;
  parentConversationId: ViewerConversationId | null;
  /** How the durable parent was attributed (#341): an explicit selector in the
      request body, or inference from the authenticated caller conversation.
      Null for roots and for receipts persisted before attribution existed. */
  parentSource: "explicit" | "inferred-caller" | null;
  /** Admission-attested explicit Telegram grant from an operator seat. */
  telegramSeatGrant?: boolean;
  /** Authority to deploy one commit for the life of this launch. */
  deployGrant?: DeployerGrant | null;
  createdAt: string;
  /** Runtime admission acknowledged; the host's setup ceiling starts here. */
  hostSetupStartedAt?: string;
  /** The exact pre-host writer boundary refused before setup admission. Kept
      with the receipt so journal compaction cannot erase this no-effect proof. */
  preHostWriterRefusal?: true;
  /** A pipeline snapshot check refused this reservation before native dispatch. */
  snapshotRefusedBeforeDispatch?: true;
  stageSetupRefusedBeforeDispatch?: true;
  /** Pre-session custody. `preparing` proves no engine exec was admitted;
      `executing` without process evidence remains an uncertain launch. */
  hostSetup?: {
    phase: "preparing" | "executing";
    processes: ProcessIdentity[];
    cleanupConfirmed?: true;
    /** Cleanup failed; reconciliation must retain the captured process identities. */
    cleanupIncomplete?: true;
    /** A tree could not be captured; a later dead-root check cannot replace it. */
    cleanupTreeUnverified?: true;
    /** Descendants captured before cleanup can orphan them from their setup roots. */
    cleanupSurvivors?: ProcessIdentity[];
    /** PIDs whose identity could not be captured; stay fenced while any PID exists. */
    cleanupUnresolvedPids?: number[];
    /** Actual native membership observed during setup, before cleanup. */
    cleanupScope?: SetupScope;
    /** Roots covered by a pre-termination snapshot, verified stop or
        subsequent proof of whole-tree exit. */
    cleanupCovered?: ProcessIdentity[];
    execPermitGranted?: true;
    execProcessRecorded?: true;
    /** Reaped waiters whose owner never published permission to start. */
    startWithheld?: ProcessIdentity[];
    /** Guarded fallback roots verified gone before any native exec ACK was attempted. */
    execAckWithheld?: ProcessIdentity[];
    adoptionClaimEpoch?: number;
    /** Unstaged resume owns the predecessor's writer until cleanup settles. */
    resumeClaimEpoch?: number;
  };
  /** Revocation tombstone observed by the admission writer. Legacy means none. */
  memberRevocationId?: string | null;
  state: "starting" | "pane-bound" | "host-verified" | "prompt-delivered" | "path-pending" | "completed" | "failed" | "conflicted";
  artifactPath: string | null;
  /** Tracks whether inventory has ever materialized the reserved artifact. */
  artifactLifecycle: "pending" | "materialized";
  key: SessionKey | null;
  pane: TmuxSpawnBinding | null;
  verifiedHost: TmuxHostEvidence | null;
  target: string | null;
  completionMode: "route-completed" | "observed-completed" | "route-recovered" | null;
  error: string | null;
  /** Role preset id of the launched agent (#393). Null for legacy and
      role-less launches; successor receipts carry the conversation's value. */
  agentRole: string | null;
  /** Delegation depth computed at admission (#393): 0 for operator/external
      roots, depth(origin)+1 for agent- and container-origin launches. */
  delegationDepth: number | null;
  /** The spawn_agent caller that asked to hear when this launch's turns end
      (spawn-completion-notice §1). Null on every other launch. */
  launcher?: SpawnLauncher | null;
  /** Admission saw an `operator` origin on this new launch. Absent on every
      other origin, including `external`, and on every successor receipt. */
  operatorOrigin?: true;
  /** Typed terminal admission rejection (#393). Non-null means this receipt
      never launched: no conversation, lineage edge, membership, transcript,
      or process exists for it. */
  rejection: SpawnRejection | null;
  /** A caller already received a pre-acceptance refusal. Keep its reporting
      policy with the failed receipt so recovery cannot announce lost work. */
  failureAnnouncementSuppressed?: true;
  /** Absent on reservations made before receipt-owned failure reporting. */
  failureReporting?: LaunchFailureReporting;
  failureRepairState?: "pending" | "handled";
  /** False only while a newly reserved receipt is waiting for task membership.
      Missing on legacy receipts means their historical admission is complete. */
  membershipAdmitted?: boolean;
  /** Actual disk-cleaner boundary at its latest host start; the requested
      launchProfile remains restricted so every successor probes again. */
  cleanerSandbox?: CleanerSandboxObservation;
  launchProfile: LaunchProfile;
  /** Validated explicit operator project. Becomes durable conversation
      ownership at admission; `launchProfile.project` stays a hint. */
  explicitProject: string | null;
  /** Durable launch DISPLAY payload (issue #614/#615), captured at receipt birth
      — before any deferred delivery admission and before receipt publication — so
      a surface that never ran the composer renders the first user bubble across
      the WHOLE pre-transcript lifecycle: `starting` (before the held delivery
      exists), and the delivered-but-scan-lagged interval after the held-delivery
      text is scrubbed. `prompt` is the operator's RAW draft (user-facing); `echo`
      is the delivered text (scaffold + draft for role launches) — the canonical
      identity the transcript echoes, so the optimistic bubble retires on its real
      message even when display text and delivered text differ. Set only on the
      operator/UI launch path; successor and resume receipts never inherit it. The
      projection stops emitting it in the response that adopts the live transcript. */
  launchDisplay: { prompt: string; images: number; echo: string } | null;
  /** A pinned launch that has not reached account admission yet.
      Null is also the safe normalization of a partial/corrupt legacy write. */
  queuedPinnedSpawn: QueuedPinnedSpawn | null;
  /** Cross-process CAS fence acquired before a failed launch is retried. */
  retryClaim?: { claimId: string; claimedAt: string };
}

interface StructuredSpawnFailureOptions {
  snapshotRefusedBeforeDispatch?: true;
  stageSetupRefusedBeforeDispatch?: true;
  /** A synchronous refusal before acceptance already reached its caller. */
  announce?: boolean;
  retainRegisteredHost?: boolean;
  /** Release this exact owner atomically after its confirmed setup cleanup. */
  releaseSetupOwner?: ProcessIdentity;
  /** Custody observed by the launch owner when the earlier cleanup write was refused. */
  setupCleanupEvidence?: StructuredSetupCleanupEvidence;
  resumeClaimEpoch?: number;
  startingRecovery?: { now: number; timeoutMs: number };
  /** A recovery observation must still hold inside the failure transaction. */
  recoveryFence?: (file: RegistryFile, receipt: SpawnReceipt) => boolean;
}

export interface StructuredSetupCleanupEvidence {
  cleanupScope?: SetupScope;
  refused?: { identity: ProcessIdentity; engine: boolean }[];
  startWithheld?: ProcessIdentity[];
  execAckWithheld?: ProcessIdentity[];
  cleanupIncomplete?: true;
  cleanupTreeUnverified?: true;
  cleanupSurvivors?: ProcessIdentity[];
  cleanupUnresolvedPids?: number[];
  /** Roots a pre-termination snapshot or a verified owned stop covered. */
  cleanupCovered?: ProcessIdentity[];
}

interface DeferredStructuredSpawnFailure {
  launchId: string;
  conversationId: string;
  setupStartedAt: string;
  owner: ProcessIdentity;
  reason: string;
  evidence: StructuredSetupCleanupEvidence;
}

interface StructuredSpawnFailureClaim {
  claimed: boolean;
  receipt: SpawnReceipt | null;
  cleanup: {
    key: SessionKey;
    process: ProcessIdentity | null;
    releaseRegisteredHost: boolean;
  } | null;
}

export interface SpawnLineageEdge {
  childConversationId: ViewerConversationId;
  parentConversationId: ViewerConversationId;
  childSessionKey: SessionKey | null;
  parentSessionKey: SessionKey | null;
  childArtifactPath: string | null;
  parentArtifactPath: string | null;
  kind: "spawn" | "review";
  role: string | null;
  reviewsConversationId: ViewerConversationId | null;
  source: "viewer-spawn" | "engine-native";
  evidence: {
    launchId: string | null;
    clientAttemptId: string | null;
    /** Independent lineage witness for an explicitly granted seat child. */
    telegramSeatGrant?: boolean;
    /** Parent attribution mirrored from the launch receipt (#341). */
    parentSource?: "explicit" | "inferred-caller" | null;
  };
  createdAt: string;
}

/** Where a seat's child discovery stands (#1465): the last lineage edge a
    sweep read, by its key and the insertion order the store assigned it. The
    store pages `row_order` past the anchor, so a child spawned after the sweep
    completed is the next page whatever its key sorts like; and the anchor is
    re-resolved by key on every read, so a renumbered collection is followed
    rather than skipped over. */
export interface SeatChildrenAnchor {
  order: number;
  key: string;
}

export interface SeatChildrenPage {
  file: RegistryFile;
  keys: string[];
  /** The anchor to continue from. Null only when nothing has been read yet. */
  after: SeatChildrenAnchor | null;
  /** High water captured with this page, including during historical bootstrap. */
  latest?: SeatChildrenAnchor | null;
  complete: boolean;
  evidenceGap: boolean;
}

/** Who launched a conversation through spawn_agent, and whether it asked to be
    told when each turn ends (docs/design/spawn-completion-notice.md §1). Set
    only from the server's own caller attribution, never from a request field
    an agent could write, and separate from the lineage parent: a reviewer is
    parented on the work it reviews, yet its launcher is the one waiting. */
export interface SpawnLauncher {
  conversationId: ViewerConversationId;
  notify: boolean;
}

export function normalizeSpawnLauncher(value: unknown): SpawnLauncher | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Partial<SpawnLauncher>;
  return typeof record.conversationId === "string" && record.conversationId.startsWith("conversation_")
    ? { conversationId: record.conversationId as ViewerConversationId, notify: record.notify !== false }
    : null;
}

export interface DurableConversationMembership {
  conversationId: ViewerConversationId;
  kind: "flow" | "pipeline" | "orchestrator";
  containerId: string;
  role: string;
  slot: string;
  stageId: string | null;
  stageOrder: number | null;
  round: number | null;
  parentConversationId: ViewerConversationId | null;
  /** Child runtime captured at adoption admission so pipeline recovery can
      parse the materialized transcript with its owning engine. Pipeline
      stages run Claude or Codex; Copilot is not a stage engine yet. */
  runtime?: {
    engine: Extract<AgentEngine, "claude" | "codex" | "antigravity">;
    model: string | null;
    effort: string | null;
  } | null;
  createdAt: string;
}

export type DurableMembershipInput = Omit<DurableConversationMembership, "conversationId" | "createdAt">;

export interface SpawnRequest {
  /** Project of a direct operator launch, attested by the Viewer. */
  operatorLaunchWakeProject?: string;
  engine: AgentEngine;
  cwd: string;
  transport?: "tmux" | "structured" | null;
  /** Persist the current process as owner of a pre-host actuation. A replay
      may adopt the receipt after this owner exits. */
  ownStartingActuation?: boolean;
  launchProfile?: Partial<LaunchProfile>;
  clientAttemptId?: string | null;
  mcpDispatchId?: string;
  workerProject?: string;
  workerAuthority?: string;
  /** Trusted in-process marker; request bodies cannot set receipt provenance. */
  scheduledCleanerRunId?: string | null;
  requestDigest?: string | null;
  spawnCapabilityDigest?: string | null;
  accountId?: string | null;
  /** True only when the caller explicitly selected accountId. */
  accountPin?: boolean;
  parentConversationId?: ViewerConversationId | null;
  /** Attribution of the resolved parent (#341): explicit request selector or
      inference from the authenticated caller conversation. */
  parentSource?: "explicit" | "inferred-caller" | null;
  /** Requested by the launch route only after it checks the parent seat. */
  telegramSeatGrant?: boolean;
  /** Attested by the spawn route and timestamped when it reserves the receipt. */
  deployGrant?: DeployerGrantApproval | null;
  parentSessionKey?: SessionKey | null;
  parentArtifactPath?: string | null;
  role?: string | null;
  reviewsConversationId?: ViewerConversationId | null;
  /** Explicit operator project intent; validated and admitted as durable
      conversation ownership. Never inferred from sidebar selection. */
  explicitProject?: string | null;
  /** Durable launch DISPLAY payload (issue #614/#615): the operator's raw prompt
      (display), the delivered/scaffolded text (canonical echo identity), and the
      image count. Only the operator/UI launch path supplies it. */
  launchDisplay?: { prompt: string; images: number; echo: string } | null;
  memberships?: DurableMembershipInput[];
  conversationId?: ViewerConversationId;
  purpose?: SpawnReceipt["purpose"];
  /** Predecessor conversation this spawn terminally supersedes (issue #383).
      Staged on the receipt; the durable edge commits at settlement. */
  supersedes?: ViewerConversationId | null;
  supersedesReason?: SupersedenceReason;
  /** A refused stage must lose rehost rights in the same write that
      reserves its replacement. The proof belongs to this admission only. */
  retireStageWriter?: { launchId: string; sessionId: string; path: string; assertCurrent: () => void };
  expectedArtifactPath?: string | null;
  /** Atomic direct-child admission guard for agent-initiated Viewer spawns. */
  liveChildrenCap?: number;
  /** Initiating origin (#393). Agent- and container-origin launches pass
      reviewer-isolation and nesting-depth admission inside the same mutation
      that writes the receipt; operator/external origins are depth-0 roots and
      successor origins are exempt identity-preserving relaunches. */
  origin?: SpawnOrigin;
  /** Explicit task targets of a task-local launch (#1586). Their membership is
      committed at the receipt reservation; a missing target aborts the launch. */
  taskIds?: readonly string[] | null;
  /** The conversation that launched this one through spawn_agent, from caller
      attribution (docs/design/spawn-completion-notice.md §1). Recorded only
      on a structured launch. */
  launcher?: SpawnLauncher | null;
}

export class SpawnChildLimitError extends Error {
  constructor(readonly parentConversationId: ViewerConversationId, readonly cap: number) {
    super(`Agent spawn limit reached: caller ${parentConversationId} already has ${cap} live children (cap: ${cap}). Wait for a child to finish before spawning another helper.`);
    this.name = "SpawnChildLimitError";
  }
}

export type SpawnBeginResult =
  | { kind: "created"; receipt: SpawnReceipt }
  | { kind: "replay"; receipt: SpawnReceipt }
  | { kind: "conflict"; receipt: SpawnReceipt };

export type SpawnSettlement =
  | { kind: "settled"; receipt: SpawnReceipt; entry: AgentRegistryEntry; conversation: RegistryConversation }
  | { kind: "conflict"; receipt: SpawnReceipt; code: "spawn_artifact_conflict" | "spawn_pane_conflict" | "spawn_identity_conflict" };

export type SupersedenceReason = "stage-retry" | "recovery-spawn" | "manual";

export type ConversationReconfigureProfile = Pick<LaunchProfile, "model" | "effort" | "fast" | "serviceTier">;

export interface ConversationReconfigureState {
  operationId: string;
  revision: number;
  /* `cancelled`: a cancel of the switch it owned ended it (#1705); it never applies. */
  status: "applying" | "applied" | "failed" | "cancelled";
  profile: ConversationReconfigureProfile;
  previousProfile: ConversationReconfigureProfile;
  accountId: string | null;
  error: string | null;
  /* A switch that superseded another account's switch keeps the deliveries that migration held (#1705):
     the operation id they stay fenced by, until the migration this switch creates adopts them, or it ends
     without one and re-arms them. While set, no sweep counts them as rolled-back residue. */
  keepsHeldFrom?: string;
}

export interface ConversationReconfigureClaim {
  operationId: string;
  revision: number;
  profile: ConversationReconfigureProfile;
  previousProfile?: ConversationReconfigureProfile;
  accountId?: string;
}

export type ConversationReconfigureClaimResult =
  | { kind: "claimed" | "replayed"; state: ConversationReconfigureState; conversation: RegistryConversation }
  | { kind: "stale"; state: ConversationReconfigureState | null; conversation: RegistryConversation }
  /* The operation was withdrawn before any claim (#1705): nothing was written. */
  | { kind: "withdrawn"; state: ConversationReconfigureState | null; conversation: RegistryConversation };

/**
 * An account switch that failed when a message engaged it (#1846). While it
 * stands the conversation's messages stay queued where they are, and the
 * operator either sends them on the account the conversation runs on or picks
 * another account, whose claim ends the hold.
 */
export interface ConversationSwitchHold {
  operationId: string;
  accountId: string;
  reason: string;
  at: string;
}

/** A queued reconfigure withdrawn before the queue claimed it (#1705). */
export interface ConversationReconfigureWithdrawal {
  operationId: string;
  at: string;
}

export type ConversationReconfigureWithdrawalResult =
  | { kind: "withdrawn" | "replayed"; conversation: RegistryConversation }
  /* The registry already owns the operation: nothing is written. */
  | { kind: "claimed" | "settled"; conversation: RegistryConversation };

/** `replayed`: the same switch was already cancelled at this revision, and nothing is written. */
export type ConversationSwitchCancelResult = { kind: "cancelled" | "replayed"; conversation: RegistryConversation };

/** How many withdrawals a conversation remembers; older operations have long settled in the journal. */
const RECONFIGURE_WITHDRAWAL_LIMIT = 20;

/** Phases in which a migration fences deliveries. */
const IN_FLIGHT_MIGRATION_PHASES: ReadonlySet<ConversationMigration["phase"]> = new Set(["waiting-turn", "requested", "preparing", "successor-starting", "verifying"]);

/** Phases a claimed switch may still be cancelled in: nothing has been created for the successor yet. */
const CANCELLABLE_SWITCH_PHASES: ReadonlySet<ConversationMigration["phase"]> = new Set(["requested", "waiting-turn"]);

export type ConversationReconfigureSettlement =
  | { kind: "settled" | "replayed"; state: ConversationReconfigureState; conversation: RegistryConversation }
  | { kind: "stale"; state: ConversationReconfigureState | null; conversation: RegistryConversation };

/** Terminal cross-conversation supersedence edge (issue #383): a recovery
    spawn or a stage retry replaced this conversation with a successor. Edges
    form chains (out-degree ≤ 1, acyclic) and are projection-only — identity is
    never derived from them, and the predecessor's history stays intact. */
export interface ConversationSupersedence {
  conversationId: ViewerConversationId;
  at: string;
  reason: SupersedenceReason;
}

/** A staged supersedence edge whose chain end was still actively hosted when
    the successor spawn settled (issue #383). The intent is durable — never
    silently discarded — and commits automatically once the predecessor's host
    is gone; an explicit operator fork ("resume here") discards it instead. */
export interface PendingSupersedence {
  predecessorConversationId: ViewerConversationId;
  successorConversationId: ViewerConversationId;
  reason: SupersedenceReason;
  stagedAt: string;
}

/** A conflicting supersedence claim: the predecessor chain already ends at a
    conversation that is still actively hosted. Carries the live chain end so
    callers can answer with a redirect instead of fanning out a second edge. */
export class SupersedenceConflictError extends Error {
  constructor(readonly successorConversationId: ViewerConversationId, message: string) {
    super(message);
    this.name = "SupersedenceConflictError";
  }
}

export type SeatTickConversation = Pick<RegistryConversation, "id" | "turn"> & {
  viewerMcp?: ViewerMcpObservation;
  /** Undefined for other engines; null means this Codex generation has no proven owner. */
  viewerMcpOwner?: { key: string; identity: string } | null;
};

/** Fixed-size ownership fields only; never copy the observation into its fence. */
export function viewerMcpOwnerForEntry(entry: AgentRegistryEntry | undefined): SeatTickConversation["viewerMcpOwner"] {
  const host = entry?.structuredHost;
  if (!entry || entry.key.engine !== "codex" || entry.host || !entry.claimOwner
    || host?.kind !== "codex-app-server" || entry.claimEpoch !== host.writerClaimEpoch) return null;
  return { key: sessionKeyId(entry.key), identity: JSON.stringify([
    entry.artifactPath, entry.claimOwner, entry.claimEpoch, host.endpoint, host.process,
  ]) };
}

export function seatViewerMcpOwner(conversation: RegistryConversation, entry: AgentRegistryEntry | undefined): SeatTickConversation["viewerMcpOwner"] {
  if (conversation.engine !== "codex" || entry?.host) return undefined;
  const generation = conversation.generations.at(-1);
  if (!generation || entry?.key.sessionId !== generation.id || entry.artifactPath !== generation.path) return null;
  return viewerMcpOwnerForEntry(entry);
}

/** The named current native and its writer claim are the authority for this
 * projection. A mismatched observation stays unavailable until re-established. */
export function seatViewerMcpObservation(conversation: RegistryConversation, entry: AgentRegistryEntry | undefined): ViewerMcpObservation | undefined {
  const observation = entry?.structuredHost?.viewerMcp;
  if (observation === undefined) return undefined;
  const generation = conversation.generations.at(-1);
  if (conversation.engine !== "codex" || !generation || entry?.key.engine !== conversation.engine
    || entry.key.sessionId !== generation.id || entry.artifactPath !== generation.path
    || !entry.claimOwner || entry.claimEpoch !== entry.structuredHost?.writerClaimEpoch
    || entry.structuredHost.kind !== "codex-app-server") return normalizeViewerMcpObservation(null);
  return normalizeViewerMcpObservation(observation);
}

export interface RegistryConversation {
  incomingDeliveryHealth?: IncomingDeliveryHealth;
  /** Reservation high-water mark survives unsettled owners and compaction. */
  deliveryAdmissionSeq?: number;
  id: ViewerConversationId;
  engine: AgentEngine;
  generations: NativeGeneration[];
  /** Provider-created transcript artifacts that retain this conversation's
      identity while the canonical generation path advances. */
  continuityPaths: string[];
  /** Continuity artifacts from canceled successions that must stay outside board aliases. */
  abandonedContinuityPaths: string[];
  /** Codex `thread/fork` artifacts adopted as this conversation's history
      (issue #708), recognised through the first `session_meta` row's
      `forked_from_id`. A subset of `continuityPaths` kept separately because it
      is the durable record of *why* the path belongs here — provider-fork
      history, never a deliberate operator branch — and it is what board
      placement remapping replays idempotently. */
  providerForkPaths: string[];
  /** Durable project authority (issue #315). Null for legacy sessions and
      cwd-attributed conversations; projections then fall back to canonical
      cwd, the launch-profile hint, and the scanner slug in that order. */
  projectOwnership: ConversationProjectOwnership | null;
  /** Explicit launch pin carried from a receipt into the conversation. A
      selected-account change cannot reseat this conversation. */
  pinnedAccountId?: string | null;
  /** Durable compare-and-set owner for live structured profile changes. */
  reconfigure?: ConversationReconfigureState | null;
  /** Reconfigure operations withdrawn before their claim (#1705), newest last. */
  reconfigureWithdrawals?: ConversationReconfigureWithdrawal[];
  /** The failed account switch holding this conversation's messages (#1846). */
  switchHold?: ConversationSwitchHold | null;
  migration: ConversationMigration | null;
  /** Last automatic paid-credit reseat, committed with its intent. Hygiene
      may clear the migration and archive the stopped intent; this bounded
      receipt keeps an unchanged dead generation waiting for fresh evidence. */
  creditGuardReseat?: { intentId: string; evidence: string };
  /** Explicit Stop/Keep decision for one target at one routing revision. A
      null `targetId` is a withdrawal that kept its place: no opt-out stands,
      and a stop decided before it whose sweep reaches the conversation later
      writes nothing over it. `order` is the decision's place among the
      opt-out decisions of the engine ({@link migrationDecidedBefore}); a
      record from before the number existed has none. */
  migrationOptOut: MigrationOptOut | null;
  /** The place ({@link MigrationStopSweep.order}) through which every stop of
      the engine is settled for this conversation: a stop at or below it has
      nothing left to decide here, whatever the conversation looks like when
      the stop's sweep arrives. Written when the conversation starts, or
      before its account changes, while a stop still has opt-outs to write or
      an engine-wide switch still waits for messages
      ({@link stopsPassedAtBirth}, {@link settleStopOptOuts}). Absent on a
      conversation neither was standing over: it stood as it stands now when
      every such decision was made. */
  stopsSettledThrough?: number;
  /** Set when a successor conversation terminally retired this one (issue
      #383). Null for every non-superseded conversation, including all legacy
      records. Cleared only by an explicit operator "resume here" fork. */
  supersededBy: ConversationSupersedence | null;
  /** Durable role identity copied from the launch receipt at admission
      (#393). Never re-derived by resume, migration, or restart adoption. */
  agentRole: string | null;
  /** Durable delegation depth recorded at birth (#393). Null for legacy
      conversations; admission then falls back to membership/lineage evidence. */
  delegationDepth: number | null;
  /** Stamped once from the launch receipt (spawn-completion-notice §1), like
      {@link RegistryConversation.agentRole}. Absent on every conversation no
      agent launched through spawn_agent. */
  launcher?: SpawnLauncher | null;
  /** Durable proof the operator launched this conversation: stamped once, at
      birth, from a launch receipt whose admission saw an `operator` origin
      (memory-source-switch.md §3.3). Absent on external, delegated, scanner and
      legacy conversations, and never copied from another record. */
  operatorOrigin?: true;
  turn: TurnState & { observedAt: string | null };
  /**
   * THIS CONVERSATION'S DELIVERY EVIDENCE HAS BEEN COMPLETE SINCE IT BEGAN.
   *
   * Stamped once, at birth, by a build that writes a
   * {@link DeliveryEvidenceCompaction} note for every keyed delivery record
   * its retention drops. It is the only thing that lets absence under a key
   * mean non-execution, because it is the only thing that says the notes were
   * there to be written.
   *
   * False on every conversation carried across an upgrade FROM a build that
   * had no note to write. Those histories were trimmed silently and nothing
   * left in the file can say by how much: a retained-row count at the
   * retention bound looks like proof that compaction ran, but the count moves
   * both ways — any later operation that clears its terminal state puts the
   * group back under the bound — and a fate read off a number that can go back
   * down is a delivered message read as one that never went. So a pre-note
   * conversation answers `unknown` for every key it cannot show, for good, and
   * a conversation this build created answers for itself.
   */
  deliveryEvidenceTracked: boolean;
  /** Earliest relay time per five-word fingerprint, independent of surviving sends. */
  retiredAgentPhrases?: RetiredAgentPhrases;
  createdAt: string;
  updatedAt: string;
}

/**
 * What the durable record PROVES about a settled send (#1131).
 *
 * `lost` is the only disposition that permits a safe resend, and it is written
 * only where the send was fenced before anything could execute it. A failure
 * whose disposition is unknown is not a proof of non-delivery, so it is never
 * read as one: absence of evidence is the `unverified` answer, not the `lost`
 * one.
 */
export type DeliveryTerminalDisposition = "delivered" | "lost" | "unverified";

/**
 * What the retained record can say about one send key (#1932): admission
 * proven, non-execution proven, or neither — the third being the answer a
 * bounded record owes whenever its own retention could have swallowed the row.
 */
export type DeliveryAdmissionEvidence =
  | { outcome: "admitted"; operationId: string; deliveryId: string; state: HeldDelivery["state"] | null }
  | { outcome: "not-executed" }
  | { outcome: "unknown"; reason: string };

export interface DeliveryOperationOwner {
  /** One Viewer-composed Claude input, committed before the engine write. */
  batchId?: string;
  conversationId: ViewerConversationId;
  runtimeConversationId: ViewerConversationId;
  clientMessageId: string | null;
  deliveryId: string;
  command: HeldDeliveryCommand;
  requestDigest: string;
  contentDigest: string | null;
  /** Recipient evidence stays tied to the generation that received the send
      after the reservation is compacted or a successor is committed. */
  targetGenerationId?: string | null;
  evidenceText?: string | null;
  /** Five-word sequences this message shares with earlier, retired relays.
   * Null means the bounded comparison was inconclusive. */
  retiredAgentWords?: string[] | null;
  evidenceImageCount?: number;
  createdAt: string;
  /** The reservation order within this recipient, retained after compaction. */
  admissionSeq?: number;
  /** The attempt this row REPLACES, when a retry minted a fresh operation for a
      send that already had one (#1131).

      A retry is admitted as a new operation with a new id, and that id is what
      the caller is handed. Without a row of its own it named nothing durable:
      a query during a runtime outage found no record, and no deadline could
      ever end it. So the attempt gets its own row, pointing at the same
      reservation and carrying its OWN acceptance time and settlement — the
      reservation is still terminal from the attempt this one replaces, and a
      fresh attempt must not answer with the dead one's verdict.

      Null on the ordinary row a reservation writes for itself. */
  retryOfOperationId: string | null;
  /** This owner currently contributes one to the recipient's uncertain count. */
  incomingUncertaintyObserved?: true;
  incomingUncertaintyAcknowledgement?: DeliveryUncertaintyAcknowledgement;
  incomingHealthOutcome?: "delivered" | "failed" | "unverified";
  terminalState: Extract<HeldDelivery["state"], "delivered" | "failed"> | null;
  /** Kept on the owner rather than only on the reservation, because the
      reservation is compacted away and the duplicate-send risk it recorded must
      not be compacted away with it. */
  terminalDisposition: DeliveryTerminalDisposition | null;
  terminalReason: string | null;
  primaryFailure?: RuntimeDeliveryFailure;
  settledAt: string | null;
  /** How a delivered send reached a running turn when it took more than a
      plain send: `interrupt-then-turn-started` on an engine without steer
      (Copilot), whose message interrupted the running turn and started the
      next one. Kept here, beside the settlement, so `message_receipt` still
      answers it once the journal receipt has been compacted. Absent on every
      other delivery. */
  delivery?: RuntimeDeliveryMode;
  /** The turn that delivery interrupted. */
  interruptedTurnId?: string;
  /** A message admitted straight into the runtime journal with no reservation
      behind it, which owns its own settlement (docs/design/
      delivery-progress-and-drain.md, A2): the composer's Queue-for-Codex
      hand-off. Its `deliveryId` is its own operation id. */
  directAdmission?: "native-queue-add";
}

export interface DeliveryUncertaintyAcknowledgement {
  at: string;
  /** `rotation`: closed with the outcome «superseded by rotation» because the
      recipient was a seat conversation a rotation replaced over a day before;
      `conversationId` names the successor seat. Never a delivery. */
  by: { kind: "operator" | "seat" | "rotation"; conversationId: string | null };
}

/** How long a send to a rotated-out seat conversation keeps its uncertainty
    open before it closes as superseded by rotation. */
export const ROTATED_UNCONFIRMED_DELIVERY_TTL_MS = 24 * 60 * 60_000;

type UnconfirmedTranscriptProof = { generationId: string; path: string; current: () => boolean; waitDeadlineAt: number };
type UnconfirmedDeliveryOutcome = Omit<Parameters<AgentRegistry["recordDeliveryOutcomesForOperations"]>[0][number], "conversationId">;

function matchesUnconfirmedTranscript(
  file: RegistryFile, id: ViewerConversationId, prior: DeliveryOperationOwner, proof: UnconfirmedTranscriptProof,
): boolean {
  const owner = file.deliveryOperationOwners[prior.command.operationId];
  if (!owner || !canReconcileUnconfirmedDelivery(owner)
    || resolveConversationAlias(file, owner.conversationId) !== id
    || owner.deliveryId !== prior.deliveryId || owner.requestDigest !== prior.requestDigest
    || owner.createdAt !== prior.createdAt || owner.settledAt !== prior.settledAt
    || owner.evidenceText !== prior.evidenceText || owner.evidenceImageCount !== prior.evidenceImageCount
    || owner.targetGenerationId !== proof.generationId) return false;
  const delivery = ownsItsSettlement(owner) ? undefined : file.heldDeliveries[owner.deliveryId];
  return (!delivery || delivery.state === "failed" && !terminalDeliveryFailureIsAbsorbing(delivery)
      && (!delivery.generationId || delivery.generationId === proof.generationId))
    && !!file.conversations[id]?.generations.some(generation => generation.id === proof.generationId && generation.path === proof.path);
}

function normalizeDeliveryUncertaintyAcknowledgement(value: unknown): DeliveryUncertaintyAcknowledgement | undefined {
  if (!value || typeof value !== "object") return;
  const { at, by } = value as Partial<DeliveryUncertaintyAcknowledgement>;
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at))
    || (by?.kind !== "operator" && by?.kind !== "seat" && by?.kind !== "rotation")
    || (typeof by.conversationId !== "string" && (by.kind !== "operator" || by.conversationId !== null))) return;
  return { at, by: { kind: by.kind, conversationId: by.conversationId } };
}

/** Reconciliation only upgrades a terminal send whose arrival was unknown. */
export function canReconcileUnconfirmedDelivery(owner: DeliveryOperationOwner): boolean {
  return owner.incomingUncertaintyObserved === true
    && owner.terminalState === "failed" && (owner.terminalDisposition === "unverified" || owner.terminalDisposition === null)
    && owner.terminalReason !== MISSING_DELIVERY_TRANSCRIPT
    && owner.terminalReason !== OPERATOR_DISCARDED_DELIVERY_REASON
    && !owner.terminalReason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)
    && (owner.command.kind === "send" || owner.command.kind === "steer");
}

/** What a direct-admission row is about, when no reservation or earlier row
    names it: the identity a reservation for the same payload would store. */
export interface DirectAdmissionIdentity {
  conversationId: ViewerConversationId;
  clientMessageId: string | null;
  /** The command the journal is handed; its operation id is the row's. */
  command: HeldDeliveryCommandInput & { kind: HeldDeliveryCommand["kind"] };
  /** The text the request digest covers. */
  text: string;
  contentDigest: string | null;
  evidenceText: string | null;
  evidenceImageCount: number;
}

/** Whether an owner row settles itself: a retry attempt or a direct admission. */
export function ownsItsSettlement(owner: Pick<DeliveryOperationOwner, "retryOfOperationId" | "directAdmission"> | null | undefined): boolean {
  return Boolean(owner?.retryOfOperationId || owner?.directAdmission);
}

/** The delivery route a settled send is recorded with (see `delivery` above). */
export interface DeliveryRoute {
  delivery: RuntimeDeliveryMode;
  interruptedTurnId: string | null;
}

/** The owner row a reservation writes for itself, when it is still that reservation's. */
function deliveryOwner(file: RegistryFile, delivery: HeldDelivery): DeliveryOperationOwner | undefined {
  const owner = file.deliveryOperationOwners[delivery.command.operationId];
  return owner?.deliveryId === delivery.id ? owner : undefined;
}

function recordDeliveryRoute(owner: DeliveryOperationOwner | undefined, route: DeliveryRoute | null | undefined): void {
  if (!owner || !route) return;
  owner.delivery = route.delivery;
  if (route.interruptedTurnId) owner.interruptedTurnId = route.interruptedTurnId;
  else delete owner.interruptedTurnId;
}

/**
 * ONE CONVERSATION'S ADMISSION HISTORY IS INCOMPLETE FROM HERE ON.
 *
 * Delivery evidence is retained, not kept forever, and the moment a record
 * that could have answered "was this key ever admitted?" is dropped, absence
 * under that conversation stops meaning anything. That fact has to outlive the
 * rows it is about, so it is written down here when the drop happens rather
 * than inferred afterwards from what is left: the counts that are left move in
 * both directions — a later operation leaving its terminal state puts a
 * compacted conversation back under the retention bound — and a fate inferred
 * from a number that can go back down is a delivered message read as one that
 * never went.
 *
 * Only a dropped row that CARRIED a key is recorded. A record with no client
 * message id could never have answered a lookup for one, so losing it narrows
 * nothing.
 */
export interface DeliveryEvidenceCompaction {
  conversationId: ViewerConversationId;
  /** When this conversation first lost keyed admission evidence. */
  firstAt: string;
  /** The most recent drop, and how many rows have gone. Diagnostic: one drop
      is already the whole answer. */
  lastAt: string;
  dropped: number;
}

export interface RegistryFile {
  version: 2;
  /** JSON store lineage survives atomic commits; a replacement starts a new discovery owner. */
  _jsonStoreId?: string | null;
  agentStates: Record<string, AgentProjection>;
  agentStateJournal: Record<string, AgentStateJournal>;
  agentStateMetrics: Record<string, AgentStateMetricsRow>;
  entries: Record<string, AgentRegistryEntry>;
  receipts: Record<string, SpawnReceipt>;
  lineageEdges: Record<string, SpawnLineageEdge>;
  memberships: Record<string, DurableConversationMembership[]>;
  identityMigrations: Record<string, {
    completedAt: string;
    retitled: number;
    rekeyed: number;
    quarantinedRekeys: number;
    edgesStamped: number;
  }>;
  importedResumePanes: boolean;
  /** Compatibility evidence only. It never authorizes a pane until the live
      resolver proves server, process, engine, and transcript ownership. */
  legacyResumePanes: { serverPid: number | null; panes: Record<string, ResumePaneRecord> };
  conversations: Record<string, RegistryConversation>;
  /** Durable redirects for conversation IDs that escaped before scanner-owned
      provisional identities were adopted by their canonical owner. */
  conversationAliases: Record<string, ViewerConversationId>;
  conversationRevision: Record<AgentEngine, number>;
  migrationIntents: Record<string, MigrationIntent>;
  engineRouting: Record<AgentEngine, EngineRoute>;
  autoBalance: Record<AgentEngine, AutoBalancePolicy>;
  quotaObservations: Record<AgentEngine, Record<string, DurableQuotaObservation>>;
  heldDeliveries: Record<string, HeldDelivery>;
  deliveryOperationOwners: Record<string, DeliveryOperationOwner>;
  /** Keyed by canonical conversation id; see {@link DeliveryEvidenceCompaction}. */
  deliveryEvidenceCompactions: Record<string, DeliveryEvidenceCompaction>;
  pendingSuccessorCleanups: Record<string, { conversationId: ViewerConversationId; receipt: ProviderReceipt; createdAt: string; lastError: string | null }>;
  /** Supersedence edges staged behind a still-live chain end (issue #383),
      keyed by successor conversation id. */
  pendingSupersedence: Record<string, PendingSupersedence>;
}

export type McpCallerRegistryRows = Pick<RegistryFile, "conversations" | "entries"> & {
  nativeGenerationAmbiguous?: true;
  nativeHostsIncomplete?: true;
  /** The completed bounded lookup found more host evidence than it can inspect. */
  nativeHostsLookupLimitExceeded?: true;
  nativeArtifact?: string;
};

/** Compact read model for resolving the bounded `spawn:<launchId>` paths that
    can appear in one Viewer snapshot. It intentionally excludes launch profile,
    account, host, lineage, and membership data from the snapshot seam. */
export interface SnapshotSpawnProjectionEntry {
  launchId: string;
  state: SpawnReceipt["state"];
  error: string | null;
  engine: SpawnReceipt["engine"];
  cwd: string;
  createdAt: string;
  materializedPath: string | null;
}

export type SnapshotSpawnProjection = Record<string, SnapshotSpawnProjectionEntry>;

/** Compact read model for applying the bounded custom-title store to a
    completed scanner projection. Only conversations named by title records
    enter this seam; unrelated registry rows stay unopened. */
export interface SnapshotTitleConversationProjectionEntry {
  conversationId: ViewerConversationId;
  aliases: ViewerConversationId[];
  ownedPaths: string[];
}

export type SnapshotTitleConversationProjection = SnapshotTitleConversationProjectionEntry[];

const SNAPSHOT_SPAWN_ALIAS_LIMIT = 64;

export interface ConversationLookup {
  conversationForPath(artifactPath: string): RegistryConversation | null;
  canonicalConversationId(id: ViewerConversationId): ViewerConversationId;
  conversation(id: ViewerConversationId): RegistryConversation | null;
}

export { identityMaterializationFence, type IdentityMaterializationFence } from "./identityMaterialization";

type ConversationMigrationInput = Omit<ConversationMigration, "errorCode" | "operationId" | "sourceGenerationId" | "providerReceipt" | "pendingContinuityPaths" | "boardProject" | "boardOperationId" | "boardPlacementProject"> &
  Partial<Pick<ConversationMigration, "errorCode" | "operationId" | "sourceGenerationId" | "providerReceipt" | "pendingContinuityPaths" | "boardProject" | "boardOperationId" | "boardPlacementProject">>;
type SuccessorGenerationInput = Omit<NativeGeneration, "createdAt" | "archivedAt" | "launchProfile" | "historyHash" | "host"> &
  Partial<Pick<NativeGeneration, "launchProfile" | "historyHash" | "host">>;

export interface ConversationObservation {
  engine: AgentEngine;
  path: string;
  accountId: string | null;
  launchProfile: LaunchProfile;
  turn: TurnState;
  expectedTurnObservedAt?: string | null;
  startedAt?: string | null;
  observedAt: string;
  /** Path-derived engine-native parent transcript (issue #339). Resolved
      against the post-admission path index so a parent discovered in the same
      inventory cycle still establishes the child's lineage edge. Never
      overrides an authoritative `viewer-spawn` edge. */
  parentArtifactPath?: string | null;
  /** Codex provider-fork source thread, from the first `session_meta` row's
      `forked_from_id` (issue #708). PROVIDER-FORK HISTORY ONLY — it records
      that the migration provider copied a thread, never that an operator asked
      for a branch. */
  forkSourceThreadId?: string | null;
  /** Why this artifact exists as a fork. Only `provider-history` is adopted as
      continuity of the source conversation; `user-branch` is reserved for a
      future deliberate branch feature, whose artifacts must keep their own
      conversation identity and their own card. Absent means provider history,
      because that is the only producer that exists today. */
  forkIntent?: "provider-history" | "user-branch";
}

export type MigrationScope = "active" | "all";

/** One prefix move applied to every registry path under a removed account's
    home (issue #1857). `from` and `to` are absolute directory paths. */
export interface AccountPathRewrite {
  from: string;
  to: string;
}

/** What `retireAccount` changed, reported back to the removal dialog. */
export interface AccountRetirementReport {
  conversationsRewritten: number;
  pinsCleared: number;
  deliveriesDropped: number;
  migrationsSettled: number;
}

const ACCOUNT_REMOVED_DELIVERY_REASON = "delivery dropped because its account was removed";

function rewriteAccountPath(pathname: string, rewrites: readonly AccountPathRewrite[]): string {
  for (const { from, to } of rewrites) {
    if (pathname === from) return to;
    if (pathname.startsWith(`${from}${path.sep}`)) return path.join(to, pathname.slice(from.length + 1));
  }
  return pathname;
}

/** Applies path rewrites to every registry field that addresses a transcript
    artifact. Returns the ids of the conversations whose paths changed. */
function rewriteRegistryAccountPaths(
  file: RegistryFile,
  engine: AgentEngine,
  rewrites: readonly AccountPathRewrite[],
): Set<ViewerConversationId> {
  const changed = new Set<ViewerConversationId>();
  if (rewrites.length === 0) return changed;
  const move = (pathname: string) => rewriteAccountPath(pathname, rewrites);
  const moveAll = (paths: string[]) => paths.map(move);
  for (const conversation of Object.values(file.conversations)) {
    if (conversation.engine !== engine) continue;
    const before = JSON.stringify([conversation.generations.map((generation) => generation.path), conversation.continuityPaths, conversation.abandonedContinuityPaths, conversation.providerForkPaths, conversation.migration?.pendingContinuityPaths ?? [], conversation.migration?.providerReceipt ?? null]);
    for (const generation of conversation.generations) generation.path = move(generation.path);
    conversation.continuityPaths = moveAll(conversation.continuityPaths);
    conversation.abandonedContinuityPaths = moveAll(conversation.abandonedContinuityPaths);
    conversation.providerForkPaths = moveAll(conversation.providerForkPaths);
    if (conversation.migration) {
      conversation.migration.pendingContinuityPaths = moveAll(conversation.migration.pendingContinuityPaths);
      const receipt = conversation.migration.providerReceipt;
      if (receipt) conversation.migration.providerReceipt = { ...receipt, path: move(receipt.path), continuityPaths: moveAll(receipt.continuityPaths) };
    }
    const after = JSON.stringify([conversation.generations.map((generation) => generation.path), conversation.continuityPaths, conversation.abandonedContinuityPaths, conversation.providerForkPaths, conversation.migration?.pendingContinuityPaths ?? [], conversation.migration?.providerReceipt ?? null]);
    if (before !== after) changed.add(conversation.id);
  }
  for (const entry of Object.values(file.entries)) {
    if (entry.key.engine === engine) entry.artifactPath = move(entry.artifactPath);
  }
  for (const receipt of Object.values(file.receipts)) {
    if (receipt.engine !== engine) continue;
    if (receipt.artifactPath) receipt.artifactPath = move(receipt.artifactPath);
    if (receipt.resumeSourcePath) receipt.resumeSourcePath = move(receipt.resumeSourcePath);
  }
  return changed;
}

export interface MigrationScopeCounts {
  total: number;
  idle: number;
  busy: number;
  deferred: number;
  alreadyTarget: number;
}

/** Engine-wide drain machinery (routing, spawn adoption, the single-drain
    invariant, auto-balance) must never observe a conversation-scoped reseat
    intent (issue #97). Pre-#97 persisted intents carry no scope: engine. */
function engineScopedIntent(intent: MigrationIntent): boolean {
  return (intent.scope ?? "engine") === "engine";
}

function migrationReadiness(
  file: RegistryFile,
  conversation: RegistryConversation,
  index?: MigrationReadinessIndex,
): "idle" | "busy" | "deferred" {
  if (migrationTurnIsBusy(file, conversation, index?.pendingDeliveryConversationIds)) return "busy";
  const deliveryInFlight = index
    ? index.uncertainDeliveryConversationIds.has(conversation.id)
    : Object.values(file.heldDeliveries).some((delivery) =>
        delivery.conversationId === conversation.id && delivery.state === "delivery-uncertain");
  if (deliveryInFlight) return "busy";
  if (conversation.migration && !["committed", "rolled-back"].includes(conversation.migration.phase)) return "idle";
  const sourcePath = conversation.generations.at(-1)?.path;
  const hasActiveHost = sourcePath !== undefined && (index
    ? index.activeHostPaths.has(sourcePath)
    : Object.values(file.entries).some((entry) =>
        entry.artifactPath === sourcePath && ["starting", "live", "idle", "handoff"].includes(entry.status)));
  if (hasActiveHost) return "idle";
  const hasPendingDelivery = index
    ? index.pendingDeliveryConversationIds.has(conversation.id)
    : Object.values(file.heldDeliveries).some((delivery) =>
        delivery.conversationId === conversation.id && delivery.state !== "delivered");
  return hasPendingDelivery ? "idle" : "deferred";
}

function migrationTurnIsBusy(
  file: RegistryFile,
  conversation: RegistryConversation,
  pendingDeliveryConversationIds?: ReadonlySet<ViewerConversationId>,
): boolean {
  const currentPath = conversation.generations.at(-1)?.path;
  const hasPendingDelivery = pendingDeliveryConversationIds
    ? pendingDeliveryConversationIds.has(conversation.id)
    : Object.values(file.heldDeliveries).some((delivery) =>
        delivery.conversationId === conversation.id && delivery.state !== "delivered");
  const unmaterializedEmptyTurn = conversation.turn.state === "unknown"
    && conversation.turn.source === "empty"
    && Boolean(currentPath)
    && !fs.existsSync(currentPath!)
    && !hasPendingDelivery;
  return conversation.turn.state === "busy"
    || (conversation.turn.state === "unknown" && !unmaterializedEmptyTurn);
}

interface MigrationReadinessIndex {
  uncertainDeliveryConversationIds: ReadonlySet<ViewerConversationId>;
  pendingDeliveryConversationIds: ReadonlySet<ViewerConversationId>;
  activeHostPaths: ReadonlySet<string>;
}

function migrationReadinessIndex(file: RegistryFile): MigrationReadinessIndex {
  const uncertainDeliveryConversationIds = new Set<ViewerConversationId>();
  const pendingDeliveryConversationIds = new Set<ViewerConversationId>();
  for (const key of registryRowKeys(file.heldDeliveries)) {
    const delivery = file.heldDeliveries[key]!;
    if (delivery.state === "delivery-uncertain") uncertainDeliveryConversationIds.add(delivery.conversationId);
    if (delivery.state !== "delivered") pendingDeliveryConversationIds.add(delivery.conversationId);
  }
  const activeHostPaths = new Set(Object.values(file.entries)
    .filter((entry) => ["starting", "live", "idle", "handoff"].includes(entry.status))
    .map((entry) => entry.artifactPath)
    .filter((pathname): pathname is string => Boolean(pathname)));
  return { uncertainDeliveryConversationIds, pendingDeliveryConversationIds, activeHostPaths };
}

function resumeCanRebaseMigration(migration: ConversationMigration | null): boolean {
  return migration === null
    || migration.phase === "committed"
    || migration.phase === "rolled-back"
    || ((migration.phase === "waiting-turn" || migration.phase === "requested") && migration.providerReceipt === null);
}

function receiptStillAwaitsResumeSuccessor(receipt: SpawnReceipt): boolean {
  if (receipt.purpose !== "resume-successor" || receipt.state === "failed") return false;
  return receipt.state !== "completed"
    || receipt.resumeSourcePath === null
    || receipt.artifactPath === receipt.resumeSourcePath;
}

const PATH_CORRELATION_WINDOW_MS = 30_000;
const REGISTRY_LOCK_BACKOFF_MAX_MS = 50;
const REGISTRY_LOCK_PUBLICATION_GRACE_MS = 1_000;

interface RegistryLockClaim {
  lock: string;
  token: string;
  identity: { dev: number; ino: number };
  storage: string;
}

interface RegistryLockTiming {
  now(): number;
  wait(delayMs: number): Promise<void>;
}

const SYSTEM_LOCK_TIMING: RegistryLockTiming = {
  now: () => Date.now(),
  wait: async (delayMs) => { await new Promise((resolve) => setTimeout(resolve, delayMs)); },
};

/** A provider-history fork observation, which groups by walking every Codex conversation. */
function providerForkObservation(observation: Pick<ConversationObservation, "engine" | "forkSourceThreadId" | "forkIntent">): boolean {
  return observation.engine === "codex"
    && typeof observation.forkSourceThreadId === "string"
    && observation.forkSourceThreadId.length > 0
    && (observation.forkIntent ?? "provider-history") === "provider-history";
}

/** Global merges and the matching of ambiguous path-pending launches need
    the complete scan. A paged writer must leave those decisions to the
    catalog reconciler, including when a peer introduced new work. */
type InventoryCandidate = Pick<ConversationObservation, "engine" | "path" | "forkSourceThreadId" | "startedAt" | "parentArtifactPath">;
const INVENTORY_PENDING_RECEIPTS_PER_PATH = 4;
type InventoryWriteOptions = {
  snapshot: false;
  inventoryPage?: true;
  firstNativePaths?: ReadonlySet<string>;
  correlatePending?: true;
  /** Split forward references without replaying turn, receipt or account writes. */
  lineage?: "defer" | "only";
};

function inventoryNeedsCatalog(file: RegistryFile, observation: InventoryCandidate, store: SqliteAgentRegistryStore,
  pathPending: boolean, correlatePending = false): boolean {
  const nativeId = sessionKeyFromTranscript(observation.engine, observation.path)?.sessionId;
  const pendingReceipts = store.inventoryPendingArtifactReceipts(
    observation.path, observation.engine, INVENTORY_PENDING_RECEIPTS_PER_PATH + 1,
  );
  if (store.inventoryPathIsAmbiguous(observation.path)
    || (observation.parentArtifactPath && store.inventoryPathIsAmbiguous(observation.parentArtifactPath))
    || pendingReceipts.length > INVENTORY_PENDING_RECEIPTS_PER_PATH
    || (nativeId && store.inventoryNativeOwnerIsAmbiguous(`${observation.engine}:${nativeId}`))) return true;
  const exact = registryConversationsForPath(file, observation.path)
    .filter(row => row.engine === observation.engine);
  if (providerForkObservation(observation) && !exact.some(row => row.providerForkPaths.includes(observation.path))) return true;
  if (!correlatePending && observation.engine === "codex" && pathPending && observation.startedAt
    && !exact.some(row => !scannerAllocatedProvisionalOwner(row, observation.path))
    && store.inventoryHasRecentPathPending(Date.parse(observation.startedAt), PATH_CORRELATION_WINDOW_MS)) return true;
  const provisional = exact.filter(row => scannerAllocatedProvisionalOwner(row, observation.path));
  if (!provisional.length) return false;
  if (!nativeId) return false;
  return registryConversationsForEntryKey(file, `${observation.engine}:${nativeId}`)
    .some(row => row.id !== provisional[0]!.id);
}

function inventoryHasPathPending(file: RegistryFile): boolean {
  return registryCollectionPage(file, "receipts", "", 1, { field: "state", value: "path-pending" }).length > 0;
}

function correlatePathPendingReceipts(file: RegistryFile, observations: ConversationObservation[], keyed = false): Map<string, string> {
  type PendingReceipt = { launchId: string; cwd: string; accountId: string | null; expectedStart: number };
  type PendingObservation = { path: string; cwd: string; accountId: string | null; observedStart: number };
  type Pair = [string, string];
  type Correlation = { count: number; distance: number; assignments: Pair[][] };
  const candidates = keyed ? registryRowsMatching(file, "receipts", "state", "path-pending") : Object.values(file.receipts);
  const receipts: PendingReceipt[] = candidates.flatMap((receipt) => {
    if (receipt.engine !== "codex" || receipt.state !== "path-pending" || receipt.artifactPath !== null || !receipt.pathCorrelation) return [];
    const expectedStart = Date.parse(receipt.pathCorrelation.startedAt);
    return Number.isFinite(expectedStart)
      ? [{ launchId: receipt.launchId, cwd: receipt.pathCorrelation.cwd, accountId: receipt.accountId, expectedStart }]
      : [];
  });
  if (receipts.length === 0) return new Map();
  const pendingObservations: PendingObservation[] = [];
  for (const observation of observations) {
    if (observation.engine !== "codex" || !observation.startedAt) continue;
    const observedStart = Date.parse(observation.startedAt);
    if (!Number.isFinite(observedStart)) continue;
    const nativeId = sessionKeyFromTranscript(observation.engine, observation.path)?.sessionId ?? null;
    const knownOwners = (keyed
      ? [...new Map([...registryConversationsForPath(file, observation.path),
        ...(nativeId !== null ? registryConversationsForEntryKey(file, `${observation.engine}:${nativeId}`) : [])]
        .map((conversation) => [conversation.id, conversation] as const)).values()]
      : Object.values(file.conversations)).filter((conversation) =>
      conversation.engine === observation.engine
      && (conversationOwnsPath(conversation, observation.path)
        || (nativeId !== null && conversation.generations.some((generation) => generation.id === nativeId))));
    if (knownOwners.some((owner) => !scannerAllocatedProvisionalOwner(owner, observation.path))) continue;
    pendingObservations.push({ path: observation.path, cwd: observation.launchProfile.cwd, accountId: observation.accountId, observedStart });
  }
  const matches = new Map<string, string>();
  const partitionKey = (value: { cwd: string; accountId: string | null }) => JSON.stringify([value.cwd, value.accountId]);
  const partitions = new Set([...receipts.map(partitionKey), ...pendingObservations.map(partitionKey)]);
  const advance = (table: Array<Array<Correlation | undefined>>, observationIndex: number, receiptIndex: number, candidate: Correlation) => {
    const current = table[observationIndex]![receiptIndex];
    if (!current || candidate.count > current.count || (candidate.count === current.count && candidate.distance < current.distance)) {
      table[observationIndex]![receiptIndex] = {
        ...candidate,
        assignments: candidate.assignments.map((assignment) => [...assignment]),
      };
      return;
    }
    if (candidate.count !== current.count || candidate.distance !== current.distance) return;
    const signatures = new Set(current.assignments.map((assignment) => JSON.stringify(assignment)));
    for (const assignment of candidate.assignments) {
      const signature = JSON.stringify(assignment);
      if (!signatures.has(signature)) {
        current.assignments.push(assignment);
        signatures.add(signature);
        if (current.assignments.length === 2) break;
      }
    }
  };
  for (const partition of partitions) {
    const cwdReceipts = receipts.filter((receipt) => partitionKey(receipt) === partition)
      .sort((left, right) => left.expectedStart - right.expectedStart || left.launchId.localeCompare(right.launchId));
    const cwdObservations = pendingObservations.filter((observation) => partitionKey(observation) === partition)
      .sort((left, right) => left.observedStart - right.observedStart || left.path.localeCompare(right.path));
    const compatible = (observation: PendingObservation, receipt: PendingReceipt) =>
      observation.observedStart >= receipt.expectedStart - 1_000
      && observation.observedStart <= receipt.expectedStart + PATH_CORRELATION_WINDOW_MS;
    if (cwdReceipts.length > 1 && cwdObservations.length > 1) {
      const ambiguousObservation = cwdObservations.some((observation) =>
        cwdReceipts.filter((receipt) => compatible(observation, receipt)).length > 1);
      const ambiguousReceipt = cwdReceipts.some((receipt) =>
        cwdObservations.filter((observation) => compatible(observation, receipt)).length > 1);
      if (ambiguousObservation || ambiguousReceipt) continue;
    }
    const table: Array<Array<Correlation | undefined>> = Array.from(
      { length: cwdObservations.length + 1 },
      () => Array<Correlation | undefined>(cwdReceipts.length + 1),
    );
    table[0]![0] = { count: 0, distance: 0, assignments: [[]] };
    for (let observationIndex = 0; observationIndex <= cwdObservations.length; observationIndex += 1) {
      for (let receiptIndex = 0; receiptIndex <= cwdReceipts.length; receiptIndex += 1) {
        const current = table[observationIndex]![receiptIndex];
        if (!current) continue;
        if (observationIndex < cwdObservations.length) advance(table, observationIndex + 1, receiptIndex, current);
        if (receiptIndex < cwdReceipts.length) advance(table, observationIndex, receiptIndex + 1, current);
        if (observationIndex >= cwdObservations.length || receiptIndex >= cwdReceipts.length) continue;
        const observation = cwdObservations[observationIndex]!;
        const receipt = cwdReceipts[receiptIndex]!;
        if (!compatible(observation, receipt)) continue;
        advance(table, observationIndex + 1, receiptIndex + 1, {
          count: current.count + 1,
          distance: current.distance + Math.abs(observation.observedStart - receipt.expectedStart),
          assignments: current.assignments.map((assignment) => [...assignment, [observation.path, receipt.launchId]]),
        });
      }
    }
    const assignment = table.at(-1)?.at(-1)?.assignments;
    if (assignment?.length === 1) {
      for (const [pathname, launchId] of assignment[0]!) matches.set(pathname, launchId);
    }
  }
  return matches;
}

export function serviceTierForSpeed(tier: string | null | undefined, fast: boolean | null | undefined): string | null {
  return tier && fast === (tier !== "default" && tier !== "standard") ? tier : null;
}

function mergeResumeLaunchProfile(current: LaunchProfile, requested: LaunchProfile): LaunchProfile {
  const tier = requested.serviceTier ?? current.serviceTier;
  /* A stage cap carries over unless the resume names one; an explicit null
     clears it back to the project and role defaults. */
  const memoryMax = requested.agentMemoryMaxBytes !== undefined ? requested.agentMemoryMaxBytes : current.agentMemoryMaxBytes;
  const memoryRoleParams = requested.agentMemoryRoleParams ?? current.agentMemoryRoleParams;
  return {
    ...(memoryMax !== undefined ? { agentMemoryMaxBytes: memoryMax } : {}),
    ...(memoryRoleParams ? { agentMemoryRoleParams: memoryRoleParams } : {}),
    ...(current.workspace ?? requested.workspace ? { workspace: current.workspace ?? requested.workspace } : {}),
    cwd: requested.cwd || current.cwd,
    model: requested.model ?? current.model,
    effort: requested.effort ?? current.effort,
    fast: requested.fast ?? current.fast,
    serviceTier: requested.fast == null ? tier : serviceTierForSpeed(tier, requested.fast),
    permissionMode: requested.permissionMode ?? current.permissionMode,
    readOnly: requested.readOnly ?? current.readOnly,
    sandbox: requested.sandbox ?? current.sandbox ?? null,
    allowSubagents: current.allowSubagents || requested.allowSubagents,
    ...(current.startContext ? { startContext: current.startContext } : {}),
    /* Clean once, clean for good: a resume never brings memory back. */
    ...(current.cleanMemory || requested.cleanMemory ? { cleanMemory: true } : {}),
    ...(current.omitSkillsInstructions || requested.omitSkillsInstructions ? { omitSkillsInstructions: true } : {}),
    ...(current.learnedRules ?? requested.learnedRules ? { learnedRules: current.learnedRules ?? requested.learnedRules } : {}),
    mcpServers: current.mcpServers,
    /* The plugin grant was decided at spawn from the session's origin; a
       resume replays the durable value and can never widen it (issue #687). */
    plugins: current.plugins ?? [],
    title: durableSemanticTitle(current.title) ?? durableSemanticTitle(requested.title),
    project: requested.project ?? current.project,
    parentConversationId: requested.parentConversationId ?? current.parentConversationId,
    role: current.role === "root" || requested.role === "root" ? "root" : "worker",
    goal: requested.goal ?? current.goal,
    plan: requested.plan ?? current.plan,
  };
}

function migrationReadinessSignature(
  file: RegistryFile,
  engine: AgentEngine,
  paths: ReadonlySet<string>,
): string {
  /* Account migration covers Claude and Codex; Copilot and Antigravity have no
     migration scope. */
  if (engine === "copilot" || engine === "antigravity") return "";
  const conversations = [...new Map([...paths].flatMap(path => registryConversationsForPath(file, path))
    .filter(conversation => conversation.engine === engine && paths.has(conversation.generations.at(-1)?.path ?? ""))
    .map(conversation => [conversation.id, conversation])).values()];
  const index: MigrationReadinessIndex = {
    uncertainDeliveryConversationIds: new Set(conversations.filter(conversation =>
      registryOpenDeliveryKeys(file, conversation.id, ["delivery-uncertain"], "", 1).length).map(row => row.id)),
    pendingDeliveryConversationIds: new Set(conversations.filter(conversation =>
      registryOpenDeliveryKeys(file, conversation.id, ["held", "assigned", "delivery-uncertain", "failed"], "", 1).length).map(row => row.id)),
    activeHostPaths: new Set([...paths].filter(path => registryRowsMatching(file, "entries", "artifactPath", path)
      .some(entry => ["starting", "live", "idle", "handoff"].includes(entry.status)))),
  };
  return JSON.stringify(conversations
    .map((conversation) => [conversation.id, migrationReadiness(file, conversation, index)])
    .sort(([left], [right]) => left.localeCompare(right)));
}

function activeHostPathsChangedByEntry(
  file: RegistryFile,
  keyId: string,
  replacement: Omit<AgentRegistryEntry, "updatedAt">,
): Set<string> {
  const previous = file.entries[keyId];
  const paths = new Set([previous?.artifactPath, replacement.artifactPath].filter((value): value is string => Boolean(value)));
  const activeStatuses = new Set<AgentRegistryEntry["status"]>(["starting", "live", "idle", "handoff"]);
  const activeAtPath = (pathname: string, replace: boolean): boolean => {
    for (const candidateKey of registryKeysMatching(file, "entries", "artifactPath", pathname)) {
      const current = file.entries[candidateKey]!;
      const candidate = replace && candidateKey === keyId ? replacement : current;
      if (candidate.artifactPath === pathname && activeStatuses.has(candidate.status)) return true;
    }
    if (replace && previous?.artifactPath !== pathname && replacement.artifactPath === pathname
      && activeStatuses.has(replacement.status)) return true;
    return replace && !(keyId in file.entries)
      && replacement.artifactPath === pathname
      && activeStatuses.has(replacement.status);
  };
  return new Set([...paths].filter((pathname) => activeAtPath(pathname, false) !== activeAtPath(pathname, true)));
}

function advanceMigrationScopeRevision(
  file: RegistryFile,
  engine: AgentEngine,
  previousSignature: string,
  paths: ReadonlySet<string>,
): void {
  if (engine === "copilot" || engine === "antigravity") return;
  if (migrationReadinessSignature(file, engine, paths) === previousSignature) return;
  file.conversationRevision[engine] += 1;
  file.engineRouting[engine].revision += 1;
}

/** Where an engine's new work goes by default, and the engine-wide switch the
    operator made to that account while conversations were inactive. */
export interface EngineRoute {
  /** Latest admitted launch per account (Unix ms). Short turns can finish
      between quota polls. This activity never advances the routing revision. */
  recentLaunches?: Record<string, number>;
  activeAccountId: string | null;
  revision: number;
  /** An engine-wide switch moves active conversations itself and leaves the
      inactive ones for their next message. That promise is recorded here, one
      per engine, so a message can tell it from the default account having
      changed. `order` is the switch's place among the decisions of the engine:
      a conversation placed at or behind it ({@link RegistryConversation.stopsSettledThrough})
      started, or was given its account, after the switch. Gone as soon as the
      engine's default becomes another account. */
  switchOnMessage?: { order: number };
}

/** Points an engine's default at `accountId`. A switch still waiting for
    messages named the previous default, so another one ends it. */
function routeEngineTo(route: EngineRoute, accountId: string | null): void {
  if (route.activeAccountId !== accountId) delete route.switchOnMessage;
  route.activeAccountId = accountId;
  route.revision += 1;
}

/** Whether the operator's engine-wide switch still owes this conversation its move. */
function engineSwitchAwaitsMessage(file: RegistryFile, conversation: RegistryConversation): boolean {
  const awaited = file.engineRouting[conversation.engine].switchOnMessage;
  return awaited !== undefined && (conversation.stopsSettledThrough ?? -1) < awaited.order;
}

/** Before per-conversation ownership, routing wrote a manual engine intent.
    An explicit engine switch enrolled every participant at the same instant.
    A foreign key alone therefore never proves a later routing enrollment. */
function legacyAutomaticEnrollment(file: RegistryFile, conversation: RegistryConversation,
  migration: ConversationMigration, intent: MigrationIntent): boolean {
  if (intent.origin === "auto") return true;
  if (engineSwitchAwaitsMessage(file, conversation) || intent.requestIds.length !== 1
    || migration.revision !== intent.revision || migration.targetId !== intent.targetId) return false;
  // Reopening a completed intent for a new conversation incremented the
  // revision without adding a request. Explicit switches appended a key.
  if (intent.revision > 1 && conversation.createdAt > intent.createdAt) return true;
  const first = /^lazy:\d+:(conversation_[\w-]+)$/.exec(intent.requestIds[0]!)?.[1];
  if (!first) return false;
  if (first === conversation.id) return true;
  const owner = file.conversations[first]?.migration;
  return owner?.intentId === intent.id && owner.startedAt === intent.createdAt
    && !!migration.startedAt && migration.startedAt > intent.createdAt;
}

export interface MigrationOptOut {
  targetId: string | null;
  updatedAt: string;
  order?: number;
}

/** Conversations one transaction of a stop settles. Each is read and written
    by key, so the registry's write lock is held for this many rows at most
    (docs/design/viewer-stalls-root-cause.md, section 4.1). */
export const MIGRATION_STOP_SLICE_ROWS = 32;
const MIGRATION_STOP_SWEEP_ROWS = 16;
// A competing writer polls SQLite every 5 ms. Give it a chance to acquire
// between slices even when the migration worker has no other work ready.
const MIGRATION_STOP_SWEEP_GAP_MS = 8;

/**
 * The ids of the conversations of one reading that match, found a few
 * milliseconds at a time so the loop runs between the parts. The result is a
 * list of candidates and nothing more: the reading can be behind the registry
 * by the time it is used, so its user checks each one again under the write lock.
 */
async function conversationIdsWhere(
  conversations: readonly RegistryConversation[],
  matches: (conversation: RegistryConversation) => boolean,
): Promise<ViewerConversationId[]> {
  const ids: ViewerConversationId[] = [];
  let sliceStartedAt = performance.now();
  for (let index = 0; index < conversations.length; index += 1) {
    const conversation = conversations[index]!;
    if (matches(conversation)) ids.push(conversation.id);
    if ((index + 1) % 256 !== 0 || performance.now() - sliceStartedAt < 4) continue;
    await yieldToRuntime();
    sliceStartedAt = performance.now();
  }
  return ids;
}

/**
 * Whether a stop decided an opt-out for this conversation: it existed when
 * the intent stopped and it was not on the stopped target then.
 *
 * The sweep asks this after the stop, sometimes long after, and the clock
 * cannot answer it: a clock set back between the two puts the stop's time
 * before the creation of conversations it was decided over. The answer is
 * read from what the registry stores in order instead. A conversation that
 * starts while a stop still has opt-outs to write is placed behind that stop
 * ({@link stopsPassedAtBirth}), and a conversation whose account is about to
 * change is first given what such a stop owes it and placed behind it too
 * ({@link settleStopOptOuts}). So a conversation not placed behind the stop
 * existed when it was decided and is on the account it was on then. A stop
 * with no place, which no release writes, has no conversation placed behind
 * it and covers by the account alone.
 */
function stopSweepCovers(
  conversation: RegistryConversation,
  intent: MigrationIntent,
  sweep: MigrationStopSweep,
): boolean {
  if (!sweep.optOut || conversation.engine !== intent.engine) return false;
  if (intent.scope === "conversation" && conversation.migration?.intentId !== intent.id) return false;
  const settled = conversation.stopsSettledThrough;
  if (settled !== undefined && sweep.order !== undefined && settled >= sweep.order) return false;
  return conversation.generations.at(-1)?.accountId !== intent.targetId;
}

/**
 * The next place among the opt-out decisions of an engine. A stop, a
 * cancelled or rolled-back switch and a withdrawal each take one in the
 * transaction that decides, from the engine's conversation revision, which
 * only ever grows and is stored with the rows it orders.
 */
function nextMigrationDecisionOrder(file: RegistryFile, engine: AgentEngine): number {
  file.conversationRevision[engine] += 1;
  return file.conversationRevision[engine];
}

/**
 * Whether opt-out decision `earlier` was made before `later`.
 *
 * Decisions are ordered by the place each took when it was made. The clock
 * cannot order them: two decisions of one millisecond carry the same time, and
 * a stop that follows another decision in that millisecond is still the later
 * one. A record written by a release from before places existed has none; it
 * is ordered by its time, and at an equal time it counts as the later one, so
 * a late write never replaces what may be newer.
 */
function migrationDecidedBefore(
  earlier: Pick<MigrationOptOut, "updatedAt" | "order">,
  later: Pick<MigrationOptOut, "updatedAt" | "order">,
): boolean {
  if (earlier.order !== undefined && later.order !== undefined) return earlier.order < later.order;
  return earlier.updatedAt < later.updatedAt;
}

/** Names one stop among the stops of an intent. A stop repeated in the same
    millisecond has the same time and another place, and is another sweep. */
function stopSweepKey(sweep: MigrationStopSweep): string {
  return `${sweep.stampedAt}#${sweep.order ?? ""}`;
}

/** Recovery evidence excludes probe clocks and the migration's own writes.
 * A fresh observation of the same limits cannot authorize the same dead
 * generation again. Admission sequence survives delivery compaction. */
function creditGuardReseatEvidence(file: RegistryFile, conversation: RegistryConversation, targetId: string, cutId?: string): string {
  const source = conversation.generations.at(-1)!;
  const quota = (id: string | null) => {
    const observation = id ? file.quotaObservations[conversation.engine][id] : undefined;
    const limits = observation?.limits;
    const window = (value: NonNullable<typeof limits>["weekly"]) => value
      ? [value.usedPercent, value.resetsAt, value.windowMinutes ?? null] : null;
    return [observation?.authenticated ?? null, limits?.plan ?? null,
      observation?.limitReached ?? false,
      observation?.resetCredits ? [observation.resetCredits.availableCount, observation.resetCredits.expiresAt] : null,
      limits?.credits ? [limits.credits.hasCredits, limits.credits.balance, limits.credits.unlimited] : null,
      window(limits?.session ?? null), window(limits?.weekly ?? null),
      (limits?.tiers ?? []).map(tier => [tier.tier, window(tier)]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      window(limits?.flagship ?? null)];
  };
  const entry = file.entries[sessionKeyId({ engine: conversation.engine, sessionId: source.id })];
  return crypto.createHash("sha256").update(JSON.stringify([conversation.id, source.id, source.path, source.accountId,
    source.launchProfile.model, source.launchProfile.effort, source.launchProfile.fast, source.launchProfile.serviceTier ?? null,
    [conversation.turn.state, conversation.turn.source, conversation.turn.terminalAt],
    targetId, entry?.claimEpoch ?? null, entry?.structuredHost?.writerClaimEpoch ?? null,
    conversation.deliveryAdmissionSeq ?? 0, cutId ?? null, quota(source.accountId), quota(targetId)])).digest("hex");
}

/** The opt-out a stop decided, as its sweep writes it. */
function stopSweepDecision(intent: MigrationIntent, sweep: MigrationStopSweep): MigrationOptOut {
  return { targetId: intent.targetId, updatedAt: sweep.stampedAt, ...(sweep.order === undefined ? {} : { order: sweep.order }) };
}

/**
 * Whether a stop's opt-out is still to be written on this conversation.
 *
 * A conversation has one opt-out and the decisions about it are ordered by
 * the place each took ({@link migrationDecidedBefore}): the newest stands. A
 * sweep writes the stop's decision late, so it writes only where nothing was
 * decided after the stop. A later opt-out stands (another stop, a cancelled or
 * rolled-back switch), and so does a later withdrawal, which keeps its place
 * in the slot while a sweep is on its way ({@link withdrawMigrationOptOut}).
 * Whether the conversation migrates meanwhile changes nothing: the order is
 * read from the slot, which outlives a migration that is cleaned up.
 */
function stopSweepOptsOut(
  conversation: RegistryConversation,
  intent: MigrationIntent,
  sweep: MigrationStopSweep,
): boolean {
  if (!stopSweepCovers(conversation, intent, sweep)) return false;
  const decided = conversation.migrationOptOut;
  return !decided || migrationDecidedBefore(decided, stopSweepDecision(intent, sweep));
}

/** The stopped intents of an engine whose sweep still has an opt-out to
    write, whatever target each stopped: the newest of their decisions is the
    one that stands, so a reader that picked them by target would miss it. */
function pendingStopSweeps(file: RegistryFile, engine: AgentEngine): MigrationIntent[] {
  return Object.values(file.migrationIntents).filter((intent) =>
    intent.state === "stopped" && intent.engine === engine && intent.stopSweep?.optOut === true);
}

/**
 * The opt-out that stands for a conversation: the one stored on it, or a
 * newer one that a stop decided and its sweep has not written yet.
 *
 * A stop decides the opt-out and its sweep writes it. Until the sweep reaches
 * a conversation the decision is read from the stopped intent, so whoever
 * decides whether the conversation may move reads this, with every unfinished
 * stop of the engine ({@link pendingStopSweeps}). The stored slot by itself
 * can be behind in both directions: empty or older while a stop of the
 * asked-for target is on its way, and still naming a target while a newer
 * stop of another target has replaced that decision.
 */
function standingMigrationOptOut(
  conversation: RegistryConversation,
  sweeps: Iterable<MigrationIntent>,
): RegistryConversation["migrationOptOut"] {
  let standing = conversation.migrationOptOut;
  for (const intent of sweeps) {
    const sweep = intent.stopSweep!;
    if (!stopSweepCovers(conversation, intent, sweep)) continue;
    const decision = stopSweepDecision(intent, sweep);
    if (standing && !migrationDecidedBefore(standing, decision)) continue;
    standing = decision;
  }
  return standing;
}

/**
 * The place a conversation takes when it starts while a stop of its engine
 * still has opt-outs to write: behind every such stop, none of which was
 * decided over it. An engine-wide switch waiting for messages
 * ({@link EngineRoute.switchOnMessage}) places it the same way. With neither
 * there is nothing to be placed behind, and the conversation is stored
 * without a place.
 */
function stopsPassedAtBirth(file: RegistryFile, engine: AgentEngine,
  sweeps: Iterable<MigrationIntent> = pendingStopSweeps(file, engine)): Pick<RegistryConversation, "stopsSettledThrough"> {
  const iterator = sweeps[Symbol.iterator]();
  try { return iterator.next().done && !file.engineRouting[engine].switchOnMessage ? {} : { stopsSettledThrough: file.conversationRevision[engine] }; }
  finally { iterator.return?.(); }
}

/**
 * Settles, for one conversation, the opt-out of every stop whose sweep has
 * not finished, in the transaction of a writer about to change the account
 * the conversation runs on. A stop decides from the account a conversation
 * was on when the intent stopped; once the account changes, the sweep could
 * no longer read that from the row. So the newest of those decisions is
 * written here, as the sweep would have written it, and the conversation is
 * placed behind every stop there is ({@link stopSweepCovers}), and behind an
 * engine-wide switch waiting for messages, which spoke of the old account.
 * One conversation, read by key.
 */
function settleStopOptOuts(file: RegistryFile, conversation: RegistryConversation,
  sweeps: Iterable<MigrationIntent> = pendingStopSweeps(file, conversation.engine)): void {
  let hasSweep = false;
  const observed = function* () {
    for (const sweep of sweeps) {
      hasSweep = true;
      yield sweep;
    }
  };
  const standing = standingMigrationOptOut(conversation, observed());
  if (!hasSweep && !file.engineRouting[conversation.engine].switchOnMessage) return;
  conversation.migrationOptOut = standing;
  conversation.stopsSettledThrough = file.conversationRevision[conversation.engine];
}

/**
 * Withdraws a conversation's opt-out at `at`. With no sweep on its way the
 * slot is emptied. While a stop that covers the conversation still has its
 * sweep to finish, an empty slot would read to that sweep as never decided
 * and it would write its older opt-out back: the withdrawal keeps its place
 * in the slot instead, and the sweep passes over it.
 */
function withdrawMigrationOptOut(
  file: RegistryFile,
  conversation: RegistryConversation,
  sweeps: readonly MigrationIntent[],
  at: string,
): void {
  let newest = "";
  let covered = false;
  for (const intent of sweeps) {
    const sweep = intent.stopSweep!;
    if (!stopSweepCovers(conversation, intent, sweep)) continue;
    covered = true;
    if (sweep.stampedAt > newest) newest = sweep.stampedAt;
  }
  conversation.migrationOptOut = covered
    ? { targetId: null, updatedAt: at > newest ? at : newest, order: nextMigrationDecisionOrder(file, conversation.engine) }
    : null;
}

/** Whether the sweep of a stopped intent has anything left to write on this conversation. */
function stopSweepOwes(conversation: RegistryConversation, intent: MigrationIntent, sweep: MigrationStopSweep): boolean {
  if (conversation.engine !== intent.engine) return false;
  if (conversation.migration?.intentId === intent.id
    && conversation.migration.phase !== "committed" && conversation.migration.phase !== "rolled-back") return true;
  return stopSweepOptsOut(conversation, intent, sweep);
}

/** The paths whose readiness a stop can change: the conversations it rolls
    back, with the conversations their aliases name. Nothing else a stop writes
    is read by {@link migrationReadiness}. */
function stoppedMigrationReadinessPaths(file: RegistryFile, owned: readonly RegistryConversation[]): Set<string> {
  const paths = new Set<string>();
  for (const conversation of owned) {
    for (const identity of conversationIdsResolvingTo(file, conversation.id)) {
      const pathname = file.conversations[identity]?.generations.at(-1)?.path;
      if (pathname) paths.add(pathname);
    }
  }
  return paths;
}

/** What stopping `intent` does to one conversation: the opt-out from the
    stopped target, and the rollback of a migration the intent still owns.
    `deferred` is the sweep, which writes after the stop's own transaction. */
function settleConversationForStoppedIntent(
  file: RegistryFile,
  intent: MigrationIntent,
  conversation: RegistryConversation,
  sweep: MigrationStopSweep,
  reason: string,
  deferred: boolean,
): void {
  if (conversation.engine !== intent.engine) return;
  /* The stop's own transaction is the newest decision there is. The sweep
     writes that decision later and yields to whatever was decided since. */
  if (deferred ? stopSweepOptsOut(conversation, intent, sweep) : stopSweepCovers(conversation, intent, sweep)) {
    conversation.migrationOptOut = stopSweepDecision(intent, sweep);
    if (!deferred || conversation.updatedAt < sweep.stampedAt) conversation.updatedAt = sweep.stampedAt;
  }
  if (conversation.migration?.intentId !== intent.id || conversation.migration.phase === "committed") return;
  queueAbandonedMigrationCleanup(file, conversation, sweep.stampedAt);
  if (conversation.migration.phase === "rolled-back") {
    /* Preserve the original rollback window. A later intent timeout may
       settle only deliveries still provably owned by that window. */
    for (const delivery of conversationRows(file, "heldDeliveries", conversation.id)) {
      if (resolveConversationAlias(file, delivery.conversationId) !== conversation.id) continue;
      terminalizeRolledBackMigrationDelivery(file, delivery.id, intent.id, reason);
    }
    return;
  }
  conversation.migration = { ...conversation.migration, phase: "rolled-back", error: null, errorCode: null, updatedAt: sweep.stampedAt };
  terminalizeCancelledMigrationDeliveries(file, conversation, reason.slice(0, 240));
}

/** The conversations of `candidates` the intent still owns, at most one slice of them. */
function conversationsOwnedByIntent(
  file: RegistryFile,
  intent: MigrationIntent,
  candidates: Iterable<ViewerConversationId>,
): RegistryConversation[] {
  const owned: RegistryConversation[] = [];
  for (const id of candidates) {
    const conversation = file.conversations[id];
    if (!conversation || conversation.engine !== intent.engine) continue;
    if (conversation.migration?.intentId !== intent.id || conversation.migration.phase === "committed") continue;
    owned.push(conversation);
    if (owned.length >= MIGRATION_STOP_SLICE_ROWS) break;
  }
  return owned;
}

/**
 * The stop's own transaction: the intent's state and the conversations it
 * owns, each read by key. `ownedCandidates` comes from a read the caller made
 * before it asked for the write lock; every candidate is checked again here,
 * and one that joined the intent after that read is settled by the sweep. The
 * engine-wide opt-out is left to {@link sweepStoppedMigrationIntentInFile}.
 */
function stopMigrationIntentInFile(
  file: RegistryFile,
  id: string,
  expectedRevision: number | undefined,
  reason: string,
  ownedCandidates: Iterable<ViewerConversationId> | null,
): MigrationIntent {
  const intent = file.migrationIntents[id];
  if (!intent) throw new Error("migration intent is unknown");
  if (expectedRevision !== undefined && intent.revision !== expectedRevision) throw new Error("migration intent revision is stale");
  const owned = conversationsOwnedByIntent(file, intent,
    ownedCandidates ?? Object.keys(file.conversations) as ViewerConversationId[]);
  const paths = stoppedMigrationReadinessPaths(file, owned);
  const signature = migrationReadinessSignature(file, intent.engine, paths);
  intent.state = "stopped";
  intent.stoppedAt = now();
  intent.updatedAt = now();
  const sweep: MigrationStopSweep = {
    stampedAt: intent.updatedAt,
    optOut: file.engineRouting[intent.engine].activeAccountId === intent.targetId,
    order: nextMigrationDecisionOrder(file, intent.engine),
    reason,
  };
  /* A stop repeated after routing left the target decides no opt-out. The
     opt-out an earlier stop decided, and has not finished writing, stays. */
  if (sweep.optOut || !intent.stopSweep?.optOut) intent.stopSweep = sweep;
  for (const conversation of owned) settleConversationForStoppedIntent(file, intent, conversation, sweep, reason, false);
  advanceMigrationScopeRevision(file, intent.engine, signature, paths);
  return clone(intent);
}

/**
 * One transaction of a stopped intent's sweep: `candidates` are read by key
 * and each gets what the stop owes it. `false` means the sweep this caller
 * was writing is over: another stop restarted it, or the intent drains again.
 */
function sweepStoppedMigrationIntentInFile(
  file: RegistryFile,
  id: string,
  sweepKey: string,
  candidates: readonly ViewerConversationId[],
  reason: string,
): boolean {
  const intent = file.migrationIntents[id];
  const sweep = intent?.stopSweep;
  if (!intent || !sweep || stopSweepKey(sweep) !== sweepKey) return false;
  if (intent.state !== "stopped") {
    delete intent.stopSweep;
    return false;
  }
  const rows = candidates.flatMap((candidate) => {
    const conversation = file.conversations[candidate];
    return conversation && stopSweepOwes(conversation, intent, sweep) ? [conversation] : [];
  });
  const owned = rows.filter((conversation) => conversation.migration?.intentId === id);
  const paths = stoppedMigrationReadinessPaths(file, owned);
  const signature = paths.size ? migrationReadinessSignature(file, intent.engine, paths) : "";
  for (const conversation of rows) settleConversationForStoppedIntent(file, intent, conversation, sweep, sweep.reason ?? reason, true);
  if (paths.size) advanceMigrationScopeRevision(file, intent.engine, signature, paths);
  return true;
}

/**
 * The stopped intent that still owes this conversation the rollback of its
 * migration: the stop is committed, its sweep has not finished, and the
 * migration is the intent's and neither committed nor rolled back.
 *
 * A stop is decided in one transaction and written onto the conversations in
 * many. In between, the decision is this fence: such a migration is rolled
 * back for every reader ({@link conversationAsStopped}) and for every writer
 * ({@link settleStoppedMigration}), so nothing advances it, creates or commits
 * its successor, or hands out the input it holds, however long the sweep
 * takes to arrive.
 */
function stopOwingRollback(file: RegistryFile, conversation: RegistryConversation): MigrationIntent | null {
  const migration = conversation.migration;
  if (!migration || migration.phase === "committed" || migration.phase === "rolled-back") return null;
  const intent = file.migrationIntents[migration.intentId];
  return intent?.state === "stopped" && intent.stopSweep && intent.engine === conversation.engine ? intent : null;
}

/**
 * Writes onto one conversation what its stopped intent owes it, in the
 * transaction of whoever reached the conversation before the sweep did. Every
 * write that decides from a conversation's migration calls this first, so it
 * decides from the rolled-back migration the stop left, as it did when one
 * transaction stopped the whole engine. One conversation, read by key.
 */
function settleStoppedMigration(file: RegistryFile, conversation: RegistryConversation | undefined): boolean {
  const intent = conversation ? stopOwingRollback(file, conversation) : null;
  if (!conversation || !intent) return false;
  const sweep = intent.stopSweep!;
  const paths = stoppedMigrationReadinessPaths(file, [conversation]);
  const signature = migrationReadinessSignature(file, intent.engine, paths);
  settleConversationForStoppedIntent(file, intent, conversation, sweep, sweep.reason ?? STOPPED_MIGRATION_DELIVERY_REASON, true);
  advanceMigrationScopeRevision(file, intent.engine, signature, paths);
  return true;
}

/** {@link settleStoppedMigration} for the conversation an id or an alias names. */
function settleStoppedMigrationOf(file: RegistryFile, id: ViewerConversationId): void {
  settleStoppedMigration(file, file.conversations[resolveConversationAlias(file, id)]);
}

/**
 * A copy of the conversation as a stop that has not reached it yet leaves it:
 * the migration rolled back at the stop's time and the stop's opt-out
 * standing. A reader that acts on it (the coordinator's lane, a check
 * repeated after an await, a send choosing between delivery and a hold) acts
 * on the stop's decision while the stored phase still waits for the sweep.
 */
function conversationAsStopped(file: RegistryFile, conversation: RegistryConversation): RegistryConversation {
  const copy = clone(conversation);
  const intent = stopOwingRollback(file, conversation);
  if (!intent) return copy;
  const sweep = intent.stopSweep!;
  copy.migration = { ...copy.migration!, phase: "rolled-back", error: null, errorCode: null, updatedAt: sweep.stampedAt };
  copy.migrationOptOut = standingMigrationOptOut(copy, [intent]);
  return copy;
}

/** Every slice of the sweep's reading is written: its marker goes, unless another stop replaced it. */
function finishStoppedMigrationSweepInFile(file: RegistryFile, id: string, sweepKey: string): void {
  const intent = file.migrationIntents[id];
  if (intent?.stopSweep && stopSweepKey(intent.stopSweep) === sweepKey) delete intent.stopSweep;
}

/** What a sweep reads before it writes: which stop it is and the conversations it may still owe. */
interface MigrationStopSweepReading {
  sweepKey: string;
  conversations: RegistryConversation[];
  owes: (conversation: RegistryConversation) => boolean;
}

/**
 * One reading of what a stopped intent's sweep may still have to write, taken
 * from a view of the registry and without the write lock. One reading is
 * enough for a sweep: what a stop owes a conversation is fixed by the stop's
 * own time, and once a conversation is settled, or something newer is decided
 * for it, nothing makes it owed again. So every conversation outside the
 * reading owes nothing, each one inside it is checked again in the
 * transaction that writes it, and the sweep is over when its last slice is.
 */
function migrationStopSweepReading(view: RegistryFile, id: string): MigrationStopSweepReading | null {
  const intent = view.migrationIntents[id];
  const sweep = intent?.stopSweep;
  if (!intent || !sweep || intent.state !== "stopped") return null;
  return {
    sweepKey: stopSweepKey(sweep),
    conversations: Object.values(view.conversations),
    owes: (conversation) => stopSweepOwes(conversation, intent, sweep),
  };
}

function migrationScopeCounts(
  file: RegistryFile,
  engine: MigrationEngine,
  targetId: string,
): MigrationScopeCounts {
  const counts: MigrationScopeCounts = { total: 0, idle: 0, busy: 0, deferred: 0, alreadyTarget: 0 };
  const index = migrationReadinessIndex(file);
  for (const conversation of Object.values(file.conversations)) {
    if (conversation.engine !== engine) continue;
    if (conversation.pinnedAccountId) continue;
    const source = conversation.generations.at(-1);
    if (!source || source.accountId === null) continue;
    if (source.accountId === targetId) {
      counts.alreadyTarget += 1;
      continue;
    }
    counts.total += 1;
    counts[migrationReadiness(file, conversation, index)] += 1;
  }
  return counts;
}

function conversationMigrationForIntent(
  conversation: RegistryConversation,
  source: NativeGeneration,
  intent: MigrationIntent,
  phase: ConversationMigration["phase"],
  changedAt: string,
  enrollmentOrigin: MigrationOrigin = intent.origin,
): ConversationMigration {
  const boardProject = conversation.migration?.boardProject ?? null;
  const pendingContinuityPaths = conversation.migration && conversation.migration.phase !== "committed"
    ? conversation.migration.pendingContinuityPaths
    : [];
  return {
    intentId: intent.id,
    enrollmentOrigin,
    startedAt: changedAt,
    phase,
    targetId: intent.targetId,
    revision: intent.revision,
    error: null,
    errorCode: null,
    operationId: crypto.randomUUID(),
    sourceGenerationId: source.id,
    successorLaunchProfile: null,
    providerReceipt: null,
    pendingContinuityPaths,
    boardProject,
    boardOperationId: conversation.migration?.boardOperationId ?? null,
    boardPlacementProject: conversation.migration?.boardPlacementProject
      ?? boardProject
      ?? conversation.projectOwnership?.project
      ?? source.launchProfile.project,
    updatedAt: changedAt,
  };
}

/**
 * #1279's eleventh automatic selector, and the one the inventory missed: a
 * spawn that SETTLES while an engine-wide drain is running is enrolled into it
 * at settlement.
 *
 * Nobody named an account for that enrollment. The spawn was reserved on its
 * BIRTH account before the drain existed, and this is the machine deciding by
 * itself that the settled conversation should follow the drain's target — so
 * for an AUTOMATIC intent it is an automatic selection and asks exactly what
 * every other one asks, through the same admission: this conversation's own
 * project's pool, and whether the target has room in it. Without it a spawn
 * reserved before the drain migrated project B onto a target only project A
 * allows, and an exhausted target or an unreadable record passed the same
 * point untouched.
 *
 * A MANUAL intent NAMED its target. That is a control, it is carried out, and
 * it reads no bindings at all — enrollment there is unrestricted, exactly as
 * it was.
 *
 * A refusal PARKS the caller at its current safe state. Settlement keeps the
 * conversation on its birth account. Retry keeps the migration failed and
 * carries the admission reason. No read failure escapes this function: the
 * spawn has already happened, and evidence this process cannot turn into a pool
 * must not be able to lose it. Every failure answers "not admitted", the same
 * direction the fence fails everywhere else.
 */
type MigrationEnrollmentAdmission =
  | { kind: "accepted" }
  | { kind: "refused"; reason: string };

function migrationEnrollmentAdmission(
  file: RegistryFile,
  conversation: RegistryConversation,
  source: NativeGeneration,
  intent: MigrationIntent,
): MigrationEnrollmentAdmission {
  if (intent.origin !== "auto") return { kind: "accepted" };
  if (conversation.engine === "copilot" || conversation.engine === "antigravity") {
    return { kind: "refused", reason: `account migration does not cover ${conversation.engine === "antigravity" ? "Antigravity" : "Copilot"} conversations` };
  }
  const project = conversationProjectKey(conversation.projectOwnership, source.launchProfile);
  try {
    const resolution = admitAutomaticAccountTarget({
      project,
      engine: conversation.engine,
      targetId: intent.targetId,
      model: source.launchProfile.model,
      observations: Object.values(file.quotaObservations[conversation.engine]),
      bindings: accountProjectBindings(),
    });
    return resolution.kind === "available"
      ? { kind: "accepted" }
      : {
          kind: "refused",
          reason: projectAccountRefusalDetail(resolution, conversation.engine, project ?? ""),
        };
  } catch (error) {
    return {
      kind: "refused",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function queueAbandonedMigrationCleanup(
  file: RegistryFile,
  conversation: RegistryConversation,
  changedAt: string,
): void {
  const receipt = conversation.migration?.phase === "committed"
    ? null
    : conversation.migration?.providerReceipt;
  if (!receipt) return;
  file.pendingSuccessorCleanups[receipt.operationId] ??= {
    conversationId: conversation.id,
    receipt,
    createdAt: changedAt,
    lastError: null,
  };
}

/**
 * The order in which a conversation's deliveries were admitted (#1709). Rows
 * that carry `admissionSeq` order by it, which the reservation transaction
 * assigns, so two admissions in the same millisecond keep their order. A row
 * without one was written before the sequence existed: it orders before every
 * sequenced row, and among such rows by `createdAt`, then id, as before.
 */
export function compareDeliveryAdmission(
  left: Pick<HeldDelivery, "admissionSeq" | "createdAt" | "id">,
  right: Pick<HeldDelivery, "admissionSeq" | "createdAt" | "id">,
): number {
  const leftSeq = left.admissionSeq;
  const rightSeq = right.admissionSeq;
  if ((leftSeq === undefined) !== (rightSeq === undefined)) return leftSeq === undefined ? -1 : 1;
  if (leftSeq !== undefined && rightSeq !== undefined && leftSeq !== rightSeq) return leftSeq - rightSeq;
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

/** The next admission sequence of a canonical conversation, inside the reservation's own transaction. */
function nextAdmissionSeq(file: RegistryFile, canonicalId: ViewerConversationId): number {
  // Retained deliveries are compacted. Keep reservation order monotonic from
  // the conversation's durable outcome checkpoint after those rows disappear.
  const health = file.conversations[canonicalId]?.incomingDeliveryHealth;
  let highest = Math.max(health?.lastOutcomeAdmissionSeq ?? 0, health?.lastDeliveredAdmissionSeq ?? 0);
  for (const delivery of conversationRows(file, "heldDeliveries", canonicalId)) {
    if (typeof delivery.admissionSeq !== "number" || delivery.admissionSeq <= highest) continue;
    if (resolveConversationAlias(file, delivery.conversationId) === canonicalId) highest = delivery.admissionSeq;
  }
  for (const owner of conversationRows(file, "deliveryOperationOwners", canonicalId)) {
    highest = Math.max(highest, owner.admissionSeq ?? 0);
  }
  const conversation = file.conversations[canonicalId];
  highest = Math.max(highest, conversation?.deliveryAdmissionSeq ?? 0);
  if (!Number.isSafeInteger(highest + 1)) throw new Error("delivery admission sequence exhausted");
  if (conversation) conversation.deliveryAdmissionSeq = highest + 1;
  return highest + 1;
}

type CommitDeliveryDecision = "carry" | "leave" | keyof typeof NOT_CARRIED_DELIVERY_REASONS;

/**
 * What a committing switch does with one pending delivery of its conversation (#1709).
 *
 * - `carry`: provably unsent and provably this switch's to carry. Unattempted
 *   (no attempt, no materialized artifact, no retry attempt), exactly this
 *   conversation, held by the committing migration or assigned to the
 *   predecessor generation, with an owner row that has no outcome, and none of
 *   the exclusions below.
 * - an exclusion (its reason key): provably this switch's, but not delivered
 *   automatically. `attempted` may have reached the previous account;
 *   `turn` answers the previous account's turn (a string `turnId` fence under
 *   a policy other than interrupt-active, which the queue delivers only into
 *   that turn); `inject` is injected context, which is never held across a
 *   switch (#1560); `requestLocal` has attachment bytes only its client holds.
 * - `leave`: nothing proves this switch owns it (another conversation's
 *   identity, a foreign or unproven fence, an older generation, an owner row
 *   missing or already settled). It stays exactly as it is.
 */
function commitDeliveryDecision(
  file: RegistryFile,
  conversation: RegistryConversation,
  migration: ConversationMigration,
  predecessor: NativeGeneration,
  delivery: HeldDelivery,
): CommitDeliveryDecision {
  if (delivery.conversationId !== conversation.id || delivery.runtimeConversationId !== conversation.id) return "leave";
  const owned = delivery.state === "held"
    ? migrationHeldDelivery(file, conversation, delivery, migration)
    : (delivery.state === "assigned" || delivery.state === "delivery-uncertain") && delivery.generationId === predecessor.id;
  if (!owned) return "leave";
  const own = file.deliveryOperationOwners[delivery.command.operationId];
  if (!own || own.deliveryId !== delivery.id) return "leave";
  /* A legacy delivery's own owner has no stored row for the index to find. */
  const owners = [...new Set([delivery.command.operationId, ...registryKeysMatching(file, "deliveryOperationOwners", "deliveryId", delivery.id)])]
    .map((operationId) => [operationId, file.deliveryOperationOwners[operationId]!] as const);
  if (owners.some(([, owner]) => owner.terminalState !== null || owner.terminalDisposition !== null)) return "leave";
  if (delivery.state === "delivery-uncertain"
    || delivery.attempts > 0
    || delivery.artifactPaths.length > 0
    || owners.some(([operationId, owner]) => operationId !== delivery.command.operationId || owner.retryOfOperationId !== null)) {
    return "attempted";
  }
  if (delivery.payloadKind !== "text" && delivery.payloadKind !== "runtime-images") return "requestLocal";
  if (delivery.command.kind === "inject") return "inject";
  if (typeof delivery.command.turnId === "string" && delivery.command.policy !== "interrupt-active") return "turn";
  return "carry";
}

/**
 * Settles a committing switch's pending deliveries in its own transaction (#1709):
 * carried ones move to the successor with everything they carried and their
 * admission order; excluded ones end failed with their payload kept, `lost`
 * when never attempted (safe to send again) and `unverified` otherwise; the
 * rest stay as they are.
 */
function settleDeliveriesAtCommit(
  file: RegistryFile,
  conversation: RegistryConversation,
  migration: ConversationMigration,
  predecessor: NativeGeneration,
  successor: NativeGeneration,
  committedAt: string,
): void {
  for (const delivery of Object.values(file.heldDeliveries)) {
    if (delivery.state === "delivered" || delivery.state === "failed") continue;
    const decision = commitDeliveryDecision(file, conversation, migration, predecessor, delivery);
    if (decision === "leave") continue;
    if (decision === "carry") {
      delivery.state = "assigned";
      delivery.fencedBy = null;
      delivery.waitReason = null;
      delivery.generationId = successor.id;
      delivery.assignedAt = committedAt;
      delivery.deliveredAt = null;
      delivery.error = null;
      syncDeliveryOperationOwnerState(file, delivery);
      continue;
    }
    delivery.state = "failed";
    delivery.fencedBy = null;
    delivery.generationId = null;
    delivery.assignedAt = null;
    delivery.deliveredAt = null;
    delivery.error = NOT_CARRIED_DELIVERY_REASONS[decision].slice(0, 240);
    failInitialSpawnReceiptForDelivery(file, delivery);
    syncDeliveryOperationOwnerState(file, delivery, decision === "attempted" ? "unverified" : "lost");
  }
}

function terminalizeCancelledMigrationDeliveries(
  file: RegistryFile,
  conversation: RegistryConversation,
  reason: string,
): void {
  /* Through the conversation index: enumerating the collection read every
     retained delivery of the registry to settle one conversation's. */
  for (const delivery of registryRowsMatching(file, "heldDeliveries", "conversationId", conversation.id)) {
    if (delivery.conversationId !== conversation.id
      || delivery.state === "delivered"
      || delivery.state === "failed") continue;
    terminalizeHeldDelivery(file, delivery, reason);
  }
}

/** Restores deliveries that migration fenced before actuation to the source
    generation. A delivery whose outcome is uncertain keeps the cancellation
    path: replaying it could duplicate a message the predecessor already saw. */
function rearmRolledBackMigrationDeliveries(
  file: RegistryFile,
  conversation: RegistryConversation,
  assignedAt: string,
  deliveryIds: readonly string[],
): void {
  const current = conversation.generations.at(-1);
  for (const id of deliveryIds) {
    const delivery = file.heldDeliveries[id];
    if (!delivery || resolveConversationAlias(file, delivery.conversationId) !== conversation.id
      || !["held", "assigned", "delivery-uncertain"].includes(delivery.state)) continue;
    if (!current || delivery.state === "delivery-uncertain") {
      terminalizeHeldDelivery(file, delivery, ROLLED_BACK_MIGRATION_DELIVERY_REASON);
      continue;
    }
    delivery.state = "assigned";
    delivery.waitReason = null;
    delivery.generationId = current.id;
    delivery.assignedAt = assignedAt;
    delivery.deliveredAt = null;
    delivery.error = null;
    syncDeliveryOperationOwnerState(file, delivery);
  }
}

/** Receipt selection shares the lazy view's transaction and collection order.
 * Alias keys are selected too: adopted receipts can predate the canonical id. */
export function registryReceiptsForConversation(file: RegistryFile, id: string): SpawnReceipt[] {
  const canonical = resolveConversationAlias(file, id as ViewerConversationId);
  return registryRowsMatching(file, "receipts", "conversationId", conversationIdsResolvingTo(file, canonical))
    .filter(receipt => resolveConversationAlias(file, receipt.conversationId) === canonical);
}

function registryReceiptsReferencing(file: RegistryFile, id: string): SpawnReceipt[] {
  const keys = new Set([
    ...registryKeysMatching(file, "receipts", "conversationId", id),
    ...registryKeysMatching(file, "receipts", "parentConversationId", id),
    ...registryKeysMatching(file, "receipts", "launchProfile.parentConversationId", id),
  ]);
  return [...keys].map(key => file.receipts[key]!).filter(Boolean);
}

const CLAIMABLE_RECEIPT_STATES = new Set(["starting", "pane-bound", "host-verified", "prompt-delivered", "path-pending"]);

type LaunchSetupReceipt = Pick<SpawnReceipt, "hostSetup" | "key" | "state" | "admissionOwner">;

export function unconfirmedLaunchSetup(receipt: LaunchSetupReceipt) {
  return !receipt.key && !receipt.hostSetup?.cleanupConfirmed ? receipt.hostSetup : undefined;
}

export function missingSetupProcess(setup: NonNullable<SpawnReceipt["hostSetup"]>): boolean {
  return (setup.phase === "executing" || setup.execPermitGranted === true)
    && (setup.processes.length === 0 || !setupHasExecProcessEvidence(setup));
}

/** Before execProcessRecorded was added, the waiter was persisted before the
    exec permit and the native engine identity was appended after it. Two
    distinct recorded identities therefore prove that historical exec crossed
    its boundary; a waiter-only receipt remains ambiguous. */
function setupHasExecProcessEvidence(setup: NonNullable<SpawnReceipt["hostSetup"]>): boolean {
  if (setup.execProcessRecorded === true) return true;
  // The guarded fallback can retain both a launcher and its wait owner
  // without either having executed the engine.
  if (setup.execAckWithheld?.length) return false;
  const withheld = setup.startWithheld;
  if (withheld?.length) return setup.processes.every(process => withheld.some(waiter => sameSetupProcess(process, waiter)));
  const first = setup.processes[0];
  if (!first) return false;
  if (setup.processes.some(identity => identity.pid !== first.pid)) return true;
  // A repeated PID needs two observed start tokens to prove it was reused.
  const starts = new Set(setup.processes.map(identity => identity.startIdentity).filter(Boolean));
  return starts.size >= 2;
}

function sameSetupProcess(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return left.bootEpoch === right.bootEpoch && sameRecordedProcessIdentity(left, right);
}

function retainSetupProcess(setup: NonNullable<SpawnReceipt["hostSetup"]>, identity: ProcessIdentity, engine: boolean): void {
  if (!setup.processes.some(process => sameRecordedProcessIdentity(process, identity))) setup.processes.push(clone(identity));
  if (engine) {
    setup.phase = "executing";
    setup.execPermitGranted = true;
    setup.execProcessRecorded = true;
    delete setup.cleanupConfirmed;
  }
}

/** A local PID lookup can clear setup custody only in the recorded domain. */
export function setupProcessMayOwn(identity: ProcessIdentity): boolean {
  const current = systemBootEpoch();
  if (!identity.bootEpoch || !current) return true;
  if (identity.bootEpoch === current) return processIdentityMayOwn(identity);
  return !bootEpochProvesExit(identity.bootEpoch, current);
}

function recordSetupCleanupEvidence(setup: NonNullable<SpawnReceipt["hostSetup"]>, evidence: StructuredSetupCleanupEvidence): void {
  if (evidence.cleanupIncomplete) setup.cleanupIncomplete = true;
  if (evidence.cleanupTreeUnverified) setup.cleanupTreeUnverified = true;
  if (evidence.cleanupScope && validSetupScope(evidence.cleanupScope)) setup.cleanupScope = clone(evidence.cleanupScope);
  if (evidence.cleanupSurvivors?.length) {
    const known = new Set((setup.cleanupSurvivors ?? []).map(identity => `${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`));
    for (const identity of normalizeStructuredTerminationSurvivors(evidence.cleanupSurvivors)!) {
      const key = `${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`;
      if (!known.has(key)) (setup.cleanupSurvivors ??= []).push(clone(identity));
      known.add(key);
    }
    setup.cleanupSurvivors!.sort((left, right) => left.pid - right.pid
      || String(left.startIdentity).localeCompare(String(right.startIdentity)));
  }
  if (evidence.cleanupUnresolvedPids?.length) {
    setup.cleanupUnresolvedPids = [...new Set([...(setup.cleanupUnresolvedPids ?? []), ...evidence.cleanupUnresolvedPids])].sort((a, b) => a - b);
  }
  const withheldExec = normalizeStructuredTerminationSurvivors(evidence.execAckWithheld ?? [])!
    .filter(identity => identity.startIdentity && identity.bootEpoch);
  for (const { identity, engine } of evidence.refused ?? []) {
    normalizeStructuredTerminationSurvivors([identity]);
    retainSetupProcess(setup, identity, engine && !withheldExec.some(root => sameSetupProcess(root, identity)));
  }
  for (const root of withheldExec) {
    if (setup.processes.some(process => sameSetupProcess(process, root))
      && !setup.execAckWithheld?.some(process => sameSetupProcess(process, root))) {
      (setup.execAckWithheld ??= []).push(root);
    }
  }
  for (const waiter of normalizeStructuredTerminationSurvivors(evidence.startWithheld ?? [])!) {
    if (setup.processes.some(process => sameSetupProcess(process, waiter))
      && !setup.startWithheld?.some(process => sameSetupProcess(process, waiter))) {
      (setup.startWithheld ??= []).push(waiter);
    }
  }
  for (const root of normalizeStructuredTerminationSurvivors(evidence.cleanupCovered ?? [])!) {
    if (!setup.cleanupCovered?.some(known => sameCoveredProcess(known, root))) (setup.cleanupCovered ??= []).push(root);
  }
}

/** Identities from the custody writer and from a process snapshot may differ
    only in whether the boot epoch was captured. */
function sameCoveredProcess(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return left.pid === right.pid && left.startIdentity === right.startIdentity
    && (left.bootEpoch === undefined || right.bootEpoch === undefined || left.bootEpoch === right.bootEpoch);
}

function setupExecAckWithheld(setup: NonNullable<SpawnReceipt["hostSetup"]>, root: ProcessIdentity): boolean {
  return !!root.startIdentity && !!root.bootEpoch
    && !!setup.execAckWithheld?.some(waiter => sameSetupProcess(waiter, root));
}

/** Recorded launch roots without positive proof that their process tree is
    gone. A setup without an exec permit never let an engine start, and a
    withheld waiter never received its permit. Adoption and staged hosts keep
    their own custody. A root that is merely dead proves nothing: its detached
    descendants may have been reparented away from every later census. */
function unprovenSetupRoots(receipt: Pick<SpawnReceipt, "key">,
  setup: NonNullable<SpawnReceipt["hostSetup"]>): ProcessIdentity[] {
  if (receipt.key || setup.adoptionClaimEpoch !== undefined || setup.execPermitGranted !== true) return [];
  return setup.processes.filter(root => !setup.startWithheld?.some(waiter => sameCoveredProcess(waiter, root))
    && !setup.cleanupCovered?.some(covered => sameCoveredProcess(covered, root))
    && !setupExecAckWithheld(setup, root));
}

/** A host shutdown can stop a launch after its exec permit and before the
    engine's identity is recorded. No process outlives its kernel, so an
    unverified setup recorded wholly on an earlier boot needs no engine record.
    A container can show its own boot ID on the same kernel, so the running
    kernel must also have started after this setup did. */
function setupFromEarlierBoot(receipt: Pick<SpawnReceipt, "hostSetupStartedAt">,
  setup: NonNullable<SpawnReceipt["hostSetup"]>): boolean {
  const boot = systemBootEpoch();
  return (setup.cleanupTreeUnverified === true || setup.cleanupConfirmed === true)
    && setup.adoptionClaimEpoch === undefined && setup.processes.length > 0
    && setup.processes.every(root => !!root.bootEpoch && differentKernelBoot(root.bootEpoch, boot))
    && kernelBootedAfter(receipt.hostSetupStartedAt);
}

function setupProcessesGone(receipt: Pick<SpawnReceipt, "hostSetupStartedAt">,
  setup: NonNullable<SpawnReceipt["hostSetup"]>, withheldExec = false): boolean {
  return (!missingSetupProcess(setup) || withheldExec || setupFromEarlierBoot(receipt, setup))
    && !setup.processes.some(setupProcessMayOwn)
    && !setup.cleanupSurvivors?.some(setupProcessMayOwn)
    && !setup.cleanupUnresolvedPids?.some(pid => procBackend.pidAlive(pid)
      // This boot can reuse the number of a root the earlier kernel ran.
      && !(setup.processes.some(root => root.pid === pid) && setupFromEarlierBoot(receipt, setup)));
}

/** Reconciliation supplies proof only for the unchanged setup it inspected.
    Subsequent readers, including older Viewers, rely on persisted coverage. */
export function setupTreeProvenGone(receipt: Pick<SpawnReceipt, "key" | "hostSetupStartedAt">,
  setup: NonNullable<SpawnReceipt["hostSetup"]>, proof?: SetupExitProof): boolean {
  // The fallback launcher may have stopped before native exec. Accept that
  // proof only for the exact unstaged roots the launcher observed and reaped.
  const withheldExec = !receipt.key && setup.adoptionClaimEpoch === undefined && setup.processes.length > 0
    && setup.processes.every(root => setupExecAckWithheld(setup, root));
  if (!setupProcessesGone(receipt, setup, withheldExec)) return false;
  if (!setup.cleanupTreeUnverified) return unprovenSetupRoots(receipt, setup).length === 0;
  return proof === "previous boot" || !!proof && !!setup.cleanupScope && setup.cleanupScope.uid === process.getuid?.();
}

/** The single write decision for setup cleanup confirmation. The launch owner
    records unverified roots until independent evidence covers them. */
function settleSetupCleanup(receipt: SpawnReceipt, setup: NonNullable<SpawnReceipt["hostSetup"]>,
  evidence: StructuredSetupCleanupEvidence | undefined, owner: boolean, proof?: SetupExitProof): boolean {
  if (evidence) recordSetupCleanupEvidence(setup, evidence);
  if (owner) {
    const unproven = unprovenSetupRoots(receipt, setup).filter(root => !setupProcessMayOwn(root));
    if (unproven.length) {
      setup.cleanupUnresolvedPids = [...new Set([...(setup.cleanupUnresolvedPids ?? []), ...unproven.map(root => root.pid)])]
        .sort((left, right) => left - right);
      setup.cleanupIncomplete = true;
      setup.cleanupTreeUnverified = true;
    }
  }
  if (evidence?.cleanupIncomplete || !setupTreeProvenGone(receipt, setup, proof)) {
    if (evidence?.cleanupIncomplete) setup.cleanupIncomplete = true;
    delete setup.cleanupConfirmed;
    return false;
  }
  if (setup.cleanupTreeUnverified) {
    recordSetupCleanupEvidence(setup, { cleanupCovered: unprovenSetupRoots(receipt, setup) });
    delete setup.cleanupTreeUnverified;
  }
  delete setup.cleanupIncomplete;
  setup.cleanupConfirmed = true;
  return true;
}

function launchSetupAdmissionOwner(receipt: LaunchSetupReceipt): ProcessIdentity | null {
  // Failed launches, including cancellations, retain their native process
  // evidence. The controller that admitted them may serve for days after exit.
  const admission = CLAIMABLE_RECEIPT_STATES.has(receipt.state)
    || (receipt.state !== "failed" && unconfirmedLaunchSetup(receipt))
    ? receipt.admissionOwner : null;
  return admission && Number.isInteger(admission.pid) && admission.pid > 0 ? admission : null;
}

export function launchSetupIdentities(receipt: LaunchSetupReceipt): ProcessIdentity[] {
  return [launchSetupAdmissionOwner(receipt), ...(unconfirmedLaunchSetup(receipt)?.processes ?? [])].filter((identity): identity is ProcessIdentity =>
    !!identity && Number.isInteger(identity.pid) && identity.pid > 0);
}

function unstagedStructuredSetup(receipt: SpawnReceipt): boolean {
  // A resume successor is admitted with the transcript it resumes as its
  // artifact path. That path existed before setup, so it stages nothing.
  const resumedSource = receipt.purpose === "resume-successor" && !!receipt.artifactPath
    && receipt.artifactPath === receipt.resumeSourcePath;
  return receipt.transport === "structured"
    && !receipt.key && !receipt.pane && !receipt.verifiedHost && !receipt.completionMode
    && (resumedSource || !receipt.artifactPath && receipt.artifactLifecycle !== "materialized")
    && receipt.hostSetup?.adoptionClaimEpoch === undefined;
}

const ABANDONED_SETUP_ERROR = "structured setup died unadopted: every recorded setup process exited before identity staging";

/** A pre-identity structured setup whose recorded roots, survivors and
    unresolved pids are all gone. The setup census terminalizes it only in
    the same write that confirms whole-tree exit; the admitting Viewer's
    liveness does not matter, because no setup process remains to stage it. */
function abandonedStartingSetup(receipt: SpawnReceipt): boolean {
  const setup = receipt.hostSetup;
  return receipt.state === "starting" && !receipt.queuedPinnedSpawn && unstagedStructuredSetup(receipt)
    && !!setup && setup.processes.length > 0 && !setup.cleanupConfirmed
    && setupProcessesGone(receipt, setup);
}

function failedUnstagedStructuredSetup(receipt: SpawnReceipt): boolean {
  return receipt.state === "failed" && unstagedStructuredSetup(receipt);
}

function ownsDeferredSetupFailure(receipt: SpawnReceipt | null | undefined, failure: DeferredStructuredSpawnFailure): receipt is SpawnReceipt {
  return !!receipt?.admissionOwner && !!receipt.hostSetup && receipt.purpose === "launch"
    && (receipt.state === "starting" || receipt.state === "failed") && unstagedStructuredSetup(receipt)
    && receipt.conversationId === failure.conversationId && receipt.hostSetupStartedAt === failure.setupStartedAt
    && receipt.admissionOwner.bootEpoch === failure.owner.bootEpoch
    && sameRecordedProcessIdentity(receipt.admissionOwner, failure.owner);
}

function hasSetupCleanupEvidence(evidence: StructuredSetupCleanupEvidence): boolean {
  return !!(evidence.refused?.length || evidence.startWithheld?.length || evidence.execAckWithheld?.length
    || evidence.cleanupCovered?.length
    || evidence.cleanupSurvivors?.length || evidence.cleanupUnresolvedPids?.length
    || evidence.cleanupIncomplete || evidence.cleanupTreeUnverified);
}

/** Failed before staging, with complete, confirmed setup custody if it began. */
export function failedUnstagedLaunchSetup(receipt: SpawnReceipt): boolean {
  const setup = receipt.hostSetup;
  return receipt.purpose === "launch" && failedUnstagedStructuredSetup(receipt)
    && (setup ? setup.cleanupConfirmed === true && !setup.cleanupIncomplete && setupTreeProvenGone(receipt, setup)
      : !receipt.hostSetupStartedAt);
}

function settleOwnedSetupFailure(receipt: SpawnReceipt, owner: ProcessIdentity | undefined,
  evidence: StructuredSetupCleanupEvidence | undefined): void {
  if (!owner || !receipt.admissionOwner || !sameRecordedProcessIdentity(receipt.admissionOwner, owner) || !receipt.hostSetup) return;
  if (evidence) settleSetupCleanup(receipt, receipt.hostSetup, evidence, true);
  if (receipt.hostSetup.cleanupConfirmed && failedUnstagedLaunchSetup(receipt)) receipt.admissionOwner = null;
}

function failedResumeSetup(receipt: SpawnReceipt): boolean {
  // A resume reserves its existing transcript before staging an identity.
  return receipt.purpose === "resume-successor" && receipt.state === "failed" && receipt.transport === "structured"
    && !receipt.key && !receipt.pane && !receipt.verifiedHost && !receipt.completionMode
    && !!receipt.resumeSourcePath && (!receipt.artifactPath || receipt.artifactPath === receipt.resumeSourcePath)
    && receipt.hostSetup?.adoptionClaimEpoch === undefined;
}

function failedLaunchSetupCanBeConfirmed(receipt: SpawnReceipt, proof?: SetupExitProof) {
  const setup = unconfirmedLaunchSetup(receipt);
  // A preparing receipt can predate recording its waiter. Recovery needs
  // recorded process evidence before it writes a cleanup confirmation.
  return (failedUnstagedStructuredSetup(receipt) || failedResumeSetup(receipt) && setup?.resumeClaimEpoch)
    && setup && setup.processes.length > 0
    && (!setup.execAckWithheld?.length || receipt.admissionOwner && !setupProcessMayOwn(receipt.admissionOwner))
    && setupTreeProvenGone(receipt, setup, proof);
}

const LAUNCH_SETUP_CLEANUP_BATCH = 32;

/** Receipts of one transcript read per page while looking for its resume
    fence, and the pages read before the answer becomes unknown. Claim
    refusals carry no setup and are skipped, so they cannot hide a fence
    unless a transcript gathers thousands of them. */
const RESUME_FENCE_PAGE = 128;
const RESUME_FENCE_PAGE_LIMIT = 64;

/** Whether this resume holds its predecessor's writer claim until the machine
    boots again. Its admitting process must still hold exactly that claim, its
    recorded processes must all be gone, and its tree must be unprovable on
    this boot: no captured launch scope, and roots recorded on the current
    boot. The resume may have failed, or runtime evidence may have settled it
    afterwards (route recovery) while its setup cleanup stayed unverified,
    which is the shape the 2026-12-16 seat left. A scope proof that may still
    arrive, or a root that may still run, is not such a fence. */
function resumeSetupFencedUntilReboot(receipt: SpawnReceipt, entry: AgentRegistryEntry, holder: ProcessIdentity, boot: string): boolean {
  const setup = receipt.hostSetup;
  const admitted = receipt.admissionOwner;
  if (!setup || !admitted || receipt.engine !== entry.key.engine || receipt.resumeSourcePath !== entry.artifactPath) return false;
  const recovered = receipt.purpose === "resume-successor" && receipt.transport === "structured" && receipt.state === "completed"
    && !!receipt.key && sessionKeyId(receipt.key) === sessionKeyId(entry.key) && receipt.artifactPath === entry.artifactPath
    && setup.adoptionClaimEpoch === undefined;
  if (!failedResumeSetup(receipt) && !recovered) return false;
  // Writers since #5133 record the claim epoch; older and recovered receipts may not.
  return (setup.resumeClaimEpoch === undefined || setup.resumeClaimEpoch === entry.claimEpoch)
    && admitted.pid === holder.pid && admitted.startIdentity === holder.startIdentity && admitted.bootEpoch === holder.bootEpoch
    && !setup.cleanupConfirmed && setup.cleanupTreeUnverified === true && !setup.cleanupScope
    && setup.processes.length > 0 && setup.processes.every(root => root.bootEpoch === boot)
    && setupProcessesGone(receipt, setup);
}

interface LaunchSetupVerdict {
  launchId: string;
  roots: { pid: number; status: ReturnType<typeof processIdentityStatus> }[];
  proof?: SetupExitProof;
  verdict: "would-confirm" | "leave-alone" | "confirmed";
  reason?: string;
}

/** The same provisioning states in keyed reads and held startup views. */
export function registryOpenSpawnReceipts(file: RegistryFile): SpawnReceipt[] {
  return registryRowsMatching(file, "receipts", "state", [...CLAIMABLE_RECEIPT_STATES]);
}

export function deliveryHasDurableClaimOwner(
  snapshot: Pick<RegistryFile, "entries" | "receipts">,
  conversation: RegistryConversation,
  delivery: HeldDelivery,
): boolean {
  const current = conversation.generations.at(-1);
  if (!current || delivery.generationId !== current.id) return false;
  if (current.host !== null && current.host !== undefined) return true;
  const entry = snapshot.entries[sessionKeyId({ engine: conversation.engine, sessionId: current.id })];
  if (entry && entry.key.engine === conversation.engine && entry.key.sessionId === current.id
    && entry.artifactPath === current.path
    && ((entry.structuredHost !== null && entry.structuredHost !== undefined) !== (entry.host !== null))) return true;
  // Each state is a scalar equality seek. Terminal history is excluded before
  // LIMIT, and no receipt payload is materialized to establish existence.
  return [...CLAIMABLE_RECEIPT_STATES].some(state => registryKeysMatchingBounded(snapshot, "receipts", [
    { field: "conversationId", value: conversation.id },
    { field: "engine", value: conversation.engine },
    { field: "state", value: state },
  ], 1).length > 0);
}

function terminalizeHeldDelivery(
  file: RegistryFile,
  delivery: HeldDelivery,
  reason: string,
): void {
  const uncertain = delivery.state === "delivery-uncertain"
    || file.deliveryOperationOwners[delivery.command.operationId]?.terminalDisposition === "unverified";
  const terminalReason = uncertain
    ? `${reason}; a prior delivery attempt may have been delivered because its journal outcome is unknown`
    : reason;
  delivery.state = "failed";
  delivery.text = "";
  delivery.generationId = null;
  delivery.assignedAt = null;
  delivery.deliveredAt = null;
  delivery.error = terminalReason.slice(0, DELIVERY_REASON_LIMIT);
  failInitialSpawnReceiptForDelivery(file, delivery);
  syncDeliveryOperationOwnerState(file, delivery, uncertain ? "unverified" : "lost");
}

const DEAD_SUPERSEDED_DELIVERY_REASON = "delivery expired because its superseded target session is dead";

function heldDeliveryTargetsDeadSupersededSession(
  file: RegistryFile,
  delivery: HeldDelivery,
  ownerAlive: (owner: ProcessIdentity) => boolean,
): boolean {
  if (delivery.state !== "held") return false;
  const conversation = file.conversations[resolveConversationAlias(file, delivery.conversationId)];
  if (!conversation?.supersededBy) return false;
  const generation = conversation.generations.at(-1);
  if (!generation) return false;
  const entry = file.entries[sessionKeyId({ engine: conversation.engine, sessionId: generation.id })];
  if (!entry || entry.host) return false;
  const processIdentity = entry.structuredHost?.process ?? null;
  if (processIdentity && ownerAlive(processIdentity)) return false;
  if (!processIdentity && entry.status !== "dead" && entry.status !== "unhosted") return false;
  if (entry.claimOwner) {
    const claimOwner = structuredClaimIdentity(entry.claimOwner);
    if (!claimOwner || ownerAlive(claimOwner)) return false;
  }
  return true;
}

function terminalizeRolledBackMigrationDelivery(
  file: RegistryFile,
  deliveryId: string,
  intentId: string,
  reason: string,
): HeldDelivery | null {
  const delivery = file.heldDeliveries[deliveryId];
  if (!delivery || !["held", "assigned", "delivery-uncertain"].includes(delivery.state)) return null;
  const conversation = file.conversations[resolveConversationAlias(file, delivery.conversationId)];
  const migration = conversation?.migration;
  if (!conversation
    || !migration
    || migration.phase !== "rolled-back"
    || migration.intentId !== intentId
    /* #1705: its residue is only what it held. A delivery assigned before it existed, or one whose
       attempt began, was never its own: uncertain ones settle from the journal, never from here. */
    || !migrationHeldDelivery(file, conversation, delivery, migration)
    || awaitsAdoption(conversation, delivery)
    || !rolledBackMigrationOwnsDelivery(delivery, migration.updatedAt)) return null;
  terminalizeHeldDelivery(file, delivery, reason);
  return clone(delivery);
}

function reconfigureMigrationRequestId(owner: { operationId: string; revision: number }): string {
  return `reconfigure:${owner.operationId}:${owner.revision}`;
}

/**
 * Whether `migration` held this delivery (#1705). A record written since
 * `fencedBy` exists says so by its fence, and a fence naming any other
 * operation is not this migration's. A record from before names no owner: it
 * counts as this migration's only when the migration's intent is this
 * conversation's own and the record was admitted after that intent began,
 * which no earlier migration's hold can explain. Anything else is left as it is.
 */
function migrationHeldDelivery(
  file: RegistryFile,
  conversation: RegistryConversation,
  delivery: HeldDelivery,
  migration: Pick<ConversationMigration, "operationId" | "intentId">,
): boolean {
  if (delivery.state !== "held" || resolveConversationAlias(file, delivery.conversationId) !== conversation.id) return false;
  if (delivery.fencedBy) return delivery.fencedBy === migration.operationId;
  const intent = file.migrationIntents[migration.intentId];
  const admitted = Date.parse(delivery.createdAt);
  const began = intent ? Date.parse(intent.createdAt) : Number.NaN;
  return intent?.scope === "conversation"
    && delivery.conversationId === conversation.id
    && Number.isFinite(admitted)
    && Number.isFinite(began)
    && admitted > began;
}

/** A delivery a newer switch keeps, from the migration it superseded, for the migration it will create. */
function awaitsAdoption(conversation: RegistryConversation, delivery: HeldDelivery): boolean {
  const owner = conversation.reconfigure;
  return delivery.state === "held"
    && owner?.status === "applying"
    && Boolean(owner.keepsHeldFrom)
    && delivery.fencedBy === owner.keepsHeldFrom;
}

/**
 * Deliveries a retired migration held go back to the source generation with
 * everything they carried (#1705): text, images, command and client identity,
 * and attempts. Only the ones `migrationHeldDelivery` attributes to it move,
 * or, by operation id alone, the ones still fenced by a migration a newer
 * switch kept them from. Deliveries assigned before the switch, uncertain or
 * terminal ones, and held ones fenced by any other operation are untouched,
 * and nothing is failed. A delivery with no source generation to go to stays
 * held.
 */
function rearmFencedDeliveries(
  file: RegistryFile,
  conversation: RegistryConversation,
  retired: { migration?: Pick<ConversationMigration, "operationId" | "intentId"> | null; keptFrom?: string | null },
  assignedAt: string,
): void {
  const current = conversation.generations.at(-1);
  if (!current) return;
  for (const delivery of Object.values(file.heldDeliveries)) {
    const held = (retired.migration && migrationHeldDelivery(file, conversation, delivery, retired.migration))
      || (Boolean(retired.keptFrom) && delivery.state === "held" && delivery.fencedBy === retired.keptFrom
        && resolveConversationAlias(file, delivery.conversationId) === conversation.id);
    if (!held) continue;
    delivery.state = "assigned";
    delivery.fencedBy = null;
    delivery.waitReason = null;
    delivery.generationId = current.id;
    delivery.assignedAt = assignedAt;
    delivery.deliveredAt = null;
    delivery.error = null;
    syncDeliveryOperationOwnerState(file, delivery);
  }
}

/**
 * Held deliveries move under `operationId` (#1705): the ones `from` held,
 * when this transaction replaces or retires that migration, and the ones
 * still fenced by `keptFrom`. A record neither names stays as it is.
 */
function refenceHeldDeliveries(
  file: RegistryFile,
  conversation: RegistryConversation,
  operationId: string,
  from: { migration?: Pick<ConversationMigration, "operationId" | "intentId"> | null; keptFrom?: string | null },
): void {
  for (const identity of conversationIdentities(file, conversation.id)) {
    for (const key of registryOpenDeliveryKeys(file, identity, ["held"], "", 100)) {
      const delivery = file.heldDeliveries[key]!;
      if (delivery.fencedBy === operationId) continue;
      const held = (from.migration && migrationHeldDelivery(file, conversation, delivery, from.migration))
        || (from.keptFrom && delivery.fencedBy === from.keptFrom);
      if (!held) continue;
      delivery.fencedBy = operationId;
      delivery.waitReason = "switching-accounts";
    }
  }
}

/* A spawn that began before an account switch remains attributable to its
   birth account. The already-active engine-wide migration intent still
   applies to the new conversation through the existing coordinator
   contract — and through the SAME admission the drain itself uses, since
   an automatic intent enrolling a conversation nobody named is the
   eleventh automatic selection (#1279); a conversation-scoped reseat moves
   only its own thread. The migration record is the shared construction, so
   settlement cannot drift from the two paths that queue the same move.
   Answers whether the conversation was enrolled. */
function enrollSettledSpawnInDrain(file: RegistryFile, conversation: RegistryConversation, at: string): boolean {
  const activeIntent = Object.values(file.migrationIntents).find((intent) =>
    intent.engine === conversation.engine
    && engineScopedIntent(intent)
    && migrationIntentCanEnroll(file, intent, Date.parse(at)));
  const source = conversation.generations.at(-1);
  if (!activeIntent || conversation.pinnedAccountId || !source
    || source.accountId === activeIntent.targetId || conversation.migration
    || migrationEnrollmentAdmission(file, conversation, source, activeIntent).kind !== "accepted") return false;
  conversation.migration = conversationMigrationForIntent(
    conversation,
    source,
    activeIntent,
    migrationTurnIsBusy(file, conversation) ? "waiting-turn" : "requested",
    at,
  );
  conversation.updatedAt = at;
  return true;
}

/** Whether `launchId` names this conversation's fresh launch, still settling,
    on the account its current generation runs on (#2051). A settled launch no
    longer speaks for the account: from then on the conversation is ordinary
    work the lazy move may carry. */
/** The account each conversation's fresh launch chose, for every launch still
    settling: staged, its first message not yet delivered (#2051). */
function settlingLaunchAccounts(file: RegistryFile): Map<ViewerConversationId, string | null> {
  const accounts = new Map<ViewerConversationId, string | null>();
  for (const receipt of registryRowsMatching(file, "receipts", "state", ["starting", "path-pending"])) {
    if (receipt.purpose !== "launch" || (receipt.state !== "starting" && receipt.state !== "path-pending")) continue;
    accounts.set(resolveConversationAlias(file, receipt.conversationId), receipt.accountId);
  }
  return accounts;
}

function settlingLaunchChoseAccount(
  file: RegistryFile,
  conversationId: ViewerConversationId,
  generation: RegistryConversation["generations"][number],
  launchId: string | null | undefined,
): boolean {
  const receipt = launchId ? file.receipts[launchId] : undefined;
  return Boolean(receipt
    && receipt.purpose === "launch"
    && (receipt.state === "starting" || receipt.state === "path-pending")
    && resolveConversationAlias(file, receipt.conversationId) === conversationId
    && receipt.accountId === generation.accountId);
}

/** The in-flight migration a transaction is about to replace, whose held deliveries its replacement adopts. */
function inFlightMigration(conversation: RegistryConversation): ConversationMigration | null {
  return conversation.migration && IN_FLIGHT_MIGRATION_PHASES.has(conversation.migration.phase) ? { ...conversation.migration } : null;
}

/** A committed conversation reseat still owns sends carried to its successor
    until their delivery settles. A later lazy routing pass must not move that
    successor while its accepted continuation is waiting to run. */
function migrationTargetWithPendingDelivery(file: RegistryFile, conversation: RegistryConversation): string | null {
  const migration = conversation.migration;
  if (!migration || migration.phase === "rolled-back" || migration.phase === "failed-recoverable") return null;
  if (migration.phase !== "committed") return migration.targetId;
  if (file.migrationIntents[migration.intentId]?.scope !== "conversation") return null;
  const successorId = conversation.generations.at(-1)?.id;
  return Object.values(file.heldDeliveries).some((delivery) =>
    resolveConversationAlias(file, delivery.conversationId) === conversation.id
    && delivery.generationId === successorId
    && ["held", "assigned", "delivery-uncertain"].includes(delivery.state))
    ? migration.targetId : null;
}

/** The replacement migration, now on the conversation, adopts what the one it replaced held and what its owner kept. */
function adoptFencedDeliveries(
  file: RegistryFile,
  conversation: RegistryConversation,
  replaced: ConversationMigration | null,
  owner: ConversationReconfigureState | null = null,
): void {
  const migration = conversation.migration;
  if (!migration || !IN_FLIGHT_MIGRATION_PHASES.has(migration.phase)) return;
  refenceHeldDeliveries(file, conversation, migration.operationId, { migration: replaced, keptFrom: owner?.keepsHeldFrom ?? null });
  if (owner) delete owner.keepsHeldFrom;
}

/** Deliveries a switch kept, when it ends before a migration of its own adopted them: to the migration now in flight, if another holds the conversation, or else back to the source. */
function releaseKeptDeliveries(file: RegistryFile, conversation: RegistryConversation, keptFrom: string, at: string): void {
  const inFlight = inFlightMigration(conversation);
  if (inFlight) refenceHeldDeliveries(file, conversation, inFlight.operationId, { keptFrom });
  else rearmFencedDeliveries(file, conversation, { keptFrom }, at);
}

function retireReconfigureOwnedMigration(
  file: RegistryFile,
  conversation: RegistryConversation,
  owner: ConversationReconfigureState,
  heldDeliveries: "rearm" | "keep" = "rearm",
): ConversationMigration | null {
  const migration = conversation.migration;
  if (!migration || ["committed", "rolled-back", "failed-recoverable"].includes(migration.phase)) return null;
  const intent = file.migrationIntents[migration.intentId];
  const requestId = reconfigureMigrationRequestId(owner);
  if (intent?.scope !== "conversation" || !intent.requestIds.includes(requestId)) return null;

  const changedAt = now();
  const paths = new Set([conversation.generations.at(-1)?.path].filter((pathname): pathname is string => Boolean(pathname)));
  const signature = migrationReadinessSignature(file, conversation.engine, paths);
  if (intent.state !== "stopped") {
    intent.state = "stopped";
    intent.stoppedAt = changedAt;
    intent.updatedAt = changedAt;
  }
  queueAbandonedMigrationCleanup(file, conversation, changedAt);
  abandonPendingContinuityPaths(conversation);
  conversation.migration = {
    ...migration,
    phase: "rolled-back",
    pendingContinuityPaths: [],
    error: null,
    errorCode: null,
    updatedAt: changedAt,
  };
  /* A newer switch to another account keeps them held, fenced by this migration's operation, for the
     migration it creates to adopt; a record from before fences existed that it provably held is fenced
     now, so the keep names it. */
  if (heldDeliveries === "rearm") rearmFencedDeliveries(file, conversation, { migration }, changedAt);
  else refenceHeldDeliveries(file, conversation, migration.operationId, { migration });
  conversation.updatedAt = changedAt;
  advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
  return migration;
}

function transferReconfigureOwnedMigration(
  file: RegistryFile,
  conversation: RegistryConversation,
  owner: Pick<ConversationReconfigureState, "operationId" | "revision">,
  successor: Pick<ConversationReconfigureClaim, "operationId" | "revision">,
): void {
  const migration = conversation.migration;
  if (!migration || ["committed", "rolled-back", "failed-recoverable"].includes(migration.phase)) return;
  const intent = file.migrationIntents[migration.intentId];
  if (intent?.scope !== "conversation"
    || !intent.requestIds.includes(reconfigureMigrationRequestId(owner))) return;
  intent.requestIds = [
    ...intent.requestIds.filter((candidate) => !candidate.startsWith("reconfigure:")),
    reconfigureMigrationRequestId(successor),
  ];
  intent.updatedAt = now();
  conversation.updatedAt = intent.updatedAt;
}

export class MigrationRevisionError extends Error {
  constructor(readonly expected: number, readonly actual: number) {
    super("migration preview is stale");
    this.name = "MigrationRevisionError";
  }
}

/** The refusal of a retry whose minted attempt id another request's row owns. */
export const RETRY_ATTEMPT_ID_OWNED_ELSEWHERE = "the retry attempt's operation id is already owned by another request";

export class DeliveryReservationConflictError extends Error {
  constructor(message = "client message id is already reserved for another request") {
    super(message);
    this.name = "DeliveryReservationConflictError";
  }
}

const LEGACY_POLICY_RESTARTED_AT = "1970-01-01T00:00:00.000Z";

function emptyPolicy(restartedAt = now()): AutoBalancePolicy {
  return {
    enabled: true,
    revision: 0,
    cooldownUntil: null,
    departed: {},
    lastOutcome: null,
    lastTrigger: null,
    lastCheckAt: null,
    sustain: null,
    restartedAt,
  };
}

const EMPTY: RegistryFile = {
  version: 2,
  _jsonStoreId: null,
  agentStates: {}, agentStateJournal: {}, agentStateMetrics: {},
  entries: {},
  receipts: {},
  lineageEdges: {},
  memberships: {},
  identityMigrations: {},
  importedResumePanes: false,
  legacyResumePanes: { serverPid: null, panes: {} },
  conversations: {},
  conversationAliases: {},
  conversationRevision: { claude: 0, codex: 0, copilot: 0, antigravity: 0 },
  migrationIntents: {},
  engineRouting: { claude: { activeAccountId: null, revision: 0 }, codex: { activeAccountId: null, revision: 0 }, copilot: { activeAccountId: null, revision: 0 }, antigravity: { activeAccountId: null, revision: 0 } },
  autoBalance: { claude: emptyPolicy(), codex: emptyPolicy(), copilot: emptyPolicy(), antigravity: emptyPolicy() },
  quotaObservations: { claude: {}, codex: {}, copilot: {}, antigravity: {} },
  heldDeliveries: {},
  deliveryOperationOwners: {},
  deliveryEvidenceCompactions: {},
  pendingSuccessorCleanups: {},
  pendingSupersedence: {},
};

export class RegistryReadError extends Error {}

/** The conversations a single entry's grant decision reads, selected by the
    generation identity and path indexes when the file has them: those holding
    a generation of the entry and those recording its transcript path. Without
    the indexes the decision reads the whole collection, as it always did. */
function entryGrantAttestors(file: RegistryFile, key: SessionKey): ((entry: { artifactPath?: string | null }) => Array<[string, RegistryConversation]>) | undefined {
  if (!registryHasEntryKeyIndex(file) || !registryHasPathIndex(file)) return undefined;
  return (entry) => {
    const selected = new Map<string, RegistryConversation>();
    for (const conversation of registryConversationsForEntryKey(file, sessionKeyId(key))) selected.set(conversation.id, conversation);
    if (entry.artifactPath) for (const conversation of registryConversationsForPath(file, entry.artifactPath)) selected.set(conversation.id, conversation);
    return [...selected];
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A plain copy of a row read inside a keyed transaction. It keeps every own
    property, including one whose value is undefined, so a comparison over the
    copy answers as it does over the row a complete view holds. */
function detachedRow<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(detachedRow) as T;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) copy[key] = detachedRow((value as Record<string, unknown>)[key]);
  return copy as T;
}

function restoreOwnedChanges(current: unknown, retired: unknown, previous: unknown): unknown {
  if (JSON.stringify(retired) === JSON.stringify(previous)) return current;
  if (JSON.stringify(current) === JSON.stringify(retired)) return previous === undefined ? undefined : clone(previous);
  if (current && retired && previous && typeof current === "object" && typeof retired === "object" && typeof previous === "object"
    && !Array.isArray(current) && !Array.isArray(retired) && !Array.isArray(previous)) {
    const restored: Record<string, unknown> = { ...(current as Record<string, unknown>) };
    const keys = new Set([...Object.keys(retired), ...Object.keys(previous)]);
    for (const key of keys) {
      const value = restoreOwnedChanges(
        (current as Record<string, unknown>)[key],
        (retired as Record<string, unknown>)[key],
        (previous as Record<string, unknown>)[key],
      );
      if (value === undefined) delete restored[key]; else restored[key] = value;
    }
    return restored;
  }
  return current;
}

function now(): string {
  return new Date().toISOString();
}

const LIVE_CHILD_RECEIPT_STATES = new Set<SpawnReceipt["state"]>([
  "starting",
  "pane-bound",
  "host-verified",
  "prompt-delivered",
  "path-pending",
]);
export const LIVE_CHILD_HOST_STATES: ReadonlySet<AgentHostStatus> = new Set<AgentHostStatus>(["starting", "live", "idle", "handoff"]);
export const SPAWN_STARTING_ADMISSION_LEASE_MS = 2 * 60_000;

function childEntries(
  file: RegistryFile,
  childConversationId: ViewerConversationId,
  edge: SpawnLineageEdge,
  receipt: SpawnReceipt | null,
): AgentRegistryEntry[] {
  const keys = [receipt?.key, edge.childSessionKey];
  const child = file.conversations[childConversationId];
  const generation = child?.generations.at(-1);
  keys.push(generation ? sessionKeyFromTranscript(child.engine, generation.path) : null);
  return [...new Set(keys.filter((key): key is SessionKey => Boolean(key)).map(sessionKeyId))]
    .flatMap((key) => file.entries[key] ? [file.entries[key]!] : []);
}

function knownChildProcesses(receipt: SpawnReceipt | null, entries: AgentRegistryEntry[]): ProcessIdentity[] {
  return [
    receipt?.verifiedHost?.agent,
    receipt?.pane?.panePid,
    ...entries.map((entry) => entry.structuredHost?.process),
  ].filter((identity): identity is ProcessIdentity => Boolean(identity));
}

function liveViewerChildCount(file: RegistryFile, parentConversationId: ViewerConversationId): number {
  const canonicalParentId = resolveConversationAlias(file, parentConversationId);
  const liveChildren = new Set<ViewerConversationId>();
  for (const edge of Object.values(file.lineageEdges)) {
    if (edge.source !== "viewer-spawn" || resolveConversationAlias(file, edge.parentConversationId) !== canonicalParentId) continue;
    const childConversationId = resolveConversationAlias(file, edge.childConversationId);
    const receipt = edge.evidence.launchId ? file.receipts[edge.evidence.launchId] : null;
    const entries = childEntries(file, childConversationId, edge, receipt);
    const processes = knownChildProcesses(receipt, entries);
    if (processes.some((identity) => processIdentityMayOwn(identity))) {
      liveChildren.add(childConversationId);
      continue;
    }
    if (processes.length > 0) continue;
    if (receipt && LIVE_CHILD_RECEIPT_STATES.has(receipt.state)) {
      if (receipt.state === "starting") {
        if (Date.now() - Date.parse(receipt.createdAt) > SPAWN_STARTING_ADMISSION_LEASE_MS) continue;
      }
      liveChildren.add(childConversationId);
      continue;
    }
    if (entries.some((entry) => LIVE_CHILD_HOST_STATES.has(entry.status))) liveChildren.add(childConversationId);
  }
  return liveChildren.size;
}

function nativeGenerationId(pathname: string): string {
  /* A Copilot transcript is `<session-id>/events.jsonl`: the id is the directory. */
  if (path.basename(pathname) === "events.jsonl") {
    const directory = path.basename(path.dirname(pathname)).match(/^[0-9a-f-]{36}$/i)?.[0];
    if (directory) return directory.toLowerCase();
  }
  return path.basename(pathname).match(/([0-9a-f-]{36})(?:\.jsonl)?$/i)?.[1] ?? crypto.randomUUID();
}

function normalizeGeneration(value: NativeGeneration, policy?: McpGrantPolicy, engine?: AgentEngine): NativeGeneration {
  const raw = value as NativeGeneration & { antigravityAccountId?: unknown };
  const restoredAccountId = engine === "antigravity"
    && value.accountId === null
    && typeof raw.antigravityAccountId === "string"
    && raw.antigravityAccountId.length > 0
    ? raw.antigravityAccountId
    : value.accountId;
  const normalized: NativeGeneration & { antigravityAccountId?: unknown } = {
    ...value,
    accountId: restoredAccountId,
    launchProfile: emptyLaunchProfile(value.launchProfile ?? {}, policy),
    historyHash: typeof value.historyHash === "string" ? value.historyHash : null,
    host: value.host && typeof value.host === "object" ? value.host : null,
  };
  delete normalized.antigravityAccountId;
  return normalized;
}

function normalizeProviderRetry(value: unknown): ProviderRetryEvidence | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const retry = value as Partial<ProviderRetryEvidence>;
  if (typeof retry.at !== "string" || typeof retry.retryAt !== "string") return null;
  return {
    at: retry.at,
    retryAt: retry.retryAt,
    status: typeof retry.status === "number" ? retry.status : null,
    error: typeof retry.error === "string" ? retry.error : null,
  };
}

function normalizeStructuredHost(value: unknown): StructuredHostColumns | null {
  if (!value || typeof value !== "object") return null;
  const host = value as Partial<StructuredHostColumns>;
  if (host.kind !== "codex-app-server" && host.kind !== "claude-broker" && host.kind !== "copilot-acp" && host.kind !== "antigravity-acp") return null;
  const eventCursor = (value as Record<string, unknown>).eventCursor;
  if (eventCursor !== undefined && (!Number.isSafeInteger(eventCursor) || (eventCursor as number) < 0)) {
    throw new Error("structured host event cursor is invalid");
  }
  const processIdentity = host.process && typeof host.process === "object"
    && typeof host.process.pid === "number"
    ? {
        pid: host.process.pid,
        startIdentity: typeof host.process.startIdentity === "string" ? host.process.startIdentity : null,
        ...(typeof host.process.bootEpoch === "string" ? { bootEpoch: host.process.bootEpoch } : {}),
      }
    : null;
  const memory = normalizeHostMemory(host.memory);
  const scope = host.scope === undefined ? null : normalizeAgentScope(host.scope);
  if (host.scope !== undefined && !scope) throw new Error("recorded agent scope identity is malformed");
  if (scope && memory?.unit && scope.unit !== memory.unit) throw new Error("recorded agent scope identities disagree");
  const signalDomain = normalizeAgentSignalDomain(host.signalDomain);
  if (signalDomain && processIdentity && !sameRecordedProcessIdentity(processIdentity, signalDomain.native)) {
    throw new Error("structured host signal identity is contradictory");
  }
  return {
    kind: host.kind,
    ...(typeof host.installId === "string" && /^[a-f0-9]{16}$/.test(host.installId) ? { installId: host.installId } : {}),
    ...(host.supportProcesses?.length ? { supportProcesses: normalizeStructuredTerminationSurvivors(host.supportProcesses) } : {}),
    ...(host.viewerMcp !== undefined ? { viewerMcp: normalizeViewerMcpObservation(host.viewerMcp) } : {}),
    ...(host.exitProcess ? { exitProcess: host.exitProcess } : {}),
    ...(signalDomain ? { signalDomain } : {}),
    ...(normalizeSignalBoundaryOff(host.signalBoundary) ? { signalBoundary: normalizeSignalBoundaryOff(host.signalBoundary)! } : {}),
    endpoint: typeof host.endpoint === "string" ? host.endpoint : "",
    process: processIdentity ?? ((scope || memory?.unit) ? host.exitProcess ?? null : null),
    eventCursor: eventCursor === undefined ? 0 : eventCursor as number,
    protocolVersion: typeof host.protocolVersion === "string" ? host.protocolVersion : null,
    writerClaimEpoch: Number.isSafeInteger(host.writerClaimEpoch) && (host.writerClaimEpoch ?? -1) >= 0 ? host.writerClaimEpoch! : 0,
    activeTurnRef: typeof host.activeTurnRef === "string" ? host.activeTurnRef : null,
    attentionVerified: host.attentionVerified ?? Array.isArray(host.pendingAttention),
    ...(host.agentStateAttention && Array.isArray(host.agentStateAttention.pending) && typeof host.agentStateAttention.unverified === "boolean"
      ? { agentStateAttention: { pending: host.agentStateAttention.pending.filter(ref => typeof ref === "string" && ref.length <= 128).slice(0, 32),
          unverified: host.agentStateAttention.unverified || host.agentStateAttention.pending.length > 32 || host.agentStateAttention.pending.some(ref => typeof ref !== "string" || ref.length > 128) } } : {}),
    agentStateNativePromptAnchor: validNativePromptAnchor(host.agentStateNativePromptAnchor) ? host.agentStateNativePromptAnchor : null,
    agentStateNativeTurnId: typeof host.agentStateNativeTurnId === "string" ? host.agentStateNativeTurnId.slice(0, 256) : null,
    agentStateNativePromptOrdinal: Number.isSafeInteger(host.agentStateNativePromptOrdinal) && host.agentStateNativePromptOrdinal! > 0 ? host.agentStateNativePromptOrdinal : null,
    agentStateTurnStartedAt: typeof host.agentStateTurnStartedAt === "number" && Number.isFinite(host.agentStateTurnStartedAt) ? host.agentStateTurnStartedAt : null,
    pendingAttention: Array.isArray(host.pendingAttention)
      ? host.pendingAttention.filter((item): item is string => typeof item === "string")
      : [],
    activeFlags: Array.isArray(host.activeFlags)
      ? host.activeFlags.filter((item): item is string => typeof item === "string")
      : [],
    ...(Array.isArray(host.pendingPermissions) && host.pendingPermissions.length > 0
      ? { pendingPermissions: normalizePendingPermissions(host.pendingPermissions) }
      : {}),
    ...(normalizePendingQuestions(host.pendingQuestions).length > 0
      ? { pendingQuestions: normalizePendingQuestions(host.pendingQuestions) }
      : {}),
    ...(normalizePendingToolUses(host.pendingToolUses).length > 0
      ? { pendingToolUses: normalizePendingToolUses(host.pendingToolUses) }
      : {}),
    ...(scope ? { scope } : {}),
    ...(memory ? { memory } : {}),
    ...(normalizeHostEndCause(host.ended) ? { ended: normalizeHostEndCause(host.ended)! } : {}),
    ...(normalizeProviderRetry(host.providerRetry) ? { providerRetry: normalizeProviderRetry(host.providerRetry) } : {}),
    ...(Number.isSafeInteger(host.releaseHandoffClaimEpoch) && (host.releaseHandoffClaimEpoch ?? -1) >= 0
      ? { releaseHandoffClaimEpoch: host.releaseHandoffClaimEpoch }
      : {}),
  };
}

/** An unresolved scope belongs to its original process until verified teardown. */
function preserveStructuredScope(current: StructuredHostColumns | null | undefined, next: StructuredHostColumns | null | undefined): StructuredHostColumns | null | undefined {
  const scope = recordedAgentScope(current);
  if (!scope) return next;
  const root = current?.process ?? current?.exitProcess;
  const replacement = next?.process ?? next?.exitProcess;
  if (!next || Boolean(root) !== Boolean(replacement) || (root && replacement && !sameRecordedProcessIdentity(root, replacement))
    || ((next.scope || next.memory?.unit) && !sameAgentScope(scope, recordedAgentScope(next)))) {
    throw new Error("structured host scope must be retired before replacement");
  }
  return { ...next, scope };
}

function normalizeStructuredTerminationSurvivors(value: unknown, minimumPid = 2): ProcessIdentity[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("structured termination survivor evidence is malformed");
  return value.map((identity: unknown) => {
    if (identity === null || typeof identity !== "object") {
      throw new Error("structured termination survivor identity is malformed");
    }
    const candidate = identity as Partial<ProcessIdentity>;
    if (!Number.isSafeInteger(candidate.pid) || candidate.pid! < minimumPid
      || (typeof candidate.startIdentity !== "string" && candidate.startIdentity !== null)
      || (candidate.bootEpoch !== undefined && typeof candidate.bootEpoch !== "string" && candidate.bootEpoch !== null)) {
      throw new Error("structured termination survivor identity is malformed");
    }
    return {
      pid: candidate.pid!,
      startIdentity: candidate.startIdentity,
      ...(candidate.bootEpoch === undefined ? {} : { bootEpoch: candidate.bootEpoch }),
    };
  });
}

function parseDeferredSetupFailure(text: string): DeferredStructuredSpawnFailure {
  const record = JSON.parse(text) as Partial<DeferredStructuredSpawnFailure> | null;
  const evidence = record?.evidence;
  if (!record || typeof record.launchId !== "string" || !record.launchId
    || typeof record.conversationId !== "string" || !record.conversationId
    || typeof record.setupStartedAt !== "string" || !Number.isFinite(Date.parse(record.setupStartedAt))
    || typeof record.reason !== "string" || !record.reason
    || !evidence || typeof evidence !== "object" || Array.isArray(evidence)
    || !hasSetupCleanupEvidence(evidence)) throw new Error("invalid deferred setup failure");
  normalizeStructuredTerminationSurvivors([record.owner], 1);
  if (evidence.cleanupScope !== undefined && !validSetupScope(evidence.cleanupScope)) throw new Error("invalid setup scope");
  for (const field of ["startWithheld", "execAckWithheld", "cleanupSurvivors", "cleanupCovered"] as const) {
    normalizeStructuredTerminationSurvivors(evidence[field]);
  }
  if (evidence.refused !== undefined) {
    if (!Array.isArray(evidence.refused)) throw new Error("invalid refused setup identities");
    for (const item of evidence.refused) {
      if (typeof item?.engine !== "boolean") throw new Error("invalid refused setup identity");
      normalizeStructuredTerminationSurvivors([item.identity]);
    }
  }
  if (evidence.cleanupUnresolvedPids !== undefined
    && (!Array.isArray(evidence.cleanupUnresolvedPids)
      || evidence.cleanupUnresolvedPids.some(pid => !Number.isSafeInteger(pid) || pid <= 0))) {
    throw new Error("invalid unresolved setup identities");
  }
  if ((evidence.cleanupIncomplete !== undefined && evidence.cleanupIncomplete !== true)
    || (evidence.cleanupTreeUnverified !== undefined && evidence.cleanupTreeUnverified !== true)) {
    throw new Error("invalid deferred setup flags");
  }
  return record as DeferredStructuredSpawnFailure;
}

function storedPaneAgent(value: AgentRegistryEntry): ProcessIdentity | null {
  const agent = (value.host as { agent?: Partial<ProcessIdentity> } | null)?.agent ?? value.paneAgent;
  if (!agent || !Number.isSafeInteger(agent.pid) || agent.pid! <= 0) return null;
  return {
    pid: agent.pid!,
    startIdentity: typeof agent.startIdentity === "string" ? agent.startIdentity : null,
    ...(agent.bootEpoch === undefined ? {} : { bootEpoch: agent.bootEpoch }),
  };
}

/** Whether the pane agent a stored row named still runs. A pid that answers
    under an unreadable start identity counts as running. */
export function storedPaneAgentRuns(
  entry: Pick<AgentRegistryEntry, "paneAgent"> | null | undefined,
  probe: { processIdentity(pid: number): string | null; pidAlive(pid: number): boolean },
): boolean {
  const agent = entry?.paneAgent;
  if (!agent) return false;
  if (agent.startIdentity === null) return probe.pidAlive(agent.pid);
  const identity = probe.processIdentity(agent.pid);
  return identity === null ? probe.pidAlive(agent.pid) : identity === agent.startIdentity;
}

function normalizeEntry(value: AgentRegistryEntry, policy?: McpGrantPolicy): AgentRegistryEntry {
  const terminationSurvivors = normalizeStructuredTerminationSurvivors(value.structuredTerminationSurvivors);
  const raw = value as AgentRegistryEntry & { antigravityAccountId?: unknown };
  const restoredAccountId = value.key?.engine === "antigravity"
    && value.accountId === null
    && typeof raw.antigravityAccountId === "string"
    && raw.antigravityAccountId.length > 0
    ? raw.antigravityAccountId
    : value.accountId;
  const normalized: AgentRegistryEntry & {
    antigravityAccountId?: unknown;
    antigravityProjection?: unknown;
    antigravityProjections?: unknown;
  } = {
    ...value,
    accountId: restoredAccountId,
    ...(value.launchProfile ? { launchProfile: emptyLaunchProfile(value.launchProfile, policy) } : {}),
    /* A row written while agents ran in terminal panes names a pane as its
       host. Nothing can reach that pane any more, so the row loads without a
       host; with no structured host either, it is unhosted. The pane's agent
       process is kept: recovery waits for it to exit. */
    host: null,
    ...(storedPaneAgent(value) ? { paneAgent: storedPaneAgent(value)! } : {}),
    status: value.host && !value.structuredHost && value.status !== "dead" ? "unhosted" : value.status,
    structuredHost: normalizeStructuredHost(value.structuredHost),
    ...(value.structuredHost?.exitProcess ? { hostExitProcess: value.structuredHost.exitProcess } : {}),
    ...(terminationSurvivors === undefined ? {} : { structuredTerminationSurvivors: terminationSurvivors }),
  };
  delete normalized.antigravityAccountId;
  delete normalized.antigravityProjection;
  delete normalized.antigravityProjections;
  return normalized;
}

function normalizeLineageEdge(value: SpawnLineageEdge): SpawnLineageEdge {
  const reviewsConversationId = typeof value.reviewsConversationId === "string" && value.reviewsConversationId.startsWith("conversation_")
    ? value.reviewsConversationId as ViewerConversationId
    : null;
  const role = typeof value.role === "string" && value.role.trim() ? value.role.trim() : null;
  return {
    ...value,
    kind: value.kind === "review" || reviewsConversationId || role === "reviewer" ? "review" : "spawn",
    role,
    reviewsConversationId,
  };
}

function normalizeMemberships(value: unknown): RegistryFile["memberships"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const normalized: RegistryFile["memberships"] = {};
  for (const [conversationId, rows] of Object.entries(value)) {
    if (!conversationId.startsWith("conversation_") || !Array.isArray(rows)) continue;
    const valid = rows.flatMap((candidate): DurableConversationMembership[] => {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
      const row = candidate as Partial<DurableConversationMembership>;
      if ((row.kind !== "flow" && row.kind !== "pipeline" && row.kind !== "orchestrator")
        || typeof row.containerId !== "string" || !row.containerId
        || typeof row.role !== "string" || !row.role
        || typeof row.slot !== "string" || !row.slot) return [];
      const runtime = row.runtime && typeof row.runtime === "object"
        && (row.runtime.engine === "claude" || row.runtime.engine === "codex" || row.runtime.engine === "antigravity")
        ? {
            engine: row.runtime.engine,
            model: typeof row.runtime.model === "string" ? row.runtime.model : null,
            effort: typeof row.runtime.effort === "string" ? row.runtime.effort : null,
          }
        : null;
      return [{
        conversationId: conversationId as ViewerConversationId,
        kind: row.kind,
        containerId: row.containerId,
        role: row.role,
        slot: row.slot,
        stageId: typeof row.stageId === "string" ? row.stageId : null,
        stageOrder: Number.isInteger(row.stageOrder) ? row.stageOrder! : null,
        round: Number.isInteger(row.round) ? row.round! : null,
        parentConversationId: typeof row.parentConversationId === "string" && row.parentConversationId.startsWith("conversation_")
          ? row.parentConversationId as ViewerConversationId
          : null,
        runtime,
        createdAt: typeof row.createdAt === "string" ? row.createdAt : now(),
      }];
    });
    if (valid.length) normalized[conversationId] = valid;
  }
  return normalized;
}

function normalizeIdentityMigrations(value: unknown): RegistryFile["identityMigrations"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([key, candidate]) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const marker = candidate as Record<string, unknown>;
    const quarantinedRekeys = marker.quarantinedRekeys ?? 0;
    if (typeof marker.completedAt !== "string"
      || !Number.isSafeInteger(marker.retitled) || (marker.retitled as number) < 0
      || !Number.isSafeInteger(marker.rekeyed) || (marker.rekeyed as number) < 0
      || !Number.isSafeInteger(quarantinedRekeys) || (quarantinedRekeys as number) < 0
      || !Number.isSafeInteger(marker.edgesStamped) || (marker.edgesStamped as number) < 0) return [];
    return [[key, {
      completedAt: marker.completedAt,
      retitled: marker.retitled as number,
      rekeyed: marker.rekeyed as number,
      quarantinedRekeys: quarantinedRekeys as number,
      edgesStamped: marker.edgesStamped as number,
    }]];
  }));
}

function normalizeProviderReceipt(value: ProviderReceipt | null | undefined): ProviderReceipt | null {
  if (!value || typeof value !== "object") return null;
  return {
    ...value,
    continuityPaths: Array.isArray(value.continuityPaths)
      ? value.continuityPaths.filter((pathname): pathname is string => typeof pathname === "string")
      : [],
  };
}

function normalizeConversationReconfigure(value: unknown): ConversationReconfigureState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<ConversationReconfigureState>;
  const profile = (input: unknown): ConversationReconfigureProfile | null => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const item = input as Partial<ConversationReconfigureProfile>;
    if ((item.model !== null && typeof item.model !== "string")
      || (item.effort !== null && typeof item.effort !== "string")
      || (item.fast !== null && typeof item.fast !== "boolean")) return null;
    if (item.serviceTier !== undefined && item.serviceTier !== null && typeof item.serviceTier !== "string") return null;
    return {
      model: item.model ?? null, effort: item.effort ?? null, fast: item.fast ?? null,
      ...(item.serviceTier !== undefined ? { serviceTier: item.serviceTier } : {}),
    };
  };
  const current = profile(candidate.profile);
  const previous = profile(candidate.previousProfile);
  if (!current || !previous
    || typeof candidate.operationId !== "string" || !candidate.operationId
    || !Number.isSafeInteger(candidate.revision) || candidate.revision! < 0
    || (candidate.status !== "applying" && candidate.status !== "applied" && candidate.status !== "failed" && candidate.status !== "cancelled")) return null;
  return {
    operationId: candidate.operationId,
    revision: candidate.revision!,
    status: candidate.status,
    profile: current,
    previousProfile: previous,
    accountId: typeof candidate.accountId === "string" ? candidate.accountId : null,
    error: typeof candidate.error === "string" ? candidate.error : null,
    ...(candidate.status === "applying" && typeof candidate.keepsHeldFrom === "string" && candidate.keepsHeldFrom
      ? { keepsHeldFrom: candidate.keepsHeldFrom }
      : {}),
  };
}

function normalizeReconfigureWithdrawals(value: unknown): ConversationReconfigureWithdrawal[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is ConversationReconfigureWithdrawal => Boolean(item)
      && typeof (item as ConversationReconfigureWithdrawal).operationId === "string"
      && (item as ConversationReconfigureWithdrawal).operationId.length > 0
      && typeof (item as ConversationReconfigureWithdrawal).at === "string")
    .map((item) => ({ operationId: item.operationId, at: item.at }))
    .slice(-RECONFIGURE_WITHDRAWAL_LIMIT);
}

function normalizeSwitchHold(value: unknown): ConversationSwitchHold | null {
  const hold = value as Partial<ConversationSwitchHold> | null | undefined;
  if (!hold || typeof hold !== "object") return null;
  if (typeof hold.operationId !== "string" || typeof hold.accountId !== "string"
    || typeof hold.reason !== "string" || typeof hold.at !== "string") return null;
  return { operationId: hold.operationId, accountId: hold.accountId, reason: hold.reason, at: hold.at };
}

function normalizeConversation(value: RegistryConversation, policy?: McpGrantPolicy): RegistryConversation {
  const generations = Array.isArray(value.generations)
    ? value.generations.map((generation) => normalizeGeneration(generation, policy, value.engine))
    : [];
  const current = generations.at(-1);
  const legacyContinuity = (value.migration as (ConversationMigration & { continuityPaths?: unknown }) | null)?.continuityPaths;
  const providerReceipt = normalizeProviderReceipt(value.migration?.providerReceipt);
  const successorLaunchProfile = value.migration?.successorLaunchProfile
    && typeof value.migration.successorLaunchProfile === "object"
    && !Array.isArray(value.migration.successorLaunchProfile)
    ? emptyLaunchProfile(value.migration.successorLaunchProfile, policy)
    : null;
  const pendingContinuityPaths = Array.isArray(value.migration?.pendingContinuityPaths)
    ? value.migration.pendingContinuityPaths.filter((pathname): pathname is string => typeof pathname === "string")
    : value.migration?.phase !== "committed" && providerReceipt
      ? [...new Set([...providerReceipt.continuityPaths, providerReceipt.path])]
      : [];
  const migration = value.migration && typeof value.migration === "object"
    ? {
      ...value.migration,
      errorCode: value.migration.errorCode ?? null,
      operationId: value.migration.operationId ?? `${value.migration.intentId}:${value.id}:${value.migration.revision}`,
      sourceGenerationId: value.migration.sourceGenerationId ?? current?.id ?? "",
      successorLaunchProfile,
      providerReceipt,
      pendingContinuityPaths,
      boardProject: typeof value.migration.boardProject === "string" ? value.migration.boardProject : null,
      boardOperationId: typeof value.migration.boardOperationId === "string" ? value.migration.boardOperationId : null,
      boardPlacementProject: typeof value.migration.boardPlacementProject === "string" ? value.migration.boardPlacementProject : null,
    }
    : null;
  const continuityPaths = [...new Set([
    ...(Array.isArray(value.continuityPaths) ? value.continuityPaths.filter((pathname): pathname is string => typeof pathname === "string") : []),
    ...(Array.isArray(legacyContinuity) ? legacyContinuity.filter((pathname): pathname is string => typeof pathname === "string") : []),
    ...(migration?.providerReceipt?.continuityPaths ?? []),
  ])];
  const abandonedContinuityPaths = Array.isArray(value.abandonedContinuityPaths)
    ? [...new Set(value.abandonedContinuityPaths.filter((pathname): pathname is string => typeof pathname === "string"))]
    : [];
  const providerForkPaths = Array.isArray((value as Partial<RegistryConversation>).providerForkPaths)
    ? [...new Set(value.providerForkPaths.filter((pathname): pathname is string => typeof pathname === "string"))]
      .filter((pathname) => continuityPaths.includes(pathname))
    : [];
  const rawOptOut = (value as Partial<RegistryConversation>).migrationOptOut;
  const migrationOptOut = rawOptOut
    && (typeof rawOptOut.targetId === "string" || rawOptOut.targetId === null)
    && typeof rawOptOut.updatedAt === "string"
    ? {
      targetId: rawOptOut.targetId,
      updatedAt: rawOptOut.updatedAt,
      ...(typeof rawOptOut.order === "number" && Number.isFinite(rawOptOut.order) ? { order: rawOptOut.order } : {}),
    }
    : null;
  const rawSupersededBy = (value as Partial<RegistryConversation>).supersededBy;
  const supersededBy = rawSupersededBy
    && typeof rawSupersededBy.conversationId === "string"
    && rawSupersededBy.conversationId.startsWith("conversation_")
    && typeof rawSupersededBy.at === "string"
    ? {
        conversationId: rawSupersededBy.conversationId as ViewerConversationId,
        at: rawSupersededBy.at,
        reason: rawSupersededBy.reason === "stage-retry" || rawSupersededBy.reason === "manual"
          ? rawSupersededBy.reason
          : "recovery-spawn" as const,
      }
    : null;
  return {
    ...value,
    incomingDeliveryHealth: normalizeIncomingDeliveryHealth(value.incomingDeliveryHealth),
    deliveryAdmissionSeq: Number.isSafeInteger(value.deliveryAdmissionSeq) && value.deliveryAdmissionSeq! > 0 ? value.deliveryAdmissionSeq : undefined,
    generations,
    continuityPaths,
    abandonedContinuityPaths,
    providerForkPaths,
    projectOwnership: normalizeProjectOwnership((value as Partial<RegistryConversation>).projectOwnership),
    pinnedAccountId: typeof (value as Partial<RegistryConversation>).pinnedAccountId === "string"
      ? (value as Partial<RegistryConversation>).pinnedAccountId
      : null,
    reconfigure: normalizeConversationReconfigure((value as Partial<RegistryConversation>).reconfigure),
    reconfigureWithdrawals: normalizeReconfigureWithdrawals((value as Partial<RegistryConversation>).reconfigureWithdrawals),
    switchHold: normalizeSwitchHold((value as Partial<RegistryConversation>).switchHold),
    migration,
    creditGuardReseat: value.creditGuardReseat && typeof value.creditGuardReseat.intentId === "string"
      && value.creditGuardReseat.intentId.length > 0 && typeof value.creditGuardReseat.evidence === "string"
      && /^[a-f0-9]{64}$/.test(value.creditGuardReseat.evidence)
      ? { intentId: value.creditGuardReseat.intentId, evidence: value.creditGuardReseat.evidence } : undefined,
    migrationOptOut,
    supersededBy,
    agentRole: normalizeAgentRole((value as Partial<RegistryConversation>).agentRole),
    delegationDepth: normalizeDelegationDepth((value as Partial<RegistryConversation>).delegationDepth),
    launcher: normalizeSpawnLauncher((value as Partial<RegistryConversation>).launcher),
    ...((value as Partial<RegistryConversation>).operatorOrigin === true ? { operatorOrigin: true as const } : {}),
    turn: value.turn && typeof value.turn === "object"
      ? { state: value.turn.state, source: value.turn.source, terminalAt: value.turn.terminalAt ?? null, observedAt: value.turn.observedAt ?? null }
      : { state: "unknown", source: "empty", terminalAt: null, observedAt: null },
    /* A record written before the stamp existed cannot claim it, and the
       absence is the answer rather than a gap to fill in: nothing about the
       file it came from says its notes were ever written. */
    deliveryEvidenceTracked: (value as Partial<RegistryConversation>).deliveryEvidenceTracked === true,
    ...(value.retiredAgentPhrases === undefined ? {} : { retiredAgentPhrases: normalizeRetiredPhrases(value.retiredAgentPhrases) }),
  };
}

function normalizePolicy(value: AutoBalancePolicy | undefined): AutoBalancePolicy {
  const fallback = emptyPolicy(LEGACY_POLICY_RESTARTED_AT);
  if (!value || typeof value !== "object") return fallback;
  return {
    ...fallback,
    ...value,
    departed: value.departed && typeof value.departed === "object" ? value.departed : {},
    lastOutcome: value.lastOutcome && typeof value.lastOutcome === "object" ? value.lastOutcome : null,
    sustain: value.sustain && typeof value.sustain === "object" ? value.sustain : null,
  };
}

function writeConversationLaunchProfile(
  file: RegistryFile,
  conversation: RegistryConversation,
  generation: NativeGeneration,
  patch: ConversationReconfigureProfile,
): void {
  // Explicit tier snapshots restore rollback exactly; speed-only edits clear a changed tier.
  const tier = generation.launchProfile.serviceTier ?? null;
  const serviceTier = patch.serviceTier !== undefined ? patch.serviceTier : serviceTierForSpeed(tier, patch.fast);
  const resolvedPatch = { ...patch, serviceTier };
  generation.launchProfile = emptyLaunchProfile({ ...generation.launchProfile, ...resolvedPatch });
  const entry = file.entries[sessionKeyId({ engine: conversation.engine, sessionId: generation.id })];
  if (entry) {
    entry.launchProfile = emptyLaunchProfile({ ...(entry.launchProfile ?? generation.launchProfile), ...resolvedPatch });
    entry.updatedAt = now();
  }
  conversation.updatedAt = now();
}

function canonicalHeldDeliveryCommand(
  value: HeldDeliveryCommandInput | HeldDeliveryCommand | undefined,
  deliveryId: string,
): HeldDeliveryCommand {
  const command: HeldDeliveryCommand = {
    operationId: value?.operationId || deliveryId,
    kind: value?.kind === "steer" ? "steer" : value?.kind === "inject" ? "inject" : "send",
    policy: value?.policy === "queue" || value?.policy === "context-or-queue" || value?.policy === "steer-if-active" || value?.policy === "steer-or-queue"
      ? value.policy
      : "interrupt-active",
  };
  if (value?.turnId === null || typeof value?.turnId === "string") command.turnId = value.turnId;
  if (value?.onlyIfIdle !== undefined) command.onlyIfIdle = value.onlyIfIdle;
  /* #1117: authorship rides the held record so a migration replay keeps it.
     Re-validated on every normalization — a corrupt persisted origin drops
     rather than replaying as a forged attribution. */
  const origin = parseMessageOrigin(value?.origin);
  if (origin) command.origin = origin;
  if (typeof value?.cohortAt === "string" && Number.isFinite(Date.parse(value.cohortAt))) command.cohortAt = value.cohortAt;
  if (typeof value?.roleMemoryRevision === "string" && /^[a-f0-9]{64}$/.test(value.roleMemoryRevision)
    && command.operationId.startsWith("spawn_message_")) command.roleMemoryRevision = value.roleMemoryRevision;
  return command;
}

function heldDeliveryRequestDigest(
  conversationId: ViewerConversationId,
  text: string,
  command: Pick<HeldDeliveryCommand, "kind" | "policy" | "turnId" | "onlyIfIdle" | "roleMemoryRevision">,
): string {
  const turnFence = command.turnId === undefined
    ? ["absent"]
    : ["present", command.turnId];
  return crypto.createHash("sha256").update(JSON.stringify([
    "held-delivery-request-v1",
    conversationId,
    text,
    command.kind,
    command.policy,
    turnFence,
    ...(command.onlyIfIdle ? [["idle", command.onlyIfIdle.revision, command.onlyIfIdle.writerClaim]] : []),
    ...(command.roleMemoryRevision ? [["role-memory-revision", command.roleMemoryRevision]] : []),
  ])).digest("hex");
}

/** The request digest a reservation for this payload would carry, for a row
    written without one (A2): an adopted or handed-off admission and a later
    reservation under the same key agree. */
export function deliveryRequestDigest(
  conversationId: ViewerConversationId,
  text: string,
  commandInput: HeldDeliveryCommandInput,
): string {
  return heldDeliveryRequestDigest(conversationId, text, canonicalHeldDeliveryCommand(commandInput, "direct-admission"));
}

/** Reverse alias traversal uses the value index, including aliases of aliases. */
function conversationIdentities(file: RegistryFile, id: ViewerConversationId): ViewerConversationId[] {
  const canonicalId = resolveConversationAlias(file, id);
  const ids = new Set<ViewerConversationId>([canonicalId]);
  for (const current of ids) {
    for (const alias of registryKeysMatching(file, "conversationAliases", "alias", current)) ids.add(alias as ViewerConversationId);
  }
  return [...ids].filter(identity => resolveConversationAlias(file, identity) === canonicalId);
}

function conversationRows<C extends "heldDeliveries" | "deliveryOperationOwners" | "deliveryEvidenceCompactions">(
  file: RegistryFile, collection: C, id: ViewerConversationId,
): RegistryFile[C][string][] {
  return registryRowsMatching(file, collection, "conversationId", conversationIdentities(file, id));
}

/** One conversation's delivery rows with their keys, its aliases included,
    read through the conversation index. A per-request reader that enumerated
    the whole collection read every archived delivery and operation owner of
    the history on each call (#2761). */
export function conversationRegistryEntries<C extends "heldDeliveries" | "deliveryOperationOwners">(
  file: RegistryFile, collection: C, id: ViewerConversationId,
): Array<[string, RegistryFile[C][string]]> {
  const rows = file[collection] as Record<string, RegistryFile[C][string]>;
  return registryKeysMatching(file, collection, "conversationId", conversationIdentities(file, id))
    .flatMap((key) => {
      const row = rows[key];
      return row ? [[key, row] as [string, RegistryFile[C][string]]] : [];
    });
}

/** Recovery hydrates only this message key and recipient. The bound refuses
 * ambiguous or hostile histories before any command bodies are decoded. */
export const DELIVERY_KEY_ROW_LIMIT = 256;
export function deliveryRegistryEntriesForKey<C extends "heldDeliveries" | "deliveryOperationOwners">(
  file: RegistryFile, collection: C, clientMessageId: string, recipients?: readonly string[],
): Array<[string, RegistryFile[C][string]]> {
  return withViewerOperation("registry.delivery-key", () => performanceSpans.sync("registry.delivery-key", () => {
    const filters: { field: "clientMessageId" | "conversationId"; value: string | readonly string[] }[] = [
      { field: "clientMessageId", value: clientMessageId },
    ];
    if (recipients) {
      const identities = [...new Set(recipients.flatMap(id => conversationIdentities(file, id as ViewerConversationId)))];
      if (identities.length === 0) return [];
      filters.push({ field: "conversationId", value: identities });
    }
    const keys = registryKeysMatchingBounded(file, collection, filters, DELIVERY_KEY_ROW_LIMIT + 1);
    if (keys.length > DELIVERY_KEY_ROW_LIMIT) throw new Error("delivery key recovery exceeds its row budget");
    const rows = file[collection] as Record<string, RegistryFile[C][string]>;
    return keys.flatMap(key => {
      const row = rows[key];
      return row ? [[key, row] as [string, RegistryFile[C][string]]] : [];
    });
  }));
}

export interface ConversationAuthorityFacts {
  id: string;
  superseded: boolean;
  hasGeneration: boolean;
  project: string | null;
  directories: string[];
}

function heldDeliveryRequestDigests(
  file: RegistryFile,
  conversationId: ViewerConversationId,
  text: string,
  command: Pick<HeldDeliveryCommand, "kind" | "policy" | "turnId" | "onlyIfIdle">,
): Set<string> {
  const identities = conversationIdentities(file, conversationId);
  return new Set([...identities].map((identity) => heldDeliveryRequestDigest(identity, text, command)));
}

export const CORRUPT_HELD_DELIVERY_IMAGES_ERROR =
  "held delivery image references are corrupt; send the message again to re-admit its images";

function normalizeHeldDelivery(value: HeldDelivery): HeldDelivery {
  let state = value.state ?? "held";
  const text = typeof value.text === "string" ? value.text : "";
  const command = canonicalHeldDeliveryCommand(value.command, value.id);
  let idleFenceCorrupt = false;
  if (command.onlyIfIdle !== undefined) {
    try {
      command.onlyIfIdle = parseRuntimeIdleKillFence(command.onlyIfIdle);
      idleFenceCorrupt = command.kind !== "send" || command.policy !== "queue" || command.turnId !== null;
    } catch { idleFenceCorrupt = true; }
    if (idleFenceCorrupt && state !== "delivered") state = "failed";
  }
  const legacyDigest = text
    ? heldDeliveryRequestDigest(value.conversationId, text, command)
    : null;
  const payloadKind = value.payloadKind ?? "text";
  const parsedImages = parseStructuredImageRefs(value.runtimeImages ?? [], 16);
  /* Malformed, missing, and empty persisted refs keep an image reservation in
     a visible recoverable failure state with zero host actuation. Delivered
     tombstones retain their terminal state. */
  const imagesCorrupt = state !== "delivered"
    && (parsedImages === null
      || (payloadKind === "runtime-images"
        && (!Array.isArray(value.runtimeImages) || parsedImages.length === 0)));
  if (imagesCorrupt) state = "failed";
  const runtimeImages = parsedImages ?? [];
  let contentDigest = typeof value.contentDigest === "string" ? value.contentDigest : null;
  if (!contentDigest && !imagesCorrupt && state !== "delivered" && (payloadKind === "text" || payloadKind === "runtime-images")) {
    try { contentDigest = structuredContent(text, runtimeImages).contentDigest; } catch { /* legacy invalid records stay recoverable */ }
  }
  return {
    ...value,
    runtimeConversationId: typeof value.runtimeConversationId === "string" && value.runtimeConversationId.startsWith("conversation_")
      ? value.runtimeConversationId as ViewerConversationId
      : value.conversationId,
    text: state === "delivered" ? "" : text,
    clientMessageId: value.clientMessageId ?? null,
    payloadKind,
    runtimeImages,
    contentDigest,
    artifactPaths: Array.isArray(value.artifactPaths)
      ? value.artifactPaths.filter((pathname): pathname is string => typeof pathname === "string")
      : [],
    command,
    requestDigest: typeof value.requestDigest === "string" ? value.requestDigest : legacyDigest,
    recoveryIntent: value.recoveryIntent === "reclaimed-host" ? value.recoveryIntent : null,
    state,
    primaryFailure: state === "failed" ? normalizeRuntimeDeliveryFailure(value.primaryFailure) : undefined,
    fencedBy: state === "held" && typeof value.fencedBy === "string" ? value.fencedBy : null,
    waitReason: state === "held" && value.waitReason === "switching-accounts" ? value.waitReason : null,
    admissionSeq: Number.isSafeInteger(value.admissionSeq) && value.admissionSeq! > 0 ? value.admissionSeq : undefined,
    generationId: imagesCorrupt ? null : value.generationId ?? null,
    attempts: Number.isInteger(value.attempts) ? value.attempts : 0,
    assignedAt: imagesCorrupt ? null : value.assignedAt ?? null,
    deliveredAt: value.deliveredAt ?? null,
    error: imagesCorrupt ? CORRUPT_HELD_DELIVERY_IMAGES_ERROR
      : idleFenceCorrupt ? "held continuation idle fence is invalid" : value.error ?? null,
  };
}

function deliveriesForOperation(file: RegistryFile, operationId: string): HeldDelivery[] {
  const named = registryRowsMatching(file, "heldDeliveries", "command.operationId", operationId);
  const legacy = file.heldDeliveries[operationId];
  if (legacy?.command.operationId === operationId && !named.some(row => row.id === legacy.id)) named.push(legacy);
  return named;
}

function terminalDeliveryState(
  delivery: HeldDelivery | null | undefined,
): Extract<HeldDelivery["state"], "delivered" | "failed"> | null {
  return delivery?.state === "delivered" || delivery?.state === "failed" ? delivery.state : null;
}

export const MISSING_DELIVERY_TRANSCRIPT = "recipient transcript is missing, delivery remains unverified";

/** A worktree move can register continuity before discovery updates the
 * generation. Never substitute another session or a successor generation. */
export function claudeDeliveryPaths(file: RegistryFile, owner: DeliveryOperationOwner): string[] {
  const conversation = file.conversations[resolveConversationAlias(file, owner.conversationId)];
  const id = owner.targetGenerationId ?? file.heldDeliveries[owner.deliveryId]?.generationId;
  const generation = conversation?.generations.find(candidate => candidate.id === id);
  if (!generation || conversation?.engine !== "claude") return [];
  const entry = file.entries[sessionKeyId({ engine: "claude", sessionId: generation.id })];
  const alternatives = [...conversation.continuityPaths, entry?.artifactPath];
  const paths = new Set([generation.path]);
  for (const name of alternatives) {
    if (name && sessionKeyFromTranscript("claude", name)?.sessionId === generation.id) paths.add(name);
  }
  // An old native address may now live in the shared store. Derive only
  // the standard projects/slug/session layout and let the async open
  // distinguish an absent mirror from a temporarily unreadable one.
  const slug = path.dirname(generation.path);
  const projects = path.dirname(slug);
  const home = path.dirname(projects);
  if (path.basename(projects) === "projects" && path.basename(generation.path) === generation.id + ".jsonl"
    && (home === legacyClaudeHome() || path.dirname(home) === claudeAccountsRoot())) {
    paths.add(path.join(sharedClaudeProjectsRoot(), path.basename(slug), generation.id + ".jsonl"));
  }
  return [...paths];
}

const OPERATOR_DISCARDED_DELIVERY_REASON = "delivery-discarded";

function discardableDeliveryFailure(error: string | null, disposition: DeliveryTerminalDisposition | null,
  reason = OPERATOR_DISCARDED_DELIVERY_REASON): boolean {
  return error === reason || disposition === "unverified" || (disposition === null
    && !error?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX));
}

/** The in-memory reader returns the same startup identities as SQLite: only
 * what is needed to revisit a reservation after compaction. */
export function terminalDeliveryPage(file: RegistryFile, after: string, limit: number) {
  return registryCollectionPage(file, "heldDeliveries", after, limit,
    { field: "state", value: ["delivery-uncertain", "failed"] }).map(id => {
    const delivery = file.heldDeliveries[id]!;
    const operationId = delivery.command.operationId;
    const owner = file.deliveryOperationOwners[operationId];
    return { id, operationId, conversationId: delivery.conversationId, state: delivery.state,
      transcriptMissing: Number(delivery.error === MISSING_DELIVERY_TRANSCRIPT),
      settledAt: owner?.deliveryId === id && owner.terminalState === "failed" ? owner.settledAt : null };
  });
}

function terminalDeliveryFailureIsAbsorbing(delivery: HeldDelivery): boolean {
  return delivery.state === "failed"
    && (delivery.error === MISSING_DELIVERY_TRANSCRIPT
      || delivery.error === OPERATOR_DISCARDED_DELIVERY_REASON
      || delivery.error?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX) === true);
}

/**
 * Copies a reservation's settlement onto the durable owner row.
 *
 * The disposition is written by whoever settled the reservation and knows what
 * it proved; a later sync that passes none (reservation compaction runs one on
 * every pass) keeps the recorded answer rather than blanking it.
 */
function syncDeliveryOperationOwnerState(
  file: RegistryFile,
  delivery: HeldDelivery,
  disposition?: DeliveryTerminalDisposition,
  observeOutcome = disposition !== undefined,
): void {
  const owner = file.deliveryOperationOwners[delivery.command.operationId];
  if (owner?.deliveryId !== delivery.id) return;
  if (delivery.admissionSeq !== undefined) owner.admissionSeq = delivery.admissionSeq;
  if (delivery.generationId) owner.targetGenerationId = delivery.generationId;
  owner.evidenceText ??= delivery.text;
  owner.evidenceImageCount ??= delivery.runtimeImages.length;
  const terminalState = terminalDeliveryState(delivery);
  owner.terminalState = terminalState;
  if (terminalState === null) {
    delete owner.incomingHealthOutcome;
    if (delivery.state === "delivery-uncertain" && !owner.incomingUncertaintyObserved
      && !owner.incomingUncertaintyAcknowledgement) recordIncomingDeliveryOwner(file, owner, true);
    owner.terminalDisposition = null;
    owner.terminalReason = null;
    delete owner.primaryFailure;
    delete delivery.primaryFailure;
    owner.settledAt = null;
    return;
  }
  owner.terminalDisposition = terminalState === "delivered"
    ? "delivered"
    : disposition ?? owner.terminalDisposition ?? null;
  owner.terminalReason = delivery.error ?? owner.terminalReason ?? null;
  owner.primaryFailure = terminalState === "failed" ? normalizeRuntimeDeliveryFailure(delivery.primaryFailure) : undefined;
  owner.settledAt = delivery.deliveredAt ?? owner.settledAt ?? now();
  const outcome = terminalState === "delivered" ? "delivered" : owner.terminalDisposition === "lost" ? "failed" : "unverified";
  if (observeOutcome && owner.incomingHealthOutcome !== outcome) recordIncomingDeliveryOwner(file, owner);
}

function recordIncomingDeliveryOwner(file: RegistryFile, owner: DeliveryOperationOwner, pendingUncertainty = false): void {
  const conversation = file.conversations[resolveConversationAlias(file, owner.conversationId)];
  const state = !pendingUncertainty && owner.terminalState === "delivered" ? "delivered"
    : !pendingUncertainty && owner.terminalDisposition === "lost" ? "failed" : "unverified";
  const counted = state === "unverified" && !owner.incomingUncertaintyAcknowledgement;
  if (conversation) {
    const admissionSeq = owner.admissionSeq ?? file.heldDeliveries[owner.deliveryId]?.admissionSeq;
    const previous = owner.incomingUncertaintyObserved && !counted
      ? incomingHealthWithAdoptedOwners(file, conversation) : conversation.incomingDeliveryHealth;
    const health = pendingUncertainty && previous ? { ...previous }
      : incomingDeliveryOutcome(previous, state, now(), owner.terminalReason, admissionSeq);
    const operationId = owner.command.operationId;
    const ordered = admissionSeq === undefined || previous?.lastOutcomeAdmissionSeq === undefined || admissionSeq >= previous.lastOutcomeAdmissionSeq;
    if (ordered || pendingUncertainty) health.lastOperationId = operationId.length <= 200 ? operationId : undefined;
    if (state === "failed" && ordered) health.episodeId = health.failures > 1
      ? previous?.episodeId
      : operationId.length <= 200 ? operationId : `sha256:${crypto.createHash("sha256").update(operationId).digest("hex")}`;
    health.uncertain = Math.max(0, (health.uncertain ?? 0) + Number(counted) - Number(owner.incomingUncertaintyObserved === true));
    conversation.incomingDeliveryHealth = health;
  }
  if (!pendingUncertainty) owner.incomingHealthOutcome = state;
  if (counted) owner.incomingUncertaintyObserved = true;
  else delete owner.incomingUncertaintyObserved;
}

/** Older fork adoption could move a counted owner without its contribution.
    Retained owners establish a floor, and the stored count can include older
    owners whose records were compacted. */
function* adoptedDeliveryOwners(file: RegistryFile, id: ViewerConversationId, indexed?: SqliteAgentRegistryStore) {
  if (!indexed) {
    const ids = conversationIdentities(file, id);
    if (ids.length > 1) yield* registryRowsMatching(file, "deliveryOperationOwners", "conversationId", ids);
    return;
  }
  if (!registryKeysMatchingBounded(file, "conversationAliases", [{ field: "alias", value: id }], 1).length) return;
  for (const value of indexed.inventoryIdentities(id)) {
    for (const key of indexed.reaperMatchingKeys("deliveryOperationOwners", { field: "conversationId", value })) {
      const owner = indexed.reaperRow("deliveryOperationOwners", key);
      if (owner) yield owner;
    }
  }
}

function incomingHealthWithAdoptedOwners(file: RegistryFile, conversation: RegistryConversation,
  indexed?: SqliteAgentRegistryStore): IncomingDeliveryHealth | undefined {
  const health = conversation.incomingDeliveryHealth;
  let retained = 0;
  let lastAt: string | null = null;
  for (const owner of adoptedDeliveryOwners(file, conversation.id, indexed)) {
    if (!owner.incomingUncertaintyObserved) continue;
    retained++;
    const at = owner.settledAt ?? owner.createdAt;
    if (!lastAt || at > lastAt) lastAt = at;
  }
  if (!lastAt || retained <= (health?.uncertain ?? 0)) return health;
  return { ...(health ?? incomingDeliveryOutcome(undefined, "unverified", lastAt, null)), uncertain: retained };
}

function placeDeliveryForRetryInFile(
  file: RegistryFile,
  delivery: HeldDelivery,
  allowUncertain: boolean,
): HeldDelivery {
  /* A stop that has not reached the conversation yet cancelled what its
     migration held, this delivery included, before anything is placed. */
  settleStoppedMigrationOf(file, delivery.conversationId);
  if (delivery.state === "delivered" || delivery.error === MISSING_DELIVERY_TRANSCRIPT) return delivery;
  if (delivery.state === "delivery-uncertain" && !allowUncertain) {
    throw new Error("uncertain delivery requires an explicit client retry");
  }
  if (allowUncertain && delivery.state !== "delivery-uncertain") {
    throw new Error("delivery outcome is already resolved");
  }
  const conversation = file.conversations[resolveConversationAlias(file, delivery.conversationId)];
  const paths = new Set([conversation?.generations.at(-1)?.path]
    .filter((pathname): pathname is string => Boolean(pathname)));
  const signature = conversation ? migrationReadinessSignature(file, conversation.engine, paths) : "";
  const migrationBlocksDelivery = conversation?.migration
    && ["waiting-turn", "requested", "preparing", "successor-starting", "verifying"]
      .includes(conversation.migration.phase);
  if (migrationBlocksDelivery) {
    delivery.state = "held";
    delivery.fencedBy = conversation.migration!.operationId;
    delivery.waitReason = "switching-accounts";
    delivery.generationId = null;
    delivery.assignedAt = null;
    delivery.deliveredAt = null;
    delivery.error = null;
    syncDeliveryOperationOwnerState(file, delivery);
    advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
    return delivery;
  }
  const current = conversation?.generations.at(-1);
  if (!current) {
    delivery.state = "failed";
    delivery.deliveredAt = null;
    delivery.error = "delivery target is unavailable and remains recoverable";
    syncDeliveryOperationOwnerState(file, delivery);
    if (conversation) advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
    return delivery;
  }
  delivery.state = "assigned";
  delivery.waitReason = null;
  delivery.generationId = current.id;
  delivery.assignedAt = now();
  delivery.deliveredAt = null;
  delivery.error = null;
  syncDeliveryOperationOwnerState(file, delivery);
  advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
  return delivery;
}

/** Strict initial-message ownership. The idempotency key, operation id, and
    canonical conversation must all name the same launch; paths and display
    aliases never participate in this join. */
function initialSpawnReceiptOf(file: RegistryFile, delivery: HeldDelivery): SpawnReceipt | null {
  const clientMessageId = delivery.clientMessageId;
  if (!clientMessageId || !clientMessageId.startsWith("spawn_")) return null;
  const launchId = clientMessageId.slice("spawn_".length);
  if (delivery.command.operationId !== `spawn_message_${launchId}`) return null;
  const receipt = file.receipts[launchId];
  if (!receipt
    || receipt.purpose !== "launch"
    || resolveConversationAlias(file, receipt.conversationId) !== resolveConversationAlias(file, delivery.conversationId)) return null;
  return receipt;
}

/** A terminal first-message delivery failure makes its launch receipt terminal
    too. Leaving the receipt path-pending would keep the operator card live
    without a retry action even though its only prompt can no longer arrive. */
function failInitialSpawnReceiptForDelivery(file: RegistryFile, delivery: HeldDelivery): void {
  if (delivery.state !== "failed") return;
  const receipt = initialSpawnReceiptOf(file, delivery);
  if (!receipt || ["completed", "failed", "conflicted"].includes(receipt.state)) return;
  // Deadline admission already proved no journal command was created. Keep
  // that staged identity live until its reaper settles the original runtime
  // operation and fences projection cleanup. Other terminal delivery causes
  // retain the existing immediate receipt behavior.
  if (receipt.transport === "structured" && stagedLaunchRecovery(receipt)
    && delivery.error?.startsWith("staged launch publication deadline expired")) return;
  receipt.state = "failed";
  receipt.error = delivery.error ?? "initial prompt delivery failed";
  markFailedLaunchReporting(receipt);
  const bound = receipt.key ? file.entries[sessionKeyId(receipt.key)] : null;
  if (!receipt.hostSetup || receipt.hostSetup.cleanupConfirmed
    || (bound?.structuredHost?.process && bound.structuredHostOperationId === receipt.launchId)) receipt.admissionOwner = null;
}

/** Fresh spawn admissions running in this process, from the durable
    reservation through the membership record, by launch id. */
const spawnAdmissionsInFlight = new Set<string>();

/** How long a reservation whose task membership never committed keeps a live
    admission owner. The admission's own writer deadline is 30 seconds, after
    which its owner has recorded membership, failed the receipt or released
    custody; an owner still recorded past this bound holds nothing. */
export const UNCONSUMED_ADMISSION_OWNER_BOUND_MS = 2 * 60_000;

/** Whether a reservation whose membership is not yet committed may still be
    committing it: its admission runs in this process, or a live owner holds it
    inside the bound. Such a launch is never retired; it admits or fails by
    itself. */
export function spawnReceiptAdmissionLive(receipt: SpawnReceipt, ownerAlive: (owner: ProcessIdentity) => boolean,
  nowMs = Date.now()): boolean {
  if (receipt.state !== "starting" || receipt.membershipAdmitted !== false || receipt.key || receipt.pane) return false;
  if (spawnAdmissionsInFlight.has(receipt.launchId)) return true;
  if (!receipt.admissionOwner || !ownerAlive(receipt.admissionOwner)) return false;
  const created = Date.parse(receipt.createdAt);
  return !Number.isFinite(created) || nowMs - created < UNCONSUMED_ADMISSION_OWNER_BOUND_MS;
}

/** See {@link AgentRegistry.spawnReceiptDispatchStranded}. */
export function spawnReceiptStranded(receipt: SpawnReceipt, ownerAlive: (owner: ProcessIdentity) => boolean): boolean {
  return receipt.transport === "structured" && receipt.state === "starting" && !receipt.key && !receipt.pane
    && !receipt.rejection && receipt.membershipAdmitted !== false && !receipt.hostSetupStartedAt && !receipt.queuedPinnedSpawn
    && (!receipt.admissionOwner || !ownerAlive(receipt.admissionOwner));
}

function markFailedLaunchReporting(receipt: SpawnReceipt, announce = true): void {
  const reporting = receipt.failureReporting;
  if (!reporting || !receipt.membershipAdmitted || receipt.rejection || !announce) receipt.failureAnnouncementSuppressed = true;
  receipt.failureReporting = { ...reporting, failedAt: reporting?.failedAt ?? now(), lifecycle: reporting?.lifecycle ?? false,
    notice: reporting?.notice ?? false, task: reporting?.task ?? false };
  receipt.failureRepairState = "pending";
}

/** Converge terminal launch and initial-delivery state in both directions.

    - #653: a terminal failed receipt with a never-attempted `held` delivery.
    - #922: a never-started delivery already cancelled/failed while its receipt
      stayed pending, or an attempts-zero `assigned` row after a promote race.

    Only attempts-zero held/assigned rows are failed from receipt evidence. An
    attempted/uncertain delivery keeps its ambiguity and settles from its own
    journal outcome. Returns changed delivery ids and is idempotent. */
function terminalizeFailedSpawnDeliveriesInFile(file: RegistryFile, onlyLaunchId?: string, onlyDeliveryId?: string): string[] {
  const changed: string[] = [];
  /* A launch's first message carries its launch in its operation id, so one
     launch's failure reads that row by index, not every retained delivery. */
  const selected = onlyDeliveryId === undefined ? undefined : file.heldDeliveries[onlyDeliveryId];
  const deliveries = onlyDeliveryId !== undefined ? (selected ? [selected] : []) : onlyLaunchId === undefined
    ? Object.values(file.heldDeliveries)
    : registryRowsMatching(file, "heldDeliveries", "command.operationId", `spawn_message_${onlyLaunchId}`);
  for (const delivery of deliveries) {
    const receipt = initialSpawnReceiptOf(file, delivery);
    if (!receipt) continue;
    /* A launch's own failure ends its own first message; other launches'
       rows are the convergence's (docs/design/delivery-progress-and-drain.md, C5). */
    if (onlyLaunchId !== undefined && receipt.launchId !== onlyLaunchId) continue;
    if (delivery.state === "failed" && !["completed", "failed", "conflicted"].includes(receipt.state)) {
      const previousState = receipt.state;
      failInitialSpawnReceiptForDelivery(file, delivery);
      if (receipt.state !== previousState) changed.push(delivery.id);
      continue;
    }
    const receiptFailed = receipt.state === "failed" || receipt.state === "conflicted";
    const neverAttempted = delivery.attempts === 0
      && (delivery.state === "held" || delivery.state === "assigned");
    if (!receiptFailed || !neverAttempted) continue;
    terminalizeHeldDelivery(file, delivery, "spawn failed before its initial message was delivered");
    changed.push(delivery.id);
  }
  return changed;
}

interface DeliveryReservationInspection {
  canonicalId: ViewerConversationId;
  existing: HeldDelivery | undefined;
  requestDigest: string;
  terminalOperationRetry: DeliveryOperationOwner | null;
  /** A terminal FAILED reservation whose key the request is taking over: it can
      never actuate, so a changed payload under its client message id is a NEW
      logical message, not a conflict. `holdDelivery` releases its key claim. */
  supersededFailed: HeldDelivery | null;
}

/**
 * Whether a reservation's own record says the message may already have reached
 * the recipient (#1131).
 *
 * `delivery-uncertain` says it outright: an attempt started and nothing came
 * back. A terminal failure says it too when the settlement that wrote it could
 * not prove otherwise — that is exactly what the `unverified` disposition is —
 * and the two must behave the same, because an answer that says "verify before
 * sending again" cannot be followed by an exact replay that quietly sends
 * again. Every other failure is an ordinary recoverable one whose retry
 * contract is the same-key replay it has always had.
 */
export function deliveryMayHaveArrived(file: RegistryFile, delivery: HeldDelivery): boolean {
  if (delivery.state === "delivery-uncertain") return true;
  if (delivery.state !== "failed") return false;
  return file.deliveryOperationOwners[delivery.command.operationId]?.terminalDisposition === "unverified";
}

function inspectDeliveryReservation(
  file: RegistryFile,
  conversationId: ViewerConversationId,
  text: string,
  clientMessageId: string | null,
  contentDigest: string | null,
  commandInput: HeldDeliveryCommandInput,
): DeliveryReservationInspection {
  const canonicalId = resolveConversationAlias(file, conversationId);
  let existing = clientMessageId ? deliveryRegistryEntriesForKey(file, "heldDeliveries", clientMessageId, [canonicalId])
    .find(([, item]) => resolveConversationAlias(file, item.conversationId) === canonicalId
      && item.clientMessageId === clientMessageId)?.[1] : undefined;
  const requestedCommand = canonicalHeldDeliveryCommand(commandInput, existing?.id ?? "pending-delivery");
  // An identified relay owns its receipt as that authenticated sender. Ordinary
  // historical sends retain their stamp-upgrade compatibility, but neither an
  // operator nor another sender can acquire a relay's reservation (or vice versa).
  const boundRelay = (command: HeldDeliveryCommand): boolean => command.origin?.kind === "agent"
    && (command.origin.role === "orchestrator" || command.origin.role === "gateway" || command.origin.role === "legatus")
    && Boolean(command.origin.conversationId);
  const sameRelayOwner = (command: HeldDeliveryCommand): boolean =>
    (!boundRelay(command) && !boundRelay(requestedCommand))
    || sameMessageOrigin(command.origin, requestedCommand.origin);
  if (existing && !sameRelayOwner(existing.command)) throw new DeliveryReservationConflictError();
  // Reservation retention must not release an authenticated author's key.
  // Check the longer-lived owner even when a new caller has no operation ID,
  // before the runtime journal can replay another author's receipt under it.
  const owners = clientMessageId ? deliveryRegistryEntriesForKey(file, "deliveryOperationOwners", clientMessageId, [canonicalId])
    .filter(([, owner]) => owner.clientMessageId === clientMessageId
      && resolveConversationAlias(file, owner.conversationId) === canonicalId) : [];
  if (owners.some(([, owner]) => !sameRelayOwner(owner.command))) {
    throw new DeliveryReservationConflictError();
  }
  const requestDigest = heldDeliveryRequestDigest(canonicalId, text, requestedCommand);
  const requestedDigests = heldDeliveryRequestDigests(file, canonicalId, text, requestedCommand);
  const payloadChanged = Boolean(
    (existing?.requestDigest && !requestedDigests.has(existing.requestDigest))
    || (existing?.contentDigest && contentDigest && contentDigest !== existing.contentDigest));
  let supersededFailed: HeldDelivery | null = null;
  if (payloadChanged) {
    /* An in-flight or delivered reservation genuinely owns its key: refusing a
       changed payload is the guard's whole purpose. A terminal FAILED record
       can never actuate — leaving it the key would poison the conversation
       forever, refusing every legitimately new message the client stamps with
       a key whose first attempt it no longer remembers. A corrupt-image
       failure keeps its claim: its recovery contract is an exact same-key
       replay. */
    if (existing!.state !== "failed" || existing!.error === CORRUPT_HELD_DELIVERY_IMAGES_ERROR) {
      throw new DeliveryReservationConflictError();
    }
    supersededFailed = existing!;
    existing = undefined;
  }
  let terminalOperationRetry: DeliveryOperationOwner | null = null;
  // Reservation and journal retention can both have elapsed. A surviving
  // original still answers an exact replay. A different payload after
  // expiry remains a fresh admission. A retry is never the original.
  if (!existing && !supersededFailed) {
    for (const [operationId, owner] of owners) {
      if (owner.retryOfOperationId || operationId === commandInput.operationId) continue;
      const matches = requestedDigests.has(owner.requestDigest)
        && (!owner.contentDigest || !contentDigest || owner.contentDigest === contentDigest);
      if (owner.terminalState === "failed" && owner.terminalDisposition !== "unverified"
        && owner.terminalReason !== CORRUPT_HELD_DELIVERY_IMAGES_ERROR) continue;
      if (!matches && owner.terminalState === "delivered") continue;
      if (!matches || !owner.terminalState || terminalOperationRetry || commandInput.operationId) {
        throw new DeliveryReservationConflictError();
      }
      terminalOperationRetry = clone(owner);
    }
  }
  if (!existing && commandInput.operationId) {
    const ownedDelivery = registryRowsMatching(file, "heldDeliveries", "command.operationId", requestedCommand.operationId)[0];
    const operationOwner = file.deliveryOperationOwners[requestedCommand.operationId]
      ?? (ownedDelivery?.requestDigest ? {
        conversationId: ownedDelivery.conversationId,
        runtimeConversationId: ownedDelivery.runtimeConversationId,
        clientMessageId: ownedDelivery.clientMessageId,
        deliveryId: ownedDelivery.id,
        command: ownedDelivery.command,
        requestDigest: ownedDelivery.requestDigest,
        contentDigest: ownedDelivery.contentDigest,
        createdAt: ownedDelivery.createdAt,
        terminalState: terminalDeliveryState(ownedDelivery),
      } : null);
    const matchingOwner = operationOwner
      && resolveConversationAlias(file, operationOwner.conversationId) === canonicalId
      && operationOwner.clientMessageId === clientMessageId
      && sameRelayOwner(operationOwner.command)
      && requestedDigests.has(operationOwner.requestDigest)
      && (!operationOwner.contentDigest || !contentDigest || operationOwner.contentDigest === contentDigest);
    if (operationOwner && !matchingOwner) {
      throw new DeliveryReservationConflictError("operation id is already reserved for another client message");
    }
    if (matchingOwner && operationOwner.terminalState) terminalOperationRetry = clone(operationOwner);
  }
  return { canonicalId, existing, requestDigest, terminalOperationRetry, supersededFailed };
}

function terminalDeliveryReplay(
  inspection: DeliveryReservationInspection,
  text: string,
  clientMessageId: string | null,
  payloadKind: HeldDelivery["payloadKind"],
  runtimeImages: readonly StructuredImageRef[],
  contentDigest: string | null,
): HeldDelivery | null {
  if (inspection.existing?.state === "delivered"
    || inspection.existing?.error === CORRUPT_HELD_DELIVERY_IMAGES_ERROR) {
    return clone(inspection.existing);
  }
  const retry = inspection.terminalOperationRetry;
  if (!retry?.terminalState) return null;
  return {
    id: retry.deliveryId,
    conversationId: inspection.canonicalId,
    runtimeConversationId: retry.runtimeConversationId,
    text,
    createdAt: retry.createdAt,
    clientMessageId,
    payloadKind,
    runtimeImages: runtimeImages.map((image) => ({ ...image })),
    contentDigest,
    artifactPaths: [],
    command: retry.command,
    requestDigest: retry.requestDigest,
    state: retry.terminalState,
    generationId: null,
    attempts: 0,
    assignedAt: null,
    deliveredAt: retry.terminalState === "delivered" ? retry.settledAt ?? retry.createdAt : null,
    error: retry.terminalState === "failed" ? retry.terminalReason ?? "delivery failed" : null,
  };
}

function normalizedDisposition(value: unknown): DeliveryTerminalDisposition | null {
  return value === "delivered" || value === "lost" || value === "unverified" ? value : null;
}

function normalizeDeliveryOperationOwners(
  value: unknown,
  heldDeliveries: RegistryFile["heldDeliveries"],
): RegistryFile["deliveryOperationOwners"] {
  const owners: RegistryFile["deliveryOperationOwners"] = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [operationId, candidate] of Object.entries(value)) {
      if (!operationId || !candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const owner = candidate as Partial<DeliveryOperationOwner> & { settledDelivery?: HeldDelivery };
      if (typeof owner.conversationId !== "string" || !owner.conversationId.startsWith("conversation_")
        || (owner.clientMessageId !== null && typeof owner.clientMessageId !== "string")
        || typeof owner.deliveryId !== "string" || !owner.deliveryId
        || typeof owner.requestDigest !== "string" || !owner.requestDigest) continue;
      const settledCandidate = owner.settledDelivery && typeof owner.settledDelivery === "object"
        ? normalizeHeldDelivery(owner.settledDelivery)
        : null;
      const settledDelivery = settledCandidate?.id === owner.deliveryId
        && settledCandidate.command.operationId === operationId
        && settledCandidate.requestDigest === owner.requestDigest
        && terminalDeliveryState(settledCandidate) !== null
        ? settledCandidate
        : null;
      const referencedCandidate = heldDeliveries[owner.deliveryId];
      const referencedDelivery = referencedCandidate?.command.operationId === operationId
        && referencedCandidate.requestDigest === owner.requestDigest
        ? referencedCandidate
        : null;
      const terminalState = referencedDelivery
        ? terminalDeliveryState(referencedDelivery)
        : owner.terminalState === "delivered" || owner.terminalState === "failed"
          ? owner.terminalState
          : terminalDeliveryState(settledDelivery);
      const acknowledgement = normalizeDeliveryUncertaintyAcknowledgement(owner.incomingUncertaintyAcknowledgement);
      owners[operationId] = {
        conversationId: owner.conversationId as ViewerConversationId,
        runtimeConversationId: typeof owner.runtimeConversationId === "string" && owner.runtimeConversationId.startsWith("conversation_")
          ? owner.runtimeConversationId as ViewerConversationId
          : heldDeliveries[owner.deliveryId]?.runtimeConversationId ?? owner.conversationId as ViewerConversationId,
        clientMessageId: owner.clientMessageId,
        deliveryId: owner.deliveryId,
        command: { ...canonicalHeldDeliveryCommand(owner.command, operationId), operationId },
        requestDigest: owner.requestDigest,
        ...(typeof owner.batchId === "string" && /^inbox_[a-f0-9]{32}$/.test(owner.batchId) ? { batchId: owner.batchId } : {}),
        contentDigest: typeof owner.contentDigest === "string"
          ? owner.contentDigest
          : referencedDelivery?.contentDigest ?? settledDelivery?.contentDigest ?? null,
        targetGenerationId: typeof owner.targetGenerationId === "string"
          ? owner.targetGenerationId
          : referencedDelivery?.generationId ?? settledDelivery?.generationId ?? null,
        ...(owner.retiredAgentWords === undefined ? {} : {
          retiredAgentWords: Array.isArray(owner.retiredAgentWords) && owner.retiredAgentWords.every(word => typeof word === "string")
            ? owner.retiredAgentWords : null,
        }),
        evidenceText: typeof owner.evidenceText === "string"
          ? owner.evidenceText
          : referencedDelivery?.text ?? settledDelivery?.text ?? null,
        evidenceImageCount: Number.isSafeInteger(owner.evidenceImageCount) && owner.evidenceImageCount! >= 0
          ? owner.evidenceImageCount
          : referencedDelivery?.runtimeImages.length ?? settledDelivery?.runtimeImages.length ?? 0,
        createdAt: typeof owner.createdAt === "string"
          ? owner.createdAt
          : referencedDelivery?.createdAt ?? settledDelivery?.createdAt ?? LEGACY_POLICY_RESTARTED_AT,
        ...(Number.isSafeInteger(owner.admissionSeq) && owner.admissionSeq! > 0 ? { admissionSeq: owner.admissionSeq }
          : referencedDelivery?.admissionSeq ? { admissionSeq: referencedDelivery.admissionSeq }
            : settledDelivery?.admissionSeq ? { admissionSeq: settledDelivery.admissionSeq } : {}),
        retryOfOperationId: typeof owner.retryOfOperationId === "string" && owner.retryOfOperationId
          ? owner.retryOfOperationId
          : null,
        terminalState,
        /* A row written before the disposition existed keeps `null`, which is
           read as "unproven" — never as a fenced send that may be resent. */
        terminalDisposition: terminalState === "delivered"
          ? "delivered"
          : normalizedDisposition(owner.terminalDisposition),
        primaryFailure: terminalState === "failed"
          ? normalizeRuntimeDeliveryFailure(owner.primaryFailure ?? referencedDelivery?.primaryFailure ?? settledDelivery?.primaryFailure) : undefined,
        terminalReason: typeof owner.terminalReason === "string"
          ? owner.terminalReason
          : referencedDelivery?.error ?? settledDelivery?.error ?? null,
        settledAt: typeof owner.settledAt === "string"
          ? owner.settledAt
          : referencedDelivery?.deliveredAt ?? settledDelivery?.deliveredAt ?? null,
        ...(["delivered", "failed", "unverified"].includes(owner.incomingHealthOutcome ?? "") ? { incomingHealthOutcome: owner.incomingHealthOutcome } : {}),
        ...(owner.incomingUncertaintyObserved === true ? { incomingUncertaintyObserved: true as const } : {}),
        ...(acknowledgement ? { incomingUncertaintyAcknowledgement: acknowledgement } : {}),
        ...(owner.directAdmission === "native-queue-add" ? { directAdmission: owner.directAdmission } : {}),
        ...(owner.delivery === "interrupt-then-turn-started" ? { delivery: owner.delivery } : {}),
        ...(owner.delivery === "interrupt-then-turn-started" && typeof owner.interruptedTurnId === "string" && owner.interruptedTurnId
          ? { interruptedTurnId: owner.interruptedTurnId }
          : {}),
      };
    }
  }
  for (const delivery of Object.values(heldDeliveries)) {
    /* The same rule the compaction below applies: one row per accepted send,
       including the ordinary one whose operation id its reservation generated
       (#1131). Load and compaction have to agree, or a restart is what decides
       whether a send is still queryable. */
    if (!delivery.requestDigest) continue;
    owners[delivery.command.operationId] ??= {
      conversationId: delivery.conversationId,
      runtimeConversationId: delivery.runtimeConversationId,
      clientMessageId: delivery.clientMessageId,
      deliveryId: delivery.id,
      command: delivery.command,
      requestDigest: delivery.requestDigest,
      contentDigest: delivery.contentDigest,
      targetGenerationId: delivery.generationId,
      evidenceText: delivery.text,
      evidenceImageCount: delivery.runtimeImages.length,
      createdAt: delivery.createdAt,
      ...(delivery.admissionSeq ? { admissionSeq: delivery.admissionSeq } : {}),
      retryOfOperationId: null,
      terminalState: terminalDeliveryState(delivery),
      terminalDisposition: terminalDeliveryState(delivery) === "delivered" ? "delivered" : null,
      terminalReason: delivery.error,
      primaryFailure: normalizeRuntimeDeliveryFailure(delivery.primaryFailure),
      settledAt: delivery.deliveredAt,
    };
  }
  return owners;
}

const TERMINAL_OWNER_LIMIT = 200;
// Keep the operator's last week even in a busy conversation. A separate
// ceiling limits the cost of a burst of operator-origin submissions.
const OPERATOR_WEEK_LIMIT = 2048;
const DELIVERED_RESERVATION_LIMIT = 100;
const DELIVERY_OPERATION_OWNER_TERMINAL_LIMIT = TERMINAL_OWNER_LIMIT + OPERATOR_WEEK_LIMIT;

/**
 * Writes down that this conversation just lost a record a key lookup could
 * have been answered from, at the moment it is lost.
 *
 * Retention is the only thing that removes these records, and it removes them
 * silently: afterwards a message that WAS delivered is indistinguishable from
 * one that never happened. What survives the row is this note, so a later
 * lookup can tell the two apart — it is durable, it is per conversation, and
 * nothing ever clears it, because nothing can bring the dropped row back.
 *
 * A row with no client message id is skipped: it could never have answered a
 * lookup for a key, so losing it costs the history nothing.
 */
function recordDroppedDeliveryEvidence(
  file: RegistryFile,
  conversationId: ViewerConversationId,
  clientMessageId: string | null,
): void {
  if (clientMessageId === null) return;
  const canonicalId = resolveConversationAlias(file, conversationId);
  const at = now();
  const existing = file.deliveryEvidenceCompactions[canonicalId];
  if (existing) {
    existing.lastAt = at;
    existing.dropped += 1;
    return;
  }
  file.deliveryEvidenceCompactions[canonicalId] = {
    conversationId: canonicalId,
    firstAt: at,
    lastAt: at,
    dropped: 1,
  };
}

/** Removes one reservation, recording the loss unless the operation owner it
    belongs to survives holding the same key — which is the ordinary case, and
    the reason a conversation's first hundred-and-first delivery does not make
    every one of its lookups uncertain. */
function dropCompactedHeldDelivery(file: RegistryFile, delivery: HeldDelivery): void {
  const owner = file.deliveryOperationOwners[delivery.command.operationId];
  const keyRetained = owner?.deliveryId === delivery.id
    && owner.clientMessageId === delivery.clientMessageId;
  if (!keyRetained) recordDroppedDeliveryEvidence(file, delivery.conversationId, delivery.clientMessageId);
  delete file.heldDeliveries[delivery.id];
}

/** Counted in the recipient's alarm, or named by a warning its sender still has open. */
function deliveryOwnerHeldByAlarm([operationId, owner]: [string, DeliveryOperationOwner]): boolean {
  if (owner.incomingUncertaintyObserved) return true;
  if (owner.terminalState !== "failed" || owner.command.origin?.kind !== "agent") return false;
  // A warning that cannot be read may still be open.
  try { return sendFailureNoticeOpen(operationId); } catch { return true; }
}

interface RetiredAgentPhrases {
  first: Record<string, number>;
  incompleteFrom?: number;
}

const RETIRED_PHRASE_LIMIT = 32_768;
const phraseId = (words: string) => crypto.createHash("sha256").update(words).digest("base64url");

function normalizeRetiredPhrases(value: RetiredAgentPhrases): RetiredAgentPhrases {
  if (value?.first && typeof value.first === "object" && !Array.isArray(value.first)
    && (value.incompleteFrom === undefined || Number.isSafeInteger(value.incompleteFrom))) {
    const keys = Object.keys(value.first);
    if (keys.length <= RETIRED_PHRASE_LIMIT && keys.every(id => /^[\w-]{43}$/.test(id) && Number.isSafeInteger(value.first[id]))) return value;
  }
  return { first: {}, incompleteFrom: Number.MIN_SAFE_INTEGER };
}

function rememberRetiredWords(history: RetiredAgentPhrases, entries: Iterable<[string | null, number]>) {
  let size = Object.keys(history.first).length;
  for (const [id, at] of entries) {
    if (at >= (history.incompleteFrom ?? Infinity)) continue;
    if (id === null || (size >= RETIRED_PHRASE_LIMIT && history.first[id] === undefined)) {
      history.incompleteFrom = at;
      continue;
    }
    if (history.first[id] === undefined) size++;
    if (at < (history.first[id] ?? Infinity)) history.first[id] = at;
  }
}

/** Older registries kept only the overlap on each operator message. Its
 * timestamp is the latest possible time of the relay which supplied it. */
function* retiredWords(owners: Iterable<DeliveryOperationOwner>): Generator<[string | null, number]> {
  for (const owner of owners) {
    const at = Date.parse(owner.createdAt);
    const words = owner.command.origin?.kind === "operator"
      ? owner.retiredAgentWords : copyWindows(owner.evidenceText ?? "");
    if (words === null) yield [null, at];
    else if (words) for (const phrase of words) yield [phraseId(phrase), at];
  }
}

function withRetiredWords(owners: DeliveryOperationOwner[], history?: RetiredAgentPhrases) {
  const legacy = owners.filter(owner => owner.retiredAgentWords !== undefined);
  if (legacy.length) {
    history = history ? clone(history) : { first: {} };
    rememberRetiredWords(history, retiredWords(legacy));
  }
  if (!history) return owners;
  const { first, incompleteFrom } = history;
  // Only a quote lookup needs the overlap. Receipt readers never tokenize
  // messages, and no operator row stores a second copy of the history.
  for (const owner of owners) {
    if (owner.command.origin?.kind !== "operator") continue;
    Object.defineProperty(owner, "retiredAgentWords", { configurable: true, enumerable: true, get() {
      const at = Date.parse(owner.createdAt);
      if (incompleteFrom !== undefined && at >= incompleteFrom) return null;
      const matches = new Set<string>();
      for (const phrase of copyWindows(owner.evidenceText ?? "")) {
        if ((first[phraseId(phrase)] ?? Infinity) <= at) matches.add(phrase);
        if (matches.size > 1024) return null;
      }
      return matches.size ? [...matches] : undefined;
    } });
  }
  return owners;
}

function compactDeliveryOperationOwners(
  file: RegistryFile,
  onlyConversationId?: ViewerConversationId,
  nowMs?: number,
  touchedConversations?: Iterable<ViewerConversationId>,
): number {
  let removed = 0;
  const terminalGroups = new Map<ViewerConversationId, Array<[string, DeliveryOperationOwner]>>();
  const operatorGroups = new Map<ViewerConversationId, Array<[string, DeliveryOperationOwner]>>();
  const selectedOwners = onlyConversationId
    ? conversationRegistryEntries(file, "deliveryOperationOwners", onlyConversationId)
    : touchedConversations
      ? [...new Set(touchedConversations)].flatMap(id => conversationRegistryEntries(file, "deliveryOperationOwners", id))
      : Object.entries(file.deliveryOperationOwners);
  const seen = new Set<string>();
  for (const [operationId, owner] of selectedOwners) {
    if (seen.has(operationId)) continue;
    seen.add(operationId);
    const operator = owner.command.origin?.kind === "operator";
    if (owner.terminalState === null) continue;
    const canonicalId = resolveConversationAlias(file, owner.conversationId);
    if (onlyConversationId && canonicalId !== resolveConversationAlias(file, onlyConversationId)) continue;
    const groups = operator ? operatorGroups : terminalGroups;
    const group = groups.get(canonicalId) ?? [];
    group.push([operationId, owner]);
    groups.set(canonicalId, group);
  }
  for (const [conversationId, owners] of [...terminalGroups, ...operatorGroups]) {
    if (owners.length <= TERMINAL_OWNER_LIMIT) continue;
    const operator = owners[0]![1].command.origin?.kind === "operator";
    const protectedByAge = (owner: DeliveryOperationOwner) => operator && (nowMs === undefined
      || nowMs - Date.parse(owner.settledAt ?? owner.createdAt) <= TERMINAL_DELIVERY_RETENTION_MS);
    // Open alarms need their receipt to close. Next retain unverified
    // attempts for replay safety, then the newest ordinary history.
    const alarms = new Set(owners.filter(deliveryOwnerHeldByAlarm).map(([id]) => id));
    owners.sort(([leftId, left], [rightId, right]) =>
      Number(alarms.has(rightId)) - Number(alarms.has(leftId))
      || Number(right.terminalDisposition === "unverified") - Number(left.terminalDisposition === "unverified")
      || right.createdAt.localeCompare(left.createdAt)
      || rightId.localeCompare(leftId));
    const limit = operator ? OPERATOR_WEEK_LIMIT : TERMINAL_OWNER_LIMIT;
    const dropped = owners.filter(([, owner], index) => index >= limit
      || (index >= TERMINAL_OWNER_LIMIT && !protectedByAge(owner)));
    const sources = dropped.map(([, owner]) => owner).filter(owner => !operator || owner.retiredAgentWords !== undefined);
    if (sources.length) {
      const conversation = file.conversations[conversationId];
      if (conversation) rememberRetiredWords(conversation.retiredAgentPhrases ??= { first: {} }, retiredWords(sources));
    }
    for (const [operationId, owner] of dropped) {
      // A retained reservation would reconstruct this owner on the next
      // load. A retry may share a reservation owned by another operation.
      const held = file.heldDeliveries[owner.deliveryId];
      if (held?.command.operationId === operationId && (held.state === "delivered" || held.state === "failed")) {
        dropCompactedHeldDelivery(file, held);
        removed++;
      }
      recordDroppedDeliveryEvidence(file, owner.conversationId, owner.clientMessageId);
      delete file.deliveryOperationOwners[operationId];
    }
  }
  return removed;
}

/* Terminal deliveries only serve duplicate-send absorption; a week covers every
   replay window while keeping thousands of dead rows out of the hot snapshot
   (4.3k terminal rows from a single month froze the Viewer's event loop). */
const TERMINAL_DELIVERY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function terminalDeliveryExpired(delivery: HeldDelivery, nowMs: number | undefined): boolean {
  if (nowMs === undefined) return false;
  const settledAt = Date.parse(delivery.deliveredAt ?? delivery.createdAt);
  return Number.isFinite(settledAt) && nowMs - settledAt > TERMINAL_DELIVERY_RETENTION_MS;
}

function terminalDeliveryExpiryAt(delivery: HeldDelivery): number | null {
  const settledAt = Date.parse(delivery.deliveredAt ?? delivery.createdAt);
  return Number.isFinite(settledAt) ? settledAt + TERMINAL_DELIVERY_RETENTION_MS + 1 : null;
}

interface DeliveryCompactionOutcome {
  removed: number;
  nextExpiryAt: number | null;
}

function compactDeliveryReservations(
  file: RegistryFile,
  onlyConversationId?: ViewerConversationId,
  nowMs?: number,
  changes?: RegistryDeliveryCompactionChanges,
  forceDeliverySweep = false,
  previousNextExpiryAt: number | null = null,
): DeliveryCompactionOutcome {
  const full = onlyConversationId === undefined && (!changes || changes.full);
  const replaceNextExpiry = full || forceDeliverySweep;
  let nextExpiryAt = nowMs === undefined ? null : replaceNextExpiry ? null : previousNextExpiryAt;
  const syncDeliveries = onlyConversationId || full
    ? undefined
    : (changes?.deliveryIds ?? []).flatMap(id => file.heldDeliveries[id] ? [file.heldDeliveries[id]!] : []);
  const deliveryConversationIds = new Set<ViewerConversationId>();
  if (!onlyConversationId && !full && !forceDeliverySweep) {
    for (const delivery of syncDeliveries ?? []) deliveryConversationIds.add(resolveConversationAlias(file, delivery.conversationId));
  }
  const candidateDeliveries = onlyConversationId
    ? conversationRows(file, "heldDeliveries", onlyConversationId)
    : full || forceDeliverySweep
      ? Object.values(file.heldDeliveries)
      : [...deliveryConversationIds].flatMap(id => conversationRows(file, "heldDeliveries", id))
        .filter((delivery, index, all) => all.findIndex(candidate => candidate.id === delivery.id) === index);
  const ownerConversations = new Set<ViewerConversationId>();
  if (onlyConversationId) ownerConversations.add(resolveConversationAlias(file, onlyConversationId));
  for (const delivery of (syncDeliveries ?? candidateDeliveries)) {
    /* Every accepted send gets its row, including the ordinary one whose
       operation id the reservation generated for itself (#1131). The exception
       used to be free — the reservation IS the record under that id — and it
       stopped being free once a caller could ask what became of an operation
       id: after the reservation is compacted away, a send that carried the
       common shape was the one nobody could ask about, and its duplicate-send
       evidence was the one that vanished. */
    if (!delivery.requestDigest) continue;
    const operationId = delivery.command.operationId;
    if (!file.deliveryOperationOwners[operationId]) {
      file.deliveryOperationOwners[operationId] = {
        conversationId: delivery.conversationId,
        runtimeConversationId: delivery.runtimeConversationId,
        clientMessageId: delivery.clientMessageId,
        deliveryId: delivery.id,
        command: delivery.command,
        requestDigest: delivery.requestDigest,
        contentDigest: delivery.contentDigest,
        targetGenerationId: delivery.generationId,
        evidenceText: delivery.text,
        evidenceImageCount: delivery.runtimeImages.length,
        createdAt: delivery.createdAt,
        retryOfOperationId: null,
        terminalState: null,
        terminalDisposition: null,
        terminalReason: null,
        settledAt: null,
      };
      if (!full) ownerConversations.add(resolveConversationAlias(file, delivery.conversationId));
    }
    syncDeliveryOperationOwnerState(file, delivery);
    if (!full) ownerConversations.add(resolveConversationAlias(file, delivery.conversationId));
  }
  if (!full) {
    for (const operationId of changes?.ownerOperationIds ?? []) {
      const owner = file.deliveryOperationOwners[operationId];
      if (owner) ownerConversations.add(resolveConversationAlias(file, owner.conversationId));
    }
  }
  const deliveredGroups = new Map<ViewerConversationId, HeldDelivery[]>();
  const operatorDelivered = new Map<ViewerConversationId, HeldDelivery[]>();
  const failedGroups = new Map<ViewerConversationId, HeldDelivery[]>();
  const operatorFailed = new Map<ViewerConversationId, HeldDelivery[]>();
  for (const delivery of candidateDeliveries) {
    const canonicalId = resolveConversationAlias(file, delivery.conversationId);
    if (onlyConversationId && canonicalId !== resolveConversationAlias(file, onlyConversationId)) continue;
    if (delivery.state === "delivered") {
      delivery.text = "";
      const groups = delivery.command.origin?.kind === "operator" ? operatorDelivered : deliveredGroups;
      const group = groups.get(canonicalId) ?? [];
      group.push(delivery);
      groups.set(canonicalId, group);
    } else if (delivery.state === "failed"
      && !delivery.error?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)) {
      const groups = delivery.command.origin?.kind === "operator" ? operatorFailed : failedGroups;
      const group = groups.get(canonicalId) ?? [];
      group.push(delivery);
      groups.set(canonicalId, group);
    }
  }
  let removed = 0;
  for (const groups of [deliveredGroups, operatorDelivered, failedGroups, operatorFailed]) {
    for (const [conversationId, deliveries] of groups) {
      const kept: HeldDelivery[] = [];
      for (const delivery of deliveries) {
        if (terminalDeliveryExpired(delivery, nowMs)) {
          dropCompactedHeldDelivery(file, delivery);
          removed += 1;
        } else {
          const expiryAt = terminalDeliveryExpiryAt(delivery);
          if (expiryAt !== null && (nextExpiryAt === null || expiryAt < nextExpiryAt)) nextExpiryAt = expiryAt;
          kept.push(delivery);
        }
      }
      groups.set(conversationId, kept);
    }
  }
  for (const deliveries of [...deliveredGroups.values(), ...operatorDelivered.values()]) {
    deliveries.sort((left, right) => (right.deliveredAt ?? right.createdAt).localeCompare(left.deliveredAt ?? left.createdAt) || right.id.localeCompare(left.id));
    for (const expired of deliveries.slice(DELIVERED_RESERVATION_LIMIT)) {
      dropCompactedHeldDelivery(file, expired);
      removed += 1;
    }
  }
  for (const [conversationId, deliveries] of [...failedGroups, ...operatorFailed]) {
    const activeCount = candidateDeliveries.filter((delivery) =>
      resolveConversationAlias(file, delivery.conversationId) === conversationId
      && (delivery.command.origin?.kind === "operator") === (deliveries[0]?.command.origin?.kind === "operator")
      && ["held", "assigned", "delivery-uncertain"].includes(delivery.state)).length;
    const retainedFailed = Math.max(0, Math.min(50, 99 - activeCount));
    deliveries.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
    for (const expired of deliveries.slice(retainedFailed)) {
      dropCompactedHeldDelivery(file, expired);
      removed += 1;
    }
  }
  removed += compactDeliveryOperationOwners(file, onlyConversationId, nowMs, onlyConversationId || full ? undefined : ownerConversations);
  return { removed, nextExpiryAt };
}

function conversationOwnsPath(conversation: RegistryConversation, artifactPath: string): boolean {
  return conversation.generations.some((generation) => generation.path === artifactPath)
    || conversation.continuityPaths.includes(artifactPath);
}

/** The first other conversation of the same engine that holds this path, read
    through the path index: a write that claims one transcript has no use for
    the rest of the history. */
function otherConversationOwningPath(
  file: RegistryFile, conversation: RegistryConversation, pathname: string,
): RegistryConversation | undefined {
  return registryConversationsForPath(file, pathname)
    .find((candidate) => candidate.id !== conversation.id && candidate.engine === conversation.engine);
}

function addConversationContinuityPath(conversation: RegistryConversation, pathname: string): void {
  if (conversation.generations.some((generation) => generation.path === pathname)) return;
  if (!conversation.continuityPaths.includes(pathname)) conversation.continuityPaths.push(pathname);
  if (conversation.migration && conversation.migration.phase !== "committed"
    && !conversation.migration.pendingContinuityPaths.includes(pathname)) {
    conversation.migration.pendingContinuityPaths.push(pathname);
  }
}

function addAbandonedConversationContinuityPath(conversation: RegistryConversation, pathname: string): void {
  if (conversation.generations.some((generation) => generation.path === pathname)) return;
  if (!conversation.continuityPaths.includes(pathname)) conversation.continuityPaths.push(pathname);
  if (!conversation.abandonedContinuityPaths.includes(pathname)) conversation.abandonedContinuityPaths.push(pathname);
}

/** Records a provider fork as this conversation's history. Deliberately does
    not touch `migration.pendingContinuityPaths`: an adopted fork is history the
    conversation keeps, not an artifact the current succession may abandon. */
function addProviderForkHistoryPath(conversation: RegistryConversation, pathname: string): void {
  if (conversation.generations.some((generation) => generation.path === pathname)) return;
  if (!conversation.continuityPaths.includes(pathname)) conversation.continuityPaths.push(pathname);
  if (!conversation.providerForkPaths.includes(pathname)) conversation.providerForkPaths.push(pathname);
}

function adoptContinuityPathProvenance(
  file: RegistryFile,
  conversation: RegistryConversation,
  pathname: string,
): void {
  const provisionalOwner = otherConversationOwningPath(file, conversation, pathname);
  if (provisionalOwner && !adoptProvisionalOwner(file, provisionalOwner, conversation, pathname)) {
    throw new Error("migration continuity path has another durable owner");
  }
}

function abandonPendingContinuityPaths(conversation: RegistryConversation): void {
  const pending = conversation.migration?.pendingContinuityPaths ?? [];
  if (pending.length === 0) return;
  conversation.abandonedContinuityPaths = [...new Set([...conversation.abandonedContinuityPaths, ...pending])];
}

function scannerAllocatedProvisionalOwner(conversation: RegistryConversation, pathname: string): boolean {
  const generation = conversation.generations[0];
  return conversation.migration === null
    && conversation.generations.length === 1
    && generation?.path === pathname
    && conversation.continuityPaths.length === 0;
}

function conversationDurabilityScore(file: RegistryFile, conversation: RegistryConversation): number {
  let score = conversation.generations.length > 1 || conversation.migration !== null ? 100 : 0;
  score += registryKeysMatching(file, "receipts", "conversationId", conversation.id).length * 20;
  score += registryKeysMatching(file, "receipts", "parentConversationId", conversation.id).length * 5;
  if (file.lineageEdges[conversation.id]) score += 10;
  score += registryKeysMatching(file, "lineageEdges", "parentConversationId", conversation.id).length * 5;
  if (file.memberships[conversation.id]?.length) score += 10;
  const deliveries = registryRowsMatching(file, "heldDeliveries", "conversationId", conversation.id);
  score += deliveries.length * 5;
  const owners = new Set(registryKeysMatching(file, "deliveryOperationOwners", "conversationId", conversation.id));
  /* A legacy delivery's own owner has no stored row for the index to find. */
  for (const { command: { operationId } } of deliveries) {
    if (file.deliveryOperationOwners[operationId]?.conversationId === conversation.id) owners.add(operationId);
  }
  score += owners.size * 5;
  return score;
}

function preferredConversationOwner(file: RegistryFile, candidates: RegistryConversation[]): RegistryConversation | null {
  return [...candidates].sort((left, right) =>
    conversationDurabilityScore(file, right) - conversationDurabilityScore(file, left)
    || left.createdAt.localeCompare(right.createdAt)
    || left.id.localeCompare(right.id))[0] ?? null;
}

function recordObservedLineage(
  file: RegistryFile,
  conversation: RegistryConversation,
  artifactPath: string,
  observedAt: string,
): void {
  const generation = conversation.generations.find((candidate) => candidate.path === artifactPath)
    ?? conversation.generations.at(-1);
  const existing = file.lineageEdges[conversation.id];
  const parentConversationId = existing?.source === "viewer-spawn"
    ? existing.parentConversationId
    : generation?.launchProfile.parentConversationId;
  if (!generation || !parentConversationId || parentConversationId === conversation.id) return;
  const canonicalParentId = resolveConversationAlias(file, parentConversationId);
  const parent = file.conversations[canonicalParentId];
  if (!parent) return;
  const parentGeneration = parent.generations.at(-1);
  file.lineageEdges[conversation.id] = {
    childConversationId: conversation.id,
    parentConversationId: canonicalParentId,
    childSessionKey: sessionKeyFromTranscript(conversation.engine, artifactPath),
    parentSessionKey: parentGeneration ? sessionKeyFromTranscript(parent.engine, parentGeneration.path) : null,
    childArtifactPath: artifactPath,
    parentArtifactPath: parentGeneration?.path ?? null,
    kind: existing?.kind ?? "spawn",
    role: existing?.role ?? null,
    reviewsConversationId: existing?.reviewsConversationId ?? null,
    source: existing?.source ?? "engine-native",
    evidence: existing?.evidence ?? { launchId: null, clientAttemptId: null },
    createdAt: existing?.createdAt ?? observedAt,
  };
}

function curatorRows(file: RegistryFile, conversationIds: readonly string[]): RegistryFile {
  const result = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
  const ids = new Set(conversationIds.map(id => resolveConversationAlias(file, id as ViewerConversationId)));
  for (const id of ids) {
    for (const identity of conversationIdentities(file, id)) {
      if (file.conversationAliases[identity]) result.conversationAliases[identity] = file.conversationAliases[identity]!;
    }
    if (file.conversations[id]) result.conversations[id] = clone(file.conversations[id]!);
    if (file.lineageEdges[id]) result.lineageEdges[id] = clone(file.lineageEdges[id]!);
    if (file.memberships[id]) result.memberships[id] = clone(file.memberships[id]!);
    for (const receipt of registryRowsMatching(file, "receipts", "conversationId", id)) result.receipts[receipt.launchId] = clone(receipt);
  }
  return result;
}

/** Every id that resolves to `conversationId`: itself and each alias whose
    chain ends there, found through the alias index where the file has one. */
export function conversationIdsResolvingTo(file: RegistryFile, conversationId: ViewerConversationId): ViewerConversationId[] {
  const ids = new Set<ViewerConversationId>([conversationId]);
  const pending = [conversationId];
  while (pending.length) {
    const target = pending.pop()!;
    for (const alias of registryKeysMatching(file, "conversationAliases", "alias", target) as ViewerConversationId[]) {
      if (ids.has(alias) || resolveConversationAlias(file, alias) !== conversationId) continue;
      ids.add(alias);
      pending.push(alias);
    }
  }
  return [...ids];
}

export function resolveConversationAlias(file: Pick<RegistryFile, "conversationAliases">, id: ViewerConversationId): ViewerConversationId {
  const seen = new Set<ViewerConversationId>();
  let current = id;
  while (!seen.has(current)) {
    seen.add(current);
    const next = file.conversationAliases[current];
    if (!next) return current;
    current = next;
  }
  return current;
}

export function snapshotSpawnsFromRegistry(
  file: Pick<RegistryFile, "receipts" | "entries" | "conversations" | "conversationAliases">,
  launchIds: readonly string[],
): SnapshotSpawnProjection {
  const projection: SnapshotSpawnProjection = {};
  const materialization = identityMaterializationFence(file);
  for (const launchId of new Set(launchIds)) {
    const receipt = file.receipts[launchId];
    if (!receipt) continue;
    const seen = new Set<ViewerConversationId>();
    let conversationId: ViewerConversationId | null = receipt.conversationId;
    for (let hop = 0; hop < SNAPSHOT_SPAWN_ALIAS_LIMIT && conversationId; hop += 1) {
      if (seen.has(conversationId)) break;
      seen.add(conversationId);
      const alias: ViewerConversationId | undefined = file.conversationAliases[conversationId];
      if (!alias) break;
      conversationId = hop + 1 === SNAPSHOT_SPAWN_ALIAS_LIMIT ? null : alias;
    }
    projection[launchId] = {
      launchId: receipt.launchId,
      state: receipt.state,
      error: receipt.error,
      engine: receipt.engine,
      cwd: receipt.cwd,
      createdAt: receipt.createdAt,
      materializedPath: materialization.allowsReceipt(receipt)
        ? (conversationId ? materialization.pathForConversation(conversationId) : null) ?? receipt.artifactPath
        : null,
    };
  }
  return projection;
}

const SUPERSEDENCE_CHAIN_LIMIT = 64;

/** Alias-canonical end of a supersedence chain: the one conversation in the
    chain that is not itself superseded. Bounded and cycle-guarded so a
    malformed registry can never hang resolution. Exported for read-model
    projections that resolve primary navigation to the live chain end. */
export function supersedenceChainTail(
  file: Pick<RegistryFile, "conversations" | "conversationAliases">,
  id: ViewerConversationId,
): ViewerConversationId {
  const seen = new Set<ViewerConversationId>();
  let current = resolveConversationAlias(file, id);
  while (seen.size < SUPERSEDENCE_CHAIN_LIMIT && !seen.has(current)) {
    seen.add(current);
    const next = file.conversations[current]?.supersededBy?.conversationId;
    if (!next) break;
    current = resolveConversationAlias(file, next);
  }
  return current;
}

/** Whether the conversation's current generation is actively hosted (starting
    or live). An actively hosted chain end must never be retired behind an
    edge — that would hide running work. */
function conversationActivelyHosted(file: RegistryFile, conversation: RegistryConversation): boolean {
  const current = conversation.generations.at(-1);
  if (!current) return false;
  const entry = file.entries[sessionKeyId({ engine: conversation.engine, sessionId: current.id })];
  return Boolean(entry
    && entry.artifactPath === current.path
    && (entry.status === "starting" || entry.status === "live"));
}

/**
 * Records predecessor → successor supersedence (issue #383) under the current
 * registry mutation. Resolves the predecessor chain to its tail so repeated
 * recoveries chain instead of fanning out; replaying an already-recorded edge
 * is a no-op. Throws on conflicts: unknown parties, cycles, and a live chain
 * end ({@link SupersedenceConflictError}) — settlement callers catch the live
 * end and stage the edge in `pendingSupersedence` instead.
 */
function recordSupersedenceInFile(
  file: RegistryFile,
  predecessorId: ViewerConversationId,
  successorId: ViewerConversationId,
  reason: SupersedenceReason,
): RegistryConversation | null {
  const successor = resolveConversationAlias(file, successorId);
  const tailId = supersedenceChainTail(file, predecessorId);
  if (!file.conversations[resolveConversationAlias(file, predecessorId)]) {
    throw new Error("supersedence predecessor is unknown");
  }
  if (!file.conversations[successor]) throw new Error("supersedence successor is unknown");
  if (tailId === successor) {
    /* Already chained onto this successor (or a self-supersede after alias
       repair): idempotent no-op. */
    return file.conversations[tailId] ?? null;
  }
  const tail = file.conversations[tailId];
  if (!tail) throw new Error("supersedence predecessor is unknown");
  if (supersedenceChainTail(file, successor) === tailId) {
    throw new Error("supersedence chain would form a cycle");
  }
  if (conversationActivelyHosted(file, tail)) {
    throw new SupersedenceConflictError(tailId, "supersedence chain already ends at a live conversation");
  }
  tail.supersededBy = { conversationId: successor, at: now(), reason };
  tail.updatedAt = tail.supersededBy.at;
  file.conversationRevision[tail.engine] += 1;
  return tail;
}

/**
 * Settlement-time supersedence for a retry spawn (issue #383): commits the
 * edge when the chain end may be retired, and otherwise STAGES it durably in
 * `pendingSupersedence` instead of discarding it — a structured retry whose
 * predecessor is still live must eventually record its chain. Unknown parties
 * and cycles remain fail-open (nothing recordable exists), as before.
 */
function stageOrRecordSupersedenceInFile(
  file: RegistryFile,
  predecessorId: ViewerConversationId,
  successorId: ViewerConversationId,
  reason: SupersedenceReason,
): void {
  try {
    recordSupersedenceInFile(file, predecessorId, successorId, reason);
    delete file.pendingSupersedence[resolveConversationAlias(file, successorId)];
  } catch (error) {
    if (!(error instanceof SupersedenceConflictError)) return;
    const successor = resolveConversationAlias(file, successorId);
    file.pendingSupersedence[successor] ??= {
      predecessorConversationId: resolveConversationAlias(file, predecessorId),
      successorConversationId: successor,
      reason,
      stagedAt: now(),
    };
  }
}

/**
 * Commits every staged supersedence edge whose chain end is no longer actively
 * hosted (issue #383). Runs at the end of every registry mutation, so the
 * transition that records a predecessor host's death retires its round in the
 * same transaction. A still-live chain end keeps its edge pending; a vanished
 * party or a would-be cycle resolves the intent as unrecordable.
 */
function commitPendingSupersedenceInFile(file: RegistryFile, keys = Object.keys(file.pendingSupersedence)): void {
  for (const key of keys) {
    const pending = file.pendingSupersedence[key];
    if (!pending) continue;
    const predecessor = resolveConversationAlias(file, pending.predecessorConversationId);
    const successor = resolveConversationAlias(file, pending.successorConversationId);
    if (!file.conversations[predecessor] || !file.conversations[successor]) {
      delete file.pendingSupersedence[key];
      continue;
    }
    try {
      recordSupersedenceInFile(file, predecessor, successor, pending.reason);
      delete file.pendingSupersedence[key];
    } catch (error) {
      if (error instanceof SupersedenceConflictError) continue;
      delete file.pendingSupersedence[key];
    }
  }
}

function recordMembership(
  file: RegistryFile,
  conversationId: ViewerConversationId,
  input: DurableMembershipInput,
  createdAt: string,
): DurableConversationMembership {
  if ((input.kind !== "flow" && input.kind !== "pipeline" && input.kind !== "orchestrator") || !input.containerId.trim() || !input.role.trim() || !input.slot.trim()) {
    throw new Error("durable membership is invalid");
  }
  const canonicalConversationId = resolveConversationAlias(file, conversationId);
  const parentConversationId = input.parentConversationId ? resolveConversationAlias(file, input.parentConversationId) : null;
  const membership: DurableConversationMembership = {
    conversationId: canonicalConversationId,
    kind: input.kind,
    containerId: input.containerId,
    role: input.role,
    slot: input.slot,
    stageId: input.stageId ?? null,
    stageOrder: Number.isInteger(input.stageOrder) ? input.stageOrder : null,
    round: Number.isInteger(input.round) ? input.round : null,
    parentConversationId,
    runtime: input.runtime ? { ...input.runtime } : null,
    createdAt,
  };
  const rows = file.memberships[canonicalConversationId] ?? [];
  const existing = rows.find((row) => row.kind === membership.kind && row.containerId === membership.containerId && row.slot === membership.slot);
  if (existing) {
    const immutableShape = ({ createdAt, ...row }: DurableConversationMembership) => {
      void createdAt;
      return row;
    };
    if (JSON.stringify(immutableShape(existing)) !== JSON.stringify(immutableShape(membership))) {
      throw new Error("durable membership is immutable");
    }
    return existing;
  }
  rows.push(membership);
  file.memberships[canonicalConversationId] = rows;
  return membership;
}

export function conversationLookupFromSnapshot(snapshot: RegistryFile): ConversationLookup {
  return snapshotConversationLookup(snapshot, clone);
}

/** Read-only lookup sharing the snapshot's immutable structure. Callers must
    never mutate the returned conversations; mutating paths keep the cloning
    `conversationLookupFromSnapshot`. */
export function readOnlyConversationLookupFromSnapshot(snapshot: RegistryFile): ConversationLookup {
  if (!registryHasPathIndex(snapshot)) return snapshotConversationLookup(snapshot, (conversation) => conversation);
  /* An indexed snapshot answers each path from the relational path index.
     Enumerating every conversation per lookup read each cold history payload
     again for every launch a projection resolved (#2761). */
  const byPath = new Map<string, RegistryConversation | null>();
  return {
    conversationForPath(artifactPath) {
      let conversation = byPath.get(artifactPath);
      if (conversation === undefined) {
        conversation = registryConversationsForPath(snapshot, artifactPath)[0] ?? null;
        byPath.set(artifactPath, conversation);
      }
      return conversation;
    },
    canonicalConversationId(id) {
      return resolveConversationAlias(snapshot, id);
    },
    conversation(id) {
      return snapshot.conversations[resolveConversationAlias(snapshot, id)] ?? null;
    },
  };
}

function snapshotConversationLookup(
  snapshot: RegistryFile,
  materialize: (conversation: RegistryConversation) => RegistryConversation,
): ConversationLookup {
  const byPath = new Map<string, RegistryConversation>();
  for (const conversation of Object.values(snapshot.conversations)) {
    for (const generation of conversation.generations) {
      if (!byPath.has(generation.path)) byPath.set(generation.path, conversation);
    }
    for (const pathname of conversation.continuityPaths) {
      if (!byPath.has(pathname)) byPath.set(pathname, conversation);
    }
  }
  return {
    conversationForPath(artifactPath) {
      const conversation = byPath.get(artifactPath);
      return conversation ? materialize(conversation) : null;
    },
    canonicalConversationId(id) {
      return resolveConversationAlias(snapshot, id);
    },
    conversation(id) {
      const conversation = snapshot.conversations[resolveConversationAlias(snapshot, id)];
      return conversation ? materialize(conversation) : null;
    },
  };
}

function mergedIncomingHealth(file: RegistryFile, target: RegistryConversation, owner: RegistryConversation,
  indexed?: SqliteAgentRegistryStore): IncomingDeliveryHealth | undefined {
  const targetHealth = incomingHealthWithAdoptedOwners(file, target, indexed);
  const ownerHealth = incomingHealthWithAdoptedOwners(file, owner, indexed);
  if (!targetHealth && !ownerHealth?.uncertain) return;
  return { ...(targetHealth ?? ownerHealth!),
    uncertain: (targetHealth?.uncertain ?? 0) + (ownerHealth?.uncertain ?? 0) };
}

function adoptProvisionalOwner(
  file: RegistryFile,
  owner: RegistryConversation,
  target: RegistryConversation,
  pathname: string,
  indexed?: { store: SqliteAgentRegistryStore; health: IncomingDeliveryHealth | undefined },
): boolean {
  if (!scannerAllocatedProvisionalOwner(owner, pathname)) return false;
  /* The owner's opt-out can still be on its way from a stop's sweep, and the
     sweep will not find the owner once it is adopted. */
  const ownerOptOut = standingMigrationOptOut(owner, indexed
    ? indexed.store.inventoryStopSweeps(owner.engine) : pendingStopSweeps(file, owner.engine));
  if (ownerOptOut && (!target.migrationOptOut || migrationDecidedBefore(target.migrationOptOut, ownerOptOut))) {
    target.migrationOptOut = { ...ownerOptOut };
  }
  target.agentRole ??= owner.agentRole;
  target.delegationDepth ??= owner.delegationDepth;
  target.launcher ??= owner.launcher ?? null;
  /* The adopted identity's keys are answered under the target from here on, so
     the target inherits the weaker of the two histories. */
  if (!owner.deliveryEvidenceTracked) target.deliveryEvidenceTracked = false;
  if (owner.retiredAgentPhrases) {
    const history = target.retiredAgentPhrases ??= { first: {} };
    const source = owner.retiredAgentPhrases;
    if (source.incompleteFrom !== undefined) rememberRetiredWords(history, [[null, source.incompleteFrom]]);
    rememberRetiredWords(history, Object.entries(source.first));
  }
  const admissionSeq = Math.max(target.deliveryAdmissionSeq ?? 0, owner.deliveryAdmissionSeq ?? 0);
  if (admissionSeq > 0) target.deliveryAdmissionSeq = admissionSeq;
  const health = indexed ? indexed.health : mergedIncomingHealth(file, target, owner);
  if (health) target.incomingDeliveryHealth = health;
  if (!indexed) reassignProvisionalReferences(file, owner.id, target.id, provisionalReferences(file, owner.id, target.id));
  file.conversationAliases[owner.id] = target.id;
  delete file.conversations[owner.id];
  file.conversationRevision[target.engine] += 1;
  file.engineRouting[target.engine].revision += 1;
  return true;
}

type AdoptionCollection = "receipts" | "lineageEdges" | "memberships" | "heldDeliveries" | "deliveryOperationOwners"
  | "entries" | "conversations" | "conversationAliases";

/** The rows an adoption can change: the ones that name the adopted owner, and
    the two identities' own edge and memberships, which are merged. Undefined
    for a file held whole, whose collections are walked instead. */
function provisionalReferences(
  file: RegistryFile, ownerId: ViewerConversationId, targetId: ViewerConversationId,
): Partial<Record<AdoptionCollection, string[]>> | undefined {
  const conversations = registryKeysMentioning(file, "conversations", ownerId);
  if (!conversations) return undefined;
  const mentioning = (collection: "lineageEdges" | "memberships" | "entries") => registryKeysMentioning(file, collection, ownerId)!;
  return {
    receipts: registryReceiptsReferencing(file, ownerId).map(receipt => receipt.launchId),
    lineageEdges: [...new Set([ownerId, targetId, ...mentioning("lineageEdges")])],
    memberships: [...new Set([ownerId, targetId, ...mentioning("memberships")])],
    heldDeliveries: registryKeysMatching(file, "heldDeliveries", "conversationId", ownerId),
    deliveryOperationOwners: registryKeysMatching(file, "deliveryOperationOwners", "conversationId", ownerId),
    entries: mentioning("entries"),
    conversations,
    conversationAliases: registryKeysMatching(file, "conversationAliases", "alias", ownerId),
  };
}

function reassignProvisionalReferences(file: RegistryFile, ownerId: ViewerConversationId, targetId: ViewerConversationId,
  indexed?: Partial<Record<AdoptionCollection, string[]>>): void {
  const rows = <C extends AdoptionCollection>(collection: C) => {
    const data = file[collection] as Record<string, RegistryFile[C][string]>;
    const keys = indexed ? indexed[collection] ?? [] : Object.keys(data);
    return keys.flatMap(key => data[key] === undefined ? [] : [[key, data[key]!] as const]);
  };
  const receipts = indexed ? rows("receipts").map(([, row]) => row) : registryReceiptsReferencing(file, ownerId);
  for (const receipt of receipts) {
    if (receipt.conversationId === ownerId) receipt.conversationId = targetId;
    if (receipt.parentConversationId === ownerId) receipt.parentConversationId = targetId;
    if (receipt.launchProfile.parentConversationId === ownerId) {
      receipt.launchProfile = { ...receipt.launchProfile, parentConversationId: targetId };
    }
  }
  const reassignedEdges: RegistryFile["lineageEdges"] = {};
  for (const [, edge] of rows("lineageEdges")) {
    const reassigned = {
      ...edge,
      childConversationId: edge.childConversationId === ownerId ? targetId : edge.childConversationId,
      parentConversationId: edge.parentConversationId === ownerId ? targetId : edge.parentConversationId,
      reviewsConversationId: edge.reviewsConversationId === ownerId ? targetId : edge.reviewsConversationId,
    };
    if (reassigned.childConversationId === reassigned.parentConversationId) continue;
    const existing = reassignedEdges[reassigned.childConversationId];
    if (!existing || edge.childConversationId === targetId) reassignedEdges[reassigned.childConversationId] = reassigned;
  }
  if (indexed) {
    for (const key of indexed.lineageEdges ?? []) if (!reassignedEdges[key]) delete file.lineageEdges[key];
    Object.assign(file.lineageEdges, reassignedEdges);
  } else file.lineageEdges = reassignedEdges;
  const reassignedMemberships: RegistryFile["memberships"] = {};
  for (const [conversationId, memberships] of rows("memberships")) {
    const reassignedConversationId = conversationId === ownerId ? targetId : conversationId as ViewerConversationId;
    const rows = memberships.map((membership) => ({
      ...membership,
      conversationId: reassignedConversationId,
      parentConversationId: membership.parentConversationId === ownerId ? targetId : membership.parentConversationId,
    }));
    const destination = reassignedMemberships[reassignedConversationId] ?? [];
    for (const row of rows) {
      if (!destination.some((existing) => existing.kind === row.kind && existing.containerId === row.containerId && existing.slot === row.slot)) {
        destination.push(row);
      }
    }
    reassignedMemberships[reassignedConversationId] = destination;
  }
  if (indexed) {
    if (indexed.memberships?.includes(ownerId)) delete file.memberships[ownerId];
    Object.assign(file.memberships, reassignedMemberships);
  } else file.memberships = reassignedMemberships;
  for (const [, delivery] of rows("heldDeliveries")) {
    if (delivery.conversationId === ownerId) delivery.conversationId = targetId;
  }
  for (const [, operationOwner] of rows("deliveryOperationOwners")) {
    if (operationOwner.conversationId === ownerId) {
      operationOwner.conversationId = targetId;
    }
  }
  for (const [, entry] of rows("entries")) {
    if (entry.launchProfile?.parentConversationId === ownerId) {
      entry.launchProfile = { ...entry.launchProfile, parentConversationId: targetId };
    }
  }
  for (const [, conversation] of rows("conversations")) {
    for (const generation of conversation.generations) {
      if (generation.launchProfile.parentConversationId === ownerId) {
        generation.launchProfile = { ...generation.launchProfile, parentConversationId: targetId };
      }
    }
  }
  for (const [alias, destination] of rows("conversationAliases")) {
    if (destination === ownerId) file.conversationAliases[alias] = targetId;
  }
}

/**
 * Group unclaimed Codex provider forks under the conversation that owns their
 * source thread (issue #708).
 *
 * A recoverable account-migration failure could leave a full-history
 * `thread/fork` artifact nobody had recorded. Path-based ownership then minted
 * one brand-new conversation per artifact, so a single personal conversation
 * showed up as a row of lookalike root cards. The edge back to the source is
 * durable and already on disk — the fork's first `session_meta` row — so it is
 * carried here as an observation field and resolved before identity allocation.
 *
 * Adoption is additive: the artifact becomes a continuity path of the source
 * conversation and stays listed there. Nothing is moved, rewritten or deleted,
 * and a lookalike conversation that already exists is alias-merged into the
 * source rather than dropped, so its receipts, lineage and memberships follow.
 *
 * The boundary with a future deliberate branch feature is explicit: only
 * `forkIntent: "provider-history"` is adopted, only when no committed
 * generation already claims the fork thread, and only when the fork's path has
 * no durable owner of its own.
 */
function adoptProviderForkHistory(
  file: RegistryFile,
  observations: readonly ConversationObservation[],
  conversationsByPath: Map<string, RegistryConversation[]>,
  indexConversation: (conversation: RegistryConversation) => void,
): boolean {
  const candidates = observations.filter((observation) =>
    observation.engine === "codex"
    && typeof observation.forkSourceThreadId === "string"
    && observation.forkSourceThreadId.length > 0
    && (observation.forkIntent ?? "provider-history") === "provider-history");
  if (candidates.length === 0) return false;

  const codexConversations = Object.values(file.conversations).filter((candidate) => candidate.engine === "codex");
  const ownerByThread = new Map<string, RegistryConversation>();
  const seatByThread = new Map<string, RegistryConversation>();
  for (const conversation of codexConversations) {
    for (const generation of conversation.generations) {
      seatByThread.set(generation.id, conversation);
      ownerByThread.set(generation.id, conversation);
    }
  }
  /* Continuity threads resolve fork-of-fork lineage, and rank below generations
     so a live seat always wins ownership of its own thread id. */
  for (const conversation of codexConversations) {
    for (const pathname of conversation.continuityPaths) {
      const threadId = sessionKeyFromTranscript("codex", pathname)?.sessionId;
      if (threadId && !ownerByThread.has(threadId)) ownerByThread.set(threadId, conversation);
    }
  }

  let changed = false;
  let pending = candidates;
  for (let pass = 0; pass < candidates.length && pending.length > 0; pass += 1) {
    const deferred: ConversationObservation[] = [];
    let progressed = false;
    for (const observation of pending) {
      const forkThreadId = sessionKeyFromTranscript("codex", observation.path)?.sessionId ?? null;
      const source = ownerByThread.get(observation.forkSourceThreadId!);
      if (!source || file.conversations[source.id] !== source) {
        deferred.push(observation);
        continue;
      }
      /* Another conversation already holds this thread as a live generation —
         a committed migration successor, say. That is a seat, not history, and
         a seat is never re-parented. A scanner-allocated lookalike of this very
         path is not a seat: allocating it is the defect being repaired. */
      const seat = forkThreadId ? seatByThread.get(forkThreadId) : undefined;
      if (seat && seat.id !== source.id && !scannerAllocatedProvisionalOwner(seat, observation.path)) continue;
      const owners = (conversationsByPath.get(observation.path) ?? []).filter((candidate) =>
        file.conversations[candidate.id] === candidate
        && candidate.engine === "codex"
        && conversationOwnsPath(candidate, observation.path));
      if (owners.some((candidate) => candidate.id === source.id)) {
        /* Already grouped. Recording the marker for a path the source holds
           only as continuity is what makes a replay of this rule — and the
           board remap derived from it — a no-op. A path the source holds as a
           generation is its seat and gets no history marker at all. */
        if (!source.providerForkPaths.includes(observation.path)
          && !source.generations.some((generation) => generation.path === observation.path)) {
          addProviderForkHistoryPath(source, observation.path);
          changed = true;
        }
        if (forkThreadId) ownerByThread.set(forkThreadId, source);
        continue;
      }
      const lookalike = owners.find((candidate) => scannerAllocatedProvisionalOwner(candidate, observation.path));
      if (owners.length > 0 && !lookalike) continue;
      if (lookalike && !adoptProvisionalOwner(file, lookalike, source, observation.path)) continue;
      addProviderForkHistoryPath(source, observation.path);
      if (observationIsCurrent(source.updatedAt, observation.observedAt)) source.updatedAt = observation.observedAt;
      indexConversation(source);
      if (forkThreadId) ownerByThread.set(forkThreadId, source);
      changed = true;
      progressed = true;
    }
    if (!progressed) break;
    pending = deferred;
  }
  return changed;
}

function observationIsCurrent(currentObservedAt: string | null, observedAt: string): boolean {
  if (!currentObservedAt) return true;
  const currentTime = Date.parse(currentObservedAt);
  const observedTime = Date.parse(observedAt);
  if (Number.isFinite(currentTime) && Number.isFinite(observedTime)) return observedTime >= currentTime;
  return observedAt >= currentObservedAt;
}

/** A receipt's launch profile, held to the GLOBAL grant bound (#739).

    The origin half of the decision is deliberately NOT made here. Settlement
    copies `receipt.launchProfile` onto the conversation generation and the
    entry row, and stamps the receipt's own role and depth onto a brand-new
    conversation, so a receipt does not merely hold a grant — it manufactures
    the origin evidence every later read trusts. Deciding it from the fields
    travelling on the receipt would let the row authorise itself, whatever its
    lineage says. That decision belongs to `reboundStoredMcpGrants`, which sees
    the lineage edge and the conversation row the receipt cannot rewrite. */
function receiptLaunchProfile(value: SpawnReceipt, policy?: McpGrantPolicy): LaunchProfile {
  return emptyLaunchProfile({ ...(value.launchProfile ?? {}), cwd: value.launchProfile?.cwd ?? value.cwd }, policy);
}

function normalizeQueuedPinnedSpawn(value: unknown, policy?: McpGrantPolicy): QueuedPinnedSpawn | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<QueuedPinnedSpawn>;
  const spec = candidate.spec as Partial<ResumeSpec> | undefined;
  const retryAt = typeof candidate.retryAt === "string" ? Date.parse(candidate.retryAt) : Number.NaN;
  const imageRefs = parseStructuredImageRefs(candidate.imageRefs ?? [], 16);
  if (candidate.version !== 1
    || (candidate.admissionDeadlineAt !== undefined
      && (typeof candidate.admissionDeadlineAt !== "string" || !Number.isFinite(Date.parse(candidate.admissionDeadlineAt))))
    || (candidate.lastAdmissionError !== undefined && typeof candidate.lastAdmissionError !== "string")
    || (candidate.launchAccountId !== undefined && (!candidate.admissionDeadlineAt
      || typeof candidate.launchAccountId !== "string" || !candidate.launchAccountId))
    || !Number.isFinite(retryAt)
    || typeof candidate.accountId !== "string"
    || !candidate.accountId
    || (candidate.locale !== "en" && candidate.locale !== "uk")
    || !spec
    || (spec.engine !== "claude" && spec.engine !== "codex" && spec.engine !== "copilot" && spec.engine !== "antigravity")
    || typeof spec.command !== "string"
    || typeof spec.cwd !== "string"
    || typeof spec.windowName !== "string"
    || !spec.launchProfile
    || typeof candidate.prompt !== "string"
    || !imageRefs) return null;
  try {
    assertStructuredTextEnvelope(candidate.prompt);
  } catch {
    return null;
  }
  return {
    version: 1,
    ...(candidate.admissionDeadlineAt ? { admissionDeadlineAt: candidate.admissionDeadlineAt } : {}),
    ...(candidate.lastAdmissionError ? { lastAdmissionError: candidate.lastAdmissionError.slice(0, 240) } : {}),
    ...(candidate.launchAccountId ? { launchAccountId: candidate.launchAccountId } : {}),
    retryAt: new Date(retryAt).toISOString(),
    accountId: candidate.accountId,
    locale: candidate.locale,
    spec: {
      command: spec.command,
      cwd: spec.cwd,
      windowName: spec.windowName,
      engine: spec.engine,
      ...(typeof spec.transcript === "string" ? { transcript: spec.transcript } : {}),
      ...(spec.printMode === true ? { printMode: true as const } : {}),
      launchProfile: emptyLaunchProfile(spec.launchProfile, policy),
    },
    ["prompt"]: candidate.prompt,
    imageRefs,
    parentArtifactPath: typeof candidate.parentArtifactPath === "string" ? candidate.parentArtifactPath : null,
    pipelineSourceConversationId: typeof candidate.pipelineSourceConversationId === "string"
      && candidate.pipelineSourceConversationId.startsWith("conversation_")
      ? candidate.pipelineSourceConversationId as ViewerConversationId
      : null,
  };
}

function normalizePendingOrchestratorSeatIdentity(value: unknown): IdentityWaveSeat | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const seat = value as Partial<IdentityWaveSeat>;
  if (typeof seat.project !== "string" || !seat.project
    || !Number.isInteger(seat.seatEpoch) || (seat.seatEpoch ?? 0) < 1
    || typeof seat.conversationId !== "string" || !seat.conversationId.startsWith("conversation_")
    || (seat.predecessorConversationId !== null && typeof seat.predecessorConversationId !== "string")
    || typeof seat.designatedAt !== "string"
    || (seat.activatedAt !== null && typeof seat.activatedAt !== "string")) return null;
  return {
    project: seat.project,
    seatEpoch: seat.seatEpoch!,
    conversationId: seat.conversationId,
    predecessorConversationId: seat.predecessorConversationId ?? null,
    designatedAt: seat.designatedAt,
    activatedAt: seat.activatedAt ?? null,
    path: typeof seat.path === "string" ? seat.path : null,
  };
}

function normalizeReceipt(value: SpawnReceipt, policy?: McpGrantPolicy): SpawnReceipt {
  const wake = value.operatorLaunchWake;
  if (wake !== undefined && (!wake || typeof wake.project !== "string" || !wake.project
    || !["reserved", "pending", "recorded"].includes(wake.state))) throw new Error("operator launch wake is malformed");
  if (value.hostSetup && (!["preparing", "executing"].includes(value.hostSetup.phase)
    || !Array.isArray(value.hostSetup.processes)
    || value.hostSetup.startWithheld !== undefined && !Array.isArray(value.hostSetup.startWithheld)
    || value.hostSetup.execAckWithheld !== undefined && !Array.isArray(value.hostSetup.execAckWithheld)
    || value.hostSetup.cleanupSurvivors !== undefined && !Array.isArray(value.hostSetup.cleanupSurvivors)
    || value.hostSetup.cleanupCovered !== undefined && !Array.isArray(value.hostSetup.cleanupCovered)
    || value.hostSetup.cleanupUnresolvedPids !== undefined && (!Array.isArray(value.hostSetup.cleanupUnresolvedPids)
      || value.hostSetup.cleanupUnresolvedPids.some(pid => !Number.isSafeInteger(pid) || pid <= 0))
    || value.hostSetup.cleanupIncomplete !== undefined && value.hostSetup.cleanupIncomplete !== true
    || value.hostSetup.cleanupTreeUnverified !== undefined && value.hostSetup.cleanupTreeUnverified !== true
    || value.hostSetup.execPermitGranted !== undefined && value.hostSetup.execPermitGranted !== true
    || value.hostSetup.execProcessRecorded !== undefined && value.hostSetup.execProcessRecorded !== true
    || value.hostSetup.resumeClaimEpoch !== undefined && (!Number.isSafeInteger(value.hostSetup.resumeClaimEpoch)
      || value.hostSetup.resumeClaimEpoch < 1 || value.purpose !== "resume-successor")
    || value.hostSetup.adoptionClaimEpoch !== undefined && (!Number.isSafeInteger(value.hostSetup.adoptionClaimEpoch)
      || value.hostSetup.adoptionClaimEpoch < 1))) throw new Error("structured setup custody is malformed");
  if (value.proactiveTaskIds !== undefined && (!Array.isArray(value.proactiveTaskIds)
    || value.proactiveTaskIds.length > 128 || value.proactiveTaskIds.some(id => typeof id !== "string" || !id))) {
    throw new Error("retained proactive task authority is unreadable");
  }
  if (value.workerAuthority !== undefined && (typeof value.workerAuthority !== "string" || !value.workerAuthority)
    || value.workerProject !== undefined && (typeof value.workerProject !== "string" || !value.workerProject)
    || value.workerGrant !== undefined && !isWorkerGrant(value.workerGrant)
    || value.workerHold !== undefined && !isWorkerHold(value.workerHold)) throw new Error("invalid worker admission");
  const memoryCap = normalizeAgentMemoryCap(value.memoryCap);
  const state = value.state === "completed" || value.state === "failed" || value.state === "pane-bound" || value.state === "host-verified" || value.state === "prompt-delivered" || value.state === "path-pending" || value.state === "conflicted"
    ? value.state
    : "starting";
  const pane = value.pane && typeof value.pane === "object" && typeof value.pane.paneId === "string" && typeof value.pane.target === "string"
    ? { ...value.pane, display: typeof value.pane.display === "string" ? value.pane.display : value.pane.target, target: value.pane.paneId }
    : null;
  return {
    ...value,
    hostSetup: value.hostSetup ? { phase: value.hostSetup.phase,
      processes: normalizeStructuredTerminationSurvivors(value.hostSetup.processes)!,
      ...(value.hostSetup.resumeClaimEpoch === undefined ? {} : { resumeClaimEpoch: value.hostSetup.resumeClaimEpoch }),
      ...(value.hostSetup.cleanupScope && validSetupScope(value.hostSetup.cleanupScope)
        ? { cleanupScope: value.hostSetup.cleanupScope } : {}),
      ...(value.hostSetup.adoptionClaimEpoch === undefined ? {} : { adoptionClaimEpoch: value.hostSetup.adoptionClaimEpoch }),
      ...(value.hostSetup.execPermitGranted === true ? { execPermitGranted: true } : {}),
      ...(value.hostSetup.execProcessRecorded === true ? { execProcessRecorded: true } : {}),
      ...(value.hostSetup.startWithheld === undefined ? {} : {
        startWithheld: normalizeStructuredTerminationSurvivors(value.hostSetup.startWithheld),
      }),
      ...(value.hostSetup.execAckWithheld === undefined ? {} : {
        execAckWithheld: normalizeStructuredTerminationSurvivors(value.hostSetup.execAckWithheld),
      }),
      ...(value.hostSetup.cleanupSurvivors === undefined ? {} : {
        cleanupSurvivors: normalizeStructuredTerminationSurvivors(value.hostSetup.cleanupSurvivors),
      }),
      ...(value.hostSetup.cleanupCovered === undefined ? {} : {
        cleanupCovered: normalizeStructuredTerminationSurvivors(value.hostSetup.cleanupCovered),
      }),
      ...(value.hostSetup.cleanupUnresolvedPids === undefined ? {} : {
        cleanupUnresolvedPids: [...new Set(value.hostSetup.cleanupUnresolvedPids)].sort((a, b) => a - b),
      }),
      ...(value.hostSetup.cleanupConfirmed === true ? { cleanupConfirmed: true } : {}),
      ...(value.hostSetup.cleanupIncomplete === true ? { cleanupIncomplete: true } : {}),
      ...(value.hostSetup.cleanupTreeUnverified === true ? { cleanupTreeUnverified: true } : {}) } : undefined,
    memoryCap: memoryCap ?? undefined,
    clientAttemptId: typeof value.clientAttemptId === "string" ? value.clientAttemptId : null,
    requestDigest: typeof value.requestDigest === "string" ? value.requestDigest : null,
    ...(value.identityWaveTitleBackfill === true ? { identityWaveTitleBackfill: true as const } : {}),
    pendingOrchestratorSeatIdentity: normalizePendingOrchestratorSeatIdentity(value.pendingOrchestratorSeatIdentity),
    transport: value.transport === "tmux" || value.transport === "structured" ? value.transport : null,
    hostSetupStartedAt: typeof value.hostSetupStartedAt === "string" && Number.isFinite(Date.parse(value.hostSetupStartedAt))
      ? value.hostSetupStartedAt : undefined,
    admissionOwner: value.admissionOwner
      && Number.isInteger(value.admissionOwner.pid)
      && value.admissionOwner.pid > 0
      ? {
          pid: value.admissionOwner.pid,
          startIdentity: typeof value.admissionOwner.startIdentity === "string" ? value.admissionOwner.startIdentity : null,
          ...(typeof value.admissionOwner.bootEpoch === "string" ? { bootEpoch: value.admissionOwner.bootEpoch } : {}),
        }
      : null,
    spawnCapabilityDigest: typeof value.spawnCapabilityDigest === "string" && /^[0-9a-f]{64}$/.test(value.spawnCapabilityDigest)
      ? value.spawnCapabilityDigest
      : null,
    pendingSpawnCapability: value.pendingSpawnCapability
      && typeof value.pendingSpawnCapability.operationId === "string" && value.pendingSpawnCapability.operationId.length > 0
      && typeof value.pendingSpawnCapability.digest === "string" && /^[0-9a-f]{64}$/.test(value.pendingSpawnCapability.digest)
      ? { operationId: value.pendingSpawnCapability.operationId, digest: value.pendingSpawnCapability.digest }
      : null,
    viewerMcpTransport: value.viewerMcpTransport === "http" || value.viewerMcpTransport === "stdio"
      ? value.viewerMcpTransport : null,
    conversationId: typeof value.conversationId === "string" && value.conversationId.startsWith("conversation_")
      ? value.conversationId as ViewerConversationId
      : `conversation_${crypto.randomUUID()}`,
    purpose: value.purpose === "migration-successor" || value.purpose === "resume-successor" ? value.purpose : "launch",
    supersedes: value.supersedes
      && typeof value.supersedes.conversationId === "string"
      && value.supersedes.conversationId.startsWith("conversation_")
      ? {
          conversationId: value.supersedes.conversationId as ViewerConversationId,
          reason: value.supersedes.reason === "stage-retry" || value.supersedes.reason === "manual"
            ? value.supersedes.reason
            : "recovery-spawn",
        }
      : null,
    resumeSourcePath: typeof value.resumeSourcePath === "string" ? value.resumeSourcePath : null,
    pathCorrelation: value.pathCorrelation
      && typeof value.pathCorrelation.cwd === "string"
      && typeof value.pathCorrelation.startedAt === "string"
      ? value.pathCorrelation
      : null,
    accountId: typeof value.accountId === "string" ? value.accountId : null,
    accountPin: value.accountPin === true,
    parentConversationId: typeof value.parentConversationId === "string" && value.parentConversationId.startsWith("conversation_")
      ? value.parentConversationId as ViewerConversationId
      : null,
    parentSource: value.parentSource === "explicit" || value.parentSource === "inferred-caller" ? value.parentSource : null,
    telegramSeatGrant: value.telegramSeatGrant === true,
    deployGrant: value.agentRole === "deployer" && (!value.purpose || value.purpose === "launch")
      ? normalizeDeployerGrant(value.deployGrant) : null,
    state,
    artifactLifecycle: value.artifactLifecycle === "materialized" ? "materialized" : "pending",
    key: value.key && typeof value.key === "object" && (value.key.engine === "claude" || value.key.engine === "codex" || value.key.engine === "copilot" || value.key.engine === "antigravity") && typeof value.key.sessionId === "string" ? value.key : null,
    pane,
    verifiedHost: value.verifiedHost && typeof value.verifiedHost === "object" && value.verifiedHost.kind === "tmux" ? value.verifiedHost : null,
    target: pane?.paneId ?? (typeof value.target === "string" && /^%\d+$/.test(value.target) ? value.target : null),
    completionMode: value.completionMode === "route-completed" || value.completionMode === "observed-completed" || value.completionMode === "route-recovered" ? value.completionMode : null,
    agentRole: normalizeAgentRole(value.agentRole),
    delegationDepth: normalizeDelegationDepth(value.delegationDepth),
    launcher: normalizeSpawnLauncher(value.launcher),
    ...(value.operatorOrigin === true ? { operatorOrigin: true as const } : {}),
    rejection: normalizeSpawnRejection(value.rejection),
    ...(value.failureAnnouncementSuppressed === true ? { failureAnnouncementSuppressed: true as const } : {}),
    ...(value.failureReporting && typeof value.failureReporting === "object" ? { failureReporting: {
      failedAt: typeof value.failureReporting.failedAt === "string" ? value.failureReporting.failedAt : null,
      lifecycle: value.failureReporting.lifecycle === true,
      notice: value.failureReporting.notice === true,
      task: value.failureReporting.task === true,
      ...(Array.isArray(value.failureReporting.taskIds) ? { taskIds: value.failureReporting.taskIds.filter((id): id is string => typeof id === "string") } : {}),
    } } : {}),
    ...(value.failureRepairState === "pending" || value.failureRepairState === "handled" ? { failureRepairState: value.failureRepairState } : {}),
    ...(value.snapshotRefusedBeforeDispatch === true ? { snapshotRefusedBeforeDispatch: true as const } : {}),
    membershipAdmitted: value.membershipAdmitted === false ? false : true,
    ...(normalizeCleanerSandboxObservation(value.cleanerSandbox) ? { cleanerSandbox: normalizeCleanerSandboxObservation(value.cleanerSandbox) } : {}),
    launchProfile: receiptLaunchProfile(value, policy),
    explicitProject: validExplicitProject(value.explicitProject),
    launchDisplay: normalizeLaunchDisplay(value.launchDisplay),
    queuedPinnedSpawn: normalizeQueuedPinnedSpawn(value.queuedPinnedSpawn, policy),
    ...(value.retryClaim
      && typeof value.retryClaim.claimId === "string"
      && typeof value.retryClaim.claimedAt === "string"
      ? { retryClaim: { claimId: value.retryClaim.claimId, claimedAt: value.retryClaim.claimedAt } }
      : {}),
  };
}

/** Validate a durable launch display payload (issue #614/#615) on load and at
    admission. A malformed value degrades to null (the window falls back to the
    held delivery), never a partial payload. `echo` defaults to `prompt` for
    plain (scaffold-less) launches. */
function normalizeLaunchDisplay(value: unknown): SpawnReceipt["launchDisplay"] {
  if (!value || typeof value !== "object") return null;
  const candidate = value as { prompt?: unknown; images?: unknown; echo?: unknown };
  if (typeof candidate.prompt !== "string") return null;
  const images = Number.isInteger(candidate.images) && (candidate.images as number) >= 0 ? candidate.images as number : 0;
  const echo = typeof candidate.echo === "string" ? candidate.echo : candidate.prompt;
  if (!candidate.prompt.trim() && !echo.trim() && images === 0) return null;
  return { prompt: candidate.prompt, images, echo };
}

function normalizeAgentRole(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeDelegationDepth(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) >= 0 ? value as number : null;
}

function normalizeSpawnRejection(value: SpawnRejection | null | undefined): SpawnRejection | null {
  if (!value || typeof value !== "object") return null;
  if (value.code !== "reviewer_origin_spawn" && value.code !== "nesting_depth_exceeded") return null;
  const origin = value.origin;
  if (!origin || (origin.kind !== "agent" && origin.kind !== "container")) return null;
  return {
    code: value.code,
    origin: {
      kind: origin.kind,
      conversationId: typeof origin.conversationId === "string" && origin.conversationId.startsWith("conversation_")
        ? origin.conversationId
        : null,
      role: normalizeAgentRole(origin.role),
      depth: Number.isInteger(origin.depth) && origin.depth >= 0 ? origin.depth : 0,
    },
    requestedRole: normalizeAgentRole(value.requestedRole),
    childDepth: Number.isInteger(value.childDepth) && value.childDepth >= 0 ? value.childDepth : 0,
    maxDepth: Number.isInteger(value.maxDepth) && value.maxDepth >= 1 ? value.maxDepth : 1,
    guidance: typeof value.guidance === "string" ? value.guidance : "",
    rejectedAt: typeof value.rejectedAt === "string" ? value.rejectedAt : now(),
  };
}

function backfillMaterializedSpawnArtifacts(file: RegistryFile): RegistryFile {
  for (const receipt of Object.values(file.receipts)) {
    if (receipt.transport !== "structured"
      || receipt.state !== "completed"
      || receipt.artifactLifecycle !== "pending"
      || !receipt.artifactPath) continue;
    const conversation = file.conversations[resolveConversationAlias(file, receipt.conversationId)];
    const generation = conversation?.generations.find((candidate) => candidate.path === receipt.artifactPath);
    const observedCompletion = receipt.completionMode === "observed-completed" || receipt.completionMode === "route-recovered";
    const singleGenerationLaunchObservedAfterSettlement = receipt.purpose === "launch"
      && conversation?.generations.length === 1
      && conversation.continuityPaths.length === 0
      && conversation.migration === null
      && conversation.turn.observedAt !== null
      && generation !== undefined;
    if (conversation?.engine === receipt.engine
      && generation
      && (observedCompletion || singleGenerationLaunchObservedAfterSettlement)) {
      receipt.artifactLifecycle = "materialized";
    }
  }
  return file;
}

/** A record here is a durable "this history is incomplete". A row that cannot
    be read as one is dropped rather than guessed at: the conservative answer
    it would have forced is reached again by the first drop after this load. */
function normalizeDeliveryEvidenceCompactions(value: unknown): RegistryFile["deliveryEvidenceCompactions"] {
  if (!value || typeof value !== "object") return {};
  const records: RegistryFile["deliveryEvidenceCompactions"] = {};
  for (const [key, raw] of Object.entries(value)) {
    const record = raw as Partial<DeliveryEvidenceCompaction> | null;
    if (!record
      || typeof record.conversationId !== "string"
      || !record.conversationId.startsWith("conversation_")
      || typeof record.firstAt !== "string") continue;
    records[key] = {
      conversationId: record.conversationId as ViewerConversationId,
      firstAt: record.firstAt,
      lastAt: typeof record.lastAt === "string" ? record.lastAt : record.firstAt,
      dropped: Number.isSafeInteger(record.dropped) && Number(record.dropped) > 0 ? Number(record.dropped) : 1,
    };
  }
  return records;
}

function normalizePendingSupersedence(value: unknown): RegistryFile["pendingSupersedence"] {
  if (!value || typeof value !== "object") return {};
  const records: RegistryFile["pendingSupersedence"] = {};
  for (const [key, raw] of Object.entries(value)) {
    const pending = raw as Partial<PendingSupersedence> | null;
    if (!pending
      || typeof pending.predecessorConversationId !== "string"
      || !pending.predecessorConversationId.startsWith("conversation_")
      || typeof pending.successorConversationId !== "string"
      || !pending.successorConversationId.startsWith("conversation_")
      || typeof pending.stagedAt !== "string") continue;
    records[key] = {
      predecessorConversationId: pending.predecessorConversationId as ViewerConversationId,
      successorConversationId: pending.successorConversationId as ViewerConversationId,
      reason: pending.reason === "stage-retry" || pending.reason === "manual" ? pending.reason : "recovery-spawn",
      stagedAt: pending.stagedAt,
    };
  }
  return records;
}

function upgradeV1(parsed: Omit<Partial<RegistryFile>, "version">, policy?: McpGrantPolicy): RegistryFile {
  const legacy = parsed.legacyResumePanes;
  return {
    ...clone(EMPTY),
    autoBalance: {
      claude: emptyPolicy(LEGACY_POLICY_RESTARTED_AT),
      codex: emptyPolicy(LEGACY_POLICY_RESTARTED_AT),
      copilot: emptyPolicy(LEGACY_POLICY_RESTARTED_AT),
      antigravity: emptyPolicy(LEGACY_POLICY_RESTARTED_AT),
    },
    entries: (parsed.entries as RegistryFile["entries"]) ?? {},
    receipts: Object.fromEntries(Object.entries((parsed.receipts as RegistryFile["receipts"]) ?? {}).map(([id, receipt]) => [id, normalizeReceipt(receipt, policy)])),
    conversationAliases: {},
    importedResumePanes: parsed.importedResumePanes === true,
    legacyResumePanes: legacy && typeof legacy === "object" && "panes" in legacy
      ? { serverPid: typeof (legacy as { serverPid?: unknown }).serverPid === "number" ? (legacy as { serverPid: number }).serverPid : null, panes: ((legacy as { panes?: unknown }).panes as Record<string, ResumePaneRecord>) ?? {} }
      : { serverPid: null, panes: {} },
  };
}

export function normalizeRegistry(
  value: unknown,
  policyOrMode?: McpGrantPolicy | { deferStoredGrantDecision: true },
  options?: { deferStoredGrantDecision?: boolean },
): RegistryFile {
  const rowMode = policyOrMode && "deferStoredGrantDecision" in policyOrMode;
  const policy = rowMode ? undefined : policyOrMode as McpGrantPolicy | undefined;
  const deferStoredGrantDecision = rowMode || options?.deferStoredGrantDecision;
  const parsed = value as Omit<Partial<RegistryFile>, "version"> & { version?: unknown };
  if (parsed.version === 1 && parsed.entries && parsed.receipts && typeof parsed.entries === "object" && typeof parsed.receipts === "object") {
    /* The v1 upgrade carries entries across verbatim, so it needs the same
       grant decision every other read gets (#739). */
    const normalized = upgradeV1(parsed, policy);
    return deferStoredGrantDecision ? normalized : reboundStoredMcpGrants(normalized, policy);
  }
  if (parsed.version !== 2 || !parsed.entries || !parsed.receipts || typeof parsed.entries !== "object" || typeof parsed.receipts !== "object") {
    throw new RegistryReadError("agent registry schema is unsupported");
  }
  const legacy = parsed.legacyResumePanes;
  const heldDeliveries = parsed.heldDeliveries && typeof parsed.heldDeliveries === "object"
    ? Object.fromEntries(Object.entries(parsed.heldDeliveries).map(([id, delivery]) => [id, normalizeHeldDelivery(delivery)]))
    : {};
  const normalized = backfillMaterializedSpawnArtifacts({
      version: 2,
      _jsonStoreId: typeof parsed._jsonStoreId === "string" && /^[a-f0-9-]{36}$/.test(parsed._jsonStoreId)
        ? parsed._jsonStoreId : null,
      agentStates: normalizeAgentStateRows(parsed.agentStates, "projection"),
      agentStateJournal: normalizeAgentStateRows(parsed.agentStateJournal, "journal"),
      agentStateMetrics: normalizeAgentStateRows(parsed.agentStateMetrics, "metrics", true),
      entries: Object.fromEntries(Object.entries(parsed.entries).map(([id, entry]) => [id, normalizeEntry(entry, policy)])),
      receipts: Object.fromEntries(Object.entries(parsed.receipts).map(([id, receipt]) => [id, normalizeReceipt(receipt, policy)])),
      lineageEdges: parsed.lineageEdges && typeof parsed.lineageEdges === "object"
        ? Object.fromEntries(Object.entries(parsed.lineageEdges).map(([id, edge]) => [id, normalizeLineageEdge(edge)]))
        : {},
      memberships: normalizeMemberships(parsed.memberships),
      identityMigrations: normalizeIdentityMigrations(parsed.identityMigrations),
      importedResumePanes: parsed.importedResumePanes === true,
      legacyResumePanes: legacy && typeof legacy === "object" && "panes" in legacy
        ? { serverPid: typeof (legacy as { serverPid?: unknown }).serverPid === "number" ? (legacy as { serverPid: number }).serverPid : null, panes: ((legacy as { panes?: unknown }).panes as Record<string, ResumePaneRecord>) ?? {} }
        : { serverPid: null, panes: {} },
      conversations: parsed.conversations && typeof parsed.conversations === "object"
        ? Object.fromEntries(Object.entries(parsed.conversations).map(([id, conversation]) => [id, normalizeConversation(conversation, policy)]))
        : {},
      conversationAliases: parsed.conversationAliases && typeof parsed.conversationAliases === "object"
        ? Object.fromEntries(Object.entries(parsed.conversationAliases).filter(([alias, destination]) => alias.startsWith("conversation_") && typeof destination === "string" && destination.startsWith("conversation_"))) as RegistryFile["conversationAliases"]
        : {},
      conversationRevision: parsed.conversationRevision && typeof parsed.conversationRevision === "object"
        ? normalizeConversationRevision(parsed.conversationRevision)
        : clone(EMPTY.conversationRevision),
      migrationIntents: parsed.migrationIntents && typeof parsed.migrationIntents === "object" ? parsed.migrationIntents : {},
      engineRouting: normalizeEngineRouting(parsed.engineRouting),
      autoBalance: parsed.autoBalance && typeof parsed.autoBalance === "object"
        ? { claude: normalizePolicy(parsed.autoBalance.claude), codex: normalizePolicy(parsed.autoBalance.codex), copilot: normalizePolicy(parsed.autoBalance.copilot), antigravity: normalizePolicy(parsed.autoBalance.antigravity) }
        : {
            claude: emptyPolicy(LEGACY_POLICY_RESTARTED_AT),
            codex: emptyPolicy(LEGACY_POLICY_RESTARTED_AT),
            copilot: emptyPolicy(LEGACY_POLICY_RESTARTED_AT),
            antigravity: emptyPolicy(LEGACY_POLICY_RESTARTED_AT),
          },
      quotaObservations: parsed.quotaObservations && typeof parsed.quotaObservations === "object"
        ? normalizeQuotaObservations(parsed.quotaObservations)
        : clone(EMPTY.quotaObservations),
      heldDeliveries,
      deliveryOperationOwners: normalizeDeliveryOperationOwners(parsed.deliveryOperationOwners, heldDeliveries),
      deliveryEvidenceCompactions: normalizeDeliveryEvidenceCompactions(parsed.deliveryEvidenceCompactions),
      pendingSuccessorCleanups: parsed.pendingSuccessorCleanups && typeof parsed.pendingSuccessorCleanups === "object"
        ? parsed.pendingSuccessorCleanups
        : {},
      pendingSupersedence: normalizePendingSupersedence(parsed.pendingSupersedence),
  });
  const result = deferStoredGrantDecision ? normalized : reboundStoredMcpGrants(normalized, policy);
  const rawAgStates = (parsed as { antigravityAgentStates?: unknown }).antigravityAgentStates;
  const entryMirroredRaw: Record<string, unknown> = {};
  for (const rawEntry of Object.values(parsed.entries)) {
    const entryObj = rawEntry as {
      antigravityProjection?: { subject?: unknown };
      antigravityProjections?: Record<string, { subject?: unknown }>;
    } | null | undefined;
    const single = entryObj?.antigravityProjection;
    if (single && typeof single === "object" && typeof single.subject === "string" && single.subject.length > 0) {
      entryMirroredRaw[single.subject] = single;
    }
    const multi = entryObj?.antigravityProjections;
    if (multi && typeof multi === "object" && !Array.isArray(multi)) {
      for (const [key, candidate] of Object.entries(multi)) {
        if (candidate && typeof candidate === "object" && typeof candidate.subject === "string" && candidate.subject.length > 0) {
          entryMirroredRaw[candidate.subject] = candidate;
        } else if (key.length > 0 && candidate && typeof candidate === "object") {
          entryMirroredRaw[key] = candidate;
        }
      }
    }
  }
  const hasEntryMirrors = Object.keys(entryMirroredRaw).length > 0;
  if (rawAgStates !== undefined || hasEntryMirrors) {
    const fromEntries = hasEntryMirrors ? normalizeAgentStateRows(entryMirroredRaw, "projection") : {};
    const fromTopLevel = rawAgStates !== undefined ? normalizeAgentStateRows(rawAgStates, "projection") : {};
    Object.defineProperty(result, ANTIGRAVITY_JSON_STATES, {
      configurable: true,
      enumerable: false,
      writable: true,
      value: { ...fromEntries, ...fromTopLevel },
    });
  }
  return result;
}

/* A registry persisted before an engine existed (Copilot, #2045) carries no
   key for it, so every per-engine record gets each engine of the union here.
   Copies, never EMPTY's own objects: a `revision += 1` must not reach the
   default every later read starts from. */
function normalizeEngineRouting(value: unknown): RegistryFile["engineRouting"] {
  const stored = value && typeof value === "object" ? value as Partial<RegistryFile["engineRouting"]> : {};
  const routing = clone(EMPTY.engineRouting);
  for (const engine of Object.keys(routing) as AgentEngine[]) {
    const route = stored[engine];
    if (!route || typeof route !== "object") continue;
    routing[engine] = {
      activeAccountId: typeof route.activeAccountId === "string" ? route.activeAccountId : null,
      revision: Number.isSafeInteger(route.revision) ? route.revision : 0,
      ...(route.recentLaunches && typeof route.recentLaunches === "object"
        ? { recentLaunches: Object.fromEntries(Object.entries(route.recentLaunches).filter(([, at]) => Number.isSafeInteger(at))) } : {}),
      ...(Number.isSafeInteger(route.switchOnMessage?.order) ? { switchOnMessage: { order: route.switchOnMessage!.order } } : {}),
    };
  }
  return routing;
}

function normalizeConversationRevision(value: Partial<RegistryFile["conversationRevision"]>): RegistryFile["conversationRevision"] {
  const revisions = clone(EMPTY.conversationRevision);
  for (const engine of Object.keys(revisions) as AgentEngine[]) {
    if (Number.isSafeInteger(value[engine])) revisions[engine] = value[engine]!;
  }
  return revisions;
}

function normalizeQuotaObservations(value: Partial<RegistryFile["quotaObservations"]>): RegistryFile["quotaObservations"] {
  const observations = clone(EMPTY.quotaObservations);
  for (const engine of Object.keys(observations) as AgentEngine[]) {
    const stored = value[engine];
    if (stored && typeof stored === "object") observations[engine] = stored;
  }
  // Older Codex failures could record sign-out without provider proof. Treat
  // those ambiguous negatives as unknown; live and explicit sign-outs survive.
  for (const [id, row] of Object.entries(observations.codex)) {
    if (row?.authenticated !== false || row.confirmedSignOut === true || !row.provenance) continue;
    const { source, reason } = row.provenance;
    if (reason === "transcript-fallback" || reason === "quota-probe-failed" || reason === "quota-probe-timeout"
      || source === "transcript" && reason?.includes("fallback")) {
      const capturedAt = row.limits?.capturedAt;
      const observedAt = source === "transcript" && reason === "transcript-fallback" && typeof capturedAt === "number"
        && capturedAt >= 0 && capturedAt <= 8.64e12
        ? new Date(Math.round(capturedAt * 1_000)).toISOString()
        : row.observedAt;
      if (observations.codex === value.codex) observations.codex = { ...observations.codex };
      const normalized = { ...row, authenticated: null, authCheckedAt: null, observedAt };
      delete normalized.confirmedSignOut;
      observations.codex[id] = normalized;
    }
  }
  return observations;
}

function sqliteRevisionFromParsed(value: unknown): number | null {
  const revision = value && typeof value === "object"
    ? (value as { _sqliteRevision?: unknown })._sqliteRevision
    : undefined;
  return Number.isSafeInteger(revision) && Number(revision) >= 0 ? Number(revision) : null;
}

function readFileWithPayload(
  filename: string,
  policy?: McpGrantPolicy,
): { file: RegistryFile; payload: string | null; sqliteRevision: number | null } {
  try {
    const payload = fs.readFileSync(filename, "utf8");
    const parsed = JSON.parse(payload);
    /* A whole file, so an entry no conversation owns is genuinely unowned and
       falls back to the baseline rather than keeping a claimed grant (#739). */
    const file = reboundAssembledMcpGrants(normalizeRegistry(parsed, policy), policy);
    return {
      file,
      payload,
      sqliteRevision: sqliteRevisionFromParsed(parsed),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { file: clone(EMPTY), payload: null, sqliteRevision: null };
    }
    if (error instanceof RegistryReadError) throw error;
    throw new RegistryReadError(`agent registry cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readFile(filename: string, policy?: McpGrantPolicy): RegistryFile {
  return readFileWithPayload(filename, policy).file;
}

function registryFileSignature(filename: string): string {
  try {
    const stat = fs.statSync(filename, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw new RegistryReadError(`agent registry cannot be stated: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function compactLaunchProfile(profile: LaunchProfile): Partial<LaunchProfile> {
  const compact: Partial<LaunchProfile> = { ...profile };
  for (const key of Object.keys(compact) as Array<keyof LaunchProfile>) {
    if (compact[key] === null) delete compact[key];
  }
  if (compact.cwd === "") delete compact.cwd;
  if (compact.role === "worker") delete compact.role;
  if (compact.allowSubagents === false) delete compact.allowSubagents;
  if (compact.cleanMemory !== true) delete compact.cleanMemory;
  if (compact.mcpServers?.length === 1 && compact.mcpServers[0] === "viewer") delete compact.mcpServers;
  if (compact.plugins?.length === 0) delete compact.plugins;
  return compact;
}

function serializeRegistry(value: RegistryFile, sqliteRevision?: number): string {
  const agStates = (value as RegistryFile & { [ANTIGRAVITY_JSON_STATES]?: Record<string, AgentProjection> })[ANTIGRAVITY_JSON_STATES];
  const hasAgStates = Boolean(agStates && Object.keys(agStates).length > 0);
  // In pure JSON (`off`) mode (`sqliteRevision === undefined`), also mirror all
  // Antigravity projections onto their owning entry (`antigravityProjections`,
  // keyed by subjectId so multiple retained process generations under one
  // `entryKey` all survive!) because prior releases spread `{ ...value }` in
  // `normalizeEntry`, preserving them even when they drop unknown top-level keys.
  // Omit from `entries` in SQLite/dual-write modes so prior releases'
  // `assertSqliteParity` matches SQLite byte-for-byte.
  const entryProjectionsByKey = new Map<string, Record<string, AgentProjection>>();
  if (sqliteRevision === undefined && hasAgStates && agStates) {
    for (const [subject, projection] of Object.entries(agStates)) {
      if (projection && typeof projection.entryKey === "string") {
        let bucket = entryProjectionsByKey.get(projection.entryKey);
        if (!bucket) {
          bucket = {};
          entryProjectionsByKey.set(projection.entryKey, bucket);
        }
        bucket[subject] = projection;
      }
    }
  }
  const storage = {
    _jsonStoreId: value._jsonStoreId,
    ...value,
    ...(sqliteRevision === undefined ? {} : { _sqliteRevision: sqliteRevision }),
    agentStates: Object.fromEntries(
      Object.entries(value.agentStates).filter(([, row]) => row?.facts?.engine !== "antigravity"),
    ),
    ...(hasAgStates ? { antigravityAgentStates: agStates } : {}),
    entries: Object.fromEntries(Object.entries(value.entries).map(([id, entry]) => {
      const storedEntry = registryEntryForStorage(entry);
      const mirroredProjections = entryProjectionsByKey.get(id);
      return [id, {
        ...storedEntry,
        ...(storedEntry.launchProfile ? { launchProfile: compactLaunchProfile(storedEntry.launchProfile) } : {}),
        ...(mirroredProjections ? { antigravityProjections: mirroredProjections } : {}),
      }];
    })),
    receipts: Object.fromEntries(Object.entries(value.receipts).map(([id, receipt]) => [id, {
      ...receipt,
      launchProfile: compactLaunchProfile(receipt.launchProfile),
    }])),
    conversations: Object.fromEntries(Object.entries(value.conversations).map(([id, conversation]) => {
      const storedConversation = registryConversationForStorage(conversation);
      return [id, {
        ...storedConversation,
        generations: storedConversation.generations.map((generation) => ({
          ...generation,
          launchProfile: compactLaunchProfile(generation.launchProfile),
        })),
      }];
    })),
  };
  return JSON.stringify(storage) + "\n";
}

interface AtomicWriteHooks {
  beforeRename?: () => void;
  afterRename?: () => void;
}

function writeAtomicPayload(filename: string, payload: string, hooks?: AtomicWriteHooks): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temp = `${filename}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(temp, "w", 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    hooks?.beforeRename?.();
    fs.renameSync(temp, filename);
    hooks?.afterRename?.();
    const dir = fs.openSync(path.dirname(filename), "r");
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally {
    if (fd !== null) fs.closeSync(fd);
    try { fs.unlinkSync(temp); } catch { /* rename completed */ }
  }
}

function writeAtomic(
  filename: string,
  value: RegistryFile,
  sqliteRevision?: number,
  hooks?: AtomicWriteHooks,
): void {
  writeAtomicPayload(filename, serializeRegistry(value, sqliteRevision), hooks);
}

export type AgentRegistrySqliteMode = "off" | "dual-write" | "read" | "sqlite";

export interface AgentRegistryStorageOptions {
  sqliteMode?: AgentRegistrySqliteMode;
  /** Resolve (and, for a writer, publish) the durable backend identity instead
      of trusting this process's environment. Only the process-wide registry
      sets it: a reader that guesses wrong opens a store the writer does not
      own. See {@link resolveRegistryBackend}. */
  resolveBackendIdentity?: boolean;
  /** First session lookup opens under async admission and prepares the SQLite
      cold-key projection cooperatively. */
  deferColdKeyInitialization?: boolean;
  /** Grant bound for the MCP origin rebound (issue #739). Production omits it;
      a test supplies a policy that HAS a grantable connector, since the shipped
      bound has none and an empty bound proves nothing about the origin rule. */
  mcpGrantPolicy?: McpGrantPolicy;
  sqliteFilename?: string;
  /** How long an off-loop delivery write waits for the lock before it is
      refused (5 s). Tests shorten it to exercise a refusal quickly. */
  sqliteWriterDeadlineMs?: number;
  onSqliteWriterWait?: (durationMs: number) => void;
  onSqliteSnapshotLoad?: () => void;
  onSqliteRowPayloadRead?: (collection: string, count: number) => void;
  onSqliteRowPayloadParse?: (collection: string, count: number) => void;
  onSqliteRevisionQuery?: () => void;
  beforeDualWriteStartupReplace?: () => void;
  beforeDualWriteMutationReplace?: () => void;
  beforeMirrorRename?: () => void;
  afterMirrorRename?: () => void;
  /** Sees (and may corrupt, to exercise the refusal) a copy of the snapshot a
      first-boot import read back, before it is compared with its source. */
  onRegistryImportVerify?: (imported: RegistryFile) => void;
  /** Runs after a migrating open set the JSON aside and before it publishes
      the SQLite descriptor. */
  afterRegistryJsonRetired?: () => void;
  mirrorCheckpointMs?: number;
  now?: () => number;
  scheduleMirrorCheckpoint?: (callback: () => void, delayMs: number) => { unref?(): unknown };
  afterMirrorWrite?: () => void;
}

export interface AgentRegistryStorageDiagnostics {
  backendMode: AgentRegistrySqliteMode;
  revision: number | null;
  mirrorRevision: number | null;
  transactionCount: number;
  writerRatePerSecond: number;
  writerWaitP95Ms: number | null;
  transactionP95Ms: number | null;
  mirrorCheckpointAtMs: number | null;
  mirrorAgeMs: number | null;
  mirrorDirty: boolean;
}

export class RegistryParityError extends Error {
  override name = "RegistryParityError";
}

/** A first-boot import read back rows that differ from the JSON it imported.
    The import rolled back: the store stays unmarked and the JSON untouched. */
export class RegistryImportVerificationError extends Error {
  override name = "RegistryImportVerificationError";
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Entity count and content digest of a registry snapshot, the evidence a
    first-boot import is checked against. */
function registryImportEvidence(file: RegistryFile): { entities: number; digest: string } {
  let entities = 0;
  for (const value of Object.values(file)) {
    if (value && typeof value === "object" && !Array.isArray(value)) entities += Object.keys(value).length;
  }
  return { entities, digest: crypto.createHash("sha256").update(canonicalJson(file)).digest("hex") };
}

function verifyRegistryImport(
  source: RegistryFile,
  imported: RegistryFile,
  inspect: ((imported: RegistryFile) => void) | undefined,
): void {
  const readBack = JSON.parse(JSON.stringify(imported)) as RegistryFile;
  inspect?.(readBack);
  const expected = registryImportEvidence(source);
  const actual = registryImportEvidence(readBack);
  if (expected.entities !== actual.entities || expected.digest !== actual.digest) {
    throw new RegistryImportVerificationError(
      `agent registry import read back ${actual.entities} entities (digest ${actual.digest.slice(0, 12)})`
      + ` where the JSON holds ${expected.entities} (digest ${expected.digest.slice(0, 12)}); the import was rolled back`,
    );
  }
}

const warnedDeprecatedModes = new Set<RegistryBackendMode>();

function warnDeprecatedMode(mode: RegistryBackendMode, source: RegistryBackendResolution["source"]): void {
  if (warnedDeprecatedModes.has(mode)) return;
  warnedDeprecatedModes.add(mode);
  console.warn(
    `agent registry backend mode "${mode}" (from the ${source}) is deprecated: the registry lives in SQLite only.`
    + ` Unset ${REGISTRY_BACKEND_ENV} to migrate this install to SQLite.`,
  );
}

function timestampLabel(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** `<name>.<label>`, or with a timestamp appended when that name is taken, so
    a kept copy is never overwritten. */
function unusedSibling(filename: string, label: string): string {
  const candidate = `${filename}.${label}`;
  return fs.existsSync(candidate) ? `${candidate}-${timestampLabel()}` : candidate;
}

function releaseLabel(filename: string): string {
  try {
    return hotStateWriterRevision(path.dirname(filename))?.slice(0, 12) ?? timestampLabel();
  } catch {
    return timestampLabel();
  }
}

function fsyncDirectory(directory: string): void {
  const descriptor = fs.openSync(directory, "r");
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

function isRegularFile(filename: string): boolean {
  try {
    return fs.lstatSync(filename).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Fixtures and child processes that construct a registry without a mode keep
    the historical JSON default; only the process-wide registry resolves the
    SQLite default (#1870). */
function unmanagedBackendMode(): AgentRegistrySqliteMode {
  return process.env[REGISTRY_BACKEND_ENV] === undefined ? "off" : registryBackendModeFromEnvironment();
}

/** Pure env read: lets health/capability probes answer without opening the
    registry. Unset is SQLite, the mode the process-wide registry opens. */
export function sqliteModeFromEnvironment(): AgentRegistrySqliteMode {
  return registryBackendModeFromEnvironment();
}

function sqliteMirrorRevision(filename: string): number | null {
  try {
    return sqliteRevisionFromParsed(JSON.parse(fs.readFileSync(filename, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Durable source for identity and handoff evidence. The lock directory is
    intentionally separate from in-memory promises, so a Viewer replacement
    cannot leave an imaginary owner behind. */
const TERMINATION_JOURNAL_ROTATE_BYTES = 4 * 1024 * 1024;

/** One line per captured or withdrawn termination tree, beside the registry
    it describes. A capture changes what the row's own host may write, so the
    moment it happens has to be readable after the fact. */
function journalStructuredTermination(registryFilename: string, record: Record<string, unknown>): void {
  try {
    const filename = path.join(path.dirname(registryFilename), "host-termination-journal.ndjson");
    try {
      if (fs.statSync(filename).size > TERMINATION_JOURNAL_ROTATE_BYTES) fs.renameSync(filename, `${filename}.1`);
    } catch { /* first write */ }
    fs.appendFileSync(filename, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    console.error("[host termination] journal could not be appended", error);
  }
}

/** A delivery write found the registry's write lock held by another writer
    past its asynchronous deadline, and wrote nothing. */
export const REGISTRY_WRITER_BUSY = "the delivery record's write lock is held by another writer";

// The process shares one registry across Next bundles, each with its own
// error constructor. Only a marked refusal guarantees the write never ran.
const WRITER_BUSY_BRAND = Symbol.for("delegatus.registry.writerBusy");

export function isRegistryWriterBusyError(error: unknown): error is RegistryWriterBusyError {
  return types.isNativeError(error)
    && Object.getOwnPropertyDescriptor(error, WRITER_BUSY_BRAND)?.value === true;
}

/** A registry write a delivery path waited for off the loop and was refused:
    nothing was written, so the durable state is what it was before the step,
    and the next pass resumes from it. */
export class RegistryWriterBusyError extends Error {
  constructor(readonly label: string, readonly holder?: string) {
    super(`${REGISTRY_WRITER_BUSY} (${label})${holder ? `; ${holder}` : ""}`);
    this.name = "RegistryWriterBusyError";
    Object.defineProperty(this, WRITER_BUSY_BRAND, { value: true });
  }
}

const UUID_SESSION_ENGINES = ["claude", "codex", "copilot", "antigravity"] as const;

interface UuidOwner { launch: boolean; conversationId: ViewerConversationId | null; artifactPath: string | null }

function uuidOwnerIn(file: RegistryFile, id: string): UuidOwner | null {
  const launch = Boolean(file.receipts[id]);
  const conversationId = launch ? null : file.conversations[`conversation_${id}`]?.id ?? null;
  const artifactPath = launch || conversationId ? null
    : UUID_SESSION_ENGINES.map(engine => file.entries[`${engine}:${id}`]?.artifactPath).find(Boolean) ?? null;
  return launch || conversationId || artifactPath ? { launch, conversationId, artifactPath } : null;
}

/** The rows a transcript path names, in collection order. */
interface PathRows {
  conversations(artifactPath: string): readonly RegistryConversation[];
  receipt(artifactPath: string): SpawnReceipt | undefined;
}

const storedPathRows = (file: RegistryFile): PathRows => ({
  conversations: artifactPath => registryConversationsForPath(file, artifactPath),
  receipt: artifactPath => registryRowsMatching(file, "receipts", "artifactPath", artifactPath)[0],
});

/** The same for a registry read whole from its JSON file, which has no index. */
function pathRows(file: RegistryFile): PathRows {
  if (registryHasLookupIndex(file)) return storedPathRows(file);
  const conversations = new Map<string, RegistryConversation[]>(), receipts = new Map<string, SpawnReceipt>();
  for (const row of Object.values(file.conversations)) {
    for (const named of new Set([...row.generations.map(generation => generation.path), ...row.continuityPaths])) {
      const rows = conversations.get(named);
      if (rows) rows.push(row); else conversations.set(named, [row]);
    }
  }
  for (const row of Object.values(file.receipts)) if (row.artifactPath && !receipts.has(row.artifactPath)) receipts.set(row.artifactPath, row);
  return { conversations: artifactPath => conversations.get(artifactPath) ?? [], receipt: artifactPath => receipts.get(artifactPath) };
}

function launchProfileAt(rows: PathRows, artifactPath: string, conversations = rows.conversations(artifactPath)): LaunchProfile | null {
  for (const conversation of conversations) {
    const generation = conversation.generations.find(item => item.path === artifactPath);
    if (generation) return generation.launchProfile;
    const current = conversation.continuityPaths.includes(artifactPath) ? conversation.generations.at(-1) : undefined;
    if (current) return current.launchProfile;
  }
  return rows.receipt(artifactPath)?.launchProfile ?? null;
}

/** What places a conversation: its recorded owner, then its launch. */
export interface ConversationPlacement { ownership: string | null; project: string | null; cwd: string | null }

function placementIn(file: RegistryFile, rows: PathRows, identity: string): ConversationPlacement | null {
  const byId = (id: string) => file.conversations[resolveConversationAlias(file, id as ViewerConversationId)];
  const placement = (conversation: RegistryConversation | undefined, profile: LaunchProfile | null | undefined): ConversationPlacement =>
    ({ ownership: conversation?.projectOwnership?.project ?? null, project: profile?.project ?? null, cwd: profile?.cwd ?? null });
  if (identity.startsWith("spawn:")) {
    const receipt = file.receipts[identity.slice(6)];
    return receipt ? placement(byId(receipt.conversationId), receipt.launchProfile) : null;
  }
  if (identity.startsWith("conversation_")) {
    const conversation = byId(identity);
    return conversation ? placement(conversation, conversation.generations.at(-1)?.launchProfile) : null;
  }
  const named = rows.conversations(identity);
  const profile = named[0]?.generations.at(-1)?.launchProfile ?? launchProfileAt(rows, identity, named);
  return named[0] || profile ? placement(named[0], profile) : null;
}

/** What {@link AgentRegistry.withPlacementView} keeps at most. */
const KEPT_PLACEMENTS = 50_000;
export type PlacementView = Pick<AgentRegistry, "conversationPlacement" | "uuidOwner">;

export class AgentRegistry {
  private readonly sqliteMode: AgentRegistrySqliteMode;
  private readonly writerDeadlineMs: number | undefined;
  private writerAdmissionTail: Promise<void> = Promise.resolve();
  private launchSetupCleanupAfter = "";
  private deferredSetupFailureAfter = "";
  private readonly mcpGrantPolicy: McpGrantPolicy | undefined;
  private readonly sqliteStore: SqliteAgentRegistryStore | null;
  private antigravityStuckCount: number | undefined;
  private lastDeliveryCompactionChangeId: number | null = null;
  private nextDeliveryCompactionAt: number | null = null;
  /** Synchronous writer admission lends its JSON claim to the mutation. */
  private admittedJsonWriter: RegistryLockClaim | null = null;
  private creditGuardRevision = 0;

  /** Local commits and host notifications invalidate the guard without reading storage. */
  accountCreditGuardRevision(): number { return this.creditGuardRevision; }
  invalidateAccountCreditGuard(): void { this.creditGuardRevision += 1; }
  private readonly beforeDualWriteMutationReplace: (() => void) | undefined;
  private readOnlyCache: { signature: string; snapshot: RegistryFile; termination: {
    versions: Map<string, string>; owners: Map<string, AgentRegistryEntry[]>; conversationsByPath: Map<string, Set<string>>;
  } } | null = null;
  private readonly mirrorCheckpointMs: number;
  private readonly now: () => number;
  private readonly scheduleMirrorCheckpoint: (callback: () => void, delayMs: number) => { unref?(): unknown };
  private readonly afterMirrorWrite: (() => void) | undefined;
  private readonly mirrorWriteHooks: AtomicWriteHooks;
  private mirrorRevisionCache: { signature: string; revision: number | null } | null = null;
  private mirrorCheckpointPending = false;
  private mirrorCheckpointFailures = 0;
  private lastMirrorAt: number | null = null;
  private lastMirroredRevision: number | null = null;
  private mirrorDirty = false;
  private readonly writerWaits: number[] = [];
  private readonly transactionDurations: number[] = [];
  private transactionCount = 0;
  private readonly transactionRateBuckets = new Map<number, number>();

  constructor(
    readonly filename = statePath("agent-registry.json"),
    private readonly ownerAlive: (owner: ProcessIdentity) => boolean = processIdentityMayOwn,
    private readonly lockTiming: RegistryLockTiming = SYSTEM_LOCK_TIMING,
    storage: AgentRegistryStorageOptions = {},
  ) {
    /* A registry a test run opens at the operator's own path — its JSON mirror
       included, which never passes through the state database — is refused. */
    assertNotOperatorStateUnderTest(path.dirname(path.resolve(filename)), "agent registry");
    /* Which store the PROCESS-WIDE registry opens is never guessed. A writer
       states its mode in the environment and publishes it; every other process
       — the MCP server above all, which Claude launches with an empty env —
       resolves that published identity, and an unprovable identity throws here
       rather than opening a stale JSON mirror behind the writer's back. That
       mirror read is what reported every MCP caller as unidentified.

       Identity resolution is a property of the shared registry, not of an
       AgentRegistry value: only `agentRegistry()` opts in. Fixtures and the
       SQLite child processes construct their own files directly and keep the
       historical env default, so a test directory that happens to hold a store
       is not mistaken for a deployment whose writer went silent. */
    const backend: RegistryBackendResolution = storage.sqliteMode !== undefined
      ? { mode: storage.sqliteMode, sqliteFilename: null, source: "explicit", pendingJsonImport: false }
      : storage.resolveBackendIdentity === true
        ? resolveRegistryBackend(filename)
        : { mode: unmanagedBackendMode(), sqliteFilename: null, source: "unmanaged", pendingJsonImport: false };
    if ((backend.source === "environment" || backend.source === "descriptor") && isDeprecatedRegistryBackendMode(backend.mode)) {
      warnDeprecatedMode(backend.mode, backend.source);
    }
    this.sqliteMode = backend.mode;
    const sqliteFilename = storage.sqliteFilename
      ?? backend.sqliteFilename
      ?? defaultRegistrySqliteFilename(filename);
    this.mcpGrantPolicy = storage.mcpGrantPolicy;
    this.writerDeadlineMs = storage.sqliteWriterDeadlineMs;
    this.mirrorCheckpointMs = Math.max(0, storage.mirrorCheckpointMs ?? 5_000);
    this.now = storage.now ?? Date.now;
    this.scheduleMirrorCheckpoint = storage.scheduleMirrorCheckpoint
      ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.afterMirrorWrite = storage.afterMirrorWrite;
    this.mirrorWriteHooks = {
      beforeRename: storage.beforeMirrorRename,
      afterRename: storage.afterMirrorRename,
    };
    this.beforeDualWriteMutationReplace = storage.beforeDualWriteMutationReplace;
    const probeReader = storage.resolveBackendIdentity === true && process.env[MCP_PROBE_READ_ONLY_ENV] === "1";
    const mayRunStartupMaintenance = !probeReader && mayRunStateStartupMutation(path.dirname(this.filename));
    const openStore = () => new SqliteAgentRegistryStore(sqliteFilename, {
      readOnly: probeReader,
      allowArchiveMigration: mayRunStartupMaintenance,
      deferColdKeyInitialization: storage.deferColdKeyInitialization,
      /* Lazy: an initialised store never reads the JSON (#1870). */
      initialSnapshot: () => readFile(filename, storage.mcpGrantPolicy),
      verifyImport: (source, imported) => verifyRegistryImport(source, imported, storage.onRegistryImportVerify),
      normalize: (value, mode) => normalizeRegistry(value, storage.mcpGrantPolicy, mode),
      mcpGrantPolicy: storage.mcpGrantPolicy,
      onCreditGuardChange: () => this.invalidateAccountCreditGuard(),
      onWriterWait: (duration) => {
        this.recordMetric(this.writerWaits, duration);
        storage.onSqliteWriterWait?.(duration);
      },
      onSnapshotLoad: storage.onSqliteSnapshotLoad,
      onRowPayloadRead: storage.onSqliteRowPayloadRead,
      onRowPayloadParse: storage.onSqliteRowPayloadParse,
      onRevisionQuery: storage.onSqliteRevisionQuery,
      /* The files projection worker reads the registry once per build and
         replays the journal between builds; retaining a parse of every hot
         row was the largest part of its resident memory. */
      retainRowParses: process.env.LLV_FILES_RESPONSE_WORKER !== "1" && process.env.LLV_FILE_SCANNER_WORKER !== "1",
    });
    if (probeReader && backend.pendingJsonImport) {
      throw new RegistryReadError("the registry is waiting for the serving Viewer to import it");
    }
    this.sqliteStore = this.sqliteMode === "off"
      ? null
      : backend.pendingJsonImport
        ? this.migrateJsonRegistry(sqliteFilename, openStore, storage.afterRegistryJsonRetired)
        : openStore();
    /* Every branch below includes a startup write: cleanup, compaction,
       dual-write synchronization, or retirement of a JSON mirror. A reader
       such as MCP stands down against the operator's state until the serving
       Viewer or runtime host takes the release fence. */
    if (this.sqliteMode === "off" && mayRunStartupMaintenance) {
      this.cleanupStaleTempFiles();
      this.compactAtStartup();
      this.migrateLegacyJsonAntigravityAccountIds();
    }
    if (this.sqliteMode === "dual-write" && mayRunStartupMaintenance) {
      this.cleanupStaleTempFiles();
      this.synchronizeDualWriteStartup(storage.beforeDualWriteStartupReplace);
      this.migrateLegacyJsonAntigravityAccountIds();
    }
    if (this.sqliteMode === "read") {
      const sqlite = this.sqliteStore!.snapshot();
      const mirrorRevision = sqliteMirrorRevision(this.filename);
      /* `read` is the parity burn-in, so a same-revision mismatch must stop
         rollout. */
      if (mirrorRevision === null || mirrorRevision === sqlite.revision) this.assertSqliteParity(sqlite);
      if (mirrorRevision !== null && mirrorRevision > sqlite.revision) {
        throw new RegistryParityError(
          `agent registry JSON revision ${mirrorRevision} is ahead of SQLite revision ${sqlite.revision}`,
        );
      }
      if (mayRunStartupMaintenance) {
        this.cleanupStaleTempFiles();
        this.mirrorSqliteSnapshot(sqlite);
      }
    }
    if (this.sqliteMode === "sqlite") {
      /* SQLite is the only store (#1870). A JSON file here is a mirror an
         older release wrote: it is kept renamed for one release, never read
         and never rewritten. */
      /* These are startup cleanups too. An MCP server may read the live
         registry, but it holds no release fence and must leave legacy files
         for the serving Viewer or runtime host to retire (#1905). */
      if (mayRunStartupMaintenance) {
        this.cleanupStaleTempFiles();
        this.retireJsonMirror();
        this.removeDeadWriteLockResidue();
      }
    }
    /* Only the writer that was TOLD its mode publishes it, or the process-wide
       registry that resolved the SQLite default. Test and child constructions
       pass `sqliteMode` explicitly and stay silent, so a fixture can never
       install an identity a reader would then trust. */
    if ((backend.source === "environment" || backend.source === "default") && mayRunStartupMaintenance) {
      publishRegistryBackendIdentity(filename, this.sqliteMode, sqliteFilename);
    }
  }

  private migrateLegacyJsonAntigravityAccountIds(): void {
    try {
      if (!fs.existsSync(this.filename)) return;
      const rawText = fs.readFileSync(this.filename, "utf8");
      if (!rawText.includes('"antigravity"')) return;
      const parsed = JSON.parse(rawText) as {
        antigravityAgentStates?: Record<string, unknown>;
        entries?: Record<string, {
          key?: { engine?: string };
          accountId?: unknown;
          antigravityProjection?: unknown;
          antigravityProjections?: unknown;
        }>;
        conversations?: Record<string, { engine?: string; generations?: Array<{ accountId?: unknown }> }>;
      };
      const needsEntryMigration = Object.values(parsed.entries ?? {}).some(
        (entry) => entry?.key?.engine === "antigravity" && typeof entry.accountId === "string" && entry.accountId.length > 0,
      );
      const needsConvMigration = Object.values(parsed.conversations ?? {}).some(
        (conv) => conv?.engine === "antigravity" && Array.isArray(conv.generations)
          && conv.generations.some((gen) => typeof gen?.accountId === "string" && gen.accountId.length > 0),
      );
      const needsTopLevelProjectionRestore = this.sqliteMode === "off"
        && (!parsed.antigravityAgentStates || Object.keys(parsed.antigravityAgentStates).length === 0)
        && Object.values(parsed.entries ?? {}).some(
          (entry) => entry?.antigravityProjection !== undefined || entry?.antigravityProjections !== undefined,
        );
      if (!needsEntryMigration && !needsConvMigration && !needsTopLevelProjectionRestore) return;
      this.mutate(() => {}, { deliveryOnly: true });
    } catch {
      /* Best-effort compatibility rewrite; normal reads/writes still normalize safely. */
    }
  }

  /**
   * First open of an install whose authority is still the JSON file (#1870).
   * Under the JSON's own write lock, which every JSON-mode writer takes:
   * set a stale SQLite trio aside, import the JSON in one verified
   * transaction, keep the JSON renamed, then publish the SQLite descriptor.
   * The descriptor flips last, so a crash at any step leaves the next open to
   * finish: an unflipped descriptor with the JSON gone and an imported store
   * is an import that committed and only needs publishing.
   */
  private migrateJsonRegistry(
    sqliteFilename: string,
    openStore: () => SqliteAgentRegistryStore,
    afterJsonRetired: (() => void) | undefined,
  ): SqliteAgentRegistryStore {
    /* Retiring the JSON registry is a state-mutating startup step: against the
       operator's own directory it belongs to the serving Viewer or the runtime
       host, never to a build, a test run or a script (#1905).

       The deliberate consequence: on an install whose agents.json is still
       authoritative, an MCP server, a launcher or a tool script that opens the
       registry first now throws where it used to migrate. That is the trade
       taken on purpose — importing the operator's authoritative registry from a
       process that holds no release fence is the incident's own shape — and it
       is reached only when there IS a JSON to retire: `resolveRegistryBackend`
       reports `pendingJsonImport` for a descriptor that still names the JSON or
       for a JSON on disk, so a fresh install initialises its empty store here
       as before. A Viewer boot clears it. */
    assertStateStartupMutation(path.dirname(this.filename), "agent registry import");
    const claim = this.acquireLock(`${this.filename}.write-lock`, captureProcessIdentity(process.pid));
    try {
      const published = publishedRegistryBackendMode(this.filename);
      /* A concurrent opener finished the migration while this one waited. */
      if (published === "sqlite" || published === "read") return openStore();
      const jsonPresent = isRegularFile(this.filename);
      /* An imported store beside an authoritative JSON is an earlier
         experiment (or an import this migration never finished publishing,
         which the JSON reproduces exactly). The documented rebaseline sets it
         aside; the JSON is the authority. */
      if (jsonPresent && sqliteRegistryStoreImported(sqliteFilename)) this.setAsideStaleStore(sqliteFilename);
      const store = openStore();
      try {
        if (jsonPresent) {
          const kept = unusedSibling(this.filename, `imported-${releaseLabel(this.filename)}`);
          fs.renameSync(this.filename, kept);
          fsyncDirectory(path.dirname(this.filename));
          console.info(`agent registry imported into ${path.basename(sqliteFilename)}; the JSON is kept as ${path.basename(kept)}`);
        }
        afterJsonRetired?.();
        publishRegistryBackendIdentity(this.filename, "sqlite", sqliteFilename);
      } catch (error) {
        store.close();
        throw error;
      }
      return store;
    } finally {
      this.releaseLock(claim);
    }
  }

  /** Releases the SQLite connection. The registry is unusable afterwards. */
  close(): void {
    this.sqliteStore?.close();
  }

  private setAsideStaleStore(sqliteFilename: string): void {
    const aside = unusedSibling(sqliteFilename, `stale-${timestampLabel()}`);
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.renameSync(`${sqliteFilename}${suffix}`, `${aside}${suffix}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    fsyncDirectory(path.dirname(sqliteFilename));
    console.warn(`agent registry: set the stale SQLite store aside as ${path.basename(aside)} before importing the JSON`);
  }

  /** Renames a leftover JSON mirror without reading it. */
  private retireJsonMirror(): void {
    if (!isRegularFile(this.filename)) return;
    try {
      fs.renameSync(this.filename, unusedSibling(this.filename, `imported-${releaseLabel(this.filename)}`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    fsyncDirectory(path.dirname(this.filename));
  }

  /** Staging directories and retired claims the JSON write lock left behind
      in the JSON era. Only a claim whose recorded owner is provably gone is
      removed; a retired link whose claim is gone is removed with it. */
  private removeDeadWriteLockResidue(): void {
    const directory = path.dirname(this.filename);
    const lock = `${path.basename(this.filename)}.write-lock`;
    const pendingPrefix = `${lock}.owner.pending-`;
    const retiredPrefix = `${lock}.retired-`;
    let names: string[];
    try {
      names = fs.readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const ownerGone = (claim: string): boolean => {
      let owner: Partial<ProcessIdentity>;
      try {
        owner = JSON.parse(fs.readFileSync(path.join(claim, "owner.json"), "utf8")) as Partial<ProcessIdentity>;
      } catch {
        return false;
      }
      if (!Number.isInteger(owner.pid) || owner.pid! <= 0) return false;
      return !this.ownerAlive({ pid: owner.pid!, startIdentity: owner.startIdentity ?? null });
    };
    for (const name of names) {
      if (!name.startsWith(pendingPrefix)) continue;
      const claim = path.join(directory, name);
      if (ownerGone(claim)) fs.rmSync(claim, { recursive: true, force: true });
    }
    for (const name of names) {
      if (!name.startsWith(retiredPrefix)) continue;
      const retired = path.join(directory, name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(retired);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        if (!fs.existsSync(retired) || ownerGone(retired)) fs.rmSync(retired, { force: true });
      } else if (stat.isDirectory() && ownerGone(retired)) {
        fs.rmSync(retired, { recursive: true, force: true });
      }
    }
  }

  private assertSqliteParity(
    snapshot: SqliteRegistrySnapshot = this.sqliteStore!.snapshot(),
    json: RegistryFile = readFile(this.filename, this.mcpGrantPolicy),
  ): void {
    if (!isDeepStrictEqual(snapshot.file, json)) {
      const fields = [...new Set([...Object.keys(snapshot.file), ...Object.keys(json)])]
        .filter((field) => !isDeepStrictEqual(
          snapshot.file[field as keyof RegistryFile],
          json[field as keyof RegistryFile],
        ));
      throw new RegistryParityError(`agent registry JSON and SQLite snapshots differ: ${fields.join(", ")}`);
    }
  }

  private mirrorSqliteSnapshot(initial: SqliteRegistrySnapshot): void {
    writeAtomic(this.filename, initial.file, initial.revision, this.mirrorWriteHooks);
    this.mirrorRevisionCache = {
      signature: registryFileSignature(this.filename),
      revision: initial.revision,
    };
    this.afterMirrorWrite?.();
    const latestRevision = this.sqliteStore!.revision();
    this.lastMirrorAt = this.now();
    this.lastMirroredRevision = initial.revision;
    this.mirrorDirty = latestRevision > initial.revision;
    if (this.mirrorDirty) this.scheduleRollbackMirror();
  }

  private recordMetric(target: number[], value: number): void {
    target.push(value);
    if (target.length > 512) target.splice(0, target.length - 512);
  }

  private percentile(target: readonly number[]): number | null {
    if (target.length === 0) return null;
    const sorted = [...target].sort((left, right) => left - right);
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
  }

  private currentMirrorRevision(): number | null {
    if (this.sqliteMode !== "read" && this.sqliteMode !== "dual-write") return null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = registryFileSignature(this.filename);
      if (this.mirrorRevisionCache?.signature === before) return this.mirrorRevisionCache.revision;
      const revision = sqliteMirrorRevision(this.filename);
      const after = registryFileSignature(this.filename);
      if (before !== after) continue;
      this.mirrorRevisionCache = { signature: after, revision };
      return revision;
    }
    return sqliteMirrorRevision(this.filename);
  }

  /** The journal position of the newest change to any of `collections`, or
      null when this registry keeps no journal (JSON mode). */
  latestChangeIn(collections: readonly import("./sqliteRegistryStore").RowCollection[]): number | null {
    try { return this.sqliteStore?.latestChangeIn(collections) ?? null; }
    catch { return null; }
  }

  /** The journal position of the newest change outside `ignored`, or null when
      this registry keeps no journal (JSON mode). */
  latestChangeOutside(ignored: readonly import("./sqliteRegistryStore").RowCollection[]): number | null {
    try { return this.sqliteStore?.latestChangeOutside(ignored) ?? null; }
    catch { return null; }
  }

  storageDiagnostics(): AgentRegistryStorageDiagnostics {
    const revision = this.sqliteStore?.revision() ?? null;
    const mirrorRevision = this.currentMirrorRevision();
    if (revision !== null && this.lastMirroredRevision !== null && revision > this.lastMirroredRevision) {
      this.mirrorDirty = true;
    }
    const currentSecond = Math.floor(this.now() / 1_000);
    for (const second of this.transactionRateBuckets.keys()) {
      if (second <= currentSecond - 60) this.transactionRateBuckets.delete(second);
    }
    const rollingTransactions = [...this.transactionRateBuckets.values()]
      .reduce((total, count) => total + count, 0);
    return {
      backendMode: this.sqliteMode,
      revision,
      mirrorRevision,
      transactionCount: this.transactionCount,
      writerRatePerSecond: rollingTransactions / 60,
      writerWaitP95Ms: this.percentile(this.writerWaits),
      transactionP95Ms: this.percentile(this.transactionDurations),
      mirrorCheckpointAtMs: this.lastMirrorAt,
      mirrorAgeMs: this.lastMirrorAt === null ? null : Math.max(0, this.now() - this.lastMirrorAt),
      mirrorDirty: this.mirrorDirty,
    };
  }

  checkpointRollbackMirror(): void {
    if (!this.sqliteStore || this.sqliteMode !== "read") return;
    const currentRevision = this.sqliteStore.revision();
    if (!this.mirrorDirty && this.lastMirroredRevision !== null && currentRevision <= this.lastMirroredRevision) return;
    this.mirrorSqliteSnapshot(this.sqliteStore.snapshot());
    this.mirrorCheckpointFailures = 0;
  }

  private scheduleRollbackMirror(delayMs = this.mirrorCheckpointMs): void {
    if (this.mirrorCheckpointPending) return;
    this.mirrorCheckpointPending = true;
    this.scheduleMirrorCheckpoint(() => {
      this.mirrorCheckpointPending = false;
      try { this.checkpointRollbackMirror(); }
      catch (error) {
        console.error("agent registry rollback checkpoint failed", error);
        this.mirrorCheckpointFailures += 1;
        const retryMs = Math.min(1_000 * (2 ** (this.mirrorCheckpointFailures - 1)), 30_000);
        this.scheduleRollbackMirror(retryMs);
      }
    }, delayMs).unref?.();
  }

  private scheduleRollbackMirrorForCadence(): void {
    const elapsedMs = this.lastMirrorAt === null ? this.mirrorCheckpointMs : Math.max(0, this.now() - this.lastMirrorAt);
    this.scheduleRollbackMirror(Math.max(0, this.mirrorCheckpointMs - elapsedMs));
  }

  private cleanupStaleTempFiles(): void {
    const directory = path.dirname(this.filename);
    const prefix = `${path.basename(this.filename)}.`;
    let entries: string[];
    try {
      entries = fs.readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.startsWith(prefix) || !entry.endsWith(".tmp")) continue;
      const owner = entry.slice(prefix.length, -4).split(".");
      const pid = Number(owner[0]);
      if (owner.length !== 2 || !Number.isInteger(pid) || pid <= 0
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner[1] ?? "")) continue;
      if (this.ownerAlive({ pid, startIdentity: null })) continue;
      try {
        fs.unlinkSync(path.join(directory, entry));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private compactAtStartup(): void {
    if (!fs.existsSync(this.filename)) return;
    const lock = `${this.filename}.write-lock`;
    const claim = this.acquireLock(lock, captureProcessIdentity(process.pid));
    try {
      this.compactAtStartupLocked();
    } finally {
      this.releaseLock(claim);
    }
  }

  private compactAtStartupLocked(sqliteRevision?: number): void {
    let original: string;
    try {
      original = fs.readFileSync(this.filename, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let file: RegistryFile;
    let sourceRevision: number | null;
    try {
      ({ file, sqliteRevision: sourceRevision } = readFileWithPayload(this.filename, this.mcpGrantPolicy));
    } catch (error) {
      if (error instanceof RegistryReadError) {
        console.error("agent registry startup compaction skipped:", error);
        return;
      }
      throw error;
    }
    // Opening a rollback mirror through the JSON reader must preserve parity.
    // An actual JSON mutation below establishes lineage when it takes ownership.
    if (this.sqliteMode === "off" && sourceRevision === null) file._jsonStoreId ??= crypto.randomUUID();
    compactDeliveryReservations(file, undefined, this.now());
    const revision = sqliteRevision ?? sourceRevision ?? undefined;
    if (serializeRegistry(file, revision) !== original) writeAtomic(this.filename, file, revision);
  }

  private synchronizeDualWriteStartup(beforeReplace: (() => void) | undefined): void {
    const lock = `${this.filename}.write-lock`;
    const claim = this.acquireLock(lock, captureProcessIdentity(process.pid));
    try {
      const sqlite = this.sqliteStore!.snapshot();
      if (!fs.existsSync(this.filename)) writeAtomic(this.filename, sqlite.file, sqlite.revision);
      const mirrorRevision = sqliteMirrorRevision(this.filename);
      if (mirrorRevision !== null && mirrorRevision !== sqlite.revision) {
        throw new RegistryParityError(
          `agent registry backend revisions differ: JSON ${mirrorRevision}, SQLite ${sqlite.revision}`,
        );
      }
      this.assertSqliteParity(sqlite);
      this.compactAtStartupLocked(sqlite.revision);
      const file = readFile(this.filename, this.mcpGrantPolicy);
      if (!(ANTIGRAVITY_JSON_STATES in file)) {
        const recovered = this.sqliteStore!.readAllAntigravityAgentStates();
        if (Object.keys(recovered).length > 0) {
          Object.defineProperty(file, ANTIGRAVITY_JSON_STATES, {
            configurable: true,
            enumerable: false,
            writable: true,
            value: recovered,
          });
        }
      }
      beforeReplace?.();
      const replacement = this.sqliteStore!.replace(file, sqlite.revision, { noWait: accountMutationHeld() });
      if (!replacement.replaced) {
        this.mirrorSqliteSnapshot(replacement);
        throw new RegistryParityError(
          `agent registry SQLite revision changed during dual-write startup: expected ${sqlite.revision}, current ${replacement.revision}`,
        );
      }
      writeAtomic(this.filename, replacement.file, replacement.revision);
      this.assertSqliteParity();
    } finally {
      this.releaseLock(claim);
    }
  }

  private sameLock(lock: string, expected: RegistryLockClaim["identity"]): boolean {
    try {
      const current = fs.statSync(lock);
      return current.dev === expected.dev && current.ino === expected.ino;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  private lockOwnerFile(lock: string): string {
    return fs.statSync(lock).isDirectory() ? path.join(lock, "owner.json") : lock;
  }

  private lockToken(lock: string): string | null {
    try {
      const owner = JSON.parse(fs.readFileSync(this.lockOwnerFile(lock), "utf8")) as { token?: unknown };
      return typeof owner.token === "string" ? owner.token : null;
    } catch {
      return null;
    }
  }

  private finishRetirement(source: string, retired: string): void {
    try {
      fs.renameSync(source, retired);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code === "EEXIST" || code === "ENOTEMPTY") {
        fs.rmSync(source, { recursive: true, force: true });
        return;
      }
      throw error;
    }
  }

  private restoreRecovery(lock: string, recovery: string): void {
    for (;;) {
      try {
        fs.renameSync(recovery, lock);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
        // eslint-disable-next-line no-restricted-syntax -- Legacy recovery-lock restoration shared by serving synchronous and asynchronous writers.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
  }

  private resolveInterruptedRelease(lock: string): void {
    const releasing = `${lock}.releasing`;
    if (!fs.existsSync(releasing)) return;
    let stat: fs.Stats;
    let owner: ProcessIdentity | null = null;
    try {
      stat = fs.statSync(releasing);
      owner = JSON.parse(fs.readFileSync(this.lockOwnerFile(releasing), "utf8")) as ProcessIdentity;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      return;
    }
    if (Number.isInteger(owner.pid) && owner.pid > 0 && this.ownerAlive(owner)) return;
    if ((!Number.isInteger(owner.pid) || owner.pid <= 0)
      && this.lockTiming.now() - stat.mtimeMs < REGISTRY_LOCK_PUBLICATION_GRACE_MS) return;
    fs.rmSync(releasing, { recursive: true, force: true });
  }

  private retireObservedLock(
    lock: string,
    observed: RegistryLockClaim["identity"] & { isDirectory: boolean },
    token: string | null,
    fingerprint: string,
  ): void {
    const recovery = `${lock}.recovering`;
    if (!observed.isDirectory) {
      try {
        fs.linkSync(lock, recovery);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EEXIST") return;
        throw error;
      }
      if (!this.sameLock(recovery, observed) || this.lockToken(recovery) !== token
        || !this.sameLock(lock, observed) || this.lockToken(lock) !== token) {
        fs.rmSync(recovery, { force: true });
        return;
      }
      fs.rmSync(lock, { force: true });
      this.finishRetirement(recovery, `${lock}.retired-${fingerprint}`);
      return;
    }
    try {
      fs.renameSync(lock, recovery);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EEXIST" || code === "ENOTEMPTY") return;
      throw error;
    }
    if (!this.sameLock(recovery, observed) || this.lockToken(recovery) !== token) {
      this.restoreRecovery(lock, recovery);
      return;
    }
    this.finishRetirement(recovery, `${lock}.retired-${fingerprint}`);
  }

  private resolveInterruptedRecovery(lock: string): void {
    const recovery = `${lock}.recovering`;
    if (!fs.existsSync(recovery)) return;
    if (fs.existsSync(lock)) {
      let publishedStat: fs.Stats;
      let publishedOwner: (ProcessIdentity & { token?: unknown }) | null = null;
      try {
        publishedStat = fs.statSync(lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      try {
        publishedOwner = JSON.parse(fs.readFileSync(this.lockOwnerFile(lock), "utf8")) as ProcessIdentity & { token?: unknown };
      } catch {
        return;
      }
      if (publishedOwner && Number.isInteger(publishedOwner.pid) && publishedOwner.pid > 0 && this.ownerAlive(publishedOwner)) return;
      const publishedToken = typeof publishedOwner?.token === "string" ? publishedOwner.token : null;
      const publishedFingerprint = publishedToken
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(publishedToken)
        ? publishedToken
        : `abandoned-${publishedStat.dev}-${publishedStat.ino}-${publishedStat.ctimeMs}`;
      if (this.sameLock(lock, { dev: publishedStat.dev, ino: publishedStat.ino })
        && this.lockToken(lock) === publishedToken) {
        this.finishRetirement(lock, `${lock}.retired-${publishedFingerprint}`);
      }
    }
    let stat: fs.Stats;
    let owner: (ProcessIdentity & { token?: unknown }) | null = null;
    try {
      stat = fs.statSync(recovery);
      owner = JSON.parse(fs.readFileSync(this.lockOwnerFile(recovery), "utf8")) as ProcessIdentity & { token?: unknown };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.finishRetirement(recovery, `${lock}.retired-interrupted-invalid`);
      return;
    }
    if (Number.isInteger(owner.pid) && owner.pid > 0 && this.ownerAlive(owner)) {
      if (fs.existsSync(lock)) return;
      this.restoreRecovery(lock, recovery);
      return;
    }
    const token = typeof owner.token === "string" ? owner.token : null;
    const fingerprint = token && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)
      ? token
      : `interrupted-${stat.dev}-${stat.ino}-${stat.ctimeMs}`;
    this.finishRetirement(recovery, `${lock}.retired-${fingerprint}`);
  }

  private recoverContendedLock(lock: string): void {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let previous: (ProcessIdentity & { token?: unknown }) | null = null;
    try {
      previous = JSON.parse(fs.readFileSync(this.lockOwnerFile(lock), "utf8")) as ProcessIdentity & { token?: unknown };
    } catch {
      // Directory claims may still await descriptor-bound owner publication.
    }
    if (previous && Number.isInteger(previous.pid) && previous.pid > 0) {
      if (!this.ownerAlive(previous)) {
        const fingerprint = typeof previous.token === "string"
          && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(previous.token)
          ? previous.token
          : `legacy-${stat.dev}-${stat.ino}-${stat.ctimeMs}`;
        this.retireObservedLock(lock, { dev: stat.dev, ino: stat.ino, isDirectory: stat.isDirectory() }, typeof previous.token === "string" ? previous.token : null, fingerprint);
      }
      return;
    }
    // An ownerless directory can belong to a paused legacy publisher. New
    // claims publish a fully populated staging directory atomically, so they
    // never require age-based recovery from this state.
  }

  private tryAcquireLock(lock: string, owner: ProcessIdentity): RegistryLockClaim | null {
    this.resolveInterruptedRelease(lock);
    if (fs.existsSync(`${lock}.releasing`)) return null;
    this.resolveInterruptedRecovery(lock);
    if (fs.existsSync(`${lock}.recovering`)) return null;
    const token = crypto.randomUUID();
    const staging = `${lock}.owner.pending-${token}`;
    let fd: number | null = null;
    let identity: RegistryLockClaim["identity"] | null = null;
    let ownerPublished = false;
    try {
      fs.mkdirSync(staging, 0o700);
      fd = fs.openSync(path.join(staging, "owner.json"), "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ ...owner, token, callSite: currentWaitCorrelation()?.label ?? "registry synchronous write", acquiredAt: Date.now() }), "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      const directoryFd = fs.openSync(staging, "r");
      try {
        fs.fsyncSync(directoryFd);
        const stat = fs.fstatSync(directoryFd);
        identity = { dev: stat.dev, ino: stat.ino };
      } finally {
        fs.closeSync(directoryFd);
      }
      try {
        fs.symlinkSync(path.basename(staging), lock, "dir");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw error;
        fs.rmSync(staging, { recursive: true, force: true });
        this.recoverContendedLock(lock);
        return null;
      }
      ownerPublished = true;
      const claim = { lock, token, identity, storage: staging };
      if (!this.sameLock(lock, claim.identity) || this.lockToken(lock) !== token) return null;
      if (fs.existsSync(`${lock}.recovering`) || fs.existsSync(`${lock}.releasing`)) {
        this.releaseLock(claim);
        return null;
      }
      return claim;
    } catch (error) {
      if (fd !== null) fs.closeSync(fd);
      if (identity) {
        if (ownerPublished) this.releaseLock({ lock, token, identity, storage: staging });
        else this.retireObservedLock(lock, { ...identity, isDirectory: true }, null, `failed-${token}`);
      }
      if (!ownerPublished) fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  private retireClaim(candidate: string, claim: RegistryLockClaim): boolean {
    const releasing = `${claim.lock}.releasing`;
    this.resolveInterruptedRelease(claim.lock);
    if (fs.existsSync(releasing)) return false;
    let candidateIsDirectory: boolean;
    try {
      candidateIsDirectory = fs.statSync(candidate).isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (candidateIsDirectory) {
      try {
        fs.renameSync(candidate, releasing);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EEXIST" || code === "ENOTEMPTY") return false;
        throw error;
      }
      if (!this.sameLock(releasing, claim.identity) || this.lockToken(releasing) !== claim.token) {
        this.restoreRecovery(candidate, releasing);
        return false;
      }
      fs.rmSync(releasing, { recursive: true, force: true });
      fs.rmSync(claim.storage, { recursive: true, force: true });
      return true;
    }
    try {
      fs.linkSync(candidate, releasing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return false;
      if (code === "EEXIST") return false;
      throw error;
    }
    if (!this.sameLock(releasing, claim.identity) || this.lockToken(releasing) !== claim.token) {
      fs.rmSync(releasing, { force: true });
      return false;
    }
    if (this.sameLock(candidate, claim.identity) && this.lockToken(candidate) === claim.token) {
      fs.rmSync(candidate, { force: true });
    }
    fs.rmSync(releasing, { force: true });
    fs.rmSync(claim.storage, { recursive: true, force: true });
    return true;
  }

  private releaseLock(claim: RegistryLockClaim): void {
    for (const candidate of [claim.lock, `${claim.lock}.recovering`, claim.lock]) {
      if (!this.sameLock(candidate, claim.identity) || this.lockToken(candidate) !== claim.token) continue;
      if (this.retireClaim(candidate, claim)) return;
    }
  }

  private lockBackoff(attempt: number, remaining: number): number {
    const backoff = Math.min(5 * (2 ** Math.floor(attempt / 20)), REGISTRY_LOCK_BACKOFF_MAX_MS);
    return Math.min(backoff, remaining);
  }

  private acquireLock(lock: string, owner: ProcessIdentity): RegistryLockClaim {
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    // Registry mutations stay queued while a verified writer remains live.
    // Dead and incomplete owners are recovered by tryAcquireLock().
    for (let attempt = 0; ; attempt += 1) {
      const claim = this.tryAcquireLock(lock, owner);
      if (claim) return claim;
      if (accountMutationHeld()) {
        // Reclaiming a dead owner's file returns no claim. Try the now-free
        // slot once more before refusing; neither probe waits.
        const recovered = this.tryAcquireLock(lock, owner);
        if (recovered) return recovered;
        throw new RegistryWriterBusyError("account commit");
      }
      // eslint-disable-next-line no-restricted-syntax -- Legacy synchronous registry writer admission; serving async writers use acquireLockAsync.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, this.lockBackoff(attempt, REGISTRY_LOCK_BACKOFF_MAX_MS));
    }
  }

  private async acquireLockAsync(lock: string, owner: ProcessIdentity, waitMs?: number): Promise<RegistryLockClaim> {
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    const deadline = waitMs === undefined ? Infinity : performance.now() + Math.max(0, waitMs);
    // Interactive callers stay queued while a verified owner remains live.
    // Dead and incomplete owners are recovered by tryAcquireLock().
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0 && performance.now() >= deadline) throw new Error("registry operation admission deadline exceeded");
      const claim = this.tryAcquireLock(lock, owner);
      if (claim) return claim;
      await this.lockTiming.wait(Math.min(this.lockBackoff(attempt, REGISTRY_LOCK_BACKOFF_MAX_MS), Math.max(0, deadline - performance.now())));
    }
  }

  private mutate<T>(fn: (file: RegistryFile) => T, options: {
    deliveryOnly?: boolean;
    deferPendingSupersedence?: boolean;
    skipColdKeyInitialization?: boolean;
    spawnMarkerRepair?: { key: string; launchId: string; backup: SpawnMarkerBackup };
  } = {}): T {
    noteWriterAdmitted();
    const startedAt = performance.now();
    const result = this.mutateStorage(fn, options);
    this.transactionCount += 1;
    this.recordMetric(this.transactionDurations, performance.now() - startedAt);
    const second = Math.floor(this.now() / 1_000);
    this.transactionRateBuckets.set(second, (this.transactionRateBuckets.get(second) ?? 0) + 1);
    for (const candidate of this.transactionRateBuckets.keys()) {
      if (candidate <= second - 60) this.transactionRateBuckets.delete(candidate);
    }
    return result;
  }

  private mutateStorage<T>(fn: (file: RegistryFile) => T, options: {
    deliveryOnly?: boolean;
    deferPendingSupersedence?: boolean;
    skipColdKeyInitialization?: boolean;
    spawnMarkerRepair?: { key: string; launchId: string; backup: SpawnMarkerBackup };
  }): T {
    /* Host-state mutations sweep staged supersedence edges (issue #383) after
       their own writes, so whichever transition marks a predecessor host dead —
       terminate, recovery, reconcile — retires its round in that same
       transaction, and an operator's discard within `fn` is final. */
    const maintenanceWorker = this.sqliteMode === "sqlite" && process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER === "1";
    const mutator = (file: RegistryFile): T => {
      const result = fn(file);
      // Delivery-only transitions cannot change the host eligibility used by
      // supersedence. Host mutations still settle every staged edge atomically.
      if (!options.deliveryOnly && !options.deferPendingSupersedence && !maintenanceWorker) commitPendingSupersedenceInFile(file);
      return result;
    };
    if (this.sqliteMode === "read" || this.sqliteMode === "sqlite") {
      const operationName = new Error().stack?.split("\n")[3]?.match(/at (\w+)/)?.[1] ?? "anonymous";
      const mutation = this.sqliteStore!.mutate(mutator, false, {
        operationName, noWait: accountMutationHeld(),
        skipColdKeyInitialization: options.skipColdKeyInitialization ?? maintenanceWorker,
        spawnMarkerRepair: options.spawnMarkerRepair,
      });
      if (this.sqliteMode === "read") {
        this.mirrorDirty = this.lastMirroredRevision === null || mutation.revision > this.lastMirroredRevision;
        if (this.mirrorDirty) this.scheduleRollbackMirrorForCadence();
      }
      return mutation.result;
    }
    const lock = `${this.filename}.write-lock`;
    const admitted = this.admittedJsonWriter;
    const claim = admitted ?? this.acquireLock(lock, captureProcessIdentity(process.pid));
    try {
      const sqlite = this.sqliteMode === "dual-write" ? this.sqliteStore!.snapshot() : null;
      const original = readFileWithPayload(this.filename, this.mcpGrantPolicy);
      if (sqlite) {
        const mirrorRevision = original.sqliteRevision;
        if (mirrorRevision !== null && mirrorRevision !== sqlite.revision) {
          throw new RegistryParityError(
            `agent registry backend revisions differ: JSON ${mirrorRevision}, SQLite ${sqlite.revision}`,
          );
        }
        // Validate the same locked JSON snapshot the mutation will consume.
        this.assertSqliteParity(sqlite, original.file);
      }
      const rollbackFile = sqlite && original.sqliteRevision !== sqlite.revision
        ? clone(original.file)
        : null;
      const file = original.file;
      if (!sqlite) file._jsonStoreId ??= crypto.randomUUID();
      const result = mutator(file);
      const currentPayload = serializeRegistry(file, sqlite?.revision);
      const changed = original.payload !== currentPayload;
      if (changed) {
        const payload = sqlite ? serializeRegistry(file, sqlite.revision + 1) : currentPayload;
        writeAtomicPayload(this.filename, payload);
        this.invalidateAccountCreditGuard();
      }
      if (sqlite && !changed) this.assertSqliteParity();
      if (sqlite && changed) {
        let replacement: SqliteRegistryReplacement;
        try {
          this.beforeDualWriteMutationReplace?.();
          replacement = this.sqliteStore!.replace(file, sqlite.revision, { noWait: accountMutationHeld() });
        } catch (error) {
          const durableSqlite = this.sqliteStore!.snapshot();
          if (durableSqlite.revision === sqlite.revision) {
            if (rollbackFile) writeAtomic(this.filename, rollbackFile, sqlite.revision);
            else writeAtomicPayload(this.filename, original.payload!);
          } else {
            this.mirrorSqliteSnapshot(durableSqlite);
          }
          throw error;
        }
        if (!replacement.replaced) {
          this.mirrorSqliteSnapshot(replacement);
          throw new RegistryParityError(
            `agent registry SQLite revision changed during dual-write mutation: expected ${sqlite.revision}, current ${replacement.revision}`,
          );
        }
        this.assertSqliteParity();
      }
      // Keep an observed owner's proof view warm without forcing a first
      // read of a JSON registry that no reader has requested yet.
      if (changed && this.readOnlyCache) this.readOnlySnapshot();
      return result;
    } finally {
      if (!admitted) this.releaseLock(claim);
    }
  }

  snapshot(): RegistryFile {
    return this.sqliteMode === "read" || this.sqliteMode === "sqlite"
      ? this.sqliteStore!.snapshot().file
      : readFile(this.filename, this.mcpGrantPolicy);
  }

  /**
   * Runs one registry mutation with the write lock waited for off the event
   * loop, for callers on the Viewer's delivery path. `operation` runs in the
   * synchronous step that acquired the lock and its mutation commits inside
   * that transaction, so the wait and the write cannot be separated by another
   * writer. `{ acquired: false }` means the lock stayed held past the deadline
   * and nothing ran; the refusal is logged with the operation it was for, and
   * the caller defers. `operation` stays synchronous; keyed reads before its
   * mutation share the admitted transaction. Stores without a SQLite writer run it at once.
   */
  private async whenWriterHeld<T>(
    correlation: { label: string; operationId?: string | null; waitDeadlineAt?: number },
    operation: () => T,
    correlate?: (value: T) => { label: string; operationId?: string | null } | null,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const startedAt = performance.now();
    return withViewerOperation("registry.write", () => this.withWriterAdmissionQueue(
      remaining => this.whenWriterAdmitted(correlation, operation, correlate, remaining),
      Math.min(this.writerDeadlineMs ?? 5_000, Math.max(0, (correlation.waitDeadlineAt ?? Infinity) - Date.now())),
      () => {
        recordBlockingWait({ site: "registry-lock-async", synchronous: false,
          durationMs: performance.now() - startedAt, correlation, subject: "agent-registry", refused: true });
        return { acquired: false };
      },
    ));
  }

  /** One FIFO covers every SQLite writer admission, including account mutations.
   * Its callback must acquire external leases only after its turn and release
   * them before any retry wait. */
  private async withWriterAdmissionQueue<T>(
    operation: (remainingMs: number) => Promise<T>,
    deadlineMs: number,
    expired: () => T,
  ): Promise<T> {
    if (accountMutationHeld() || (this.sqliteMode !== "read" && this.sqliteMode !== "sqlite")) {
      return operation(deadlineMs);
    }
    const queuedAt = performance.now();
    const deadlineAt = queuedAt + deadlineMs;
    const previous = this.writerAdmissionTail;
    let release!: () => void;
    this.writerAdmissionTail = new Promise<void>((resolve) => { release = resolve; });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const hasTurn = await Promise.race([
      previous.then(() => true),
      new Promise<false>(resolve => {
        timeout = setTimeout(() => resolve(false), Math.max(0, deadlineAt - performance.now()));
        timeout.unref?.();
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    if (!hasTurn) {
      // Keep this expired ticket in FIFO order until its predecessor finishes;
      // later writers must not pass the writer whose turn they followed.
      void previous.then(release);
      return expired();
    }
    try {
      const remainingMs = deadlineAt - performance.now();
      if (remainingMs <= 0) return expired();
      return await operation(remainingMs);
    } finally {
      release();
    }
  }

  private async whenWriterAdmitted<T>(
    correlation: { label: string; operationId?: string | null },
    operation: () => T,
    correlate?: (value: T) => { label: string; operationId?: string | null } | null,
    deadlineMs?: number,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    if (accountMutationHeld()) return this.deliveryWriteNow(correlation, operation);
    if (this.sqliteMode !== "read" && this.sqliteMode !== "sqlite") {
      return { acquired: true, value: withWaitCorrelation(correlation, operation) };
    }
    const waitStartedAt = performance.now();
    const written = await withWaitCorrelation(correlation, () => this.sqliteStore!.withWriter(operation, {
      ...(correlate ? { correlate } : {}),
      deadlineMs: deadlineMs ?? this.writerDeadlineMs,
    }));
    if (!written.acquired) {
      console.warn(`[registry] ${correlation.label}${correlation.operationId ? ` for ${correlation.operationId}` : ""} `
        + `found the write lock held for ${Math.round(performance.now() - waitStartedAt)}ms and wrote nothing`);
    }
    return written;
  }

  /**
   * One registry write on a delivery path, with the write lock waited for off
   * the event loop and correlated with the operation it is made for
   * (docs/design/delivery-progress-and-drain.md, rule c). `write` makes exactly
   * one registry mutation; its keyed reads share the admitted transaction. `{ acquired: false }`
   * means nothing was written; each caller states what a refusal leaves.
   */
  async deliveryWrite<T>(
    correlation: { label: string; operationId?: string | null },
    write: () => T,
    correlate?: (value: T) => { label: string; operationId?: string | null } | null,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    return this.whenWriterHeld(correlation, write, correlate);
  }

  /** {@link deliveryWrite} for a coordinator step: the value, or
      {@link RegistryWriterBusyError} when the lock stayed held. */
  async deliveryWriteOrBusy<T>(correlation: { label: string; operationId?: string | null; waitDeadlineAt?: number }, write: () => T): Promise<T> {
    const written = await this.whenWriterHeld(correlation, write);
    if (!written.acquired) throw new RegistryWriterBusyError(correlation.label, this.writerHolderDetail());
    return written.value;
  }

  /** A synchronous multi-mutation callback keeps the admitted SQLite writer
   * through every member. Successful members retain their ordinary failure
   * semantics if a later member throws; the callback is never retried. */
  async deliveryWriteBatchOrBusy<T>(correlation: { label: string; operationId?: string | null }, write: () => T): Promise<T> {
    return this.deliveryWriteOrBusy(correlation, () => this.withMutationBatch(write));
  }

  private withMutationBatch<T>(write: () => T): T {
    return this.sqliteMode === "read" || this.sqliteMode === "sqlite"
      ? this.sqliteStore!.withMutationBatch(write) : write();
  }

  /** Whether a writer on this SQLite path also fences delivery mutations. */
  deliveryWriterSharesDatabase(databaseFilename: string): boolean {
    if (this.sqliteMode !== "read" && this.sqliteMode !== "sqlite") return false;
    try {
      // SQLite WAL paths follow symlinks. Compare canonical paths so a
      // hard link with separate WAL and shared-memory files cannot match.
      return fs.realpathSync(this.sqliteStore!.filename) === fs.realpathSync(databaseFilename);
    } catch {
      return false;
    }
  }

  /**
   * {@link deliveryWrite} for a caller that may not wait at all, because it
   * runs inside another synchronous lock (account retirement holds the
   * accounts registry file lock, whose waiters spin): one non-blocking request
   * for the lock, and a refusal recorded with its label.
   */
  deliveryWriteNow<T>(
    correlation: { label: string; operationId?: string | null },
    write: () => T,
    options: { recordRefusal?: boolean } = {},
  ): { acquired: true; value: T } | { acquired: false } {
    if (this.sqliteMode !== "read" && this.sqliteMode !== "sqlite") {
      if (this.admittedJsonWriter) return { acquired: true, value: withWaitCorrelation(correlation, write) };
      const lock = `${this.filename}.write-lock`;
      fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
      const claim = withWaitCorrelation(correlation, () => this.tryAcquireLock(lock, captureProcessIdentity(process.pid)));
      if (!claim) {
        if (options.recordRefusal !== false) recordBlockingWait({ site: "registry-lock-async", synchronous: false,
          durationMs: 0, correlation, subject: "agent-registry", refused: true });
        return { acquired: false };
      }
      this.admittedJsonWriter = claim;
      try { return { acquired: true, value: withWaitCorrelation(correlation, write) }; }
      finally { this.admittedJsonWriter = null; this.releaseLock(claim); }
    }
    return withWaitCorrelation(correlation, () => this.sqliteStore!.tryWriter(write, options));
  }

  /** Shared process-local snapshot for projections that never mutate registry
      objects. Atomic writers change the inode/signature, including writers in
      the runtime-host process, so the next reader reparses immediately. The
      JSON view is a copy nobody else holds, frozen all the way down before a
      reader sees it, as the SQLite store's view is. */
  readOnlySnapshot(): RegistryFile {
    if (this.sqliteMode === "read" || this.sqliteMode === "sqlite") return this.sqliteStore!.readOnlySnapshot().file;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = registryFileSignature(this.filename);
      if (this.readOnlyCache?.signature === before) return this.readOnlyCache.snapshot;
      const snapshot = deepFreeze(readFile(this.filename, this.mcpGrantPolicy));
      const after = registryFileSignature(this.filename);
      if (before !== after) continue;
      this.readOnlyCache = { signature: after, snapshot, termination: this.jsonTerminationIndex(snapshot) };
      return snapshot;
    }
    return deepFreeze(readFile(this.filename, this.mcpGrantPolicy));
  }

  /** The legacy backend imports whole JSON files. Build its derived tokens
      once with that immutable view, owned and evicted by the same cache. */
  private jsonTerminationIndex(file: RegistryFile) {
    const byPath = new Map<string, AgentRegistryEntry[]>();
    for (const entry of Object.values(file.entries)) if (entry.artifactPath) {
      const entries = byPath.get(entry.artifactPath) ?? [];
      entries.push(entry);
      byPath.set(entry.artifactPath, entries);
    }
    const versions = new Map<string, string>();
    const owners = new Map<string, AgentRegistryEntry[]>();
    const conversationsByPath = new Map<string, Set<string>>();
    for (const conversation of Object.values(file.conversations)) {
      const hash = crypto.createHash("sha256").update(JSON.stringify(conversation));
      const generationKeys = new Set(conversation.generations.map(generation => `${conversation.engine}:${generation.id}`));
      for (const key of generationKeys) hash.update(JSON.stringify(file.entries[key] ?? null));
      const entries = new Set<AgentRegistryEntry>();
      for (const pathname of [...conversation.generations.map(generation => generation.path), ...conversation.continuityPaths]) {
        for (const entry of byPath.get(pathname) ?? []) entries.add(entry);
      }
      for (const entry of entries) hash.update(JSON.stringify(entry));
      owners.set(conversation.id, [...entries].filter(entry => !generationKeys.has(`${entry.key.engine}:${entry.key.sessionId}`)));
      versions.set(conversation.id, hash.digest("hex"));
      for (const pathname of [...conversation.generations.map(generation => generation.path), ...conversation.continuityPaths]) {
        const ids = conversationsByPath.get(pathname) ?? new Set<string>();
        ids.add(conversation.id);
        conversationsByPath.set(pathname, ids);
      }
    }
    return { versions, owners, conversationsByPath };
  }

  /** `within` lets SQLite skip the rows that work elsewhere; the JSON file
      answers with every row. */
  worktreeProtectionSnapshot(within?: readonly string[]): WorktreeProtection {
    return this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
      ? this.sqliteStore.worktreeProtectionSnapshot(within) : worktreeProtection(this.readOnlySnapshot());
  }

  /** Changes with every SQLite commit, from any process; null when the registry
      answers from its JSON file and a snapshot has to be read again. */
  worktreeProtectionStamp(): string | null {
    return this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
      ? this.sqliteStore.worktreeProtectionStamp() : null;
  }

  /** Prepare the recovery lookups through asynchronous writer admission. */
  async prepareRecoveryIndexes(signal?: AbortSignal): Promise<void> {
    await this.sqliteStore?.prepareRecoveryIndexes(signal);
  }

  /** Production boot and the candidate gate share the cooperative first view. */
  async prepareReadOnlySnapshot(signal?: AbortSignal, options: RegistrySnapshotPreparationOptions = {}): Promise<RegistryFile> {
    signal?.throwIfAborted();
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) {
      return (await this.sqliteStore.prepareReadOnlySnapshot(signal, options)).file;
    }
    return this.readOnlySnapshot();
  }

  private readKeyed<T>(reader: (file: RegistryFile) => T, options: { skipColdKeyInitialization?: boolean } = {}): T {
    return measureRegistryRead("registry.keyed", () => this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
      ? this.sqliteStore.read(reader, {
        skipColdKeyInitialization: options.skipColdKeyInitialization ?? process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER === "1",
      }) : reader(this.readOnlySnapshot()), true);
  }

  /** The one-shot scanner only needs paths, project attribution and parentage.
   * Project these synchronously inside a read transaction. No lazy row or
   * lookup may escape. In-process scans keep sharing the Viewer's snapshot. */
  readForFileScan<T>(project: (file: RegistryFile) => T): T {
    return process.env.LLV_FILE_SCANNER_WORKER === "1"
      ? this.readKeyed(project, { skipColdKeyInitialization: true })
      : project(this.readOnlySnapshot());
  }

  retireLifecycleDeliveries(cursor: { identity: string; seq: number }): void {
    this.sqliteStore?.retireLifecycleDeliveries(cursor);
  }

  /** Stream only changed deliveries out of the pinned registry read. A
   * disappeared hold still needs the indexed owner lookup below. */
  lifecycleDeliveryChanges(previous: { identity: string; seq: number } | undefined, journaled: JournaledDeliveries,
    visit: (value: LifecycleDelivery, indexed: boolean) => void) {
    return this.readKeyed(file => {
      const changes = this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
        ? this.sqliteStore.lifecycleDeliveryChanges(previous) : null;
      // Emit displaced headers in sequence. Only open holds need a record
      // of which outcome the index supplied before we consult their owners.
      const open = new Map<string, LifecycleDelivery["state"] | null>(journaled.open.map(({ id }) => [id, null]));
      const indexed = (delivery: LifecycleDelivery) => {
        if (open.has(delivery.id) && (delivery.state === "failed" || delivery.state === "delivered")) {
          if (open.get(delivery.id) === delivery.state) return;
          open.set(delivery.id, delivery.state);
        }
        visit(delivery, true);
      };
      if (changes) {
        for (const { value_json } of changes.displaced) indexed(normalizeHeldDelivery(JSON.parse(value_json)));
        for (const { value_json } of changes.rows) indexed(normalizeHeldDelivery(JSON.parse(value_json)));
      } else {
        for (const value of Object.values(file.heldDeliveries)) visit(value, false);
      }
      for (const { id, conversationId } of journaled.open) {
        if (open.get(id) === "delivered") continue;
        const current = file.heldDeliveries[id];
        if (current) {
          // A pre-index failure requeued on upgrade is already marked seen.
          // A later failure can therefore close a hold without moving seq.
          if (changes && (current.state === "failed" || current.state === "delivered")) indexed(current);
          continue;
        }
        /* The operation owner keeps the outcome of a compacted row. The bounded
           selection seeks the deliveryId index of the current rows, archived
           ones included; the archive itself has none. Its limit is all the
           settled owners a recipient retains, so no retry is cut off. */
        const owners = registryKeysMatchingBounded(file, "deliveryOperationOwners", [
          { field: "deliveryId", value: id }, { field: "custodyState", value: "terminal" },
        ], DELIVERY_OPERATION_OWNER_TERMINAL_LIMIT).map(key => file.deliveryOperationOwners[key]!);
        const owner = owners.find(item => item.terminalState === "delivered") ?? owners[0];
        if (open.get(id) === "failed" && owner?.terminalState !== "delivered") continue;
        const at = owner?.settledAt ?? now();
        visit({
          id, conversationId: (owner?.conversationId ?? conversationId) as ViewerConversationId,
          state: owner?.terminalState ?? "failed", createdAt: at, assignedAt: null, deliveredAt: null, ...(owner ? {} : { lost: true }),
        }, true);
      }
      return changes?.cursor;
    }, { skipColdKeyInitialization: true });
  }

  /** Ordered controller discovery, with predicates applied before payloads are
      decoded. Terminal delivery history stays available for keyed receipts. */
  migrationWorkPage<C extends "heldDeliveries" | "conversations" | "pendingSuccessorCleanups" | "migrationIntents">(
    collection: C, after = "", limit = 16, repairs = false,
  ): Array<[string, RegistryFile[C][string]]> {
    return this.readKeyed(file => {
      const filter = collection === "heldDeliveries" ? { field: "state" as const, value: ["held", "assigned", "delivery-uncertain"] }
        : collection === "conversations" ? { field: "migration.phase" as const,
          value: repairs ? ["committed"] : ["requested", "waiting-turn", "preparing", "successor-starting", "verifying"] }
        : collection === "migrationIntents" ? { field: "state" as const, value: "draining" } : undefined;
      const rows = file[collection] as Record<string, RegistryFile[C][string]>;
      return registryCollectionPage(file, collection as RowCollection, after, limit, filter)
        .map((key): [string, RegistryFile[C][string]] => [key, clone(rows[key]!)]);
    }, { skipColdKeyInitialization: true });
  }

  conversationMigrationPhase(id: ViewerConversationId): string | null {
    return withViewerOperation("registry.read", () => this.sqliteStore && (this.sqliteMode === "sqlite" || this.sqliteMode === "read")
      ? this.sqliteStore.conversationMigrationPhase(id) : this.readOnlySnapshot().conversations[id]?.migration?.phase ?? null);
  }

  /** Re-read under the writer after admission: a stop or a newly enrolled
      conversation must not be completed from an earlier controller page. */
  completeSettledMigrationIntent(id: string, cooldownUntil: string): void {
    this.mutate(file => {
      const intent = file.migrationIntents[id];
      if (!intent || intent.state !== "draining") return;
      const owned = [{ field: "migration.intentId" as const, value: id }];
      // Unknown predecessor/future phases remain unresolved, like live work.
      if (registryKeysMatchingBounded(file, "conversations", [...owned,
        { field: "migration.custodyState", value: "pending" }], 1).length) return;
      if (intent.scope !== "conversation") {
        const failed = registryKeysMatchingBounded(file, "conversations", [...owned, { field: "migration.phase", value: "failed-recoverable" }], 1).length > 0;
        const policy = file.autoBalance[intent.engine];
        const evidence = intent.evidence;
        policy.cooldownUntil = cooldownUntil;
        policy.lastOutcome = { at: now(), kind: failed ? "failed" : "switched",
          fromId: evidence?.sourceId ?? null, fromPercent: evidence?.sourcePercent ?? null,
          toId: evidence?.targetId ?? null, toPercent: evidence?.targetPercent ?? null,
          window: evidence?.sourceWindow ?? null, detail: failed ? "one or more sessions need operator recovery" : null };
        policy.lastTrigger = evidence;
        if (evidence) policy.departed[evidence.sourceId] = now();
        policy.revision += 1;
      }
      intent.state = "complete";
      intent.updatedAt = now();
    }, { deliveryOnly: true });
  }

  /** Retention evidence for one pending runtime effect. SQLite selectors run
      in one keyed read transaction without materializing unrelated history. */
  conversationRetentionSnapshot(conversationId: string): Pick<RegistryFile, "conversations" | "entries" | "receipts" | "conversationAliases"> {
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) {
      return measureRegistryRead("registry.keyed", () => this.sqliteStore!.conversationRetentionSnapshot(conversationId));
    }
    return this.readKeyed(file => {
      const result: Pick<RegistryFile, "conversations" | "entries" | "receipts" | "conversationAliases"> = {
        conversations: {}, entries: {}, receipts: {}, conversationAliases: {},
      };
      const seen = new Set<string>();
      let canonical = conversationId as ViewerConversationId;
      while (file.conversationAliases[canonical]) {
        if (seen.has(canonical)) return result; // The retention reducer keeps cycles current.
        seen.add(canonical);
        const next = file.conversationAliases[canonical]!;
        result.conversationAliases[canonical] = next;
        canonical = next;
      }
      // An alias may also have its own conversation row. The full reducer
      // retains that state when its canonical destination has no evidence.
      for (const id of new Set([conversationId, canonical])) {
        const conversation = file.conversations[id];
        if (!conversation) continue;
        result.conversations[id] = clone(conversation);
        const generation = conversation.generations.at(-1);
        if (generation) {
          const key = sessionKeyId({ engine: conversation.engine, sessionId: generation.id });
          if (file.entries[key]) result.entries[key] = clone(file.entries[key]!);
        }
      }
      // Walk the reverse alias index once, including receipt-only aliases.
      const identities = new Set<ViewerConversationId>([canonical]);
      const pending = [canonical];
      while (pending.length) {
        const target = pending.pop()!;
        for (const alias of registryKeysMatching(file, "conversationAliases", "alias", target) as ViewerConversationId[]) {
          if (identities.has(alias)) continue;
          identities.add(alias);
          result.conversationAliases[alias] = target;
          pending.push(alias);
        }
      }
      for (const receipt of registryRowsMatching(file, "receipts", "conversationId", [...identities])) {
        result.receipts[receipt.launchId] = clone(receipt);
      }
      return result;
    });
  }

  /** A detached delivery view for one conversation, including historical aliases. */
  conversationDeliverySnapshot(target: { conversationId?: string | null; path?: string }): RegistryFile {
    return this.scopedConversationSnapshot(target, "delivery");
  }

  /** Curator authority needs one identity and its receipts, role and project.
      Keyed reads preserve alias resolution without hydrating retained history. */
  curatorConversationSnapshot(conversationId: string): RegistryFile {
    return this.readKeyed(file => curatorRows(file, [conversationId]));
  }

  /** Detached facts from one registry generation for a synchronous admission check. */
  curatorAdmissionFacts(seatId: ViewerConversationId, clientAttemptId?: string, callerId?: string) {
    return this.readKeyed(file => {
      const seat = file.conversations[resolveConversationAlias(file, seatId)];
      const receipt = clientAttemptId ? registryRowsMatching(file, "receipts", "clientAttemptId", clientAttemptId)[0] : undefined;
      const ids = callerId ? [callerId] : [];
      if (receipt) ids.push(receipt.conversationId);
      return { seat: seat ? { supersededBy: Boolean(seat.supersededBy) } : null, receipt: receipt ? clone(receipt) : null,
        snapshot: curatorRows(file, ids) };
    });
  }

  /** Activity attribution needs one conversation's custody, role and launch
      receipts. It must not hydrate unrelated retained history. */
  activityConversationSnapshot(artifactPath: string): RegistryFile {
    return this.scopedConversationSnapshot({ path: artifactPath }, "attribution");
  }

  /** The inventory sidecar can write pages without maintaining a JSON mirror
      only when the authoritative store is SQLite. */
  usesPagedInventory(): boolean {
    return this.sqliteMode === "sqlite";
  }

  /** One path's inventory facts from the same read transaction. In particular,
      an unknown path can still have a receipt and a registered host. */
  inventoryPathFacts(engine: MigrationEngine, artifactPath: string, parentPath: string | null) {
    const store = this.sqliteStore;
    if (!store || !this.usesPagedInventory()) throw new Error("paged inventory requires the SQLite registry");
    return this.readKeyed(file => {
      const owner = store.inventoryPathOwner(artifactPath);
      const conversation = owner ? file.conversations[owner] ?? null : null;
      const generation = conversation?.generations.at(-1);
      const entry = generation?.path === artifactPath ? file.entries[`${engine}:${generation.id}`] : undefined;
      const parent = parentPath ? store.inventoryPathOwner(parentPath) : undefined;
      const profile = conversation?.generations.find(row => row.path === artifactPath)?.launchProfile
        ?? (conversation?.continuityPaths.includes(artifactPath) ? generation?.launchProfile : undefined);
      const receipt = profile ? undefined : registryKeysMatchingBounded(file, "receipts", [
        { field: "artifactPath", value: artifactPath },
      ], 1)[0];
      return {
        conversation,
        accountId: store.inventoryPathAccountId(artifactPath, engine),
        parentId: parent ? file.conversations[parent]?.id ?? null : null,
        profile: profile ?? (receipt ? file.receipts[receipt]?.launchProfile : undefined),
        hosted: store.inventoryHasActiveHost(artifactPath),
        pendingArtifactReceipt: store.inventoryPendingArtifactReceipts(artifactPath, engine, 1)[0] ?? null,
        terminalHost: entry?.artifactPath === artifactPath
          && (entry.status === "dead" || entry.status === "unhosted")
          && entry.host === null && (entry.structuredHost?.process ?? null) === null
          && entry.claimOwner === null && entry.pendingAction === null,
        lastDeliveredAt: conversation ? store.inventoryLastDeliveredAt(conversation.id) : null,
      };
    }, { skipColdKeyInitialization: true });
  }

  /** Liveness needs every generation and artifact-path owner for one
      conversation, plus its aliases and launch receipts. Keep that read keyed
      so a targeted poll does not hydrate unrelated host rows from retained
      registry history. */
  livenessConversationSnapshot(conversationId: string): RegistryFile {
    return this.scopedConversationSnapshot({ conversationId }, "custody");
  }

  /** The targeted agent activity observation reads host and receipt evidence
      and one witness for its undelivered-message guard. Recovery callers use
      the complete custody view above. */
  targetedActivitySnapshot(conversationId: string): Pick<RegistryFile, "entries" | "conversations" | "conversationAliases" | "receipts" | "heldDeliveries"> {
    return this.scopedConversationSnapshot({ conversationId }, "targeted-activity");
  }

  /** Accepted launch evidence for a target whose transcript is still unavailable. */
  latestAcceptedSpawnReceipt(conversationId: string): SpawnReceipt | null {
    return this.readKeyed(file => {
      const latest = registryReceiptsForConversation(file, conversationId)
        .filter(row => !row.rejection)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.launchId.localeCompare(a.launchId))[0];
      return latest ? clone(latest) : null;
    }, { skipColdKeyInitialization: true });
  }

  /** Read bounded termination evidence. The cursor visits retained generations,
      then extra owners on any conversation path, without cloning full history. */
  livenessConversationIdentity(target: { conversationId?: string | null; path?: string | null }): {
    id: string; version: string; aliases: [string, string][];
  } | null {
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) return this.sqliteStore.terminationIdentity(target);
    const file = this.readOnlyCache?.signature === registryFileSignature(this.filename) ? this.readOnlyCache.snapshot : null;
    if (!file) return null;
    const aliases: [string, string][] = [];
    let selected = target.conversationId;
    if (!selected && target.path) {
      const matches = this.readOnlyCache!.termination.conversationsByPath.get(target.path);
      if (matches?.size !== 1) return null;
      selected = matches.values().next().value;
    }
    if (!selected) return null;
    let id: string = selected;
    const seen = new Set<string>();
    while (file.conversationAliases[id]) {
      if (seen.has(id) || seen.size >= 64) return null;
      seen.add(id);
      const next: string = file.conversationAliases[id]!;
      aliases.push([id, next]);
      id = next;
    }
    const conversation = file.conversations[id];
    if (!conversation) return null;
    const version = this.readOnlyCache?.snapshot === file ? this.readOnlyCache.termination.versions.get(id) : undefined;
    return version ? { id, version, aliases } : null;
  }

  livenessConversationPathMatches(id: string, pathname: string): boolean {
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) return this.sqliteStore.terminationPathMatches(id, pathname);
    const file = this.readOnlyCache?.signature === registryFileSignature(this.filename) ? this.readOnlyCache.snapshot : null;
    return Boolean(file && this.readOnlyCache?.termination.conversationsByPath.get(pathname)?.has(id));
  }

  livenessConversationPage(conversationId: string, offset: number, limit: number) {
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) return this.sqliteStore.terminationPage(conversationId, offset, limit);
    const file = this.readOnlyCache?.signature === registryFileSignature(this.filename) ? this.readOnlyCache.snapshot : null;
    if (!file) throw new Error("termination JSON view is not prepared");
    const result = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
    const id = resolveConversationAlias(file, conversationId as ViewerConversationId);
    const conversation = file.conversations[id];
    if (!conversation) return { snapshot: result, offset, totalGenerations: 0, currentEvidence: null, nextOffset: offset, complete: false };
    const totalGenerations = conversation.generations.length;
    const generations = conversation.generations.slice(offset, offset + limit);
    // These records are read-only evidence. Keep unrelated retained arrays
    // by reference and copy only the requested generation window.
    result.conversations[id] = { ...conversation, generations };
    result.conversationRevision[conversation.engine] = file.conversationRevision[conversation.engine];
    for (const candidate of generations) {
      const key = `${conversation.engine}:${candidate.id}`;
      if (file.entries[key]) result.entries[key] = file.entries[key]!;
    }
    const generationEnd = Math.min(totalGenerations, offset + generations.length);
    let nextOffset = generationEnd, complete = false;
    if (generationEnd === totalGenerations) {
      const owners = this.readOnlyCache!.termination.owners.get(id) ?? [];
      const start = Math.max(0, offset - totalGenerations);
      const selected = owners.slice(start, start + limit - generations.length);
      for (const entry of selected) result.entries[`${entry.key.engine}:${entry.key.sessionId}`] = entry;
      nextOffset = totalGenerations + start + selected.length;
      complete = start + selected.length === owners.length;
    }
    const currentEvidence = this.livenessConversationIdentity({ conversationId: id })?.version;
    return { snapshot: result, offset, totalGenerations, currentEvidence, nextOffset, complete };
  }

  private cloneLivenessEntry(entry: AgentRegistryEntry): AgentRegistryEntry {
    // Survivor sets can be large and immutable during this read. Clone the
    // bounded metadata while retaining the array reference for paged probes.
    const { structuredTerminationSurvivors, pendingHostExits, ...metadata } = entry;
    const copied = clone(metadata) as AgentRegistryEntry;
    if (structuredTerminationSurvivors !== undefined) copied.structuredTerminationSurvivors = structuredTerminationSurvivors;
    if (pendingHostExits !== undefined) copied.pendingHostExits = pendingHostExits;
    return copied;
  }

  /** Cheap revision fence for work resumed across controller ticks. */
  livenessRevision(): string {
    if (this.sqliteStore) return this.sqliteStore.terminationRevision();
    const stat = fs.statSync(this.filename, { bigint: true });
    return `file:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  }

  /** Store identity, separate from the revision that changes on every commit.
      JSON puts its lineage first so this read stays bounded even for old history. */
  reconciliationSource(): string {
    if (this.sqliteStore) return this.sqliteStore.terminationRevision().replace(/:\d+:\d+$/, "");
    let descriptor: number;
    try { descriptor = fs.openSync(this.filename, "r"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "json:empty";
      throw error;
    }
    try {
      const header = Buffer.alloc(128);
      const count = fs.readSync(descriptor, header, 0, header.length, 0);
      const lineage = header.subarray(0, count).toString().match(/^\{"_jsonStoreId":"([a-f0-9-]{36})"/);
      // Legacy files receive their lineage at the first normal write/startup.
      return `json:${lineage?.[1] ?? "legacy"}`;
    } finally { fs.closeSync(descriptor); }
  }

  private scopedConversationSnapshot(target: { conversationId?: string | null; path?: string }, mode: "delivery" | "attribution" | "custody" | "targeted-activity"): RegistryFile {
    const liveness = mode === "custody" || mode === "targeted-activity";
    return this.readKeyed(file => {
      const result = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
      const id = target.conversationId ? resolveConversationAlias(file, target.conversationId as ViewerConversationId)
        : target.path ? registryConversationsForPath(file, target.path)[0]?.id : undefined;
      if (!id) return result;
      const conversation = file.conversations[id];
      const identities = conversationIdentities(file, id);
      for (const identity of identities) {
        if (file.conversationAliases[identity]) result.conversationAliases[identity] = file.conversationAliases[identity]!;
      }
      if (conversation) {
        result.conversations[id] = clone(conversation);
        result.conversationRevision[conversation.engine] = file.conversationRevision[conversation.engine];
        const generation = conversation.generations.at(-1);
        if (generation && !liveness) {
          const key = `${conversation.engine}:${generation.id}`;
          if (file.entries[key]) result.entries[key] = clone(file.entries[key]!);
        }
        if (liveness) {
          const paths = new Set([
            ...conversation.generations.map(candidate => candidate.path),
            ...conversation.continuityPaths,
          ]);
          for (const candidate of conversation.generations) {
            const key = `${conversation.engine}:${candidate.id}`;
            if (file.entries[key]) result.entries[key] = this.cloneLivenessEntry(file.entries[key]!);
          }
          for (const pathname of paths) {
            for (const entry of registryRowsMatching(file, "entries", "artifactPath", pathname)) {
              const key = sessionKeyId(entry.key);
              result.entries[key] ??= this.cloneLivenessEntry(entry);
            }
          }
        }
      }
      if (mode !== "delivery") {
        if (file.memberships[id]) result.memberships[id] = clone(file.memberships[id]!);
        if (file.lineageEdges[id]) result.lineageEdges[id] = clone(file.lineageEdges[id]!);
        for (const key of registryKeysMatching(file, "receipts", "conversationId", identities)) {
          const receipt = file.receipts[key]!;
          result.receipts[key] = clone(receipt);
          const parent = receipt.parentConversationId;
          if (parent && file.conversations[parent]) result.conversations[parent] = clone(file.conversations[parent]!);
        }
      }
      if (mode === "targeted-activity") {
        const key = this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
          ? this.sqliteStore.firstUndeliveredKey(identities)
          : Object.keys(file.heldDeliveries).find(key => {
            const row = file.heldDeliveries[key]!;
            return identities.includes(row.conversationId) && row.state !== "delivered";
          });
        if (key !== undefined) result.heldDeliveries[key] = clone(file.heldDeliveries[key]!);
        return result;
      }
      for (const collection of ["heldDeliveries", "deliveryOperationOwners", "deliveryEvidenceCompactions"] as const) {
        for (const key of registryKeysMatching(file, collection, "conversationId", identities)) {
          (result[collection] as Record<string, unknown>)[key] = clone(file[collection][key]);
        }
      }
      return result;
    }, { skipColdKeyInitialization: mode === "targeted-activity" });
  }

  /** Discover only deliveries associated with this revoked seat, preserving registry order.
      A retained operation owner may refer to a delivery under a different conversation. */
  revokedSeatDeliveries(conversationId: ViewerConversationId) {
    return this.readKeyed(file => {
      const ids = conversationIdsResolvingTo(file, resolveConversationAlias(file, conversationId));
      const owners = registryRowsMatching(file, "deliveryOperationOwners", "conversationId", ids).map(row => clone(row));
      const held = registryRowsMatching(file, "heldDeliveries", "conversationId", ids).map(row => clone(row));
      const byId = new Map(held.map(row => [row.id, row]));
      for (const { deliveryId } of owners) {
        if (byId.has(deliveryId)) continue;
        const row = file.heldDeliveries[deliveryId];
        if (row) byId.set(deliveryId, clone(row));
      }
      return { owners, held, byId };
    }, { skipColdKeyInitialization: true });
  }

  /** Terminal owners retain the admitted message and its server-stamped origin. */
  recentTerminalDeliveryOwners(conversationId: ViewerConversationId): DeliveryOperationOwner[] {
    return this.readKeyed(file => {
      const canonical = resolveConversationAlias(file, conversationId);
      const ids = conversationIdsResolvingTo(file, canonical);
      const owners: DeliveryOperationOwner[] = ids.flatMap(id => registryKeysMatchingBounded(file, "deliveryOperationOwners", [
        { field: "conversationId", value: id }, { field: "custodyState", value: "terminal" },
      ], DELIVERY_OPERATION_OWNER_TERMINAL_LIMIT).map(key => {
        // SQLite already detached the descriptor's normalized row from its
        // cache. The JSON snapshot is shared and still needs a copy.
        const row = Object.getOwnPropertyDescriptor(file.deliveryOperationOwners, key)?.value;
        return row && (this.sqliteMode === "read" || this.sqliteMode === "sqlite") ? row : clone(row ?? file.deliveryOperationOwners[key]!);
      }));
      const conversation = Object.getOwnPropertyDescriptor(file.conversations, canonical)?.value as RegistryConversation | undefined;
      return withRetiredWords(owners, conversation?.retiredAgentPhrases);
    }, { skipColdKeyInitialization: true });
  }

  /** The recipient's deliveries whose outcome nobody confirmed: the operation
      owners its `incomingDeliveryHealth.uncertain` counts, open or settled as
      unverified, in admission order. Bounded keyed reads; nothing is changed. */
  unconfirmedDeliveryOwners(conversationId: ViewerConversationId): DeliveryOperationOwner[] {
    return this.readKeyed(file => {
      const ids = conversationIdsResolvingTo(file, resolveConversationAlias(file, conversationId));
      const keys = new Set(ids.flatMap(id => ["pending", "terminal"].flatMap(custodyState => registryKeysMatchingBounded(file, "deliveryOperationOwners", [
        { field: "conversationId", value: id }, { field: "custodyState", value: custodyState },
      ], DELIVERY_OPERATION_OWNER_TERMINAL_LIMIT))));
      return [...keys].flatMap(key => {
        const owner = file.deliveryOperationOwners[key];
        return owner?.incomingUncertaintyObserved ? [clone(owner)] : [];
      }).sort((left, right) => (left.admissionSeq ?? 0) - (right.admissionSeq ?? 0) || left.createdAt.localeCompare(right.createdAt));
    }, { skipColdKeyInitialization: true });
  }

  /** Clear just the reviewed operation. Its transport outcome and replay
      fences are retained, and any later settlement observes the same mark. */
  async acknowledgeUnconfirmedDelivery(
    conversationId: ViewerConversationId,
    operationId: string,
    authorize: () => DeliveryUncertaintyAcknowledgement["by"],
  ): Promise<{ changed: boolean; acknowledgement: DeliveryUncertaintyAcknowledgement } | null> {
    authorize();
    return this.withUnconfirmedDeliveryWriter({ label: "delivery.acknowledge", operationId }, () =>
      this.mutate(file => {
        const by = authorize();
        const id = resolveConversationAlias(file, conversationId);
        const owner = file.deliveryOperationOwners[operationId];
        if (!owner || resolveConversationAlias(file, owner.conversationId) !== id) return null;
        if (owner.incomingUncertaintyAcknowledgement) return { changed: false, acknowledgement: clone(owner.incomingUncertaintyAcknowledgement) };
        const conversation = file.conversations[id];
        const health = conversation && incomingHealthWithAdoptedOwners(file, conversation);
        if (!owner.incomingUncertaintyObserved || !health) return null;
        const acknowledgement = { at: new Date(this.now()).toISOString(), by };
        owner.incomingUncertaintyAcknowledgement = acknowledgement;
        delete owner.incomingUncertaintyObserved;
        conversation!.incomingDeliveryHealth = { ...health, uncertain: Math.max(0, (health.uncertain ?? 0) - 1) };
        return { changed: true, acknowledgement: clone(acknowledgement) };
      }, { deliveryOnly: true }));
  }

  /** Close the unconfirmed deliveries of a seat conversation a rotation
      replaced, admitted before `before` (16.12). Nobody reads that
      conversation again, so its alarm is closed with the outcome «superseded
      by rotation», attributed to the successor. Like an acknowledgement it
      keeps the transport outcome and replay fences: such a send is never
      reported as delivered. `authorize` is rechecked inside the write.
      Answers the operation ids it closed. */
  async closeUnconfirmedDeliveriesSupersededByRotation(
    conversationId: ViewerConversationId,
    successorConversationId: string,
    before: number,
    authorize: () => boolean,
  ): Promise<string[]> {
    const candidates = this.unconfirmedDeliveryOwners(conversationId)
      .filter(owner => Date.parse(owner.createdAt) < before).map(owner => owner.command.operationId);
    if (!candidates.length || !authorize()) return [];
    return this.withUnconfirmedDeliveryWriter({ label: "delivery.supersede-by-rotation" }, () =>
      this.mutate(file => {
        if (!authorize()) return [];
        const id = resolveConversationAlias(file, conversationId);
        const conversation = file.conversations[id];
        if (!conversation) return [];
        const at = new Date(this.now()).toISOString();
        const closed: string[] = [];
        for (const operationId of candidates) {
          const owner = file.deliveryOperationOwners[operationId];
          if (!owner?.incomingUncertaintyObserved || owner.incomingUncertaintyAcknowledgement
            || resolveConversationAlias(file, owner.conversationId) !== id || !(Date.parse(owner.createdAt) < before)) continue;
          const health = incomingHealthWithAdoptedOwners(file, conversation);
          if (!health) continue;
          owner.incomingUncertaintyAcknowledgement = { at, by: { kind: "rotation", conversationId: successorConversationId } };
          delete owner.incomingUncertaintyObserved;
          conversation.incomingDeliveryHealth = { ...health, uncertain: Math.max(0, (health.uncertain ?? 0) - 1) };
          closed.push(operationId);
        }
        return closed;
      }, { deliveryOnly: true }));
  }

  /** The JSON backends normally wait in mutate(). These callers also need
      writer admission before they can hand evidence to the runtime journal. */
  private async withUnconfirmedDeliveryWriter<T>(
    correlation: { label: string; operationId?: string; waitDeadlineAt?: number }, write: () => T,
  ): Promise<T> {
    if (this.sqliteMode === "read" || this.sqliteMode === "sqlite" || accountMutationHeld() || this.admittedJsonWriter) {
      return this.deliveryWriteOrBusy(correlation, write);
    }
    return withWaitCorrelation(correlation, async () => {
      const deadlineMs = Math.min(this.writerDeadlineMs ?? 5_000, (correlation.waitDeadlineAt ?? Infinity) - Date.now());
      let claim: RegistryLockClaim;
      try {
        if (deadlineMs <= 0) throw new RegistryWriterBusyError(correlation.label);
        claim = await this.acquireLockAsync(`${this.filename}.write-lock`, captureProcessIdentity(process.pid), deadlineMs);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "registry operation admission deadline exceeded") throw error;
        throw new RegistryWriterBusyError(correlation.label, this.writerHolderDetail());
      }
      this.admittedJsonWriter = claim;
      try { return write(); }
      finally { this.admittedJsonWriter = null; this.releaseLock(claim); }
    });
  }

  /** Fence the proof before journal arbitration and again when projecting its
      decision. An absent journal uses the same guarded projection. */
  async reconcileUnconfirmedDeliveries(
    conversationId: ViewerConversationId,
    owners: readonly DeliveryOperationOwner[],
    proof: UnconfirmedTranscriptProof,
    arbitrate?: (owners: readonly DeliveryOperationOwner[]) => Promise<readonly UnconfirmedDeliveryOutcome[]>,
  ): Promise<string[]> {
    const correlation = { label: "delivery.reconcile-unconfirmed", waitDeadlineAt: proof.waitDeadlineAt };
    const current = () => Date.now() <= proof.waitDeadlineAt && proof.current();
    const eligible = arbitrate ? await this.withUnconfirmedDeliveryWriter(correlation, () => this.readKeyed(file => {
      if (!current()) return [];
      const id = resolveConversationAlias(file, conversationId);
      return owners.filter(owner => matchesUnconfirmedTranscript(file, id, owner, proof));
    }, { skipColdKeyInitialization: true })) : owners;
    if (!eligible.length || !current()) return [];
    const outcomes: readonly UnconfirmedDeliveryOutcome[] = arbitrate ? await arbitrate(eligible) : eligible.map(owner => ({
      operationId: owner.command.operationId, state: "delivered", disposition: "delivered",
    }));
    if (!outcomes.length) return [];
    const expected = new Map(eligible.map(owner => [owner.command.operationId, owner]));
    return this.withUnconfirmedDeliveryWriter(correlation, () => {
      this.recordDeliveryOutcomesForOperations(outcomes.map(outcome => ({ conversationId, ...outcome })), (file, id, operationId) => {
        const prior = expected.get(operationId);
        return !!prior && matchesUnconfirmedTranscript(file, id, prior, proof);
      }, current);
      return this.readKeyed(file => {
        const id = resolveConversationAlias(file, conversationId);
        return outcomes.flatMap(outcome => {
          const owner = file.deliveryOperationOwners[outcome.operationId];
          return owner && resolveConversationAlias(file, owner.conversationId) === id
            && owner.terminalState === outcome.state
            && (outcome.state === "delivered" || owner.terminalReason === (outcome.error ?? null))
            ? [outcome.operationId] : [];
        });
      }, { skipColdKeyInitialization: true });
    });
  }

  heldDeliveryById(id: string): HeldDelivery | undefined {
    return this.readKeyed(file => {
      const row = file.heldDeliveries[id];
      return row && clone(row);
    }, { skipColdKeyInitialization: true });
  }

  /** Original relay ids are deterministic. Check their owner before loading any delivery history. */
  hasDeliveryOperation(operationId: string): boolean {
    return this.readKeyed(file => !!file.deliveryOperationOwners[operationId], { skipColdKeyInitialization: true });
  }

  /** A reservation's replay fence outlives terminal owner retention. */
  hasLegatusReservation(operationId: string): boolean {
    return this.sqliteStore?.hasLegatusReservation(operationId) === true || this.hasDeliveryOperation(operationId);
  }

  deliveryRetrySource(operationId: string): string | null {
    return this.readKeyed(file => file.deliveryOperationOwners[operationId]?.retryOfOperationId ?? null, { skipColdKeyInitialization: true });
  }

  deliverySnapshotForOperation(operationId: string, options: { recipientEvidence?: boolean } = {}): RegistryFile {
    return this.readKeyed(file => {
      const result = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
      const owner = file.deliveryOperationOwners[operationId];
      if (owner) {
        result.deliveryOperationOwners[operationId] = clone(owner);
        const delivery = file.heldDeliveries[owner.deliveryId];
        if (delivery) result.heldDeliveries[delivery.id] = clone(delivery);
        if (owner.retryOfOperationId) {
          const originalOwner = file.deliveryOperationOwners[owner.retryOfOperationId];
          if (originalOwner) result.deliveryOperationOwners[owner.retryOfOperationId] = clone(originalOwner);
        }
      }
      for (const delivery of deliveriesForOperation(file, operationId)) result.heldDeliveries[delivery.id] = clone(delivery);
      /* Receipt-only readers need a held conversation's switch phase.
         Settlement also needs the recipient generations and host turn state,
         including a compacted attempt's old generation after succession. */
      const ids = new Set(Object.values(result.heldDeliveries)
        .filter(delivery => options.recipientEvidence || delivery.state === "held")
        .map(delivery => delivery.conversationId));
      if (options.recipientEvidence && owner) ids.add(owner.conversationId);
      for (const id of ids) {
        const canonical = resolveConversationAlias(file, id);
        const conversation = file.conversations[canonical];
        for (const identity of conversationIdentities(file, canonical)) {
          if (file.conversationAliases[identity]) result.conversationAliases[identity] = file.conversationAliases[identity]!;
          if (options.recipientEvidence && file.memberships[identity]) result.memberships[identity] = clone(file.memberships[identity]);
        }
        if (!conversation) continue;
        result.conversations[canonical] = clone(conversation);
        if (!options.recipientEvidence) continue;
        for (const generation of conversation.generations) {
          const key = `${conversation.engine}:${generation.id}`;
          if (file.entries[key]) result.entries[key] = clone(file.entries[key]!);
        }
        for (const pathname of new Set([...conversation.generations.map(generation => generation.path), ...conversation.continuityPaths])) {
          for (const entry of registryRowsMatching(file, "entries", "artifactPath", pathname)) {
            result.entries[sessionKeyId(entry.key)] = clone(entry);
          }
        }
      }
      return result;
    });
  }

  /** One original message key, including its retained owner and aliases.
      A notice poll must not hydrate its recipient's complete delivery history.
      SQLite callers prepareRecoveryIndexes before this synchronous read. */
  deliverySnapshotForMessageKey(conversationId: string, clientMessageId: string): RegistryFile {
    return this.readKeyed(file => {
      const result = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
      const canonical = resolveConversationAlias(file, conversationId as ViewerConversationId);
      const conversation = file.conversations[canonical];
      if (conversation) result.conversations[canonical] = clone(conversation);
      for (const identity of conversationIdentities(file, canonical)) {
        if (file.conversationAliases[identity]) result.conversationAliases[identity] = file.conversationAliases[identity]!;
        const compacted = file.deliveryEvidenceCompactions[identity];
        if (compacted) result.deliveryEvidenceCompactions[identity] = clone(compacted);
      }
      for (const [id, delivery] of deliveryRegistryEntriesForKey(file, "heldDeliveries", clientMessageId, [canonical])) {
        result.heldDeliveries[id] = clone(delivery);
        const owner = file.deliveryOperationOwners[delivery.command.operationId];
        if (owner) result.deliveryOperationOwners[delivery.command.operationId] = clone(owner);
      }
      for (const [operationId, owner] of deliveryRegistryEntriesForKey(file, "deliveryOperationOwners", clientMessageId, [canonical])) {
        result.deliveryOperationOwners[operationId] = clone(owner);
        const delivery = file.heldDeliveries[owner.deliveryId];
        if (delivery) result.heldDeliveries[delivery.id] = clone(delivery);
      }
      return result;
    });
  }

  /** Immutable acceptance time, including a spawn's already-admitted first
      prompt. A message that continues earlier admitted work answers with that
      work's admission when it is the earlier of the two. */
  deliveryAdmissionAtForOperation(operationId: string): string | null {
    return this.readKeyed(file => {
      const owner = file.deliveryOperationOwners[operationId];
      const delivery = owner ? file.heldDeliveries[owner.deliveryId]
        : registryRowsMatching(file, "heldDeliveries", "command.operationId", operationId)[0];
      if (!delivery) return null;
      const acceptedAt = initialSpawnReceiptOf(file, delivery)?.createdAt ?? delivery.createdAt;
      const cohortAt = delivery.command.cohortAt;
      return cohortAt && Date.parse(cohortAt) < Date.parse(acceptedAt) ? cohortAt : acceptedAt;
    });
  }

  /** Resolves only the requested snapshot placeholders. SQLite-backed modes use
      one consistent keyed read; JSON mode retains its compatibility fallback. */
  snapshotSpawns(launchIds: readonly string[]): SnapshotSpawnProjection {
    if (this.sqliteStore) return this.sqliteStore.snapshotSpawns(launchIds);
    return snapshotSpawnsFromRegistry(this.readOnlySnapshot(), launchIds);
  }

  /** A keyed recipient read, with legacy fork-adoption recovery scoped to aliases. */
  incomingDeliveryHealth(conversationId: string): IncomingDeliveryHealth | null {
    return this.readKeyed(file => {
      const conversation = file.conversations[resolveConversationAlias(file, conversationId as ViewerConversationId)];
      return conversation ? normalizeIncomingDeliveryHealth(incomingHealthWithAdoptedOwners(file, conversation)) ?? null : null;
    });
  }

  /** Monitor-only bounded lineage projection; JSON backends cannot prove a bounded read. */
  pageSeatChildren(parentId: string, after: SeatChildrenAnchor | null, limit: number, keys?: readonly string[]): SeatChildrenPage | null {
    if (this.sqliteMode !== "sqlite" && this.sqliteMode !== "read") return null;
    return this.sqliteStore?.pageSeatChildren(parentId, after, limit, keys) ?? null;
  }

  /** The monitor's own seat read. Under the authoritative SQLite registry it is
      a keyed read that never materializes the file; a JSON-mode registry
      answers from its ordinary snapshot instead (#1465), so the seat's turn is
      always readable — the children projection beside it is what a JSON
      backend cannot bound, and {@link pageSeatChildren} says so with null. */
  seatTickConversation(id: string): SeatTickConversation | null {
    if (this.sqliteStore && (this.sqliteMode === "sqlite" || this.sqliteMode === "read")) {
      return this.sqliteStore.seatTickConversation(id);
    }
    return this.readKeyed(file => {
      const conversation = file.conversations[resolveConversationAlias(file, id as ViewerConversationId)];
      if (!conversation) return null;
      const generation = conversation.generations.at(-1);
      const entry = generation ? file.entries[sessionKeyId({ engine: conversation.engine, sessionId: generation.id })] : undefined;
      const viewerMcp = seatViewerMcpObservation(conversation, entry);
      return { id: conversation.id, turn: conversation.turn, viewerMcpOwner: seatViewerMcpOwner(conversation, entry), ...(viewerMcp ? { viewerMcp } : {}) };
    });
  }

  /** The completion-notice consumer's one keyed read of a child
      (spawn-completion-notice §2): its launcher, and whether it belongs to a
      container that reports it already. */
  spawnNoticeChild(id: string): { conversationId: ViewerConversationId; launcher: SpawnLauncher | null; contained: boolean } | null {
    if (!id.startsWith("conversation_")) return null;
    return this.readKeyed((file) => {
      const conversationId = resolveConversationAlias(file, id as ViewerConversationId);
      const conversation = file.conversations[conversationId];
      if (!conversation) return null;
      return {
        conversationId,
        launcher: conversation.launcher ? { ...conversation.launcher } : null,
        contained: (file.memberships[conversationId] ?? []).length > 0,
      };
    });
  }

  /** Worker inventory: only live host rows and their keyed lineage/membership.
      No complete registry snapshot or historical seat-child page is read. */
  liveWorkerChildren(): { conversationId: string; parentConversationId: string; pipeline: boolean; deputy: boolean }[] {
    if (this.sqliteStore && (this.sqliteMode === "sqlite" || this.sqliteMode === "read")) return this.sqliteStore.liveWorkerChildren();
    return this.readKeyed(file => {
      const children = new Map<string, { conversationId: string; parentConversationId: string; pipeline: boolean; deputy: boolean }>();
      for (const host of registryRowsMatching(file, "entries", "status", ["starting", "live", "idle", "handoff"])) {
        if (!host.structuredHost) continue;
        const conversation = registryConversationsForPath(file, host.artifactPath)[0];
        if (!conversation) continue;
        const edge = file.lineageEdges[conversation.id];
        if (!edge || edge.source !== "viewer-spawn") continue;
        const memberships = file.memberships[conversation.id] ?? [];
        children.set(conversation.id, {
          conversationId: conversation.id,
          parentConversationId: resolveConversationAlias(file, edge.parentConversationId),
          pipeline: memberships.some(row => row.kind === "pipeline"),
          deputy: memberships.some(row => row.kind === "orchestrator"),
        });
      }
      return [...children.values()];
    });
  }

  /** Memory planning selects active host rows through the existing status
      index, without decoding retained registry history. */
  liveStructuredHostCount(): number {
    return this.readKeyed(file => registryRowsMatching(file, "entries", "status", [...LIVE_CHILD_HOST_STATES])
      .filter(entry => Boolean(entry.structuredHost)).length);
  }

  workerConversationAliases(ids: readonly string[]): Map<string, string> {
    return this.readKeyed(file => {
      const result = new Map<string, string>();
      for (const id of ids) {
        const canonical = resolveConversationAlias(file, id as ViewerConversationId);
        for (const alias of conversationIdsResolvingTo(file, canonical)) result.set(alias, canonical);
      }
      return result;
    }, { skipColdKeyInitialization: true });
  }

  /** Latest launch directories for worker counting, without registry inventory. */
  workerSeatContexts(ids: readonly string[]): Map<string, { conversationId: string; directories: string[] }> {
    if (this.sqliteStore && (this.sqliteMode === "sqlite" || this.sqliteMode === "read")) return this.sqliteStore.workerSeatContexts(ids);
    return this.readKeyed(file => new Map(ids.map(id => {
      const conversationId = resolveConversationAlias(file, id as ViewerConversationId);
      const conversation = file.conversations[conversationId];
      return [id, { conversationId, directories: (conversation?.generations ?? []).toReversed().flatMap(generation => generation.launchProfile?.cwd ? [generation.launchProfile.cwd] : []) }];
    })));
  }

  /** One entry by its session key. A caller inside an admitted writer checks
      custody of a single host; SQLite reads that row alone, through the
      writer's own transaction, where the complete view walked every retained
      row under the write lock. */
  hostEntry(key: SessionKey | string): AgentRegistryEntry | null {
    const id = typeof key === "string" ? key : sessionKeyId(key);
    if (!this.sqliteStore || (this.sqliteMode !== "read" && this.sqliteMode !== "sqlite")) return this.readOnlySnapshot().entries[id] ?? null;
    return this.readKeyed(file => {
      const entry = file.entries[id];
      return entry ? detachedRow(entry) : null;
    });
  }

  /** Native switch inventory. Read host generations, turns and membership in
      one indexed snapshot while the old Viewer still owns the apply. */
  deploymentHostTurns() {
    return this.readKeyed(file => registryHotKeysMatching(file, "entries", "structuredHost.kind",
      ["codex-app-server", "claude-broker", "copilot-acp", "antigravity-acp"]).flatMap(hostKey => {
        const entry = file.entries[hostKey];
        if (!entry?.structuredHost) return [];
        const owners = registryConversationsForEntryKey(file, hostKey);
        const conversation = owners.find(row =>
          !row.supersededBy && row.engine === entry.key.engine && row.generations.at(-1)?.id === entry.key.sessionId);
        const releasedBusy = (entry.status === "dead" || entry.status === "unhosted") && entry.host === null
          && conversation?.turn.state === "busy" && (entry.key.engine === "claude" || entry.key.engine === "codex");
        if (!releasedBusy && !LIVE_CHILD_HOST_STATES.has(entry.status)) return [];
        const membership = conversation && file.memberships[conversation.id];
        const pipeline = membership?.find(row => row.kind === "pipeline");
        const reviewer = membership?.find(row => row.kind === "flow" && row.role === "reviewer");
        const stage = pipeline ? { pipelineId: pipeline.containerId, stageId: pipeline.stageId, attempt: pipeline.round } : null;
        return [{ conversationId: conversation?.id ?? null, hostKey, claimEpoch: entry.claimEpoch,
          // A superseded or older generation can explain a host without owning recovery.
          ...(!conversation && owners.length === 1 && { historicalConversationId: owners[0].id }),
          process: entry.structuredHost!.process ? { ...entry.structuredHost!.process } : null,
          turnRef: entry.structuredHost!.activeTurnRef, stage,
          ...(reviewer ? { reviewer: { flowId: reviewer.containerId, round: reviewer.round } } : {}),
          watching: releasedBusy || !!conversation && conversation.turn.state !== "busy" && !entry.structuredHost!.activeTurnRef,
          owner: stage ? "pipeline controller" as const : reviewer
            ? "review flow" as const : ["codex", "claude"].includes(entry.key.engine) ? "structured startup" as const : "operator" as const }];
      }), { skipColdKeyInitialization: true });
  }

  /** Current credential identity for the seat's stdio MCP heartbeat. */
  seatMcpReceipt(conversationId: string): { spawnCapabilityDigest: string; createdAt: string; viewerMcpTransport: "stdio" | "http" | null } | null {
    if (this.sqliteStore && (this.sqliteMode === "sqlite" || this.sqliteMode === "read")) {
      return this.sqliteStore.seatMcpReceipt(conversationId);
    }
    const receipt = Object.values(this.readOnlySnapshot().receipts)
      .filter((candidate) => candidate.conversationId === conversationId && candidate.spawnCapabilityDigest)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return receipt?.spawnCapabilityDigest
      ? { spawnCapabilityDigest: receipt.spawnCapabilityDigest, createdAt: receipt.createdAt,
          viewerMcpTransport: receipt.viewerMcpTransport ?? null }
      : null;
  }

  /** Bind the effective MCP transport before the engine reads its config. */
  setReceiptViewerMcpTransport(launchId: string, transport: "stdio" | "http"): void {
    this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("spawn receipt is missing");
      receipt.viewerMcpTransport = transport;
    });
  }

  /** Resolves only conversation ids already present in the bounded custom-title
      store. JSON compatibility mode deliberately stays registry-free on the
      snapshot route; UUID/path title keys still apply there. */
  snapshotTitleConversations(conversationIds: readonly string[]): SnapshotTitleConversationProjection {
    return this.sqliteStore?.snapshotTitleConversations(conversationIds) ?? [];
  }

  spawnAdmissionIdentity(): string | null {
    return this.sqliteMode === "sqlite" ? this.sqliteStore!.spawnAdmissionIdentity() : null;
  }

  spawnAdmissionDecision(attempt: string) {
    return this.sqliteMode === "sqlite" ? this.sqliteStore!.spawnAdmissionDecision(attempt) : null;
  }

  closeSpawnAdmission(attempt: string, dispatch: string, identity: string, waitDeadlineAt: number, assertCurrent: () => void) {
    return this.deliveryWriteOrBusy({ label: "spawn.admission.expiry", waitDeadlineAt }, () => {
      assertCurrent();
      if (Date.now() >= waitDeadlineAt || this.sqliteMode !== "sqlite") throw new Error("spawn admission unavailable");
      // A receipt predating the decision index can still own the key.
      const receipt = this.spawnReceiptForClientAttempt(attempt);
      if (receipt) return { receipt };
      return { decision: this.sqliteStore!.closeSpawnAdmission(attempt, dispatch, identity) };
    });
  }

  spawnReceiptForClientAttempt(clientAttemptId: string): SpawnReceipt | null {
    return this.readKeyed(file => {
      const receipt = registryRowsMatching(file,"receipts","clientAttemptId",clientAttemptId)[0];
      return receipt ? clone(receipt) : null;
    });
  }

  /** Host liveness paired with an idempotent launch receipt. Setup completion
      alone never proves that the structured agent has exited. */
  spawnHostStateForClientAttempt(clientAttemptId: string): "live" | "dead" | "unknown" {
    return this.readKeyed(file => {
      const receipt = registryRowsMatching(file, "receipts", "clientAttemptId", clientAttemptId)[0];
      if (!receipt) return "unknown";
      if (receipt.hostExit || receipt.state === "failed" || receipt.state === "conflicted") return "dead";
      if (!receipt.key) return "unknown";
      const entry = file.entries[sessionKeyId(receipt.key)];
      if (!entry || entry.status === "dead" || entry.status === "unhosted") return "dead";
      const host = entry.structuredHost;
      const identity = host?.exitProcess ?? host?.process ?? entry.hostExitProcess;
      if (!identity) return "unknown";
      const status = processIdentityStatus(identity);
      return status === "alive" ? "live" : status === "dead" ? "dead" : "unknown";
    }, { skipColdKeyInitialization: true });
  }

  /** Bounded original operations for an explicit pipeline history repair.
      This is not a dispatch grant; the caller must validate every receipt. */
  pipelineSpawnHistory(base: string): SpawnReceipt[] {
    if (!/^pipeline_[A-Za-z0-9_-]+$/.test(base)) throw new Error("invalid pipeline spawn history identity");
    return this.readKeyed(file => {
      const keys = this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
        ? this.sqliteStore.pipelineSpawnHistoryKeys(base)
        : (() => {
          const keys: string[] = [];
          for (const key in file.receipts) {
            const id = file.receipts[key]?.clientAttemptId;
            const call = id?.match(/^handshake_retry_([0-9]+)_/)?.[1];
            if (id === base || call && id === `handshake_retry_${call}_${base}`.slice(0, 128)) keys.push(key);
            if (keys.length === 129) break;
          }
          return keys;
        })();
      return keys.map(key => clone(file.receipts[key]!));
    });
  }

  spawnReceipt(launchId: string): SpawnReceipt | null {
    return this.readKeyed(file => clone(file.receipts[launchId] ?? null), { skipColdKeyInitialization: true });
  }

  /** What a bare uuid names here, in one read: a launch, a conversation by the
      id without its prefix, or the transcript of a native session. */
  uuidOwner(id: string): UuidOwner | null {
    return this.readKeyed(file => uuidOwnerIn(file, id));
  }

  /** What the registry records of the project of a conversation, by its id,
      `spawn:<launch id>` or a transcript path. */
  conversationPlacement(identity: string, options?: { skipColdKeyInitialization?: boolean }): ConversationPlacement | null {
    return this.readKeyed(file => placementIn(file, storedPathRows(file), identity), options);
  }

  private placements: { version: unknown; placed: Map<string, ConversationPlacement | null>; owners: Map<string, UuidOwner | null> } | null = null;

  /** The same lookups over one registry view. A board names thousands of
      conversations, and each read on its own checks the store again. What was
      found is kept until a row that can place a conversation changes. The view
      is valid only while the synchronous callback runs. */
  withPlacementView<T>(read: (view: PlacementView) => T): T {
    return this.readKeyed(file => {
      const version = this.sqliteStore && this.sqliteMode === "sqlite" ? this.sqliteStore.placementStamp() : file;
      if (version === null || this.placements?.version !== version || this.placements.placed.size + this.placements.owners.size > KEPT_PLACEMENTS)
        this.placements = { version, placed: new Map(), owners: new Map() };
      const { placed, owners } = this.placements;
      let rows: PathRows | null = null;
      return read({
        conversationPlacement: identity => {
          let found = placed.get(identity);
          if (found === undefined) placed.set(identity, found = placementIn(file, rows ??= pathRows(file), identity));
          return found;
        },
        uuidOwner: id => {
          let found = owners.get(id);
          if (found === undefined) owners.set(id, found = uuidOwnerIn(file, id));
          return found;
        },
      });
    });
  }

  /** Active disk cleaner host generations keep their source launch receipt
      while a migration replaces the generation's operation id. */
  diskCleanerReceiptForConversation(conversationId: string): SpawnReceipt | null {
    return this.readKeyed(file => {
      const receipt = registryReceiptsForConversation(file, conversationId).findLast(row =>
        row.agentRole === "cleaner" && row.launchProfile.agentMemoryRoleParams?.mode === "disk"
        && !["failed", "conflicted"].includes(row.state));
      return receipt ? clone(receipt) : null;
    });
  }

  /** Bounded retention discovery refuses the unindexed JSON fallback. */
  temporaryDataReceiptKeys(after: string, limit = 32): string[] {
    if (!this.sqliteStore || !["sqlite", "read"].includes(this.sqliteMode)) throw new RegistryReadError("retention requires the indexed registry");
    return this.sqliteStore.temporaryDataReceiptKeys(after, limit);
  }

  temporaryDataFacts(input: { launchId?: string; key?: SessionKey }) {
    return this.readKeyed(file => {
      const receipt = input.launchId ? file.receipts[input.launchId] ?? null : null;
      const key = input.key ?? receipt?.key;
      const entry = key ? file.entries[sessionKeyId(key)] ?? null : null;
      const ids = key ? registryConversationKeysForEntryKey(file, sessionKeyId(key)) : [];
      if (!ids || ids.length > 32) throw new RegistryReadError("retention conversation inventory unavailable");
      const conversations = new Set([...ids, ...(receipt ? [receipt.conversationId] : [])]);
      for (const id of conversations) conversations.add(resolveConversationAlias(file, id as ViewerConversationId));
      const memberships = [...conversations].flatMap(id => file.memberships[id] ?? []);
      return clone({ receipt, entry, pipelines: memberships.filter(row => row.kind === "pipeline").map(row => row.containerId) });
    }, { skipColdKeyInitialization: true });
  }

  /** What structured recovery reads for one host: its row, optionally one
      launch receipt and one lineage edge, and the small quota table its park
      check asks. Recovery asks inside writer admission, where a whole snapshot
      rebuilt retained history on the serving loop. */
  structuredRecoveryFacts(key: SessionKey, options: { launchId?: string; conversationId?: string } = {}): Pick<RegistryFile, "entries" | "receipts" | "lineageEdges" | "quotaObservations"> {
    return this.readKeyed(file => {
      const entryKey = sessionKeyId(key);
      const entry = file.entries[entryKey];
      const receipt = options.launchId ? file.receipts[options.launchId] : undefined;
      const edge = options.conversationId ? file.lineageEdges[options.conversationId] : undefined;
      return {
        entries: entry ? { [entryKey]: clone(entry) } : {},
        receipts: receipt ? { [options.launchId!]: clone(receipt) } : {},
        lineageEdges: edge ? { [options.conversationId!]: clone(edge) } : {},
        quotaObservations: clone(file.quotaObservations),
      };
    });
  }

  /** Fresh, keyed evidence for one launch across asynchronous controller reads.
      Returns its latest generation and original native entry only. */
  spawnEvidence(launchId: string): {
    receipt: SpawnReceipt | null;
    generation: { engine: AgentEngine; id: string; path: string } | null;
    entry: Pick<AgentRegistryEntry, "artifactPath" | "structuredHostOperationId" | "status" | "claimOwner" | "structuredHost" | "structuredTerminationSurvivors"> | null;
    structured: boolean;
  } {
    return this.readKeyed(file => {
      const receipt = file.receipts[launchId];
      if (!receipt) return { receipt: null, generation: null, entry: null, structured: false };
      const conversation = file.conversations[resolveConversationAlias(file, receipt.conversationId)];
      const generation = conversation?.generations.at(-1);
      const entry = receipt.key ? file.entries[sessionKeyId(receipt.key)] : null;
      return {
        receipt: clone(receipt),
        generation: conversation && generation ? { engine: conversation.engine, id: generation.id, path: generation.path } : null,
        entry: entry ? { artifactPath: entry.artifactPath, structuredHostOperationId: entry.structuredHostOperationId,
          status: entry.status, claimOwner: entry.claimOwner, structuredHost: entry.structuredHost,
          structuredTerminationSurvivors: entry.structuredTerminationSurvivors } : null,
        structured: !!entry?.structuredHost || typeof entry?.structuredHostOperationId === "string",
      };
    });
  }

  /** Caller identity reads only the capability and ancestry candidates. */
  mcpCallerSnapshot(conversationId: string | null, ancestry: readonly number[], configuredRootId: string | null) {
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) {
      return measureRegistryRead("registry.keyed", () => this.sqliteStore!.mcpCallerSnapshot(conversationId, ancestry, configuredRootId));
    }
    const snapshot = this.readOnlySnapshot();
    return { snapshot, rootConversationId: liveRootSession({ conversations: Object.values(snapshot.conversations), configuredRootId })?.conversationId ?? null };
  }

  mcpNativeCallerSnapshot(sessionId: string, configuredRootId: string | null) {
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) {
      return measureRegistryRead("registry.keyed", () => this.sqliteStore!.mcpNativeCallerSnapshot(sessionId, configuredRootId));
    }
    const snapshot = this.readOnlySnapshot();
    return { snapshot, rootConversationId: liveRootSession({ conversations: Object.values(snapshot.conversations), configuredRootId })?.conversationId ?? null };
  }

  async prepareNativeCallerArtifacts(signal?: AbortSignal, options?: NativeCallerArtifactPreparationOptions): Promise<void> {
    if (this.sqliteMode === "read" || this.sqliteMode === "sqlite") {
      await this.sqliteStore?.prepareNativeCallerArtifacts(signal, options);
    }
  }

  conversationIdForSpawnCapabilityDigest(digest: string): ViewerConversationId | null {
    if (!/^[0-9a-f]{64}$/.test(digest)) return null;
    return this.readKeyed(file => {
      const receipt = registryRowsMatching(file,"receipts","spawnCapabilityDigest",digest)[0]
        ?? registryRowsMatching(file,"receipts","pendingSpawnCapability.digest",digest)[0];
      return receipt ? resolveConversationAlias(file,receipt.conversationId) : null;
    });
  }

  /** Whether the external relay launched this conversation to answer in
      Telegram: its launch keeps the relay's own attempt name for good, while
      the relay's ledger names only the runs it still holds. */
  relayLaunchedConversation(conversationId: string): boolean {
    return this.readKeyed(file => registryReceiptsForConversation(file, conversationId)
      .some(receipt => receipt.clientAttemptId?.startsWith("relay-owner-") === true));
  }

  /** Check the current capability and its launch history in one keyed read.
      Pending successor capabilities can identify a caller without holding a grant. */
  deployerLaunchForDigest(digest: string, callerId: ViewerConversationId): {
    launchId: string; grant: DeployerGrant | null; retired: boolean; project: string | null; cwd: string | null;
  } | null {
    return this.readKeyed(file => {
      const receipt = registryRowsMatching(file, "receipts", "spawnCapabilityDigest", digest)[0];
      if (receipt?.agentRole !== "deployer") return null;
      const canonical = resolveConversationAlias(file, receipt.conversationId);
      if (canonical !== resolveConversationAlias(file, callerId)) return null;
      if (receipt.purpose !== "launch" || !receipt.deployGrant) {
        return { launchId: receipt.launchId, grant: null, retired: false, project: null, cwd: null };
      }
      const conversation = file.conversations[canonical];
      const host = receipt.key ? file.entries[sessionKeyId(receipt.key)] : null;
      // Stop updates the host row before the receipt adopts its exit evidence.
      const exitProcess = host?.hostExitProcess ?? host?.structuredHost?.exitProcess ?? host?.structuredHost?.process;
      const retired = !!receipt.hostExit || receipt.state === "failed" || receipt.state === "conflicted"
        || host?.status === "dead" || host?.status === "unhosted"
        || !!exitProcess && processIdentityStatus(exitProcess) === "dead"
        || !!readHostExit(exitProcess)?.exit
        || !!conversation?.supersededBy
        || registryReceiptsForConversation(file, canonical).some(other => other.launchId !== receipt.launchId
          && (other.createdAt > receipt.createdAt || other.createdAt === receipt.createdAt && other.purpose !== "launch"));
      return {
        launchId: receipt.launchId, grant: clone(receipt.deployGrant), retired,
        project: conversation?.projectOwnership?.project ?? null,
        cwd: conversation?.generations.at(-1)?.launchProfile?.cwd ?? receipt.cwd,
      };
    }, { skipColdKeyInitialization: true });
  }

  /** One startup host and its membership identities, under a keyed read
      transaction. Linked-task admission optionally includes path identities.
      No lazy row or lookup escapes into the ownership callback. */
  startupHostSnapshot(key: SessionKey, includeArtifactPath = false): RegistryFile {
    return this.readKeyed(file => {
      const result = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
      const entryKey = sessionKeyId(key);
      const entry = file.entries[entryKey];
      if (entry) result.entries[entryKey] = clone(entry);
      // Linked-task admission also recognizes a generation by its artifact.
      // Keep that existing path fallback without enumerating other hosts.
      const selectedKeys = includeArtifactPath && entry && this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
        ? this.sqliteStore.conversationKeysForHost(entryKey, entry.artifactPath) : registryConversationKeysForEntryKey(file, entryKey);
      const selectedRows = selectedKeys ? new Map(selectedKeys.flatMap(id => {
        const conversation = file.conversations[id];
        return conversation ? [[id, conversation] as const] : [];
      })) : undefined;
      const conversations = selectedRows ? [...selectedRows.values()] : includeArtifactPath && entry
        ? Object.values(file.conversations).filter(conversation => conversation.generations.some(generation =>
            (conversation.engine === key.engine && generation.id === key.sessionId) || generation.path === entry.artifactPath))
        : registryConversationsForEntryKey(file, entryKey);
      // Admission's path fallback chooses in collection order. Insert those
      // matches before expanding aliases, which may have another identity.
      if (includeArtifactPath) for (const conversation of conversations) result.conversations[conversation.id] = clone(conversation);
      for (const conversation of conversations) {
        const canonical = resolveConversationAlias(file, conversation.id);
        for (const id of conversationIdsResolvingTo(file, canonical)) {
          if (file.conversationAliases[id]) result.conversationAliases[id] = file.conversationAliases[id]!;
          if (!result.conversations[id]) {
            const current = selectedRows?.get(id) ?? file.conversations[id];
            if (current) result.conversations[id] = clone(current);
          }
          const memberships = file.memberships[id];
          if (memberships) result.memberships[id] = clone(memberships);
        }
      }
      return result;
    }, { skipColdKeyInitialization: true });
  }

  /** Current resource-planning facts, without decoding retained dead hosts. */
  structuredHostPlanningFacts(conversationId: ViewerConversationId | null | undefined): {
    liveAgents: number; memberships: DurableConversationMembership[];
    conversation: { agentRole: string | null; project: string | undefined; launchProfile: LaunchProfile | undefined } | null;
  } {
    return this.readKeyed(file => {
      const keys = this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
        ? this.sqliteStore.memoryPlanningEntryKeys() : undefined;
      const entries = keys ? keys.flatMap(key => file.entries[key] ? [file.entries[key]!] : []) : Object.values(file.entries);
      const canonical = conversationId ? resolveConversationAlias(file, conversationId) : null;
      const conversation = canonical ? file.conversations[canonical] : undefined;
      const launchProfile = conversation?.generations.at(-1)?.launchProfile;
      return {
        liveAgents: entries.filter(entry => entry.structuredHost && entry.status !== "dead" && entry.status !== "unhosted").length + 1,
        memberships: canonical ? clone(file.memberships[canonical] ?? []) : [],
        conversation: conversation ? {
          agentRole: conversation.agentRole,
          project: conversation.projectOwnership?.project,
          launchProfile: launchProfile ? clone(launchProfile) : undefined,
        } : null,
      };
    }, { skipColdKeyInitialization: true });
  }

  startupFallbackSweep(journal: string | null): StartupFallbackSweep | null {
    return this.sqliteMode === "sqlite" || this.sqliteMode === "read" ? this.sqliteStore!.startupFallbackSweep(journal) : null;
  }

  finishStartupFallbackSweep(sweep: StartupFallbackSweep): boolean {
    return (this.sqliteMode === "sqlite" || this.sqliteMode === "read") && this.sqliteStore!.finishStartupFallbackSweep(sweep);
  }

  /** Approval is checked before preparation and again after every writer wait.
   * Each batch releases its transaction before yielding to other work. */
  async retireSupersededArchive(): Promise<number> {
    if (this.sqliteMode !== "sqlite") return 0;
    assertStateStartupMutation(path.dirname(this.filename),"agent registry archive retirement");
    const observation = this.sqliteStore!.prepareArchiveRetirement();
    if (!observation) return 0;
    let retired = 0;
    for (let batch = 0; batch < RETIREMENT_CYCLE_BATCHES; batch++) {
      if ((batch || !observation.rows.length) && !this.sqliteStore!.archiveRetirementDue(observation.generation,this.now())) break;
      const queued = performance.now();
      const result = await this.deliveryWrite({ label: "registry.retire" }, () => {
        const admitted = performance.now();
        const work = { observed:0,due:0 };
        let count: number | undefined;
        try {
          count = this.sqliteStore!.retireSupersededArchive(batch === 0 ? observation : undefined,this.now(),batch,observation.generation,work);
          return count;
        } finally {
          recordRetirementSample({ waitMs:admitted-queued,transactionMs:performance.now()-admitted,
            failed:count === undefined,retired:count ?? 0,...work });
        }
      });
      if (!result.acquired) break;
      retired += result.value;
      if (!result.value) break;
      if (batch+1 < RETIREMENT_CYCLE_BATCHES) await new Promise<void>(resolve => setImmediate(resolve));
    }
    return retired;
  }

  /** Existing reaper hygiene owns these bounded storage-only moves. */
  archiveInactiveRows(limit?: number, bounded = false): number {
    assertStateStartupMutation(path.dirname(this.filename),"agent registry archive");
    return this.sqliteMode === "sqlite" ? this.sqliteStore!.archiveInactive(limit, bounded) : 0;
  }

  openSpawnReceipts(): SpawnReceipt[] {
    return this.readKeyed(file => clone(registryOpenSpawnReceipts(file)));
  }

  *reaperKeys(kind: Parameters<SqliteAgentRegistryStore["reaperKeys"]>[0], after = ""): Generator<string> {
    const store = this.sqliteStore;
    if (!store || !this.usesPagedInventory()) return;
    for (;;) {
      const keys = store.reaperKeys(kind, after, 32);
      if (!keys.length) return;
      yield* keys;
      after = keys.at(-1)!;
    }
  }

  reaperEntry(key: string): AgentRegistryEntry | undefined {
    return this.sqliteStore?.reaperRow("entries", key);
  }

  reaperDelivery(key: string): HeldDelivery | undefined {
    return this.sqliteStore?.reaperRow("heldDeliveries", key);
  }

  reaperIntent(key: string): MigrationIntent | undefined {
    return this.sqliteStore?.reaperRow("migrationIntents", key);
  }

  reaperConversation(key: string): RegistryConversation | undefined {
    return this.sqliteStore?.reaperRow("conversations", key);
  }

  *reaperMigrationConversations(intentId: string): Generator<RegistryConversation> {
    const store = this.sqliteStore!;
    for (const key of store.reaperMatchingKeys("conversations", { field: "migration.intentId", value: intentId })) {
      const conversation = store.reaperRow("conversations", key);
      if (conversation?.migration?.intentId === intentId) yield conversation;
    }
  }

  *reaperMigrationDeliveries(conversationId: ViewerConversationId): Generator<HeldDelivery> {
    const store = this.sqliteStore!;
    for (const key of store.reaperMatchingKeys("heldDeliveries", { field: "conversationId", value: conversationId },
      ["held", "assigned", "delivery-uncertain"])) {
      const delivery = store.reaperRow("heldDeliveries", key);
      if (delivery?.conversationId === conversationId && ["held", "assigned", "delivery-uncertain"].includes(delivery.state)) yield delivery;
    }
  }

  reaperMigrationView(conversation: RegistryConversation): RegistryFile {
    const view = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
    const source = conversation.generations.find(generation => generation.id === conversation.migration?.sourceGenerationId);
    if (source) {
      const key = `${conversation.engine}:${source.id}`;
      const entry = this.reaperEntry(key);
      if (entry) view.entries[key] = entry;
    }
    return view;
  }

  reaperHasLiveEntry(path: string, engine: AgentEngine, probe: ReturnType<typeof livenessProbe>): boolean {
    const store = this.sqliteStore!;
    for (const key of store.reaperMatchingKeys("entries", { field: "artifactPath", value: path }, ["starting", "live", "idle", "handoff"])) {
      const entry = store.reaperRow("entries", key);
      if (entry?.key.engine === engine && entryIsLive(entry, probe)) return true;
    }
    return false;
  }

  reaperHasLiveReceipt(id: string, probe: ReturnType<typeof livenessProbe>, engine?: AgentEngine): boolean {
    const store = this.sqliteStore!;
    for (const key of store.reaperMatchingKeys("receipts", { field: "conversationId", value: id })) {
      if (!engine && !store.reaperReceiptHasLiveness(key)) continue;
      const receipt = store.reaperRow("receipts", key);
      if (!receipt || (engine && receipt.engine !== engine)) continue;
      const entryKey = receipt.key && sessionKeyId(receipt.key);
      const entry = entryKey && store.reaperRow("entries", entryKey);
      if (receiptIsLive({ entries: entryKey && entry ? { [entryKey]: entry } : {} }, receipt, probe)) return true;
    }
    return false;
  }

  *reaperOpenSpawnReceipts(after = ""): Generator<SpawnReceipt> {
    for (const id of this.reaperKeys("open", after)) {
      const receipt = this.spawnReceipt(id);
      if (receipt) yield receipt;
    }
  }

  reaperFailedSpawnDelivery(key: string): void {
    this.mutate(file => terminalizeFailedSpawnDeliveriesInFile(file, undefined, key),
      { skipColdKeyInitialization: true, deferPendingSupersedence: true });
  }

  reaperCancelLostSourceDelivery(expected: HeldDelivery, reason: string, canCancel: () => boolean): void {
    this.mutate(file => {
      const current = file.heldDeliveries[expected.id];
      if (!current || current.command.operationId !== expected.command.operationId || current.state !== expected.state
        || current.attempts !== expected.attempts || current.assignedAt !== expected.assignedAt
        || current.generationId !== expected.generationId || !canCancel()) return;
      terminalizeHeldDelivery(file, current, reason);
      for (const other of this.reaperMigrationDeliveries(current.conversationId)) {
        if (other.id !== current.id) return;
      }
      this.rollbackConversationMigrationInFile(file, current.conversationId);
    }, { skipColdKeyInitialization: true, deferPendingSupersedence: true });
  }

  /** The liveness predicate retains only the selected delivery's owner.
      Each witness is decoded transiently while the writer holds its fence. */
  private reaperStaleDelivery(file: RegistryFile, delivery: HeldDelivery, options: AccountLivenessOptions): boolean {
    const store = this.sqliteStore!;
    const probe = livenessProbe(options);
    if (!uncertainDeliveryPastGrace(delivery, probe)) return false;
    const canonical = store.inventoryCanonicalId(delivery.conversationId);
    const conversation = file.conversations[canonical];
    if (!conversation) return false;
    return !conversationIsLive(file, conversation, new Set(), probe, "current", undefined, {
      hasLivePath: () => {
        function* paths() {
          for (const generation of conversation!.generations) yield generation.path;
          yield* conversation!.continuityPaths;
        }
        for (const value of paths()) {
          if (this.reaperHasLiveEntry(value, conversation.engine, probe)) return true;
        }
        return false;
      },
      *deliveries() {
        for (const value of store.inventoryIdentities(canonical)) {
          for (const field of ["conversationId", "runtimeConversationId"] as const) {
            for (const key of store.reaperMatchingKeys("heldDeliveries", { field, value }, ["held", "assigned", "delivery-uncertain"])) {
              const row = store.reaperRow("heldDeliveries", key);
              if (row) yield row;
            }
          }
        }
      },
      hasLiveReceipt: () => {
        for (const value of store.inventoryIdentities(canonical)) {
          if (this.reaperHasLiveReceipt(value, probe)) return true;
        }
        return false;
      },
    });
  }

  private deferredSetupFailureDirectory(): string {
    return `${this.filename}.setup-failures`;
  }

  /** Preserve the launch owner's evidence even when the registry writer is unavailable. */
  async retainDeferredSetupFailure(receipt: SpawnReceipt, owner: ProcessIdentity, reason: string,
    evidence: StructuredSetupCleanupEvidence): Promise<void> {
    if (!receipt.hostSetupStartedAt || !hasSetupCleanupEvidence(evidence) || !receipt.admissionOwner
      || !sameRecordedProcessIdentity(owner, receipt.admissionOwner)) return;
    const failure: DeferredStructuredSpawnFailure = {
      launchId: receipt.launchId, conversationId: receipt.conversationId, setupStartedAt: receipt.hostSetupStartedAt,
      owner: receipt.admissionOwner, reason, evidence,
    };
    if (!ownsDeferredSetupFailure(receipt, failure)) return;
    const directory = this.deferredSetupFailureDirectory();
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    const written = await writeJsonDurablyIfCurrent(path.join(directory, `${crypto.randomUUID()}.json`), failure,
      () => ownsDeferredSetupFailure(this.spawnReceipt(receipt.launchId), failure));
    if (written && process.platform !== "win32") {
      const parent = await fs.promises.open(path.dirname(directory), "r");
      try { await parent.sync(); } finally { await parent.close(); }
    }
  }

  /** Replay only the small queue of proofs awaiting the registry writer. The
      transaction rechecks the original setup even if another process read the
      same proof or terminalized the receipt before this pass. */
  async reconcileDeferredSetupFailures(limit: number, assertActive: () => void): Promise<{ examined: number; terminalized: string[] }> {
    const directory = this.deferredSetupFailureDirectory();
    const names = await fs.promises.readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") console.error("[spawn] deferred setup failures could not be listed", { code: error.code });
      return [];
    });
    const sorted = names.filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).sort();
    const start = Math.max(0, sorted.findIndex(name => name > this.deferredSetupFailureAfter));
    const records: Array<{ filename: string; failure: DeferredStructuredSpawnFailure }> = [];
    const selected = sorted.slice(start, start + Math.min(limit, LAUNCH_SETUP_CLEANUP_BATCH));
    for (const name of selected) {
      assertActive();
      const filename = path.join(directory, name);
      try {
        records.push({ filename, failure: parseDeferredSetupFailure(await fs.promises.readFile(filename, "utf8")) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.error("[spawn] deferred setup failure could not be read", { record: name });
        }
      }
      this.deferredSetupFailureAfter = name;
    }
    const examined = records.length;
    if (!records.length) return { examined, terminalized: [] };
    assertActive();
    const written = await this.deliveryWrite({ label: "spawn.recover-setup-failure", operationId: records[0]!.failure.launchId }, () => {
      assertActive();
      return this.mutate(file => {
        const terminalized: SpawnReceipt[] = [];
        for (const { failure } of records) {
          const current = file.receipts[failure.launchId];
          if (!ownsDeferredSetupFailure(current, failure)) continue;
          if (current.state === "failed") {
            settleOwnedSetupFailure(current, failure.owner, failure.evidence);
          } else {
            const claim = this.claimStructuredSpawnFailure(file, failure.launchId, failure.reason, {
              releaseSetupOwner: failure.owner, setupCleanupEvidence: failure.evidence,
            });
            if (claim.claimed && claim.receipt) terminalized.push(claim.receipt);
          }
        }
        return terminalized;
      });
    });
    if (!written.acquired) return { examined, terminalized: [] };
    // The SQLite commit now owns the evidence. Removing an obsolete record
    // also requires the transaction's observation of its changed owner.
    for (const { filename } of records) {
      await fs.promises.rm(filename, { force: true }).catch((error: NodeJS.ErrnoException) => {
        console.error("[spawn] settled setup failure record could not be removed", { record: path.basename(filename), code: error.code });
      });
    }
    for (const receipt of written.value) this.reportFailedLaunch(receipt);
    return { examined, terminalized: written.value.map(receipt => receipt.launchId) };
  }

  /** Fresh custody at the deploy cut, including exec with missing evidence. */
  launchSetupBlocker(): string | null {
    return this.readKeyed(file => {
      const keys = (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
        ? this.sqliteStore!.launchSetupKeys({ after: "", limit: LAUNCH_SETUP_CLEANUP_BATCH + 1 })
        : Object.keys(file.receipts).filter(key => {
          const receipt = file.receipts[key]!;
          return (CLAIMABLE_RECEIPT_STATES.has(receipt.state) && !!receipt.admissionOwner)
            || (!receipt.key && !!receipt.hostSetup && !receipt.hostSetup.cleanupConfirmed);
        }).sort().slice(0, LAUNCH_SETUP_CLEANUP_BATCH + 1);
      // Inspect the bounded lookahead row too. A page boundary is not a
      // launch blocker; only its persisted custody evidence can hold deploy.
      for (const key of keys) {
        const receipt = file.receipts[key];
        if (!receipt) continue;
        const setup = unconfirmedLaunchSetup(receipt);
        const admission = launchSetupAdmissionOwner(receipt);
        // Keep the fence through writer contention. Only a committed proof
        // removes the unverified flag and retires this row from the index.
        if ((setup && (setup.cleanupTreeUnverified || setup.execAckWithheld?.length || !setupProcessesGone(receipt, setup)))
          || (admission && processIdentityMayOwn(admission))) {
          return receipt.launchId;
        }
      }
      // The indexed census is deliberately bounded. If there are more
      // possible owners than this request can inspect, preserve the fence
      // under a known launch id until a later cadence can establish absence.
      if (keys.length > LAUNCH_SETUP_CLEANUP_BATCH) return file.receipts[keys[LAUNCH_SETUP_CLEANUP_BATCH]!]?.launchId ?? keys[LAUNCH_SETUP_CLEANUP_BATCH]!;
      return null;
    }, { skipColdKeyInitialization: true });
  }

  /** Why resuming this session cannot take its writer claim until the
      machine boots again, or null. A resume whose setup failed keeps the
      predecessor's claim until its setup tree is proven gone, and a tree
      whose roots died before any census, with no captured launch scope, is
      proven gone only by a new boot. While the process that admitted it
      lives, every claim of this boot is refused as writer-owned, so a seat is
      replaced instead of retried. A live host, a claim held by anyone else, a
      dead holder (its claim is granted), an operation still open on this
      transcript, or an incomplete read all answer null. */
  resumeFencedUntilReboot(key: SessionKey): string | null {
    const boot = systemBootEpoch();
    if (!boot) return null;
    return this.readKeyed(file => {
      const entry = file.entries[sessionKeyId(key)];
      const host = entry?.structuredHost;
      if (!entry || !host || entry.host || host.process || !entry.claimOwner || entry.pendingAction
        || host.writerClaimEpoch !== entry.claimEpoch || entry.structuredTerminationSurvivors?.length
        || (entry.status !== "dead" && entry.status !== "unhosted")) return null;
      const holder = structuredClaimIdentity(entry.claimOwner);
      if (!holder || !this.ownerAlive(holder)) return null;
      let fenced = false;
      let after = "";
      for (let page = 0; page < RESUME_FENCE_PAGE_LIMIT; page++) {
        const keys = registryCollectionPage(file, "receipts", after, RESUME_FENCE_PAGE, { field: "artifactPath", value: entry.artifactPath });
        for (const id of keys) {
          const receipt = file.receipts[id];
          if (!receipt) continue;
          // An operation still in flight on this transcript may be the claim's user.
          if (CLAIMABLE_RECEIPT_STATES.has(receipt.state)) return null;
          if (!fenced && resumeSetupFencedUntilReboot(receipt, entry, holder, boot)) fenced = true;
        }
        if (keys.length < RESUME_FENCE_PAGE) {
          return fenced ? "an earlier resume of this session failed and its processes cannot be proven gone until the machine restarts" : null;
        }
        after = keys.at(-1)!;
      }
      console.error("[agent registry] resume fence unknown: the transcript's receipts exceed the read bound", {
        key: sessionKeyId(key), receipts: RESUME_FENCE_PAGE * RESUME_FENCE_PAGE_LIMIT,
      });
      return null;
    });
  }

  launchSetupPipeline(launchId: string): { id: string; stageId: string | null } | null {
    return this.readKeyed(file => {
      const receipt = file.receipts[launchId];
      const membership = receipt && file.memberships[receipt.conversationId]?.find(row => row.kind === "pipeline");
      return membership ? { id: membership.containerId, stageId: membership.stageId } : null;
    }, { skipColdKeyInitialization: true });
  }

  /** Advance even past live and unverifiable receipts so a later dead setup
      gets a turn. The cursor only schedules work; the receipt grants custody. */
  async reconcileFailedLaunchSetup(waitDeadlineAt: number): Promise<void> {
    if (Date.now() >= waitDeadlineAt) return;
    await this.reconcileSetupPage(this.launchSetupCleanupAfter, waitDeadlineAt, "deploy");
  }

  /** One-shot repair has its own cursor and never writes unrelated setups. */
  async repairUnverifiedLaunchSetups(apply: boolean, report: (result: LaunchSetupVerdict) => void): Promise<void> {
    let after = "";
    do {
      const page = await this.reconcileSetupPage(after, Date.now() + 10_000, apply ? "apply" : "dry-run");
      for (const verdict of page.verdicts.values()) report(verdict);
      after = page.next;
    } while (after);
  }

  private async reconcileSetupPage(after: string, waitDeadlineAt: number, mode: "deploy" | "apply" | "dry-run") {
    const verdicts = new Map<string, LaunchSetupVerdict>();
    const { rows, next } = this.readKeyed(file => {
      if (Date.now() >= waitDeadlineAt) return { rows: [], next: after };
      const keys = (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
        ? this.sqliteStore!.launchSetupKeys({ after, limit: LAUNCH_SETUP_CLEANUP_BATCH })
        : Object.keys(file.receipts).filter(key => key > after && (file.receipts[key]!.state === "failed"
          && (unconfirmedLaunchSetup(file.receipts[key]!) || file.receipts[key]!.hostSetup?.cleanupConfirmed
            && file.receipts[key]!.admissionOwner) || abandonedStartingSetup(file.receipts[key]!)))
          .sort().slice(0, LAUNCH_SETUP_CLEANUP_BATCH);
      const next = keys.length === LAUNCH_SETUP_CLEANUP_BATCH ? keys.at(-1)! : "";
      const rows = keys.flatMap(key => {
        const receipt = file.receipts[key];
        const abandoned = !!receipt && abandonedStartingSetup(receipt);
        if (!receipt || (receipt.state !== "failed" && !abandoned) || !receipt.hostSetup) return [];
        const unstaged = abandoned || failedUnstagedStructuredSetup(receipt);
        const unverified = unconfirmedLaunchSetup(receipt)?.cleanupTreeUnverified;
        const rootsGone = unverified && setupProcessesGone(receipt, receipt.hostSetup);
        // An abandoned setup is inspected; only a whole-tree proof changes it.
        if (!abandoned && unverified) {
          if (mode === "deploy" && (!unstaged || !receipt.hostSetup.processes.length
            || !rootsGone)) return [];
        } else if (!abandoned && (mode !== "deploy" || !(failedLaunchSetupCanBeConfirmed(receipt)
          || receipt.hostSetup.cleanupConfirmed
            && !receipt.hostSetup.cleanupIncomplete && receipt.admissionOwner
            && setupTreeProvenGone(receipt, receipt.hostSetup)))) return [];
        return [{
          launchId: receipt.launchId, conversationId: receipt.conversationId, key: detachedRow(receipt.key),
          abandoned, unstaged, rootsGone,
          spawnCapabilityDigest: receipt.spawnCapabilityDigest, hostSetupStartedAt: receipt.hostSetupStartedAt,
          owner: detachedRow(receipt.admissionOwner), setup: detachedRow(receipt.hostSetup),
        }];
      });
      return { next, rows };
    }, { skipColdKeyInitialization: true });
    if (mode === "deploy") this.launchSetupCleanupAfter = next;
    // Inspect at most one bounded page outside the writer. Once a scope is
    // empty and both roots are dead, no member remains that can fork.
    const inspected = await Promise.all(rows.map(async row => {
      const proof = row.rootsGone && row.unstaged && Date.now() < waitDeadlineAt
        ? await proveSetupExit(row.setup.processes, row.setup.cleanupScope) : undefined;
      return { ...row, proof };
    }));
    const candidates = inspected.filter(row => {
      if (!row.setup.cleanupTreeUnverified && !row.abandoned) return true;
      const reason = !row.unstaged ? "setup already staged or adopted"
        : !row.setup.processes.length || missingSetupProcess(row.setup) && !setupFromEarlierBoot(row, row.setup) ? "missing process evidence"
        : row.setup.cleanupTreeUnverified && !row.rootsGone ? "live or unresolved process"
        : Date.now() >= waitDeadlineAt ? "deadline expired"
        : !setupTreeProvenGone(row, row.setup, row.proof) ? "whole-tree exit unverified" : undefined;
      if (mode !== "deploy") verdicts.set(row.launchId, {
        launchId: row.launchId, proof: row.proof,
        roots: row.setup.processes.map(root => ({ pid: root.pid, status: processIdentityStatus(root) })),
        verdict: reason ? "leave-alone" : "would-confirm", reason,
      });
      return !reason;
    });
    if (!candidates.length || mode === "dry-run" || mode === "deploy" && Date.now() >= waitDeadlineAt) return { next, verdicts };
    const correlation = { label: "spawn.reconcile-setup-cleanup", operationId: candidates[0]!.launchId, waitDeadlineAt };
    const confirm = () => this.mutate(file => {
      const confirmed: string[] = [];
      const failed: SpawnReceipt[] = [];
      for (const observed of candidates) {
        if (Date.now() >= waitDeadlineAt) break;
        const current = file.receipts[observed.launchId];
        if (!current || current.conversationId !== observed.conversationId
          || current.spawnCapabilityDigest !== observed.spawnCapabilityDigest
          || current.hostSetupStartedAt !== observed.hostSetupStartedAt
          || !isDeepStrictEqual(detachedRow(current.admissionOwner), observed.owner)
          || !isDeepStrictEqual(detachedRow(current.hostSetup), observed.setup)) continue;
        if (observed.abandoned) {
          // Re-read under the writer. Fail only a setup whose cleanup this
          // write confirms; without proof the receipt stays untouched.
          if (!abandonedStartingSetup(current) || !setupTreeProvenGone(current, current.hostSetup!, observed.proof)) continue;
          const claim = this.claimStructuredSpawnFailure(file, observed.launchId, ABANDONED_SETUP_ERROR, {});
          if (!claim.claimed || !claim.receipt) continue;
          failed.push(claim.receipt);
        }
        if (!(failedLaunchSetupCanBeConfirmed(current, observed.proof)
            || current.state === "failed" && current.hostSetup?.cleanupConfirmed
              && !current.hostSetup.cleanupIncomplete && current.admissionOwner)) continue;
        if (current.hostSetup && !settleSetupCleanup(current, current.hostSetup, undefined, false, observed.proof)) continue;
        confirmed.push(observed.launchId);
        if (current.hostSetup) {
          current.hostSetup.cleanupUnresolvedPids = current.hostSetup.cleanupUnresolvedPids?.filter(pid => procBackend.pidAlive(pid));
        }
        // A failed resume never staged its own key. Its source path, owner
        // and both epochs must still identify the same terminal predecessor.
        const epoch = current.hostSetup?.resumeClaimEpoch;
        if (epoch && failedResumeSetup(current) && current.admissionOwner && current.resumeSourcePath) {
          const conversation = file.conversations[resolveConversationAlias(file, current.conversationId)];
          const source = conversation?.generations.find(generation => generation.path === current.resumeSourcePath);
          const entry = source && file.entries[sessionKeyId({ engine: current.engine, sessionId: source.id })];
          if (entry?.claimEpoch === epoch && entry.structuredHost?.writerClaimEpoch === epoch
            && entry.claimOwner === structuredClaimOwner(current.admissionOwner)
            && entry.artifactPath === current.resumeSourcePath && !entry.host && !entry.structuredHost.process
            && !entry.structuredTerminationSurvivors?.length && !entry.pendingAction
            && (entry.status === "dead" || entry.status === "unhosted")) {
            invalidateAgentState(this.filename, entry.key);
            entry.claimOwner = null;
            entry.updatedAt = now();
          }
          current.admissionOwner = null;
        }
        if (failedUnstagedLaunchSetup(current)
          && current.admissionOwner
          && isDeepStrictEqual(detachedRow(current.admissionOwner), observed.owner)) {
          current.admissionOwner = null;
        }
      }
      return { confirmed, failed };
    }, { deliveryOnly: true, skipColdKeyInitialization: true });
    const written = this.sqliteMode === "read" || this.sqliteMode === "sqlite"
      ? await this.whenWriterHeld(correlation, confirm) : this.deliveryWriteNow(correlation, confirm);
    if (written.acquired) for (const receipt of written.value.failed) this.reportFailedLaunch(receipt);
    for (const result of verdicts.values()) {
      if (result.verdict !== "would-confirm") continue;
      if (written.acquired && written.value.confirmed.includes(result.launchId)) result.verdict = "confirmed";
      else {
        result.verdict = "leave-alone";
        result.reason = written.acquired ? "custody changed or proof expired" : "writer unavailable";
      }
    }
    return { next, verdicts };
  }

  /** Includes terminal setup that still owns cleanup; the liveness index
      excludes retained history before loading any receipt payloads. */
  memberLaunchReceipts(memberId: string): SpawnReceipt[] {
    return this.readKeyed(file => registryLivenessRows(file).receipts
      .filter(receipt => !receipt.key && receipt.launchProfile.workspace?.memberId === memberId
        && !receipt.launchProfile.workspace.fromMessage).map(receipt => clone(receipt)));
  }

  /** The host operation is authoritative. Older settlement writers omitted
      it; their latest receipt for this exact native generation is indexed. */
  spawnReceiptForHost(key: SessionKey): SpawnReceipt | null {
    return this.readKeyed(file => {
      const entry = file.entries[sessionKeyId(key)];
      const receipt = entry?.structuredHostOperationId ? file.receipts[entry.structuredHostOperationId]
        : registryRowsMatching(file, "receipts", "key.sessionId", key.sessionId)
          .findLast(row => row.key?.engine === key.engine && row.artifactPath === entry?.artifactPath);
      return receipt ? clone(receipt) : null;
    });
  }

  private jsonAntigravityStatesRecord(file: RegistryFile): Record<string, AgentProjection> {
    const tagged = file as RegistryFile & { [ANTIGRAVITY_JSON_STATES]?: Record<string, AgentProjection> };
    if (!tagged[ANTIGRAVITY_JSON_STATES]) {
      const recovered = this.sqliteMode === "dual-write" && this.sqliteStore
        ? this.sqliteStore.readAllAntigravityAgentStates()
        : {};
      Object.defineProperty(file, ANTIGRAVITY_JSON_STATES, {
        configurable: true,
        enumerable: false,
        writable: true,
        value: recovered,
      });
    }
    return tagged[ANTIGRAVITY_JSON_STATES]!;
  }

  agentStateRead<T>(read: (file: RegistryFile, antigravityStates: AntigravityAgentStatesView) => T): T {
    return this.readKeyed(file => {
      const sqliteHandle = (file as RegistryFile & { [ANTIGRAVITY_AGENT_STATES_ACCESS]?: AntigravityAgentStatesView })[ANTIGRAVITY_AGENT_STATES_ACCESS];
      if (sqliteHandle) return read(file, sqliteHandle);
      const tagged = file as RegistryFile & { [ANTIGRAVITY_JSON_STATES]?: Record<string, AgentProjection> };
      const jsonRecord = tagged[ANTIGRAVITY_JSON_STATES]
        ?? (this.sqliteMode === "dual-write" && this.sqliteStore ? this.sqliteStore.readAllAntigravityAgentStates() : {});
      return read(file, antigravityStatesHandleForRecord(jsonRecord));
    });
  }

  agentStateProcessEntries(): AgentRegistryEntry[] {
    const kinds = ["codex-app-server", "claude-broker", "copilot-acp", "antigravity-acp"];
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) {
      return measureRegistryRead("registry.keyed", () => this.sqliteStore!.readAgentStateProcessEntries(kinds, copyAgentStateRow), true);
    }
    return this.readKeyed(file => registryRowsMatching(file, "entries", "structuredHost.kind", kinds)
      .filter(entry => entry.structuredHost?.process).map(entry => copyAgentStateRow(entry)));
  }

  agentStateMetricsRead(): AgentStateMetrics {
    return this.readKeyed(file => this.currentAgentStateMetrics(file));
  }

  private currentAgentStateMetrics(file: RegistryFile): AgentStateMetrics {
    const metrics = normalizeAgentStateMetrics(file.agentStateMetrics.current) ?? emptyAgentStateMetrics();
    if (this.antigravityStuckCount !== undefined) metrics.stuckByEngine.antigravity = this.antigravityStuckCount;
    return metrics;
  }

  agentStateWrite<T>(write: (file: RegistryFile, readMetrics: () => AgentStateMetrics, antigravityStates: AntigravityAgentStatesMutable) => T): T {
    let nextAntigravityCount: number | undefined;
    const result = this.mutate(file => {
      // SQLite tracks changed rows lazily. For a whole-file write, compare to
      // the input here so compaction and mirrors can serialize history as-is.
      const previous = this.sqliteMode === "off" || this.sqliteMode === "dual-write"
        ? clone(file.agentStateMetrics) : null;
      const storedCount = file.agentStateMetrics.current?.stuckByEngine.antigravity;
      const sqliteHandle = (file as RegistryFile & { [ANTIGRAVITY_AGENT_STATES_ACCESS]?: AntigravityAgentStatesMutable })[ANTIGRAVITY_AGENT_STATES_ACCESS];
      const antigravityStates = sqliteHandle ?? antigravityStatesHandleForRecord(this.jsonAntigravityStatesRecord(file));
      const result = write(file, () => this.currentAgentStateMetrics(file), antigravityStates);
      const count = file.agentStateMetrics.current?.stuckByEngine.antigravity;
      nextAntigravityCount = count === storedCount ? this.antigravityStuckCount ?? count : count;
      if (previous) {
        for (const [key, metrics] of Object.entries(file.agentStateMetrics)) {
          const before = previous[key];
          if (isDeepStrictEqual(before, metrics)) continue;
          const stored = agentStateMetricsForStorage(metrics);
          file.agentStateMetrics[key] = before && isDeepStrictEqual(stored, agentStateMetricsForStorage(before)) ? before : stored;
        }
      }
      return result;
    }, { deliveryOnly: true });
    if (nextAntigravityCount !== undefined) this.antigravityStuckCount = nextAntigravityCount;
    return result;
  }

  /** Revocation inspects current hosted rows without loading cold history. */
  memberHostEntries(memberId: string): AgentRegistryEntry[] {
    return this.readKeyed(file => registryRowsMatching(file, "entries", "structuredHost.kind",
      ["codex-app-server", "claude-broker", "copilot-acp", "antigravity-acp"])
      .filter(entry => !entry.launchProfile || entry.launchProfile.workspace?.memberId === memberId && !entry.launchProfile.workspace.fromMessage).map(entry => clone(entry)));
  }

  /** Structured ownership rows, including released rows needed by recovery. */
  structuredHostEntries(prepared?: RegistryFile): AgentRegistryEntry[] {
    const file = prepared ?? this.readOnlySnapshot();
    return registryRowsMatching(file, "entries", "structuredHost.kind",
      ["codex-app-server", "claude-broker", "copilot-acp", "antigravity-acp"]).map(entry => clone(entry));
  }

  diagnosticSpawnAttempt(launchId?: string, conversationId?: string): string | undefined {
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite"))
      return this.sqliteStore.spawnDiagnosticAttempt(launchId, conversationId);
    const receipts = Object.values(this.readOnlySnapshot().receipts);
    const attributed = launchId !== undefined ? receipts.find(receipt => receipt.launchId === launchId)
      : conversationId ? receipts.find(receipt => receipt.conversationId === conversationId) : undefined;
    return (attributed ? [attributed] : receipts).find(receipt => receipt.clientAttemptId?.startsWith("relay-owner-"))?.clientAttemptId ?? undefined;
  }

  /** One recovery selection, plus only the entries and replacement proofs it
      can use. Terminal history is selected by live runtime evidence. */
  spawnRecoverySnapshot(launchIds: readonly string[] = [], runtimeConversations: readonly string[] = []): RegistryFile {
    return this.readKeyed(file => {
      const selected = new Map(launchIds.map(id => [id, file.receipts[id]]));
      for (const id of runtimeConversations) {
        for (const receipt of registryRowsMatching(file, "receipts", "conversationId", conversationIdentities(file, id as ViewerConversationId))) {
          if (receipt.state === "failed" && receipt.transport !== "tmux") selected.set(receipt.launchId, receipt);
        }
      }
      const result = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
      for (const [id, receipt] of selected) {
        if (!receipt) continue;
        result.receipts[id] = clone(receipt);
        if (receipt.key) {
          const key = sessionKeyId(receipt.key);
          if (file.entries[key]) result.entries[key] = clone(file.entries[key]!);
        }
        for (const candidate of [
          ...registryRowsMatching(file, "receipts", "supersedes.conversationId", receipt.conversationId),
          ...(receipt.requestDigest ? registryRowsMatching(file, "receipts", "requestDigest", receipt.requestDigest) : []),
        ]) result.receipts[candidate.launchId] = clone(candidate);
        const launcher = receipt.launcher?.conversationId;
        if (launcher) {
          const canonical = resolveConversationAlias(file, launcher);
          if (file.memberships[canonical]) result.memberships[canonical] = clone(file.memberships[canonical]!);
          if (canonical !== launcher) result.conversationAliases[launcher] = canonical;
        }
      }
      return result;
    }, { skipColdKeyInitialization: true });
  }

  /** Selection is conservative across batches. Recovery still rereads each
      receipt and fences its current owner before any effect. */
  async prepareSpawnRecoverySnapshot(launchIds: readonly string[] = [], runtimeConversations: readonly string[] = [],
    assertActive: () => void = () => {}): Promise<RegistryFile> {
    return withViewerOperation("runtime.spawn-recovery", async () => {
      await yieldToRuntime();
      assertActive();
      const result = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
      const inputs = [
        ...[...new Set(launchIds)].map(id => ({ launch: id, conversation: undefined })),
        ...[...new Set(runtimeConversations)].map(id => ({ launch: undefined, conversation: id })),
      ];
      await forEachCooperatively(inputs, input => {
        assertActive();
        const selected = performanceSpans.sync("runtime.startup.select", () => this.spawnRecoverySnapshot(
          input.launch === undefined ? [] : [input.launch], input.conversation === undefined ? [] : [input.conversation]));
        for (const collection of ["entries", "receipts", "memberships", "conversationAliases"] as const) {
          Object.assign(result[collection], selected[collection]);
        }
      }, { batchSize: 8, timeBudgetMs: 8 });
      assertActive();
      return result;
    });
  }

  /** Only unfinished settlements are controller-active; retained failures do
      not enter the reaper's report lookups again. */
  failedSpawnReceipts(limit = 64): SpawnReceipt[] {
    const keys = this.sqliteStore?.failedLaunchRepairKeys(limit, false);
    return this.readKeyed(file => (keys ? keys.map(key => file.receipts[key]!).filter(Boolean)
      : Object.values(file.receipts).filter(row => row.state === "failed" && row.failureRepairState === "pending").slice(0, limit)).map(clone));
  }

  /** A bounded, restartable backfill. Old failures have no announcement debt.
      The release owner performs the first page at startup and the reaper
      continues it; MCP readers never migrate operator state. */
  backfillFailedLaunchReporting(limit = 64): number {
    const assertOwner = () => {
      assertStateStartupMutation(path.dirname(this.filename), "failed launch announcement backfill");
      assertStateMutationAllowed(path.dirname(this.filename));
      if (process.env.LLV_STATE_OWNER === "viewer" && (!stateMutationActivationOpen() || !viewerReleaseOwnsTraffic())) {
        throw new Error("failed launch announcement backfill requires the current Viewer release");
      }
    };
    assertOwner();
    const keys = this.sqliteStore?.failedLaunchRepairKeys(limit, true)
      ?? Object.values(this.readOnlySnapshot().receipts).filter(row => row.state === "failed" && !row.failureRepairState).slice(0, limit).map(row => row.launchId);
    if (!keys.length) return 0;
    return this.mutate(file => {
      assertOwner();
      let changed = 0;
      for (const key of keys) {
        const receipt = file.receipts[key];
        if (!receipt || receipt.state !== "failed" || receipt.failureRepairState) continue;
        receipt.failureAnnouncementSuppressed = true;
        receipt.failureReporting = { failedAt: null, lifecycle: true, notice: true, task: false };
        receipt.failureRepairState = "pending";
        changed++;
      }
      return changed;
    });
  }

  reportFailedLaunch(receipt: SpawnReceipt, options: { announce?: boolean; now?: number } = {}): void {
    const launcherId = receipt.launcher?.conversationId;
    const launcher = launcherId ? this.readKeyed(file => {
      const canonical = resolveConversationAlias(file, launcherId);
      return {
        project: file.memberships[canonical]?.find(membership => membership.kind === "orchestrator")?.containerId,
        superseded: Boolean(file.conversations[canonical]?.supersededBy),
      };
    }, { skipColdKeyInitialization: true }) : null;
    const launcherProject = launcher?.project;
    settleFailedLaunch(receipt, undefined, { ...options,
      ...(launcher?.superseded ? { announce: false } : {}),
      launcherProject, onProgress: progress => {
        this.deliveryWriteNow({ label: "spawn.failure-report", operationId: receipt.launchId }, () => this.mutate(current => {
          const row = current.receipts[receipt.launchId];
          if (!row || row.state !== "failed" || row.failureRepairState === "handled") return;
          const held = row.failureReporting;
          row.failureReporting = { ...held, failedAt: held?.failedAt ?? null,
            lifecycle: progress.lifecycle || held?.lifecycle === true,
            notice: progress.notice || held?.notice === true,
            task: progress.task || held?.task === true };
          if (progress.suppressed) row.failureAnnouncementSuppressed = true;
          if (row.failureReporting.lifecycle && row.failureReporting.notice && row.failureReporting.task) row.failureRepairState = "handled";
        }));
      },
    });
  }

  terminalizeAbandonedSpawnEntries(options: { now: number; timeoutMs: number; limit: number; paged?: boolean }): string[] {
    const store = options.paged && this.usesPagedInventory() ? this.sqliteStore : null;
    return this.mutate(file => {
      const terminalized: string[] = [];
      const candidates = store ? this.reaperKeys("starting")
        : registryKeysMatching(file, "entries", "status", "starting");
      for (const key of candidates) {
        if (terminalized.length >= options.limit) break;
        const entry = store ? store.reaperRow("entries", key) : file.entries[key];
        if (!entry || entry.status !== "starting") continue;
        const updatedAt = Date.parse(entry.updatedAt);
        if (!Number.isFinite(updatedAt) || options.now-updatedAt < options.timeoutMs
          || entry.pendingAction !== "spawn" || entry.host || entry.structuredHost || entry.structuredHostOperationId || entry.claimOwner
          || entry.structuredTerminationSurvivors?.length) continue;
        const hasReceipt = store ? store.reaperHasStartingReceipt(entry.artifactPath, entry.key)
          : registryRowsMatching(file,"receipts","artifactPath",entry.artifactPath).length > 0
          || registryRowsMatching(file,"receipts","key.sessionId",entry.key.sessionId).some(receipt => receipt.key?.engine === entry.key.engine);
        if (hasReceipt) continue;
        const current = file.entries[key]!;
        current.status = "dead";
        current.pendingAction = null;
        current.updatedAt = new Date(options.now).toISOString();
        terminalized.push(sessionKeyId(entry.key));
      }
      return terminalized;
    }, { skipColdKeyInitialization: Boolean(store), deferPendingSupersedence: Boolean(store) });
  }

  rotateSpawnCapabilityForReceipt(launchId: string): string {
    const capability = crypto.randomBytes(32).toString("base64url");
    const digest = crypto.createHash("sha256").update(capability).digest("hex");
    return this.mutate((file) => {
      const target = file.receipts[launchId];
      if (!target) throw new Error("spawn receipt is missing");
      const conversationId = resolveConversationAlias(file, target.conversationId);
      for (const receipt of registryRowsMatching(file, "receipts", "conversationId", conversationIdentities(file, conversationId))) {
        receipt.spawnCapabilityDigest = null;
        receipt.pendingSpawnCapability = null;
      }
      target.spawnCapabilityDigest = digest;
      return capability;
    });
  }

  rotateSpawnCapabilityForPath(artifactPath: string): string | null {
    /* By the path index: every host a boot re-hosts rotates, and a scan of
       every conversation per host cost a retained history seconds (#2761). */
    return this.rotateSpawnCapabilityWhere((file) => registryConversationsForPath(file, artifactPath)
      .find((candidate) => conversationOwnsPath(candidate, artifactPath))?.id ?? null)?.capability ?? null;
  }

  /** Persist a successor identity without withdrawing the serving host's.
      No plaintext capability is stored. A restarted Viewer can discard the
      operation without needing the publisher's in-memory restore callback. */
  stageSpawnCapabilityForConversation(conversationId: string, operationId: string): { capability: string; digest: string } | null {
    if (!operationId) throw new Error("migration capability operation is missing");
    const capability = crypto.randomBytes(32).toString("base64url");
    const digest = crypto.createHash("sha256").update(capability).digest("hex");
    return this.mutate((file) => {
      const owner = resolveConversationAlias(file, conversationId as ViewerConversationId);
      const conversation = file.conversations[owner];
      if (!conversation) return null;
      settleStoppedMigration(file, conversation);
      if (conversation.migration && (conversation.migration.operationId !== operationId
        || conversation.migration.phase === "committed")) {
        throw new Error("migration capability publication ownership is stale");
      }
      const receipts = registryRowsMatching(file, "receipts", "conversationId", conversationIdentities(file, owner))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      const current = receipts[0];
      if (!current) return null;
      for (const receipt of receipts) receipt.pendingSpawnCapability = null;
      current.pendingSpawnCapability = { operationId, digest };
      return { capability, digest };
    });
  }

  /** Discard only the named publication; a later launch or publication owns
      its identity even if an older host finishes cleanup afterwards. */
  discardSpawnCapabilityForOperation(operationId: string, digest?: string): void {
    this.mutate((file) => {
      for (const receipt of registryRowsMatching(file, "receipts", "pendingSpawnCapability.operationId", operationId)) {
        if (receipt.pendingSpawnCapability?.operationId === operationId
          && (digest === undefined || receipt.pendingSpawnCapability.digest === digest)) {
          receipt.pendingSpawnCapability = null;
        }
      }
    });
  }

  /** Mint a capability for a conversation's newest receipt, as a relaunch
      does. */
  rotateSpawnCapabilityForConversation(conversationId: string): {
    capability: string;
    digest: string;
  } | null {
    return this.rotateSpawnCapabilityWhere((file) => {
      const owner = resolveConversationAlias(file, conversationId as ViewerConversationId);
      return file.conversations[owner] ? owner : null;
    });
  }

  /** The one rotation: every receipt of the conversation loses its digest and
      the newest one takes the new capability's. */
  private rotateSpawnCapabilityWhere(conversationOf: (file: RegistryFile) => ViewerConversationId | null): {
    capability: string;
    digest: string;
  } | null {
    const capability = crypto.randomBytes(32).toString("base64url");
    const digest = crypto.createHash("sha256").update(capability).digest("hex");
    return this.mutate((file) => {
      const conversationId = conversationOf(file);
      if (!conversationId) return null;
      const receipts = registryRowsMatching(file, "receipts", "conversationId", conversationIdsResolvingTo(file, conversationId))
        .filter((candidate) => resolveConversationAlias(file, candidate.conversationId) === conversationId)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      const current = receipts[0];
      if (!current) return null;
      for (const receipt of receipts) {
        receipt.spawnCapabilityDigest = null;
        receipt.pendingSpawnCapability = null;
      }
      current.spawnCapabilityDigest = digest;
      return { capability, digest };
    });
  }

  /** Create or replay a client-correlated durable launch receipt. Existing
      internal callers use beginSpawn() and receive an uncorrelated receipt.
      Throws SpawnAdmissionError (#393) after durably persisting a typed
      terminal rejection receipt when the initiating origin is a denied role
      or the child would exceed the nesting-depth ceiling. */
  /** Bounded, non-blocking admission for request and controller paths. */
  async beginSpawnRequestAsync(input: SpawnRequest, guard?: () => void, options: {
    /** Absolute monotonic cutoff supplied by a caller with a persisted budget. */
    deadline?: number;
  } = {}): Promise<SpawnBeginResult> {
    const caller = input.purpose === "resume-successor" ? "resume" : "spawn";
    // One bounded admission slice; the pipeline persists its longer lane deadline.
    // Membership can need a separate state writer, so two seconds is not enough
    // to admit and then record it under load.
    const deadline = Math.min(options.deadline ?? Infinity, performance.now() + (this.writerDeadlineMs ?? 30_000));
    const busy = (label: string) => new RegistryWriterBusyError(label, this.writerHolderDetail());
    const remaining = () => Math.max(0, deadline - performance.now());
    const check = (label: string) => {
      if (performance.now() >= deadline) throw busy(label);
      guard?.();
    };
    check(`${caller} admission`);
    const written = await this.accountMutationWrite(`${caller} admission`, () => this.reserveSpawnRequest(input),
      () => check(`${caller} admission`), { waitMs: remaining() });
    if (!written.acquired) throw busy(`${caller} admission`);
    const result = written.value;
    // Only this invocation's fresh reservation is its own admission in flight.
    const inFlight = result.kind === "created" ? result.receipt.launchId : null;
    if (inFlight) spawnAdmissionsInFlight.add(inFlight);
    try {
      if (result.kind === "created" || result.kind === "replay") {
        await new Promise<void>(resolve => setImmediate(resolve));
        // Reservation is durable. Retry only its idempotent prerequisite, with
        // no registry writer held while the task store takes its own writer.
        const admission = await waitForStateLock(`${caller}.membership`, async () => {
          try {
            return await withAccountMutationLockAsync(() => {
              check(`${caller} membership`);
              return this.admitSpawnMembership(input, result);
            }, { caller: `${caller} membership`, waitMs: remaining() });
          } catch (error) {
            if (error instanceof AccountMutationBusyError) throw new StateLockDeferredError(`${caller}.membership`);
            throw error;
          }
        }, { waitMs: remaining(), subject: result.receipt.launchId });
        if (admission.ok) {
          await new Promise<void>(resolve => setImmediate(resolve));
          const recorded = await this.accountMutationWrite(`${caller} membership record`, () => {
            this.recordSpawnMembership(result.receipt, admission.taskIds);
          }, () => check(`${caller} membership record`), { waitMs: remaining() });
          if (!recorded.acquired) throw busy(`${caller} membership record`);
        }
      }
      check(`${caller} admission`);
    } catch (error) {
      // Only this invocation's fresh reservation carries dispatch custody.
      // Replays belong to their original dispatcher. Release by exact owner
      // so a later claimant or a settled host keeps its custody.
      try {
        if (result.kind === "created" && result.receipt.admissionOwner) {
          await this.deliveryWriteOrBusy({ label: `${caller} admission release`, operationId: result.receipt.launchId }, () =>
            this.releaseSpawnActuation(result.receipt.launchId, result.receipt.admissionOwner!));
        }
      } finally {
        if (inFlight) spawnAdmissionsInFlight.delete(inFlight);
      }
      throw error;
    }
    if (inFlight) spawnAdmissionsInFlight.delete(inFlight);
    return result;
  }

  private writerHolderDetail(): string {
    if (this.sqliteStore) return registryWriterDetail(this.sqliteStore.filename);
    try {
      const lock = `${this.filename}.write-lock`;
      const writer = JSON.parse(fs.readFileSync(this.lockOwnerFile(lock), "utf8")) as ProcessIdentity & { callSite?: string; acquiredAt?: number };
      return `holder=${writer.callSite ?? "legacy registry writer"} pid=${writer.pid} age=${Math.max(0, Date.now() - (writer.acquiredAt ?? fs.statSync(lock).mtimeMs))}ms`;
    } catch { return "holder=writer changed before inspection; retry admission"; }
  }

  /** Acquire each writer without waiting while the other is held. A failed
   * probe runs no mutation; its bounded retry waits outside both leases. */
  async accountMutationWrite<T>(label: string, write: () => T, guard?: () => void, options: {
    operationId?: string | null;
    correlate?: (value: T) => BlockingWaitCorrelation | null;
    waitMs?: number;
    /** Mixed account/state writers share state.sqlite with this registry.
     * Probe first, then release SQLite before their callback; account custody
     * remains held and every registry mutation still makes a zero-wait probe.
     * These callbacks must roll back or be idempotent on a deferred write. */
    releaseBeforeWrite?: boolean;
  } = {}): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const inherited = accountMutationHeld();
    const startedAt = performance.now();
    const totalWaitMs = options.waitMs ?? this.writerDeadlineMs ?? 2_000;
    const deadline = startedAt + totalWaitMs;
    let waited = false;
    let refused = false;
    let acquiredAt: number | undefined;
    let backoffMs = 5;
    let correlation: BlockingWaitCorrelation = { label, operationId: options.operationId };
    const run = async (): Promise<{ acquired: true; value: T } | { acquired: false }> => {
      try {
        for (;;) {
          let result: { acquired: true; value: T } | { acquired: false };
          try {
            result = await withAccountMutationLockAsync(() => {
              guard?.();
              // Publish one correlated wait after admission supplies its operation
              // id; individual failed probes are part of this same wait.
              const invoke = (): { acquired: true; value: T } | { acquired: false } => {
                const admittedAt = performance.now();
                // A retry or lease acquisition can finish after the cutoff.
                if (admittedAt >= deadline) return { acquired: false };
                acquiredAt = admittedAt;
                refused = false;
                return { acquired: true, value: write() };
              };
              if (options.releaseBeforeWrite) {
                const probe = this.deliveryWriteNow(correlation, () => undefined, { recordRefusal: false });
                return probe.acquired ? withWaitCorrelation(correlation, invoke) : probe;
              }
              const probe = this.deliveryWriteNow(correlation, invoke, { recordRefusal: false });
              return probe.acquired ? probe.value : probe;
            }, {
              holder: label, caller: label,
              waitMs: Math.min(ACCOUNT_MUTATION_ADMISSION_WAIT_MS, Math.max(0, deadline - performance.now())),
            });
          } catch (error) {
            const registryBusy = isRegistryWriterBusyError(error)
              || (error instanceof Error && (error as { code?: string }).code === "SQLITE_BUSY");
            if (!options.releaseBeforeWrite || !(registryBusy || error instanceof AccountMutationBusyError || stateLockDeferral(error))) throw error;
            result = { acquired: false };
          }
          if (result.acquired) {
            correlation = options.correlate?.(result.value) ?? correlation;
            return result;
          }
          refused = true;
          acquiredAt = undefined;
          if (inherited || performance.now() >= deadline) return result;
          waited = true;
          const delayMs = Math.min(Math.max(0, deadline - performance.now()), backoffMs * (0.5 + Math.random() * 0.5));
          await new Promise<void>(resolve => setTimeout(resolve, delayMs));
          backoffMs = Math.min(250, backoffMs * 2);
        }
      } finally {
        if (waited || refused) recordBlockingWait({ site: "registry-lock-async", synchronous: false,
          durationMs: (acquiredAt ?? performance.now()) - startedAt, correlation, subject: "agent-registry", refused });
      }
    };
    if (inherited) return withViewerOperation("registry.write", run);
    return withViewerOperation("registry.write", () => this.withWriterAdmissionQueue(run, totalWaitMs, () => {
      refused = true;
      recordBlockingWait({ site: "registry-lock-async", synchronous: false,
        durationMs: performance.now() - startedAt, correlation, subject: "agent-registry", refused: true });
      return { acquired: false };
    }));
  }

  private reserveSpawnRequest(input: SpawnRequest): SpawnBeginResult {
    return withAccountMutationLock(() => {
      if ((input.engine === "claude" || input.engine === "codex") && input.accountId && input.accountId !== "default") {
        /* The registry moved into state.sqlite (#1870, slice 7); its retired
           list is read through the store rather than by parsing the file. */
        if (retiredAccountIds(input.engine).has(input.accountId)) throw new Error(`${input.engine} account is retired`);
      }
      /* Main removed from Delegatus refuses the same way; an unreadable
         registry keeps Main launchable, as it always was. */
      if ((input.engine === "claude" || input.engine === "codex") && input.accountId === "default") {
        const read = readRetiredAccountIds(input.engine);
        if (read.kind === "known" && read.ids.has("default")) throw new Error(`${input.engine} account is retired`);
      }
      const result = this.mutate((file) => this.beginSpawnRequestInFile(file, input));
      if (result.kind === "rejected") throw new SpawnAdmissionError(result.receipt, result.receipt.rejection!);
      if (result.kind === "replay" && result.receipt.rejection) {
        throw new SpawnAdmissionError(result.receipt, result.receipt.rejection);
      }
      return result;
    });
  }

  private admitSpawnMembership(input: SpawnRequest, result: Extract<SpawnBeginResult, { kind: "created" | "replay" }>) {
    return admitReservedLaunch(input, result.receipt, (reason) => {
      if (result.kind !== "created") return;
      if (input.transport === "structured") this.failStructuredSpawn(result.receipt.launchId, reason, { announce: false });
      else this.failSpawn(result.receipt.launchId, reason);
    }, { ...productionLaunchMembershipPorts, retainedTaskIds: ids => proactiveConversationTaskIds(ids, this), executionContext: id => proactiveConversationContext(id, this) });
  }

  beginSpawnRequest(input: SpawnRequest): SpawnBeginResult {
    const result = this.reserveSpawnRequest(input);
    /* Canonical task membership (#1586): the receipt is the last shared step
       before any launch path actuates, and every caller has passed its own
       admission checks to get here. Membership is committed with the reserved
       identity now; a membership the task store cannot record retires the
       fresh receipt and aborts the launch. A replay converges on the first
       admission's task. */
    if (result.kind === "created" || result.kind === "replay") {
      const admission = this.admitSpawnMembership(input, result);
      if (admission.ok) this.recordSpawnMembership(result.receipt, admission.taskIds);
    }
    return result;
  }

  /** Recovery may replace a task deleted while the launch waited. Persist the
      newly admitted targets before execution or failure reporting can resume. */
  async admitRecoveredLaunch(receipt: SpawnReceipt): Promise<void> {
    const admission = admitRecoveredLaunch(receipt, { ...productionLaunchMembershipPorts,
      retainedTaskIds: ids => proactiveConversationTaskIds(ids, this), executionContext: id => proactiveConversationContext(id, this) });
    if (admission.ok) await this.deliveryWriteOrBusy({ label: "spawn.membership", operationId: receipt.launchId }, () =>
      this.recordSpawnMembership(receipt, admission.taskIds));
  }

  private recordSpawnMembership(receipt: SpawnReceipt, taskIds: string[]): void {
    const invented = loadTasksByIds(new Set(taskIds)).filter(task => task.proactive).map(task => task.id);
    this.mutate(file => {
      const row = file.receipts[receipt.launchId];
      if (!row) throw new Error("admitted launch receipt is unavailable");
      if (new Set([...row.proactiveTaskIds ?? [], ...invented]).size > 128) throw new Error("retained proactive task authority exceeds its bound");
      row.membershipAdmitted = true;
      if (invented.length || row.proactiveTaskIds?.length) row.proactiveTaskIds = [...new Set([...row.proactiveTaskIds ?? [], ...invented])];
      if (row.failureReporting) row.failureReporting.taskIds = [...taskIds];
    });
    receipt.membershipAdmitted = true;
    if (invented.length || receipt.proactiveTaskIds?.length) receipt.proactiveTaskIds = [...new Set([...receipt.proactiveTaskIds ?? [], ...invented])];
    if (receipt.failureReporting) receipt.failureReporting.taskIds = [...taskIds];
  }

  /** Terminalize only a reservation whose task membership never committed and
      which has no host binding. The state check and owner release are one CAS.
      With `fenceLiveAdmission`, a reservation whose admission may still be
      committing its membership ({@link spawnReceiptAdmissionLive}) is kept, so
      that launch admits or fails by itself. */
  retireUnconsumedSpawn(clientAttemptId: string, reason: string, options: { fenceLiveAdmission?: boolean } = {}): boolean {
    return this.mutate((file) => {
      const receipt = registryRowsMatching(file, "receipts", "clientAttemptId", clientAttemptId)[0];
      if (!receipt || receipt.membershipAdmitted !== false || receipt.state !== "starting" || receipt.key || receipt.pane) return false;
      if (options.fenceLiveAdmission && spawnReceiptAdmissionLive(receipt, this.ownerAlive)) return false;
      receipt.state = "failed";
      receipt.error = reason;
      markFailedLaunchReporting(receipt, false);
      receipt.admissionOwner = null;
      terminalizeFailedSpawnDeliveriesInFile(file, receipt.launchId);
      return true;
    });
  }

  /** A reservation whose membership committed but whose dispatch custody is
      gone: still `starting`, never bound to a host, no queued payload a
      reaper owns, and no live admission owner. Only a same-key spawn replay
      can claim it again; nothing else ever dispatches it. */
  spawnReceiptDispatchStranded(receipt: SpawnReceipt): boolean {
    return spawnReceiptStranded(receipt, this.ownerAlive);
  }

  /** See {@link spawnReceiptAdmissionLive}. */
  spawnReceiptAdmissionLive(receipt: SpawnReceipt): boolean {
    return spawnReceiptAdmissionLive(receipt, this.ownerAlive);
  }

  /** Terminalize a stranded reservation under one compare-and-set, so a
      replay that claimed it in the meantime keeps its launch. */
  retireStrandedSpawn(clientAttemptId: string, reason: string): boolean {
    return this.mutate((file) => {
      const receipt = registryRowsMatching(file, "receipts", "clientAttemptId", clientAttemptId)[0];
      if (!receipt || !spawnReceiptStranded(receipt, this.ownerAlive)) return false;
      receipt.state = "failed";
      receipt.error = reason;
      markFailedLaunchReporting(receipt, false);
      receipt.admissionOwner = null;
      terminalizeFailedSpawnDeliveriesInFile(file, receipt.launchId);
      return true;
    });
  }

  private beginSpawnRequestInFile(
    file: RegistryFile,
    input: SpawnRequest,
  ): SpawnBeginResult | { kind: "rejected"; receipt: SpawnReceipt } {
    {
      const conversationId = input.conversationId ? resolveConversationAlias(file, input.conversationId) : null;
      let parentConversationId = input.parentConversationId ? resolveConversationAlias(file, input.parentConversationId) : null;
      const reviewsConversationId = input.reviewsConversationId ? resolveConversationAlias(file, input.reviewsConversationId) : null;
      const role = typeof input.role === "string" && input.role.trim() ? input.role.trim() : null;
      /* Container-origin reviewer stages review their stage diff; membership
         rows identify the subject, so the review edge needs no target id. */
      if (role === "reviewer" && !reviewsConversationId && input.origin?.kind !== "container") {
        throw new Error("reviewer spawn requires reviewsConversationId");
      }
      if (reviewsConversationId && role !== "reviewer") throw new Error("reviewsConversationId requires reviewer role");
      const explicitProject = input.explicitProject == null ? null : validExplicitProject(input.explicitProject);
      if (input.explicitProject != null && !explicitProject) throw new Error("explicit project is not a valid project key");
      const supersedes = input.supersedes ? resolveConversationAlias(file, input.supersedes) : null;
      if (supersedes) {
        if (!file.conversations[supersedes]) throw new Error("supersedence predecessor is unknown");
        if (conversationId === supersedes) throw new Error("a conversation cannot supersede itself");
      }
      const existingConversation = conversationId ? file.conversations[conversationId] : null;
      if (input.purpose && input.purpose !== "launch" && existingConversation) {
        const edge = file.lineageEdges[existingConversation.id];
        if (edge?.source === "viewer-spawn" && edge.parentConversationId) {
          const recordedParentId = resolveConversationAlias(file, edge.parentConversationId);
          if (parentConversationId && parentConversationId !== recordedParentId) {
            throw new Error("successor parent contradicts the recorded lineage");
          }
          parentConversationId = recordedParentId;
        }
      }
      const requestedTitle = input.launchProfile?.title;
      const existingAttempt = input.clientAttemptId
        ? registryRowsMatching(file,"receipts","clientAttemptId",input.clientAttemptId)[0]
        : null;
      const requestedProfile = emptyLaunchProfile({
        cwd: input.cwd,
        ...(input.launchProfile ?? {}),
        /* A replay that omits title keeps the admitted name before deriving a
           fresh one; an explicit title still participates in compatibility. */
        title: durableSemanticTitle(requestedTitle) ?? (requestedTitle == null
          ? durableSemanticTitle(existingAttempt?.launchProfile.title) ?? firstMeaningfulPromptLine(input.launchDisplay?.prompt, 80)
          : null),
        ...(explicitProject ? { project: explicitProject } : {}),
        parentConversationId,
      });
      const currentProfile = existingConversation?.generations.at(-1)?.launchProfile;
      /* A role's read-only boundary is recorded with every launch and every
         resume, before a host reads the profile. */
      const profile = readOnlyRoleProfile(existingConversation?.agentRole ?? role, input.engine,
        input.purpose === "resume-successor" && currentProfile
          ? mergeResumeLaunchProfile(currentProfile, requestedProfile)
          : requestedProfile);
      /* Reviewer/verifier conversations never regain native multi-agent
         tooling (#393): the sticky-true resume merge and any historically
         corrupted profile are both overridden here, so restart adoption and
         resume successors re-derive their launch flags from a denying profile. */
      if (isSpawnDeniedRole(existingConversation?.agentRole)) profile.allowSubagents = false;
      const memoryRole = existingConversation?.agentRole ?? role;
      const designatedSeatMembership = (file.memberships[existingConversation?.id ?? ""] ?? []).find((row) => row.kind === "orchestrator"
        && row.role === memoryRole) ?? null;
      const memoryProject = designatedSeatMembership?.containerId
        ?? explicitProject ?? existingConversation?.projectOwnership?.project ?? profile.project;
      if (profile.startContext?.clean) {
        profile.cleanMemory = true;
        delete profile.learnedRules;
        if (profile.startContext.role && memoryProject) {
          profile.learnedRules = { project: memoryProject, roleId: profile.startContext.role };
        }
      } else if (designatedSeatMembership && memoryProject
        && (memoryRole === "orchestrator" || memoryRole === "maintainer" || memoryRole === "legatus")) {
        /* Designation is an explicit role transition. A conversation adopted
           from a stage must shed that stage's selector and clean-memory flag.
           The role label alone is insufficient: pipeline stages may use the
           orchestrator role while retaining their clean-memory fence. */
        profile.cleanMemory = false;
        profile.learnedRules = { project: memoryProject, roleId: memoryRole };
      } else if (roleIsClean(memoryRole)) {
        profile.cleanMemory = true;
      } else if ((memoryRole === "orchestrator" || memoryRole === "maintainer" || memoryRole === "legatus")
        && !profile.cleanMemory && !profile.learnedRules && memoryProject) {
        profile.learnedRules = { project: memoryProject, roleId: memoryRole };
      } else if (!designatedSeatMembership && !memoryRole) {
        /* The operator's own root conversation reads project and machine rules
           while Delegatus memory is on; set at spawn, re-derived on resume.
           A new launch proves the root by its operator origin, a successor by
           its durable record (memory-source-switch.md §3.3). */
        const operatorRoot = existingConversation
          ? input.purpose !== undefined && input.purpose !== "launch" && operatorRootConversation({
            operatorOrigin: existingConversation.operatorOrigin === true,
            agentRole: existingConversation.agentRole, parentConversationId,
            delegationDepth: existingConversation.delegationDepth, memberships: file.memberships[existingConversation.id] ?? [] })
          : operatorRootConversation({ operatorOrigin: input.origin?.kind === "operator",
            agentRole: role, parentConversationId, delegationDepth: 0, memberships: input.memberships ?? [] });
        applyOperatorMemorySelector(profile, memoryProject, operatorRoot);
      }
      /* A delegated conversation never acquires a plugin grant (#687): a role
         preset or a lineage parent denies it on resume, successor and restart
         adoption alike, whatever a stored or requested profile claims. */
      if (existingConversation?.agentRole || parentConversationId) profile.plugins = [];
      if (existingConversation && existingConversation.engine !== input.engine) {
        throw new Error("spawn conversation ownership is invalid");
      }
      settleStoppedMigration(file, existingConversation ?? undefined);
      if (input.purpose === "resume-successor" && existingConversation && !resumeCanRebaseMigration(existingConversation.migration)) {
        throw new Error("conversation migration prevents resume succession");
      }
      if (input.clientAttemptId) {
        const existing = existingAttempt;
        if (existing) {
          const existingTitle = durableSemanticTitle(existing.launchProfile.title);
          const requestedTitle = durableSemanticTitle(profile.title);
          const titleCompatible = !existingTitle || !requestedTitle || existingTitle === requestedTitle;
          const compatible = existing.mcpDispatchId === input.mcpDispatchId
            && existing.requestDigest === (input.requestDigest ?? null)
            && existing.engine === input.engine
            && existing.cwd === input.cwd
            && existing.transport === (input.transport ?? null)
            && existing.accountPin === (input.accountPin === true)
            && existing.explicitProject === explicitProject
            && (existing.supersedes?.conversationId ?? null) === supersedes
            && existing.launchProfile.permissionMode === profile.permissionMode
            && titleCompatible;
          if (compatible && !existingTitle && requestedTitle) {
            existing.launchProfile.title = requestedTitle;
            const existingConversationId = resolveConversationAlias(file, existing.conversationId);
            const titledConversation = file.conversations[existingConversationId];
            if (titledConversation) {
              const ownedPaths = new Set(titledConversation.generations.map((generation) => generation.path));
              for (const generation of titledConversation.generations) {
                if (!durableSemanticTitle(generation.launchProfile.title)) generation.launchProfile.title = requestedTitle;
              }
              for (const entry of Object.values(file.entries)) {
                if (ownedPaths.has(entry.artifactPath) && entry.launchProfile && !durableSemanticTitle(entry.launchProfile.title)) {
                  entry.launchProfile.title = requestedTitle;
                }
              }
              for (const receipt of registryReceiptsForConversation(file, existingConversationId)) {
                if (resolveConversationAlias(file, receipt.conversationId) === existingConversationId
                  && !durableSemanticTitle(receipt.launchProfile.title)) {
                  receipt.launchProfile.title = requestedTitle;
                }
              }
              titledConversation.updatedAt = now();
              file.conversationRevision[titledConversation.engine] += 1;
            }
          }
          return { kind: compatible ? "replay" : "conflict", receipt: clone(existing) };
        }
      }
      if (!durableSemanticTitle(profile.title)) throw new Error(SPAWN_TITLE_REQUIRED_ERROR);
      /* Origin admission (#393): reviewer isolation and bounded nesting run
         inside the same mutation that writes the receipt, so no call site —
         present or future MCP — can race or bypass it. Successor purposes are
         identity-preserving relaunches, not child launches, and are exempt. */
      const purpose = input.purpose ?? "launch";
      const successorIdentity = purpose !== "launch" || input.origin?.kind === "successor";
      const resolvedOrigin = !successorIdentity && input.origin ? resolveSpawnOrigin(file, input.origin) : null;
      const childDepth = successorIdentity
        ? existingConversation?.delegationDepth ?? null
        : resolvedOrigin ? resolvedOrigin.depth + 1 : 0;
      const childRole = successorIdentity ? existingConversation?.agentRole ?? null : role;
      /* Same rule as the plugin grant above, for the MCP grant (#739), decided
         from the very evidence this receipt is about to record: the role preset,
         the lineage parent, the admitted delegation depth and — for a genuinely
         new launch — the request origin, so an `external` origin that resolves
         to no parent is still not an operator root. Deciding it HERE rather than
         from the requested profile means the grant on the receipt and the origin
         stamped beside it can never disagree, and every later re-decision of
         that row is idempotent. A successor or resume relaunch carries the
         conversation's own identity, so its `successor` origin must not be
         mistaken for a fresh delegation signal. */
      const launchOrigin = purpose === "launch" && input.origin && input.origin.kind !== "successor"
        ? { kind: input.origin.kind }
        : undefined;
      const seatParent = parentConversationId ? file.conversations[parentConversationId] : null;
      const seatParentProfile = seatParent?.generations.at(-1)?.launchProfile;
      const inheritedTelegramSeatGrant = successorIdentity && existingConversation
        ? storedTelegramSeatGrantFor(file, existingConversation.id, this.mcpGrantPolicy)
        : false;
      const telegramSeatGrant = (input.telegramSeatGrant === true || inheritedTelegramSeatGrant)
        && !profile.workspace
        && seatParent?.agentRole === "orchestrator"
        && seatParent.delegationDepth === 0
        && seatParentProfile?.parentConversationId == null
        && !seatParentProfile?.workspace
        && seatParentProfile?.mcpServers.includes("telegram") === true;
      profile.mcpServers = mcpServersForStoredSession({
        origin: launchOrigin,
        parentConversationId: parentConversationId ?? profile.parentConversationId,
        agentRole: childRole,
        delegationDepth: childDepth,
        requested: profile.mcpServers,
        telegramSeatGrant,
        workspaceBound: Boolean(profile.workspace),
      }, this.mcpGrantPolicy);
      let rejection: SpawnRejection | null = null;
      if (resolvedOrigin) {
        const maxDepth = loadSpawnNestingPolicy().maxAgentNestingDepth;
        if (isSpawnDeniedRole(resolvedOrigin.role)) {
          rejection = {
            code: "reviewer_origin_spawn",
            origin: resolvedOrigin,
            requestedRole: role,
            childDepth: childDepth ?? 0,
            maxDepth,
            guidance: reviewerOriginSpawnGuidance(resolvedOrigin.role),
            rejectedAt: now(),
          };
        } else if (childDepth !== null && childDepth > maxDepth) {
          rejection = {
            code: "nesting_depth_exceeded",
            origin: resolvedOrigin,
            requestedRole: role,
            childDepth,
            maxDepth,
            guidance: nestingDepthGuidance(childDepth, maxDepth),
            rejectedAt: now(),
          };
        }
      }
      if (!rejection && input.liveChildrenCap !== undefined) {
        if (!Number.isInteger(input.liveChildrenCap) || input.liveChildrenCap < 1) throw new Error("liveChildrenCap must be a positive integer");
        if (!parentConversationId) throw new Error("liveChildrenCap requires parentConversationId");
        if (liveViewerChildCount(file, parentConversationId) >= input.liveChildrenCap) {
          throw new SpawnChildLimitError(parentConversationId, input.liveChildrenCap);
        }
      }
      if (conversationId && input.spawnCapabilityDigest) {
        for (const existing of registryReceiptsForConversation(file, conversationId)) {
          if (resolveConversationAlias(file, existing.conversationId) === conversationId) {
            existing.spawnCapabilityDigest = null;
            existing.pendingSpawnCapability = null;
          }
        }
      }
      const createdAt = now();
      // Preserve related authority at reservation, before membership can wait
      // or recovery can lose the request's reviewer/parent selectors.
      const retainedTaskIds = [...new Set([conversationId, parentConversationId, reviewsConversationId].filter((id): id is ViewerConversationId => !!id)
        .flatMap(id => registryReceiptsForConversation(file, id).flatMap(row => row.failureReporting?.taskIds ?? [])))];
      const receipt: SpawnReceipt = {
        launchId: crypto.randomUUID(),
        ...(!parentConversationId && !conversationId && !rejection && input.origin?.kind === "operator" && input.operatorLaunchWakeProject
          ? { operatorLaunchWake: { project: input.operatorLaunchWakeProject, state: "reserved" } } : {}),
        clientAttemptId: input.clientAttemptId ?? null,
        ...(purpose === "launch" && input.workerProject ? { workerProject: input.workerProject, workerAuthority: input.workerAuthority } : {}),
        ...(purpose === "launch" && input.mcpDispatchId !== undefined ? { mcpDispatchId: input.mcpDispatchId } : {}),
        ...(input.scheduledCleanerRunId && input.scheduledCleanerRunId === input.clientAttemptId
          ? { scheduledCleanerRunId: input.scheduledCleanerRunId } : {}),
        requestDigest: input.requestDigest ?? null,
        pendingOrchestratorSeatIdentity: null,
        transport: input.transport ?? null,
        admissionOwner: input.transport === "structured" || input.ownStartingActuation === true
          ? captureProcessIdentity(process.pid)
          : null,
        spawnCapabilityDigest: typeof input.spawnCapabilityDigest === "string" && /^[0-9a-f]{64}$/.test(input.spawnCapabilityDigest)
          ? input.spawnCapabilityDigest
          : null,
        viewerMcpTransport: null,
        pendingSpawnCapability: null,
        conversationId: conversationId ?? `conversation_${crypto.randomUUID()}`,
        purpose: input.purpose ?? "launch",
        supersedes: supersedes ? { conversationId: supersedes, reason: input.supersedesReason ?? "recovery-spawn" } : null,
        resumeSourcePath: input.purpose === "resume-successor" ? existingConversation?.generations.at(-1)?.path ?? null : null,
        pathCorrelation: input.engine === "codex" && (input.purpose ?? "launch") === "launch"
          ? { cwd: input.cwd, startedAt: createdAt }
          : null,
        engine: input.engine,
        cwd: input.cwd,
        accountId: input.accountId ?? null,
        accountPin: input.accountPin === true,
        parentConversationId,
        parentSource: parentConversationId
          && (input.parentSource === "explicit" || input.parentSource === "inferred-caller")
          ? input.parentSource
          : null,
        telegramSeatGrant,
        deployGrant: !rejection && !conversationId && purpose === "launch" && childRole === "deployer" && input.deployGrant
          ? normalizeDeployerGrant({
            ...input.deployGrant,
            issuedAt: createdAt,
            expiresAt: new Date(Date.parse(createdAt) + DEPLOYER_GRANT_TTL_MS).toISOString(),
          })
          : null,
        createdAt,
        ...(profile.workspace && !profile.workspace.fromMessage
          ? { memberRevocationId: memberLaunchRevocationId(profile.workspace.memberId) } : {}),
        state: rejection ? "failed" : "starting",
        artifactPath: rejection ? null : input.expectedArtifactPath ?? null,
        artifactLifecycle: "pending",
        key: null,
        pane: null,
        verifiedHost: null,
        target: null,
        completionMode: null,
        error: rejection ? rejection.guidance : null,
        agentRole: childRole,
        delegationDepth: childDepth,
        rejection,
        membershipAdmitted: false,
        failureReporting: { failedAt: rejection ? createdAt : null, lifecycle: false, notice: false, task: false,
          ...(retainedTaskIds.length ? { taskIds: retainedTaskIds } : {}) },
        ...(rejection ? { failureAnnouncementSuppressed: true as const, failureRepairState: "handled" as const } : {}),
        launchProfile: profile,
        explicitProject,
        launchDisplay: normalizeLaunchDisplay(input.launchDisplay),
        queuedPinnedSpawn: null,
        /* A structured launch ends its turns in the runtime journal, which
           is where a notice is owed from. */
        launcher: purpose === "launch" && input.transport === "structured" ? normalizeSpawnLauncher(input.launcher) : null,
        ...(purpose === "launch" && input.origin?.kind === "operator" ? { operatorOrigin: true as const } : {}),
      };
      file.receipts[receipt.launchId] = receipt;
      /* A rejected launch persists exactly one terminal receipt: no lineage
         edge, no membership, no conversation record, no process (#393). */
      if (rejection) return { kind: "rejected", receipt: clone(receipt) };
      if (receipt.accountId && (receipt.engine === "claude" || receipt.engine === "codex")) {
        const route = file.engineRouting[receipt.engine];
        const at = Date.parse(createdAt);
        const recent = Object.entries(route.recentLaunches ?? {}).filter(([, time]) => time <= at && at - time < RECENT_LAUNCH_MS);
        route.recentLaunches = { ...Object.fromEntries(recent), [receipt.accountId]: at };
      }
      if (input.retireStageWriter) {
        const prior = input.retireStageWriter;
        prior.assertCurrent();
        const conversation = supersedes && file.conversations[supersedes];
        const generation = conversation?.generations.at(-1);
        const entry = file.entries[sessionKeyId({ engine: "codex", sessionId: prior.sessionId })];
        if (!conversation || conversation.engine !== "codex" || conversation.supersededBy
          || input.supersedesReason !== "stage-retry" || generation?.id !== prior.sessionId || generation.path !== prior.path
          || !entry || entry.artifactPath !== prior.path || entry.structuredHostOperationId !== prior.launchId
          || entry.pendingAction || entry.claimOwner || entry.host || (conversation.migration && !["committed", "rolled-back"].includes(conversation.migration.phase))
          || conversationIdsResolvingTo(file, conversation.id).some(id =>
            registryOpenDeliveryKeys(file, id, ["held", "assigned", "delivery-uncertain"], "", 1).length
            || registryRowsMatching(file, "receipts", "conversationId", id).some(other =>
              !["failed", "completed", "conflicted"].includes(other.state)))) {
          throw new Error("refused stage host ownership changed before successor reservation");
        }
        entry.structuredWriterRetired = true;
        entry.updatedAt = createdAt;
      }
      if (receipt.parentConversationId && receipt.parentConversationId !== receipt.conversationId) {
        const existingLineage = input.purpose === "resume-successor"
          ? file.lineageEdges[receipt.conversationId]
          : null;
        if (existingLineage && existingLineage.childConversationId === receipt.conversationId) {
          const existingParentConversationId = resolveConversationAlias(file, existingLineage.parentConversationId);
          if (existingParentConversationId !== receipt.conversationId) {
            /* A resume creates a fresh receipt for an existing conversation.
               Its edge records durable relationship metadata, while child
               generation evidence changes only when that receipt settles. */
            file.lineageEdges[receipt.conversationId] = {
              ...existingLineage,
              childConversationId: receipt.conversationId,
              parentConversationId: existingParentConversationId,
              reviewsConversationId: existingLineage.reviewsConversationId
                ? resolveConversationAlias(file, existingLineage.reviewsConversationId)
                : null,
            };
          }
        } else {
          file.lineageEdges[receipt.conversationId] = {
            childConversationId: receipt.conversationId,
            parentConversationId: receipt.parentConversationId,
            childSessionKey: null,
            parentSessionKey: input.parentSessionKey ?? null,
            childArtifactPath: null,
            parentArtifactPath: input.parentArtifactPath ?? null,
            kind: reviewsConversationId || role === "reviewer" ? "review" : "spawn",
            role,
            reviewsConversationId,
            source: "viewer-spawn",
            evidence: { launchId: receipt.launchId, clientAttemptId: receipt.clientAttemptId,
              parentSource: receipt.parentSource, telegramSeatGrant: receipt.telegramSeatGrant === true },
            createdAt: receipt.createdAt,
          };
        }
      }
      for (const membership of input.memberships ?? []) {
        recordMembership(file, receipt.conversationId, membership, receipt.createdAt);
      }
      return { kind: "created", receipt: clone(receipt) };
    }
  }

  /** Upgrade only the launch still owned by this replay. The caller derives
      the project from the durable directory, never from replay parameters. */
  upgradeWorkerDestination(previous: SpawnReceipt, project: string, authority?: string): SpawnReceipt {
    return this.mutate(file => {
      const current = file.receipts[previous.launchId];
      if (!current?.launcher || current.purpose !== "launch" || current.state !== "starting"
        || current.key || current.hostSetupStartedAt || current.cwd !== previous.cwd
        || current.queuedPinnedSpawn?.spec.cwd !== current.cwd || current.explicitProject !== previous.explicitProject
        || current.launcher.conversationId !== previous.launcher?.conversationId || current.conversationId !== previous.conversationId
        || !current.admissionOwner || !previous.admissionOwner || !sameRecordedProcessIdentity(current.admissionOwner, previous.admissionOwner))
        throw new Error("worker launch changed during upgrade");
      if (!current.workerProject) {
        current.workerProject = project;
        if (authority) current.workerAuthority = authority;
      }
      return clone(current);
    });
  }

  /** A delayed admission callback cannot overwrite a successor's launch. */
  recordWorkerDecision(previous: SpawnReceipt, decision: { grant?: WorkerGrant; hold?: WorkerHold }, time: number): SpawnReceipt {
    return this.mutate(file => {
      const current = file.receipts[previous.launchId];
      if (!current) throw new Error("worker receipt missing");
      const queue = current.queuedPinnedSpawn;
      if (!queue || current.state !== "starting" || current.key || current.hostSetupStartedAt
        || !current.admissionOwner || !previous.admissionOwner || !sameRecordedProcessIdentity(current.admissionOwner, previous.admissionOwner)
        || current.workerProject !== previous.workerProject || current.conversationId !== previous.conversationId) return clone(current);
      if (decision.hold) {
        current.workerHold = decision.hold;
        delete current.workerGrant;
        queue.retryAt = decision.hold.retryAfter;
        current.admissionOwner = null;
      } else if (decision.grant) {
        current.workerGrant = decision.grant;
        if (current.workerHold && queue.admissionDeadlineAt) {
          queue.admissionDeadlineAt = new Date(time + DEPLOY_ADMISSION_BUDGET_MS).toISOString();
        }
        delete current.workerHold;
      }
      return clone(current);
    });
  }

  /** Atomically adopts a structured receipt whose pre-host owner exited.
      A live owner keeps responsibility for its process-local deferred work. */
  claimStartingStructuredSpawn(launchId: string): { claimed: boolean; receipt: SpawnReceipt } {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      const unbound = receipt.state === "starting" && !receipt.key && !receipt.pane;
      if (receipt.transport !== "structured" || !unbound || receipt.hostSetupStartedAt) {
        return { claimed: false, receipt: clone(receipt) };
      }
      if (receipt.admissionOwner && this.ownerAlive(receipt.admissionOwner)) {
        return { claimed: false, receipt: clone(receipt) };
      }
      // A previous release may have queued both copies before role restrictions
      // existed. Apply them atomically before handing either copy to a new owner.
      const queued = receipt.queuedPinnedSpawn;
      if (queued) {
        receipt.launchProfile = readOnlyRoleProfile(receipt.agentRole, receipt.engine, receipt.launchProfile);
        queued.spec.launchProfile = readOnlyRoleProfile(receipt.agentRole, receipt.engine, queued.spec.launchProfile);
      }
      receipt.admissionOwner = captureProcessIdentity(process.pid);
      return { claimed: true, receipt: clone(receipt) };
    });
  }

  /** Atomically publishes or refreshes every durable part of a queued launch,
      including the card's deadline copy. A crash can therefore expose either
      the prior complete queue or the next complete queue, never a title-only
      receipt that pretends to be recoverable. */
  queuePinnedSpawn(
    launchId: string,
    queued: QueuedPinnedSpawn,
    queuedTitle: string,
  ): SpawnReceipt {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      const normalized = normalizeQueuedPinnedSpawn(queued, this.mcpGrantPolicy);
      if (!normalized
        || (receipt.transport !== "structured" && receipt.transport !== "tmux")
        || receipt.state !== "starting"
        || receipt.key
        || receipt.pane
        || (!receipt.accountPin && !(receipt.transport === "structured" && normalized.admissionDeadlineAt))
        || !receipt.accountId
        || normalized.accountId !== receipt.accountId
        || normalized.spec.engine !== receipt.engine
        || normalized.spec.cwd !== receipt.cwd) {
        throw new Error("queued pinned spawn payload conflicts with its durable receipt");
      }
      // Admission derived the memory selector after the CLI spec was built.
      // Queue release restores the spec, so keep that same admitted profile.
      if (receipt.launchProfile.startContext) {
        normalized.spec.launchProfile = { ...receipt.launchProfile, title: normalized.spec.launchProfile.title };
      }
      // The queued spec becomes the recorded profile once the launch leaves the queue.
      if (normalized.spec.launchProfile) {
        normalized.spec.launchProfile = readOnlyRoleProfile(receipt.agentRole, receipt.engine, normalized.spec.launchProfile);
      }
      receipt.queuedPinnedSpawn = normalized;
      if (receipt.operatorLaunchWake?.state === "reserved") receipt.operatorLaunchWake.state = "pending";
      receipt.launchProfile = emptyLaunchProfile({ ...receipt.launchProfile, title: queuedTitle }, this.mcpGrantPolicy);
      return clone(receipt);
    });
  }

  pendingOperatorLaunchWakes(limit: number): { launchId: string; conversationId: string; project: string }[] {
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) {
      return this.sqliteStore.pendingOperatorLaunchWakes(limit);
    }
    // The deprecated JSON backends already read the snapshot into memory.
    return this.readKeyed(file => Object.values(file.receipts)
      .filter(receipt => receipt.operatorLaunchWake?.state === "pending")
      .slice(0, limit)
      .map(receipt => ({ launchId: receipt.launchId, conversationId: receipt.conversationId, project: receipt.operatorLaunchWake!.project })));
  }

  async recordOperatorLaunchWakes(launchIds: readonly string[], waitDeadlineAt?: number): Promise<void> {
    await this.deliveryWriteOrBusy({ label: "registry.recordOperatorLaunchWakes", waitDeadlineAt }, () => this.mutate(file => {
      for (const id of launchIds) {
        const wake = file.receipts[id]?.operatorLaunchWake;
        if (wake?.state === "pending") wake.state = "recorded";
      }
    }));
  }

  /** Defer unbound work and release its lease atomically. A later owner wins. */
  deferStructuredSpawnAdmission(launchId: string, owner: ProcessIdentity, now: number, reason: string): boolean {
    return this.mutate(file => {
      const receipt = file.receipts[launchId];
      const queued = receipt?.queuedPinnedSpawn;
      if (!queued?.admissionDeadlineAt || receipt.transport !== "structured"
        || receipt.state !== "starting" || receipt.key || receipt.pane
        || !receipt.admissionOwner || !sameRecordedProcessIdentity(receipt.admissionOwner, owner)
        || Date.parse(queued.admissionDeadlineAt) <= now) return false;
      queued.retryAt = new Date(Math.min(now + 250, Date.parse(queued.admissionDeadlineAt))).toISOString();
      queued.lastAdmissionError = reason.slice(0, 240);
      receipt.admissionOwner = null;
      return true;
    });
  }

  /** The acknowledged runtime command now holds the payload. Retire admission
      replay before host setup can create an engine whose cleanup is uncertain. */
  beginStructuredHostSetup(launchId: string, owner: ProcessIdentity, startedAt: number): void {
    this.mutate(file => {
      const receipt = file.receipts[launchId];
      if (!receipt || receipt.state !== "starting" || receipt.key || receipt.pane
        || !receipt.admissionOwner || !sameRecordedProcessIdentity(receipt.admissionOwner, owner)
        || receipt.hostSetup?.phase === "executing" && !receipt.hostSetup.cleanupConfirmed) {
        throw new Error("structured spawn admission ownership changed");
      }
      if (receipt.queuedPinnedSpawn?.admissionDeadlineAt) {
        receipt.launchProfile = emptyLaunchProfile({
          ...receipt.launchProfile,
          title: receipt.queuedPinnedSpawn.spec.launchProfile?.title,
        }, this.mcpGrantPolicy);
        receipt.queuedPinnedSpawn = null;
      }
      receipt.hostSetupStartedAt = new Date(startedAt).toISOString();
      receipt.hostSetup = { phase: "preparing", processes: [] };
    });
  }

  /** Boot adoption owns native setup until its first durable host checkpoint.
      The old generation's process is not evidence of the replacement's exit. */
  beginStructuredHostAdoption(launchId: string, key: SessionKey, owner: ProcessIdentity, claimEpoch: number): void {
    this.mutate(file => {
      const receipt = file.receipts[launchId];
      const entry = file.entries[sessionKeyId(key)];
      if (!receipt || !receipt.key || sessionKeyId(receipt.key) !== sessionKeyId(key)
        || entry?.claimOwner !== structuredClaimOwner(owner) || entry.claimEpoch !== claimEpoch
        || entry.structuredHost?.writerClaimEpoch !== claimEpoch
        || receipt.hostSetup?.adoptionClaimEpoch !== undefined && !receipt.hostSetup.cleanupConfirmed)
        throw new Error("structured adoption custody changed");
      assertMemberLaunchAllowed(receipt);
      receipt.admissionOwner = clone(owner);
      receipt.hostSetupStartedAt = now();
      receipt.hostSetup = { phase: "preparing", processes: [], adoptionClaimEpoch: claimEpoch };
    });
  }

  completeStructuredHostAdoption(launchId: string, owner: ProcessIdentity): void {
    this.mutate(file => {
      const receipt = file.receipts[launchId];
      const entry = receipt?.key ? file.entries[sessionKeyId(receipt.key)] : null;
      if (!receipt?.admissionOwner || !sameRecordedProcessIdentity(receipt.admissionOwner, owner)
        || receipt.hostSetup?.adoptionClaimEpoch !== entry?.claimEpoch
        || entry?.claimOwner !== structuredClaimOwner(owner) || !entry.structuredHost?.process)
        throw new Error("structured adoption checkpoint is unavailable");
      delete receipt.hostSetup;
      receipt.admissionOwner = null;
    });
  }

  /** Synchronous, non-waiting writers at the native exec boundary. An
      unavailable writer refuses exec; no lock wait may hide a new child. */
  recordStructuredHostSetup(launchId: string, owner: ProcessIdentity, native?: ProcessIdentity): void {
    if (native) normalizeStructuredTerminationSurvivors([native]);
    const written = this.deliveryWriteNow({ label: "spawn.setup-custody", operationId: launchId }, () => this.mutate(file => {
      const receipt = file.receipts[launchId];
      if (!receipt?.hostSetup || !receipt.admissionOwner
        || !sameRecordedProcessIdentity(receipt.admissionOwner, owner)) throw new Error("structured setup custody changed");
      if (!native) {
        assertMemberLaunchAllowed(receipt);
        if (receipt.hostSetup.adoptionClaimEpoch !== undefined) {
          const entry = receipt.key ? file.entries[sessionKeyId(receipt.key)] : null;
          if (entry?.claimOwner !== structuredClaimOwner(owner) || entry.claimEpoch !== receipt.hostSetup.adoptionClaimEpoch)
            throw new Error("structured adoption custody changed");
        } else if (receipt.state !== "starting") throw new Error("structured setup is no longer admitted");
        receipt.hostSetup.phase = "executing";
        receipt.hostSetup.execPermitGranted = true;
        delete receipt.hostSetup.cleanupConfirmed;
        return;
      }
      retainSetupProcess(receipt.hostSetup, native, true);
    }));
    if (!written.acquired) throw new RegistryWriterBusyError("spawn.setup-custody", this.writerHolderDetail());
  }

  /** Retain a native waiter before granting the engine exec permit. Its death
      can prove a pre-exec refusal safe without confusing the waiter for the
      engine process itself. */
  recordStructuredHostSetupWaiter(launchId: string, owner: ProcessIdentity, waiter: ProcessIdentity): void {
    normalizeStructuredTerminationSurvivors([waiter]);
    const written = this.deliveryWriteNow({ label: "spawn.setup-custody", operationId: launchId }, () => this.mutate(file => {
      const receipt = file.receipts[launchId];
      if (!receipt?.hostSetup || !receipt.admissionOwner
        || !sameRecordedProcessIdentity(receipt.admissionOwner, owner)) throw new Error("structured setup waiter custody changed");
      assertMemberLaunchAllowed(receipt);
      if (receipt.hostSetup.adoptionClaimEpoch !== undefined) {
        const entry = receipt.key ? file.entries[sessionKeyId(receipt.key)] : null;
        if (entry?.claimOwner !== structuredClaimOwner(owner) || entry.claimEpoch !== receipt.hostSetup.adoptionClaimEpoch)
          throw new Error("structured adoption custody changed");
      } else if (receipt.state !== "starting") throw new Error("structured setup is no longer admitted");
      retainSetupProcess(receipt.hostSetup, waiter, false);
    }));
    if (!written.acquired) throw new RegistryWriterBusyError("spawn.setup-custody", this.writerHolderDetail());
  }

  /** Save evidence from the launch owner even if a process may still run. */
  confirmStructuredHostSetupCleanup(launchId: string, owner: ProcessIdentity, evidence?: StructuredSetupCleanupEvidence): boolean {
    return this.mutate(file => {
      const receipt = file.receipts[launchId];
      if (!receipt?.admissionOwner || !sameRecordedProcessIdentity(receipt.admissionOwner, owner))
        throw new Error("structured setup custody changed");
      const setup = receipt.hostSetup;
      if (!setup) return true;
      // The launch owner reports what it observed; that report is judged by
      // the one proof rule. An authority that ran its own Stop ladder first
      // (revocation, adoption, pre-exec interrupted recovery) confirms its own
      // stop, but that confirmation never makes a failed launch retirable:
      // retirement and owner release ask setupTreeProvenGone themselves.
      if (evidence) return settleSetupCleanup(receipt, setup, evidence, true);
      if (missingSetupProcess(setup)) return false;
      if (setup.processes.some(setupProcessMayOwn) || setup.cleanupSurvivors?.some(setupProcessMayOwn)
        || setup.cleanupUnresolvedPids?.some(pid => procBackend.pidAlive(pid)))
        throw new Error("structured setup process cleanup is not confirmed");
      delete setup.cleanupIncomplete;
      setup.cleanupConfirmed = true;
      return true;
    });
  }

  /** Retire a deferred launch's payload without losing any live host binding. */
  async retireQueuedSpawnOffLoop(launchId: string, reason: string): Promise<boolean> {
    const written = await this.deliveryWrite({ label: "spawn.queued-cutoff", operationId: `spawn_message_${launchId}` }, () =>
      this.mutate(file => {
        const receipt = file.receipts[launchId];
        if (!receipt?.queuedPinnedSpawn) return true;
        receipt.launchProfile = emptyLaunchProfile(receipt.queuedPinnedSpawn.spec.launchProfile, this.mcpGrantPolicy);
        receipt.queuedPinnedSpawn = null;
        receipt.error = reason;
        if (receipt.state === "starting" && !receipt.pane && !receipt.key) {
          receipt.state = "failed";
          markFailedLaunchReporting(receipt);
        }
        terminalizeFailedSpawnDeliveriesInFile(file, launchId);
        return true;
      }));
    return written.acquired && written.value;
  }

  /** Compare-and-set release of a launch's pre-settlement actuation claim. A
      stored launch that asked for the terminal transport releases the same
      way, so startup can end it as failed. */
  releaseSpawnActuation(launchId: string, owner: ProcessIdentity): { released: boolean; receipt: SpawnReceipt } {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      const unbound = receipt.state === "starting" && !receipt.key && !receipt.pane;
      if ((receipt.transport !== "structured" && receipt.transport !== "tmux")
        || !unbound
        || receipt.hostSetup?.phase === "executing" && !receipt.hostSetup.cleanupConfirmed
        || !receipt.admissionOwner
        || !sameRecordedProcessIdentity(receipt.admissionOwner, owner)) {
        return { released: false, receipt: clone(receipt) };
      }
      receipt.admissionOwner = null;
      return { released: true, receipt: clone(receipt) };
    });
  }

  /** Compare-and-set release of a starting structured admission: only the
      exact claimed owner may hand the lease back, so a retry can re-claim
      after a pre-deferral failure (e.g. image storage) without a live-owner
      standoff — and a lease raced away to another claimant stays theirs. */
  releaseStartingStructuredSpawn(launchId: string, owner: ProcessIdentity): { released: boolean; receipt: SpawnReceipt } {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      if (receipt.transport !== "structured" || receipt.state !== "starting" || receipt.key || receipt.pane
        || receipt.hostSetup?.phase === "executing" && !receipt.hostSetup.cleanupConfirmed
        || !receipt.admissionOwner
        || !sameRecordedProcessIdentity(receipt.admissionOwner, owner)) {
        return { released: false, receipt: clone(receipt) };
      }
      receipt.admissionOwner = null;
      return { released: true, receipt: clone(receipt) };
    });
  }

  /** Releases the process-local admission lease after a structured host has
      reached durable registry ownership. The host claim remains untouched. */
  releaseStructuredSpawnAdmissionOwner(launchId: string, owner: ProcessIdentity): { released: boolean; receipt: SpawnReceipt } {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      const bound = receipt.key ? file.entries[sessionKeyId(receipt.key)] : null;
      if (receipt.transport !== "structured"
        || receipt.hostSetup?.adoptionClaimEpoch !== undefined && !receipt.hostSetup.cleanupConfirmed
        || ((!bound?.structuredHost?.process || bound.structuredHostOperationId !== launchId)
          && receipt.hostSetup?.phase === "executing" && !receipt.hostSetup.cleanupConfirmed)
        || !receipt.admissionOwner
        || !sameRecordedProcessIdentity(receipt.admissionOwner, owner)) {
        return { released: false, receipt: clone(receipt) };
      }
      receipt.admissionOwner = null;
      return { released: true, receipt: clone(receipt) };
    });
  }

  claimFailedSpawnForRetry(
    launchId: string,
    claimId: string,
  ): { kind: "claimed" | "settled" | "conflict"; receipt: SpawnReceipt } {
    if (!claimId.trim()) throw new Error("spawn retry claim id is required");
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      if (receipt.retryClaim?.claimId === claimId) return { kind: "claimed", receipt: clone(receipt) };
      if (receipt.retryClaim) return { kind: "conflict", receipt: clone(receipt) };
      if (receipt.state !== "failed") return { kind: "settled", receipt: clone(receipt) };
      receipt.retryClaim = { claimId, claimedAt: now() };
      return { kind: "claimed", receipt: clone(receipt) };
    });
  }

  rememberMembership(conversationId: ViewerConversationId, membership: DurableMembershipInput): DurableConversationMembership {
    return this.mutate((file) => clone(recordMembership(file, conversationId, membership, now())));
  }

  conversationMemberships(conversationId: ViewerConversationId): DurableConversationMembership[] {
    return this.readKeyed(file => clone(file.memberships[resolveConversationAlias(file, conversationId)] ?? []));
  }

  runIdentityWaveMigration(input: IdentityWaveMigrationInput, validatePreparedState?: () => void): IdentityWaveMigrationResult {
    const snapshot = this.readOnlySnapshot();
    // The durable marker ends this one-time migration. Read it before cloning
    // retained history or taking a write lease: neither can change its answer.
    if (snapshot.identityMigrations[IDENTITY_WAVE_MIGRATION]) {
      return { dryRun: input.dryRun === true, alreadyCompleted: true, retitled: 0, rekeyed: 0, quarantinedRekeys: 0, edgesStamped: 0 };
    }
    if (input.dryRun) {
      return applyIdentityWaveMigration(clone(snapshot), { ...input, dryRun: true });
    }
    const observed = clone(snapshot);
    const prepared = clone(observed);
    let rekeys: Parameters<NonNullable<IdentityWaveMigrationInput["commitExternalPathRekeys"]>>[0] = [];
    const result = applyIdentityWaveMigration(prepared, { ...input, commitExternalPathRekeys: value => { rekeys = value; } });
    return withAccountMutationLock(() => this.mutate((file) => {
      validatePreparedState?.();
      // Materialize the lazy mutation view before comparison. Bun inspects
      // constructors during deep comparison, which can dirty a synthetic row
      // (or reject an unchanged proxy) before the migration writes anything.
      if (!isDeepStrictEqual(clone(file), observed)) throw new Error("identity migration state changed while reading evidence; retry at startup");
      if (rekeys.length) input.commitExternalPathRekeys?.(rekeys);
      Object.assign(file, prepared);
      return result;
    }));
  }

  stampOrchestratorSeatIdentity(seat: IdentityWaveSeat): boolean {
    return this.mutate((file) => {
      const stamped = stampOrchestratorLineage(file, seat, seat.activatedAt ?? seat.designatedAt);
      if (stamped.changed && stamped.engine) file.conversationRevision[stamped.engine] += 1;
      if (stamped.engine) return stamped.changed;
      const receipt = seat.conversationId ? registryRowsMatching(file, "receipts", "conversationId", seat.conversationId)[0] : undefined;
      if (!receipt) return false;
      const pending = normalizePendingOrchestratorSeatIdentity(seat);
      if (!pending || isDeepStrictEqual(receipt.pendingOrchestratorSeatIdentity, pending)) return false;
      receipt.pendingOrchestratorSeatIdentity = pending;
      return true;
    });
  }

  beginSpawn(engine: AgentEngine, cwd: string, launchProfile: Partial<LaunchProfile> = {}): SpawnReceipt {
    const result = this.beginSpawnRequest({ engine, cwd, launchProfile });
    if (result.kind !== "created") throw new Error("could not create spawn receipt");
    return result.receipt;
  }

  async recordSpawnMemoryCapOffLoop(launchId: string, cap: AgentMemoryCap): Promise<void> {
    const normalized = normalizeAgentMemoryCap(cap);
    if (!normalized) throw new Error("invalid agent memory cap");
    await this.deliveryWriteOrBusy({ label: "spawn.memory-cap", operationId: launchId }, () => this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt || receipt.state === "failed" || receipt.state === "conflicted") throw new Error("launch ended before memory planning");
      receipt.memoryCap = normalized;
    }));
  }

  async recordCleanerSandboxOffLoop(launchId: string, observation: CleanerSandboxObservation, expected: SpawnReceipt): Promise<void> {
    const normalized = normalizeCleanerSandboxObservation(observation);
    if (!normalized) throw new Error("invalid cleaner sandbox observation");
    await this.deliveryWriteOrBusy({ label: "spawn.cleaner-sandbox", operationId: launchId }, () => this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt || ["failed", "conflicted"].includes(receipt.state)
        || receipt.agentRole !== "cleaner" || receipt.launchProfile.agentMemoryRoleParams?.mode !== "disk"
        || !isDeepStrictEqual(clone(receipt.launchProfile), clone(expected.launchProfile))
        || (expected.admissionOwner && (!receipt.admissionOwner || !sameRecordedProcessIdentity(expected.admissionOwner, receipt.admissionOwner)))) {
        throw new Error("disk cleaner changed during sandbox probe");
      }
      assertMemberLaunchAllowed(receipt);
      receipt.cleanerSandbox = normalized;
    }));
  }

  markSpawnPromptDelivered(launchId: string): SpawnReceipt {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      if (receipt.verifiedHost && (receipt.state === "host-verified" || receipt.state === "pane-bound" || receipt.state === "starting")) {
        receipt.state = "prompt-delivered";
        if (receipt.transport === "tmux" && receipt.queuedPinnedSpawn) {
          receipt.launchProfile = emptyLaunchProfile(
            receipt.queuedPinnedSpawn.spec.launchProfile,
            this.mcpGrantPolicy,
          );
          receipt.queuedPinnedSpawn = null;
          receipt.admissionOwner = null;
        }
      }
      return clone(receipt);
    });
  }

  markSpawnPathPending(launchId: string): SpawnReceipt {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      if (receipt.verifiedHost && (receipt.state === "prompt-delivered" || receipt.state === "host-verified")) receipt.state = "path-pending";
      return clone(receipt);
    });
  }

  preserveSpawnArtifactOwnership(launchId: string, error: string, recoveryFence?: (file: RegistryFile, receipt: SpawnReceipt) => boolean): boolean {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt || receipt.state === "completed" || receipt.state === "failed"
        || (recoveryFence && !recoveryFence(file, receipt))) return false;
      receipt.state = "path-pending";
      receipt.error = error;
      receipt.verifiedHost = null;
      receipt.target = null;
      return true;
    });
  }

  private settleSpawnInFile(
    file: RegistryFile,
    launchId: string,
    entry: Omit<AgentRegistryEntry, "updatedAt">,
    completionMode: NonNullable<SpawnReceipt["completionMode"]>,
    finalize = true,
  ): SpawnSettlement {
    const receipt = file.receipts[launchId];
    if (!receipt) throw new Error("unknown spawn receipt");
    const prior = receipt.key ? file.entries[sessionKeyId(receipt.key)] : null;
    const existingTarget = file.entries[sessionKeyId(entry.key)];
    const conflict = (code: "spawn_artifact_conflict" | "spawn_pane_conflict" | "spawn_identity_conflict"): SpawnSettlement => {
      if (receipt.state !== "completed") {
        receipt.state = "conflicted";
        receipt.error = code;
      }
      return { kind: "conflict", receipt: clone(receipt), code };
    };
    if (unfinishedStructuredAdoption(file, entry.key)
      || [prior, existingTarget].some(candidate => (candidate?.structuredTerminationSurvivors?.length ?? 0) > 0)) {
      return conflict("spawn_identity_conflict");
    }
    if (receipt.state === "failed" || receipt.state === "conflicted") {
      return {
        kind: "conflict",
        receipt: clone(receipt),
        code: receipt.error === "spawn_artifact_conflict" || receipt.error === "spawn_pane_conflict" || receipt.error === "spawn_identity_conflict"
          ? receipt.error
          : "spawn_identity_conflict",
      };
    }
    if (receipt.engine !== entry.key.engine || receipt.cwd !== entry.cwd) return conflict("spawn_identity_conflict");
    const existingConversation = file.conversations[receipt.conversationId];
    const ownedGeneration = existingConversation?.generations.find((generation) => generation.id === entry.key.sessionId);
    const successorNativeId = existingConversation
      ? sessionKeyFromTranscript(existingConversation.engine, entry.artifactPath)?.sessionId ?? nativeGenerationId(entry.artifactPath)
      : null;
    const advancesCompletedResume = receipt.state === "completed"
      && receipt.purpose === "resume-successor"
      && receipt.resumeSourcePath !== null
      && receipt.artifactPath === receipt.resumeSourcePath
      && receipt.artifactPath !== null
      && receipt.key !== null
      && existingConversation !== undefined
      && conversationOwnsPath(existingConversation, receipt.artifactPath)
      && conversationOwnsPath(existingConversation, entry.artifactPath)
      && sessionKeyId(receipt.key) === sessionKeyId(entry.key)
      && ownedGeneration?.id === entry.key.sessionId
      && successorNativeId === entry.key.sessionId;
    if (receipt.artifactPath && receipt.artifactPath !== entry.artifactPath && !advancesCompletedResume) return conflict("spawn_artifact_conflict");
    if (receipt.key && sessionKeyId(receipt.key) !== sessionKeyId(entry.key)) return conflict("spawn_identity_conflict");
    const occupied = file.entries[sessionKeyId(entry.key)];
    const occupiedPathOwned = occupied && existingConversation
      ? existingConversation.generations.some((generation) => generation.path === occupied.artifactPath)
        || existingConversation.continuityPaths.includes(occupied.artifactPath)
      : false;
    const replacesOwnedGeneration = receipt.purpose === "resume-successor"
      && occupiedPathOwned
      && ownedGeneration?.id === entry.key.sessionId
      && successorNativeId === entry.key.sessionId;
    if (occupied && occupied.artifactPath !== entry.artifactPath
      && (!prior || sessionKeyId(prior.key) !== sessionKeyId(entry.key))
      && !replacesOwnedGeneration) return conflict("spawn_artifact_conflict");

    if (receipt.queuedPinnedSpawn) {
      receipt.launchProfile = emptyLaunchProfile(
        receipt.queuedPinnedSpawn.spec.launchProfile,
        this.mcpGrantPolicy,
      );
      receipt.queuedPinnedSpawn = null;
    }

    // The structured launcher supplies the host's account at staging; the
    // receipt keeps the requested pin. Later evidence retains this operation's
    // recorded account rather than choosing another one from a snapshot.
    let actualAccountId = receipt.accountId;
    if (receipt.transport === "structured" && entry.structuredHostOperationId === launchId) {
      actualAccountId = prior?.structuredHostOperationId === launchId && prior.artifactPath === entry.artifactPath
        ? prior.accountId : entry.accountId ?? receipt.accountId;
    }
    const createdAt = now();
    const conversation = existingConversation ?? {
      id: receipt.conversationId,
      engine: receipt.engine,
      generations: [],
      continuityPaths: [],
      abandonedContinuityPaths: [],
      providerForkPaths: [],
      projectOwnership: null,
      pinnedAccountId: receipt.accountPin ? receipt.accountId : null,
      migration: null,
      migrationOptOut: null,
      supersededBy: null,
      agentRole: null,
      delegationDepth: null,
      turn: { state: "unknown" as const, source: "empty" as const, terminalAt: null, observedAt: null },
      deliveryEvidenceTracked: true,
      ...stopsPassedAtBirth(file, receipt.engine),
      createdAt,
      updatedAt: createdAt,
    };
    /* Durable role/depth identity (#393): stamped once from the launch
       receipt and conserved thereafter — successor and resume receipts never
       re-derive or demote it. */
    conversation.agentRole ??= receipt.agentRole;
    conversation.delegationDepth ??= receipt.delegationDepth;
    if (receipt.purpose === "launch") conversation.launcher ??= receipt.launcher ?? null;
    /* Operator provenance is a birth fact: only the launch that creates the
       conversation can stamp it, and nothing later adds it. */
    if (!existingConversation && receipt.purpose === "launch" && receipt.operatorOrigin === true) conversation.operatorOrigin = true;
    if (receipt.purpose === "launch" && receipt.accountPin && receipt.accountId) {
      conversation.pinnedAccountId = receipt.accountId;
    }
    if (conversation.engine !== receipt.engine) return conflict("spawn_identity_conflict");
    settleStoppedMigration(file, conversation);
    /* A settlement can add a generation or move one to another account. */
    if (existingConversation) settleStopOptOuts(file, conversation);
    if (receipt.purpose === "resume-successor" && !resumeCanRebaseMigration(conversation.migration)) {
      return conflict("spawn_identity_conflict");
    }
    if (receipt.purpose === "migration-successor") {
      const provisionalOwner = otherConversationOwningPath(file, conversation, entry.artifactPath);
      if (provisionalOwner && !adoptProvisionalOwner(file, provisionalOwner, conversation, entry.artifactPath)) {
        return conflict("spawn_artifact_conflict");
      }
      addConversationContinuityPath(conversation, entry.artifactPath);
    }
    if (receipt.purpose === "launch") {
      const provisionalOwner = otherConversationOwningPath(file, conversation, entry.artifactPath);
      if (provisionalOwner && !adoptProvisionalOwner(file, provisionalOwner, conversation, entry.artifactPath)) {
        return conflict("spawn_artifact_conflict");
      }
    }
    if (receipt.purpose === "resume-successor" && !conversationOwnsPath(conversation, entry.artifactPath)) {
      const provisionalOwner = otherConversationOwningPath(file, conversation, entry.artifactPath);
      if (provisionalOwner && !adoptProvisionalOwner(file, provisionalOwner, conversation, entry.artifactPath)) {
        return conflict("spawn_artifact_conflict");
      }
      const nativeId = sessionKeyFromTranscript(conversation.engine, entry.artifactPath)?.sessionId ?? nativeGenerationId(entry.artifactPath);
      const continued = conversation.generations.find((generation) => generation.id === nativeId);
      if (continued) {
        if (!conversation.continuityPaths.includes(continued.path)) conversation.continuityPaths.push(continued.path);
        continued.path = entry.artifactPath;
        continued.accountId = actualAccountId ?? continued.accountId;
        continued.launchProfile = { ...continued.launchProfile, ...receipt.launchProfile };
      } else {
        const previous = conversation.generations.at(-1);
        if (previous && previous.archivedAt === null) previous.archivedAt = createdAt;
        conversation.generations.push({
          id: nativeId,
          path: entry.artifactPath,
          accountId: actualAccountId,
          launchProfile: receipt.launchProfile,
          historyHash: null,
          host: null,
          createdAt,
          archivedAt: null,
        });
      }
      file.conversationRevision[conversation.engine] += 1;
      file.engineRouting[conversation.engine].revision += 1;
      settleStoppedMigration(file, conversation);
      if (conversation.migration && (conversation.migration.phase === "waiting-turn" || conversation.migration.phase === "requested")) {
        const resumedSource = conversation.generations.at(-1);
        if (resumedSource) {
          conversation.migration = {
            ...conversation.migration,
            sourceGenerationId: resumedSource.id,
            updatedAt: createdAt,
          };
        }
      }
    }
    /* Explicit operator project intent becomes durable ownership exactly once,
       at admission — and only after every conflict gate above has passed, so a
       conflicted settlement never persists ownership onto an existing
       conversation. An already-owned conversation (an earlier operator spawn or
       a relocation) keeps its record — succession receipts never demote it. */
    if (receipt.explicitProject && !conversation.projectOwnership) {
      conversation.projectOwnership = {
        project: receipt.explicitProject,
        source: "operator",
        setAt: createdAt,
        operationId: receipt.launchId,
      };
    }
    if (receipt.purpose !== "migration-successor" && !conversation.generations.some((generation) => generation.path === entry.artifactPath)) {
      conversation.generations.push({
        id: nativeGenerationId(entry.artifactPath),
        path: entry.artifactPath,
        accountId: actualAccountId,
        launchProfile: receipt.launchProfile,
        historyHash: null,
        host: null,
        createdAt,
        archivedAt: null,
      });
      file.conversationRevision[conversation.engine] += 1;
      file.engineRouting[conversation.engine].revision += 1;
    }
    const settledGeneration = conversation.generations.find((generation) => generation.path === entry.artifactPath);
    // Same-path resumes of a stored launch publish their accepted profile. Structured recovery may
    // settle after a newer reconfigure has already replaced it.
    if (settledGeneration && receipt.purpose === "resume-successor" && receipt.transport !== "structured"
      && receipt.state !== "completed"
      && !isDeepStrictEqual(settledGeneration.launchProfile, receipt.launchProfile)) {
      settledGeneration.launchProfile = receipt.launchProfile;
      file.conversationRevision[conversation.engine] += 1;
      file.engineRouting[conversation.engine].revision += 1;
    }
    const receiptTitle = durableSemanticTitle(receipt.launchProfile.title, 120);
    if (settledGeneration && receiptTitle && !durableSemanticTitle(settledGeneration.launchProfile.title, 120)) {
      settledGeneration.launchProfile.title = receiptTitle;
      file.conversationRevision[conversation.engine] += 1;
      file.engineRouting[conversation.engine].revision += 1;
    }
    /* A fresh launch staged ahead of its first message joins a running drain
       only once that message is delivered, at finalization (#2051): until
       then the thread has no turn, and a migration fenced on it would hold the
       very message it waits for. */
    if (finalize || receipt.purpose !== "launch") enrollSettledSpawnInDrain(file, conversation, createdAt);
    conversation.updatedAt = createdAt;
    file.conversations[conversation.id] = conversation;

    const full: AgentRegistryEntry = {
      ...entry,
      accountId: actualAccountId,
      launchProfile: receipt.launchProfile,
      updatedAt: createdAt,
    };
    const previous = file.entries[sessionKeyId(entry.key)];
    const previousProcess = previous?.hostExitProcess ?? previous?.structuredHost?.exitProcess ?? previous?.structuredHost?.process;
    const nextProcess = full.structuredHost?.exitProcess ?? full.structuredHost?.process ?? full.hostExitProcess;
    if (nextProcess) full.hostExitProcess = nextProcess;
    if (previous?.previousHostExit) full.previousHostExit = previous.previousHostExit;
    const pendingExits = [...(previous?.pendingHostExits ?? [])];
    if (previousProcess && (!nextProcess || !sameRecordedProcessIdentity(previousProcess, nextProcess))) {
      pendingExits.push({ process: previousProcess, launchId: previous?.structuredHostOperationId ?? null });
    }
    if (pendingExits.length) full.pendingHostExits = pendingExits;
    file.entries[sessionKeyId(entry.key)] = full;
    receipt.key = entry.key;
    receipt.artifactPath = entry.artifactPath;
    if (receipt.pendingOrchestratorSeatIdentity) {
      const pendingSeat = receipt.pendingOrchestratorSeatIdentity;
      const stamped = stampOrchestratorLineage(file, pendingSeat, pendingSeat.activatedAt ?? pendingSeat.designatedAt);
      receipt.pendingOrchestratorSeatIdentity = null;
      if (stamped.changed && stamped.engine) file.conversationRevision[stamped.engine] += 1;
    }
    const lineage = file.lineageEdges[receipt.conversationId];
    if (lineage) {
      lineage.childSessionKey = entry.key;
      lineage.childArtifactPath = entry.artifactPath;
    }
    receipt.state = finalize ? "completed" : "path-pending";
    receipt.error = null;
    if (finalize) {
      receipt.completionMode = receipt.completionMode === "observed-completed" && completionMode === "route-completed"
        ? "route-recovered"
        : receipt.completionMode ?? completionMode;
      /* The staged predecessor edge (issue #383) commits only here, with a
         settled successor. A live chain end stages the edge durably instead
         of dropping it; only a vanished predecessor records nothing and the
         board keeps today's rendering. */
      if (receipt.supersedes) {
        stageOrRecordSupersedenceInFile(file, receipt.supersedes.conversationId, receipt.conversationId, receipt.supersedes.reason);
      }
    }
    return { kind: "settled", receipt: clone(receipt), entry: clone(full), conversation: clone(conversation) };
  }

  stageStructuredSpawn(launchId: string, entry: Omit<AgentRegistryEntry, "updatedAt">, delivery?: SpawnReceipt["contextDelivery"]): SpawnSettlement {
    return this.mutateHostExit(entry.key, (file) => {
      const paths = new Set([entry.artifactPath]);
      const signature = migrationReadinessSignature(file, entry.key.engine, paths);
      const staged = this.settleSpawnInFile(file, launchId, {
        ...entry,
        structuredHostOperationId: launchId,
      }, "route-completed", false);
      if (staged.kind !== "conflict" && staged.receipt.launchProfile.startContext && delivery) {
        file.receipts[launchId]!.contextDelivery = clone(delivery);
        staged.receipt.contextDelivery = clone(delivery);
      }
      advanceMigrationScopeRevision(file, entry.key.engine, signature, paths);
      return staged;
    });
  }

  finalizeStructuredSpawn(launchId: string): SpawnSettlement {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      if (receipt.state === "failed" || receipt.state === "conflicted") {
        return { kind: "conflict", receipt: clone(receipt), code: "spawn_identity_conflict" };
      }
      if (!receipt.key || !receipt.artifactPath) throw new Error("structured spawn identity is incomplete");
      const entry = file.entries[sessionKeyId(receipt.key)];
      const conversation = file.conversations[receipt.conversationId];
      if (entry && typeof entry.structuredHostOperationId === "string"
        && entry.structuredHostOperationId !== launchId) {
        receipt.state = "conflicted";
        receipt.error = "spawn_identity_conflict";
        return { kind: "conflict", receipt: clone(receipt), code: "spawn_identity_conflict" };
      }
      if (!entry || !conversation
        || entry.artifactPath !== receipt.artifactPath
        || !entry.structuredHost?.process
        || !entry.claimOwner
        || entry.status === "unhosted"
        || entry.status === "dead") {
        throw new Error("structured spawn durable host setup is incomplete");
      }
      entry.pendingAction = null;
      entry.updatedAt = now();
      receipt.state = "completed";
      receipt.error = null;
      receipt.completionMode = "route-completed";
      /* The drain enrollment staging deferred for a fresh launch (#2051). */
      if (receipt.purpose === "launch" && enrollSettledSpawnInDrain(file, conversation, entry.updatedAt)) {
        file.conversationRevision[conversation.engine] += 1;
        file.engineRouting[conversation.engine].revision += 1;
      }
      if (receipt.supersedes) {
        stageOrRecordSupersedenceInFile(file, receipt.supersedes.conversationId, receipt.conversationId, receipt.supersedes.reason);
      }
      return { kind: "settled", receipt: clone(receipt), entry: clone(entry), conversation: clone(conversation) };
    });
  }

  recoverDeliveredStructuredSpawn(launchId: string): SpawnSettlement {
    return this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt) throw new Error("unknown spawn receipt");
      if (receipt.state === "failed" || receipt.state === "conflicted") {
        return { kind: "conflict", receipt: clone(receipt), code: "spawn_identity_conflict" };
      }
      if (receipt.state !== "path-pending" || !receipt.key || !receipt.artifactPath) {
        throw new Error("structured spawn recovery identity is incomplete");
      }
      const entry = file.entries[sessionKeyId(receipt.key)];
      const conversation = file.conversations[receipt.conversationId];
      if (!entry || !conversation || entry.artifactPath !== receipt.artifactPath) {
        throw new Error("structured spawn recovery identity is unavailable");
      }
      if (entry.host || entry.structuredHost?.process || entry.claimOwner
        || (entry.structuredHost?.signalDomain && entry.structuredHost.signalDomain.retired !== true)
        || (entry.status !== "dead" && entry.status !== "unhosted")) {
        throw new Error("structured spawn host loss is unconfirmed");
      }
      const replacement = {
        ...entry,
        host: null,
        structuredHost: null,
        status: "dead" as const,
        claimOwner: null,
        pendingAction: null,
      };
      const changedHostPaths = activeHostPathsChangedByEntry(file, sessionKeyId(receipt.key), replacement);
      const readinessBefore = migrationReadinessSignature(file, receipt.key.engine, changedHostPaths);
      Object.assign(entry, replacement, { updatedAt: now() });
      receipt.state = "completed";
      receipt.error = null;
      receipt.completionMode = receipt.completionMode ?? "route-recovered";
      if (receipt.purpose === "launch" && enrollSettledSpawnInDrain(file, conversation, entry.updatedAt)) {
        file.conversationRevision[conversation.engine] += 1;
        file.engineRouting[conversation.engine].revision += 1;
      }
      if (receipt.supersedes) {
        stageOrRecordSupersedenceInFile(file, receipt.supersedes.conversationId, receipt.conversationId, receipt.supersedes.reason);
      }
      advanceMigrationScopeRevision(file, receipt.key.engine, readinessBefore, changedHostPaths);
      return { kind: "settled", receipt: clone(receipt), entry: clone(entry), conversation: clone(conversation) };
    });
  }

  /** Strong runtime or transcript evidence may arrive after host cleanup marks
      a structured launch failed. Restore the same reserved conversation and
      generation while preserving its launch identity. */
  recoverStructuredSpawnFromEvidence(
    launchId: string,
    evidence?: Omit<AgentRegistryEntry, "updatedAt">,
  ): SpawnSettlement {
    return this.mutate(file => this.recoverStructuredSpawnEvidenceInFile(file, launchId, evidence));
  }

  private recoverStructuredSpawnEvidenceInFile(
    file: RegistryFile, launchId: string, evidence?: Omit<AgentRegistryEntry, "updatedAt">,
  ): SpawnSettlement {
    const receipt = file.receipts[launchId];
    if (!receipt) throw new Error("unknown spawn receipt");
    if (receipt.state === "conflicted" || receipt.retryClaim) {
      return { kind: "conflict", receipt: clone(receipt), code: "spawn_identity_conflict" };
    }
    // An unstaged resume can lose admission to startup adoption before it
    // records a key. Its recovery evidence identifies the existing entry;
    // that entry's writer fence still governs late receipt settlement.
    const storedKey = receipt.key ?? evidence?.key;
    const stored = storedKey ? file.entries[sessionKeyId(storedKey)] : null;
    let storedEvidence: Omit<AgentRegistryEntry, "updatedAt"> | null = null;
    if (stored) {
      const { updatedAt, ...entry } = stored;
      void updatedAt;
      storedEvidence = entry;
    }
    if (storedEvidence && (storedEvidence.structuredHost?.process || storedEvidence.claimOwner)
      && receipt.accountId !== storedEvidence.accountId
      && (receipt.transport !== "structured" || storedEvidence.structuredHostOperationId !== launchId)) {
      // Only this launch's staged writer can retain an admitted fallback.
      // A stale receipt cannot rebind another operation's owned writer.
      return { kind: "conflict", receipt: clone(receipt), code: "spawn_identity_conflict" };
    }
    /* Runtime snapshots prove delivery and session identity, while the
       registry remains authoritative for an active writer claim. Merge the
       live claim inside this mutation so synthesized evidence cannot clear
       ownership between its read and late-success settlement. */
    const candidate = evidence && storedEvidence ? {
      ...evidence,
      ...(storedEvidence.structuredHostOperationId !== undefined
        ? { structuredHostOperationId: storedEvidence.structuredHostOperationId }
        : {}),
      ...(storedEvidence.structuredHost?.process || storedEvidence.claimOwner ? {
        host: storedEvidence.host,
        structuredHost: storedEvidence.structuredHost,
        claimEpoch: storedEvidence.claimEpoch,
        claimOwner: storedEvidence.claimOwner,
        pendingAction: storedEvidence.pendingAction,
      } : {}),
    } : evidence ?? storedEvidence;
    if (!candidate
      || (receipt.key && sessionKeyId(receipt.key) !== sessionKeyId(candidate.key))
      || (receipt.artifactPath && receipt.artifactPath !== candidate.artifactPath)) {
      return { kind: "conflict", receipt: clone(receipt), code: "spawn_identity_conflict" };
    }
    /* A route-recovered launch is terminal. Preserve only a handoff marker
       that the incumbent writer deliberately set; every other action was
       the launch's own stale publication marker and must not make the
       completed host look as though it is still registering. */
    const settledCandidate = {
      ...candidate,
      pendingAction: storedEvidence?.pendingAction === "handoff" ? "handoff" as const : null,
    };
    if (receipt.state === "failed") {
      receipt.state = receipt.key ? "path-pending" : "starting";
      receipt.error = null;
    }
    return this.settleSpawnInFile(file, launchId, settledCandidate, "route-recovered");
  }

  settleSpawn(launchId: string, entry: Omit<AgentRegistryEntry, "updatedAt">, completionMode: NonNullable<SpawnReceipt["completionMode"]> = "route-completed"): SpawnSettlement {
    return this.mutate((file) => {
      const paths = new Set([entry.artifactPath]);
      const signature = migrationReadinessSignature(file, entry.key.engine, paths);
      const settled = this.settleSpawnInFile(file, launchId, entry, completionMode);
      advanceMigrationScopeRevision(file, entry.key.engine, signature, paths);
      return settled;
    });
  }

  completeSpawn(launchId: string, entry: Omit<AgentRegistryEntry, "updatedAt">): AgentRegistryEntry {
    const outcome = this.settleSpawn(launchId, entry);
    if (outcome.kind === "conflict") throw new Error(outcome.code);
    return outcome.entry;
  }

  failSpawn(launchId: string, error: string): boolean {
    const failed = this.failSpawnInFile(launchId, error);
    if (failed.receipt) this.reportFailedLaunch(failed.receipt);
    return failed.result;
  }

  /**
   * {@link failSpawn} with the registry lock waited for off the event loop
   * (docs/design/delivery-progress-and-drain.md, C5): the launch's failure and
   * its never-attempted first message's ending stay one transaction, only the
   * wait for its lock leaves the loop. Recovery's optional authority check
   * runs after lock admission and before the failure mutation. Refused, nothing
   * changed: the launch keeps its state and its first message stays held, as a
   * crash just before the write leaves them, for the stale-launch convergence.
   * Answers false then.
   */
  async failSpawnOffLoop(launchId: string, error: string, assertActive?: () => void): Promise<boolean> {
    const written = await this.whenWriterHeld({ label: "spawn.fail", operationId: `spawn_message_${launchId}` },
      () => { assertActive?.(); return this.failSpawnInFile(launchId, error); });
    if (!written.acquired) return false;
    if (written.value.receipt) this.reportFailedLaunch(written.value.receipt);
    return written.value.result;
  }

  /** {@link failSpawn} as a non-waiting write, for a caller that runs inside
      a synchronous transaction of its own (the pipeline engine's tick): one
      request for the lock, and false with nothing changed when it is held. */
  failSpawnNow(launchId: string, error: string): boolean {
    const written = this.deliveryWriteNow({ label: "spawn.fail", operationId: `spawn_message_${launchId}` },
      () => this.failSpawnInFile(launchId, error));
    if (!written.acquired) return false;
    if (written.value.receipt) this.reportFailedLaunch(written.value.receipt);
    return written.value.result;
  }

  /** Fails an unpublished stage only while no recorded agent can still run.
      The evidence is checked inside the failure transaction, so a new writer,
      generation or transcript arriving before the write retains the launch. */
  failNeverStartedStageSpawnNow(launchId: string, conversationId: string, error: string): boolean {
    const written = this.deliveryWriteNow({ label: "spawn.fail", operationId: `spawn_message_${launchId}` },
      () => this.failStructuredSpawnInFile(launchId, error, {
        recoveryFence: (file, receipt) => {
          if (receipt.conversationId !== conversationId || receipt.transport !== "structured" || receipt.purpose !== "launch"
            || !["starting", "path-pending"].includes(receipt.state) || receipt.pane || receipt.verifiedHost
            || (receipt.admissionOwner && this.ownerAlive(receipt.admissionOwner))) return false;
          const recovery = stagedLaunchRecovery(receipt);
          if (recovery && recovery.phase !== "unpublished") return false;
          // The unpublished envelope predates an independent first-message
          // attempt. Only a reservation that has never dispatched can end in
          // this transaction; retained operation evidence survives compaction.
          const messageOperation = `spawn_message_${launchId}`;
          const messageId = `spawn_${launchId}`;
          const canonicalId = resolveConversationAlias(file, receipt.conversationId);
          const isFirstMessage = (row: { conversationId: ViewerConversationId; clientMessageId: string | null }) =>
            row.clientMessageId === messageId && resolveConversationAlias(file, row.conversationId) === canonicalId;
          const deliveries = [...new Map([
            ...registryRowsMatching(file, "heldDeliveries", "command.operationId", messageOperation),
            ...conversationRows(file, "heldDeliveries", canonicalId).filter(isFirstMessage),
          ].map(delivery => [delivery.id, delivery])).values()];
          if (deliveries.some(delivery => initialSpawnReceiptOf(file, delivery)?.launchId !== launchId || delivery.attempts !== 0
            || (delivery.state !== "held" && delivery.state !== "assigned"))) return false;
          // A legacy delivery's own owner has no stored row for the index to find.
          const operationIds = new Set([messageOperation, ...deliveries.map(delivery => delivery.command.operationId),
            ...conversationRegistryEntries(file, "deliveryOperationOwners", canonicalId).map(([operationId]) => operationId)]);
          for (const operationId of operationIds) {
            const owner = file.deliveryOperationOwners[operationId];
            if (!owner || (operationId !== messageOperation && !isFirstMessage(owner))) continue;
            const delivery = deliveries.find(delivery => delivery.id === owner.deliveryId
              && delivery.command.operationId === operationId && delivery.requestDigest === owner.requestDigest);
            if (!delivery || operationId !== messageOperation || owner.command.operationId !== messageOperation
              || !isFirstMessage(owner) || owner.terminalState !== null || owner.terminalDisposition !== null) return false;
          }
          const conversation = file.conversations[resolveConversationAlias(file, receipt.conversationId)];
          const absent = (pathname: string | null) => {
            if (!pathname) return true;
            try { fs.statSync(pathname); return false; }
            catch (error) { return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""); }
          };
          const paths = [receipt.artifactPath, ...(conversation?.generations.map(generation => generation.path) ?? [])];
          if (!paths.every(absent)) return false;
          // A generation id can come from an older transcript filename while
          // the receipt holds the native key. Include every owner of its paths
          // instead of treating the filename-derived id as its only writer.
          const keys = new Set(registryKeysMatching(file, "entries", "artifactPath", paths.filter(pathname => pathname !== null)));
          for (const generation of conversation?.generations ?? []) {
            const key = sessionKeyId({ engine: conversation!.engine, sessionId: generation.id });
            if (file.entries[key]) keys.add(key);
            else if (![...keys].some(key => file.entries[key]!.artifactPath === generation.path)) return false;
          }
          if (receipt.key) keys.add(sessionKeyId(receipt.key));
          for (const key of keys) {
            const entry = file.entries[key];
            if (!entry) return false;
            if (entry.structuredHostOperationId && entry.structuredHostOperationId !== launchId) return false;
            if (entry.host || !absent(entry.artifactPath)
              || entry.structuredTerminationSurvivors?.some(identity => this.ownerAlive(identity))
              || (entry.structuredHost?.process && this.ownerAlive(entry.structuredHost.process))) return false;
            // Adoption advances the claim before binding its new process and
            // can still retain the old native identity. Prove the writer gone
            // independently of that old incarnation before revoking its claim.
            if (entry.claimOwner) {
              const owner = structuredClaimIdentity(entry.claimOwner);
              if (!owner || this.ownerAlive(owner)) return false;
            }
            if (!entry.structuredHost?.process && !entry.claimOwner
              && entry.status !== "dead" && entry.status !== "unhosted") return false;
          }
          return true;
        },
      }));
    if (!written.acquired) return false;
    if (written.value.claimed && written.value.receipt) this.reportFailedLaunch(written.value.receipt);
    return written.value.claimed;
  }

  private failSpawnInFile(launchId: string, error: string): { result: boolean; receipt: SpawnReceipt | null } {
    /* A fresh launch that failed here leaves its task where it was (#2170). */
    const failed: { receipt: SpawnReceipt | null } = { receipt: null };
    const result = this.mutate((file) => {
      failed.receipt = null;
      const receipt = file.receipts[launchId];
      if (!receipt || receipt.state === "completed" || receipt.state === "conflicted") return false;
      if (receipt.state === "failed") return true;
      if (receipt.state === "host-verified" || receipt.state === "prompt-delivered") {
        receipt.error = error;
        return false;
      }
      receipt.state = receipt.pane ? "conflicted" : "failed";
      receipt.error = error;
      if (receipt.state === "failed") markFailedLaunchReporting(receipt);
      if (receipt.state === "conflicted") receipt.verifiedHost = null;
      if ((receipt.state === "failed" || receipt.state === "conflicted") && receipt.queuedPinnedSpawn) {
        receipt.launchProfile = emptyLaunchProfile(
          receipt.queuedPinnedSpawn.spec.launchProfile,
          this.mcpGrantPolicy,
        );
        receipt.queuedPinnedSpawn = null;
      }
      /* A promote/admission race can fail through this pre-identity path with a
         held or assigned attempts-zero initial delivery. Converge it in the
         same transaction instead of waiting for the reaper. */
      terminalizeFailedSpawnDeliveriesInFile(file, launchId);
      if (receipt.state === "failed") failed.receipt = clone(receipt);
      return receipt.state === "failed";
    });
    return { result, receipt: failed.receipt };
  }

  /** Durably reconcile terminal launches and attempts-zero initial deliveries
      (#653/#922). The reaper repairs historical rows from either ordering of
      receipt/delivery failure. Peeks first so a quiet registry stays byte-stable
      across polls. Returns the reservation ids whose durable state changed. */
  terminalizeFailedSpawnDeliveries(): string[] {
    if (!this.failedSpawnDeliveryCandidates()) return [];
    return this.mutate((file) => terminalizeFailedSpawnDeliveriesInFile(file));
  }

  /** The convergence's mutation alone, for a caller that waits for the lock
      off the loop (C0); it re-checks every row inside its transaction. */
  terminalizeFailedSpawnDeliveriesNow(): string[] {
    return this.mutate((file) => terminalizeFailedSpawnDeliveriesInFile(file));
  }

  /** The read half of {@link terminalizeFailedSpawnDeliveries}. */
  failedSpawnDeliveryCandidates(): boolean {
    const snapshot = this.readOnlySnapshot();
    // Either an unattempted delivery or its launch must still be open.
    // Probe the other side by its durable key, even before archival.
    for (const [, delivery] of hotRegistryRows(snapshot, "heldDeliveries")) {
      if (delivery.attempts || (delivery.state !== "held" && delivery.state !== "assigned")) continue;
      const receipt = initialSpawnReceiptOf(snapshot, delivery);
      if (receipt?.state === "failed" || receipt?.state === "conflicted") return true;
    }
    for (const [, receipt] of hotRegistryRows(snapshot, "receipts")) {
      if (receipt.purpose !== "launch" || ["completed", "failed", "conflicted"].includes(receipt.state)) continue;
      const keys = registryKeysMatching(snapshot, "heldDeliveries", "command.operationId", `spawn_message_${receipt.launchId}`);
      for (const key of keys) {
        const delivery = snapshot.heldDeliveries[key];
        if (delivery?.state === "failed" && initialSpawnReceiptOf(snapshot, delivery)) return true;
      }
    }
    return false;
  }

  /** Atomically claims terminal failure and returns only the host identity this
      launch still owns. External cleanup must act solely on this evidence: a
      completed receipt or a newer same-key operation wins the transaction and
      leaves its host untouched. */
  failStructuredSpawn(
    launchId: string,
    error: string,
    options: StructuredSpawnFailureOptions = {},
  ): StructuredSpawnFailureClaim {
    const claim = this.failStructuredSpawnInFile(launchId, error, options);
    if (claim.claimed && claim.receipt?.state === "failed") this.reportFailedLaunch(claim.receipt, { announce: options.announce });
    return claim;
  }

  /** {@link failStructuredSpawn} with the lock waited for off the loop (C5).
      Refused, nothing was claimed and the receipt is as it was. */
  async failStructuredSpawnOffLoop(
    launchId: string,
    error: string,
    options: StructuredSpawnFailureOptions = {},
  ): Promise<StructuredSpawnFailureClaim> {
    const written = await this.whenWriterHeld({ label: "spawn.fail", operationId: `spawn_message_${launchId}` },
      () => this.failStructuredSpawnInFile(launchId, error, options));
    if (!written.acquired) {
      return { claimed: false, receipt: this.readOnlySnapshot().receipts[launchId] ?? null, cleanup: null };
    }
    const claim = written.value;
    if (claim.claimed && claim.receipt?.state === "failed") this.reportFailedLaunch(claim.receipt, { announce: options.announce });
    return claim;
  }

  private failStructuredSpawnInFile(
    launchId: string,
    error: string,
    options: StructuredSpawnFailureOptions,
  ): StructuredSpawnFailureClaim {
    return this.mutate(file => this.claimStructuredSpawnFailure(file, launchId, error, options));
  }

  private claimStructuredSpawnFailure(
    file: RegistryFile, launchId: string, error: string, options: StructuredSpawnFailureOptions,
  ): StructuredSpawnFailureClaim {
    const receipt = file.receipts[launchId];
    if (!receipt) return { claimed: false, receipt: null, cleanup: null };
    if (receipt.state === "completed" || receipt.state === "failed" || receipt.state === "conflicted") {
      return { claimed: false, receipt: clone(receipt), cleanup: null };
    }
    if (options.recoveryFence && !options.recoveryFence(file, receipt)) {
      return { claimed: false, receipt: clone(receipt), cleanup: null };
    }
    if (options.startingRecovery) {
      // Recovery's journal read yielded. The current receipt and admission
      // owner decide inside this mutation, before any runtime failure write.
      const { now: recoveryNow, timeoutMs } = options.startingRecovery;
      const createdAt = structuredSetupStartedAt(receipt);
      const withinSetupBound = !Number.isFinite(createdAt) || recoveryNow - createdAt < timeoutMs;
      if (receipt.state !== "starting" || receipt.key || receipt.queuedPinnedSpawn
        || (withinSetupBound && receipt.admissionOwner && this.ownerAlive(receipt.admissionOwner))) {
        return { claimed: false, receipt: clone(receipt), cleanup: null };
      }
    }
    receipt.state = "failed";
    receipt.error = error;
    if ((options.snapshotRefusedBeforeDispatch || options.stageSetupRefusedBeforeDispatch) && !receipt.hostSetup && !receipt.hostSetupStartedAt
      && !receipt.key && !receipt.pane && !receipt.verifiedHost && !receipt.artifactPath) {
      if (options.snapshotRefusedBeforeDispatch) receipt.snapshotRefusedBeforeDispatch = true;
      if (options.stageSetupRefusedBeforeDispatch) receipt.stageSetupRefusedBeforeDispatch = true;
    }
    settleOwnedSetupFailure(receipt, options.releaseSetupOwner, options.setupCleanupEvidence);
    if (options.resumeClaimEpoch && receipt.hostSetup && failedResumeSetup(receipt)
      && receipt.admissionOwner && options.releaseSetupOwner
      && sameRecordedProcessIdentity(receipt.admissionOwner, options.releaseSetupOwner)) {
      receipt.hostSetup.resumeClaimEpoch = options.resumeClaimEpoch;
    }
    const refusalCause = error.replace(/^structured spawn interrupted before identity staging: /, "");
    if (!receipt.hostSetup && !receipt.hostSetupStartedAt && !receipt.key && !receipt.pane
      && !receipt.verifiedHost && !receipt.artifactPath
      && ["registry.rotateSpawnCapabilityForReceipt", "registry.setReceiptViewerMcpTransport", "spawn.begin-host-setup"]
        .some(label => refusalCause === `${REGISTRY_WRITER_BUSY} (${label})`
          || refusalCause.startsWith(`${REGISTRY_WRITER_BUSY} (${label}); holder=`))) {
      receipt.preHostWriterRefusal = true;
    }
    markFailedLaunchReporting(receipt, options.announce !== false);
    if (receipt.queuedPinnedSpawn) {
      receipt.launchProfile = emptyLaunchProfile(
        receipt.queuedPinnedSpawn.spec.launchProfile,
        this.mcpGrantPolicy,
      );
      receipt.queuedPinnedSpawn = null;
    }
    /* A structured spawn that fails can never deliver its initial message, so
       its still-`held` `spawn_<launchId>` reservation is terminalized in the
       same transaction (issue #653) rather than left as an eternal owed
       delivery. */
    terminalizeFailedSpawnDeliveriesInFile(file, launchId);
    const cleanup = this.settleFailedLaunchEntry(file, receipt, options.retainRegisteredHost === true);
    return { claimed: true, receipt: clone(receipt), cleanup };
  }

  private settleFailedLaunchEntry(
    file: RegistryFile, receipt: SpawnReceipt, retainRegisteredHost = false,
  ): StructuredSpawnFailureClaim["cleanup"] {
    const launchId = receipt.launchId;
    if (!receipt.key || !receipt.artifactPath) return null;
    const entry = file.entries[sessionKeyId(receipt.key)];
    if (!entry || entry.artifactPath !== receipt.artifactPath) {
      return null;
    }
    if (typeof entry.structuredHostOperationId === "string"
      && entry.structuredHostOperationId !== launchId) {
      return null;
    }
    const releaseRegisteredHost = entry.structuredHostOperationId === launchId;
    const legacyOwner = entry.structuredHostOperationId == null && entry.pendingAction === "spawn";
    if (!releaseRegisteredHost && !legacyOwner) {
      return null;
    }
    const cleanup = {
      key: clone(receipt.key),
      process: clone(entry.structuredHost?.process ?? null),
      releaseRegisteredHost,
    };
    const retainedSurvivors = entry.structuredTerminationSurvivors ?? [];
    /* A foreground launch can prove its transcript will never materialize
       while the host still refuses release. The receipt must settle so the
       stage can retry, and the exact process identity must remain listed
       so the Viewer can finish the reap without an operator searching the
       process table. Only this launch's registered live host qualifies.
       A captured descendant has the same preservation requirement: clearing
       the root row would strand its identity and let a resume start a twin. */
    if (retainedSurvivors.length > 0
      || recordedAgentScope(entry.structuredHost)
      || (entry.structuredHost?.signalDomain && entry.structuredHost.signalDomain.retired !== true)
      || (retainRegisteredHost
      && releaseRegisteredHost
      && entry.structuredHost?.process)) {

      entry.pendingAction = null;
      entry.updatedAt = now();
      return cleanup;
    }
    const preservesResumeCursor = receipt.purpose === "resume-successor"
      && receipt.resumeSourcePath === receipt.artifactPath
      && (entry.structuredHost?.eventCursor ?? 0) > 0;
    const terminalStructuredHost = preservesResumeCursor && entry.structuredHost ? {
      ...entry.structuredHost,
      endpoint: "stdio:released",
      process: null,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    } : null;
    const changedHostPaths = activeHostPathsChangedByEntry(file, sessionKeyId(receipt.key), {
      ...entry,
      host: null,
      structuredHost: terminalStructuredHost,
      status: "dead",
      claimOwner: null,
      pendingAction: null,
    });
    const readinessBefore = migrationReadinessSignature(file, receipt.key.engine, changedHostPaths);
    entry.host = null;
    entry.structuredHost = terminalStructuredHost;
    entry.status = "dead";
    entry.claimOwner = null;
    entry.pendingAction = null;
    entry.updatedAt = now();
    advanceMigrationScopeRevision(file, receipt.key.engine, readinessBefore, changedHostPaths);
    return cleanup;
  }

  staleSpawnMarkerMatchesBackup(key: string, launchId: string, backup: SpawnMarkerBackup): boolean {
    return this.sqliteMode === "sqlite" && this.sqliteStore!.spawnMarkerMatchesBackup({ key, launchId, backup });
  }

  settleStaleSpawnMarker(
    key: string, launchId: string, backup: SpawnMarkerBackup, outcome: "clear" | "recover" | "fail",
    recheck: (file: RegistryFile, receipt: SpawnReceipt) => string | null,
  ): string {
    assertStateStartupMutation(path.dirname(this.filename), "registry spawn marker settlement");
    assertStateMutationAllowed(path.dirname(this.filename));
    if (process.env.LLV_STATE_OWNER === "viewer" && (!stateMutationActivationOpen() || !viewerReleaseOwnsTraffic())) {
      throw new Error("spawn marker settlement requires the current Viewer release");
    }
    if (this.sqliteMode !== "sqlite") return "registry-unavailable";
    const conflict = new Error("staged launch transcript evidence conflicts with the registry");
    try {
      return this.mutate(file => {
        const receipt = file.receipts[launchId];
        if (!receipt || (outcome === "clear" ? !["failed", "conflicted"].includes(receipt.state) : receipt.state !== "path-pending")) return "receipt-changed";
        const refusal = recheck(file, receipt);
        if (refusal) return refusal;
        if (!this.staleSpawnMarkerMatchesBackup(key, launchId, backup)) return "changed-since-backup";
        if (outcome === "clear") return this.settleFailedLaunchEntry(file, receipt) ? "settled" : "owner-changed";
        if (outcome === "recover") {
          if (this.recoverStructuredSpawnEvidenceInFile(file, launchId).kind !== "settled") throw conflict;
          return "recovered";
        }
        const failed = this.claimStructuredSpawnFailure(file, launchId, "closed pipeline launch ended before its first turn", { announce: false });
        return failed.claimed ? "failed" : "receipt-changed";
      }, { deliveryOnly: true, spawnMarkerRepair: { key, launchId, backup } });
    } catch (error) {
      if (error === conflict) return "evidence-conflicted";
      if (error instanceof SpawnMarkerBackupChangedError) return "changed-since-backup";
      throw error;
    }
  }

  restoreSettledSpawnMarkers(launchId: string): ReturnType<SqliteAgentRegistryStore["restoreSettledSpawnMarkers"]> {
    const directory = path.dirname(this.filename);
    assertStateStartupMutation(directory, "registry spawn marker restore");
    assertStateMutationAllowed(directory);
    if (this.sqliteMode !== "sqlite") return "missing-journal";
    return withHotStateAuthorityAttempt(directory, () => {
      if (process.env.LLV_STATE_OWNER === "viewer" && (!stateMutationActivationOpen() || !viewerReleaseOwnsTraffic())) {
        throw new Error("spawn marker restore requires the current Viewer release");
      }
      return this.sqliteStore!.restoreSettledSpawnMarkers(launchId);
    });
  }

  invalidateSpawnHost(launchId: string, error: string): void {
    this.mutate((file) => {
      const receipt = file.receipts[launchId];
      if (!receipt || receipt.state === "failed" || receipt.state === "conflicted") return;
      receipt.state = "conflicted";
      receipt.error = error;
      receipt.verifiedHost = null;
    });
  }

  /** A replacement transfers completed evidence into the existing launch
      history before reclaiming its two files. Pending waiters remain named
      by the row and are reconciled by its next host lifecycle update. */
  private mutateHostExit<T>(key: SessionKey, change: (file: RegistryFile) => T): T {
    const reclaimed: ProcessIdentity[] = [];
    const result = this.mutate(file => {
      const id = sessionKeyId(key);
      const before = file.entries[id];
      const prior = before?.hostExitProcess ?? before?.structuredHost?.exitProcess ?? before?.structuredHost?.process;
      const pending = [...(before?.pendingHostExits ?? [])];
      const result = change(file);
      const after = file.entries[id];
      if (!after) return result;
      if (!after.previousHostExit && before?.previousHostExit) after.previousHostExit = before.previousHostExit;
      const current = after.hostExitProcess ?? after.structuredHost?.exitProcess ?? after.structuredHost?.process;
      if (prior && (!current || !sameRecordedProcessIdentity(prior, current))) pending.push({ process: prior, launchId: before?.structuredHostOperationId ?? null });
      pending.push(...(after.pendingHostExits ?? []));
      const retained = new Map<string, { process: ProcessIdentity; launchId: string | null }>();
      const seen = new Set<string>();
      for (const item of pending) {
        const identity = item.process;
        const processKey = JSON.stringify([identity.pid, identity.startIdentity, identity.bootEpoch ?? null]);
        if (seen.has(processKey)) continue;
        seen.add(processKey);
        if (current && sameRecordedProcessIdentity(identity, current)) continue;
        const evidence = readHostExit(identity);
        if (!evidence || evidence.unavailable || processIdentityStatus(identity) !== "dead" || hostExitWriterPending(identity)) {
          retained.set(processKey, item);
          continue;
        }
        const receipt = item.launchId ? file.receipts[item.launchId] : null;
        if (receipt?.key?.engine === key.engine && receipt.key.sessionId === key.sessionId && !receipt.hostExit) receipt.hostExit = clone(evidence);
        after.previousHostExit = clone(evidence);
        reclaimed.push(identity);
      }
      if (retained.size) after.pendingHostExits = [...retained.values()];
      else delete after.pendingHostExits;
      return result;
    });
    for (const identity of reclaimed) {
      try { reclaimHostExit(identity); }
      catch (error) { console.error("[host exit] could not reclaim retained receipts", error); }
    }
    return result;
  }

  upsert(entry: Omit<AgentRegistryEntry, "updatedAt">): AgentRegistryEntry {
    return this.mutateHostExit(entry.key, (file) => {
      const keyId = sessionKeyId(entry.key);
      const existing = file.entries[keyId];
      const survivors = existing?.structuredTerminationSurvivors ?? [];
      const requestedHost = preserveStructuredScope(existing?.structuredHost, entry.structuredHost === undefined ? existing?.structuredHost : entry.structuredHost);
      if (existing?.structuredHost?.signalDomain && existing.structuredHost.signalDomain.retired !== true && !requestedHost?.signalDomain) {
        throw new Error("structured host signal domain must be retired before replacement");
      }
      if (survivors.length > 0 && (!existing?.structuredHost?.process || !requestedHost?.process
        || !sameRecordedProcessIdentity(existing.structuredHost.process, requestedHost.process))) {
        throw new Error("structured host termination still has live survivors");
      }
      const replacement = { ...entry, ...(requestedHost !== undefined ? { structuredHost: requestedHost } : {}) };
      const changedHostPaths = activeHostPathsChangedByEntry(file, keyId, replacement);
      const readinessBefore = migrationReadinessSignature(file, entry.key.engine, changedHostPaths);
      const full = { ...replacement,
        ...(requestedHost?.exitProcess ?? requestedHost?.process ?? existing?.hostExitProcess
          ? { hostExitProcess: requestedHost?.exitProcess ?? requestedHost?.process ?? existing!.hostExitProcess } : {}),
        ...(survivors.length > 0 ? { structuredTerminationSurvivors: survivors } : {}), updatedAt: now() };
      file.entries[keyId] = full;
      advanceMigrationScopeRevision(file, entry.key.engine, readinessBefore, changedHostPaths);
      return clone(full);
    });
  }

  setStructuredHost(
    key: SessionKey,
    structuredHost: StructuredHostColumns | null,
    status?: AgentHostStatus,
  ): AgentRegistryEntry {
    invalidateAgentState(this.filename, key);
    return this.mutateHostExit(key, (file) => {
      const keyId = sessionKeyId(key);
      const entry = file.entries[keyId];
      if (!entry) throw new Error("agent registry entry is missing");
      if (entry.structuredHost?.signalDomain && entry.structuredHost.signalDomain.retired !== true && !structuredHost?.signalDomain) {
        throw new Error("structured host signal domain must be retired before replacement");
      }
      if ((entry.structuredTerminationSurvivors?.length ?? 0) > 0
        && (!structuredHost?.process || !entry.structuredHost?.process
          || !sameRecordedProcessIdentity(entry.structuredHost.process, structuredHost.process))) {
        throw new Error("structured host termination still has live survivors");
      }
      structuredHost = preserveStructuredScope(entry.structuredHost, structuredHost) ?? null;
      const replacement = {
        ...entry,
        structuredHost: structuredHost ? normalizeStructuredHost(structuredHost) : null,
        status: status ?? entry.status,
      };
      const changedHostPaths = activeHostPathsChangedByEntry(file, keyId, replacement);
      const readinessBefore = migrationReadinessSignature(file, key.engine, changedHostPaths);
      entry.hostExitProcess = structuredHost?.exitProcess ?? structuredHost?.process ?? entry.structuredHost?.exitProcess ?? entry.structuredHost?.process ?? entry.hostExitProcess;
      entry.structuredHost = structuredHost ? normalizeStructuredHost(structuredHost) : null;
      if (status) entry.status = status;
      entry.updatedAt = now();
      advanceMigrationScopeRevision(file, key.engine, readinessBefore, changedHostPaths);
      return clone(entry);
    });
  }

  /** Clears a structured row after its host was ended. `expected` binds the
      clearing to the process the caller actually terminated: a row that names
      a different live process belongs to a replacement host and is left
      alone, inside the same mutation that would otherwise clear it (#1199). */
  terminateStructuredHost(
    key: SessionKey,
    expected?: Readonly<ProcessIdentity>,
    confirmedSurvivors: readonly ProcessIdentity[] = [],
    expectedCustody?: StructuredHostCustody | null,
    confirmedScope: AgentScopeIdentity | null = null,
  ): boolean {
    return this.mutateHostExit(key, (file) => {
      const keyId = sessionKeyId(key);
      const entry = file.entries[keyId];
      if (!entry) return false;
      if (!sameAgentScope(recordedAgentScope(entry.structuredHost), confirmedScope)) return false;
      const current = recordedScopeProcess(entry.structuredHost);
      if (expectedCustody !== undefined) {
        if (!expectedCustody || entry.claimEpoch !== expectedCustody.claimEpoch
          || entry.claimOwner !== expectedCustody.claimOwner
          || (entry.structuredHost?.writerClaimEpoch ?? null) !== expectedCustody.writerClaimEpoch
          || ((current === null) !== (expectedCustody.process === null))
          || (current && expectedCustody.process && !sameRecordedProcessIdentity(current, expectedCustody.process))) return false;
      }
      if (expected && current && !sameRecordedProcessIdentity(current, expected)) return false;
      const retained = entry.structuredTerminationSurvivors ?? [];
      if (retained.length > 0 && (!expected || !current || !sameRecordedProcessIdentity(current, expected))) return false;
      const confirmed = new Set(confirmedSurvivors.map(identity => `${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`));
      if (retained.some(identity => !confirmed.has(`${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`))) return false;
      const domain = entry.structuredHost?.signalDomain;
      if (domain && [domain.monitor, domain.bubblewrap, domain.init, domain.native].some(identity => processIdentityStatus(identity) !== "dead")) return false;
      const retiredHost = entry.structuredHost ? { ...entry.structuredHost } : null;
      if (retiredHost && confirmedScope) {
        delete retiredHost.scope;
        if (retiredHost.memory) retiredHost.memory = { ...retiredHost.memory, unit: null };
      }
      const replacement = {
        ...entry,
        host: null,
        hostExitProcess: entry.structuredHost?.exitProcess ?? current ?? entry.hostExitProcess,
        structuredHost: domain ? { ...retiredHost!, endpoint: "stdio:released", process: null, activeTurnRef: null,
          pendingAttention: [], activeFlags: [], signalDomain: { ...domain, retired: true as const } } : null,
        structuredTerminationSurvivors: [],
        status: "dead" as const,
        claimOwner: null,
        pendingAction: null,
      };
      const changedHostPaths = activeHostPathsChangedByEntry(file, keyId, replacement);
      const readinessBefore = migrationReadinessSignature(file, key.engine, changedHostPaths);
      Object.assign(entry, replacement, { updatedAt: now() });
      advanceMigrationScopeRevision(file, key.engine, readinessBefore, changedHostPaths);
      return true;
    });
  }

  /** Retains exact captured tree identities, bound to their root row. */
  recordStructuredTerminationSurvivors(
    key: SessionKey,
    expectedRoot: Readonly<ProcessIdentity>,
    survivors: readonly ProcessIdentity[],
  ): boolean {
    return this.captureStructuredTerminationSurvivors(key, expectedRoot, survivors) !== null;
  }

  /** The same write, returned as a receipt a caller can undo. A termination
      captures its tree before its first effect, and one that is then refused
      before anything was signalled or released owes the row nothing: the
      receipt names exactly the identities this capture added and the revision
      it replaced, so withdrawing it cannot remove another capture's evidence. */
  captureStructuredTerminationSurvivors(
    key: SessionKey,
    expectedRoot: Readonly<ProcessIdentity>,
    survivors: readonly ProcessIdentity[],
    source = "unspecified",
    decision?: StructuredTerminationDecisionContext,
  ): StructuredTerminationCapture | null {
    let observedDecision: Record<string, unknown> | undefined;
    const capture = this.mutate((file): StructuredTerminationCapture | null => {
      const entry = file.entries[sessionKeyId(key)];
      const current = recordedScopeProcess(entry?.structuredHost);
      if (!entry || !current || !sameRecordedProcessIdentity(current, expectedRoot)) return null;
      if (decision) {
        observedDecision = structuredTerminationDecision(file, entry, {
          caller: STRUCTURED_TERMINATION_CALLERS.includes(decision.caller) ? decision.caller : null,
          claimRefusal: decision.claimRefusal && STRUCTURED_CLAIM_REFUSALS.includes(decision.claimRefusal) ? decision.claimRefusal : null,
        }, this.filename);
      }
      const identityKey = (identity: Readonly<ProcessIdentity>) => `${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`;
      const retainedField = entry.structuredTerminationSurvivors !== undefined;
      const identities = new Map((entry.structuredTerminationSurvivors ?? []).map(identity => [identityKey(identity), identity]));
      const added: ProcessIdentity[] = [];
      for (const identity of survivors) {
        if (!identities.has(identityKey(identity))) added.push({ ...identity });
        identities.set(identityKey(identity), { ...identity });
      }
      const previousUpdatedAt = entry.updatedAt;
      const previousCaptureId = typeof entry.structuredTerminationCaptureId === "string" ? entry.structuredTerminationCaptureId : null;
      const captureId = crypto.randomUUID();
      entry.structuredTerminationSurvivors = [...identities.values()];
      entry.structuredTerminationCaptureId = captureId;
      entry.updatedAt = now();
      return { added, retainedField, previousUpdatedAt, updatedAt: entry.updatedAt, captureId, previousCaptureId };
    });
    if (capture) {
      journalStructuredTermination(this.filename, {
        at: capture.updatedAt, event: "captured", source, key: sessionKeyId(key), root: expectedRoot.pid,
        pids: survivors.map(identity => identity.pid), added: capture.added.map(identity => identity.pid),
        ...(observedDecision ? { decision: observedDecision } : {}),
      });
    }
    return capture;
  }

  /** Undoes one capture whose termination had no effect. Only the identities
      that capture added leave the row. The earlier revision stamp returns only
      while the capture is still the row's newest write, so a row nobody else
      touched reads exactly as it did before the stop was considered.
      A later capture of the same tree (another stop that may already be
      signalling it) takes the identities over: this capture is released
      and the row keeps every identity, because only that later stop knows
      whether they still run. True once this capture no longer holds the row. */
  withdrawStructuredTerminationSurvivors(
    key: SessionKey,
    expectedRoot: Readonly<ProcessIdentity>,
    capture: Readonly<StructuredTerminationCapture>,
    source = "unspecified",
  ): boolean {
    const outcome = this.mutate((file): "withdrawn" | "superseded" | null => {
      const entry = file.entries[sessionKeyId(key)];
      const current = entry?.structuredHost?.process ?? null;
      if (!entry || !current || !sameRecordedProcessIdentity(current, expectedRoot)) return null;
      if (entry.structuredTerminationCaptureId !== capture.captureId) return "superseded";
      const identityKey = (identity: Readonly<ProcessIdentity>) => `${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`;
      const withdrawn = new Set(capture.added.map(identityKey));
      const remaining = (entry.structuredTerminationSurvivors ?? []).filter(identity => !withdrawn.has(identityKey(identity)));
      if (remaining.length === 0 && !capture.retainedField) delete entry.structuredTerminationSurvivors;
      else entry.structuredTerminationSurvivors = remaining;
      if (capture.previousCaptureId === null) delete entry.structuredTerminationCaptureId;
      else entry.structuredTerminationCaptureId = capture.previousCaptureId;
      entry.updatedAt = entry.updatedAt === capture.updatedAt ? capture.previousUpdatedAt : now();
      return "withdrawn";
    });
    journalStructuredTermination(this.filename, {
      at: now(), event: outcome === "withdrawn" ? "withdrawn" : outcome === "superseded" ? "withdrawal-superseded" : "withdrawal-refused",
      source, key: sessionKeyId(key), root: expectedRoot.pid,
      removed: outcome === "superseded" ? [] : capture.added.map(identity => identity.pid),
    });
    return outcome !== null;
  }

  /** Lifts a captured termination tree from its row once every identity it
      retained is confirmed gone, and changes nothing else: the stopped root
      stays recorded, proven dead, so a claim that follows reads the columns
      it would have read had the host been reaped (#2790). Bound to the root
      the capture named. A retained identity this caller did not confirm, or
      one that may still run, keeps the whole capture as the replacement fence. */
  settleStructuredTerminationSurvivors(
    key: SessionKey,
    expectedRoot: Readonly<ProcessIdentity>,
    confirmedSurvivors: readonly ProcessIdentity[],
    source = "unspecified",
    confirmedScope: AgentScopeIdentity | null = null,
  ): boolean {
    const identityKey = (identity: Readonly<ProcessIdentity>) => `${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`;
    const settled = this.mutate((file): ProcessIdentity[] | null => {
      const entry = file.entries[sessionKeyId(key)];
      const current = recordedScopeProcess(entry?.structuredHost);
      if (!entry || !current || !sameRecordedProcessIdentity(current, expectedRoot) || this.ownerAlive(current)) return null;
      if (!sameAgentScope(recordedAgentScope(entry.structuredHost), confirmedScope)) return null;
      const retained = entry.structuredTerminationSurvivors ?? [];
      const confirmed = new Set(confirmedSurvivors.map(identityKey));
      if (retained.some(identity => !confirmed.has(identityKey(identity)) || this.ownerAlive(identity))) return null;
      const domain = entry.structuredHost?.signalDomain;
      if (domain) {
        if ([domain.monitor, domain.bubblewrap, domain.init, domain.native].some(identity => processIdentityStatus(identity) !== "dead")) return null;
        entry.structuredHost!.signalDomain = { ...domain, retired: true };
        entry.updatedAt = now();
      }
      if (entry.structuredHost && confirmedScope) {
        delete entry.structuredHost.scope;
        if (entry.structuredHost.memory) entry.structuredHost.memory = { ...entry.structuredHost.memory, unit: null };
      }
      if (confirmedScope) entry.updatedAt = now();
      if (entry.structuredTerminationSurvivors === undefined) return [];
      delete entry.structuredTerminationSurvivors;
      entry.updatedAt = now();
      return clone(retained);
    });
    if (settled && settled.length > 0) {
      journalStructuredTermination(this.filename, {
        at: now(), event: "settled", source, key: sessionKeyId(key), root: expectedRoot.pid,
        pids: settled.map(identity => identity.pid),
      });
    }
    return settled !== null;
  }

  /**
   * Ends the publication marker a process-less launch left on its row (#2020).
   *
   * A headless flow reviewer is settled `starting` with `pendingAction:
   * "spawn"` and no host, and nothing that watches hosts ever clears such a
   * row: it read as `synchronizing` for good, so every message to the
   * finished reviewer was refused. Applied only to the row this completed
   * receipt settled, and only while that row names no host, no structured
   * process and no claim. The row then reads `reclaimed`, and a later message
   * resumes the reviewer's session like any other finished agent's.
   */
  endHostlessSpawn(launchId: string): boolean {
    if (!this.readKeyed((file) => this.hostlessSpawnMarker(file, launchId) !== null)) return false;
    return this.mutate((file) => {
      const entry = this.hostlessSpawnMarker(file, launchId);
      if (!entry) return false;
      this.clearHostlessSpawnMarker(file, entry);
      return true;
    });
  }

  /**
   * The startup half of {@link endHostlessSpawn}: rows that finished before
   * the marker was ever cleared. `isRunning` answers for the process that
   * launch started, so a reviewer still working keeps its fence: resuming it
   * would put a second writer on the same session.
   */
  repairHostlessSpawnMarkers(isRunning: (launchId: string) => boolean): number {
    const file = this.readOnlySnapshot();
    const pending = registryLivenessRows(file).entries.flatMap(entry => {
      if (entry.pendingAction !== "spawn") return [];
      return registryRowsMatching(file, "receipts", "key.sessionId", entry.key.sessionId)
        .filter(receipt => receipt.purpose === "launch" && this.hostlessSpawnMarker(file, receipt.launchId) === entry)
        .map(receipt => receipt.launchId);
    }).filter(launchId => !isRunning(launchId));
    if (pending.length === 0) return 0;
    const ended = new Set(pending);
    return this.mutate((file) => {
      let repaired = 0;
      for (const launchId of ended) {
        const marker = this.hostlessSpawnMarker(file, launchId);
        if (!marker || file.receipts[launchId]?.purpose !== "launch") continue;
        this.clearHostlessSpawnMarker(file, marker);
        repaired += 1;
      }
      return repaired;
    });
  }

  private hostlessSpawnMarker(file: RegistryFile, launchId: string): AgentRegistryEntry | null {
    const receipt = file.receipts[launchId];
    if (!receipt || receipt.state !== "completed" || receipt.transport !== null || !receipt.key) return null;
    const entry = file.entries[sessionKeyId(receipt.key)];
    if (!entry
      || entry.pendingAction !== "spawn"
      || entry.host !== null
      || (entry.structuredHost !== null && entry.structuredHost !== undefined)
      || entry.claimOwner !== null
      || entry.artifactPath !== receipt.artifactPath) return null;
    return entry;
  }

  private clearHostlessSpawnMarker(file: RegistryFile, entry: AgentRegistryEntry): void {
    const keyId = sessionKeyId(entry.key);
    const replacement = { ...entry, status: "dead" as const, pendingAction: null };
    const changedHostPaths = activeHostPathsChangedByEntry(file, keyId, replacement);
    const readinessBefore = migrationReadinessSignature(file, entry.key.engine, changedHostPaths);
    Object.assign(entry, replacement, { updatedAt: now() });
    advanceMigrationScopeRevision(file, entry.key.engine, readinessBefore, changedHostPaths);
  }

  /** Clears an inactive structured row. Reconciliation callers supply their
      observed process and claim epoch so replacement rows fail the comparison
      inside the same registry mutation. */
  terminateInactiveStructuredHost(
    conversationId: ViewerConversationId,
    key: SessionKey,
    expected?: Readonly<{ process: ProcessIdentity; claimEpoch: number }>,
    explicitKillEpoch?: number | null,
  ): false | "current" | "predecessor" {
    return this.mutate((file) => {
      const conversation = file.conversations[conversationId];
      const keyId = sessionKeyId(key);
      const entry = file.entries[keyId];
      if (entry?.structuredHost?.scope || entry?.structuredHost?.memory?.unit) return false;
      // Recovery must prove the writer gone. Explicit kill settlement passes
      // no expected custody and can close its own Viewer's dead wrapper.
      if (expected && entry?.claimOwner) {
        const owner = structuredClaimIdentity(entry.claimOwner);
        if (!owner || this.ownerAlive(owner)) return false;
      }
      const structuredProcess = entry?.structuredHost?.process ?? null;
      const retainedSurvivors = entry?.structuredTerminationSurvivors ?? [];
      const domain = entry?.structuredHost?.signalDomain;
      const staleStructuredWrapper = structuredProcess !== null && !this.ownerAlive(structuredProcess);
      // A wrapper can exit between recording its exit and releasing its
      // writer. Only an explicit kill admitted for this same epoch may retire
      // that orphan, with independent proof for both recorded processes.
      const exit = entry?.structuredHost?.exitProcess ?? entry?.hostExitProcess;
      const owner = entry?.claimOwner && structuredClaimIdentity(entry.claimOwner);
      const exitedWriter = explicitKillEpoch != null && entry?.claimEpoch === explicitKillEpoch
        && !structuredProcess && exit && processIdentityStatus(exit) === "dead"
        && owner && processIdentityStatus(owner) === "dead";
      if (!conversation
        || conversation.engine !== key.engine
        || !conversation.generations.some((generation) => generation.id === key.sessionId)
        || !entry
        || (explicitKillEpoch !== undefined && (entry.claimEpoch !== explicitKillEpoch
          || !structuredProcess && exit && processIdentityStatus(exit) !== "dead"))
        || (expected && (!structuredProcess
          || !sameRecordedProcessIdentity(structuredProcess, expected.process)
          || entry.claimEpoch !== expected.claimEpoch
          || entry.structuredHost?.writerClaimEpoch !== expected.claimEpoch))
        || entry.host
        || retainedSurvivors.length > 0
        || (domain && [domain.monitor, domain.bubblewrap, domain.init, domain.native].some(identity => processIdentityStatus(identity) !== "dead"))
        || (structuredProcess !== null && !staleStructuredWrapper)
        || (entry.claimOwner && !staleStructuredWrapper && !exitedWriter)
        || (!staleStructuredWrapper && entry.status !== "dead" && entry.status !== "unhosted")) return false;
      const replacement = {
        ...entry,
        host: null,
        hostExitProcess: entry.structuredHost?.exitProcess ?? structuredProcess ?? entry.hostExitProcess,
        structuredHost: domain ? { ...entry.structuredHost!, endpoint: "stdio:released", process: null, activeTurnRef: null,
          pendingAttention: [], activeFlags: [], signalDomain: { ...domain, retired: true as const } } : null,
        status: "dead" as const,
        claimOwner: null,
        pendingAction: null,
      };
      const changedHostPaths = activeHostPathsChangedByEntry(file, keyId, replacement);
      const readinessBefore = migrationReadinessSignature(file, key.engine, changedHostPaths);
      Object.assign(entry, replacement, { updatedAt: now() });
      advanceMigrationScopeRevision(file, key.engine, readinessBefore, changedHostPaths);
      return conversation.generations.at(-1)?.id === key.sessionId ? "current" : "predecessor";
    });
  }

  /** The claim and the pre-exec proof change under the same registry lock.
      Consume the proof before any native permit, even for a fallback. */
  setWorkerPreparation(claim: AgentRegistryEntry, grant: string, preparing: boolean): void {
    this.mutate(file => {
      const current = file.entries[sessionKeyId(claim.key)];
      if (!current?.claimOwner || current.claimOwner !== claim.claimOwner || current.claimEpoch !== claim.claimEpoch
        || current.structuredHost?.writerClaimEpoch !== claim.claimEpoch || current.structuredWriterRetired
        || current.structuredHost.process || current.pendingHostExits?.length || current.structuredTerminationSurvivors?.length)
        throw new Error("worker adoption claim changed");
      if (preparing) current.workerPreparation = { grant, epoch: claim.claimEpoch };
      else {
        if (current.workerPreparation?.grant !== grant || current.workerPreparation.epoch !== claim.claimEpoch)
          throw new Error("worker preparation changed");
        delete current.workerPreparation;
      }
    });
  }

  /** Writes mutable host state only while the caller still owns its writer fence. */
  setStructuredHostClaimed(
    key: SessionKey,
    structuredHost: StructuredHostColumns,
    status: AgentHostStatus,
    claimOwner: string,
    claimEpoch: number,
    releaseClaim = false,
  ): AgentRegistryEntry | null {
    invalidateAgentState(this.filename, key);
    return this.mutateHostExit(key, (file) => {
      const keyId = sessionKeyId(key);
      const entry = file.entries[keyId];
      if (!entry?.structuredHost
        || entry.claimOwner !== claimOwner
        || entry.claimEpoch !== claimEpoch
        || entry.structuredHost.writerClaimEpoch !== claimEpoch
        || (entry.structuredWriterRetired && (!releaseClaim || (status !== "dead" && status !== "unhosted")))
        || (entry.structuredTerminationSurvivors?.length ?? 0) > 0) return null;
      let normalizedHost = normalizeStructuredHost(preserveStructuredScope(entry.structuredHost, structuredHost));
      if (releaseClaim && normalizedHost && !normalizedHost.protocolVersion) {
        normalizedHost.protocolVersion = entry.structuredHost.protocolVersion;
      }
      const handoffClaimEpoch = entry.structuredHost.releaseHandoffClaimEpoch;
      const completesHandoff = entry.pendingAction === "handoff"
        && Boolean(normalizedHost?.process)
        && handoffClaimEpoch !== undefined
        && claimEpoch > handoffClaimEpoch;
      if (normalizedHost && completesHandoff) {
        const { releaseHandoffClaimEpoch: _completedHandoff, ...activeHost } = normalizedHost;
        normalizedHost = activeHost;
      } else if (normalizedHost && entry.pendingAction === "handoff" && handoffClaimEpoch !== undefined) {
        normalizedHost = { ...normalizedHost, releaseHandoffClaimEpoch: handoffClaimEpoch };
      }
      if (!releaseClaim
        && entry.status === status
        && !completesHandoff
        && isDeepStrictEqual(normalizeStructuredHost(entry.structuredHost), normalizedHost)) return clone(entry);
      const replacement = {
        ...entry,
        structuredHost: normalizedHost,
        status,
        ...(completesHandoff ? { pendingAction: null } : {}),
      };
      const changedHostPaths = activeHostPathsChangedByEntry(file, keyId, replacement);
      const readinessBefore = migrationReadinessSignature(file, key.engine, changedHostPaths);
      entry.structuredHost = replacement.structuredHost;
      entry.hostExitProcess = normalizedHost?.exitProcess ?? normalizedHost?.process ?? entry.hostExitProcess;
      entry.status = status;
      entry.pendingAction = replacement.pendingAction;
      if (releaseClaim) entry.claimOwner = null;
      entry.updatedAt = now();
      advanceMigrationScopeRevision(file, key.engine, readinessBefore, changedHostPaths);
      return clone(entry);
    });
  }

  /** Records a release handoff for one exact active engine. The process fence
      prevents an old registration from appointing a replacement that took the
      same session key concurrently. Publish any required cut after checking
      that fence and before committing the handoff marker. */
  markStructuredHostHandoff(key: SessionKey, expected: Readonly<ProcessIdentity>, publishCut?: () => void): boolean {
    invalidateAgentState(this.filename, key);
    return this.mutate((file) => {
      const entry = file.entries[sessionKeyId(key)];
      const structuredHost = entry?.structuredHost;
      const current = structuredHost?.process;
      if (!entry?.claimOwner || entry.structuredWriterRetired || !structuredHost || !current || expected.startIdentity === null
        || !sameRecordedProcessIdentity(current, expected)) return false;
      const replacement = {
        ...entry,
        pendingAction: "handoff" as const,
        structuredHost: {
          ...structuredHost,
          releaseHandoffClaimEpoch: entry.claimEpoch,
        },
      };
      const changedHostPaths = activeHostPathsChangedByEntry(file, sessionKeyId(key), replacement);
      const readinessBefore = migrationReadinessSignature(file, key.engine, changedHostPaths);
      publishCut?.();
      entry.pendingAction = replacement.pendingAction;
      entry.structuredHost = replacement.structuredHost;
      entry.updatedAt = now();
      advanceMigrationScopeRevision(file, key.engine, readinessBefore, changedHostPaths);
      return true;
    });
  }

  /** A refused checkpoint can still hold native custody while teardown is
      pending. Keep its claim available to the identity-fenced stop. */
  structuredHostWriteHeldByTermination(key: SessionKey, claimOwner: string, claimEpoch: number): boolean {
    return this.readKeyed(file => {
      const entry = file.entries[sessionKeyId(key)];
      return entry?.claimOwner === claimOwner
      && entry.claimEpoch === claimEpoch
      && entry.structuredHost?.writerClaimEpoch === claimEpoch
      && (entry.structuredWriterRetired === true || (entry.structuredTerminationSurvivors?.length ?? 0) > 0);
    });
  }

  ownsStructuredHostClaim(key: SessionKey, claimOwner: string, claimEpoch: number): boolean {
    return this.readKeyed(file => {
      const entry = file.entries[sessionKeyId(key)];
      return entry?.claimOwner === claimOwner
      && entry.structuredWriterRetired !== true
      && entry.claimEpoch === claimEpoch
      && entry.structuredHost?.writerClaimEpoch === claimEpoch;
    });
  }

  /** Atomically claims a stale structured row and advances its writer fence.
      Resume setup may seed a missing entry for imported history in this lock. */
  claimStructuredHost(
    key: SessionKey,
    owner: ProcessIdentity,
    options: {
      allowUnhosted?: boolean;
      /** Reattach this exact native Codex listener after its writer died. */
      reconnectCodex?: { endpoint: string; process: ProcessIdentity };
      reclaimUnverifiedOwner?: boolean;
      setupHost?: StructuredHostColumns;
      setupEntry?: Pick<AgentRegistryEntry, "artifactPath" | "cwd" | "accountId" | "launchProfile">;
      decision?: StructuredHostClaimDecision;
      /** Startup selected this generation solely because a send was open. */
      requiredDelivery?: ViewerConversationId;
    } = {},
  ): AgentRegistryEntry | null {
    invalidateAgentState(this.filename, key);
    if (options.decision) options.decision.refusal = null;
    const refuse = (reason: StructuredHostClaimRefusal): null => {
      if (options.decision) options.decision.refusal = reason;
      return null;
    };
    return this.mutate((file) => {
      const keyId = sessionKeyId(key);
      const existing = file.entries[keyId];
      const entry: AgentRegistryEntry | null = existing ?? (options.allowUnhosted === true && options.setupHost && options.setupEntry
        ? { ...clone(options.setupEntry), key, status: "unhosted" as const, host: null,
          claimEpoch: 0, claimOwner: null, pendingAction: "resume" as const, updatedAt: now() }
        : null);
      if (!entry) return refuse("missing-entry");
      if (options.requiredDelivery) {
        const conversation = file.conversations[options.requiredDelivery];
        const canonical = resolveConversationAlias(file, options.requiredDelivery);
        if (!conversation || conversation.supersededBy || conversation.engine !== key.engine
          || conversation.generations.at(-1)?.id !== key.sessionId
          || !conversationIdsResolvingTo(file, canonical).some(id =>
            registryOpenDeliveryKeys(file, id, ["held", "assigned", "delivery-uncertain"], "", 1).length)) {
          return refuse("work-settled");
        }
      }
      if (entry.structuredWriterRetired) return refuse("archived-writer");
      // Every claimant (boot, resume and retry) must retain the predecessor's
      // writer epoch until native setup has confirmed cleanup.
      if (unfinishedStructuredAdoption(file, key)) return refuse("adoption-pending");
      // A dead-host cleanup clears these columns. Resume setup must publish
      // its writer claim before starting the replacement host, under this lock.
      const structuredHost = entry.structuredHost
        ?? (!entry.host && options.allowUnhosted === true ? options.setupHost : null);
      if (!structuredHost) return refuse("missing-host");
      if ((entry.structuredTerminationSurvivors?.length ?? 0) > 0) return refuse("termination-survivors");
      if (structuredHost.signalDomain && structuredHost.signalDomain.retired !== true
        && (!options.reconnectCodex || structuredHost.kind !== "codex-app-server"
          || structuredHost.endpoint !== options.reconnectCodex.endpoint
          || !sameRecordedProcessIdentity(structuredHost.signalDomain.native, options.reconnectCodex.process)
          || !agentSignalDomainAlive(structuredHost.signalDomain))) return refuse("signal-domain");
      if (recordedAgentScope(structuredHost) && (!options.reconnectCodex
        || !structuredHost.process || !sameRecordedProcessIdentity(structuredHost.process, options.reconnectCodex.process))) return refuse("agent-scope");
      if (entry.status === "unhosted" && options.allowUnhosted !== true) return refuse("unhosted");
      /* Adoption builds its host options from the entry this returns, and a
         mutation loads rows lazily rather than from an assembled snapshot, so
         the origin decision is applied to this one row here (#739). */
      reboundEntryMcpGrant(file, key, this.mcpGrantPolicy, entryGrantAttestors(file, key));
      /* A recorded engine process that may still run owns the session,
         whatever the row's status says. A host publishes `dead` when its
         stream fails and reaps the child later, and a Viewer generation that
         ends in between leaves a terminal row over a live engine still
         writing in its worktree. Granting the claim then starts a second
         engine beside it (#2790). Callers that may stop the orphan do so by
         its recorded identity and claim again once it is proven gone. */
      const liveHost = structuredHost.process;
      if (liveHost && this.ownerAlive(liveHost)) {
        const reconnect = options.reconnectCodex;
        if (!reconnect || structuredHost.kind !== "codex-app-server"
          || !structuredHost.endpoint.startsWith("codex-unix:")
          || structuredHost.endpoint !== reconnect.endpoint
          || !liveHost.startIdentity || liveHost.pid !== reconnect.process.pid
          || liveHost.startIdentity !== reconnect.process.startIdentity
          || liveHost.bootEpoch !== reconnect.process.bootEpoch) return refuse("live-native");
      }
      const requestedOwner = structuredClaimOwner(owner);
      if (entry.claimOwner) {
        const priorOwner = structuredClaimIdentity(entry.claimOwner);
        const reclaimUnverifiedOwner = options.reclaimUnverifiedOwner === true
          && structuredHost.process === null
          && priorOwner?.startIdentity === null
          && owner.startIdentity !== null;
        if (!priorOwner || (this.ownerAlive(priorOwner) && !reclaimUnverifiedOwner)) return refuse("writer-owned");
      }
      const claimedHost = normalizeStructuredHost({ ...structuredHost, writerClaimEpoch: entry.claimEpoch + 1 });
      if (!claimedHost) return refuse("missing-host");
      entry.claimOwner = requestedOwner;
      entry.claimEpoch += 1;
      entry.structuredHost = claimedHost;
      entry.updatedAt = now();
      if (!existing) {
        const changedHostPaths = activeHostPathsChangedByEntry(file, keyId, entry);
        const readinessBefore = migrationReadinessSignature(file, key.engine, changedHostPaths);
        file.entries[keyId] = entry;
        reboundEntryMcpGrant(file, key, this.mcpGrantPolicy, entryGrantAttestors(file, key));
        advanceMigrationScopeRevision(file, key.engine, readinessBefore, changedHostPaths);
      }
      return clone(entry);
    });
  }

  markUnhosted(key: SessionKey): void {
    this.mutate((file) => {
      const entry = file.entries[sessionKeyId(key)];
      if (!entry) return;
      const status = entry.structuredHost?.process ? entry.status : "unhosted";
      const replacement = { ...entry, status };
      const changedHostPaths = activeHostPathsChangedByEntry(file, sessionKeyId(key), replacement);
      const readinessBefore = migrationReadinessSignature(file, key.engine, changedHostPaths);
      entry.status = status;
      entry.updatedAt = now();
      advanceMigrationScopeRevision(file, key.engine, readinessBefore, changedHostPaths);
    });
  }

  claim(key: SessionKey, owner: string): AgentRegistryEntry {
    return this.mutate((file) => {
      const entry = file.entries[sessionKeyId(key)];
      if (!entry) throw new Error("agent registry entry is missing");
      if (unfinishedStructuredAdoption(file, key)) throw new Error("structured adoption cleanup is pending");
      if (entry.claimOwner && entry.claimOwner !== owner) throw new Error("agent session is claimed by another operation");
      entry.claimOwner = owner;
      entry.claimEpoch += 1;
      entry.updatedAt = now();
      return clone(entry);
    });
  }

  releaseClaim(key: SessionKey, owner: string): void {
    this.mutate((file) => {
      const entry = file.entries[sessionKeyId(key)];
      if (entry?.claimOwner === owner) {
        entry.claimOwner = null;
        entry.updatedAt = now();
      }
    });
  }

  /** Releases a structured writer only while both ownership fences still match. */
  releaseStructuredHostClaim(key: SessionKey, owner: string, claimEpoch: number): boolean {
    invalidateAgentState(this.filename, key);
    return this.mutate((file) => {
      const entry = file.entries[sessionKeyId(key)];
      if (!entry?.structuredHost
        || entry.claimOwner !== owner
        || entry.claimEpoch !== claimEpoch
        || entry.structuredHost.writerClaimEpoch !== claimEpoch) return false;
      entry.claimOwner = null;
      entry.updatedAt = now();
      return true;
    });
  }

  /**
   * Releases a resume setup claim that nothing can still finish.
   *
   * A resume claims the row for this process with pending host columns
   * (`stdio:pending`, no process) before it starts the engine. When that
   * setup died before staging its identity, the receipt was failed later by
   * the setup census and the claim stayed on the row, owned by this very
   * Viewer, which is alive: every later resume of the conversation was
   * refused as writer-owned until the Viewer restarted. Released only when
   * the claim is this process's own, the row records no engine and no
   * adoption cleanup, and no open launch other than `exceptLaunchId` names
   * this row. The claim epoch stays, so a late step of the abandoned setup is
   * fenced off by its epoch. True when released.
   */
  releaseAbandonedResumeSetupClaim(key: SessionKey, owner: ProcessIdentity, exceptLaunchId: string): boolean {
    invalidateAgentState(this.filename, key);
    return this.mutate((file) => {
      const entry = file.entries[sessionKeyId(key)];
      const host = entry?.structuredHost;
      if (!entry || !host || entry.claimOwner !== structuredClaimOwner(owner)
        || host.process !== null || host.endpoint !== "stdio:pending" || host.writerClaimEpoch !== entry.claimEpoch
        || (entry.structuredTerminationSurvivors?.length ?? 0) > 0 || recordedAgentScope(host)
        || unfinishedStructuredAdoption(file, key)) return false;
      const open = (receipt: SpawnReceipt) => receipt.launchId !== exceptLaunchId
        && CLAIMABLE_RECEIPT_STATES.has(receipt.state);
      if (registryRowsMatching(file, "receipts", "key.sessionId", key.sessionId).some(open)
        || registryRowsMatching(file, "receipts", "artifactPath", entry.artifactPath).some(open)) return false;
      entry.claimOwner = null;
      entry.updatedAt = now();
      return true;
    });
  }

  /** Cross-process operation lock. Stale owners include their process start
      identity and may be recovered by an explicit caller after verification. */
  async withOperationLock<T>(key: SessionKey, owner: ProcessIdentity, fn: () => Promise<T>, options?: { waitMs: number }): Promise<T> {
    if (options && (!Number.isFinite(options.waitMs) || options.waitMs < 0)) throw new Error("invalid registry operation admission budget");
    const lock = `${this.filename}.locks/${encodeURIComponent(sessionKeyId(key))}`;
    const claim = await this.acquireLockAsync(lock, owner, options?.waitMs);
    try {
      return await fn();
    } finally {
      this.releaseLock(claim);
    }
  }

  reconcileSpawnReceipts(live: Iterable<SessionKey>): void {
    const liveIds = new Set([...live].map(sessionKeyId));
    this.mutate((file) => {
      for (const entry of Object.values(file.entries)) {
        if (liveIds.has(sessionKeyId(entry.key))) entry.pendingAction = null;
      }
      for (const receipt of registryRowsMatching(file, "receipts", "state", "starting")) {
        if (receipt.state !== "starting" || !receipt.artifactPath) continue;
        const key = Object.values(file.entries).find((entry) => entry.artifactPath === receipt.artifactPath)?.key;
        if (key && liveIds.has(sessionKeyId(key))) receipt.state = "completed";
      }
    });
  }

  /** Repairs only historical structured rows whose completed launch receipt
      proves the exact current generation and whose full recorded ownership is
      still live. This is intentionally a startup-only repair: an incomplete,
      mismatched, handoff, or unverifiable row remains untouched. */
  repairCompletedStructuredSpawnMarkers(key?: SessionKey): number {
    const canRepair = (file: RegistryFile, entry: AgentRegistryEntry): boolean => {
      if (entry.pendingAction !== "spawn"
        || entry.host !== null
        || entry.status === "dead"
        || entry.status === "unhosted") return false;
      const receiptCandidates = entry.structuredHostOperationId == null
        ? registryRowsMatching(file, "receipts", "artifactPath", entry.artifactPath)
        : [file.receipts[entry.structuredHostOperationId]].filter((receipt): receipt is SpawnReceipt => Boolean(receipt));
      const matchingReceipts = receiptCandidates.filter((receipt) =>
        receipt.state === "completed"
          && receipt.transport === "structured"
          && receipt.purpose === "launch"
          && receipt.engine === entry.key.engine
          && receipt.cwd === entry.cwd
          && receipt.accountId === entry.accountId
          && receipt.key !== null
          && sessionKeyId(receipt.key) === sessionKeyId(entry.key)
          && receipt.artifactPath === entry.artifactPath);
      if (matchingReceipts.length !== 1) return false;
      const receipt = matchingReceipts[0]!;
      const host = entry.structuredHost;
      const process = host?.process ?? null;
      const owner = structuredClaimIdentity(entry.claimOwner ?? "");
      if (!host
        || host.writerClaimEpoch !== entry.claimEpoch
        || !process
        || !owner
        || !hasCompleteProcessIdentity(process)
        || !hasCompleteProcessIdentity(owner)) return false;
      const conversation = registryConversationsForEntryKey(file, sessionKeyId(entry.key)).find((candidate) =>
        candidate.engine === entry.key.engine
          && candidate.generations.at(-1)?.id === entry.key.sessionId
          && !candidate.supersededBy);
      if (!conversation || resolveConversationAlias(file, receipt.conversationId) !== conversation.id) return false;
      /* `ownerAlive` is the registry's injected may-own fence. The status
         checks add the stronger current identity proof, so PID-only or
         otherwise unverifiable evidence cannot authorize a marker clear. */
      return processIdentityStatus(process) === "alive"
        && processIdentityStatus(owner) === "alive"
        && this.ownerAlive(process)
        && this.ownerAlive(owner);
    };
    if (key) return this.mutate(file => {
      const entry = file.entries[sessionKeyId(key)];
      if (!entry || !canRepair(file, entry)) return 0;
      entry.pendingAction = null;
      entry.updatedAt = now();
      return 1;
    });
    const snapshot = this.readOnlySnapshot();
    if (!Object.values(snapshot.entries).some((entry) => canRepair(snapshot, entry))) return 0;
    return this.mutate((file) => {
      let repaired = 0;
      for (const entry of Object.values(file.entries)) {
        if (!canRepair(file, entry)) continue;
        entry.pendingAction = null;
        entry.updatedAt = now();
        repaired += 1;
      }
      return repaired;
    });
  }

  /** Observation may enrich only the receipt named by the pane marker. Engine
      and cwd are validation evidence; they never select a launch receipt. */
  completeObservedSpawn(launchId: string, entry: Omit<AgentRegistryEntry, "updatedAt">): SpawnSettlement {
    return this.settleSpawn(launchId, entry, "observed-completed");
  }

  /** A conversation for a transcript the Viewer forked itself (an orchestrator
      seat's deputy, docs/design/ghost-seat.md §5), carrying the launch profile
      its first resume must use: the seat's model, effort and grants, so the
      resumed session reads the seat's prompt cache. Idempotent by path. */
  ensureForkedConversation(engine: AgentEngine, artifactPath: string, accountId: string | null, launchProfile: Partial<LaunchProfile>): RegistryConversation {
    const conversation = this.ensureConversation(engine, artifactPath, accountId);
    const generation = conversation.generations.at(-1);
    if (!generation || generation.path !== artifactPath || generation.launchProfile.parentConversationId) return conversation;
    return this.mutate((file) => {
      const stored = file.conversations[conversation.id];
      const current = stored?.generations.at(-1);
      if (!stored || !current || current.path !== artifactPath) return clone(conversation);
      current.launchProfile = emptyLaunchProfile({ ...current.launchProfile, ...launchProfile });
      stored.updatedAt = now();
      return clone(stored);
    });
  }

  /** Allocates one Viewer-owned identity for every native generation. Paths
      remain an interoperability detail and can change on every account move. */
  ensureConversation(engine: AgentEngine, artifactPath: string, accountId: string | null): RegistryConversation {
    return this.mutate((file) => {
      const existing = registryConversationsForPath(file, artifactPath).find((conversation) => conversation.engine === engine);
      if (existing) return clone(existing);
      const createdAt = now();
      const conversation: RegistryConversation = {
        id: `conversation_${crypto.randomUUID()}`,
        engine,
        generations: [{
          id: nativeGenerationId(artifactPath),
          path: artifactPath,
          accountId,
          launchProfile: emptyLaunchProfile(),
          historyHash: null,
          host: null,
          createdAt,
          archivedAt: null,
        }],
        continuityPaths: [],
        abandonedContinuityPaths: [],
        providerForkPaths: [],
        projectOwnership: null,
        pinnedAccountId: null,
        migration: null,
        migrationOptOut: null,
        supersededBy: null,
        agentRole: null,
        delegationDepth: null,
        turn: { state: "unknown", source: "empty", terminalAt: null, observedAt: null },
        deliveryEvidenceTracked: true,
        ...stopsPassedAtBirth(file, engine),
        createdAt,
        updatedAt: createdAt,
      };
      file.conversations[conversation.id] = conversation;
      file.conversationRevision[engine] += 1;
      file.engineRouting[engine].revision += 1;
      return clone(conversation);
    });
  }

  /** One inventory transaction owns identity allocation, launch-profile
      backfill, account provenance, and authoritative turn observations. */
  reconcileConversations(observations: ConversationObservation[]): RegistryFile;
  reconcileConversations(observations: ConversationObservation[], options: InventoryWriteOptions): void;
  reconcileConversations(observations: ConversationObservation[], options?: InventoryWriteOptions): RegistryFile | void {
    return this.mutate((file) => {
      const store = options?.inventoryPage ? this.sqliteStore : null;
      if (options?.inventoryPage) {
        if (!store || !this.usesPagedInventory() || !registryHasPathIndex(file) || !registryHasEntryKeyIndex(file)) {
          throw new RegistryReadError("paged inventory requires the indexed SQLite registry");
        }
        const pathPending = inventoryHasPathPending(file);
        if (options.correlatePending && registryCollectionPage(file, "receipts", "", 33, { field: "state", value: "path-pending" }).length > 32) return;
        // Correlation needs the whole candidate set, including ambiguous
        // artifacts, before any individual observation can be admitted.
        if (options.correlatePending && observations.some(observation =>
          inventoryNeedsCatalog(file, observation, store, pathPending, true))) return;
        if (!options.correlatePending) {
          observations = observations.filter(observation => !inventoryNeedsCatalog(file, observation, store, pathPending));
        }
        if (!observations.length) return;
      }
      const scopeChanged = new Set<AgentEngine>();
      const observedLineage = new Map<string, string>();
      const canonical = (id: ViewerConversationId) => store
        ? store.inventoryCanonicalId(id) as ViewerConversationId : resolveConversationAlias(file, id);
      const lineageWouldCycle = (child: string, parent: string): boolean => {
        const next = (id: string) => {
          const target = observedLineage.get(id) ?? (store
            ? store.inventoryLineageParent(id) : file.lineageEdges[id]?.parentConversationId);
          return target ? canonical(target as ViewerConversationId) : undefined;
        };
        // Walk from both ends of a cycle detector without retaining the
        // ancestors in the transaction's lazy row cache.
        let current: string | undefined = parent;
        let fast: string | undefined = parent;
        while (current) {
          if (current === child) return true;
          current = next(current);
          fast = fast ? next(next(fast) ?? "") : undefined;
          if (current && current === fast) return true;
        }
        return false;
      };
      const firstPathByNativeSession = new Map<string, string>();
      /* Over a store with path and generation identity indexes, each
         observation reads its owners and receipts by index. Indexing every
         conversation and receipt instead held the write lock and the event
         loop for seconds per inventory over a retained history (#2761).
         Provider-fork grouping still walks the collection, so a batch that
         carries a fork takes the complete index. */
      const keyed = registryHasPathIndex(file) && registryHasEntryKeyIndex(file)
        && (options?.inventoryPage || !observations.some(providerForkObservation));
      const pathPendingLaunches = options?.inventoryPage && !options.correlatePending
        ? new Map<string, string>() : correlatePathPendingReceipts(file, observations, keyed);
      const conversationsByPath = new Map<string, RegistryConversation[]>();
      const conversationsByNativeSession = new Map<string, RegistryConversation[]>();
      const pathOwnersOf = (pathname: string): RegistryConversation[] => keyed
        ? registryConversationsForPath(file, pathname)
        : conversationsByPath.get(pathname) ?? [];
      const nativeOwnersOf = (nativeSessionId: string): RegistryConversation[] => keyed
        ? registryConversationsForEntryKey(file, nativeSessionId)
        : conversationsByNativeSession.get(nativeSessionId) ?? [];
      const preferredOwner = (rows: RegistryConversation[]) => options?.inventoryPage
        ? (rows.length === 1 ? rows[0]! : null) : preferredConversationOwner(file, rows);
      const indexConversation = (conversation: RegistryConversation) => {
        if (keyed) return;
        for (const generation of conversation.generations) {
          const pathOwners = conversationsByPath.get(generation.path) ?? [];
          if (!pathOwners.includes(conversation)) pathOwners.push(conversation);
          conversationsByPath.set(generation.path, pathOwners);
          const nativeOwners = conversationsByNativeSession.get(`${conversation.engine}:${generation.id}`) ?? [];
          if (!nativeOwners.includes(conversation)) nativeOwners.push(conversation);
          conversationsByNativeSession.set(`${conversation.engine}:${generation.id}`, nativeOwners);
        }
        for (const pathname of conversation.continuityPaths) {
          const owners = conversationsByPath.get(pathname) ?? [];
          if (!owners.includes(conversation)) owners.push(conversation);
          conversationsByPath.set(pathname, owners);
        }
      };
      if (!keyed) for (const conversation of Object.values(file.conversations)) indexConversation(conversation);
      /* Provider-fork history is grouped before identity allocation (#708):
         once the fork is a continuity path of its source conversation, the
         path index below finds an owner and no lookalike root is minted. */
      if (!options?.inventoryPage && adoptProviderForkHistory(file, observations, conversationsByPath, indexConversation)) scopeChanged.add("codex");
      const resumeReceiptsByConversation = new Map<ViewerConversationId, SpawnReceipt[]>();
      const resumeReceiptsOf = (conversationId: ViewerConversationId): SpawnReceipt[] => keyed
        ? registryRowsMatching(file, "receipts", "conversationId", conversationIdsResolvingTo(file, conversationId))
          .filter((receipt) => receipt.purpose === "resume-successor" && resolveConversationAlias(file, receipt.conversationId) === conversationId)
        : resumeReceiptsByConversation.get(conversationId) ?? [];
      const refreshResumeReceiptIndex = () => {
        if (keyed) return;
        resumeReceiptsByConversation.clear();
        for (const receipt of Object.values(file.receipts)) {
          if (receipt.purpose !== "resume-successor") continue;
          const conversationId = resolveConversationAlias(file, receipt.conversationId);
          const receipts = resumeReceiptsByConversation.get(conversationId) ?? [];
          receipts.push(receipt);
          resumeReceiptsByConversation.set(conversationId, receipts);
        }
      };
      refreshResumeReceiptIndex();
      const migrationReceiptByPath = new Map<string, SpawnReceipt>();
      const migrationReceiptFor = (engine: AgentEngine, pathname: string): SpawnReceipt | undefined => {
        if (store) {
          const key = store.inventoryMigrationReceipt(pathname, engine);
          return key ? file.receipts[key] : undefined;
        }
        return keyed ? registryRowsMatching(file, "receipts", "artifactPath", pathname).find((receipt) => receipt.engine === engine
          && receipt.purpose === "migration-successor" && receipt.state !== "failed" && receipt.state !== "conflicted")
          : migrationReceiptByPath.get(`${engine}:${pathname}`);
      };
      if (!keyed) for (const receipt of Object.values(file.receipts)) {
        const receiptPath = receipt.artifactPath ? `${receipt.engine}:${receipt.artifactPath}` : null;
        if (receiptPath && receipt.purpose === "migration-successor"
          && receipt.state !== "failed" && receipt.state !== "conflicted"
          && !migrationReceiptByPath.has(receiptPath)) {
          migrationReceiptByPath.set(receiptPath, receipt);
        }
      }
      const pendingStructuredReceiptsByPath = new Map<string, SpawnReceipt[]>();
      const pendingStructuredReceiptsFor = (engine: AgentEngine, pathname: string): SpawnReceipt[] => {
        if (store) {
          return store.inventoryPendingArtifactReceipts(pathname, engine, INVENTORY_PENDING_RECEIPTS_PER_PATH)
            .flatMap(key => file.receipts[key]?.artifactLifecycle === "pending" ? [file.receipts[key]!] : []);
        }
        return keyed ? registryRowsMatching(file, "receipts", "artifactPath", pathname).filter((receipt) => receipt.engine === engine
          && receipt.transport === "structured" && receipt.artifactLifecycle === "pending")
          : pendingStructuredReceiptsByPath.get(`${engine}:${pathname}`) ?? [];
      };
      if (!keyed) for (const receipt of Object.values(file.receipts)) {
        if (receipt.transport !== "structured" || receipt.artifactLifecycle !== "pending" || !receipt.artifactPath) continue;
        const pathKey = `${receipt.engine}:${receipt.artifactPath}`;
        const receipts = pendingStructuredReceiptsByPath.get(pathKey) ?? [];
        receipts.push(receipt);
        pendingStructuredReceiptsByPath.set(pathKey, receipts);
      }
      for (const observation of options?.lineage === "only" ? [] : observations) {
        for (const receipt of pendingStructuredReceiptsFor(observation.engine, observation.path)) {
          receipt.artifactLifecycle = "materialized";
        }
        const nativeId = sessionKeyFromTranscript(observation.engine, observation.path)?.sessionId ?? null;
        const pathPendingLaunchId = pathPendingLaunches.get(observation.path);
        if (nativeId && pathPendingLaunchId) {
          const pathPendingReceipt = file.receipts[pathPendingLaunchId];
          const recovered = pathPendingReceipt ? this.settleSpawnInFile(file, pathPendingLaunchId, {
            key: { engine: observation.engine, sessionId: nativeId },
            artifactPath: observation.path,
            cwd: pathPendingReceipt.cwd,
            accountId: pathPendingReceipt.accountId,
            status: "unhosted",
            host: null,
            claimEpoch: 0,
            claimOwner: null,
            pendingAction: null,
          }, "observed-completed") : null;
          if (recovered?.kind === "settled") {
            scopeChanged.add(observation.engine);
            refreshResumeReceiptIndex();
            const recoveredConversation = file.conversations[resolveConversationAlias(file, pathPendingReceipt!.conversationId)];
            if (recoveredConversation) indexConversation(recoveredConversation);
          }
        }
        const exactOwners = pathOwnersOf(observation.path).filter((candidate) =>
          file.conversations[candidate.id] === candidate
          && candidate.engine === observation.engine
          && conversationOwnsPath(candidate, observation.path));
        if (options?.inventoryPage && exactOwners.length > 1) continue;
        let exactOwner = preferredOwner(exactOwners);
        if (exactOwner) {
          let ownerAdopted = false;
          for (const duplicate of options?.inventoryPage ? [] : exactOwners) {
            if (duplicate.id !== exactOwner.id && scannerAllocatedProvisionalOwner(duplicate, observation.path)) {
              ownerAdopted = adoptProvisionalOwner(file, duplicate, exactOwner, observation.path) || ownerAdopted;
            }
          }
          if (ownerAdopted) refreshResumeReceiptIndex();
        }
        const nativeSessionId = nativeId ? `${observation.engine}:${nativeId}` : null;
        const firstObservedPath = nativeSessionId ? firstPathByNativeSession.get(nativeSessionId) : undefined;
        if (nativeSessionId && firstObservedPath === undefined) firstPathByNativeSession.set(nativeSessionId, observation.path);
        const nativeOwners = nativeId ? nativeOwnersOf(`${observation.engine}:${nativeId}`)
          .filter((candidate) => file.conversations[candidate.id] === candidate
            && candidate.generations.some((generation) => generation.id === nativeId)) : [];
        if (options?.inventoryPage && nativeOwners.length > 1) continue;
        const nativeOwner = preferredOwner(nativeOwners);
        const resumeInventoryFenced = nativeOwner !== null
          && !resumeCanRebaseMigration(nativeOwner.migration)
          && (store ? store.inventoryAwaitsResume(nativeOwner.id)
            : resumeReceiptsOf(nativeOwner.id).some(receiptStillAwaitsResumeSuccessor));
        let conversation = exactOwner ?? nativeOwner ?? null;
        let adoptedSuccessorPath = false;
        if (!options?.inventoryPage && !resumeInventoryFenced && exactOwner && nativeOwner && exactOwner.id !== nativeOwner.id
          && adoptProvisionalOwner(file, exactOwner, nativeOwner, observation.path)) {
          exactOwner = nativeOwner;
          conversation = nativeOwner;
          adoptedSuccessorPath = true;
          refreshResumeReceiptIndex();
        }
        const nativeGeneration = nativeOwner && nativeId
          ? nativeOwner.generations.find((candidate) => candidate.id === nativeId)
          : undefined;
        /* Claude worktree removal moves the transcript after recording its new
           location as continuity. Exact ownership normally keeps continuity
           artifacts from replacing the current generation; once that current
           file is gone, the surviving same-session artifact is the relocation
           target and must become current. */
        const relocatedContinuityPath = exactOwner?.id === nativeOwner?.id
          && nativeGeneration !== undefined
          && nativeGeneration.path !== observation.path
          && !fs.existsSync(nativeGeneration.path)
          && fs.existsSync(observation.path);
        if (!resumeInventoryFenced
          && (!exactOwner || adoptedSuccessorPath || relocatedContinuityPath)
          && nativeOwner
          && nativeGeneration) {
          const generation = nativeGeneration;
          if (generation.path !== observation.path) {
            if (options?.firstNativePaths
              ? options.firstNativePaths.has(observation.path)
              : firstObservedPath === undefined || firstObservedPath === observation.path) {
              if (!nativeOwner.continuityPaths.includes(generation.path)) nativeOwner.continuityPaths.push(generation.path);
              generation.path = observation.path;
              nativeOwner.continuityPaths = nativeOwner.continuityPaths.filter((pathname) => pathname !== generation.path);
              nativeOwner.abandonedContinuityPaths = nativeOwner.abandonedContinuityPaths.filter((pathname) => pathname !== generation.path);
              nativeOwner.providerForkPaths = nativeOwner.providerForkPaths.filter((pathname) => pathname !== generation.path);
            } else if (!nativeOwner.continuityPaths.includes(observation.path)) {
              nativeOwner.continuityPaths.push(observation.path);
            }
            nativeOwner.updatedAt = observation.observedAt;
            indexConversation(nativeOwner);
            scopeChanged.add(observation.engine);
          }
        }
        if (!conversation) {
          const migrationReceipt = migrationReceiptFor(observation.engine, observation.path);
          const migrationOwner = migrationReceipt ? file.conversations[migrationReceipt.conversationId] : null;
          if (migrationOwner) {
            conversation = migrationOwner;
            addConversationContinuityPath(conversation, observation.path);
            indexConversation(conversation);
            conversation.updatedAt = observation.observedAt;
            scopeChanged.add(observation.engine);
          }
        }
        if (!conversation) {
          const createdAt = observation.observedAt;
          conversation = {
            id: `conversation_${crypto.randomUUID()}`,
            engine: observation.engine,
            generations: [{
              id: nativeGenerationId(observation.path),
              path: observation.path,
              accountId: observation.accountId,
              launchProfile: emptyLaunchProfile({
                ...observation.launchProfile,
                ...(store ? { parentConversationId: null } : {}),
                title: durableSemanticTitle(observation.launchProfile.title),
              }),
              historyHash: null,
              host: null,
              createdAt,
              archivedAt: null,
            }],
            continuityPaths: [],
            abandonedContinuityPaths: [],
            providerForkPaths: [],
            projectOwnership: null,
            pinnedAccountId: null,
            migration: null,
            migrationOptOut: null,
            supersededBy: null,
            agentRole: null,
            delegationDepth: null,
            turn: { ...observation.turn, observedAt: observation.observedAt },
            deliveryEvidenceTracked: true,
            ...stopsPassedAtBirth(file, observation.engine, store?.inventoryStopSweeps(observation.engine)),
            createdAt,
            updatedAt: createdAt,
          };
          file.conversations[conversation.id] = conversation;
          indexConversation(conversation);
          if (!store) recordObservedLineage(file, conversation, observation.path, observation.observedAt);
          scopeChanged.add(observation.engine);
          continue;
        }
        const generation = conversation.generations.find((candidate) => candidate.path === observation.path);
        if (!generation) continue;
        const priorAccountId = generation.accountId;
        const priorRole = generation.launchProfile.role;
        const priorTurnState = conversation.turn.state;
        const lineage = file.lineageEdges[conversation.id];
        const observedParentConversationId = observation.launchProfile.parentConversationId;
        const observedAccountId = observation.accountId ?? generation.accountId;
        if (observedAccountId !== generation.accountId && generation.quotaCustody
          && !generation.quotaCustody.endedAt) {
          // Discovery time cannot establish the switch time. Readers quarantine
          // this whole custody interval, even if inventory later returns to it.
          generation.quotaCustody = { ...generation.quotaCustody, endedAt: observation.observedAt };
        }
        if (observedAccountId !== generation.accountId) {
          settleStopOptOuts(file, conversation, store?.inventoryStopSweeps(conversation.engine));
        }
        generation.accountId = observedAccountId;
        generation.launchProfile = {
          ...generation.launchProfile,
          ...observation.launchProfile,
          cwd: generation.launchProfile.cwd || observation.launchProfile.cwd,
          model: generation.launchProfile.model ?? observation.launchProfile.model,
          effort: generation.launchProfile.effort ?? observation.launchProfile.effort,
          fast: generation.launchProfile.fast ?? observation.launchProfile.fast,
          permissionMode: generation.launchProfile.permissionMode ?? observation.launchProfile.permissionMode,
          readOnly: generation.launchProfile.readOnly ?? observation.launchProfile.readOnly,
          sandbox: generation.launchProfile.sandbox ?? observation.launchProfile.sandbox ?? null,
          mcpServers: generation.launchProfile.mcpServers,
          title: durableSemanticTitle(generation.launchProfile.title) ?? durableSemanticTitle(observation.launchProfile.title),
          project: observation.launchProfile.project ?? generation.launchProfile.project,
          parentConversationId: lineage?.source === "viewer-spawn"
            ? lineage.parentConversationId
            : (store ? null : observedParentConversationId) ?? generation.launchProfile.parentConversationId,
          role: generation.launchProfile.role === "root" || observation.launchProfile.role === "root" ? "root" : "worker",
          goal: observation.launchProfile.goal ?? generation.launchProfile.goal,
          plan: observation.launchProfile.plan ?? generation.launchProfile.plan,
        };
        if (!store) recordObservedLineage(file, conversation, observation.path, observation.observedAt);
        const turnBaseStillCurrent = observation.expectedTurnObservedAt === undefined
          || observation.expectedTurnObservedAt === conversation.turn.observedAt;
        if (turnBaseStillCurrent && observationIsCurrent(conversation.turn.observedAt, observation.observedAt)) {
          conversation.turn = { ...observation.turn, observedAt: observation.observedAt };
        }
        if (observationIsCurrent(conversation.updatedAt, observation.observedAt)) {
          conversation.updatedAt = observation.observedAt;
        }
        if (priorAccountId !== generation.accountId || priorRole !== generation.launchProfile.role || priorTurnState !== conversation.turn.state) {
          scopeChanged.add(observation.engine);
        }
      }
      /* Post-admission engine-native lineage (issue #339): every observed
         artifact now holds a conversation identity in the path index, including
         a parent first seen in this same cycle. Resolving each path-derived
         parent here — rather than at observation time against a pre-cycle
         snapshot — lets one inventory pass establish a parent plus its children
         atomically. Authoritative viewer-spawn edges are preserved; self-edges
         and cycles are refused. */
      const ownerForPath = (pathname: string, engine: AgentEngine): RegistryConversation | null =>
        preferredOwner(pathOwnersOf(pathname).filter((candidate) =>
          file.conversations[candidate.id] === candidate
          && candidate.engine === engine
          && conversationOwnsPath(candidate, pathname)));
      for (const observation of options?.lineage === "defer" ? [] : observations) {
        if (!observation.parentArtifactPath && !(store && observation.launchProfile.parentConversationId)) continue;
        const child = ownerForPath(observation.path, observation.engine);
        if (!child || file.lineageEdges[child.id]?.source === "viewer-spawn") continue;
        const candidate = observation.parentArtifactPath
          ? ownerForPath(observation.parentArtifactPath, observation.engine)?.id
          : observation.launchProfile.parentConversationId;
        if (!candidate) continue;
        const parentId = canonical(candidate);
        if (parentId === child.id || lineageWouldCycle(child.id, parentId)) continue;
        const generation = child.generations.find((candidate) => candidate.path === observation.path)
          ?? child.generations.at(-1);
        if (!generation) continue;
        if (generation.launchProfile.parentConversationId !== parentId) {
          generation.launchProfile = { ...generation.launchProfile, parentConversationId: parentId };
        }
        const beforeParent = file.lineageEdges[child.id]?.parentConversationId ?? null;
        recordObservedLineage(file, child, observation.path, observation.observedAt);
        if (file.lineageEdges[child.id]) observedLineage.set(child.id, file.lineageEdges[child.id]!.parentConversationId);
        if ((file.lineageEdges[child.id]?.parentConversationId ?? null) !== beforeParent) {
          scopeChanged.add(observation.engine);
        }
      }
      for (const engine of scopeChanged) {
        file.conversationRevision[engine] += 1;
        file.engineRouting[engine].revision += 1;
      }
      return options?.snapshot === false ? undefined : clone(file);
    }, { skipColdKeyInitialization: options?.inventoryPage, deferPendingSupersedence: options?.inventoryPage });
  }

  /** Inventory pages leave this corpus-wide repair to registry maintenance.
      The ordinary host mutations still settle their edges atomically. */
  async reconcilePendingSupersedence(): Promise<void> {
    let after = "";
    for (;;) {
      const keys = this.readKeyed(file => registryCollectionPage(file, "pendingSupersedence", after, 32),
        { skipColdKeyInitialization: true });
      if (!keys.length) return;
      const written = await this.deliveryWrite({ label: "registry.pending-supersedence" }, () => this.mutate(file =>
        commitPendingSupersedenceInFile(file, keys), { deferPendingSupersedence: true, skipColdKeyInitialization: true }));
      if (!written.acquired) return;
      after = keys.at(-1)!;
      await yieldToRuntime();
    }
  }

  inventoryCatalogCandidates<T extends InventoryCandidate>(observations: readonly T[]): T[] {
    const store = this.sqliteStore;
    if (!store || !this.usesPagedInventory()) throw new RegistryReadError("catalog repair selection requires the SQLite registry");
    return this.readKeyed(file => {
      const pathPending = inventoryHasPathPending(file);
      return observations.filter(observation => inventoryNeedsCatalog(file, observation, store, pathPending));
    }, { skipColdKeyInitialization: true });
  }

  /** One fork is durable before board placement is attempted. A fresh worker
      can rediscover the marker and finish the board write independently. */
  repairInventoryProviderFork(observation: InventoryCandidate & { observedAt: string }): void {
    const store = this.sqliteStore;
    if (!store || !this.usesPagedInventory() || !providerForkObservation(observation)) return;
    const mutation = { skipColdKeyInitialization: true, deferPendingSupersedence: true };
    // Both the reference rewrites and the canonical alias commit together.
    // An interrupted repair leaves all raw references on their original ID.
    store.withMutationBatch(() => {
      const selected = this.readKeyed(file => {
        const sourceId = store.inventoryForkSource(observation.forkSourceThreadId!);
        if (!sourceId || store.inventoryPathIsAmbiguous(observation.path)) return;
        const source = file.conversations[sourceId];
        if (!source || source.engine !== "codex"
          || source.generations.some(generation => generation.path === observation.path)
          || source.providerForkPaths.includes(observation.path)) return;
        const nativeId = sessionKeyFromTranscript("codex", observation.path)?.sessionId;
        if (nativeId && store.inventoryNativeOwnerIsAmbiguous(`codex:${nativeId}`)) return;
        const seat = nativeId ? registryConversationsForEntryKey(file, `codex:${nativeId}`)[0] : undefined;
        if (seat && seat.id !== source.id && !scannerAllocatedProvisionalOwner(seat, observation.path)) return;
        const ownerId = store.inventoryPathOwner(observation.path);
        const owner = ownerId ? file.conversations[ownerId] : undefined;
        if (owner && owner.id !== source.id && (owner.engine !== "codex" || !scannerAllocatedProvisionalOwner(owner, observation.path))) return;
        // Count each side before the first page moves owners or aliases.
        const merge = owner && owner.id !== source.id ? owner : undefined;
        return { sourceId: source.id, mergeId: merge?.id,
          health: merge ? mergedIncomingHealth(file, source, merge, store) : undefined };
      }, mutation);
      if (!selected) return;
      const { sourceId, mergeId } = selected;
      if (mergeId) {
        for (const keys of store.inventoryAdoptionReferencePages(mergeId, sourceId)) {
          this.mutate(file => reassignProvisionalReferences(file, mergeId, sourceId, keys), mutation);
        }
      }
      this.mutate(file => {
        const source = file.conversations[sourceId]!;
        if (mergeId && !adoptProvisionalOwner(file, file.conversations[mergeId]!, source, observation.path,
          { store, health: selected.health })) {
          throw new RegistryReadError("provisional fork owner changed during repair");
        }
        addProviderForkHistoryPath(source, observation.path);
        if (observationIsCurrent(source.updatedAt, observation.observedAt)) source.updatedAt = observation.observedAt;
        file.conversationRevision.codex += 1;
        file.engineRouting.codex.revision += 1;
      }, mutation);
    }, true);
  }

  inventoryAdoptedFork(path: string): RegistryConversation | null {
    const store = this.sqliteStore;
    if (!store || !this.usesPagedInventory()) return null;
    return this.readKeyed(file => {
      const owner = store.inventoryPathOwner(path);
      const conversation = owner ? file.conversations[owner] : undefined;
      return conversation?.providerForkPaths.includes(path) ? { ...conversation, providerForkPaths: [path] } : null;
    }, { skipColdKeyInitialization: true });
  }

  inventoryPathPendingStamp(): string {
    const store = this.sqliteStore;
    if (!store || !this.usesPagedInventory()) throw new RegistryReadError("catalog repair stamp requires the SQLite registry");
    return store.inventoryPathPendingStamp();
  }

  conversationForPath(artifactPath: string, options?: { skipColdKeyInitialization?: boolean }): RegistryConversation | null {
    return this.readKeyed(file => {
      const conversation = registryConversationsForPath(file, artifactPath)[0];
      return conversation ? conversationAsStopped(file, conversation) : null;
    }, options);
  }

  /** One request's aliases, conversation and staged-path receipts, under the
      same keyed read transaction. No lookup or lazy registry row escapes it. */
  sessionTarget(
    conversationId: string | null,
    fallbackPath: string,
    options: { skipColdKeyInitialization?: boolean } = {},
  ): { path: string; unavailable: boolean } {
    return this.readKeyed(file => {
      const lookup = readOnlyConversationLookupFromSnapshot(file);
      const fence = identityMaterializationFence(file);
      const conversation = conversationId?.startsWith("conversation_") ? lookup.conversation(conversationId as ViewerConversationId) : null;
      const materialized = conversation ? fence.pathForConversation(conversation.id) : null;
      const path = materialized ?? fallbackPath;
      return { path, unavailable: Boolean(conversation && !materialized || path && !fence.allowsPath(path)) };
    }, options);
  }

  /** Alias resolution needs no conversation payload or grant normalization. */
  /** Resolve a decision's aliases against the same registry generation. The
      resolver is valid only for the synchronous duration of the callback. */
  withConversationAliases<T>(read: (resolve: (id: string) => string) => T): T {
    return this.readKeyed(file => read(id => resolveConversationAlias(file, id as ViewerConversationId)),
      { skipColdKeyInitialization: true });
  }

  /** Board disclosure checks use keyed rows and aliases from one registry read. */
  withBoardCallerLookup<T>(read: (lookup: Pick<ConversationLookup, "conversation" | "canonicalConversationId">) => T): T {
    return this.readKeyed(file => read({
      canonicalConversationId: id => resolveConversationAlias(file, id),
      conversation: id => file.conversations[resolveConversationAlias(file, id)] ?? null,
    }), { skipColdKeyInitialization: true });
  }

  /** Every id this conversation is known by, its canonical one included, read
      through the alias index: the cost is this conversation's own aliases. */
  conversationIdentities(id: ViewerConversationId): readonly ViewerConversationId[] {
    return this.readKeyed(file => conversationIdentities(file, id), { skipColdKeyInitialization: true });
  }

  canonicalConversationId(id: ViewerConversationId): ViewerConversationId {
    const store = this.usesPagedInventory() ? this.sqliteStore : null;
    return this.readKeyed(file => store ? store.inventoryCanonicalId(id) as ViewerConversationId
      : resolveConversationAlias(file, id), { skipColdKeyInitialization: true });
  }

  /** Records the terminal predecessor → successor edge (issue #383) outside
      spawn settlement — operator backfill and explicit chain repair. Resolves
      the predecessor chain to its tail (repeated recoveries chain, never fan
      out), refuses cycles and actively hosted chain ends, and replays
      idempotently. Throws {@link SupersedenceConflictError} on a live end. */
  recordSupersedence(
    predecessorId: ViewerConversationId,
    successorId: ViewerConversationId,
    reason: SupersedenceReason = "manual",
  ): RegistryConversation {
    return this.mutate((file) => {
      const predecessor = resolveConversationAlias(file, predecessorId);
      const successor = resolveConversationAlias(file, successorId);
      if (predecessor === successor) throw new Error("a conversation cannot supersede itself");
      const recorded = recordSupersedenceInFile(file, predecessor, successor, reason);
      if (!recorded) throw new Error("supersedence could not be recorded");
      return clone(recorded);
    });
  }

  /** The alias-canonical end of a supersedence chain (the one conversation in
      the chain that is not itself superseded). */
  supersedenceChainTail(id: ViewerConversationId): ViewerConversationId {
    return this.readKeyed(file => supersedenceChainTail(file, id));
  }

  /** Pre-flight for a supersedence claim: the actively hosted chain end that
      would block recording an edge over `predecessorId`, or null when the
      chain may be retired. Advisory only — settlement re-checks under the
      write lock and fails open. */
  supersedenceConflict(predecessorId: ViewerConversationId): ViewerConversationId | null {
    const snapshot = this.readOnlySnapshot();
    const tailId = supersedenceChainTail(snapshot, predecessorId);
    const tail = snapshot.conversations[tailId];
    return tail && conversationActivelyHosted(snapshot, tail) ? tailId : null;
  }

  /** Explicit operator fork (issue #383 invariant 5): "resume here" clears the
      edge so a superseded card may go live again. A card is never
      simultaneously superseded and live. */
  clearSupersedence(conversationId: ViewerConversationId): RegistryConversation | null {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, conversationId)];
      if (!conversation) return null;
      if (conversation.supersededBy) {
        conversation.supersededBy = null;
        conversation.updatedAt = now();
        file.conversationRevision[conversation.engine] += 1;
      }
      /* The fork is the explicit operator decision on the chain (issue #383):
         any staged edge that would re-retire this conversation once its host
         dies is discarded with it, before the settlement sweep can commit it. */
      for (const [key, pending] of Object.entries(file.pendingSupersedence)) {
        if (supersedenceChainTail(file, pending.predecessorConversationId) === conversation.id) {
          delete file.pendingSupersedence[key];
        }
      }
      return clone(conversation);
    });
  }

  /** The conversation as it stands, a stop that has not reached it yet
      included ({@link conversationAsStopped}). */
  conversation(id: ViewerConversationId, options?: { skipColdKeyInitialization?: boolean }): RegistryConversation | null {
    return this.readKeyed(file => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      return conversation ? conversationAsStopped(file, conversation) : null;
    }, options);
  }

  /** Album sources need only the addressed conversation and its aliases.
      Keep retained history keys and the global snapshot off this read. */
  conversationTranscriptPaths(id: ViewerConversationId): string[] {
    return this.readKeyed(file => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      return conversation ? [...new Set([...conversation.continuityPaths,
        ...conversation.generations.map(generation => generation.path)])] : [];
    }, { skipColdKeyInitialization: true });
  }

  conversationAuthorityFacts(id: string): ConversationAuthorityFacts | null {
    return withViewerOperation("orchestrator.authority", () => performanceSpans.sync("authority.facts", () => {
      if (this.sqliteStore && (this.sqliteMode === "sqlite" || this.sqliteMode === "read")) return this.sqliteStore.conversationAuthorityFacts(id);
      return this.readKeyed(file => {
        const conversation = file.conversations[resolveConversationAlias(file, id as ViewerConversationId)];
        return conversation ? { id: conversation.id, superseded: conversation.supersededBy !== null,
          hasGeneration: conversation.generations.length > 0, project: conversation.projectOwnership?.project ?? null,
          directories: conversation.generations.toReversed().flatMap(g => g.launchProfile?.cwd ? [g.launchProfile.cwd] : []) } : null;
      });
    }));
  }

  launchProfileForPath(artifactPath: string, options?: { skipColdKeyInitialization?: boolean }): LaunchProfile | null {
    return this.readKeyed(file => {
      const profile = launchProfileAt(storedPathRows(file), artifactPath);
      return profile ? clone(profile) : null;
    }, options);
  }

  /** Durable account ownership for a transcript path (issue #891, phase 0).
      The generation record is the source of truth for which account owns a
      conversation; deriving the account from the path layout stays in the
      account manager only as recovery for artifacts the registry never saw. */
  transcriptAccountId(engine: AgentEngine, artifactPath: string): string | null {
    return this.readKeyed(file => {
      for (const conversation of registryConversationsForPath(file, artifactPath)) {
        if (conversation.engine !== engine) continue;
        const generation = conversation.generations.find((item) => item.path === artifactPath);
        if (generation?.accountId) return generation.accountId;
        if (conversation.continuityPaths.includes(artifactPath)) {
          const current = conversation.generations.at(-1);
          if (current?.accountId) return current.accountId;
        }
      }
      const key = registryKeysMatchingBounded(file, "receipts", [
        { field: "artifactPath", value: artifactPath }, { field: "engine", value: engine },
      ], 1)[0];
      return key ? file.receipts[key]?.accountId ?? null : null;
    }, { skipColdKeyInitialization: true });
  }

  updateConversationLaunchProfile(
    id: ViewerConversationId,
    patch: Pick<LaunchProfile, "model" | "effort" | "fast" | "serviceTier">,
  ): RegistryConversation {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      const generation = conversation?.generations.at(-1);
      if (!conversation || !generation) throw new Error("viewer conversation is unknown");
      writeConversationLaunchProfile(file, conversation, generation, patch);
      return clone(conversation);
    });
  }

  claimConversationReconfigure(
    id: ViewerConversationId,
    claim: ConversationReconfigureClaim,
  ): ConversationReconfigureClaimResult {
    if (!claim.operationId || !Number.isSafeInteger(claim.revision) || claim.revision < 0) {
      throw new Error("conversation reconfigure ownership is invalid");
    }
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      const generation = conversation?.generations.at(-1);
      if (!conversation || !generation) throw new Error("viewer conversation is unknown");
      settleStoppedMigration(file, conversation);
      const current = conversation.reconfigure ?? null;
      /* #1705: checked in the same transaction a withdrawal writes in, so exactly one of them wins. */
      if (conversation.reconfigureWithdrawals?.some((withdrawal) => withdrawal.operationId === claim.operationId)) {
        return { kind: "withdrawn" as const, state: current ? clone(current) : null, conversation: clone(conversation) };
      }
      if (current && (current.revision > claim.revision
        || (current.revision === claim.revision && current.operationId !== claim.operationId))) {
        return { kind: "stale" as const, state: clone(current), conversation: clone(conversation) };
      }
      if (current?.operationId === claim.operationId && current.revision === claim.revision) {
        if (JSON.stringify(current.profile) !== JSON.stringify(claim.profile)
          || current.accountId !== (claim.accountId ?? null)) {
          throw new Error("conversation reconfigure replay conflicts with durable ownership");
        }
        return { kind: "replayed" as const, state: clone(current), conversation: clone(conversation) };
      }
      const returnsToMigrationSource = claim.accountId !== undefined
        && claim.accountId === generation.accountId
        && conversation.migration?.targetId !== claim.accountId;
      const continuesMigrationTarget = claim.accountId !== undefined
        && conversation.migration?.targetId === claim.accountId;
      let keepsHeldFrom = current?.status === "applying" ? current.keepsHeldFrom ?? null : null;
      if (current?.status === "applying" && current.accountId !== null) {
        if (continuesMigrationTarget && !returnsToMigrationSource) {
          transferReconfigureOwnedMigration(file, conversation, current, claim);
        } else {
          /* A switch to yet another account keeps the deliveries the superseded switch held, for the migration
             it creates; anything else (back to the source, a settings change) re-arms them to the source. */
          const switchesElsewhere = claim.accountId !== undefined && claim.accountId !== generation.accountId;
          const retired = retireReconfigureOwnedMigration(file, conversation, current, switchesElsewhere ? "keep" : "rearm");
          if (!switchesElsewhere) {
            if (keepsHeldFrom) releaseKeptDeliveries(file, conversation, keepsHeldFrom, now());
            keepsHeldFrom = null;
          } else if (retired) {
            if (keepsHeldFrom) refenceHeldDeliveries(file, conversation, retired.operationId, { keptFrom: keepsHeldFrom });
            keepsHeldFrom = retired.operationId;
          }
        }
      }
      const previousProfile = current?.status === "applying"
        ? current.previousProfile
        : claim.previousProfile ?? {
          model: generation.launchProfile.model,
          effort: generation.launchProfile.effort,
          fast: generation.launchProfile.fast,
          serviceTier: generation.launchProfile.serviceTier ?? null,
        };
      const state: ConversationReconfigureState = {
        operationId: claim.operationId,
        revision: claim.revision,
        status: "applying",
        profile: clone(claim.profile),
        previousProfile: clone(previousProfile),
        accountId: claim.accountId ?? null,
        error: null,
        ...(keepsHeldFrom ? { keepsHeldFrom } : {}),
      };
      writeConversationLaunchProfile(file, conversation, generation, state.profile);
      conversation.reconfigure = state;
      /* #1846: a new account choice is what a failed switch's hold was waiting for. A settings change, or a
         claim that names the account it already runs on, is not one: the held messages keep waiting until the
         operator picks another account or sends them here explicitly (`releaseSwitchHold`). */
      if (claim.accountId !== undefined && claim.accountId !== generation.accountId) conversation.switchHold = null;
      return { kind: "claimed" as const, state: clone(state), conversation: clone(conversation) };
    });
  }

  settleConversationReconfigure(
    id: ViewerConversationId,
    operationId: string,
    revision: number,
    status: "applied" | "failed",
    error: string | null = null,
  ): ConversationReconfigureSettlement {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      const generation = conversation?.generations.at(-1);
      if (!conversation || !generation) throw new Error("viewer conversation is unknown");
      settleStoppedMigration(file, conversation);
      const current = conversation.reconfigure ?? null;
      if (!current || current.operationId !== operationId || current.revision !== revision) {
        return { kind: "stale" as const, state: current ? clone(current) : null, conversation: clone(conversation) };
      }
      if (current.status === status) {
        return { kind: "replayed" as const, state: clone(current), conversation: clone(conversation) };
      }
      if (current.status !== "applying") {
        return { kind: "stale" as const, state: clone(current), conversation: clone(conversation) };
      }
      if (status === "failed") {
        retireReconfigureOwnedMigration(file, conversation, current);
        writeConversationLaunchProfile(file, conversation, generation, current.previousProfile);
      }
      current.status = status;
      current.error = status === "failed" ? error : null;
      conversation.updatedAt = now();
      /* Deliveries this owner kept from a superseded switch, when it ends before a migration of its own adopted them. */
      if (current.keepsHeldFrom) {
        releaseKeptDeliveries(file, conversation, current.keepsHeldFrom, conversation.updatedAt);
        delete current.keepsHeldFrom;
      }
      return { kind: "settled" as const, state: clone(current), conversation: clone(conversation) };
    });
  }

  /**
   * Withdraw a reconfigure the queue has not claimed (#1705). One transaction:
   * an operation the registry already owns is answered as `claimed` (still
   * applying) or `settled`, and nothing is written; otherwise the withdrawal
   * is recorded, and `claimConversationReconfigure` refuses the operation in
   * its own transaction. Whichever commits first decides; the loser changes
   * nothing.
   */
  withdrawConversationReconfigure(id: ViewerConversationId, operationId: string): ConversationReconfigureWithdrawalResult {
    if (!operationId) throw new Error("reconfigure operation id is required");
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      if (!conversation) throw new Error("viewer conversation is unknown");
      const current = conversation.reconfigure ?? null;
      if (current?.operationId === operationId) {
        const kind = current.status === "applying" ? "claimed" as const : current.status === "cancelled" ? "replayed" as const : "settled" as const;
        return { kind, conversation: clone(conversation) };
      }
      const withdrawals = conversation.reconfigureWithdrawals ?? [];
      if (withdrawals.some((withdrawal) => withdrawal.operationId === operationId)) {
        return { kind: "replayed" as const, conversation: clone(conversation) };
      }
      const at = now();
      conversation.reconfigureWithdrawals = [...withdrawals, { operationId, at }].slice(-RECONFIGURE_WITHDRAWAL_LIMIT);
      conversation.updatedAt = at;
      return { kind: "withdrawn" as const, conversation: clone(conversation) };
    });
  }

  /** Holds the conversation's messages after the account switch they engaged failed (#1846). */
  holdForFailedSwitch(id: ViewerConversationId, hold: Omit<ConversationSwitchHold, "at">): RegistryConversation {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      if (!conversation) throw new Error("viewer conversation is unknown");
      const at = now();
      conversation.switchHold = { ...hold, at };
      conversation.updatedAt = at;
      return clone(conversation);
    });
  }

  /** The failed account switch holding this conversation's messages, or null (#1846). */
  switchHold(id: ViewerConversationId): ConversationSwitchHold | null {
    return this.readKeyed((file) => {
      const hold = file.conversations[resolveConversationAlias(file, id)]?.switchHold;
      return hold ? clone(hold) : null;
    });
  }

  /** The operator sends the held messages on the account the conversation runs on (#1846). */
  releaseSwitchHold(id: ViewerConversationId): { released: boolean; conversation: RegistryConversation } {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      if (!conversation) throw new Error("viewer conversation is unknown");
      const released = Boolean(conversation.switchHold);
      if (released) {
        conversation.switchHold = null;
        conversation.updatedAt = now();
      }
      return { released, conversation: clone(conversation) };
    });
  }

  /** Whether a reconfigure operation was cancelled: withdrawn before its claim, or claimed and then cancelled. */
  reconfigureCancelled(id: ViewerConversationId, operationId: string): boolean {
    return this.readKeyed((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      if (!conversation) return false;
      if (conversation.reconfigure?.operationId === operationId && conversation.reconfigure.status === "cancelled") return true;
      return Boolean(conversation.reconfigureWithdrawals?.some((withdrawal) => withdrawal.operationId === operationId));
    });
  }

  /**
   * Cancel a claimed switch before anything is created for its successor
   * (#1705), in one transaction guarded by the migration's revision and phase:
   * a stale revision throws "migration revision is stale", a switch past
   * `waiting-turn` throws "switch has already started", and neither changes
   * anything. The migration is rolled back and its conversation-scoped intent
   * stopped; the reconfigure that owns it is settled `cancelled` and its
   * previous profile restored, so a retry of that operation never applies;
   * and the deliveries that migration held are re-armed to the source
   * (`rearmFencedDeliveries`). The same cancel again, of the switch this
   * revision already cancelled, answers `replayed` and writes nothing; a
   * rolled-back migration nothing cancelled throws "switch is no longer
   * pending".
   */
  cancelConversationSwitch(id: ViewerConversationId, expectedRevision: number): ConversationSwitchCancelResult {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      settleStoppedMigration(file, conversation);
      const migration = conversation?.migration;
      const generation = conversation?.generations.at(-1);
      if (!conversation || !migration || !generation) throw new Error("conversation has no migration");
      if (migration.revision !== expectedRevision) throw new Error("migration revision is stale");
      const intent = file.migrationIntents[migration.intentId];
      const owner = conversation.reconfigure ?? null;
      const ownsMigration = Boolean(owner && intent?.requestIds.includes(reconfigureMigrationRequestId(owner)));
      if (migration.phase === "rolled-back") {
        if (owner?.status === "cancelled" && ownsMigration) return { kind: "replayed" as const, conversation: clone(conversation) };
        throw new Error("switch is no longer pending");
      }
      if (!CANCELLABLE_SWITCH_PHASES.has(migration.phase)) throw new Error("switch has already started");
      const cancelledAt = now();
      const paths = new Set([generation.path].filter((pathname): pathname is string => Boolean(pathname)));
      const signature = migrationReadinessSignature(file, conversation.engine, paths);
      queueAbandonedMigrationCleanup(file, conversation, cancelledAt);
      const route = file.engineRouting[conversation.engine];
      if (route.activeAccountId === migration.targetId) {
        conversation.migrationOptOut = {
          targetId: migration.targetId, updatedAt: cancelledAt, order: nextMigrationDecisionOrder(file, conversation.engine),
        };
      }
      if (intent?.scope === "conversation" && intent.state !== "stopped") {
        intent.state = "stopped";
        intent.stoppedAt = cancelledAt;
        intent.updatedAt = cancelledAt;
      }
      if (owner?.status === "applying" && ownsMigration) {
        owner.status = "cancelled";
        owner.error = null;
        writeConversationLaunchProfile(file, conversation, generation, owner.previousProfile);
      }
      conversation.migration = { ...migration, phase: "rolled-back", error: null, errorCode: null, updatedAt: cancelledAt };
      rearmFencedDeliveries(file, conversation, { migration }, cancelledAt);
      conversation.updatedAt = cancelledAt;
      advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
      return { kind: "cancelled" as const, conversation: clone(conversation) };
    });
  }

  /** Whether a migration is a switch owned by the conversation's applying reconfigure and still cancellable. */
  reconfigureOwnedCancellableSwitch(id: ViewerConversationId): boolean {
    return this.readKeyed(snapshot => {
      const conversation = snapshot.conversations[resolveConversationAlias(snapshot, id)];
      const migration = conversation?.migration;
      const owner = conversation?.reconfigure;
      if (!migration || !owner || owner.status !== "applying" || !CANCELLABLE_SWITCH_PHASES.has(migration.phase)) return false;
      return snapshot.migrationIntents[migration.intentId]?.requestIds.includes(reconfigureMigrationRequestId(owner)) === true;
    });
  }

  canonicalPath(artifactPath: string): string {
    const conversation = this.conversationForPath(artifactPath);
    return conversation?.generations.at(-1)?.path ?? artifactPath;
  }

  setEngineRouting(engine: AgentEngine, accountId: string): number {
    // Preserve the synchronous JSON compatibility setter's wait, before it
    // takes the account lease. A nested call must refuse a contended writer;
    // its caller owns the surrounding account transaction and any retry.
    if (!accountMutationHeld() && this.sqliteMode !== "read" && this.sqliteMode !== "sqlite") {
      const claim = this.acquireLock(`${this.filename}.write-lock`, captureProcessIdentity(process.pid));
      this.releaseLock(claim);
    }
    return withAccountMutationLock(() => this.mutate((file) => {
      const route = file.engineRouting[engine];
      routeEngineTo(route, accountId);
      return route.revision;
    }));
  }

  busyAccountCarriers(): CarrierSource[] {
    return this.readKeyed(file => {
      if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) {
        return this.sqliteStore.busyAccountCarriers();
      }
      return Object.values(file.conversations).flatMap((row): CarrierSource[] => {
        const latest = row.generations.at(-1);
        if (row.turn.state !== "busy" || !latest?.accountId || (row.engine !== "claude" && row.engine !== "codex")) return [];
        return [{
          engine: row.engine,
          busy: true,
          path: latest.path,
          accountId: latest.accountId,
          ownership: row.projectOwnership,
          launchProfile: latest.launchProfile,
        }];
      });
    }, { skipColdKeyInitialization: true });
  }

  /** Both engines must choose from routing and quota at the same revision. */
  projectAccountSelectionFacts() {
    return this.readKeyed(file => ({
      engineRouting: file.engineRouting,
      quotaObservations: file.quotaObservations,
    }), { skipColdKeyInitialization: true });
  }

  engineRouting(engine: AgentEngine): EngineRoute {
    return this.readKeyed(file => clone(file.engineRouting[engine]));
  }

  migrationIntent(id: string): MigrationIntent | null {
    return this.readKeyed(file => clone(file.migrationIntents[id] ?? null));
  }

  /** Both compatibility routes from one read transaction. */
  engineRoutingSnapshot(): RegistryFile["engineRouting"] {
    return this.readKeyed(file => clone(file.engineRouting), { skipColdKeyInitialization: true });
  }

  hasViewerWorkerLaunchPrompt(path: string): boolean {
    const store = this.usesPagedInventory() ? this.sqliteStore : null;
    if (store) return store.inventoryHasWorkerLaunchPrompt(path);
    return this.readKeyed(file => registryRowsMatching(file, "receipts", "artifactPath", path).some(receipt =>
      receipt.purpose === "launch" && receipt.launchProfile.role === "worker" && receipt.state === "completed"),
    { skipColdKeyInitialization: true });
  }

  migrationScope(engine: MigrationEngine, targetId: string): MigrationScopeCounts {
    return migrationScopeCounts(this.readOnlySnapshot(), engine, targetId);
  }

  /** Retires an account's routing and migration intents. Refuses only while a
      conversation is *genuinely live* on the account — the same liveness
      definition `accountRemovalBlockers` enforces at the DELETE route (issue
      #643), so the two can never disagree about whether a home may go. Dead,
      unhosted history keeps its account provenance: the generation stays
      truthful about where it ran.

      Account removal (issue #1857) moves the home into an archive in the same
      breath, so this one transaction also moves every registry path under the
      home (`rewrite`), clears pins naming the account, and settles what can
      never run again on it: owed deliveries on its conversations and their
      parked `failed-recoverable` migrations. */
  retireAccount(
    engine: AgentEngine,
    accountId: string,
    fallbackAccountId: string | null,
    liveness: AccountLivenessOptions = {},
    options: { rewrite?: readonly AccountPathRewrite[] } = {},
  ): AccountRetirementReport {
    return withAccountMutationLock(() => this.retireAccountInFile(engine, accountId, fallbackAccountId, liveness, options));
  }

  /**
   * {@link retireAccount} as a non-waiting write (docs/design/
   * delivery-progress-and-drain.md, C5). The removal runs it inside the
   * accounts registry's file lock, whose waiters spin synchronously, so it may
   * neither spin for the registry lock nor hold that lock across an `await`:
   * the lock is asked for once, and {@link RegistryWriterBusyError} answers a
   * lock held elsewhere with nothing retired.
   */
  retireAccountNow(
    engine: AgentEngine,
    accountId: string,
    fallbackAccountId: string | null,
    liveness: AccountLivenessOptions = {},
    options: { rewrite?: readonly AccountPathRewrite[] } = {},
  ): AccountRetirementReport {
    return withAccountMutationLock(() => {
      const written = this.deliveryWriteNow({ label: "account.retire" },
        () => this.retireAccountInFile(engine, accountId, fallbackAccountId, liveness, options));
      if (!written.acquired) throw new RegistryWriterBusyError("account.retire");
      return written.value;
    });
  }

  private retireAccountInFile(
    engine: AgentEngine,
    accountId: string,
    fallbackAccountId: string | null,
    liveness: AccountLivenessOptions,
    options: { rewrite?: readonly AccountPathRewrite[] },
  ): AccountRetirementReport {
    return this.mutate((file) => {
      if (accountHasLiveSessions(file, engine, accountId, liveness)) throw new Error("account has live sessions");
      if (liveAccountConversationIds(file, engine, accountId, liveness).length > 0) throw new Error("account has current conversations");
      const changedAt = now();
      const report: AccountRetirementReport = { conversationsRewritten: 0, pinsCleared: 0, deliveriesDropped: 0, migrationsSettled: 0 };
      const touched = rewriteRegistryAccountPaths(file, engine, options.rewrite ?? []);
      report.conversationsRewritten = touched.size;
      for (const conversation of Object.values(file.conversations)) {
        if (conversation.engine !== engine) continue;
        if (conversation.pinnedAccountId === accountId) {
          conversation.pinnedAccountId = null;
          report.pinsCleared += 1;
          touched.add(conversation.id);
        }
        if (conversation.generations.at(-1)?.accountId !== accountId) continue;
        for (const delivery of Object.values(file.heldDeliveries)) {
          if (delivery.state === "delivered" || delivery.state === "failed") continue;
          if (resolveConversationAlias(file, delivery.conversationId) !== conversation.id) continue;
          terminalizeHeldDelivery(file, delivery, ACCOUNT_REMOVED_DELIVERY_REASON);
          report.deliveriesDropped += 1;
          touched.add(conversation.id);
        }
        if (conversation.migration?.phase === "failed-recoverable") {
          abandonPendingContinuityPaths(conversation);
          queueAbandonedMigrationCleanup(file, conversation, changedAt);
          conversation.migration = null;
          report.migrationsSettled += 1;
          touched.add(conversation.id);
        }
      }
      for (const id of touched) {
        const conversation = file.conversations[id];
        if (!conversation) continue;
        conversation.updatedAt = changedAt;
        file.conversationRevision[conversation.engine] += 1;
      }
      const route = file.engineRouting[engine];
      if (route.activeAccountId === accountId) {
        routeEngineTo(route, fallbackAccountId);
      }
      const retiredIntentIds = new Set<string>();
      for (const intent of Object.values(file.migrationIntents)) {
        if (intent.engine !== engine || intent.targetId !== accountId) continue;
        retiredIntentIds.add(intent.id);
        if (intent.state === "stopped") continue;
        intent.state = "stopped";
        intent.revision += 1;
        intent.updatedAt = changedAt;
        intent.stoppedAt = changedAt;
      }
      if (retiredIntentIds.size === 0) return report;
      for (const conversation of Object.values(file.conversations)) {
        if (!conversation.migration || !retiredIntentIds.has(conversation.migration.intentId)) continue;
        abandonPendingContinuityPaths(conversation);
        queueAbandonedMigrationCleanup(file, conversation, changedAt);
        terminalizeCancelledMigrationDeliveries(file, conversation, STOPPED_MIGRATION_DELIVERY_REASON);
        conversation.migration = null;
        conversation.updatedAt = changedAt;
        file.conversationRevision[conversation.engine] += 1;
      }
      return report;
    });
  }

  /** Moves registry paths back after an interrupted account removal returned
      its home to place (issue #1857). Nothing else changes: this undoes only
      the path half of `retireAccount`, and is a no-op when that never ran. */
  rewriteAccountPaths(engine: MigrationEngine, rewrite: readonly AccountPathRewrite[]): number {
    return withAccountMutationLock(() => this.mutate((file) => {
      const changedAt = now();
      const touched = rewriteRegistryAccountPaths(file, engine, rewrite);
      for (const id of touched) {
        const conversation = file.conversations[id];
        if (!conversation) continue;
        conversation.updatedAt = changedAt;
        file.conversationRevision[conversation.engine] += 1;
      }
      return touched.size;
    }));
  }

  commitMigrationIntent(input: {
    engine: MigrationEngine;
    targetId: string;
    origin: MigrationOrigin;
    requestId: string;
    expectedRevision: number;
    evidence?: MigrationIntent["evidence"];
    scope?: MigrationScope;
  }): MigrationIntent {
    /* #1279. An AUTOMATIC engine-wide migration used to set one global target
       and then queue every unpinned conversation without ever asking which
       project each one belonged to. A target allowed for one project therefore
       dragged another project's work onto an account its own pool forbids, and
       a binding record nobody could read stopped none of it — the fence was
       simply not on this path.
       The pool is read HERE, before the transaction, so an unreadable record
       refuses before the routing revision moves: the engine's default account
       is what every later automatic pick starts from, and moving it on evidence
       this process cannot read is the routing change the rule forbids.
       A MANUAL migration names its target outright. It is a control, it is
       carried out — outside the pool included — and an unreadable record does
       not veto it, so it reads no bindings at all. */
    const bindings = input.origin === "auto" ? accountProjectBindings() : null;
    return withAccountMutationLock(() => this.mutate((file) => {
      const repeated = Object.values(file.migrationIntents).find((intent) =>
        intent.engine === input.engine && intent.requestIds.includes(input.requestId));
      if (repeated) return clone(repeated);
      const route = file.engineRouting[input.engine];
      if (route.revision !== input.expectedRevision) throw new MigrationRevisionError(input.expectedRevision, route.revision);
      let intent = Object.values(file.migrationIntents).find((candidate) => candidate.engine === input.engine && candidate.state === "draining" && engineScopedIntent(candidate));
      if (intent?.origin === "manual" && input.origin === "auto") return clone(intent);
      const changedAt = now();
      if (intent) {
        intent.requestIds.push(input.requestId);
        intent.targetId = input.targetId;
        intent.origin = input.origin;
        intent.revision += 1;
        intent.evidence = input.evidence ?? null;
        intent.updatedAt = changedAt;
      } else {
        intent = {
          id: crypto.randomUUID(),
          engine: input.engine,
          targetId: input.targetId,
          origin: input.origin,
          revision: 1,
          state: "draining",
          createdAt: changedAt,
          updatedAt: changedAt,
          requestIds: [input.requestId],
          evidence: input.evidence ?? null,
          stoppedAt: null,
        };
        file.migrationIntents[intent.id] = intent;
      }
      routeEngineTo(route, input.targetId);

      let scoped = 0;
      let awaitingMessage = false;
      const settlingLaunches = settlingLaunchAccounts(file);
      /* A stop whose sweep has not written every opt-out yet still decided
         them, so each conversation is read with the opt-out that stands for
         it. A manual migration to the same target withdraws that decision
         along with the opt-outs already written; an automatic one honours it. */
      const stopSweeps = pendingStopSweeps(file, input.engine);
      const withdrawn = input.origin === "manual" ? stopSweeps.filter((stopped) => stopped.targetId === input.targetId) : [];
      const unwithdrawn = stopSweeps.filter((stopped) => !withdrawn.includes(stopped));
      for (const conversation of Object.values(file.conversations)) {
        if (conversation.engine !== input.engine) continue;
        /* A migration a stop has not reached yet is rolled back first, with
           the input it held cancelled, before this intent decides about it. */
        settleStoppedMigration(file, conversation);
        const standing = stopSweeps.length ? standingMigrationOptOut(conversation, stopSweeps) : conversation.migrationOptOut;
        if (conversation.pinnedAccountId) {
          /* A manual migration leaves a pinned conversation's opt-out alone.
             The withdrawn sweep will not write it any more, so it is written here. */
          if (withdrawn.length && standing && standing !== conversation.migrationOptOut && standing.targetId === input.targetId) {
            conversation.migrationOptOut = standing;
            if (conversation.updatedAt < standing.updatedAt) conversation.updatedAt = standing.updatedAt;
          }
          continue;
        }
        if (input.origin === "manual" && standing?.targetId === input.targetId) {
          withdrawMigrationOptOut(file, conversation, unwithdrawn, changedAt);
        }
        if (input.origin === "auto" && standing?.targetId === input.targetId) continue;
        const source = conversation.generations.at(-1);
        if (!source || source.accountId === null || source.accountId === input.targetId) {
          if (source && conversation.migration && conversation.migration.phase !== "committed") {
            abandonPendingContinuityPaths(conversation);
            queueAbandonedMigrationCleanup(file, conversation, changedAt);
            terminalizeCancelledMigrationDeliveries(file, conversation, STOPPED_MIGRATION_DELIVERY_REASON);
            conversation.migration = null;
            conversation.updatedAt = changedAt;
          }
          continue;
        }
        /* A launch still waiting on its first message stays where the pool put
           it (#2051): a migration now would hold that message behind a move
           that waits for the turn it starts. Finalization enrolls it into this
           drain once the message is delivered. */
        if (settlingLaunches.has(conversation.id) && settlingLaunches.get(conversation.id) === source.accountId) {
          awaitingMessage = true;
          continue;
        }
        /* The decision the engine-wide loop was missing, taken here at the
           per-conversation boundary because that is the only place the project
           is known: this conversation's own project's pool, and whether the
           target has room in it. A conversation whose project forbids the
           target, or whose target is out of capacity, is PARKED — left exactly
           where it is running, on the account it is already on, while the rest
           of the engine moves. */
        if (bindings && admitAutomaticAccountTarget({
          project: conversationProjectKey(conversation.projectOwnership, source.launchProfile),
          engine: input.engine,
          targetId: input.targetId,
          model: source.launchProfile.model,
          observations: Object.values(file.quotaObservations[input.engine]),
          bindings,
        }).kind !== "available") continue;
        const readiness = migrationReadiness(file, conversation);
        if ((input.scope ?? "all") === "active" && readiness === "deferred") {
          awaitingMessage = true;
          continue;
        }
        scoped += 1;
        const replaced = inFlightMigration(conversation);
        queueAbandonedMigrationCleanup(file, conversation, changedAt);
        conversation.migration = conversationMigrationForIntent(
          conversation,
          source,
          intent,
          readiness === "busy" ? "waiting-turn" : "requested",
          changedAt,
        );
        if (replaced) adoptFencedDeliveries(file, conversation, replaced);
        conversation.updatedAt = changedAt;
      }
      for (const stopped of withdrawn) stopped.stopSweep = { ...stopped.stopSweep!, optOut: false };
      if (scoped === 0) intent.state = "complete";
      /* The conversations left out above move with their next message, because
         the operator asked for the whole engine. An automatic migration asks
         for nobody, so a message never carries one out. */
      if (input.origin === "manual" && awaitingMessage) {
        route.switchOnMessage = { order: nextMigrationDecisionOrder(file, input.engine) };
      }
      return clone(intent);
    }));
  }

  /**
   * What a send does about the account (#1279): this conversation runs on one
   * account and the engine's routing names another. While its own account is
   * allowed for the project and has room, the send stays there, with a project
   * binding or without one. It follows routing in two cases: the account can
   * no longer serve the work, or the operator switched the whole engine while
   * the conversation was inactive ({@link EngineRoute.switchOnMessage}).
   * Nobody named this conversation and nobody named its project, so the target
   * obeys the automatic rule in both.
   *
   * Read the record before anything moves: an unreadable one throws, because
   * "the boundary cannot be seen" must never arrive at this seam wearing the
   * answer that means "there is none". Read and allowed, a target the project's
   * pool forbids or that has a confirmed zero-capacity sample PARKS — the
   * conversation is returned exactly as it stands and the send lands on the
   * account it is already running on, which crosses nothing.
   */
  conversationMigrationTargetWithPendingDelivery(id: ViewerConversationId): string | null {
    const snapshot = this.readOnlySnapshot();
    const conversation = snapshot.conversations[resolveConversationAlias(snapshot, id)];
    return conversation ? migrationTargetWithPendingDelivery(snapshot, conversation) : null;
  }

  requestConversationMigrationToActiveAccount(
    id: ViewerConversationId,
    options: { launchId?: string | null } = {},
  ): RegistryConversation {
    const bindings = accountProjectBindings();
    return this.mutate((file) => this.requestConversationMigrationToActiveAccountInFile(file, id, options, bindings));
  }

  private requestConversationMigrationToActiveAccountInFile(
    file: RegistryFile,
    id: ViewerConversationId,
    options: { launchId?: string | null },
    bindings: ReturnType<typeof accountProjectBindings>,
  ): RegistryConversation {
    const canonicalId = resolveConversationAlias(file, id);
    const conversation = file.conversations[canonicalId];
    if (!conversation) throw new Error("viewer conversation is unknown");
    settleStoppedMigration(file, conversation);
    if (conversation.pinnedAccountId) return clone(conversation);
    /* Account migration covers Claude and Codex only. */
    if (conversation.engine === "copilot" || conversation.engine === "antigravity") return clone(conversation);
    const targetId = file.engineRouting[conversation.engine].activeAccountId;
    const source = conversation.generations.at(-1);
    if (!targetId || !source || source.accountId === null || source.accountId === targetId) return clone(conversation);
    /* The launch's own first message (#2051). The launch picked this account
       moments ago by the automatic rule, where the project's pool ranks
       accounts by room and routing only breaks a tie. Moving the
       conversation now strands its mandate behind a migration of a thread
       with no turn yet: a Claude move waits for a transcript only that
       held message can start, and a committed move drops the held message. */
    if (settlingLaunchChoseAccount(file, canonicalId, source, options.launchId)) return clone(conversation);
    /* A conversation-scoped reseat already chose this thread's successor.
       Lazy routing on message admission must leave that migration and its
       held continuation on the chosen account. */
    if (file.migrationIntents[conversation.migration?.intentId ?? ""]?.scope === "conversation"
      && migrationTargetWithPendingDelivery(file, conversation)) return clone(conversation);
    if (admitAutomaticAccountTarget({
      project: conversationProjectKey(conversation.projectOwnership, source.launchProfile),
      engine: conversation.engine,
      targetId,
      model: source.launchProfile.model,
      observations: Object.values(file.quotaObservations[conversation.engine]),
      bindings,
    }).kind !== "available") return clone(conversation);
    /* Past its first message the same holds: the thread was placed by room, in
       a bound project and in an unbound one, and while that account is still
       allowed and still has room a send keeps it there. Only the operator's
       own engine-wide switch, by its record, moves it from there. */
    const operatorSwitch = engineSwitchAwaitsMessage(file, conversation);
    if (!operatorSwitch && placedAccountHolds({
      project: conversationProjectKey(conversation.projectOwnership, source.launchProfile),
      engine: conversation.engine,
      accountId: source.accountId,
      model: source.launchProfile.model,
      observations: Object.values(file.quotaObservations[conversation.engine]),
      bindings,
    })) return clone(conversation);
    /* A failed-recoverable migration stays parked (#708). Re-arming it from a
       lazy active-account request minted a fresh operation identity on every
       later touch of the conversation, and a fresh identity means a fresh
       provider journal, which means the provider cannot recognise the fork
       the previous attempt already created. Recovery is an explicit retry. */
    if (conversation.migration?.targetId === targetId
      && !["committed", "rolled-back"].includes(conversation.migration.phase)) {
      return clone(conversation);
    }

    /* Whether the conversation is opted out of the routed account is one
       decision, read once: the opt-out that stands, stored already or still
       on its way from the sweep of a stop. While a stop is writing, the
       stored slot by itself is behind. It can be empty while a stop of the
       routed account is on its way, and it can still name the routed account
       after a newer, unswept stop of another account replaced that opt-out.
       The stops of the routed account by themselves miss that newer stop as
       well, and the conversation then stayed off an account it was free to
       move to until the sweep arrived. Every return above leaves the
       conversation as it is, so the decision is read here, where the intents
       are listed anyway, and a send that an earlier check stops lists
       nothing. With no stop writing, this is the stored slot. */
    if (standingMigrationOptOut(conversation, pendingStopSweeps(file, conversation.engine))?.targetId === targetId) {
      return clone(conversation);
    }
    const changedAt = now();
    let intent = Object.values(file.migrationIntents)
      .filter((candidate) => candidate.engine === conversation.engine && candidate.targetId === targetId && candidate.state !== "stopped" && engineScopedIntent(candidate))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    if (!intent) {
      intent = {
        id: crypto.randomUUID(),
        engine: conversation.engine,
        targetId,
        origin: "manual",
        revision: 1,
        state: "draining",
        createdAt: changedAt,
        updatedAt: changedAt,
        requestIds: [`lazy:${file.engineRouting[conversation.engine].revision}:${canonicalId}`],
        evidence: null,
        stoppedAt: null,
      };
      file.migrationIntents[intent.id] = intent;
    } else {
      if (intent.state !== "draining") intent.revision += 1;
      intent.state = "draining";
      intent.updatedAt = changedAt;
    }

    const phase = migrationReadiness(file, conversation) === "busy" ? "waiting-turn" : "requested";
    const replaced = inFlightMigration(conversation);
    queueAbandonedMigrationCleanup(file, conversation, changedAt);
    conversation.migration = conversationMigrationForIntent(conversation, source, intent, phase, changedAt,
      operatorSwitch ? "manual" : "auto");
    adoptFencedDeliveries(file, conversation, replaced);
    conversation.updatedAt = changedAt;
    file.conversationRevision[conversation.engine] += 1;
    file.engineRouting[conversation.engine].revision += 1;
    return clone(conversation);
  }

  /** One-click successor reseat of a rate-limited conversation (issue #97).
      Lineage-safe by construction: a thread whose current generation already
      runs on `targetId` (a committed migration fork) returns unchanged, and an
      in-flight migration keeps sole ownership of the successor seat — repeat
      requests never mint a second successor. Unlike
      {@link requestConversationMigrationToActiveAccount} the target account is
      explicit and the intent is conversation-scoped: only this conversation
      moves, engine routing for future spawns stays with the Accounts panel
      (issue #40), new spawns are never adopted into the drain, and the single
      engine-wide drain intent (if any) is neither reused nor retargeted. */
  requestConversationReseat(
    id: ViewerConversationId,
    targetId: string,
    reconfigureOwner?: { operationId: string; revision: number },
    profile?: Pick<LaunchProfile, "model" | "effort" | "fast" | "serviceTier">,
    creditGuard?: true,
    creditGuardCutId?: string,
  ): RegistryConversation {
    return this.mutate((file) => {
      const canonicalId = resolveConversationAlias(file, id);
      const conversation = file.conversations[canonicalId];
      if (!conversation) throw new Error("viewer conversation is unknown");
      if (conversation.engine === "copilot" || conversation.engine === "antigravity") {
        throw new Error(`account migration does not cover ${conversation.engine === "antigravity" ? "Antigravity" : "Copilot"} conversations`);
      }
      settleStoppedMigration(file, conversation);
      if (reconfigureOwner
        && (conversation.reconfigure?.operationId !== reconfigureOwner.operationId
          || conversation.reconfigure.revision !== reconfigureOwner.revision
          || conversation.reconfigure.status !== "applying")) {
        throw new Error("conversation reconfigure is superseded");
      }
      const source = conversation.generations.at(-1);
      if (!source || source.accountId === null || source.accountId === targetId) return clone(conversation);
      const guardEvidence = creditGuard && !reconfigureOwner ? creditGuardReseatEvidence(file, conversation, targetId, creditGuardCutId) : null;
      const previousGuard = conversation.creditGuardReseat;
      const sourceEntry = file.entries[sessionKeyId({ engine: conversation.engine, sessionId: source.id })];
      if (guardEvidence && previousGuard?.evidence === guardEvidence
        && (!sourceEntry || sourceEntry.status === "dead" || sourceEntry.status === "unhosted")
        && file.migrationIntents[previousGuard.intentId]?.state === "stopped") return clone(conversation);
      /* A pane's profile and reseat commit together. A refused writer or a
         failed reseat leaves both untouched, with no separate rollback. */
      if (profile) writeConversationLaunchProfile(file, conversation, source, profile);
      const replaced = inFlightMigration(conversation);
      if (conversation.migration
        && !["committed", "rolled-back", "failed-recoverable"].includes(conversation.migration.phase)) {
        if (!reconfigureOwner) return clone(conversation);
        if (conversation.migration.targetId === targetId) {
          /* Joining the migration already under way: it adopts what this switch kept (#1705). */
          adoptFencedDeliveries(file, conversation, null, conversation.reconfigure!);
          const intent = file.migrationIntents[conversation.migration.intentId];
          if (intent?.scope === "conversation") {
            const requestId = reconfigureMigrationRequestId(reconfigureOwner);
            intent.requestIds = [
              ...intent.requestIds.filter((candidate) => !candidate.startsWith("reconfigure:")),
              requestId,
            ];
            intent.updatedAt = now();
            conversation.updatedAt = intent.updatedAt;
          }
          return clone(conversation);
        }
        const changedAt = now();
        const priorIntent = file.migrationIntents[conversation.migration.intentId];
        if (priorIntent?.scope === "conversation" && priorIntent.state !== "stopped") {
          priorIntent.state = "stopped";
          priorIntent.stoppedAt = changedAt;
          priorIntent.updatedAt = changedAt;
        }
        abandonPendingContinuityPaths(conversation);
        queueAbandonedMigrationCleanup(file, conversation, changedAt);
        conversation.migration = { ...conversation.migration, pendingContinuityPaths: [] };
      }

      // An explicit reseat that joins an existing migration is a no-op. Keep
      // the automatic dead-generation receipt until a new operation is truly
      // accepted, or cleanup can make the unchanged guard retry it again.
      if (!guardEvidence && previousGuard) delete conversation.creditGuardReseat;

      const changedAt = now();
      /* Naming the target withdraws the opt-out from it, written already or
         still on its way from a stop's sweep. */
      const stopSweeps = pendingStopSweeps(file, conversation.engine);
      if (standingMigrationOptOut(conversation, stopSweeps)?.targetId === targetId) {
        withdrawMigrationOptOut(file, conversation, stopSweeps, changedAt);
      }
      const requestId = reconfigureOwner
        ? reconfigureMigrationRequestId(reconfigureOwner)
        : `reseat:${canonicalId}:${source.id}`;
      let intent = Object.values(file.migrationIntents)
        .filter((candidate) => candidate.scope === "conversation"
          && candidate.engine === conversation.engine
          && candidate.targetId === targetId
          && candidate.state !== "stopped"
          && (reconfigureOwner
            ? candidate.requestIds.includes(requestId)
            : candidate.requestIds.some((request) => request.startsWith(`reseat:${canonicalId}:`))))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
      if (!intent) {
        intent = {
          id: crypto.randomUUID(),
          engine: conversation.engine,
          targetId,
          origin: "manual",
          scope: "conversation",
          revision: 1,
          state: "draining",
          createdAt: changedAt,
          updatedAt: changedAt,
          requestIds: [requestId],
          evidence: null,
          stoppedAt: null,
        };
        file.migrationIntents[intent.id] = intent;
      } else {
        if (!intent.requestIds.includes(requestId)) intent.requestIds.push(requestId);
        if (intent.state !== "draining") intent.revision += 1;
        intent.state = "draining";
        intent.updatedAt = changedAt;
      }

      const phase = migrationReadiness(file, conversation) === "busy" ? "waiting-turn" : "requested";
      queueAbandonedMigrationCleanup(file, conversation, changedAt);
      conversation.migration = conversationMigrationForIntent(conversation, source, intent, phase, changedAt);
      if (creditGuard) conversation.migration.creditGuard = true;
      if (guardEvidence) conversation.creditGuardReseat = { intentId: intent.id, evidence: guardEvidence };
      adoptFencedDeliveries(file, conversation, replaced, reconfigureOwner ? conversation.reconfigure ?? null : null);
      conversation.updatedAt = changedAt;
      file.conversationRevision[conversation.engine] += 1;
      file.engineRouting[conversation.engine].revision += 1;
      return clone(conversation);
    });
  }

  upsertMigrationIntent(engine: MigrationEngine, targetId: string, origin: MigrationOrigin, requestId: string, evidence: MigrationIntent["evidence"] = null): MigrationIntent {
    return this.mutate((file) => {
      const active = Object.values(file.migrationIntents).find((intent) => intent.engine === engine && intent.state === "draining" && engineScopedIntent(intent));
      if (active) {
        if (active.origin === "manual" && origin === "auto") return clone(active);
        if (!active.requestIds.includes(requestId)) active.requestIds.push(requestId);
        if (active.targetId !== targetId || active.origin !== origin) { active.targetId = targetId; active.origin = origin; active.revision += 1; active.evidence = evidence; }
        active.updatedAt = now();
        return clone(active);
      }
      const createdAt = now();
      const intent: MigrationIntent = { id: crypto.randomUUID(), engine, targetId, origin, revision: 1, state: "draining", createdAt, updatedAt: createdAt, requestIds: [requestId], evidence, stoppedAt: null };
      file.migrationIntents[intent.id] = intent;
      return clone(intent);
    });
  }

  setConversationMigration(id: ViewerConversationId, migration: ConversationMigrationInput | null): RegistryConversation {
    return this.mutate((file) => {
      const canonicalId = resolveConversationAlias(file, id);
      const conversation = file.conversations[canonicalId];
      if (!conversation) throw new Error("viewer conversation is unknown");
      const source = conversation.generations.at(-1);
      conversation.migration = migration ? {
        ...migration,
        errorCode: migration.errorCode ?? null,
        operationId: migration.operationId ?? `${migration.intentId}:${canonicalId}:${migration.revision}`,
        sourceGenerationId: migration.sourceGenerationId ?? source?.id ?? "",
        successorLaunchProfile: migration.successorLaunchProfile ?? null,
        providerReceipt: migration.providerReceipt ?? null,
        pendingContinuityPaths: migration.pendingContinuityPaths ?? [],
        boardProject: migration.boardProject ?? null,
        boardOperationId: migration.boardOperationId ?? null,
        boardPlacementProject: migration.boardPlacementProject ?? migration.boardProject ?? null,
      } : null;
      conversation.updatedAt = now();
      return clone(conversation);
    });
  }

  transitionConversationMigration(
    id: ViewerConversationId,
    expectedRevision: number,
    expectedPhases: ConversationMigration["phase"][],
    patch: Partial<Pick<ConversationMigration, "retiredWorkerGrant" | "phase" | "error" | "errorCode" | "providerReceipt" | "successorLaunchProfile" | "targetId" | "revision">>,
  ): RegistryConversation {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      settleStoppedMigration(file, conversation);
      const migration = conversation?.migration;
      if (!conversation || !migration) throw new Error("conversation has no migration");
      if (migration.revision !== expectedRevision || !expectedPhases.includes(migration.phase)) throw new Error("migration transition is stale");
      conversation.migration = { ...migration, ...patch, updatedAt: now() };
      conversation.updatedAt = now();
      return clone(conversation);
    });
  }

  persistMigrationProviderReceipt(
    id: ViewerConversationId,
    expectedRevision: number,
    operationId: string,
    receipt: ProviderReceipt,
  ): RegistryConversation {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      settleStoppedMigration(file, conversation);
      const migration = conversation?.migration;
      if (!conversation || !migration) throw new Error("conversation has no migration");
      if (migration.revision !== expectedRevision || migration.operationId !== operationId) {
        throw new Error("migration provider receipt is stale");
      }
      if (migration.phase === "successor-starting") {
        const receiptPaths = [...new Set([...receipt.continuityPaths, receipt.path])];
        for (const pathname of receiptPaths) {
          addConversationContinuityPath(conversation, pathname);
        }
        conversation.migration = {
          ...migration,
          phase: "verifying",
          providerReceipt: receipt,
          updatedAt: now(),
        };
        conversation.updatedAt = now();
        return clone(conversation);
      }
      const matchingReceipt = migration.providerReceipt !== null
        && sameProviderReceiptOutcome(migration.providerReceipt, receipt);
      if ((migration.phase === "verifying" || migration.phase === "committed") && matchingReceipt) {
        return clone(conversation);
      }
      throw new Error("migration provider receipt conflicts with durable state");
    });
  }

  recordConversationContinuityPath(id: ViewerConversationId, pathname: string): RegistryConversation {
    return this.mutate((file) => {
      const canonicalId = resolveConversationAlias(file, id);
      const conversation = file.conversations[canonicalId];
      if (!conversation) throw new Error("viewer conversation is unknown");
      adoptContinuityPathProvenance(file, conversation, pathname);
      addConversationContinuityPath(conversation, pathname);
      conversation.updatedAt = now();
      return clone(conversation);
    });
  }

  recordMigrationContinuityPath(
    id: ViewerConversationId,
    pathname: string,
    owner: { operationId: string; revision: number },
  ): RegistryConversation {
    return this.mutate((file) => {
      const canonicalId = resolveConversationAlias(file, id);
      const conversation = file.conversations[canonicalId];
      if (!conversation) throw new Error("viewer conversation is unknown");
      settleStoppedMigration(file, conversation);
      adoptContinuityPathProvenance(file, conversation, pathname);
      const migration = conversation.migration;
      if (migration?.phase === "successor-starting"
        && migration.operationId === owner.operationId
        && migration.revision === owner.revision) {
        addConversationContinuityPath(conversation, pathname);
      } else {
        addAbandonedConversationContinuityPath(conversation, pathname);
      }
      conversation.updatedAt = now();
      return clone(conversation);
    });
  }

  markMigrationBoardProjects(updates: readonly { id: ViewerConversationId; operationId: string; project: string }[]): void {
    if (updates.length === 0) return;
    this.mutate((file) => {
      const updatedAt = now();
      for (const update of updates) {
        const conversation = file.conversations[resolveConversationAlias(file, update.id)];
        const migration = conversation?.migration;
        if (!conversation || !migration || migration.phase !== "committed" || migration.operationId !== update.operationId) continue;
        migration.boardProject = update.project;
        migration.boardOperationId = update.operationId;
        migration.boardPlacementProject = update.project;
        migration.updatedAt = updatedAt;
        conversation.updatedAt = updatedAt;
      }
    });
  }

  markMigrationBoardPlacementProjects(updates: readonly { id: ViewerConversationId; operationId: string; project: string }[]): void {
    if (updates.length === 0) return;
    this.mutate((file) => {
      const updatedAt = now();
      for (const update of updates) {
        const conversation = file.conversations[resolveConversationAlias(file, update.id)];
        const migration = conversation?.migration;
        if (!conversation || !migration || migration.phase !== "committed" || migration.operationId !== update.operationId) continue;
        migration.boardPlacementProject = update.project;
        migration.updatedAt = updatedAt;
        conversation.updatedAt = updatedAt;
      }
    });
  }

  retryConversationMigration(id: ViewerConversationId, expectedRevision?: number): RegistryConversation {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      settleStoppedMigration(file, conversation);
      const current = conversation?.migration;
      if (!conversation || !current) throw new Error("conversation has no migration");
      if (expectedRevision !== undefined && current.revision !== expectedRevision) throw new Error("migration revision is stale");
      const intent = file.migrationIntents[current.intentId];
      if (!intent || intent.state === "stopped") throw new Error("migration intent is inactive");
      const source = conversation.generations.at(-1);
      if (!source) throw new Error("conversation has no source generation");
      const admission = migrationEnrollmentAdmission(file, conversation, source, intent);
      if (admission.kind === "refused") {
        const changedAt = now();
        conversation.migration = { ...current, error: admission.reason, updatedAt: changedAt };
        conversation.updatedAt = changedAt;
        return clone(conversation);
      }
      if (intent.state === "complete" && current.phase === "failed-recoverable") {
        intent.state = "draining";
        intent.updatedAt = now();
      }
      conversation.migration = {
        ...current,
        retiredWorkerGrant: undefined,
        phase: migrationTurnIsBusy(file, conversation) ? "waiting-turn" : "requested",
        targetId: intent.targetId,
        revision: intent.revision,
        /* The operation identity is stable across retries of the same intent
           revision (#708). It is what the provider journal is keyed on, so
           minting a new one hides whatever the failed attempt already
           produced — for Codex, a full-history fork — and the next attempt
           produces another. A new identity is warranted only when the intent
           itself moved on to a new revision. */
        operationId: current.errorCode === "codex-fork-outcome-unknown" || current.revision === intent.revision
          ? current.operationId
          : crypto.randomUUID(),
        sourceGenerationId: source.id,
        successorLaunchProfile: current.revision === intent.revision
          ? current.successorLaunchProfile ?? null
          : null,
        providerReceipt: null,
        pendingContinuityPaths: current.phase === "committed" ? [] : current.pendingContinuityPaths,
        boardProject: current.boardProject,
        boardOperationId: current.boardOperationId,
        boardPlacementProject: current.boardPlacementProject,
        error: null,
        errorCode: null,
        updatedAt: now(),
      };
      /* A retry under a new operation identity keeps what the attempt it replaces held (#1705). */
      if (conversation.migration.operationId !== current.operationId) {
        refenceHeldDeliveries(file, conversation, conversation.migration.operationId, { migration: current });
      }
      conversation.updatedAt = now();
      return clone(conversation);
    });
  }

  commitSuccessor(
    id: ViewerConversationId,
    successor: SuccessorGenerationInput,
    expectedRevision: number,
    expectedOperationId: string,
    expectedReceipt: ProviderReceipt,
  ): RegistryConversation {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      /* A successor that became ready while its intent was being stopped is
         not committed: the stop decided first, wherever its sweep has got to. */
      settleStoppedMigration(file, conversation);
      const migration = conversation?.migration;
      const successorMatchesReceipt = expectedReceipt.operationId === expectedOperationId
        && expectedReceipt.nativeId === successor.id
        && expectedReceipt.path === successor.path
        && (successor.historyHash === undefined || expectedReceipt.historyHash === successor.historyHash)
        && (successor.host === undefined || isDeepStrictEqual(expectedReceipt.host, successor.host));
      const durableReceiptMatches = migration?.providerReceipt !== null
        && migration?.providerReceipt !== undefined
        && sameProviderReceiptOutcome(migration.providerReceipt, expectedReceipt);
      if (!conversation
        || !migration
        || migration.revision !== expectedRevision
        || migration.operationId !== expectedOperationId
        || migration.targetId !== successor.accountId
        || !durableReceiptMatches
        || !successorMatchesReceipt) {
        throw new Error("migration succession ownership is stale");
      }
      if (migration.phase === "committed") {
        const current = conversation.generations.at(-1);
        if (current?.id === successor.id && current.path === successor.path) return clone(conversation);
        throw new Error("migration succession is already committed");
      }
      if (migration.phase !== "verifying") throw new Error("migration succession is not ready to commit");
      const predecessor = conversation.generations.at(-1);
      if (!predecessor) throw new Error("viewer conversation has no native generation");
      const committedAt = now();
      const committedHost = successor.host ?? expectedReceipt.host;
      if (predecessor.id !== successor.id && predecessor.accountId !== successor.accountId) {
        const source = file.entries[sessionKeyId({ engine: conversation.engine, sessionId: predecessor.id })];
        if (source?.structuredHost && source.artifactPath === predecessor.path) {
          source.structuredWriterRetired = true;
          source.updatedAt = committedAt;
        }
      }
      predecessor.archivedAt = committedAt;
      const generation: NativeGeneration = {
        ...successor,
        launchProfile: emptyLaunchProfile(successor.launchProfile ?? predecessor.launchProfile),
        historyHash: successor.historyHash ?? null,
        host: committedHost ?? null,
        ...(committedHost?.kind === "codex-app-server" && successor.accountId
          ? { quotaCustody: { accountId: successor.accountId, artifactPath: successor.path } }
          : {}),
        createdAt: committedAt,
        archivedAt: null,
      };
      settleStopOptOuts(file, conversation);
      conversation.generations.push(generation);
      if (!migration.creditGuard) delete conversation.creditGuardReseat;
      conversation.continuityPaths = conversation.continuityPaths.filter((pathname) => pathname !== generation.path);
      const committedContinuityPaths = new Set(migration.pendingContinuityPaths);
      conversation.abandonedContinuityPaths = conversation.abandonedContinuityPaths.filter(
        (pathname) => !committedContinuityPaths.has(pathname),
      );
      conversation.migration = { ...migration, phase: "committed", updatedAt: now() };
      // A retry that reached the requested account fulfills its failed switch hold.
      // Holds aimed at a different account belong to a different choice.
      if (conversation.switchHold?.accountId === successor.accountId) conversation.switchHold = null;
      const receipts = registryReceiptsForConversation(file, conversation.id);
      const pending = receipts.find((receipt) => receipt.pendingSpawnCapability?.operationId === expectedOperationId);
      const digest = pending?.pendingSpawnCapability?.digest ?? null;
      // A rollback successor can publish without HTTP identity; its archived predecessor still loses access at commit.
      for (const receipt of receipts) {
        receipt.spawnCapabilityDigest = receipt === pending ? digest : null;
        receipt.pendingSpawnCapability = null;
      }
      conversation.updatedAt = now();
      settleDeliveriesAtCommit(file, conversation, migration, predecessor, generation, committedAt);
      file.conversationRevision[conversation.engine] += 1;
      file.engineRouting[conversation.engine].revision += 1;
      return clone(conversation);
    });
  }

  setMigrationIntentState(
    id: string,
    state: MigrationIntent["state"],
    expectedRevision?: number,
    stoppedDeliveryReason: string = STOPPED_MIGRATION_DELIVERY_REASON,
  ): MigrationIntent {
    if (state !== "stopped") {
      /* Completing or verifying an intent changes its metadata alone. */
      return this.mutate((file) => {
        const intent = file.migrationIntents[id];
        if (!intent) throw new Error("migration intent is unknown");
        if (expectedRevision !== undefined && intent.revision !== expectedRevision) throw new Error("migration intent revision is stale");
        /* A stop whose sweep is still writing was decided after the reading
           this change was made from: the intent stays stopped, and its sweep
           and the readers of its decision keep finding it. */
        if (intent.state === "stopped" && intent.stopSweep) return clone(intent);
        intent.state = state;
        intent.updatedAt = now();
        return clone(intent);
      });
    }
    /* The synchronous form of {@link stopMigrationIntent}, for a caller that
       shares the registry with nobody: the same transactions, back to back.
       It finds the intent's conversations inside the stop's own transaction,
       which reads every conversation of the registry under the write lock. */
    this.mutate((file) => stopMigrationIntentInFile(file, id, expectedRevision, stoppedDeliveryReason, null));
    const reading = migrationStopSweepReading(this.readOnlySnapshot(), id);
    if (reading) {
      const ids = reading.conversations.filter(reading.owes).map((conversation) => conversation.id);
      let current = true;
      for (let offset = 0; current && offset < ids.length; offset += MIGRATION_STOP_SLICE_ROWS) {
        const slice = ids.slice(offset, offset + MIGRATION_STOP_SLICE_ROWS);
        current = this.mutate((file) => sweepStoppedMigrationIntentInFile(file, id, reading.sweepKey, slice, stoppedDeliveryReason), { deliveryOnly: true });
      }
      if (current) this.mutate((file) => finishStoppedMigrationSweepInFile(file, id, reading.sweepKey), { deliveryOnly: true });
    }
    const stopped = this.readOnlySnapshot().migrationIntents[id];
    if (!stopped) throw new Error("migration intent is unknown");
    return clone(stopped);
  }

  /**
   * The view of the registry a stop reads from, prepared a few milliseconds at
   * a time on the reader connection the serving process and the migration
   * helper both keep. The plain snapshot brings its view up to date in one
   * synchronous step, which after a stop's own transaction took the loop for
   * half a second and more at the size of the incident.
   */
  private migrationStopView(): Promise<RegistryFile> {
    return this.prepareReadOnlySnapshot(undefined, { recoveryIndexes: false });
  }

  /** The sweep a stopped intent still has to finish, read by key from the registry as it is now. */
  private pendingMigrationStopSweep(id: string): string | null {
    return this.readKeyed((file) => {
      const intent = file.migrationIntents[id];
      return intent?.state === "stopped" && intent.stopSweep ? stopSweepKey(intent.stopSweep) : null;
    }, { skipColdKeyInitialization: true });
  }

  /**
   * The sweep's reading from a prepared view. A view can have been started
   * before the stop committed, by a caller that asked for one earlier; it
   * would show no sweep, or an older one. The reading is taken only from a
   * view that shows the sweep the registry holds now. `"behind"` means no such
   * view came, and the sweep is left with its marker for a later call.
   */
  private async currentMigrationStopSweepReading(id: string): Promise<MigrationStopSweepReading | "behind" | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const reading = migrationStopSweepReading(await this.migrationStopView(), id);
      const pending = this.pendingMigrationStopSweep(id);
      if (pending === null) return null;
      if (reading?.sweepKey === pending) return reading;
    }
    return "behind";
  }

  /**
   * Stops an intent without holding the registry's write lock for the engine
   * and without keeping the event loop for the stop
   * (docs/design/viewer-stalls-root-cause.md, sections 4.1 and 12.7). The
   * conversations the intent owns are found in a read made before the lock is
   * asked for; the stop's own transaction settles those by key and records the
   * opt-out as a decision on the intent; {@link continueMigrationStop} then
   * writes that decision onto the engine's conversations, a bounded number per
   * transaction, with the lock given up and the loop given a turn between
   * them. `{ acquired: false }` means the stop itself was refused and nothing
   * changed. A sweep the lock interrupts leaves its marker on the intent and
   * the hygiene pass resumes it.
   */
  async stopMigrationIntent(
    id: string,
    options: { expectedRevision?: number; reason?: string; canStop?: (file: RegistryFile) => boolean } = {},
  ): Promise<{ acquired: true; value: MigrationIntent } | { acquired: false }> {
    const reason = options.reason ?? STOPPED_MIGRATION_DELIVERY_REASON;
    const owned = await conversationIdsWhere(Object.values((await this.migrationStopView()).conversations),
      (conversation) => conversation.migration?.intentId === id && conversation.migration.phase !== "committed");
    const stopped = await this.deliveryWrite({ label: "migration.stop" },
      () => this.mutate((file) => {
        const intent = file.migrationIntents[id];
        if (!intent) throw new Error("migration intent is unknown");
        if (options.canStop && !options.canStop(file)) return clone(intent);
        return stopMigrationIntentInFile(file, id, options.expectedRevision, reason, owned);
      }));
    if (!stopped.acquired || stopped.value.state !== "stopped") return stopped;
    await yieldToRuntime();
    try {
      await this.continueMigrationStop(id, reason);
    } catch (error) {
      /* The stop is committed and its caller is owed that answer. A sweep
         that could not read or write keeps its marker, like one the lock
         refused, and the hygiene pass resumes it. */
      console.warn(`[registry] migration.stop.sweep for ${id} ended early and is left to the hygiene pass: `
        + `${error instanceof Error ? error.message : String(error)}`);
    }
    return stopped;
  }

  /** Hygiene records the stop before sweeping owners, using the same marker
   * that fences new delivery and migration writes during an interrupted stop. */
  async reaperStopMigrationIntent(id: string, revision: number, reason: string, canStop: () => boolean): Promise<boolean> {
    const stopped = await this.deliveryWrite({ label: "migration.stop" }, () => this.mutate(file => {
      const intent = file.migrationIntents[id];
      if (intent?.state !== "draining" || intent.revision !== revision || !canStop()) return false;
      stopMigrationIntentInFile(file, id, revision, reason, []);
      return true;
    }, { skipColdKeyInitialization: true, deferPendingSupersedence: true }));
    if (stopped.acquired && stopped.value) await this.reaperContinueMigrationStop(id);
    return stopped.acquired && stopped.value;
  }

  async reaperContinueMigrationStop(id: string): Promise<void> {
    const intent = this.reaperIntent(id);
    if (intent?.state !== "stopped" || !intent.stopSweep) return;
    const sweepKey = stopSweepKey(intent.stopSweep);
    const mutation = { deliveryOnly: true, skipColdKeyInitialization: true };
    const store = this.sqliteStore!;
    let slice: ViewerConversationId[] = [];
    const write = async (rows: ViewerConversationId[]) => {
      const result = await this.deliveryWrite({ label: "migration.stop.sweep" }, () => this.mutate(file =>
        sweepStoppedMigrationIntentInFile(file, id, sweepKey, rows, STOPPED_MIGRATION_DELIVERY_REASON), mutation));
      await yieldToRuntime();
      return result.acquired && result.value;
    };
    for (const key of store.reaperMatchingKeys("conversations", { field: "engine", value: intent.engine })) {
      const conversation = store.reaperRow("conversations", key);
      if (!conversation || !stopSweepOwes(conversation, intent, intent.stopSweep)) continue;
      slice.push(conversation.id);
      if (slice.length < MIGRATION_STOP_SWEEP_ROWS) continue;
      if (!await write(slice)) return;
      slice = [];
    }
    if (slice.length && !await write(slice)) return;
    await this.deliveryWrite({ label: "migration.stop.sweep" }, () => this.mutate(file =>
      finishStoppedMigrationSweepInFile(file, id, sweepKey), mutation));
  }

  /**
   * Writes what a stopped intent's sweep still owes. Answers false when the
   * write lock was refused before the sweep ended, or no current view of the
   * registry came to read from: its marker stays on the intent, readers keep
   * honouring the stop's decision from it, and a later call carries on from
   * the rows that are left.
   *
   * A write lock that is free is granted without a wait, so the await on a
   * write does not by itself give the loop a turn: every slice would follow
   * the last in one turn and timers, requests and this process's other
   * deliveries would wait for the whole sweep. The loop is given its turn
   * after each transaction, once the lock is released. Whatever changed
   * during that turn is read again inside the next transaction: the sweep's
   * marker, the intent's state and each conversation it was going to write.
   */
  async continueMigrationStop(id: string, reason: string = STOPPED_MIGRATION_DELIVERY_REASON): Promise<boolean> {
    const reading = await this.currentMigrationStopSweepReading(id);
    if (!reading) return true;
    if (reading === "behind") return false;
    const ids = await conversationIdsWhere(reading.conversations, reading.owes);
    const indexed = this.sqliteMode === "read" || this.sqliteMode === "sqlite";
    const rowsPerWrite = indexed ? MIGRATION_STOP_SWEEP_ROWS : MIGRATION_STOP_SLICE_ROWS;
    const mutation = { deliveryOnly: true, skipColdKeyInitialization: indexed };
    for (let offset = 0; offset < ids.length; offset += rowsPerWrite) {
      const slice = ids.slice(offset, offset + rowsPerWrite);
      const written = await this.deliveryWrite({ label: "migration.stop.sweep" },
        () => this.mutate((file) => sweepStoppedMigrationIntentInFile(file, id, reading.sweepKey, slice, reason), mutation));
      if (!written.acquired) return false;
      if (!written.value) return true;
      if (indexed) await Bun.sleep(MIGRATION_STOP_SWEEP_GAP_MS);
      else await yieldToRuntime();
    }
    const finished = await this.deliveryWrite({ label: "migration.stop.sweep" },
      () => this.mutate((file) => finishStoppedMigrationSweepInFile(file, id, reading.sweepKey), mutation));
    return finished.acquired;
  }

  accountsPanelSnapshot() {
    return this.readKeyed(file => {
      const phases = new Map<string, Map<string, number>>();
      const count = (id: string, phase: string, n: number) => {
        let row = phases.get(id);
        if (!row) phases.set(id, row = new Map());
        row.set(phase, (row.get(phase) ?? 0) + n);
      };
      const store = this.sqliteMode === "read" || this.sqliteMode === "sqlite" ? this.sqliteStore : null;
      if (!store) {
        for (const { migration } of Object.values(file.conversations)) {
          if (migration) count(migration.intentId, migration.phase, 1);
        }
      }
      const migrationIntents = registryRowsMatching(file, "migrationIntents", "state", "draining")
        .filter(intent => intent.scope !== "conversation");
      const failed = store?.failedAccountMigrationIds() ?? [...phases.keys()].filter(id => phases.get(id)?.has("failed-recoverable"));
      for (const id of failed) {
        const intent = file.migrationIntents[id];
        if (intent?.state === "complete" && intent.scope !== "conversation") migrationIntents.push(intent);
      }
      if (store) for (const intent of migrationIntents) {
        for (const row of store.accountMigrationPhaseCounts(intent.id)) count(intent.id, row.phase, row.count);
      }
      return { phases, migrationIntents, engineRouting: file.engineRouting,
        autoBalance: file.autoBalance, quotaObservations: file.quotaObservations };
    }, { skipColdKeyInitialization: true });
  }

  autoBalancePolicy(engine: AgentEngine): AutoBalancePolicy {
    return this.readKeyed(file => clone(file.autoBalance[engine]));
  }

  quotaObservations(engine: AgentEngine): DurableQuotaObservation[] {
    return this.readKeyed(file => clone(Object.values(file.quotaObservations[engine])));
  }

  /** Records one account's live reading outside the controller's evaluation
      cycle — an operator's per-account re-read (#1418) or the reading taken
      after a redeemed reset credit (#1373). Only that account's observation
      changes: the auto-balance sustain window and policy revision are the
      controller's, and an operator looking at one card must not reset them. */
  recordQuotaObservation(observation: DurableQuotaObservation): void {
    this.recordQuotaObservations([observation]);
  }

  /** One admitted commit for all observations from the same quota probe. */
  recordQuotaObservations(observations: readonly DurableQuotaObservation[]): void {
    this.mutate((file) => {
      for (const observation of observations) {
        file.quotaObservations[observation.engine][observation.accountId] = clone(observation);
      }
    });
  }

  recordQuotaEvaluation(input: {
    engine: AgentEngine;
    observations: DurableQuotaObservation[];
    signature: string | null;
    evidence?: MigrationIntent["evidence"];
    bootId: string;
    now: string;
    minimumGapMs: number;
  }): { sustained: boolean; routeRevision: number; policy: AutoBalancePolicy } {
    return this.mutate((file) => {
      for (const observation of input.observations) {
        if (observation.engine === input.engine) file.quotaObservations[input.engine][observation.accountId] = observation;
      }
      const policy = file.autoBalance[input.engine];
      policy.lastCheckAt = input.now;
      let sustained = false;
      if (!input.signature) {
        policy.sustain = null;
      } else if (!policy.sustain || policy.sustain.signature !== input.signature || policy.sustain.bootId !== input.bootId) {
        policy.sustain = { signature: input.signature, firstAt: input.now, lastAt: input.now, bootId: input.bootId };
      } else {
        const firstAt = Date.parse(policy.sustain.firstAt);
        policy.sustain.lastAt = input.now;
        sustained = Number.isFinite(firstAt) && Date.parse(input.now) - firstAt >= input.minimumGapMs;
        if (sustained) {
          policy.sustain = null;
          policy.lastTrigger = input.evidence ?? null;
        }
      }
      policy.revision += 1;
      return { sustained, routeRevision: file.engineRouting[input.engine].revision, policy: clone(policy) };
    });
  }

  setAutoBalancePolicy(engine: AgentEngine, enabled: boolean, expectedRevision?: number): AutoBalancePolicy {
    return this.mutate((file) => {
      const policy = file.autoBalance[engine];
      if (expectedRevision !== undefined && policy.revision !== expectedRevision) throw new Error("automatic balance policy revision is stale");
      policy.enabled = enabled;
      if (!enabled) policy.sustain = null;
      policy.revision += 1;
      return clone(policy);
    });
  }

  recordAutoBalanceOutcome(
    engine: AgentEngine,
    outcome: "complete" | "stopped" | "failed-partial",
    evidence: AutoBalancePolicy["lastTrigger"],
    cooldownUntil: string,
  ): AutoBalancePolicy {
    return this.mutate((file) => {
      const policy = file.autoBalance[engine];
      policy.cooldownUntil = cooldownUntil;
      policy.lastOutcome = {
        at: now(),
        kind: outcome === "complete" ? "switched" : outcome === "failed-partial" ? "failed" : "skipped",
        fromId: evidence?.sourceId ?? null,
        fromPercent: evidence?.sourcePercent ?? null,
        toId: evidence?.targetId ?? null,
        toPercent: evidence?.targetPercent ?? null,
        window: evidence?.sourceWindow ?? null,
        detail: outcome === "failed-partial" ? "one or more sessions need operator recovery" : null,
      };
      policy.lastTrigger = evidence;
      if (evidence) policy.departed[evidence.sourceId] = now();
      policy.revision += 1;
      return clone(policy);
    });
  }

  holdDelivery(
    conversationId: ViewerConversationId,
    text: string,
    clientMessageId: string | null = null,
    payloadKind: HeldDelivery["payloadKind"] = "text",
    runtimeImages: readonly StructuredImageRef[] = [],
    contentDigest: string | null = null,
    commandInput: HeldDeliveryCommandInput = {},
    admission: {
      recoveryIntent?: HeldDelivery["recoveryIntent"];
      admissionGuard?: () => void;
      reseatToActiveAccount?: { launchId?: string | null };
    } = {},
  ): HeldDelivery {
    if (payloadKind === "text" && !text) throw new Error("held delivery must contain at most 32000 characters");
    if (payloadKind === "runtime-images" && runtimeImages.length === 0) {
      throw new Error("runtime-images delivery requires image references");
    }
    /* One UTF-8 bound covers every payload kind, including image captions. */
    assertStructuredTextEnvelope(text);
    const recoveryIntent = admission.recoveryIntent ?? null;
    const bindings = admission.reseatToActiveAccount ? accountProjectBindings() : null;
    return this.mutate((file) => {
      /* A send that arrives after a stop is not held behind the migration the
         stop ended: the rollback is written first, as it stood when the stop
         settled every conversation in its own transaction. */
      settleStoppedMigrationOf(file, conversationId);
      const inspection = inspectDeliveryReservation(
        file,
        conversationId,
        text,
        clientMessageId,
        contentDigest,
        commandInput,
      );
      const { canonicalId, existing, requestDigest } = inspection;
      const terminalReplay = terminalDeliveryReplay(
        inspection, text, clientMessageId, payloadKind, runtimeImages, contentDigest,
      );
      if (terminalReplay) {
        if (existing?.state === "delivered") syncDeliveryOperationOwnerState(file, existing);
        return terminalReplay;
      }
      // Authorize the reservation and its account move inside ONE mutation.
      // A later reservation failure rolls back the executable migration too.
      if (!existing) admission.admissionGuard?.();
      if (admission.reseatToActiveAccount && bindings) {
        this.requestConversationMigrationToActiveAccountInFile(file, canonicalId, admission.reseatToActiveAccount, bindings);
      }
      /* The stale terminal failed record stays for audit but releases the
         client message id: the new reservation below owns the key from now on
         (a dead conversation stays continuable — its poisoned key retires). */
      if (inspection.supersededFailed) {
        const stale = file.heldDeliveries[inspection.supersededFailed.id];
        if (stale) stale.clientMessageId = null;
      }
      const conversation = file.conversations[canonicalId];
      const paths = new Set([conversation?.generations.at(-1)?.path].filter((pathname): pathname is string => Boolean(pathname)));
      const signature = conversation ? migrationReadinessSignature(file, conversation.engine, paths) : "";
      const migrationBlocksDelivery = conversation?.migration
        && ["waiting-turn", "requested", "preparing", "successor-starting", "verifying"].includes(conversation.migration.phase);
      const current = conversation?.generations.at(-1);
      const place = (delivery: HeldDelivery): HeldDelivery => {
        if (delivery.state === "delivered" || deliveryMayHaveArrived(file, delivery)) {
          syncDeliveryOperationOwnerState(file, delivery);
          return clone(delivery);
        }
        delivery.deliveredAt = null;
        delivery.error = null;
        if (recoveryIntent) delivery.recoveryIntent = recoveryIntent;
        if (migrationBlocksDelivery) {
          delivery.state = "held";
          delivery.fencedBy = conversation!.migration!.operationId;
          delivery.waitReason = "switching-accounts";
          delivery.generationId = null;
          delivery.assignedAt = null;
        } else if (current) {
          delivery.state = "assigned";
          delivery.fencedBy = null;
          delivery.waitReason = null;
          delivery.generationId = current.id;
          delivery.assignedAt = now();
        } else {
          delivery.state = "failed";
          delivery.generationId = null;
          delivery.assignedAt = null;
          delivery.error = "delivery target is unavailable and remains recoverable";
        }
        syncDeliveryOperationOwnerState(file, delivery);
        if (conversation) advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
        return clone(delivery);
      };
      if (existing) {
        /* A corrupt-image reservation stays a visible recoverable failure.
           Exact replay preserves that failed state. */
        if (existing.error === CORRUPT_HELD_DELIVERY_IMAGES_ERROR) return clone(existing);
        return place(existing);
      }
      const deliveryId = crypto.randomUUID();
      const held: HeldDelivery = {
        id: deliveryId,
        conversationId: canonicalId,
        runtimeConversationId: canonicalId,
        text,
        createdAt: now(),
        clientMessageId,
        payloadKind,
        runtimeImages: runtimeImages.map((image) => ({ ...image })),
        contentDigest,
        artifactPaths: [],
        command: canonicalHeldDeliveryCommand(commandInput, deliveryId),
        requestDigest,
        recoveryIntent,
        admissionSeq: nextAdmissionSeq(file, canonicalId),
        state: "held",
        generationId: null,
        attempts: 0,
        assignedAt: null,
        deliveredAt: null,
        error: null,
      };
      compactDeliveryReservations(file, canonicalId, this.now());
      const count = conversationRows(file, "heldDeliveries", canonicalId).filter((item) =>
        item.conversationId === canonicalId
        && ["held", "assigned", "delivery-uncertain"].includes(item.state)).length;
      if (count >= 100) throw new Error("held delivery limit reached for conversation");
      file.heldDeliveries[held.id] = held;
      file.deliveryOperationOwners[held.command.operationId] ??= {
        conversationId: canonicalId,
        runtimeConversationId: held.runtimeConversationId,
        clientMessageId,
        deliveryId: held.id,
        command: held.command,
        requestDigest: held.requestDigest!,
        contentDigest: held.contentDigest,
        targetGenerationId: held.generationId,
        evidenceText: held.text,
        evidenceImageCount: held.runtimeImages.length,
        createdAt: held.createdAt,
        admissionSeq: held.admissionSeq,
        retryOfOperationId: null,
        terminalState: null,
        terminalDisposition: null,
        terminalReason: null,
        settledAt: null,
      };
      return place(held);
    }, { deliveryOnly: !admission.reseatToActiveAccount });
  }

  /** {@link holdDelivery} with the write lock waited for off the event loop
      and kept for the write, correlated with the operation it admits. Null
      when the lock stayed held past its deadline: nothing was reserved. */
  async holdDeliveryOffLoop(
    ...admission: [...Parameters<AgentRegistry["holdDelivery"]>, admissionPreflight?: () => Promise<void>]
  ): Promise<HeldDelivery | null> {
    const holdAdmission = admission.slice(0, 8) as Parameters<AgentRegistry["holdDelivery"]>;
    await admission[8]?.();
    const write = await this.accountMutationWrite("delivery.admit", () => this.holdDelivery(...holdAdmission), undefined, {
      operationId: holdAdmission[6]?.operationId ?? null,
      correlate: held => ({ label: "delivery.admit", operationId: held.command.operationId }),
      waitMs: this.writerDeadlineMs ?? 5_000,
    });
    return write.acquired ? write.value : null;
  }

  /** Resolves conflicts and terminal replays without mutating the registry.
      Callers can complete admission before publishing blobs or changing
      account-migration ownership. */
  preflightDeliveryReservation(
    conversationId: ViewerConversationId,
    text: string,
    clientMessageId: string | null,
    payloadKind: HeldDelivery["payloadKind"],
    runtimeImages: readonly StructuredImageRef[],
    contentDigest: string | null,
    commandInput: HeldDeliveryCommandInput = {},
  ): HeldDelivery | null {
    return this.readKeyed(snapshot => terminalDeliveryReplay(
      inspectDeliveryReservation(snapshot, conversationId, text, clientMessageId, contentDigest, commandInput),
      text,
      clientMessageId,
      payloadKind,
      runtimeImages,
      contentDigest,
    ));
  }

  /**
   * Whether anything was ever admitted under one conversation's ORIGINAL key.
   *
   * The answer for a caller that lost the response to its own send and must
   * not send again to find out. Two records can prove admission and they are
   * both consulted: the reservation itself, and the operation owner, which
   * deliberately outlives the reservation a compaction removes.
   *
   * ABSENCE IS NOT THE SAME EVIDENCE, and the difference is this method's whole
   * subject. Every send writes its reservation before anything reaches a host,
   * so a message that ever started down the path left a row behind — but the
   * rows are RETAINED, not kept forever. Terminal operation owners are
   * bounded separately for operator and other traffic per conversation,
   * as are the newest hundred delivered reservations of each. Past that
   * boundary a delivered message looks exactly like one that never happened,
   * and reading it as "never happened" is how the operator's message is sent a
   * second time.
   *
   * So absence answers `not-executed` only where the record it would be in is
   * provably COMPLETE, and the proof is the conversation's own history: every
   * retention pass that drops a keyed record writes
   * {@link DeliveryEvidenceCompaction} for the conversation it dropped it
   * from, durably and for good. A conversation carrying one has a hole in its
   * record, wherever the hole happens to be, and every key it cannot show is
   * `unknown`.
   *
   * A COUNT TAKEN NOW IS NOT THAT PROOF, and the difference is the whole
   * reason the note exists. Compaction trims a group to exactly the retention
   * bound, so "fewer rows than the bound" looks like "compaction never ran
   * here" — until any later operation clears its own terminal state and pushes
   * the group back under it. Re-arming an unverified operation does exactly
   * that, one retry on an unrelated message, and a delivered key would go back
   * to reading `not-executed`. No count is consulted here, at any bound, for
   * anything.
   *
   * The other half is the history that predates the note. A registry the
   * previous build left behind carries no notes because that build had none to
   * write, and its retention still ran — so the same moving count would read
   * it as complete, whether the retry that moved it happened before the
   * upgrade or after. What answers instead is
   * {@link RegistryConversation.deliveryEvidenceTracked}: a stamp put on a
   * conversation when it is CREATED, by the build that creates it, which no
   * later mutation touches. A conversation without it proves nothing and says
   * so, for good.
   *
   * Read-only by construction: it mints nothing and settles nothing, so asking
   * repeatedly is free and changes no fate.
   */
  deliveryAdmissionForKey(
    conversationId: ViewerConversationId | string,
    clientMessageId: string,
  ): DeliveryAdmissionEvidence {
    const snapshot = this.conversationDeliverySnapshot({ conversationId });
    const canonicalId = resolveConversationAlias(snapshot, conversationId as ViewerConversationId);
    const reserved = Object.values(snapshot.heldDeliveries).find((item) =>
      resolveConversationAlias(snapshot, item.conversationId) === canonicalId
      && item.clientMessageId === clientMessageId);
    if (reserved) {
      return {
        outcome: "admitted",
        operationId: reserved.command.operationId,
        deliveryId: reserved.id,
        state: reserved.state,
      };
    }
    const owner = Object.values(snapshot.deliveryOperationOwners).find((item) =>
      resolveConversationAlias(snapshot, item.conversationId) === canonicalId
      && item.clientMessageId === clientMessageId);
    if (owner) {
      return {
        outcome: "admitted",
        operationId: owner.command.operationId,
        deliveryId: owner.deliveryId,
        state: owner.terminalState ?? null,
      };
    }
    const evidenceDropped = Object.values(snapshot.deliveryEvidenceCompactions).some((record) =>
      resolveConversationAlias(snapshot, record.conversationId) === canonicalId);
    if (evidenceDropped) {
      return {
        outcome: "unknown",
        reason: "this conversation's delivery evidence has been compacted, so nothing under this key is not proof that nothing was sent",
      };
    }
    /* A history carried across the upgrade — and a conversation with no record
       at all, which cannot show a stamp either. Neither one's notes were ever
       written, so neither one's silence is an answer. */
    if (!snapshot.conversations[canonicalId]?.deliveryEvidenceTracked) {
      return {
        outcome: "unknown",
        reason: "this conversation's history is not known to be complete, so nothing under this key is not proof that nothing was sent",
      };
    }
    return { outcome: "not-executed" };
  }

  pendingDeliveries(conversationId: ViewerConversationId): HeldDelivery[] {
    const snapshot = this.conversationDeliverySnapshot({ conversationId });
    const canonicalId = resolveConversationAlias(snapshot, conversationId);
    return clone(Object.values(snapshot.heldDeliveries)
      .filter((item) => item.conversationId === canonicalId && item.state !== "delivered")
      .sort(compareDeliveryAdmission));
  }

  // Only full open pages retain an offset, with at most seven state
  // combinations per conversation. A short/empty page drops it; replacing
  // SQLite or reopening this owner resets it. No payload or terminal row is cached.
  private openDeliveryPages = new Map<string, string>();
  private openDeliveryPageSource = "";

  /** Bounded actuation input. Settled records remain keyed recovery evidence;
      they never participate in periodic discovery or a conversation drain. */
  openDeliveries(conversationId: ViewerConversationId,
    states: readonly ("held" | "assigned" | "delivery-uncertain")[] = ["held", "assigned", "delivery-uncertain"],
    options: { advance?: boolean } = {}): HeldDelivery[] {
    return this.readKeyed(file => {
      const canonical = resolveConversationAlias(file, conversationId);
      // JSON commits atomically replace their inode. That is an ordinary
      // write in this owner, so it must not restart an unchanged open queue.
      const source = this.sqliteStore ? this.sqliteStore.terminationRevision().replace(/:\d+:\d+$/, "") : "json";
      if (source !== this.openDeliveryPageSource) { this.openDeliveryPages.clear(); this.openDeliveryPageSource = source; }
      const key = JSON.stringify([canonical, [...new Set(states)].sort()]);
      const after = options.advance ? this.openDeliveryPages.get(key) ?? "" : "";
      let keys = registryOpenDeliveryKeys(file, canonical, states, after, 256);
      if (!keys.length && after) keys = registryOpenDeliveryKeys(file, canonical, states, "", 256);
      if (options.advance) {
        if (keys.length === 256) this.openDeliveryPages.set(key, keys.at(-1)!);
        else this.openDeliveryPages.delete(key);
      }
      // The writer's compareDeliveryAdmission guard authorizes the real head.
      // Rotating pages reach it even for legacy/storage-order disagreement;
      // later rows cannot dispatch while an earlier assigned admission exists.
      return keys.map(key => clone(file.heldDeliveries[key]!)).sort(compareDeliveryAdmission);
    }, { skipColdKeyInitialization: true });
  }

  /** Bounded observation for a recovery page's cancellation preflight.
      The writer repeats this decision before cancellation and claim. */
  hasDurableDeliveryOwner(delivery: HeldDelivery): boolean {
    return this.readKeyed(file => {
      const conversation = file.conversations[resolveConversationAlias(file, delivery.conversationId)];
      return Boolean(conversation && (conversation.migration || deliveryHasDurableClaimOwner(file, conversation, delivery)));
    }, { skipColdKeyInitialization: true });
  }

  /** Missing history ends evidence collection only for this failed attempt.
      Keep the original reservation, primary failure and replay fence, even
      when compaction removed the reservation while the read was outstanding. */
  closeMissingDeliveryTranscript(prior: DeliveryOperationOwner, paths: readonly string[]): boolean {
    return this.mutate(file => {
      const operationId = prior.command.operationId;
      const owner = file.deliveryOperationOwners[operationId];
      if (!owner || owner.deliveryId !== prior.deliveryId || owner.createdAt !== prior.createdAt
        || owner.requestDigest !== prior.requestDigest || owner.conversationId !== prior.conversationId
        || owner.targetGenerationId !== prior.targetGenerationId || owner.settledAt !== prior.settledAt
        || owner.terminalState !== "failed" || owner.terminalReason !== prior.terminalReason
        || owner.terminalDisposition !== prior.terminalDisposition || ownsItsSettlement(owner)
        || (owner.terminalDisposition !== "unverified" && owner.terminalDisposition !== null)
        || owner.contentDigest !== prior.contentDigest || owner.batchId !== prior.batchId
        || !paths.length || JSON.stringify(claudeDeliveryPaths(file, owner)) !== JSON.stringify(paths)) return false;
      const held = file.heldDeliveries[owner.deliveryId];
      if (held) {
        if (held.command.operationId !== operationId || held.state !== "failed"
          || terminalDeliveryFailureIsAbsorbing(held)) return false;
        held.error = MISSING_DELIVERY_TRANSCRIPT;
      }
      owner.terminalReason = MISSING_DELIVERY_TRANSCRIPT;
      owner.terminalDisposition = "unverified";
      return true;
    }, { deliveryOnly: true });
  }

  /** Startup selects only unsettled outcomes; each operation is re-read
      before its existing settlement guard runs. */
  async selectTerminalDeliveries(visit: (page: ReturnType<typeof terminalDeliveryPage>) => Promise<void>, limit: number) {
    const scan = async (source: SqliteAgentRegistryStore | RegistryFile) => {
      let after = "";
      for (;;) {
        const rows = this.terminalDeliveryCandidates(after, limit, source);
        if (!rows.length) return;
        after = rows.at(-1)!.id;
        await visit(rows);
      }
    };
    if (this.sqliteStore && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")) {
      return this.sqliteStore.withPagedReader(scan);
    }
    await scan(this.readOnlySnapshot());
  }

  terminalDeliveryCandidates(after = "", limit = 16, source?: SqliteAgentRegistryStore | RegistryFile) {
    if (source instanceof SqliteAgentRegistryStore) {
      return source.read(() => source.terminalDeliveryHeaders(after, limit), { skipColdKeyInitialization: true });
    }
    if (source) return terminalDeliveryPage(source, after, limit);
    const store = this.sqliteStore;
    return this.readKeyed(file => store && (this.sqliteMode === "read" || this.sqliteMode === "sqlite")
      ? store.terminalDeliveryHeaders(after, limit)
      : terminalDeliveryPage(file, after, limit), { skipColdKeyInitialization: true });
  }

  terminalizeHeldDelivery(id: string, reason: string): HeldDelivery {
    return this.mutate((file) => {
      const delivery = file.heldDeliveries[id];
      if (!delivery) throw new Error("held delivery is unknown");
      if (delivery.state !== "delivered") terminalizeHeldDelivery(file, delivery, reason);
      return clone(delivery);
    }, { deliveryOnly: true });
  }

  /** Cancel an orphan only if its operation, attempt and assignment still
      match the selected candidate and it still has no durable owner, all
      decided under the writer. Publication or a claim during acquisition
      preserves the accepted payload for the next drain. */
  terminalizeOrphanedHeldDelivery(expected: HeldDelivery, reason: string): HeldDelivery | null {
    return this.mutate((file) => {
      const delivery = file.heldDeliveries[expected.id];
      if (!delivery || delivery.state !== expected.state
        || (delivery.state !== "held" && delivery.state !== "assigned")
        || delivery.command.operationId !== expected.command.operationId
        || delivery.attempts !== expected.attempts || delivery.assignedAt !== expected.assignedAt
        || delivery.generationId !== expected.generationId
        || delivery.recoveryIntent === "reclaimed-host") return null;
      const conversation = file.conversations[resolveConversationAlias(file, delivery.conversationId)];
      if (!conversation || conversation.migration || deliveryHasDurableClaimOwner(file, conversation, delivery)) return null;
      terminalizeHeldDelivery(file, delivery, reason);
      return clone(delivery);
    }, { deliveryOnly: true });
  }

  /** Hygiene's stale candidate is rechecked against the current attempt and
      liveness inside the mutation that acquired the writer (C4, P22 × P13).
      A retry or a live owner that arrived during the wait keeps its send. */
  terminalizeStaleUndeliverableHeldDelivery(expected: HeldDelivery, options: AccountLivenessOptions): HeldDelivery | null {
    return this.mutate((file) => {
      const delivery = file.heldDeliveries[expected.id];
      if (!delivery || delivery.command.operationId !== expected.command.operationId
        || delivery.attempts !== expected.attempts || delivery.assignedAt !== expected.assignedAt
        || delivery.generationId !== expected.generationId
        || !(this.usesPagedInventory() ? this.reaperStaleDelivery(file, delivery, options)
          : staleUndeliverableHeldDeliveryIds(file, options).includes(expected.id))) return null;
      return this.recordDeliveryOutcomeInFile(file, delivery.id, "failed",
        "delivery-uncertain abandoned: owning migration settled with no live host or receipt (#652)",
        undefined, undefined, undefined, this.usesPagedInventory());
    }, { deliveryOnly: true, skipColdKeyInitialization: this.usesPagedInventory() });
  }

  /** Ends a reservation only while it is still `held` under the operation the
      caller saw, decided inside the write transaction: a withdrawal that waited
      for the writer can find the row already claimed by an attempt, and then
      it leaves the row as it is (docs/design/delivery-progress-and-drain.md,
      C2). A seat handoff may also withdraw an exact assignment that has never been claimed. */
  withdrawHeldDelivery(id: string, operationId: string | null, reason: string, includeUnclaimedAssignment = false): "withdrawn" | "too-late" | "unknown" {
    return this.mutate((file) => {
      const delivery = file.heldDeliveries[id];
      if (!delivery) return "unknown";
      if (delivery.state === "delivered") return "too-late";
      const unclaimed = includeUnclaimedAssignment && operationId !== null && delivery.state === "assigned" && delivery.attempts === 0;
      if ((!unclaimed && delivery.state !== "held") || (operationId !== null && delivery.command.operationId !== operationId)) return "unknown";
      terminalizeHeldDelivery(file, delivery, reason);
      return "withdrawn";
    }, { deliveryOnly: true });
  }

  /** Expires pending work whose target has two terminal proofs: a durable
      supersedence edge and a registry process identity that is gone. Settlement
      keeps the delivery operation queryable and removes it from startup's
      pending-work set. */
  drainDeadSupersededHeldDeliveries(): string[] {
    const candidates = this.deadSupersededHeldDeliveryCandidates();
    if (candidates.length === 0) return [];
    return this.drainDeadSupersededHeldDeliveryCandidates(candidates);
  }

  /** The read half of {@link drainDeadSupersededHeldDeliveries}: the
      reservations its mutation would end, so the mutation alone can wait for
      the lock off the loop (docs/design/delivery-progress-and-drain.md, C0). */
  deadSupersededHeldDeliveryCandidates(): string[] {
    return this.readKeyed(snapshot => registryRowsMatching(snapshot, "heldDeliveries", "state", "held")
      .filter((delivery) => heldDeliveryTargetsDeadSupersededSession(snapshot, delivery, this.ownerAlive))
      .map((delivery) => delivery.id), { skipColdKeyInitialization: true });
  }

  /** The mutation half: each candidate is checked again inside the transaction. */
  drainDeadSupersededHeldDeliveryCandidates(candidates: readonly string[]): string[] {
    return this.mutate((file) => candidates.flatMap((id) => {
      const delivery = file.heldDeliveries[id];
      if (!delivery || !heldDeliveryTargetsDeadSupersededSession(file, delivery, this.ownerAlive)) return [];
      terminalizeHeldDelivery(file, delivery, DEAD_SUPERSEDED_DELIVERY_REASON);
      compactDeliveryReservations(file, delivery.conversationId, this.now());
      return [id];
    }));
  }

  /** Atomically fences rollback ownership against the current reservation and
      migration row. A concurrent exact resend updates `assignedAt` before this
      mutation and therefore cannot be cancelled from an older snapshot. */
  terminalizeRolledBackMigrationDelivery(id: string, intentId: string, reason: string): HeldDelivery | null {
    return this.mutate((file) => {
      const delivery = file.heldDeliveries[id];
      if (delivery) settleStoppedMigrationOf(file, delivery.conversationId);
      return terminalizeRolledBackMigrationDelivery(file, id, intentId, reason);
    });
  }

  compactDeliveryReservations(): number {
    const sqlite = this.sqliteMode === "read" || this.sqliteMode === "sqlite" ? this.sqliteStore : null;
    const nowMs = this.now();
    const currentChangeId = sqlite?.deliveryCompactionChangeId() ?? null;
    const expiryDue = this.nextDeliveryCompactionAt !== null && nowMs >= this.nextDeliveryCompactionAt;
    if (sqlite && this.lastDeliveryCompactionChangeId === currentChangeId && !expiryDue) return 0;

    let observedChangeId = currentChangeId;
    const result = this.mutate((file) => {
      const changes = sqlite?.deliveryCompactionChangesSince(this.lastDeliveryCompactionChangeId);
      if (changes) observedChangeId = changes.changeId;
      return compactDeliveryReservations(file, undefined, nowMs, changes, expiryDue, this.nextDeliveryCompactionAt);
    });
    if (sqlite) this.lastDeliveryCompactionChangeId = observedChangeId;
    this.nextDeliveryCompactionAt = result.nextExpiryAt;
    return result.removed;
  }

  queueSuccessorCleanup(conversationId: ViewerConversationId, receipt: ProviderReceipt): void {
    this.mutate((file) => {
      const existing = file.pendingSuccessorCleanups[receipt.operationId];
      file.pendingSuccessorCleanups[receipt.operationId] = existing ?? {
        conversationId: resolveConversationAlias(file, conversationId), receipt, createdAt: now(), lastError: null,
      };
    });
  }

  recordSuccessorCleanupFailure(operationId: string, error: string): void {
    this.mutate((file) => {
      const pending = file.pendingSuccessorCleanups[operationId];
      if (pending) pending.lastError = error.slice(0, 240);
    });
  }

  completeSuccessorCleanup(operationId: string, retired?: { conversationId: ViewerConversationId; grant: string }): void {
    this.mutate(file => {
      if (retired) {
        const migration = file.conversations[retired.conversationId]?.migration;
        if (migration?.operationId === operationId && (migration.phase === "rolled-back" || migration.phase === "failed-recoverable"))
          migration.retiredWorkerGrant = retired.grant;
      }
      delete file.pendingSuccessorCleanups[operationId];
    });
  }

  beginDeliveryAttempt(id: string, generationId: string,
    orphanGuard?: { expected: HeldDelivery; reason: string },
    admitted?: ReadonlySet<string>): HeldDelivery | null {
    return this.mutate((file) => {
      const claimed = file.heldDeliveries[id];
      if (claimed) settleStoppedMigrationOf(file, claimed.conversationId);
      const delivery = file.heldDeliveries[id];
      if (!delivery || delivery.state !== "assigned" || delivery.generationId !== generationId) return null;
      if (delivery.attempts >= DELIVERY_ATTEMPT_LIMIT) {
        this.recordDeliveryOutcomeInFile(file, id, "failed", "delivery attempt limit reached; verify the recipient before retrying", "unverified");
        return null;
      }
      const conversation = file.conversations[resolveConversationAlias(file, delivery.conversationId)];
      // Recovery authorizes exactly the selected candidate under the same
      // writer as its claim. A replacement admission or newly started migration
      // belongs to a later drain; neither inherits this candidate's authority.
      if (orphanGuard) {
        const expected = orphanGuard.expected;
        if (!conversation || conversation.migration
          || delivery.command.operationId !== expected.command.operationId
          || delivery.attempts !== expected.attempts || delivery.assignedAt !== expected.assignedAt
          || delivery.generationId !== expected.generationId) return null;
        if (delivery.recoveryIntent !== "reclaimed-host" && !deliveryHasDurableClaimOwner(file, conversation, delivery)) {
          terminalizeHeldDelivery(file, delivery, orphanGuard.reason);
          return null;
        }
      }
      const paths = new Set([conversation?.generations.at(-1)?.path].filter((pathname): pathname is string => Boolean(pathname)));
      const signature = conversation ? migrationReadinessSignature(file, conversation.engine, paths) : "";
      const migrationBlocksDelivery = conversation?.migration
        && ["waiting-turn", "requested", "preparing", "successor-starting", "verifying"].includes(conversation.migration.phase);
      if (migrationBlocksDelivery || conversation?.generations.at(-1)?.id !== generationId) return null;
      /* #1709: never ahead of an earlier admission still waiting for this generation, so a send made after a
         switch commits cannot overtake what the switch carried. Every actuator claims here, and its claim and
         journal admission run inside `withConversationActuation`, so an earlier claim is admitted first. */
      const canonicalId = resolveConversationAlias(file, delivery.conversationId);
      const identities = conversationIdentities(file, canonicalId);
      if (registryHasDeliveryPredecessor(file, identities, delivery)) return null;
      // A restart can lose the actuation section between a released claim
      // and its journal admission. Recovery may spend a pass resuming the
      // host. Keep the claim in order until the journal or settlement speaks.
      const orderedRecovery = conversation.migration?.phase === "rolled-back" || delivery.recoveryIntent === "reclaimed-host";
      if (orderedRecovery || admitted) {
        for (const identity of identities) {
          for (const key of registryOpenDeliveryKeys(file, identity, ["delivery-uncertain"], "", 100)) {
            const earlier = file.heldDeliveries[key]!;
            if ((orderedRecovery || earlier.recoveryIntent === "reclaimed-host")
              && earlier.generationId === generationId && compareDeliveryAdmission(earlier, delivery) < 0
              && !admitted?.has(earlier.command.operationId)) return null;
          }
        }
      }
      delivery.state = "delivery-uncertain";
      delivery.attempts += 1;
      /* Keep the last proved pre-dispatch cause across another read attempt;
         a command outcome below replaces it if dispatch actually proceeds. */
      delivery.error ??= "delivery started; recovery requires an explicit outcome";
      syncDeliveryOperationOwnerState(file, delivery);
      if (conversation) advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
      return clone(delivery);
    }, { deliveryOnly: true });
  }

  /** {@link beginDeliveryAttempt} with the write lock waited for off the event
      loop and kept for the claim, correlated with the operation it claims.
      `acquired: false` when the lock stayed held past its deadline: nothing
      was claimed and the reservation is as it was. */
  async beginDeliveryAttemptOffLoop(
    operationId: string,
    id: string,
    generationId: string,
  ): Promise<{ acquired: true; value: HeldDelivery | null } | { acquired: false }> {
    return this.whenWriterHeld({ label: "delivery.claim", operationId }, () => this.beginDeliveryAttempt(id, generationId));
  }

  recordDeliveryArtifacts(id: string, artifactPaths: string[]): HeldDelivery {
    return this.mutate((file) => {
      const delivery = file.heldDeliveries[id];
      if (!delivery) throw new Error("held delivery is unknown");
      if (delivery.state !== "delivery-uncertain") throw new Error("delivery attempt has not started");
      delivery.artifactPaths = [...new Set(artifactPaths)];
      return clone(delivery);
    });
  }

  restoreSnapshot(expectedCurrent: RegistryFile, replacement: RegistryFile): void {
    withAccountMutationLock(() => this.mutate((file) => {
      Object.assign(file, restoreOwnedChanges(file, expectedCurrent, replacement) as RegistryFile);
    }));
  }

  /**
   * Gives a retry attempt its own durable settlement record (#1131).
   *
   * A retry mints a NEW operation with a new id, and that new id is what the
   * caller is handed back. Everything durable stayed keyed to the presentation
   * operation the attempt replaces, so the id in the caller's hand named
   * nothing: a query during a runtime outage found no record to answer from,
   * and no settlement deadline could ever end it. The caller was holding an
   * operation id that nothing would ever settle.
   *
   * The row this writes fixes that without disturbing the reservation. It
   * points at the same reservation — same conversation, same request, same
   * content — and carries its own acceptance time, so the attempt is measured
   * from when IT was admitted rather than from the send it replaces. It starts
   * non-terminal on purpose: a retry is deliberately eligible for one fresh
   * execution, and the delivery queue's fence reads exactly this record, so
   * settling it up front would fence the attempt before it ran.
   *
   * Returns false when nothing durable is known about the attempt being
   * replaced. There is nothing to relate the retry to in that case, and
   * inventing a reservation for it would be worse than admitting it.
   */
  recordDeliveryRetryAttempt(previousOperationId: string, retryOperationId: string): boolean {
    return this.recordDirectAdmission({ operationId: retryOperationId, retryOf: previousOperationId }) !== null;
  }

  /**
   * Writes the owner row of a message admitted straight into the runtime
   * journal, before the command that admits it leaves the process
   * (docs/design/delivery-progress-and-drain.md, A2): a retry attempt, and the
   * composer's Queue-for-Codex hand-off. The row is the send's owner, its
   * settlement subject and its deadline, so a lost reply leaves something the
   * settlement can end and the progress record can be restored from.
   *
   * - `retryOf`: the row copies its identity from the retried operation's row
   *   or reservation. When nothing durable names it (a continuation older code
   *   admitted into the journal only), the caller's `identity` is adopted.
   *   With neither, nothing is written and the answer is null: the caller does
   *   not send.
   * - `handOff`: a fresh direct admission, keyed by its conversation and
   *   client message id. Its operation id is minted on the first admission and
   *   the same for every replay of the key; a different payload under the key
   *   is a conflict.
   *
   * Idempotent: an existing row for the operation is returned as it is.
   */
  recordDirectAdmission(
    admission:
      | { operationId: string; retryOf: string; identity?: DirectAdmissionIdentity; reopenLost?: boolean }
      | { handOff: DirectAdmissionIdentity; adoptOperationId?: string },
  ): DeliveryOperationOwner | null {
    if ("retryOf" in admission && (!admission.operationId || admission.operationId === admission.retryOf)) return null;
    return this.mutate((file) => {
      const ownerFor = (identity: DirectAdmissionIdentity, operationId: string) => {
        const conversationId = resolveConversationAlias(file, identity.conversationId);
        const conversation = file.conversations[conversationId];
        const command = canonicalHeldDeliveryCommand({ ...identity.command, operationId }, operationId);
        return {
          conversationId: identity.conversationId,
          runtimeConversationId: identity.conversationId,
          clientMessageId: identity.clientMessageId,
          deliveryId: operationId,
          command,
          requestDigest: heldDeliveryRequestDigest(conversationId, identity.text, command),
          contentDigest: identity.contentDigest,
          targetGenerationId: conversation?.generations.at(-1)?.id ?? null,
          evidenceText: identity.evidenceText,
          evidenceImageCount: identity.evidenceImageCount,
          createdAt: now(),
          admissionSeq: conversation ? nextAdmissionSeq(file, conversationId as ViewerConversationId) : undefined,
          retryOfOperationId: null,
          terminalState: null,
          terminalDisposition: null,
          terminalReason: null,
          settledAt: null,
        } satisfies DeliveryOperationOwner;
      };
      if ("handOff" in admission) {
        const identity = admission.handOff;
        const canonicalId = resolveConversationAlias(file, identity.conversationId);
        /* The key's rows, the open one first, then the newest. */
        /* An operation id the request supplied may already name another
           admission: another key, conversation or payload. That owner belongs
           to another request, so this one is refused and the owner is left
           untouched. */
        const sameHandOff = (owner: DeliveryOperationOwner) =>
          resolveConversationAlias(file, owner.conversationId) === canonicalId
          && owner.clientMessageId === identity.clientMessageId
          && owner.requestDigest === heldDeliveryRequestDigest(canonicalId, identity.text, canonicalHeldDeliveryCommand(identity.command, owner.deliveryId));
        const keyed = identity.clientMessageId
          ? conversationRows(file, "deliveryOperationOwners", canonicalId)
            .filter((owner) => owner.directAdmission === "native-queue-add" && owner.clientMessageId === identity.clientMessageId)
            .sort((left, right) => Number(left.terminalState !== null) - Number(right.terminalState !== null)
              || right.createdAt.localeCompare(left.createdAt))
          : [];
        if (admission.adoptOperationId) {
          /* The journal holds this key under an operation older code admitted.
             This request's own row names nothing the journal admitted, so it
             ends lost, and the journal's operation gets the row, in one
             transaction. */
          const adopted = admission.adoptOperationId;
          const settledAt = now();
          for (const owner of keyed) {
            if (owner.command.operationId === adopted || owner.terminalState !== null) continue;
            owner.terminalState = "failed";
            owner.terminalDisposition = "lost";
            owner.terminalReason = "the runtime journal holds this key under an earlier operation";
            owner.settledAt = settledAt;
          }
          const existingAdopted = file.deliveryOperationOwners[adopted];
          if (existingAdopted) {
            if (!sameHandOff(existingAdopted)) throw new DeliveryReservationConflictError();
            return clone(existingAdopted);
          }
          const owner: DeliveryOperationOwner = { ...ownerFor(identity, adopted), directAdmission: "native-queue-add" };
          file.deliveryOperationOwners[adopted] = owner;
          return clone(owner);
        }
        /* A row that ended `lost` names an admission the journal refused or
           never held: the key is free again, as a failed reservation's is. */
        const existing = keyed.find((owner) => owner.terminalState === null || owner.terminalDisposition !== "lost");
        if (existing) {
          const digest = heldDeliveryRequestDigest(canonicalId, identity.text, canonicalHeldDeliveryCommand(identity.command, existing.deliveryId));
          if (existing.requestDigest !== digest) throw new DeliveryReservationConflictError();
          return clone(existing);
        }
        const operationId = identity.command.operationId || crypto.randomUUID();
        const taken = file.deliveryOperationOwners[operationId];
        if (taken) {
          if (!sameHandOff(taken)) throw new DeliveryReservationConflictError();
          return clone(taken);
        }
        if (Object.values(file.heldDeliveries).some((delivery) => delivery.command.operationId === operationId)) {
          throw new DeliveryReservationConflictError();
        }
        const owner: DeliveryOperationOwner = { ...ownerFor(identity, operationId), directAdmission: "native-queue-add" };
        file.deliveryOperationOwners[operationId] = owner;
        return clone(owner);
      }
      const { operationId: retryOperationId, retryOf: previousOperationId, identity } = admission;
      const recorded = file.deliveryOperationOwners[retryOperationId];
      const previous = file.deliveryOperationOwners[previousOperationId];
      const delivery = previous
        ? file.heldDeliveries[previous.deliveryId]
        : Object.values(file.heldDeliveries).find((candidate) => candidate.command.operationId === previousOperationId);
      if (recorded) {
        /* The id a retry mints can already name another request's row: a
           Queue-for-Codex hand-off that supplied it, or another send's attempt.
           Only an attempt of the same send is this retry's to return or
           reopen; any other row is refused here, before the caller records a
           wait or sends a command under it, and is left as it was. */
        const sourceDeliveryId = previous?.deliveryId ?? delivery?.id ?? null;
        const sameSend = recorded.retryOfOperationId !== null
          && !recorded.directAdmission
          && (recorded.retryOfOperationId === previousOperationId
            || (sourceDeliveryId !== null && recorded.deliveryId === sourceDeliveryId));
        if (!sameSend) throw new DeliveryReservationConflictError(RETRY_ATTEMPT_ID_OWNED_ELSEWHERE);
        /* An attempt the journal refused outright ended `lost`: nothing ran
           under its id. A new explicit retry, which mints the same id, reopens
           it rather than sending under a row that fences it. */
        if (admission.reopenLost && recorded.terminalState === "failed" && recorded.terminalDisposition === "lost") {
          recorded.terminalState = null;
          recorded.terminalDisposition = null;
          recorded.terminalReason = null;
          delete recorded.primaryFailure;
          recorded.settledAt = null;
          recorded.createdAt = now();
          recorded.admissionSeq = nextAdmissionSeq(file, resolveConversationAlias(file, recorded.conversationId));
        }
        return clone(recorded);
      }
      const source = previous ?? (delivery
        ? {
          conversationId: delivery.conversationId,
          runtimeConversationId: delivery.runtimeConversationId,
          clientMessageId: delivery.clientMessageId,
          deliveryId: delivery.id,
          command: delivery.command,
          requestDigest: delivery.requestDigest ?? "",
          contentDigest: delivery.contentDigest,
          targetGenerationId: delivery.generationId,
          evidenceText: delivery.text,
          evidenceImageCount: delivery.runtimeImages.length,
        }
        : null);
      if (!source?.requestDigest) {
        /* Nothing durable names the retried operation. A caller that holds
           its whole identity (startup's continuation) has it adopted, so the
           retry has an owner, a deadline and a record before its command. */
        if (!identity) return null;
        const adopted: DeliveryOperationOwner = { ...ownerFor(identity, retryOperationId), retryOfOperationId: previousOperationId };
        file.deliveryOperationOwners[retryOperationId] = adopted;
        return clone(adopted);
      }
      const conversation = file.conversations[resolveConversationAlias(file, source.conversationId)];
      const owner: DeliveryOperationOwner = {
        conversationId: source.conversationId,
        runtimeConversationId: source.runtimeConversationId,
        clientMessageId: source.clientMessageId,
        deliveryId: source.deliveryId,
        command: { ...source.command, operationId: retryOperationId },
        requestDigest: source.requestDigest,
        contentDigest: source.contentDigest,
        /* A retry is a new actuation. The old owner names the generation its
           predecessor reached, while structured delivery dispatch follows the
           conversation's currently committed generation after recovery. */
        targetGenerationId: conversation?.generations.at(-1)?.id ?? null,
        evidenceText: source.evidenceText ?? delivery?.text ?? null,
        ...(previous?.retiredAgentWords !== undefined ? { retiredAgentWords: previous.retiredAgentWords } : {}),
        evidenceImageCount: source.evidenceImageCount ?? delivery?.runtimeImages.length ?? 0,
        createdAt: now(),
        admissionSeq: nextAdmissionSeq(file, resolveConversationAlias(file, source.conversationId)),
        retryOfOperationId: previousOperationId,
        terminalState: null,
        terminalDisposition: null,
        terminalReason: null,
        settledAt: null,
      };
      file.deliveryOperationOwners[retryOperationId] = owner;
      return clone(owner);
    });
  }

  /** Bind a retry owner to the host generation selected by the delivery queue,
      immediately before it hands the operation to that host. */
  bindDeliveryOperationGeneration(operationId: string, generationId: string): boolean {
    if (!operationId || !generationId) return false;
    const owner = this.readOnlySnapshot().deliveryOperationOwners[operationId];
    if (!owner?.retryOfOperationId && !owner?.batchId) return true;
    return this.writeDeliveryOperationGeneration(operationId, generationId);
  }

  /** {@link bindDeliveryOperationGeneration} with the write lock waited for off
      the event loop. Null when the lock stayed held and nothing was written. */
  async bindDeliveryOperationGenerationOffLoop(operationId: string, generationId: string): Promise<boolean | null> {
    if (!operationId || !generationId) return false;
    const owner = this.readOnlySnapshot().deliveryOperationOwners[operationId];
    if (!owner?.retryOfOperationId && !owner?.batchId) return true;
    const write = await this.whenWriterHeld({ label: "delivery.bind-generation", operationId },
      () => this.writeDeliveryOperationGeneration(operationId, generationId));
    return write.acquired ? write.value : null;
  }

  /** Atomically binds every member and its generation through the off-loop writer.
      Missing, terminal or cross-conversation members refuse the entire write. */
  async bindDeliveryBatchOffLoop(batchId: string, operationIds: readonly string[], generationId: string): Promise<boolean | null> {
    if (!/^inbox_[a-f0-9]{32}$/.test(batchId) || operationIds.length < 2 || operationIds.length > 1000
      || new Set(operationIds).size !== operationIds.length || !generationId) return false;
    const write = await this.whenWriterHeld({ label: "delivery.inbox-batch", operationId: operationIds[0]! }, () => this.mutate(file => {
      const owners = operationIds.map(id => file.deliveryOperationOwners[id]);
      const conversation = owners[0] && file.conversations[owners[0].conversationId];
      if (!conversation || conversation.engine !== "claude" || !conversation.generations.some(g => g.id === generationId)
        || owners.some(owner => !owner || owner.conversationId !== conversation.id || owner.terminalState !== null
          || owner.command.kind !== "send")) return false;
      for (const owner of owners) { owner!.batchId = batchId; owner!.targetGenerationId = generationId; }
      return true;
    }));
    return write.acquired ? write.value : null;
  }

  private writeDeliveryOperationGeneration(operationId: string, generationId: string): boolean {
    return this.mutate((file) => {
      const owner = file.deliveryOperationOwners[operationId];
      if (!owner?.retryOfOperationId && !owner?.batchId) return false;
      delete owner.batchId;
      owner.targetGenerationId = generationId;
      return true;
    });
  }

  /**
   * Settles one retry attempt's own row.
   *
   * Only an attempt row — one that records what it is a retry OF — settles this
   * way. The reservation belongs to the presentation operation and is already
   * terminal from the attempt this one replaced, so writing the attempt's
   * verdict onto it would say nothing new and could overwrite what the earlier
   * attempt proved.
   */
  settleDeliveryRetryAttempt(
    operationId: string,
    state: Extract<HeldDelivery["state"], "delivered" | "failed">,
    error: string | null = null,
    disposition?: DeliveryTerminalDisposition,
    route?: DeliveryRoute | null,
    primaryFailure?: RuntimeDeliveryFailure,
  ): DeliveryOperationOwner | null {
    return this.mutate((file) => {
      const owner = file.deliveryOperationOwners[operationId];
      if (!owner || !ownsItsSettlement(owner)) return owner ? clone(owner) : null;
      if (owner.terminalState !== null
        && !(state === "delivered" && disposition === "delivered"
          && owner.terminalState === "failed" && owner.terminalDisposition === "unverified"
          && owner.terminalReason !== OPERATOR_DISCARDED_DELIVERY_REASON
          && !owner.terminalReason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX))) return clone(owner);
      owner.terminalState = state;
      owner.terminalDisposition = state === "delivered" ? "delivered" : disposition ?? null;
      owner.terminalReason = error?.slice(0, DELIVERY_REASON_LIMIT) ?? null;
      owner.primaryFailure = state === "failed" ? normalizeRuntimeDeliveryFailure(primaryFailure) : undefined;
      owner.settledAt = now();
      recordIncomingDeliveryOwner(file, owner);
      if (state === "delivered") recordDeliveryRoute(owner, route);
      return clone(owner);
    });
  }

  /** {@link settleDeliveryRetryAttempt} for every row that settles itself,
      a direct admission included (A2). */
  settleDirectAdmission(...attempt: Parameters<AgentRegistry["settleDeliveryRetryAttempt"]>): DeliveryOperationOwner | null {
    return this.settleDeliveryRetryAttempt(...attempt);
  }

  /** {@link settleDeliveryRetryAttempt} with the write lock waited for off the
      event loop. False when the lock stayed held and nothing was written. */
  async settleDeliveryRetryAttemptOffLoop(
    ...attempt: Parameters<AgentRegistry["settleDeliveryRetryAttempt"]>
  ): Promise<boolean> {
    const write = await this.whenWriterHeld({ label: "delivery.settle-retry", operationId: attempt[0] },
      () => this.settleDeliveryRetryAttempt(...attempt));
    return write.acquired;
  }

  /** {@link recordDeliveryOutcome} with the write lock waited for off the event
      loop, correlated with the operation the reservation belongs to. False
      when the lock stayed held and nothing was written. */
  async recordDeliveryOutcomeOffLoop(
    operationId: string,
    ...outcome: Parameters<AgentRegistry["recordDeliveryOutcome"]>
  ): Promise<boolean> {
    const write = await this.whenWriterHeld({ label: "delivery.settle", operationId },
      () => this.recordDeliveryOutcome(...outcome));
    return write.acquired;
  }

  recordDeliveryOutcome(
    id: string,
    state: Extract<HeldDelivery["state"], "delivered" | "failed" | "delivery-uncertain">,
    error: string | null = null,
    /** What the settling caller PROVED. Omitted where it proved nothing, which
        the receipt reads as an unverified fate rather than a safe resend. */
    disposition?: DeliveryTerminalDisposition,
    /** How a delivered send reached the engine, when the journal recorded it. */
    route?: DeliveryRoute | null,
    primaryFailure?: RuntimeDeliveryFailure,
  ): HeldDelivery {
    return this.mutate((file) => this.recordDeliveryOutcomeInFile(file, id, state, error, disposition, route, primaryFailure), { deliveryOnly: true });
  }

  /** Shared settlement body so guarded hygiene retains every existing
      uncertainty, payload, owner and compaction rule. */
  private recordDeliveryOutcomeInFile(
    file: RegistryFile,
    id: string,
    state: Extract<HeldDelivery["state"], "delivered" | "failed" | "delivery-uncertain">,
    error: string | null,
    disposition?: DeliveryTerminalDisposition,
    route?: DeliveryRoute | null,
    primaryFailure?: RuntimeDeliveryFailure,
    boundedHygiene = false,
  ): HeldDelivery {
    const delivery = file.heldDeliveries[id];
    if (!delivery) throw new Error("held delivery is unknown");
    if (delivery.state === "delivered" || terminalDeliveryFailureIsAbsorbing(delivery)) {
      return clone(delivery);
    }
    const conversation = file.conversations[boundedHygiene
      ? this.sqliteStore!.inventoryCanonicalId(delivery.conversationId) : resolveConversationAlias(file, delivery.conversationId)];
    const paths = new Set([conversation?.generations.at(-1)?.path].filter((pathname): pathname is string => Boolean(pathname)));
    const signature = conversation && !boundedHygiene ? migrationReadinessSignature(file, conversation.engine, paths) : "";
    delivery.state = state;
    delivery.deliveredAt = state === "delivered" ? now() : null;
    delivery.error = error?.slice(0, DELIVERY_REASON_LIMIT) ?? null;
    delivery.primaryFailure = state === "failed" ? normalizeRuntimeDeliveryFailure(primaryFailure) : undefined;
    if (state === "delivered") delivery.text = "";
    if (state === "failed") failInitialSpawnReceiptForDelivery(file, delivery);
    if (conversation) {
      if (!boundedHygiene) advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
      else if (conversation.engine === "codex" || conversation.engine === "claude") {
        file.conversationRevision[conversation.engine] += 1;
        file.engineRouting[conversation.engine].revision += 1;
      }
    }
    syncDeliveryOperationOwnerState(file, delivery, disposition, true);
    if (state === "delivered") recordDeliveryRoute(deliveryOwner(file, delivery), route);
    const settled = clone(delivery);
    if (!boundedHygiene && (state === "delivered" || state === "failed")) compactDeliveryReservations(file, delivery.conversationId, this.now());
    return settled;
  }

  recordDeliveryOutcomeForOperation(
    conversationId: ViewerConversationId,
    operationId: string,
    state: Extract<HeldDelivery["state"], "delivered" | "failed">,
    error: string | null = null,
    disposition?: DeliveryTerminalDisposition,
    route?: DeliveryRoute | null,
    primaryFailure?: RuntimeDeliveryFailure,
  ): HeldDelivery | null {
    return this.recordDeliveryOutcomesForOperations([{
      conversationId,
      operationId,
      state,
      error,
      ...(disposition ? { disposition } : {}),
      ...(route ? { route } : {}),
      ...(primaryFailure ? { primaryFailure } : {}),
    }])[0] ?? null;
  }

  /** {@link recordDeliveryOutcomeForOperation} with the write lock waited for
      off the event loop. False when the lock stayed held and nothing was
      written: the outcome is still owed to the record. */
  async recordDeliveryOutcomeForOperationOffLoop(
    ...outcome: Parameters<AgentRegistry["recordDeliveryOutcomeForOperation"]>
  ): Promise<boolean> {
    const write = await this.whenWriterHeld({ label: "delivery.outcome", operationId: outcome[1] },
      () => this.recordDeliveryOutcomeForOperation(...outcome));
    return write.acquired;
  }

  /** Settles a startup reconciliation page in one storage transaction. A
      production registry can retain hundreds of terminal reservations; one
      whole-file JSON/SQLite parity pass per reservation starves the Viewer. */
  recordDeliveryOutcomesForOperations(
    outcomes: readonly {
      conversationId: ViewerConversationId;
      operationId: string;
      state: Extract<HeldDelivery["state"], "delivered" | "failed">;
      error?: string | null;
      disposition?: DeliveryTerminalDisposition;
      route?: DeliveryRoute | null;
      primaryFailure?: RuntimeDeliveryFailure;
    }[],
    accepts?: (file: RegistryFile, id: ViewerConversationId, operationId: string, delivery: HeldDelivery | undefined) => boolean,
    current?: () => boolean,
  ): (HeldDelivery | null)[] {
    return this.mutate((file) => {
      const keyFor = (candidateConversationId: ViewerConversationId, candidateOperationId: string) =>
        `${resolveConversationAlias(file, candidateConversationId)}\u0000${candidateOperationId}`;
      const deliveries = new Map<string, HeldDelivery>();
      const operations = [...new Set(outcomes.map(outcome => outcome.operationId))];
      const candidates = registryHasLookupIndex(file)
        ? operations.flatMap(id => deliveriesForOperation(file, id))
        : outcomes.length ? Object.values(file.heldDeliveries) : [];
      for (const delivery of candidates) {
        const key = keyFor(delivery.conversationId, delivery.command.operationId);
        if (!deliveries.has(key)) deliveries.set(key, delivery);
      }
      if (current && !current()) return outcomes.map(() => null);
      const settled = outcomes.map((outcome) => {
        const canonicalId = resolveConversationAlias(file, outcome.conversationId);
        const delivery = deliveries.get(keyFor(canonicalId, outcome.operationId));
        if (accepts && !accepts(file, canonicalId, outcome.operationId, delivery)) return null;
        const discarded = outcome.state === "failed" && outcome.error === OPERATOR_DISCARDED_DELIVERY_REASON;
        if (!delivery) {
          const owner = file.deliveryOperationOwners[outcome.operationId];
          if (discarded && owner && resolveConversationAlias(file, owner.conversationId) === canonicalId
            && owner.terminalState === "failed"
            && discardableDeliveryFailure(owner.terminalReason, owner.terminalDisposition)) {
            owner.terminalReason = OPERATOR_DISCARDED_DELIVERY_REASON;
            owner.terminalDisposition = "unverified";
            owner.evidenceText = "";
          }
          if (owner && resolveConversationAlias(file, owner.conversationId) === canonicalId
            && owner.terminalReason !== MISSING_DELIVERY_TRANSCRIPT
            && outcome.state === "delivered" && outcome.disposition === "delivered"
            && owner.terminalState === "failed" && (owner.terminalDisposition === "unverified" || accepts && owner.terminalDisposition === null)
            && owner.terminalReason !== OPERATOR_DISCARDED_DELIVERY_REASON
            && !owner.terminalReason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)) {
            owner.terminalState = "delivered";
            owner.terminalDisposition = "delivered";
            owner.terminalReason = null;
            delete owner.primaryFailure;
            owner.settledAt = now();
            recordIncomingDeliveryOwner(file, owner);
            recordDeliveryRoute(owner, outcome.route);
          }
          if (owner && resolveConversationAlias(file, owner.conversationId) === canonicalId
            && owner.terminalReason !== MISSING_DELIVERY_TRANSCRIPT
            && outcome.state === "failed" && outcome.disposition === "lost" && outcome.error === DELIVERY_NEVER_HANDED_OVER
            && owner.terminalState === "failed" && owner.terminalDisposition === "unverified"
            && owner.terminalReason !== OPERATOR_DISCARDED_DELIVERY_REASON) {
            owner.terminalDisposition = "lost";
            owner.terminalReason = outcome.error;
            recordIncomingDeliveryOwner(file, owner);
          }
          return null;
        }
        if (delivery.state === "delivered") return clone(delivery);
        /* An outage ended this send as unverified before its journal could be
           asked. The journal has since proved it was never handed over, so the
           record says so and the alarm stops counting it. */
        if (delivery.state === "failed" && outcome.state === "failed" && outcome.disposition === "lost"
          && outcome.error === DELIVERY_NEVER_HANDED_OVER && !terminalDeliveryFailureIsAbsorbing(delivery)
          && file.deliveryOperationOwners[outcome.operationId]?.terminalDisposition !== "lost") {
          delivery.error = outcome.error;
          delivery.primaryFailure = undefined;
          syncDeliveryOperationOwnerState(file, delivery, "lost", true);
          return clone(delivery);
        }
        const retryRecovered = delivery.state === "failed"
          && outcome.state === "delivered"
          && !terminalDeliveryFailureIsAbsorbing(delivery);
        const discardRecovered = discarded && (delivery.state === "held" || delivery.state === "assigned"
          || (delivery.state === "failed" && discardableDeliveryFailure(delivery.error,
            file.deliveryOperationOwners[outcome.operationId]?.terminalDisposition ?? null)));
        if (delivery.state !== "delivery-uncertain" && !retryRecovered && !discardRecovered) return null;
        const conversation = file.conversations[canonicalId];
        const paths = new Set([conversation?.generations.at(-1)?.path].filter((pathname): pathname is string => Boolean(pathname)));
        const signature = conversation ? migrationReadinessSignature(file, conversation.engine, paths) : "";
        delivery.state = outcome.state;
        delivery.deliveredAt = outcome.state === "delivered" ? now() : null;
        delivery.error = outcome.error?.slice(0, DELIVERY_REASON_LIMIT) ?? null;
        delivery.primaryFailure = outcome.state === "failed" ? normalizeRuntimeDeliveryFailure(outcome.primaryFailure) : undefined;
        if (discarded) {
          delivery.text = "";
          delivery.generationId = null;
          delivery.assignedAt = null;
        }
        if (outcome.state === "delivered") delivery.text = "";
        if (outcome.state === "failed") failInitialSpawnReceiptForDelivery(file, delivery);
        if (conversation) advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
        syncDeliveryOperationOwnerState(file, delivery, outcome.disposition, true);
        if (discarded) {
          const owner = file.deliveryOperationOwners[outcome.operationId];
          if (owner) owner.evidenceText = "";
        }
        if (outcome.state === "delivered") recordDeliveryRoute(deliveryOwner(file, delivery), outcome.route);
        return clone(delivery);
      });
      // The regular compactor follows both journal changes. Running the
      // recipient-wide sweep here rereads the same history for every page.
      return settled;
    }, { deliveryOnly: !!accepts });
  }

  discardDelivery(id: string): void {
    this.mutate((file) => {
      const delivery = file.heldDeliveries[id];
      const conversation = delivery ? file.conversations[resolveConversationAlias(file, delivery.conversationId)] : undefined;
      const paths = new Set([conversation?.generations.at(-1)?.path].filter((pathname): pathname is string => Boolean(pathname)));
      const signature = conversation ? migrationReadinessSignature(file, conversation.engine, paths) : "";
      if (delivery) {
        const operationOwner = file.deliveryOperationOwners[delivery.command.operationId];
        if (delivery.attempts === 0 && operationOwner?.deliveryId === delivery.id) {
          delete file.deliveryOperationOwners[delivery.command.operationId];
        }
      }
      delete file.heldDeliveries[id];
      if (conversation) advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
    });
  }

  requeueHeldDelivery(id: string): HeldDelivery {
    return this.placeDeliveryForRetry(id, false);
  }

  retryUncertainDelivery(id: string): HeldDelivery {
    return this.placeDeliveryForRetry(id, true);
  }

  /** Re-arms the reservation owned by one unknown-fate operation (#1226).
      The operation, client message id, delivery id, and admission clock stay
      unchanged, so engine dedup and the operator-attention projection keep one
      identity across a lost HTTP response or repeated click. */
  retryUncertainDeliveryForOperation(operationId: string): HeldDelivery | null {
    return this.rearmUncertainDeliveryForOperation(operationId)?.reservation ?? null;
  }

  /** The transaction's rearm decision lets an HTTP replay keep the active
      attempt's progress and clocks (A2, P13). */
  rearmUncertainDeliveryForOperation(operationId: string): { reservation: HeldDelivery; rearmed: boolean } | null {
    return this.mutate((file) => {
      const owner = file.deliveryOperationOwners[operationId];
      const delivery = owner
        ? file.heldDeliveries[owner.deliveryId]
        : Object.values(file.heldDeliveries).find((candidate) => candidate.command.operationId === operationId);
      if (!delivery || delivery.command.operationId !== operationId) return null;
      /* Network replay after the first mutation converges on the same parked or
         assigned reservation. A terminal unverified settlement is the same
         unknown-fate message after its receipt deadline; it may re-arm only
         under this unchanged identity. Delivered, discarded, and proven-lost
         outcomes remain terminal. */
      const unverifiedFailure = delivery.state === "failed" && delivery.error !== MISSING_DELIVERY_TRANSCRIPT
        && owner?.terminalDisposition === "unverified";
      if (delivery.state !== "delivery-uncertain" && !unverifiedFailure) return { reservation: clone(delivery), rearmed: false };
      if (unverifiedFailure) delivery.state = "delivery-uncertain";
      return { reservation: clone(placeDeliveryForRetryInFile(file, delivery, true)), rearmed: true };
    });
  }

  /** Terminalizes the reservation after the runtime journal has fenced its
      operation. This includes a never-actuated hold and an unverified failure
      the operator explicitly chose to discard. After reservation compaction,
      writes the retained owner and returns null; callers verify the outcome
      through deliverySnapshotForOperation. */
  discardDeliveryForOperation(
    conversationId: ViewerConversationId,
    operationId: string,
    reason: string,
    disposition: Extract<DeliveryTerminalDisposition, "lost" | "unverified">,
  ): HeldDelivery | null {
    return this.mutate((file) => {
      const canonicalId = resolveConversationAlias(file, conversationId);
      const owner = file.deliveryOperationOwners[operationId];
      const delivery = owner
        ? file.heldDeliveries[owner.deliveryId]
        : Object.values(file.heldDeliveries).find((candidate) =>
          candidate.command.operationId === operationId
          && resolveConversationAlias(file, candidate.conversationId) === canonicalId);
      // A legacy failure with no disposition retains duplicate risk, exactly
      // like an explicit unverified failure. The owner survives compaction and
      // is the durable record in that case; there is no reservation to mutate.
      // An explicit unverified disposition also covers account switches after
      // an attempt; the migration reason alone cannot establish a known loss.
      if (!delivery) {
        if (owner && resolveConversationAlias(file, owner.conversationId) === canonicalId
          && owner.terminalState === "failed"
          && discardableDeliveryFailure(owner.terminalReason, owner.terminalDisposition, reason)) {
          owner.terminalReason = reason.slice(0, 240);
          owner.terminalDisposition = disposition;
          owner.settledAt = now();
          owner.evidenceText = "";
        }
        return null;
      }
      if (delivery.command.operationId !== operationId
        || resolveConversationAlias(file, delivery.conversationId) !== canonicalId) return null;
      if (delivery.state === "delivered") return clone(delivery);
      const discardable = delivery.state === "held"
        || delivery.state === "assigned"
        || delivery.state === "delivery-uncertain"
        || (delivery.state === "failed"
          && discardableDeliveryFailure(delivery.error, owner?.terminalDisposition ?? null, reason));
      if (!discardable) return null;
      const conversation = file.conversations[canonicalId];
      const paths = new Set([conversation?.generations.at(-1)?.path]
        .filter((pathname): pathname is string => Boolean(pathname)));
      const signature = conversation ? migrationReadinessSignature(file, conversation.engine, paths) : "";
      delivery.state = "failed";
      delivery.text = "";
      delivery.generationId = null;
      delivery.assignedAt = null;
      delivery.deliveredAt = null;
      delivery.error = reason.slice(0, 240);
      failInitialSpawnReceiptForDelivery(file, delivery);
      syncDeliveryOperationOwnerState(file, delivery, disposition, true);
      if (conversation) advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
      compactDeliveryReservations(file, delivery.conversationId, this.now());
      return clone(delivery);
    });
  }

  /**
   * Hands the switch the sends it is holding back (2026-10-07, run 3).
   *
   * A send admitted just after an account pick, before the queue claimed the
   * pick, is claimed on the predecessor and journaled behind the pick. The
   * queue runs the pick first and holds every later message of the
   * conversation behind it, while the switch waits for that claim to settle:
   * neither moved until the ten-minute settlement failed the message. The
   * queue names the operations it holds behind the switch that it never
   * dispatched, and each one's claim on the source generation goes back to a
   * hold the switch carries to the successor, the same hold a send made after
   * the pick gets. Answers how many claims were handed over, or that the write
   * lock stayed held and nothing was written.
   */
  async holdUndispatchedClaimsForSwitch(
    id: ViewerConversationId,
    operationIds: readonly string[],
    switchOperationId: string,
  ): Promise<{ acquired: true; value: number } | { acquired: false }> {
    if (operationIds.length === 0) return { acquired: true, value: 0 };
    /* The switch runs on the Viewer's event loop, so the lock is waited for off
       it: a writer in another process held it for up to five seconds of frozen
       requests. A refusal writes nothing and the switch's next pass hands the
       same claims over. */
    return this.whenWriterHeld({ label: "switch.hand-over-claims", operationId: switchOperationId }, () => this.mutate((file) => {
      const canonicalId = resolveConversationAlias(file, id);
      settleStoppedMigration(file, file.conversations[canonicalId]);
      const migration = file.conversations[canonicalId]?.migration;
      if (!migration || !IN_FLIGHT_MIGRATION_PHASES.has(migration.phase)) return 0;
      const carried = new Set(operationIds);
      let handed = 0;
      for (const delivery of Object.values(file.heldDeliveries)) {
        if (delivery.state !== "delivery-uncertain"
          || !carried.has(delivery.command.operationId)
          || delivery.generationId !== migration.sourceGenerationId
          || resolveConversationAlias(file, delivery.conversationId) !== canonicalId) continue;
        /* The claim never reached a host, so it is no attempt the commit has
           to fear may have reached the previous account. */
        delivery.attempts = Math.max(0, delivery.attempts - 1);
        placeDeliveryForRetryInFile(file, delivery, true);
        handed += 1;
      }
      return handed;
    }, { deliveryOnly: true }));
  }

  /** `refundAttempt`: the pass that claimed it only waited for a bounded
      orphan stop, so its claim does not count toward the attempt limit. */
  requeueUnactuatedDelivery(id: string, cause?: string, refundAttempt = false, seatWait = false): HeldDelivery {
    return this.mutate((file) => {
      const delivery = file.heldDeliveries[id];
      if (!delivery) throw new Error("held delivery is unknown");
      const claimed = delivery.state === "delivery-uncertain";
      const generation = delivery.generationId;
      const retained = placeDeliveryForRetryInFile(file, delivery, true);
      // Recovery owns the assigned queue through the gap between retiring
      // this orphan and publishing its successor. Preserve that intent in
      // the same write as the requeue, including sends behind the head.
      if (seatWait && claimed && retained.state === "assigned" && retained.generationId === generation) {
        for (const key of registryOpenDeliveryKeys(file, retained.conversationId, ["assigned"], "", 100)) {
          const pending = file.heldDeliveries[key]!;
          if (pending.generationId === retained.generationId) pending.recoveryIntent = "reclaimed-host";
        }
      }
      if (refundAttempt && claimed && delivery.attempts > 0 && (retained.state === "assigned" || retained.state === "held")) {
        delivery.attempts -= 1;
      }
      if (cause && (retained.state === "assigned" || retained.state === "held") && !retained.error) {
        delivery.error = cause.slice(0, 240);
      }
      return clone(delivery);
    }, { deliveryOnly: true });
  }

  private placeDeliveryForRetry(id: string, allowUncertain: boolean): HeldDelivery {
    return this.mutate((file) => {
      const delivery = file.heldDeliveries[id];
      if (!delivery) throw new Error("held delivery is unknown");
      return clone(placeDeliveryForRetryInFile(file, delivery, allowUncertain));
    }, { deliveryOnly: true });
  }

  /** The delivery-only drain has no successor provider. Recheck ownership,
      phase and pending sends in the same mutation, since two different
      switches can share a revision and phase changes need not increment it. */
  releaseUnadvancedSwitch(id: ViewerConversationId, expected: ConversationMigration, lostReason: string,
    idle: (entry: AgentRegistryEntry | null, pathname: string) => boolean): boolean {
    return this.mutate(file => {
      const current = file.conversations[resolveConversationAlias(file, id)];
      const pending = current?.migration;
      const source = current?.generations.at(-1);
      if (!current || !pending || !source || pending.operationId !== expected.operationId
        || pending.revision !== expected.revision || pending.phase !== expected.phase
        || !CANCELLABLE_SWITCH_PHASES.has(pending.phase) || pending.providerReceipt
        || pending.sourceGenerationId !== source.id) return false;
      const intent = file.migrationIntents[pending.intentId];
      if (!intent || intent.state === "stopped"
        || registryOpenDeliveryKeys(file, current.id, ["delivery-uncertain"], "", 1).length) return false;
      const held = registryOpenDeliveryKeys(file, current.id, ["held"], "", 100)
        .map(key => file.heldDeliveries[key]!).filter(row => row.fencedBy === pending.operationId);
      if (!held.length) return false;
      const automatic = engineScopedIntent(intent) && (pending.enrollmentOrigin === "auto"
        || (pending.enrollmentOrigin === undefined && legacyAutomaticEnrollment(file, current, pending, intent)));
      if (current.reconfigure?.status === "applying") return false;
      if (automatic && !pending.creditGuard) {
        this.rollbackConversationMigrationInFile(file, current.id, pending.revision);
        // Explicit cancellation can have the same automatic enrollment and intent.
        current.migration!.releasedToSource = true;
        return true;
      }
      // An owned switch stays intact. A verified idle host cannot emit a
      // turn end, so close only sends never handed to the runtime.
      if (pending.phase !== "waiting-turn"
        || !idle(file.entries[sessionKeyId({ engine: current.engine, sessionId: source.id })] ?? null, source.path)) return false;
      for (const row of held) {
        if (row.attempts !== 0 || row.assignedAt !== null || ownsItsSettlement(file.deliveryOperationOwners[row.command.operationId])) continue;
        this.recordDeliveryOutcomeInFile(file, row.id, "failed", lostReason, "lost", null, {
          status: "failed", reason: "Not delivered. The host is idle and the account switch cannot advance while automatic migration is disabled.",
        });
      }
      return false;
    }, { deliveryOnly: true });
  }

  rollbackConversationMigration(id: ViewerConversationId, expectedRevision?: number): RegistryConversation {
    return this.mutate(file => this.rollbackConversationMigrationInFile(file, id, expectedRevision));
  }

  private rollbackConversationMigrationInFile(file: RegistryFile, id: ViewerConversationId, expectedRevision?: number): RegistryConversation {
    const canonicalId = resolveConversationAlias(file, id);
    const conversation = file.conversations[canonicalId];
    settleStoppedMigration(file, conversation);
    if (!conversation?.migration) throw new Error("conversation has no migration");
    if (expectedRevision !== undefined && conversation.migration.revision !== expectedRevision) throw new Error("migration revision is stale");
    const paths = new Set([conversation.generations.at(-1)?.path].filter((pathname): pathname is string => Boolean(pathname)));
    const signature = migrationReadinessSignature(file, conversation.engine, paths);
    const rolledAt = now();
    queueAbandonedMigrationCleanup(file, conversation, rolledAt);
    const route = file.engineRouting[conversation.engine];
    if (route.activeAccountId === conversation.migration.targetId) {
      conversation.migrationOptOut = {
        targetId: conversation.migration.targetId,
        updatedAt: rolledAt,
        order: nextMigrationDecisionOrder(file, conversation.engine),
      };
    }
    const deliveryIds = registryOpenDeliveryKeys(file, conversation.id,
      ["held", "assigned", "delivery-uncertain"], "", 100);
    // The admission path caps live deliveries for one conversation at 100;
    // indexed state selection keeps retained terminal history out of this
    // transaction and gives the follow-on work a hard row bound.
    rearmRolledBackMigrationDeliveries(file, conversation, rolledAt, deliveryIds);
    conversation.migration = { ...conversation.migration, phase: "rolled-back", error: null, errorCode: null, updatedAt: rolledAt };
    conversation.updatedAt = rolledAt;
    advanceMigrationScopeRevision(file, conversation.engine, signature, paths);
    return clone(conversation);
  }

  /** Disarms rolled-back residue (#972) after its delivery fence is no longer
      needed. Phase, intent, and pending-delivery checks share one mutation so
      neither a concurrent re-enrollment nor a freshly admitted delivery can be
      exposed to the coordinator's no-migration orphan cleanup. */
  clearRolledBackConversationMigration(id: ViewerConversationId, intentId: string): boolean {
    return this.mutate((file) => {
      const conversation = file.conversations[resolveConversationAlias(file, id)];
      settleStoppedMigration(file, conversation);
      const migration = conversation?.migration;
      if (!conversation || !migration || migration.phase !== "rolled-back" || migration.intentId !== intentId) return false;
      const store = this.usesPagedInventory() ? this.sqliteStore : null;
      const states = ["held", "assigned", "delivery-uncertain"];
      if (store) {
        for (const value of store.inventoryIdentities(conversation.id)) {
          for (const key of store.reaperMatchingKeys("heldDeliveries", { field: "conversationId", value }, states)) {
            // The stop above may have cancelled a delivery before SQLite sees the write.
            const delivery = file.heldDeliveries[key];
            if (delivery && states.includes(delivery.state)) return false;
          }
        }
      } else {
        const hasPendingDelivery = Object.values(file.heldDeliveries).some((delivery) =>
          resolveConversationAlias(file, delivery.conversationId) === conversation.id && states.includes(delivery.state));
        if (hasPendingDelivery) return false;
      }
      conversation.migration = null;
      conversation.updatedAt = now();
      file.conversationRevision[conversation.engine] += 1;
      return true;
    }, { skipColdKeyInitialization: this.usesPagedInventory(), deferPendingSupersedence: this.usesPagedInventory() });
  }
}

/* Next standalone evaluates instrumentation and route handlers in separate
   bundle realms. The injected process object is shared by those realms and
   carries one SQLite connection, snapshot cache, and revision cache. */
const registryProcessState = process as typeof process & {
  __llvAgentRegistry?: AgentRegistry | null;
};

export function agentRegistry(): AgentRegistry {
  registryProcessState.__llvAgentRegistry ??= withViewerOperation("registry.prepare", () => performanceSpans.sync("registry.prepare.open", () =>
    new AgentRegistry(undefined, undefined, undefined, { resolveBackendIdentity: true, deferColdKeyInitialization: true })));
  return registryProcessState.__llvAgentRegistry;
}

/** Open the entire constructor under one asynchronous lock deadline.
    A failed constructor closes its connection and leaves the singleton unset. */
export async function prepareAgentRegistry(signal?: AbortSignal, open: () => AgentRegistry = agentRegistry): Promise<AgentRegistry> {
  return waitForStateLock("registry.prepare.open", () =>
    stateLockAttempt("registry.prepare.open", open), { signal });
}

/** Open the cold session facade and answer from keyed rows. The one admitted
    read bypasses the full cold-key index and snapshot preparation; uncached row
    parsing keeps archived values out of the hot row cache. */
export async function readAgentSessionTarget(
  conversationId: string | null,
  fallbackPath: string,
  signal?: AbortSignal,
): Promise<{ path: string; unavailable: boolean }> {
  return waitForStateLock("registry.session.read", () => {
    const registry = stateLockAttempt("registry.session.open", () => {
      registryProcessState.__llvAgentRegistry ??= withViewerOperation("registry.prepare", () => performanceSpans.sync("registry.prepare.open", () =>
        new AgentRegistry(undefined, undefined, undefined, { resolveBackendIdentity: true, deferColdKeyInitialization: true })));
      return registryProcessState.__llvAgentRegistry;
    });
    return stateLockAttempt("registry.session.read", () => registry.sessionTarget(conversationId, fallbackPath,
      { skipColdKeyInitialization: true }));
  }, { signal });
}

export function setAgentRegistryForTests(value: AgentRegistry | null): void {
  registryProcessState.__llvAgentRegistry = value;
}

/** Closes the process-wide registry's SQLite connection and forgets it, for a
    suite about to delete its state directory. macOS reports a store removed
    under an open connection as SQLITE_IOERR_VNODE on the next query, where
    Linux keeps reading the unlinked file. */
export function closeAgentRegistryForTests(): void {
  registryProcessState.__llvAgentRegistry?.close();
  registryProcessState.__llvAgentRegistry = null;
}
