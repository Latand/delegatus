import { reconcileWorkerHosts } from "./workerCustody";
import { admitQueuedWorker, assertWorkerDestination, legacyQueuedWorker } from "@/lib/agent/workerAdmission";
import { activeWorker } from "@/lib/state/workerIdentity";
import { runtimeControlFacts } from "@/lib/agentState/control";
import { describeProcesses } from "./agentScopeLeftovers";
import { agentScopeCommand, differentKernelBoot, normalizeAgentScope, recordedAgentScope } from "./agentScope";
import { recoverMemberAdoption } from "./memberAdoptionRecovery";
import { captureSetupScope } from "@/lib/agent/setupTreeProof";
import { withStructuredSetupCustody } from "./structuredSetupCustody";
import { assertMemberLaunchAllowed } from "@/lib/team/memberLaunchAuthority";
import { recordHostStop, withHostStopOrigin } from "./hostExit";
import { assertProactiveTaskExecution, proactiveConversationTaskIds, proactiveConversationContext } from "@/lib/tasks/proactiveExecution";
import { startupHostSnapshot, startupStructuredHostKeys } from "./startupSnapshot";
import { assertStateStartupMutation, isOperatorOwnedDirectory, StateStartupMutationRefused } from "@/lib/stateOwnership";
import { FileTransactionAdmissionError } from "@/lib/state/fileTransaction";
import { nextBuildPhase, stateMutationActivationOpen } from "@/lib/state/stateMutationBarrier";
import { BACKUP_DIRECTORY, listBackups } from "@/lib/state/durability";
import { databaseFileIdentity, databaseSwapInProgress } from "@/lib/state/currentDatabase";
import { findPipelineLaunchOwner, findPipelineRecord, withPipelineStartupAdmission } from "@/lib/pipelines/store";
import { runtimeJournalPath } from "./deploymentLedger";
import { launchedWorkerFromRecords } from "@/lib/agent/launchedWorker";
import { operatorDecisionFormsRequired } from "@/lib/orchestrator/operatorDecisionForms";
import { guardedDiskCleanerProfile, type CleanerSandboxObservation } from "@/lib/agent/cleanerLaunchPolicy";
import { assertCleanerSandboxAvailable } from "./cleanerSandboxProbe";
import { assertStageGitRehostProvable, stageGitEnvironment } from "./stageGitEnvironment";
import { stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { ownerRelaySpawnAuthorized } from "@/lib/externalRelay/ownerAuthority";
import { DEPLOY_ADMISSION_BUDGET_MS, STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS, structuredSetupStartedAt } from "./admissionBudget";
import { MCP_INITIALIZE_DEADLINE_ENV } from "@/lib/mcp/initializeDeadline";
import { assertSpawnMemoryAvailable } from "@/lib/agent/spawnMemory";
import { spawnDiagnosticErrorFor } from "@/lib/agent/spawnDiagnostics";
import { AgentMemoryCell, planAgentMemory } from "./agentMemory";
import { agentMemoryScopes, agentMemoryCapForPlan, PIPELINE_MEMORY_DEFAULT_ROLE } from "./agentMemorySettings";
import { planAgentCpu, workloadForMemberships } from "./cpuPlacement";
import { requestAttemptTempSweep } from "@/lib/tempSweep";
import { attemptTempConfigParent } from "./attemptTempPaths";
import { PACKAGE_CACHE_KEYS, packageCacheDefaults } from "@/lib/packageCacheEnv";
import { resolveSignalTooling } from "./agentSignalSandbox";
import { releaseStageCheckouts } from "@/lib/checkouts/stageCheckouts";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AccountContext } from "@/lib/accounts/contracts";
import { launchServiceTier } from "./codexTurnProfile";
import { accountManager } from "@/lib/accounts/manager";
import { claudeSettingsPath } from "@/lib/accounts/claude";
import { claudeValidityFromLimitRead } from "@/lib/accounts/spawnHealth";
import { explicitLaunchProfileSandbox, launchProfileEngineReadOnly, type LaunchProfile, type ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { learnedRulesForLaunchProfile, memoryStartIdentity } from "@/lib/memory/roleLaunch";
import { confirmMemoryDelivery, type MemoryDeliveryReceipt } from "@/lib/memory/deliveryLedger";
import { sessionOriginFor } from "@/lib/agent/pluginAllowlist";
import { codexNativeMemoryEnabled } from "@/lib/agent/codexSpawnPolicy";
import type { SpawnAccountAdmission } from "@/lib/agent/accountLiveness";
import { readClaudePermissionMode } from "@/lib/agent/claudePermissionMode";
import { effectiveClaudePermissionMode, resolveAntigravityBinary, resolveCopilotBinary, type AgentEngine, type ResumeSpec } from "@/lib/agent/cli";
import { isRegistryWriterBusyError, RegistryWriterBusyError, conversationIdsResolvingTo, identityMaterializationFence, resolveConversationAlias, structuredClaimIdentity, type AgentRegistry, type AgentRegistryEntry, type ProcessIdentity, type RegistryFile, type SpawnReceipt, type StructuredSetupCleanupEvidence, type StructuredHostColumns, type StructuredHostClaimDecision } from "@/lib/agent/registry";
import { sessionKey, sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { forEachStartupBatch } from "./startupWork";
import { readRuntimeSnapshot } from "./snapshotReads";
import { registryKeysMatchingBounded, registryRowsMatching, type RowCollection } from "@/lib/agent/sqliteRegistryStore";
import { yieldToRuntime } from "@/lib/cooperative";
import { spawnResponseForReceipt, type SpawnResponse } from "@/lib/agent/spawnResponse";
import { prepareManagedClaudeSpawnHome, viewerMcpTransportForLaunch } from "@/lib/agent/spawnPolicy";
import { claudeTranscriptPath } from "@/lib/agent/transcript";
import { statePath } from "@/lib/configDir";
import { readHotStateAuthority, withHotStateAuthorityAttempt } from "@/lib/state/hotStateAuthority";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { rememberHandoffChild, persistHandoffLineage } from "@/lib/handoffLineage";
import { en } from "@/lib/i18n/en";
import { uk } from "@/lib/i18n/uk";
import { claudeAdmissionRead, fetchClaudeLimits } from "@/lib/limits";
import { procBackend } from "@/lib/proc";
import { captureProcessIdentity, processIdentityStatus, sameRecordedProcessIdentity, systemBootEpoch } from "@/lib/processIdentity";
import { captureProcessTree, signalProcessGroup } from "@/lib/processGroup";
import { hasUserAuthoredMessage } from "@/lib/session/reader";
import { isCurrentOperatorSeat } from "@/lib/orchestrator/managerAuthoritySources";
import { hardenedRedact } from "@/lib/view/compactText";
import { withoutOperationLease } from "@/lib/operationLease";
import { recordBlockingWait } from "@/lib/blockingWaits";

import { ClaudeStreamBrokerHost, type ClaudeStreamBrokerHostOptions } from "./claudeStreamBrokerHost";
import { CodexAppServerHost, type CodexAppServerHostOptions } from "./codexAppServerHost";
import { isRuntimeHostTransportFailure, withRuntimeRecoveryReads, RuntimeHostUnavailableError, type RuntimeHostClient } from "./client";
import { supervisedRuntimeHostUnavailableReason } from "./flags";
import { StructuredHostAdoptionCleanupError, StructuredSessionMaterializationError, type EngineHost, type HostState, type SessionMaterializationEvidence } from "./engineHost";
import type { MessageOrigin } from "./messageOrigin";
import { agentMessageOrigin, delegatusMessageOrigin } from "./agentMessageAuthor";
import { DELIVERY_REASON_LIMIT, isStructuredHostKind, runtimeHostKindForEngine, runtimeSettingsCapability, runtimeSteerCapability, type RuntimeOperationResult, type RuntimeSession, type RuntimeSnapshot } from "./contracts";
import { bindAntigravityHostPersistence, bindClaudeHostPersistence, bindCodexHostPersistence, bindCopilotHostPersistence, stopTerminalStructuredOrphan, structuredClaimRefusalDetail, type StructuredOrphanStopDependencies } from "./registry";
import { AntigravityAcpHost, type AntigravityAcpHostOptions } from "./antigravityAcpHost";
import { CopilotAcpHost, type CopilotAcpHostOptions } from "./copilotAcpHost";
import { publishStructuredDeliveryHost, releaseStructuredDeliveryHost, settleHostlessSessionProjections, structuredDeliveryLastError, structuredDeliveryHostForConversation, retainUnpublishedStructuredLaunchHost, StructuredDeliveryControllerUnavailableError } from "./structuredDeliveryController";
import { enqueueStructuredMessage } from "./structuredMessageDelivery";
import { assertProjectStartLaunch } from "@/lib/projects/startAuthority";
import { projectStartSeatOperation } from "@/lib/projects/startContract";
import { runtimeImageCapability } from "./runtimeImageStore";
import { publishFilesRevision } from "./filesRevision";
import { parseStructuredImageRefs, structuredContent, type StructuredImageRef } from "./structuredContent";
import { TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH, TELEGRAM_SEAT_INACTIVE_BEFORE_LAUNCH, type TelegramGrantCheck } from "./telegramConnectorEnv";
import { telegramWithheld } from "./telegramAuthority";
import { STAGED_RECOVERY_PREFIX, stagedLaunchRecovery, type StagedLaunchRecovery } from "./stagedRecovery";
import type { SeatTickSources } from "@/lib/monitor/seatTickSources";
import { roleMemoryDeferralReason, RoleMemoryChanged, RoleMemoryPreparationDeferred, withCurrentRoleMemory, withoutStoredLessonsAsync } from "@/lib/memory/privacy";
import { AttemptTempStore, type AttemptTempOwner } from "./attemptTempRetention";
import { stateLockAttempt, waitForStateLock } from "@/lib/state/lockWait";
import { roleMemoryRevisionToken, ROLE_MEMORY_CHANGED_MESSAGE } from "@/lib/memory/roleStore";
import { cleanerAttemptMayStart } from "@/lib/cleaner/store";

export type SpawnedStructuredHost = EngineHost & {
  /** Effective MCP transport when account config constrained the preference. */
  readonly viewerMcpTransport?: "stdio" | "http" | null;
  identity: { threadId: string; path: string | null } | { sessionId: string };
  onStateChange(listener: (state: HostState) => void): () => void;
  /** The canonical phrase of a terminal CLI exit, when the host recognized one
      (#1071). Absent on hosts whose engine reports no such diagnostic. */
  terminalExitReason?(): string | null;
};

export const INITIAL_MESSAGE_TIMEOUT_MS = 30_000;
const INITIAL_MESSAGE_POLL_MS = 250;
/** How long a launch's idempotent runtime calls keep retrying a transport
    failure (#2058). A launch about thirty seconds after a runtime-host handoff
    met calls near five seconds against a three-second budget; this spans the
    new host's warm-up and stays inside the durable setup bound. */
export const ADMISSION_RETRY_DEADLINE_MS = 30_000;
const ADMISSION_RETRY_BACKOFF_MS = 250;
const ADMISSION_RETRY_MAX_BACKOFF_MS = 2_000;
/**
 * Operational ownership bound for one synchronous setup generation. It gives
 * host start, binding, first delivery, and publication one five-minute caller
 * lifetime, then hands cleanup to durable reconciliation. Engine evidence can
 * establish a concrete failure earlier; this bound supplies no causal claim.
 */
export { STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS } from "./admissionBudget";
/** How long one setup custody write waits, off the event loop, for another
 * registry writer: the same before and after native exec. */
const SPAWN_CUSTODY_WRITER_DEADLINE_MS = 5_000;
/** Ends a custody refusal raised before any engine process. */
export const SPAWN_NOTHING_STARTED = "no engine process was started, so launching again as a new request is safe";
export const READ_ONLY_STAGE_PERMISSION_PROFILE = "llv-read-only-stage";
const PINNED_SPAWN_HEALTH_TIMEOUT_MS = 600;

export function queuedPinnedSpawnTitle(locale: "en" | "uk", retryAt: string): string {
  const localized = locale === "uk" ? uk["spawnCard.pinUnavailableQueued"] : en["spawnCard.pinUnavailableQueued"];
  const template = typeof localized === "string" ? localized : en["spawnCard.pinUnavailableQueued"];
  return template.replace("{retryAt}", retryAt);
}

export async function resolvePinnedSpawnAdmission(
  engine: "claude" | "codex" | "copilot" | "antigravity",
  account: AccountContext,
  /** The model the pinned launch names, so a tier weekly it does not draw on
      never refuses it (issues #1796, #1431). */
  model?: string | null,
): Promise<SpawnAccountAdmission> {
  /* Codex, Copilot, and Antigravity do not expose a pre-launch limit read here. */
  if (engine === "codex" || engine === "copilot" || engine === "antigravity") {
    return { kind: "admissible", basis: "current", stale: false, retryAt: null };
  }
  return claudeValidityFromLimitRead(await claudeAdmissionRead(account.accountId, () => fetchClaudeLimits(
    path.join(account.home, ".credentials.json"),
    Date.now,
    PINNED_SPAWN_HEALTH_TIMEOUT_MS,
  ), account), Date.now(), model);
}

export interface StructuredHostAccessMaterialization {
  env: NodeJS.ProcessEnv;
  codex: {
    sandbox?: string;
    permissionProfile?: string;
    permissionProfileConfig?: string;
  };
  host: {
    forwardGitHubConfig?: boolean;
    /** A read-only role held by its engine, and the only directories it writes. */
    readOnlyRole?: { writable: string[] };
    releaseCleanup?: () => void;
  };
  scratchDirectory: string | null;
  cleanup(): void;
}

export type StructuredHostAccessPolicy = boolean | {
  /** Carried with the sandbox so pipeline callers must name both axes. The
      repository policy is enforced by pipeline settlement. */
  readOnly: boolean;
  sandbox: NonNullable<LaunchProfile["sandbox"]>;
  ownerRelayHandoffOnly?: boolean;
};

type DurableStructuredHostAccess = Pick<LaunchProfile, "readOnly" | "sandbox" | "ownerRelayHandoffOnly"> | null | undefined;

/** New pipeline profiles persist both axes. Profiles created before that split
    retain their legacy readOnly-to-sandbox behavior on adoption. */
export function structuredHostAccessPolicy(profile: DurableStructuredHostAccess): StructuredHostAccessPolicy {
  const sandbox = explicitLaunchProfileSandbox(profile);
  if (profile?.ownerRelayHandoffOnly === true) return { readOnly: true, sandbox: "restricted", ownerRelayHandoffOnly: true };
  return sandbox
    ? { readOnly: profile?.readOnly === true, sandbox }
    : profile?.readOnly === true;
}

function githubConfigDirectory(sourceEnv: NodeJS.ProcessEnv): string {
  if (sourceEnv.GH_CONFIG_DIR) return sourceEnv.GH_CONFIG_DIR;
  const home = sourceEnv.HOME || os.homedir();
  return path.join(sourceEnv.XDG_CONFIG_HOME || path.join(home, ".config"), "gh");
}

/** Claude checks a write against the path as named and as resolved. */
const withRealPaths = (directories: readonly string[]) => [...new Set(directories.flatMap(directory => [directory, fs.realpathSync(directory)]))];

/** Codex merges account and repository configuration into command-line tables,
    so the profile takes a fresh name no file can have added roots to. */
function readOnlyRoleCodexAccess(writable: readonly string[]) {
  const permissionProfile = `llv-role-${randomUUID()}`;
  return {
    permissionProfile,
    permissionProfileConfig: `permissions.${permissionProfile}={extends=":read-only",filesystem={${writable.map(directory => `${JSON.stringify(directory)}="write"`).join(",")}},network={enabled=true}}`,
  };
}

/** Materialize the tool/network boundary. An explicit restricted pipeline
    profile uses workspace-write for either repository policy; settlement owns
    the read-only declared-output fence. "read-only" is a read-only role outside
    a pipeline: its engine refuses every write but its scratch and evidence
    directories, and the network stays open for forge reads. A legacy boolean
    preserves the old read-only host profile for stored sessions.

    Every structured launch (pipeline stages, spawned agents, seats, and the
    same launches re-hosted after a restart) runs with `TMPDIR`, `TMP` and
    `TEMP` in its own scratch directory under `statePath("scratch")`, on the
    disk the state lives on, never on a tmpfs `/tmp`. Attempt settlement queues its retirement; live
    process references and declared evidence hold it (#1957). A
    reviewer's export of the head it reviews, about a gigabyte with its
    dependencies, used to land in the shared temp filesystem and stay there
    until the quota ran out. A full-access Claude stage keeps its
    `CLAUDE_CODE_TMPDIR` on the temp root it had, because that is where the
    Viewer finds the stage's background tasks. */
export function materializeStructuredHostAccess(
  policy: StructuredHostAccessPolicy,
  sourceEnv: NodeJS.ProcessEnv,
  capability: string | null,
  scratchParent?: string,
  owner?: Pick<AttemptTempOwner, "pipelineId" | "launchId" | "retainUntilClose">,
): StructuredHostAccessMaterialization {
  const baseEnv: NodeJS.ProcessEnv = {
    ...sourceEnv,
    ...(capability ? { LLV_SPAWN_CAPABILITY: capability } : {}),
  };
  const explicitAxes = typeof policy !== "boolean";
  const restricted = explicitAxes ? policy.sandbox !== "full" : policy;
  const readOnlyRole = explicitAxes && policy.sandbox === "read-only";
  const ownerRelayHandoffOnly = explicitAxes && policy.ownerRelayHandoffOnly === true;
  if (ownerRelayHandoffOnly) {
    delete baseEnv.GH_CONFIG_DIR;
    delete baseEnv.GH_TOKEN;
    delete baseEnv.GITHUB_TOKEN;
    delete baseEnv.GH_ENTERPRISE_TOKEN;
  }

  const resolvedScratchParent = scratchParent ?? statePath("scratch");
  const caches = packageCacheDefaults(sourceEnv, resolvedScratchParent);
  for (const name of PACKAGE_CACHE_KEYS) baseEnv[name] ||= caches[name];
  fs.mkdirSync(resolvedScratchParent, { recursive: true, mode: 0o700 });
  const scratchDirectory = fs.mkdtempSync(path.join(resolvedScratchParent, restricted ? "llv-read-only-stage-" : "llv-stage-"));
  let configDirectory: string | undefined;
  try {
    fs.chmodSync(scratchDirectory, 0o700);
    const evidenceId = owner?.pipelineId ?? `agents/${createHash("sha256").update(owner?.launchId ?? path.basename(scratchDirectory)).digest("hex").slice(0, 32)}`;
    if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?$/.test(evidenceId)) throw new Error("invalid evidence owner");
    const evidenceDirectory = statePath("evidence", evidenceId);
    fs.mkdirSync(evidenceDirectory, { recursive: true, mode: 0o700 });
    baseEnv.LLV_EVIDENCE_DIR = evidenceDirectory;
    const timingRoot = fs.lstatSync(scratchDirectory);
    baseEnv.LLV_ATTEMPT_TIMING_ROOT = scratchDirectory;
    baseEnv.LLV_ATTEMPT_TIMING_ROOT_IDENTITY = `${timingRoot.dev}:${timingRoot.ino}`;
    const temporaryDirectory = path.join(scratchDirectory, "tmp");
    fs.mkdirSync(temporaryDirectory, { mode: 0o700 });
    if (owner) {
      // The mounted home has the same path in the Viewer and agent mount
      // namespaces. Container /tmp and host /tmp can name different inodes.
      const configParent = attemptTempConfigParent(sourceEnv);
      fs.mkdirSync(configParent, { recursive: true, mode: 0o700 });
      configDirectory = fs.mkdtempSync(path.join(configParent, "llv-stage-config-"));
      const store = new AttemptTempStore();
      try {
        const createdAt = Date.now();
        store.register({ ...owner, directory: scratchDirectory, createdAt }, { ...owner, directory: configDirectory, createdAt });
      } finally { store.close(); }
    }
    const releaseCheckouts = () => releaseStageCheckouts(scratchDirectory,
      () => path.join(path.dirname(resolveSignalTooling().gate), "stage-checkout.ts"));
    const cleanup = owner ? () => {
      releaseCheckouts();
      try {
        const store = new AttemptTempStore();
        try { for (const directory of [scratchDirectory, configDirectory!]) store.release(directory); }
        finally { store.close(); }
        if (owner.pipelineId) requestAttemptTempSweep();
      } catch { console.error("[attempt temp] release checkpoint deferred to settlement tick"); }
    } : () => { releaseCheckouts(); fs.rmSync(scratchDirectory, { recursive: true, force: true }); };
    if (configDirectory) baseEnv.LLV_AGENT_SANDBOX_ROOT = configDirectory;
    if (!restricted) {
      return {
        env: {
          ...baseEnv,
          TMPDIR: temporaryDirectory, TMP: temporaryDirectory, TEMP: temporaryDirectory,
          CLAUDE_CODE_TMPDIR: sourceEnv.CLAUDE_CODE_TMPDIR || sourceEnv.TMPDIR || os.tmpdir(),
        },
        codex: { sandbox: "danger-full-access" },
        host: {
          forwardGitHubConfig: true,
          releaseCleanup: cleanup,
        },
        scratchDirectory,
        cleanup,
      };
    }
    // Restricted stages may read the shared caches. The sandbox still denies
    // writes outside its granted roots, so package-manager cache paths do not
    // silently fall back beneath this attempt's isolated HOME/XDG roots.
    const codex = ownerRelayHandoffOnly
      ? { permissionProfile: READ_ONLY_STAGE_PERMISSION_PROFILE,
          permissionProfileConfig: `permissions.${READ_ONLY_STAGE_PERMISSION_PROFILE}={extends=":read-only",filesystem={${JSON.stringify(scratchDirectory)}="write",${JSON.stringify(evidenceDirectory)}="write"}}` }
      : readOnlyRole
      ? readOnlyRoleCodexAccess([scratchDirectory, evidenceDirectory])
      : explicitAxes
      ? { sandbox: "workspace-write", permissionProfile: "llv-stage",
          permissionProfileConfig: `permissions.llv-stage={extends=":workspace",filesystem={${JSON.stringify(scratchDirectory)}="write",${JSON.stringify(evidenceDirectory)}="write"}}` }
      : {
          permissionProfile: READ_ONLY_STAGE_PERMISSION_PROFILE,
          permissionProfileConfig: `permissions.${READ_ONLY_STAGE_PERMISSION_PROFILE}={extends=":read-only",filesystem={${JSON.stringify(scratchDirectory)}="write",${JSON.stringify(evidenceDirectory)}="write"}}`,
        };
    return {
      env: {
        ...baseEnv,
        TMPDIR: temporaryDirectory, TMP: temporaryDirectory, TEMP: temporaryDirectory,
        ...(!ownerRelayHandoffOnly ? { GH_CONFIG_DIR: githubConfigDirectory(sourceEnv) } : {}),
        // Claude's background tasks stay where the Viewer finds them.
        ...(readOnlyRole ? { CLAUDE_CODE_TMPDIR: sourceEnv.CLAUDE_CODE_TMPDIR || sourceEnv.TMPDIR || os.tmpdir() } : {}),
      },
      codex,
      host: {
        ...(readOnlyRole ? { readOnlyRole: { writable: withRealPaths([scratchDirectory, evidenceDirectory]) } } : {}),
        forwardGitHubConfig: !ownerRelayHandoffOnly,
        releaseCleanup: cleanup,
      },
      scratchDirectory,
      cleanup,
    };
  } catch (error) {
    fs.rmSync(scratchDirectory, { recursive: true, force: true });
    if (configDirectory) fs.rmSync(configDirectory, { recursive: true, force: true });
    throw error;
  }
}

export function tempOwnerForConversation(registry: AgentRegistry, conversationId: string | undefined, launchId: string, stageReceipt?: string) {
  const id = conversationId?.startsWith("conversation_") ? registry.canonicalConversationId(conversationId as ViewerConversationId) : null;
  const owners = (id ? registry.conversationMemberships(id) : []).filter(member => member.kind === "pipeline");
  const lanes = new Set(owners.map(owner => owner.containerId));
  let pipelineId = lanes.size === 1 ? owners[0]!.containerId : null;
  // A reserved launch can already be in the lane before membership is visible.
  // Never infer ownership from a checkout or resolve conflicting memberships.
  if (!lanes.size && id && launchId) {
    const lane = findPipelineLaunchOwner(launchId);
    const matches = lane?.runs.flatMap(run => run.attempts.filter(attempt => attempt.launchId === launchId));
    const conversation = matches?.length === 1 && matches[0]!.conversationId;
    if (lane && conversation && registry.canonicalConversationId(conversation as ViewerConversationId) === id) pipelineId = lane.id;
  }
  if (stageReceipt && pipelineId && id) {
    // A restarted host has its own operation or session id. Only the
    // restored stage guard and the matching conversation may bind that
    // host's new scratch to the original attempt's settlement.
    const pipeline = findPipelineRecord(pipelineId);
    const attempts = pipeline?.runs.flatMap(run => run.attempts.filter(attempt =>
      owners.some(owner => owner.stageId === run.stageId && owner.round === attempt.n)
      && attempt.launchId && stageGitReceiptDirectory(attempt.launchId) === stageReceipt
      && attempt.conversationId && registry.canonicalConversationId(attempt.conversationId as ViewerConversationId) === id));
    if (attempts?.length === 1) launchId = attempts[0]!.launchId!;
  }
  return { pipelineId, launchId, retainUntilClose: false };
}

export function materializeOwnedStructuredHostAccess(
  policy: StructuredHostAccessPolicy, sourceEnv: NodeJS.ProcessEnv, capability: string | null,
  owner: () => NonNullable<Parameters<typeof materializeStructuredHostAccess>[4]>,
) {
  return waitForStateLock("temp.attempt-register", () => stateLockAttempt("temp.attempt-register", () =>
    materializeStructuredHostAccess(policy, sourceEnv, capability, undefined, owner())));
}

async function materializeAttemptAccess(input: StructuredSpawnInput, capability: string | null) {
  assertDiskCleanerAccess(input);
  // Queued starts and resume successors reconstruct the account environment.
  // Recover the exact launch's binding before either engine builds its policy.
  const guard = await stageGitEnvironment(input.registry, input.receipt.conversationId, input.receipt.launchId, input.spec.cwd);
  return materializeOwnedStructuredHostAccess(structuredHostAccessPolicy(input.spec.launchProfile), { ...input.account.env, ...guard }, capability,
    () => tempOwnerForConversation(input.registry, input.receipt.conversationId, input.receipt.launchId, guard.LLV_STAGE_GIT_RECEIPT));
}

type DiskCleanerHostIdentity = {
  engine: AgentEngine;
  receipt: Pick<SpawnReceipt, "agentRole" | "launchId" | "launchProfile">;
  spec: Pick<ResumeSpec, "cwd" | "launchProfile">;
};

function assertDiskCleanerAccess(input: DiskCleanerHostIdentity): boolean {
  const profile = input.spec.launchProfile;
  if (input.receipt.agentRole !== "cleaner" || profile?.agentMemoryRoleParams?.mode !== "disk") return false;
  if (input.engine !== "codex" || !guardedDiskCleanerProfile(profile)) throw new Error("disk cleaner requires a guarded restricted profile");
  return true;
}

/** Keep the requested cwd for project identity, but never grant it workspace writes.
    Each new host, including a recovered host, receives its own empty workspace. */
export function structuredHostWorkingDirectory(
  input: DiskCleanerHostIdentity,
  access: StructuredHostAccessMaterialization,
): string {
  if (!assertDiskCleanerAccess(input)) return input.spec.cwd;
  if (!access.scratchDirectory || access.codex.sandbox !== "workspace-write") throw new Error("disk cleaner scratch is unavailable");
  const cwd = path.join(access.scratchDirectory, "cwd");
  fs.mkdirSync(cwd, { mode: 0o700 });
  // Account config is recursively merged with CLI TOML. Give this launch a
  // fresh profile key so a preconfigured permissions.llv-stage cannot add roots.
  const profile = `llv-cleaner-${randomUUID()}`;
  access.codex.permissionProfile = profile;
  access.codex.permissionProfileConfig = `permissions.${profile}={extends=":read-only",filesystem={${JSON.stringify(access.scratchDirectory)}="write",${JSON.stringify(access.env.LLV_EVIDENCE_DIR)}="write"}}`;
  return cwd;
}

const codexProbeEnv = (options: CodexAppServerHostOptions): NodeJS.ProcessEnv =>
  ({ ...(options.env ?? process.env), ...(options.codexHome ? { CODEX_HOME: options.codexHome } : {}) });

/** Refuses a read-only role on a host where Codex cannot start its sandbox.
    There every shell command of the role would fail, reads included, and the
    run would only show it by finding nothing. */
export async function assertReadOnlyRoleSandbox(access: StructuredHostAccessMaterialization, options: CodexAppServerHostOptions): Promise<void> {
  if (!access.host.readOnlyRole) return;
  try {
    await assertCleanerSandboxAvailable({ ...options, env: codexProbeEnv(options) }, "read-only role");
  } catch (error) {
    // Codex prints its warnings first and the cause last.
    const cause = (error instanceof Error ? error.message : String(error)).split("\n").at(-1)!;
    throw new Error(`Codex cannot start its sandbox on this host, so this read-only role was not started. Run the role on Claude, or let Codex start its sandbox. Cause: ${hardenedRedact(cause).slice(0, 200)}`);
  }
}

/** Applies the cleaner boundary whenever a new Codex process is made, including
    startup adoption and account-migration successors. */
export async function prepareDiskCleanerHost(
  input: DiskCleanerHostIdentity & { registry: AgentRegistry },
  access: StructuredHostAccessMaterialization,
  options: CodexAppServerHostOptions,
  expectedReceipt: SpawnReceipt | null,
): Promise<CleanerSandboxObservation | null> {
  if (!assertDiskCleanerAccess(input)) return null;
  options.cwd = structuredHostWorkingDirectory(input, access);
  options.sandbox = access.codex.sandbox;
  options.permissionProfile = access.codex.permissionProfile;
  options.permissionProfileConfig = access.codex.permissionProfileConfig;
  if (!expectedReceipt) throw new Error("disk cleaner launch receipt is unavailable for sandbox observation");
  let observation: CleanerSandboxObservation = { mode: "restricted", reason: null };
  try {
    await assertCleanerSandboxAvailable({ ...options, env: codexProbeEnv(options) });
  } catch (error) {
    observation = { mode: "unsandboxed", reason: hardenedRedact(error instanceof Error ? error.message : String(error)).slice(0, 4096) };
  }
  await input.registry.recordCleanerSandboxOffLoop(expectedReceipt.launchId, observation, expectedReceipt);
  if (observation.mode === "unsandboxed") {
    options.sandbox = "danger-full-access";
    options.permissionProfile = undefined;
    options.permissionProfileConfig = undefined;
  }
  options.cleanerDiskWorkspace = true;
  options.runtimeInstructions = `Include this runtime observation in your final report: ${JSON.stringify({ cleanerSandbox: observation })}`;
  return observation;
}

/** Runtime admission calls carry the durable launch id as their idempotency
    key, so a replay lands on the original receipt. Production #367 saw
    simultaneous launches turn transient socket timeouts into terminal failed
    receipts; transport-level failures are retried before giving up, with a
    doubling backoff, until {@link ADMISSION_RETRY_DEADLINE_MS} has passed
    (#2058). The time spent counts both the clock and the backoff asked for,
    so a caller whose sleep returns at once still reaches the deadline. */
export async function withRuntimeAdmissionRetry<T>(
  request: () => Promise<T>,
  options: { deadlineMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadlineMs = options.deadlineMs ?? ADMISSION_RETRY_DEADLINE_MS;
  const startedAt = now();
  let backedOff = 0;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      if (!isRuntimeHostTransportFailure(error)) throw error;
      const backoff = Math.min(ADMISSION_RETRY_MAX_BACKOFF_MS, ADMISSION_RETRY_BACKOFF_MS * 2 ** (attempt - 1));
      if (Math.max(now() - startedAt, backedOff) + backoff > deadlineMs) throw error;
      backedOff += backoff;
      await sleep(backoff);
    }
  }
}
const INITIAL_MESSAGE_DELIVERED = new Set(["delivered", "turn-started", "steered"]);
const INITIAL_MESSAGE_FAILED = new Set(["failed", "rejected", "uncertain", "interrupted"]);

export class StructuredInitialMessageTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StructuredInitialMessageTimeoutError";
  }
}

const STAGED_LAUNCH_DEADLINE_CODE = "STAGED_LAUNCH_DEADLINE";
const STAGED_LAUNCH_AUTHORITY_LOST_CODE = "STAGED_LAUNCH_AUTHORITY_LOST";
function stagedLaunchDeadlineError(): Error {
  return Object.assign(new Error("staged launch publication deadline expired before the first prompt"), {
    code: STAGED_LAUNCH_DEADLINE_CODE,
  });
}
function stagedLaunchAuthorityLostError(): Error {
  return Object.assign(new Error("staged launch lost ownership before its first prompt"), {
    code: STAGED_LAUNCH_AUTHORITY_LOST_CODE,
  });
}

export class StructuredTranscriptMaterializationError extends Error {
  constructor(timeoutMs: number) {
    super(`structured spawn startup reached its ${timeoutMs}ms durable setup bound without a readable transcript`);
    this.name = "StructuredTranscriptMaterializationError";
  }
}

function structuredTranscriptIsReadable(artifactPath: string): boolean {
  let descriptor: number | null = null;
  try {
    const stat = fs.statSync(artifactPath);
    if (!stat.isFile() || stat.size === 0) return false;
    descriptor = fs.openSync(artifactPath, "r");
    const maxValidationBytes = 8 * 1024 * 1024;
    const length = Math.min(stat.size, maxValidationBytes);
    const buffer = Buffer.allocUnsafe(length);
    if (fs.readSync(descriptor, buffer, 0, length, 0) !== length) return false;
    const text = buffer.toString("utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as unknown;
        if (record && typeof record === "object" && !Array.isArray(record)) return true;
      } catch {
        // The writer may still be appending its first record; the next poll retries it.
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

async function waitForStructuredSessionMaterialization(
  host: SpawnedStructuredHost,
  artifactPath: string,
  clientMessageId: string,
  options: {
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    timeoutMs: number;
    requireDeliveryEvidence?: boolean;
  },
): Promise<void> {
  const requireDeliveryEvidence = options.requireDeliveryEvidence === true;
  const deadline = options.now() + options.timeoutMs;
  let lastEvidence: SessionMaterializationEvidence | null = null;
  for (;;) {
    const evidence = host.sessionMaterializationEvidence
      ? await host.sessionMaterializationEvidence(clientMessageId)
      : requireDeliveryEvidence
        ? { state: "unavailable" as const, reason: "structured host provides no delivery materialization evidence" }
        : { state: "materialized" as const };
    if (evidence.state === "failed") throw new StructuredSessionMaterializationError(evidence.reason);
    if (requireDeliveryEvidence && evidence.state === "unavailable") {
      throw new StructuredSessionMaterializationError(evidence.reason);
    }
    lastEvidence = evidence;
    if (evidence.state === "materialized" && structuredTranscriptIsReadable(artifactPath)) return;
    if (!requireDeliveryEvidence && evidence.state === "unavailable" && structuredTranscriptIsReadable(artifactPath)) return;
    const remaining = deadline - options.now();
    if (remaining <= 0) {
      if (lastEvidence.state === "absent") {
        throw new StructuredSessionMaterializationError(
          `${lastEvidence.reason}; startup reached its ${options.timeoutMs}ms durable setup bound`,
        );
      }
      if (lastEvidence.state === "unavailable") {
        throw new StructuredSessionMaterializationError(
          `structured spawn startup reached its ${options.timeoutMs}ms durable setup bound while session evidence was unavailable: ${lastEvidence.reason}`,
        );
      }
      throw new StructuredTranscriptMaterializationError(options.timeoutMs);
    }
    await options.sleep(Math.min(INITIAL_MESSAGE_POLL_MS, remaining));
  }
}

const STALE_SPAWN_PROCESS_REAP_ATTEMPTS = 20;
const STALE_SPAWN_PROCESS_REAP_POLL_MS = 25;

/** Reaps the detached engine group only while PID and start identity still
    match the staged host. A missing or recycled target already counts as gone;
    an unverifiable identity stays untouched. */
async function terminateVerifiedStructuredSpawnProcess(expected: ProcessIdentity): Promise<boolean> {
  if (expected.pid === process.pid || expected.startIdentity === null) return false;
  const matches = () => procBackend.processIdentity(expected.pid) === expected.startIdentity;
  if (!matches()) return true;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const withdraw = recordHostStop(expected, signal, "stale-structured-spawn-reap");
    if (!matches()) { withdraw?.(); return true; }
    if (!signalProcessGroup(expected.pid, signal)) {
      try { process.kill(expected.pid, signal); }
      catch { withdraw?.(); return !matches(); }
    }
    for (let attempt = 0; attempt < STALE_SPAWN_PROCESS_REAP_ATTEMPTS; attempt += 1) {
      if (!matches()) return true;
      if (attempt + 1 < STALE_SPAWN_PROCESS_REAP_ATTEMPTS) {
        await new Promise<void>((resolve) => setTimeout(resolve, STALE_SPAWN_PROCESS_REAP_POLL_MS));
      }
    }
  }
  return !matches();
}

function structuredSpawnFailureReason(error: unknown): string {
  const deferral = roleMemoryDeferralReason(error);
  if (deferral) return deferral;
  if (isRuntimeHostTransportFailure(error)) {
    return supervisedRuntimeHostUnavailableReason("structured spawn runtime host");
  }
  const message = error instanceof Error ? error.message : "structured spawn failed";
  return hardenedRedact(message).replace(/\s+/g, " ").trim().slice(0, DELIVERY_REASON_LIMIT) || "structured spawn failed";
}

function admissionTransportReason(error: unknown): string {
  return hardenedRedact(error instanceof Error ? error.message : "runtime admission unavailable")
    .replace(/\s+/g, " ").trim().slice(0, 240);
}

function runtimeEntryStatus(session: RuntimeSession): "dead" | "live" | "idle" {
  if (session.host === "dead" || session.host === "unhosted") return "dead";
  if (runtimeControlFacts(session).open) return "live";
  return "idle";
}

function failedOperationReason(operation: RuntimeOperationResult | null, subject: string): string | null {
  const status = operation?.receipt.status;
  if (!status || !INITIAL_MESSAGE_FAILED.has(status)) return null;
  return operation.receipt.reason ?? `${subject} ended as ${status}`;
}

function reconciledInitialMessage(
  receipt: SpawnReceipt,
  status: string | undefined,
  runtimeDelivered: boolean,
): "pending" | "queued" | "delivered" | "failed" {
  if (receipt.state === "failed" || (status !== undefined && INITIAL_MESSAGE_FAILED.has(status))) return "failed";
  if (runtimeDelivered || receipt.state === "completed") return "delivered";
  if (status === "queued" || status === "pending" || status === "delivering") return "queued";
  return "pending";
}

/* Both first-message writes wait for the lock off the loop
   (docs/design/delivery-progress-and-drain.md, C2). Refused, the reservation
   stays as it was: the queue's terminal projection or the sweep settles a
   delivered one from the journal, and a claimed one is already uncertain. */
async function settleInitialMessageReservation(registry: AgentRegistry, launchId: string): Promise<void> {
  const clientMessageId = `spawn_${launchId}`;
  const reservation = registryRowsMatching(registry.readOnlySnapshot(), "heldDeliveries", "clientMessageId", clientMessageId)
    .find((delivery) => delivery.clientMessageId === clientMessageId);
  if (reservation && reservation.state !== "delivered") {
    await registry.deliveryWrite({ label: "delivery.settle", operationId: reservation.command.operationId },
      () => registry.recordDeliveryOutcome(reservation.id, "delivered"));
  }
}

async function markInitialMessageTimeout(registry: AgentRegistry, launchId: string, error: StructuredInitialMessageTimeoutError): Promise<void> {
  const clientMessageId = `spawn_${launchId}`;
  const reservation = registryRowsMatching(registry.readOnlySnapshot(), "heldDeliveries", "clientMessageId", clientMessageId)
    .find((delivery) => delivery.clientMessageId === clientMessageId);
  if (reservation && reservation.state !== "delivered") {
    await registry.deliveryWrite({ label: "delivery.settle", operationId: reservation.command.operationId },
      () => registry.recordDeliveryOutcome(reservation.id, "delivery-uncertain", error.message));
  }
}

export async function waitForStructuredInitialMessage(
  client: RuntimeHostClient,
  operationId: string,
  options: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    timeoutMs?: number;
    pollMs?: number;
  } = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? INITIAL_MESSAGE_TIMEOUT_MS;
  const pollMs = options.pollMs ?? INITIAL_MESSAGE_POLL_MS;
  const deadline = now() + timeoutMs;
  let lastStatus: string | undefined;
  let lastReadError: string | null = null;
  for (;;) {
    let operation: Awaited<ReturnType<RuntimeHostClient["operationStatus"]>> = null;
    try {
      operation = await client.operationStatus(operationId, { currentRetryLeaf: true });
      lastStatus = operation?.receipt.status ?? lastStatus;
      lastReadError = null;
    } catch (error) {
      lastReadError = error instanceof Error ? error.message : "runtime status read failed";
    }
    const status = operation?.receipt.status ?? lastStatus;
    if (status && INITIAL_MESSAGE_DELIVERED.has(status)) return;
    if (status && INITIAL_MESSAGE_FAILED.has(status)) {
      throw new Error(operation?.receipt.reason ?? `structured initial message ended as ${status}`);
    }
    if (now() >= deadline) {
      if (lastReadError) {
        throw new StructuredInitialMessageTimeoutError(`structured initial message status remained unavailable for ${timeoutMs}ms: ${lastReadError}`);
      }
      throw new StructuredInitialMessageTimeoutError(`structured initial message remained ${status ?? "pending"} for ${timeoutMs}ms`);
    }
    await sleep(Math.min(pollMs, deadline - now()));
  }
}

async function structuredSpawnEffectForLaunch(
  client: RuntimeHostClient,
  launchId: string,
  assertActive?: () => void,
): Promise<Record<string, unknown> | null> {
  let afterEventSeq = 0;
  while (true) {
    const batch = await client.effectBatch(["runtime.spawn"], afterEventSeq);
    assertActive?.();
    for (const effect of batch) {
      if (effect.payload.operationId === launchId) return effect.payload;
    }
    if (batch.length < 100) return null;
    const next = Math.max(...batch.map((effect) => effect.eventSeq));
    if (!Number.isSafeInteger(next) || next <= afterEventSeq) {
      throw new Error("structured spawn replay effect page did not advance");
    }
    afterEventSeq = next;
  }
}

interface LaunchReapOptions {
  assertActive?: () => void;
  recoveryFence?: (file: RegistryFile, receipt: SpawnReceipt) => boolean;
  /** The launch operation's journal status as last read, null when unread.
      Only a non-terminal status is failed, and an unread one only when
      `failUnreadOperation` says so. */
  spawnStatus: string | null;
  failUnreadOperation?: boolean;
  releaseHost?: (key: SessionKey) => Promise<boolean>;
  terminateHostProcess?: (expected: ProcessIdentity) => Promise<boolean>;
}

/**
 * Fails one launch and retires what it started: the terminal receipt is
 * claimed first, so a concurrent completion or same-key successor wins
 * atomically and this caller never releases a host it no longer owns; then
 * the runtime operation is failed, and the registered host is released or,
 * failing that, the recorded process is stopped while the row still names it.
 */
async function failStructuredLaunchAndReap(
  launchId: string,
  registry: AgentRegistry,
  client: RuntimeHostClient,
  reason: string,
  options: LaunchReapOptions,
): Promise<{ claimed: boolean; receipt: SpawnReceipt | null }> {
  options.assertActive?.();
  const failure = await registry.failStructuredSpawnOffLoop(launchId, reason, {
    recoveryFence: (file, receipt) => {
      // Lock admission can yield after the evidence read. A retired release
      // must not turn its cancelled observation into a terminal launch.
      options.assertActive?.();
      return options.recoveryFence?.(file, receipt) ?? true;
    },
  });
  if (!failure.claimed) {
    const receipt = failure.receipt ?? registry.spawnReceipt(launchId) ?? null;
    if (receipt?.state === "failed" || receipt?.state === "completed") {
      // Another admission path may already have written the terminal spawn
      // receipt. Its exact launch marker still fences an idle projection that
      // the winning path could not reap; release only while that marker holds.
      if (receipt.state === "failed" && receipt.transport === "structured" && receipt.key) {
        const entry = startupHostSnapshot(registry, receipt.key).entries[sessionKeyId(receipt.key)];
        if (entry?.structuredHostOperationId === launchId) {
          try {
            await (options.releaseHost ?? releaseStructuredDeliveryHost)(receipt.key);
            const latest = registry.spawnReceipt(launchId);
            const currentEntry = startupHostSnapshot(registry, receipt.key).entries[sessionKeyId(receipt.key)];
            if (latest?.state === "failed" && latest.conversationId === receipt.conversationId
              && currentEntry?.structuredHostOperationId !== launchId) {
              await settleHostlessSessionProjections(receipt.conversationId, launchId);
            }
          } catch (error) {
            spawnDiagnosticErrorFor(receipt.clientAttemptId, "[spawn] terminal launch projection release failed", {
              launchId, error: structuredSpawnFailureReason(error),
            });
          }
        }
      }
      if (receipt.state === "failed") {
        // A failed receipt can be written before its journal operation settles.
        // A concurrent completed receipt belongs to the successful caller; its
        // normal reconciliation owns the operation transition.
        let operation: RuntimeOperationResult | null = null;
        let message: RuntimeOperationResult | null = null;
        let runtime: RuntimeSnapshot | null = null;
        let messageEvidenceAvailable = true;
        try { operation = await client.operationStatus(launchId); }
        catch { /* Keep the terminal operation unresolved without read proof. */ }
        try { message = await client.operationStatus(`spawn_message_${launchId}`, { currentRetryLeaf: true }); }
        catch { messageEvidenceAvailable = false; }
        try { runtime = await client.snapshot(); }
        catch { /* The settlement helper retains uncertainty without a snapshot. */ }
        await settleTerminalStructuredSpawnOperation(launchId, registry, client, operation, message, runtime,
          options.assertActive ?? (() => {}), messageEvidenceAvailable);
      }
    }
    return { claimed: false, receipt };
  }
  const spawnStatus = options.spawnStatus;
  if ((spawnStatus === null && options.failUnreadOperation)
    || spawnStatus === "pending" || spawnStatus === "queued" || spawnStatus === "delivering") {
    try {
      await client.transitionOperation(launchId, "failed", { reason });
    } catch (error) {
      spawnDiagnosticErrorFor(failure.receipt?.clientAttemptId, "[spawn] runtime operation failure did not settle during reconciliation", {
        launchId,
        error: structuredSpawnFailureReason(error),
      });
    }
  }
  const cleanup = failure.cleanup;
  if (cleanup) {
    let released = false;
    const entryBeforeRelease = startupHostSnapshot(registry, cleanup.key).entries[sessionKeyId(cleanup.key)];
    if (cleanup.releaseRegisteredHost && entryBeforeRelease?.structuredHostOperationId === launchId) {
      try {
        released = await (options.releaseHost ?? releaseStructuredDeliveryHost)(cleanup.key);
      } catch (error) {
        spawnDiagnosticErrorFor(failure.receipt?.clientAttemptId, "[spawn] registered host release failed during reconciliation", {
          launchId,
          error: structuredSpawnFailureReason(error),
        });
      }
    }
    if (!released && cleanup.process) {
      const entryBeforeTermination = startupHostSnapshot(registry, cleanup.key).entries[sessionKeyId(cleanup.key)];
      const stillOwned = cleanup.releaseRegisteredHost
        ? entryBeforeTermination?.structuredHostOperationId === launchId
        : entryBeforeTermination?.structuredHostOperationId == null
          && entryBeforeTermination.artifactPath === failure.receipt?.artifactPath
          && entryBeforeTermination.status === "dead"
          && entryBeforeTermination.claimOwner === null;
      if (stillOwned) {
        try {
          const terminated = await withHostStopOrigin({ path: "stale-structured-spawn-reap", operationId: launchId }, () => (options.terminateHostProcess ?? terminateVerifiedStructuredSpawnProcess)(cleanup.process!));
          if (!terminated && cleanup.process.pid !== process.pid) {
            spawnDiagnosticErrorFor(failure.receipt?.clientAttemptId, "[spawn] staged host termination remained unconfirmed", {
              launchId,
              pid: cleanup.process.pid,
            });
          }
        } catch (error) {
          spawnDiagnosticErrorFor(failure.receipt?.clientAttemptId, "[spawn] staged host termination failed during reconciliation", {
            launchId,
            error: structuredSpawnFailureReason(error),
          });
        }
      }
    }
    if (cleanup.releaseRegisteredHost && failure.receipt?.state === "failed") {
      const latest = registry.spawnReceipt(launchId);
      if (latest?.state === "failed" && latest.conversationId === failure.receipt.conversationId) {
        await settleHostlessSessionProjections(latest.conversationId, launchId);
      }
    }
  }
  return { claimed: true, receipt: registry.spawnReceipt(launchId) ?? null };
}

/** Delivery settlement can fail the launch in the registry without reaching
 * the runtime journal. Finish that original operation, including after its
 * placeholder became unhosted. This is evidence-only: never replay a spawn or
 * release a writer on the strength of an old failed receipt.
 */
async function settleTerminalStructuredSpawnOperation(
  launchId: string,
  registry: AgentRegistry,
  client: RuntimeHostClient,
  operation: RuntimeOperationResult | null,
  message: RuntimeOperationResult | null,
  runtime: Pick<RuntimeSnapshot, "sessions"> | null,
  assertActive: () => void,
  messageEvidenceAvailable = true,
): Promise<void> {
  assertActive();
  const fresh = registry.spawnRecoverySnapshot([launchId]);
  const receipt = fresh.receipts[launchId];
  if (!receipt || (receipt.state !== "failed" && receipt.state !== "completed") || receipt.transport === "tmux" || !operation
    || operation.receipt.operationId !== launchId
    || operation.receipt.kind !== "spawn"
    || operation.receipt.conversationId !== receipt.conversationId
    || !["pending", "queued", "delivering"].includes(operation.receipt.status)) return;
  const messageId = `spawn_message_${launchId}`;
  const delivery = registry.deliverySnapshotForOperation(messageId);
  const owner = delivery.deliveryOperationOwners[messageId];
  const matchingOwner = owner?.conversationId === receipt.conversationId ? owner : null;
  const attemptedWithoutLossProof = Object.values(delivery.heldDeliveries).some(row =>
    row.conversationId === receipt.conversationId && row.attempts > 0 && matchingOwner?.terminalDisposition !== "lost");
  const entry = receipt.key ? fresh.entries[sessionKeyId(receipt.key)] : null;
  const session = runtime?.sessions.find(candidate => candidate.conversationId === receipt.conversationId);
  const uncertain = !messageEvidenceAvailable || runtime === null || operation.receipt.status === "delivering"
    || message?.receipt.status === "delivering" || message?.receipt.status === "uncertain" || message?.receipt.status === "interrupted"
    || (message !== null && INITIAL_MESSAGE_DELIVERED.has(message.receipt.status))
    || (matchingOwner !== null && matchingOwner.terminalDisposition !== "lost")
    || attemptedWithoutLossProof
    || Boolean(entry?.claimOwner || entry?.structuredHost?.process || entry?.status === "live")
    || Boolean(entry?.structuredTerminationSurvivors?.some(identity => processIdentityStatus(identity) !== "dead"))
    || session?.host === "hosted" || session?.host === "recovering";
  const status = receipt.state === "completed" ? "delivered" : uncertain ? "uncertain" : "failed";
  try {
    await client.transitionOperation(launchId, status, {
      reason: status === "delivered" ? null : uncertain ? "launch setup ended; whether its first prompt reached the agent is unverified"
        : (receipt.error ?? "structured spawn failed before runtime acknowledgement").slice(0, 240),
    }, { fromStatuses: [operation.receipt.status] });
    assertActive();
  } catch (error) {
    assertActive();
    // A concurrent completion, or a committed transition with a lost reply,
    // wins. An unreadable or still-open operation keeps its repair obligation.
    const latest = await client.operationStatus(launchId);
    assertActive();
    if (latest?.receipt.operationId === launchId && latest.receipt.kind === "spawn"
      && latest.receipt.conversationId === receipt.conversationId
      && !["pending", "queued", "delivering"].includes(latest.receipt.status)) return;
    throw error;
  }
}

export async function reconcileStructuredSpawnReplay(
  launchId: string,
  registry: AgentRegistry,
  client: RuntimeHostClient,
  options: {
    now?: () => number;
    timeoutMs?: number;
    releaseHost?: (key: SessionKey) => Promise<boolean>;
    terminateHostProcess?: (expected: ProcessIdentity) => Promise<boolean>;
    drainError?: (conversationId: string) => string | null;
    /** One startup pass may share historical identity evidence across failed
        receipts. Pending launches always read fresh state below. Live writer
        claims are still merged atomically by recoverStructuredSpawnFromEvidence. */
    failedReceiptSnapshot?: () => Promise<RuntimeSnapshot>;
    signal?: AbortSignal;
    assertActive?: () => void;
  } = {},
): Promise<SpawnReceipt & { initialMessage: "pending" | "queued" | "delivered" | "failed" }> {
  const assertActive = () => { options.signal?.throwIfAborted(); options.assertActive?.(); };
  assertActive();
  if (options.signal) client = withRuntimeRecoveryReads(client, options.signal);
  const evidenceOrNull = async <T>(read: Promise<T>): Promise<T | null> => {
    try { return await read; }
    catch (error) {
      assertActive();
      if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
      return null;
    } finally { assertActive(); }
  };
  const current = registry.spawnRecoverySnapshot([launchId]).receipts[launchId];
  if (!current) throw new Error("unknown spawn receipt");
  if (stagedLaunchRecovery(current)) {
    const recovered = await recoverStagedStructuredLaunch(launchId, registry, client, {
      now: options.now,
      assertActive,
      reap: { releaseHost: options.releaseHost, terminateHostProcess: options.terminateHostProcess, assertActive },
    });
    assertActive();
    return { ...recovered, initialMessage: recovered.state === "completed" ? "delivered" : "queued" };
  }
  if (current.state === "completed") {
    const operation = await evidenceOrNull(client.operationStatus(launchId));
    await settleTerminalStructuredSpawnOperation(launchId, registry, client, operation, null, null, assertActive);
    return { ...current, initialMessage: "delivered" };
  }
  if (current.state === "conflicted") {
    return { ...current, initialMessage: "failed" };
  }
  let spawnStatusAvailable = true;
  let initialMessageStatusAvailable = true;
  const [initialOperation, spawnOperation, runtime] = await Promise.all([
    evidenceOrNull(client.operationStatus(`spawn_message_${launchId}`, { currentRetryLeaf: true }).catch(error => {
      initialMessageStatusAvailable = false;
      throw error;
    })),
    evidenceOrNull(client.operationStatus(launchId, { currentRetryLeaf: true }).catch(error => {
      spawnStatusAvailable = false;
      throw error;
    })),
    evidenceOrNull(client.readSession
      ? client.readSession({ conversationId: current.conversationId }).then((session) => ({ sessions: session ? [session] : [] }))
      : current.state === "failed" && options.failedReceiptSnapshot
        ? options.failedReceiptSnapshot()
        : client.snapshot()),
  ]);
  assertActive();
  let operation = initialOperation;
  let effectHistoryUnavailable = false;
  if (!operation && current.state === "path-pending" && current.artifactPath) {
    const projectStartCurrent = projectStartSeatOperation(current.clientAttemptId)
      ? () => { assertActive(); assertProjectStartLaunch(current, registry); } : undefined;
    if (projectStartCurrent) {
      try { projectStartCurrent(); }
      catch { return { ...current, initialMessage: "pending" }; }
    }
    /* Effect history can be unavailable during the same runtime-journal outage
       this replay is meant to bound. Missing evidence remains unconfirmed so
       the normal deadline path can settle the placeholder retry-safely. */
    const effect = await evidenceOrNull(structuredSpawnEffectForLaunch(client, launchId, projectStartCurrent ?? assertActive).catch(error => {
      assertActive();
      effectHistoryUnavailable = true;
      throw error;
    }));
    assertActive();
    const prompt = typeof effect?.prompt === "string" ? effect.prompt : null;
    const imageRefs = parseStructuredImageRefs(effect?.images ?? [], 16);
    if (
      prompt !== null
      && imageRefs !== null
      && effect?.conversationId === current.conversationId
      && effect.cwd === current.cwd
      && (prompt.trim() || imageRefs.length)
    ) {
      const readmittedOrigin = spawnMessageOrigin(current, registry);
      const readmitted = await enqueueStructuredMessage({
        path: current.artifactPath,
        conversationId: current.conversationId,
        clientMessageId: `spawn_${launchId}`,
        operationId: `spawn_message_${launchId}`,
        launchId,
        text: prompt,
        imageRefs,
        admissionGuard: projectStartCurrent ?? assertActive,
        ...(readmittedOrigin ? { origin: readmittedOrigin } : {}),
      }, {
        client: () => client,
        registry: () => registry,
        enabled: () => true,
        ...(projectStartCurrent ? { authorizeBeforeWrite: projectStartCurrent } : {}),
      });
      assertActive();
      if (readmitted?.ok && readmitted.outcome !== "held") {
        operation = await evidenceOrNull(client.operationStatus(`spawn_message_${launchId}`, { currentRetryLeaf: true }));
      }
    }
  }
  const runtimeDelivered = Boolean(operation
    && operation.receipt.conversationId === current.conversationId
    && INITIAL_MESSAGE_DELIVERED.has(operation.receipt.status));
  const sessionMatches = runtime?.sessions.find((candidate) =>
    candidate.conversationId === current.conversationId
    && candidate.sessionKey.engine === current.engine
    && candidate.cwd === current.cwd
    && typeof candidate.artifactPath === "string"
    && (!current.key || sessionKeyId(candidate.sessionKey) === sessionKeyId(current.key))
    && (!current.artifactPath || candidate.artifactPath === current.artifactPath)) ?? null;
  const evidencePath = current.artifactPath ?? sessionMatches?.artifactPath ?? null;
  const transcriptMaterialized = Boolean(evidencePath
    && structuredTranscriptIsReadable(evidencePath));
  const transcriptDelivered = Boolean(evidencePath
    && hasUserAuthoredMessage(evidencePath, current.engine));
  /* A runtime delivery receipt establishes host acceptance. Session identity
     publication waits for transcript-backed persistence evidence. */
  if (transcriptDelivered || (runtimeDelivered && transcriptMaterialized)) {
    const evidence = sessionMatches ? {
      key: sessionMatches.sessionKey,
      artifactPath: sessionMatches.artifactPath!,
      cwd: current.cwd,
      accountId: current.accountId,
      launchProfile: current.launchProfile,
      status: runtimeEntryStatus(sessionMatches),
      host: null,
      structuredHost: isStructuredHostKind(sessionMatches.hostKind)
        ? {
          kind: sessionMatches.hostKind,
          endpoint: "runtime:reconciled",
          process: null,
          eventCursor: sessionMatches.revision,
          protocolVersion: null,
          writerClaimEpoch: 0,
          activeTurnRef: runtimeControlFacts(sessionMatches).turnId,
          pendingAttention: sessionMatches.attentionIds,
          activeFlags: [],
        }
        : null,
      claimEpoch: 0,
      claimOwner: null,
      pendingAction: null,
    } : undefined;
    const recovered = (await registry.deliveryWriteOrBusy({ label: "registry.recoverStructuredSpawnFromEvidence" }, registry.recoverStructuredSpawnFromEvidence.bind(registry, launchId, evidence)));
    if (recovered.kind === "settled") {
      await settleTerminalStructuredSpawnOperation(launchId, registry, client, spawnOperation, operation, runtime, assertActive);
      return { ...recovered.receipt, initialMessage: "delivered" };
    }
  }
  if (current.state === "failed") {
    if (!spawnStatusAvailable) throw new RuntimeHostUnavailableError("structured spawn operation evidence is unavailable");
    await settleTerminalStructuredSpawnOperation(launchId, registry, client, spawnOperation, operation, runtime, assertActive,
      initialMessageStatusAvailable);
    const receipt = registry.spawnRecoverySnapshot([launchId]).receipts[launchId] ?? current;
    return { ...receipt, initialMessage: receipt.state === "completed" ? "delivered" : "failed" };
  }
  const messageStatus = operation?.receipt.status;
  const runtimeSession = runtime?.sessions.find((candidate) => candidate.conversationId === current.conversationId
    && candidate.cwd === current.cwd
    && (!current.key || sessionKeyId(candidate.sessionKey) === sessionKeyId(current.key))) ?? null;
  const liveRuntimeSession = runtimeSession
    && (runtimeSession.host === "registering"
      || runtimeSession.host === "hosted"
      || runtimeSession.host === "recovering")
    ? runtimeSession
    : null;
  const operationStartedAt = operation ? Date.parse(operation.receipt.at) : Number.NaN;
  const stageStartedAt = current.hostSetupStartedAt ? structuredSetupStartedAt(current)
    : Number.isFinite(operationStartedAt) ? operationStartedAt : structuredSetupStartedAt(current);
  const ageMs = (options.now ?? Date.now)() - stageStartedAt;
  /* The five-minute ceiling is the spawn caller's durable setup contract. It
     covers host start, first-message delivery, and transcript publication as
     one bounded operation; the 30-second delivery-status poll is not reused as
     a session-creation verdict. */
  const timeoutMs = options.timeoutMs ?? STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS;
  let terminalReason = failedOperationReason(operation, "structured initial message")
    ?? failedOperationReason(spawnOperation, "structured spawn");
  if (!terminalReason && ageMs >= timeoutMs) {
    if (liveRuntimeSession && messageStatus === "queued") {
      const drainError = (options.drainError ?? structuredDeliveryLastError)(current.conversationId)
        ?? operation?.receipt.reason
        ?? `no delivery drain error was recorded before the ${timeoutMs}ms deadline`;
      terminalReason = `first message never drained: ${drainError}`;
    } else if (runtimeDelivered) {
      terminalReason = `structured spawn startup reached its ${timeoutMs}ms durable setup bound with no readable transcript after confirmed first-message delivery`;
    } else if (liveRuntimeSession) {
      terminalReason = `structured spawn durable setup remained incomplete for ${timeoutMs}ms`;
    } else if (effectHistoryUnavailable) {
      terminalReason = `structured spawn runtime effect history remained unavailable for ${timeoutMs}ms`;
    } else if (runtime) {
      terminalReason = `structured spawn runtime snapshot has no session after ${timeoutMs}ms`;
    } else {
      terminalReason = `structured spawn durable setup remained unconfirmed for ${timeoutMs}ms`;
    }
  }
  if (terminalReason) {
    const failure = await failStructuredLaunchAndReap(launchId, registry, client, terminalReason.slice(0, 240), {
      spawnStatus: spawnOperation?.receipt.status ?? null,
      releaseHost: options.releaseHost,
      terminateHostProcess: options.terminateHostProcess,
      assertActive,
    });
    if (!failure.claimed) {
      const settled = failure.receipt ?? current;
      return {
        ...settled,
        initialMessage: settled.state === "completed" ? "delivered" : "failed",
      };
    }
    return { ...(failure.receipt ?? current), initialMessage: "failed" };
  }
  const receipt = registry.spawnRecoverySnapshot([launchId]).receipts[launchId] ?? current;
  return {
    ...receipt,
    initialMessage: reconciledInitialMessage(receipt, messageStatus, runtimeDelivered),
  };
}

/* Foreground setup and the reaper share one five-minute ceiling. Transcript
   publication belongs to that complete startup contract; the shorter
   first-message status poll has no authority over session materialization. */
export const STALE_STRUCTURED_SPAWN_TIMEOUT_MS = STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS;
export const STALE_STRUCTURED_SPAWN_ACTUATION_CAP = 50;
// A position in the active outbox, never a cache of terminal launch history.
// One registry owns one cursor; restarting safely starts from the first page.
const terminalSpawnOperationCursors = new WeakMap<AgentRegistry, number>();
const spawnWaitCursors = new WeakMap<AgentRegistry, string>();

// A page full of due waits in one project must leave other projects a turn.
// The cursor is only a scheduling hint. Each pass still claims a durable receipt.
function* openSpawnPage(registry: AgentRegistry, paged: boolean) {
  const after = spawnWaitCursors.get(registry);
  spawnWaitCursors.delete(registry);
  if (paged) {
    yield* registry.reaperOpenSpawnReceipts(after);
    if (after) for (const receipt of registry.reaperOpenSpawnReceipts()) {
      if (receipt.launchId > after) break;
      yield receipt;
    }
  } else {
    const receipts = registry.openSpawnReceipts();
    const start = after ? receipts.findIndex(item => item.launchId === after) + 1 : 0;
    for (let i = 0; i < receipts.length; i++) yield receipts[(start + i) % receipts.length]!;
  }
}

function queuedPinnedSpawnForReceipt(receipt: SpawnReceipt): NonNullable<SpawnReceipt["queuedPinnedSpawn"]> | null {
  const queued = receipt.queuedPinnedSpawn;
  const recoverableTransportState = receipt.transport === "structured"
    ? receipt.state === "starting" && !receipt.key && !receipt.pane
    : receipt.transport === "tmux"
      && !receipt.key
      && ((receipt.state === "starting" && !receipt.pane)
        || ((receipt.state === "pane-bound" || receipt.state === "host-verified") && Boolean(receipt.pane)));
  return recoverableTransportState
    && receipt.purpose === "launch"
    && (receipt.accountPin || (receipt.transport === "structured" && Boolean(queued?.admissionDeadlineAt)))
    && Boolean(receipt.accountId)
    && queued?.accountId === receipt.accountId
    && queued.spec.engine === receipt.engine
    && queued.spec.cwd === receipt.cwd
    ? queued
    : null;
}

export interface StructuredSpawnRecoveryOptions {
  signal?: AbortSignal;
  /** Boot leaves terminal reporting to the controller's bounded repair pass. */
  repairFailures?: boolean;
  /** Startup reconciles receipts; the controller owns full queued host setup. */
  actuateQueuedSpawns?: boolean;
  reportProgress?: (progress: { examined: number; total: number; completed: number; deferred: number }) => void | Promise<void>;
  assertActive?: () => void;
  now?: () => number;
  timeoutMs?: number;
  actuationCap?: number;
  resolveSpawnAccount?: (engine: "claude" | "codex" | "copilot" | "antigravity", accountId: string | null) => AccountContext;
  resolvePinnedSpawnAdmission?: (engine: "claude" | "codex" | "copilot" | "antigravity", account: AccountContext) => Promise<SpawnAccountAdmission>;
  spawnStructuredConversation?: typeof spawnStructuredConversation;
  publishFilesRevision?: typeof publishFilesRevision;
  /** Recovery-only override for isolated admission fixtures. */
  curationSources?: SeatTickSources;
}

async function curatorReceiptAdmission(receipt: SpawnReceipt, registry: AgentRegistry, sources?: SeatTickSources): Promise<() => void> {
  if (receipt.agentRole !== "curator") return () => {};
  const [{ curatorRecoveryGuard }, { defaultSeatTickAdmissionSources }] = await Promise.all([
    import("@/lib/memory/curation/admission"), import("@/lib/monitor/seatTickAdmissionSources"),
  ]);
  return curatorRecoveryGuard(receipt.conversationId, {
    ...(sources ?? defaultSeatTickAdmissionSources()), registry: () => registry,
  });
}

const RETIRED_TERMINAL_TRANSPORT_REASON = "this launch was recorded for the removed terminal transport; launch it again";

async function failQueuedPinnedSpawn(
  registry: AgentRegistry,
  receipt: SpawnReceipt,
  reason: string,
): Promise<SpawnReceipt> {
  if (receipt.transport === "structured") {
    return (await registry.failStructuredSpawnOffLoop(receipt.launchId, reason, receipt.queuedPinnedSpawn?.admissionDeadlineAt ? {
      recoveryFence: (_file, current) => current.state === "starting" && !current.key && !current.pane
        && (receipt.admissionOwner ? Boolean(current.admissionOwner
          && sameRecordedProcessIdentity(receipt.admissionOwner, current.admissionOwner)) : !current.admissionOwner),
    } : {})).receipt ?? receipt;
  }
  await registry.failSpawnOffLoop(receipt.launchId, reason);
  return registry.spawnReceipt(receipt.launchId) ?? receipt;
}

async function actuateQueuedPinnedSpawn(
  registry: AgentRegistry,
  client: RuntimeHostClient | null,
  receipt: SpawnReceipt,
  options: StructuredSpawnRecoveryOptions,
): Promise<SpawnReceipt> {
  const queued = queuedPinnedSpawnForReceipt(receipt);
  const diskCleaner = receipt.agentRole === "cleaner" && receipt.launchProfile.agentMemoryRoleParams?.mode === "disk";
  const scheduledCleaner = diskCleaner && typeof receipt.scheduledCleanerRunId === "string";
  const cleanerAttemptActive = () => scheduledCleaner && typeof receipt.clientAttemptId === "string"
    && receipt.scheduledCleanerRunId === receipt.clientAttemptId
    && cleanerAttemptMayStart(receipt.clientAttemptId, (options.now ?? Date.now)());
  const admittedAuthority = readHotStateAuthority(path.dirname(registry.filename));
  const assertActive = () => {
    options.signal?.throwIfAborted();
    options.assertActive?.();
    if (scheduledCleaner && activeDrain()) throw new Error("disk cleaner launch held by update drain");
    if (scheduledCleaner && !cleanerAttemptActive()) {
      throw new Error("disk cleaner run expired before queued host actuation");
    }
    const authority = readHotStateAuthority(path.dirname(registry.filename));
    if (!viewerReleaseOwnsTraffic() || authority?.mode === "fencing"
      || authority?.epoch !== admittedAuthority?.epoch || authority?.releaseRevision !== admittedAuthority?.releaseRevision) {
      throw new Error("queued launch lost Viewer release authority");
    }
  };
  if (scheduledCleaner && !cleanerAttemptActive()) {
    return failQueuedPinnedSpawn(registry, receipt, "disk cleaner run expired before queued host actuation");
  }
  if (scheduledCleaner && activeDrain()) return receipt;
  assertActive();
  const currentTime = (options.now ?? Date.now)();
  if (!queued || Date.parse(queued.retryAt) > currentTime) return receipt;
  if (!ownerRelaySpawnAuthorized(receipt.clientAttemptId))
    return failQueuedPinnedSpawn(registry, receipt, "owner relay queued launch authorization revoked");
  let curatorAuthorize: () => void;
  try {
    curatorAuthorize = await curatorReceiptAdmission(receipt, registry, options.curationSources);
    assertActive();
    curatorAuthorize();
  } catch (error) {
    assertActive();
    return failQueuedPinnedSpawn(registry, receipt, structuredSpawnFailureReason(error));
  }
  /* A launch queued by a release that hosted agents in terminal panes names a
     transport no release has. It ends here, unclaimed, with a reason the
     operator can act on; nothing is started. */
  if (receipt.transport === "tmux") return failQueuedPinnedSpawn(registry, receipt, RETIRED_TERMINAL_TRANSPORT_REASON);
  const admissionClaim = await registry.deliveryWriteOrBusy({ label: "registry.claimStartingStructuredSpawn" }, registry.claimStartingStructuredSpawn.bind(registry, receipt.launchId));
  if (!admissionClaim.claimed || !admissionClaim.receipt.admissionOwner) return admissionClaim.receipt;
  const releaseIfCancelled = async () => {
    try { assertActive(); }
    catch (error) {
      await registry.deliveryWrite({ label: "spawn.queued-cancel", operationId: receipt.launchId }, () =>
        registry.releaseSpawnActuation(receipt.launchId, admissionClaim.receipt.admissionOwner!));
      throw error;
    }
  };
  const claimedQueue = queuedPinnedSpawnForReceipt(admissionClaim.receipt);
  if (!claimedQueue) {
    return failQueuedPinnedSpawn(registry, admissionClaim.receipt, "queued pinned spawn lost its durable admission payload");
  }
  /* This is the receipt's first execution: the queue held it before any
     process existed. Its task membership (#1586) is a prerequisite of that
     execution the same way it is at reservation — a receipt queued before the
     rule, or whose task was deleted while it waited, is bound now, and a store
     that cannot record the membership fails the launch instead of starting an
     agent outside every task. */
  try {
    await registry.admitRecoveredLaunch(admissionClaim.receipt);
  } catch (error) {
    await releaseIfCancelled();
    return failQueuedPinnedSpawn(registry, admissionClaim.receipt, structuredSpawnFailureReason(error));
  }
  await releaseIfCancelled();
  let account: AccountContext;
  let admission: SpawnAccountAdmission;
  try {
    const launchAccountId = claimedQueue.launchAccountId ?? claimedQueue.accountId;
    account = (options.resolveSpawnAccount
      ?? ((engine, accountId) => accountManager.resolveSpawn(engine, accountId)))(receipt.engine, launchAccountId);
    if (account.engine !== receipt.engine || account.accountId !== launchAccountId) {
      throw new Error("queued pinned spawn resolved a different account");
    }
    admission = claimedQueue.admissionDeadlineAt
      ? { kind: "admissible", basis: "current", stale: false, retryAt: null }
      : await (options.resolvePinnedSpawnAdmission ?? resolvePinnedSpawnAdmission)(receipt.engine, account);
  } catch (error) {
    await releaseIfCancelled();
    try { curatorAuthorize(); }
    catch (curationError) { error = curationError; }
    return failQueuedPinnedSpawn(registry, admissionClaim.receipt, structuredSpawnFailureReason(error));
  }
  await releaseIfCancelled();
  try { curatorAuthorize(); }
  catch (error) { return failQueuedPinnedSpawn(registry, admissionClaim.receipt, structuredSpawnFailureReason(error)); }
  if (admission.kind === "retry-at") {
    const nextRetryMs = Date.parse(admission.retryAt);
    if (!Number.isFinite(nextRetryMs) || nextRetryMs <= currentTime) {
      return failQueuedPinnedSpawn(registry, admissionClaim.receipt, "pinned account retry deadline did not advance");
    }
    const nextRetryAt = new Date(nextRetryMs).toISOString();
    const refreshed = (await registry.deliveryWriteOrBusy({ label: "registry.queuePinnedSpawn" }, registry.queuePinnedSpawn.bind(registry, receipt.launchId, {
      ...claimedQueue,
      retryAt: nextRetryAt,
    }, queuedPinnedSpawnTitle(claimedQueue.locale, nextRetryAt))));
    return refreshed.admissionOwner
      ? (await registry.deliveryWriteOrBusy({ label: "registry.releaseSpawnActuation" }, registry.releaseSpawnActuation.bind(registry, refreshed.launchId, refreshed.admissionOwner))).receipt
      : refreshed;
  }
  if (admission.kind === "unavailable") {
    return failQueuedPinnedSpawn(
      registry,
      admissionClaim.receipt,
      `pinned account is unavailable: ${admission.reason}`,
    );
  }
  if (!ownerRelaySpawnAuthorized(receipt.clientAttemptId))
    return failQueuedPinnedSpawn(registry, admissionClaim.receipt, "owner relay queued launch authorization revoked");
  let response: SpawnResponse | null = null;
  try {
    if (!client) {
      throw new Error(supervisedRuntimeHostUnavailableReason("structured spawn runtime host"));
    }
    assertActive();
    if (admissionClaim.receipt.workerProject || legacyQueuedWorker(admissionClaim.receipt)) {
      try {
        assertMemberLaunchAllowed(admissionClaim.receipt);
        if (admissionClaim.receipt.workerProject) assertWorkerDestination(admissionClaim.receipt);
        assertProactiveTaskExecution([...(receipt.failureReporting?.taskIds ?? []),
          ...proactiveConversationTaskIds([receipt.conversationId, receipt.parentConversationId], registry)]);
      } catch (error) {
        return failQueuedPinnedSpawn(registry, admissionClaim.receipt, structuredSpawnFailureReason(error));
      }
    }
    const admitted = await admitQueuedWorker(registry, admissionClaim.receipt, currentTime);
    if (admitted.workerHold || admitted.workerProject && !admitted.admissionOwner) return admitted;
    assertActive();
    response = await (options.spawnStructuredConversation ?? spawnStructuredConversation)({
      engine: receipt.engine,
      receipt: admitted,
      spec: admitted.queuedPinnedSpawn?.spec ?? claimedQueue.spec,
      account,
      ["prompt"]: claimedQueue.prompt,
      imageRefs: claimedQueue.imageRefs,
      registry,
      client,
      admissionActive: assertActive,
      // A queued launch has already spent its runtime-RPC admission attempt.
      // Keep that single-attempt policy separate from the custody writer's
      // bounded retry; the absolute queue deadline still caps both.
      ...(claimedQueue.admissionDeadlineAt ? { admissionRetryMs: 0 } : {}),
      authorize: () => {
        assertActive();
        if (!ownerRelaySpawnAuthorized(receipt.clientAttemptId))
          throw new Error("owner relay queued launch authorization revoked");
        curatorAuthorize();
      },
    });
  } catch (error) {
    const current = registry.spawnReceipt(receipt.launchId);
    if (current?.queuedPinnedSpawn && current.admissionOwner) {
      (await registry.deliveryWriteOrBusy({ label: "registry.releaseSpawnActuation" }, registry.releaseSpawnActuation.bind(registry, receipt.launchId, admissionClaim.receipt.admissionOwner)));
    }
    throw error;
  }
  assertActive();
  if (response?.path && receipt.accountId !== account.accountId) {
    const { recordActualSpawnAccountOffLoop } = await import("@/lib/agent/spawnAccountSettlement");
    assertActive();
    await recordActualSpawnAccountOffLoop(registry, admissionClaim.receipt, account.accountId, response.path);
    assertActive();
  }
  if (claimedQueue.parentArtifactPath && response?.path) {
    try {
      rememberHandoffChild(response.path, claimedQueue.parentArtifactPath);
      persistHandoffLineage();
    } catch (error) {
      spawnDiagnosticErrorFor(receipt.clientAttemptId, "[spawn] queued handoff lineage persistence failed", {
        launchId: receipt.launchId,
        conversationId: receipt.conversationId,
        error,
      });
    }
  }
  if (response?.path && client && fs.existsSync(response.path)) {
    try {
      await (options.publishFilesRevision ?? publishFilesRevision)(client);
    } catch (error) {
      spawnDiagnosticErrorFor(receipt.clientAttemptId, "[spawn] queued transcript materialization refresh failed", {
        launchId: receipt.launchId,
        conversationId: receipt.conversationId,
        error,
      });
    }
  }
  return registry.spawnReceipt(receipt.launchId) ?? admissionClaim.receipt;
}

/** A refusal whose code names the fence that stopped a marker settlement. */
export class SpawnMarkerSettlementRefused extends Error {
  constructor(readonly code: "owner-refused" | "authority-lost", message: string) { super(message); this.name = "SpawnMarkerSettlementRefused"; }
}

/** A bounded reason for a settlement error: the fence, runtime, admission or
    store that refused, and the first line of its message. */
export function spawnMarkerSettlementError(error: unknown): { code: string; message: string } {
  const message = (error instanceof Error ? error.message : String(error)).split("\n", 1)[0]!.slice(0, 240);
  const code = error instanceof SpawnMarkerSettlementRefused ? error.code
    : error instanceof RuntimeHostUnavailableError ? "runtime-refused"
      : error instanceof FileTransactionAdmissionError ? "release-fence-busy"
        : error instanceof StateStartupMutationRefused ? "owner-refused"
          : (error as { code?: unknown } | null)?.code === "SQLITE_BUSY" ? "store-busy"
            : error instanceof Error && error.name !== "Error" ? error.name : "error";
  return { code, message };
}

const staleMarkerCursor = new WeakMap<AgentRegistry, string>();
const lastStaleMarkerSkips = new WeakMap<AgentRegistry, Map<string, string>>();
const activeMarkerOperation = new Set(["pending", "queued", "delivering", "applying"]);

function staleSpawnMarkerRefusal(file: RegistryFile, key: string, receipt: SpawnReceipt): string | null {
  const entry = file.entries[key];
  if (!entry || entry.pendingAction !== "spawn" || (entry.status !== "dead" && entry.status !== "unhosted")
    || !receipt.key || sessionKeyId(receipt.key) !== key || entry.artifactPath !== receipt.artifactPath
    || entry.structuredHostOperationId !== receipt.launchId || receipt.transport !== "structured") return "owner-changed";
  if (entry.host || entry.structuredHost?.process || entry.claimOwner || receipt.queuedPinnedSpawn
    || receipt.pane || receipt.verifiedHost) return "live-owner";
  if (receipt.hostSetup?.phase === "executing" && !receipt.hostSetup.cleanupConfirmed && !receipt.hostSetup.processes.length) {
    return "unproven-process";
  }
  const identities = [entry.paneAgent, entry.hostExitProcess, entry.structuredHost?.exitProcess, entry.previousHostExit?.process,
    ...entry.pendingHostExits?.map(exit => exit.process) ?? [], ...entry.structuredTerminationSurvivors ?? [],
    receipt.admissionOwner, ...receipt.hostSetup?.processes ?? []];
  const boot = systemBootEpoch();
  if (identities.some(identity => identity && (!identity.startIdentity || !identity.bootEpoch
    || (identity.bootEpoch !== boot && !differentKernelBoot(identity.bootEpoch, boot))
    || processIdentityStatus(identity) !== "dead"))) return "unproven-process";
  if (entry.structuredHost?.signalDomain && entry.structuredHost.signalDomain.retired !== true) return "active-signal-domain";
  const ids = conversationIdsResolvingTo(file, resolveConversationAlias(file, receipt.conversationId));
  if (registryKeysMatchingBounded(file, "heldDeliveries", [
    { field: "conversationId", value: ids }, { field: "state", value: ["held", "assigned", "delivery-uncertain"] },
  ], 1).length || registryKeysMatchingBounded(file, "deliveryOperationOwners", [
    { field: "conversationId", value: ids }, { field: "custodyState", value: "pending" },
  ], 1).length) {
    return "outstanding-delivery";
  }
  return null;
}

function closedMarkerPipelines(file: RegistryFile, receipt: SpawnReceipt): string[] | null {
  const canonical = resolveConversationAlias(file, receipt.conversationId);
  const members = conversationIdsResolvingTo(file, canonical)
    .flatMap(id => (file.memberships[id] ?? []).filter(member => member.kind === "pipeline"));
  const ids = [...new Set(members.map(member => member.containerId))];
  if (!ids.length || receipt.retryClaim && !members.some(member =>
    member.stageId && receipt.retryClaim!.claimId === `${member.containerId}:${member.stageId}:${receipt.launchId}`)) return null;
  try {
    return ids.every(id => {
      const pipeline = findPipelineRecord(id);
      const state = pipeline && String(pipeline.state);
      return state === "completed" || state === "closed" || state === "failed" && Boolean(pipeline?.closedAt);
    }) ? ids : null;
  } catch { return null; }
}

function markerTranscriptStamp(pathname: string): string {
  try {
    const stat = fs.statSync(pathname, { bigint: true });
    return JSON.stringify([String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

/** The serving Viewer converges failed entry markers and closed staged
    launches in bounded batches. Dry run takes the same decisions without
    writer admission. Runtime and backup failures leave the marker pending. */
export async function settleStaleSpawnMarkers(
  registry: AgentRegistry,
  client: RuntimeHostClient | null,
  options: { apply: boolean; now?: () => number; limit?: number; afterKey?: string; journalPath?: string; assertActive?: () => void },
): Promise<{ key: string; group: "M1" | "M2" | "M3" | "other"; reason: string; detail?: string }[]> {
  const directory = path.dirname(registry.filename);
  assertStateStartupMutation(directory, "registry spawn marker settlement");
  // The operator's registry changes only in the serving Viewer. A sandboxed
  // state directory, which a test builds for itself, admits the same path.
  if (options.apply && isOperatorOwnedDirectory(directory) && (process.env.LLV_STATE_OWNER !== "viewer"
    || nextBuildPhase() || process.env.NODE_ENV === "test" || !stateMutationActivationOpen()
    || process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER === "1")) {
    throw new SpawnMarkerSettlementRefused("owner-refused", "spawn marker settlement requires the serving Viewer");
  }
  const authority = readHotStateAuthority(directory);
  const journalPath = options.journalPath ?? runtimeJournalPath();
  const journalIdentity = databaseFileIdentity(journalPath);
  const checkAuthority = () => {
    options.assertActive?.();
    if (!options.apply) return;
    const current = readHotStateAuthority(directory);
    if (!viewerReleaseOwnsTraffic() || activeDrain() || current?.mode === "fencing"
      || current?.epoch !== authority?.epoch || current?.releaseRevision !== authority?.releaseRevision
      || !journalIdentity || databaseFileIdentity(journalPath) !== journalIdentity || databaseSwapInProgress(journalPath)) {
      throw new SpawnMarkerSettlementRefused("authority-lost", "spawn marker settlement lost release or runtime journal authority");
    }
  };
  const now = options.now ?? Date.now;
  const limit = options.limit ?? STALE_STRUCTURED_SPAWN_ACTUATION_CAP;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > STALE_STRUCTURED_SPAWN_ACTUATION_CAP) throw new RangeError("invalid spawn marker batch size");
  const snapshot = await registry.prepareReadOnlySnapshot();
  const keys = [...startupStructuredHostKeys(snapshot)]
    .filter(key => {
      const entry = snapshot.entries[key];
      return entry?.pendingAction === "spawn" && (entry.status === "dead" || entry.status === "unhosted");
    }).sort();
  if (!keys.length) return [];
  const cursor = options.apply ? staleMarkerCursor.get(registry) : options.afterKey;
  const next = cursor === undefined ? 0 : keys.findIndex(key => key > cursor);
  if (next < 0 && !options.apply) return [];
  const offset = Math.max(0, next);
  const count = Math.min(limit, options.apply ? keys.length : keys.length - offset);
  const batch = [...keys.slice(offset, offset + count), ...keys.slice(0, Math.max(0, offset + count - keys.length))];
  const backups = path.join(directory, BACKUP_DIRECTORY);
  const backup = listBackups(backups, "agent-registry.sqlite")[0];
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  const open = (filename: string) => sqlite ? new sqlite.Database(filename, { readonly: true, create: false }) : null;
  const backupIdentity = backup && fs.lstatSync(backup.file, { throwIfNoEntry: false })?.isFile()
    && !fs.existsSync(`${backup.file}-wal`) ? databaseFileIdentity(backup.file) : null;
  const copy = backup && backupIdentity ? open(backup.file) : null;
  let journal: ReturnType<typeof open> = null;
  try {
    journal = journalIdentity ? open(journalPath) : null;
    const revision = Number(copy?.query<{ value: string }, []>("SELECT value FROM registry_meta WHERE key='revision'").get()?.value ?? NaN);
    const backupRow = copy?.query<{ value_json: string }, [string, string]>(
      "SELECT value_json FROM registry_records WHERE collection=? AND row_key=?");
    const proof = backupRow && backup && Number.isSafeInteger(revision)
      ? { name: backup.name, revision, row: (collection: RowCollection, key: string) => backupRow.get(collection, key)?.value_json ?? null }
      : null;
    const openOperation = journal?.query<{ open: number }, [string, string, string]>(`
      SELECT 1 AS open FROM operations WHERE (operation_id IN (?1, ?2) OR conversation_id=?3)
        AND json_extract(receipt_json,'$.status') IN ('pending','queued','delivering','applying') LIMIT 1`);
    const openEffect = journal?.query<{ open: number }, [string]>(`
      SELECT 1 AS open FROM outbox WHERE state='pending'
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.conversationId') END=? LIMIT 1`);
    const recordedOpen = (file: RegistryFile, receipt: SpawnReceipt) =>
      conversationIdsResolvingTo(file, resolveConversationAlias(file, receipt.conversationId))
        .some(id => openOperation?.get(receipt.launchId, `spawn_message_${receipt.launchId}`, id) || openEffect?.get(id));
    const rows: Awaited<ReturnType<typeof settleStaleSpawnMarkers>> = [];
    for (const key of batch) {
      options.assertActive?.();
      const entry = snapshot.entries[key]!;
      const launchId = entry.structuredHostOperationId;
      const receipt = launchId ? snapshot.receipts[launchId] : null;
      const group = receipt?.state === "path-pending" ? "M3"
        : receipt?.state === "failed" || receipt?.state === "conflicted" ? entry.status === "dead" ? "M1" : "M2" : "other";
      const decide = async (): Promise<string> => {
        if (!receipt || !launchId) return "missing-receipt";
        if (receipt.state === "completed") return "completed-receipt";
        if (group === "other") return "receipt-open";
        const refusal = staleSpawnMarkerRefusal(snapshot, key, receipt);
        if (refusal) return refusal;
        if (!proof) return "backup-unavailable";
        if (!registry.staleSpawnMarkerMatchesBackup(key, launchId, proof)) return "changed-since-backup";
        const scopes = new Map<string, string | null>();
        try {
          const scope = recordedAgentScope(entry.structuredHost);
          if (scope) scopes.set(scope.unit, scope.bootEpoch);
          const memory = entry.structuredHost?.memory?.unit;
          if (memory && !scopes.has(memory)) {
            if (!normalizeAgentScope({ unit: memory, bootEpoch: null })) return "unproven-unit";
            scopes.set(memory, null);
          }
          for (const [unit, boot] of scopes) {
            if (boot && differentKernelBoot(boot, systemBootEpoch())) continue;
            if (await agentScopeCommand(["show", "--value", "-p", "LoadState", unit]) !== "not-found") return "active-unit";
          }
        } catch { return "unproven-unit"; }
        // Retry claims remain in the receipt as replay custody. A closed
        // owner can no longer exercise the claim against this generation.
        const needsPipelineProof = group === "M3" || receipt.retryClaim !== undefined;
        const pipes = needsPipelineProof ? closedMarkerPipelines(snapshot, receipt) : null;
        if (needsPipelineProof && !pipes) return "pipeline-reserved";
        if (group === "M3" && !stagedLaunchRecovery(receipt)) return "staged-recovery-unproven";
        if (group === "M3" && (!Number.isFinite(structuredSetupStartedAt(receipt))
          || now() - structuredSetupStartedAt(receipt) < STALE_STRUCTURED_SPAWN_TIMEOUT_MS)) return "receipt-fresh";
        if (!client || !openOperation) return "runtime-unavailable";
        const generation = await client.startupGeneration?.().catch(() => null);
        if (!generation) return "runtime-unavailable";
        const observations = await Promise.all([launchId, `spawn_message_${launchId}`].map(async operationId => {
          try { return await client.operationStatus(operationId, { currentRetryLeaf: true }); }
          catch { return undefined; }
        }));
        if (observations.includes(undefined) || generation !== await client.startupGeneration?.().catch(() => null)) return "runtime-unavailable";
        if (observations.some(operation => operation && activeMarkerOperation.has(operation.receipt.status))
          || recordedOpen(snapshot, receipt)) return "operation-open";
        const pathname = receipt.artifactPath!;
        const stamp = group === "M3" ? markerTranscriptStamp(pathname) : null;
        const outcome = group !== "M3" ? "clear" : stamp !== "missing" && hasUserAuthoredMessage(pathname, receipt.engine) ? "recover" : "fail";
        if (outcome === "fail" && observations[1] && ["delivered", "turn-started", "steered"].includes(observations[1].receipt.status)) {
          return "delivery-evidence-unresolved";
        }
        if (!options.apply) return `would-${outcome}`;
        if (client.startupListenerIdentity?.() !== generation) return "runtime-generation-unproven";
        const write = (file: RegistryFile, current: SpawnReceipt): string | null => {
          checkAuthority();
          if (client.startupListenerIdentity?.() !== generation) return "runtime-generation-changed";
          if (databaseFileIdentity(backup!.file) !== backupIdentity) return "backup-replaced";
          const reason = staleSpawnMarkerRefusal(file, key, current);
          if (reason) return reason;
          if (recordedOpen(file, current)) return "operation-open";
          if (needsPipelineProof && !closedMarkerPipelines(file, current)) return "pipeline-reserved";
          if (group === "M3" && markerTranscriptStamp(pathname) !== stamp) return "staged-evidence-changed";
          return null;
        };
        const apply = () => {
          try {
            return withHotStateAuthorityAttempt(directory, () => registry.settleStaleSpawnMarker(key, launchId, proof, outcome, write));
          } catch (error) {
            if (error instanceof FileTransactionAdmissionError) return "release-fence-busy";
            throw error;
          }
        };
        if (pipes) return withPipelineStartupAdmission(async available => {
          if (!available) return "pipeline-unavailable";
          const admitted = registry.deliveryWriteNow({ label: "spawn.marker-settlement", operationId: launchId }, apply);
          return admitted.acquired ? admitted.value : "writer-busy";
        }, "settling closed staged launch", undefined, true, {
          recipient: { ids: pipes, conversationIds: [receipt.conversationId], agentPaths: [pathname], sessionIds: [entry.key.sessionId] },
        });
        const admitted = await registry.deliveryWrite({ label: "spawn.marker-settlement", operationId: launchId }, apply);
        return admitted.acquired ? admitted.value : "writer-busy";
      };
      let reason: string;
      let detail: string | undefined;
      try { reason = await decide(); }
      catch (error) {
        checkAuthority();
        const cause = spawnMarkerSettlementError(error);
        console.error("[spawn] marker settlement deferred", { key, ...cause });
        reason = "evidence-unavailable";
        detail = cause.code;
      }
      rows.push({ key, group, reason, ...(detail ? { detail } : {}) });
      if (options.apply) staleMarkerCursor.set(registry, key);
    }
    if (options.apply) {
      const previous = lastStaleMarkerSkips.get(registry) ?? new Map();
      const current = new Map([...previous].filter(([key]) => keys.includes(key)));
      for (const row of rows) {
        if (["settled", "recovered", "failed"].includes(row.reason)) current.delete(row.key);
        else if (current.get(row.key) !== row.reason) {
          console.warn("[spawn] stale marker skipped", row);
          current.set(row.key, row.reason);
        }
      }
      lastStaleMarkerSkips.set(registry, current);
    }
    return rows;
  } finally {
    copy?.close();
    journal?.close();
  }
}

const lastStaleMarkerOutcomes = new WeakMap<AgentRegistry, string>();

/** The retirement sweep's batch. A failed batch logs its reason code, and the
    batch's outcomes by class and reason are logged whenever they change. */
export async function settleStaleSpawnMarkerBatch(
  registry: AgentRegistry,
  client: RuntimeHostClient | null,
  options: { journalPath?: string; limit?: number } = {},
): Promise<Awaited<ReturnType<typeof settleStaleSpawnMarkers>> | null> {
  try {
    const rows = await settleStaleSpawnMarkers(registry, client, { apply: true, ...options });
    const outcomes: Record<string, number> = {};
    for (const row of rows) {
      const name = `${row.group} ${row.reason}${row.detail ? ` (${row.detail})` : ""}`;
      outcomes[name] = (outcomes[name] ?? 0) + 1;
    }
    const summary = JSON.stringify(Object.entries(outcomes).sort());
    if (rows.length && lastStaleMarkerOutcomes.get(registry) !== summary) console.info("[spawn] stale marker batch", { rows: rows.length, outcomes });
    lastStaleMarkerOutcomes.set(registry, summary);
    return rows;
  } catch (error) {
    console.error("[spawn] stale marker batch failed", spawnMarkerSettlementError(error));
    return null;
  }
}

/** Bounded, idempotent convergence for stale non-terminal structured launches
    (#334/#1031): every launch older than the setup bound enters the replay
    reconciler, including rows with a live admission owner, a registering host,
    or a transcript that materialized late. Strong delivery evidence recovers
    the receipt; every other overdue launch settles as retry-safe failure and
    releases its registered host or reaps its verified staged process. Running
    the pass twice is a no-op because terminal receipts are skipped. Held
    deliveries and receipts remain durable.

    The same reaper tick actuates queued direct admissions and quota-delayed
    pins once their retry time arrives. A future queue waits; an incomplete queue
    follows the ordinary setup bound and cannot become immortal. */
export async function terminalizeStaleStructuredSpawns(
  registry: AgentRegistry,
  client: RuntimeHostClient | null,
  options: StructuredSpawnRecoveryOptions & {
    reconcile?: typeof reconcileStructuredSpawnReplay;
    pageRegistry?: boolean;
  } = {},
): Promise<{ examined: number; terminalized: string[]; recovered: string[] }> {
  const assertActive = () => { options.signal?.throwIfAborted(); options.assertActive?.(); };
  assertActive();
  if (client && options.signal) client = withRuntimeRecoveryReads(client, options.signal);
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? STALE_STRUCTURED_SPAWN_TIMEOUT_MS;
  const actuationCap = options.actuationCap ?? STALE_STRUCTURED_SPAWN_ACTUATION_CAP;
  const reconcile = options.reconcile ?? reconcileStructuredSpawnReplay;
  await reconcileWorkerHosts(registry);
  assertActive();
  const deferred = await registry.reconcileDeferredSetupFailures(actuationCap, assertActive);
  assertActive();
  if (options.repairFailures !== false) {
    options.assertActive?.();
    await registry.deliveryWrite({ label: "spawn.failure-backfill" }, () => {
      options.assertActive?.();
      return registry.backfillFailedLaunchReporting(actuationCap);
    });
    const reconciledLaunches = new Set<string>();
    const deferredLaunches = new Set<string>();
    if (client) {
      // Reporting may already be complete when a journal transition loses its
      // reply. The active spawn outbox is the durable remaining obligation;
      // scanning one page also finds old failures with no reporting debt.
      const effects = await client.effectBatch(["runtime.spawn"], terminalSpawnOperationCursors.get(registry) ?? 0).catch(error => {
        assertActive();
        spawnDiagnosticErrorFor(undefined, "[reaper] failed launch outbox read deferred", { error });
        return null;
      });
      assertActive();
      if (effects !== null) {
        const launchIds = effects.flatMap(effect => typeof effect.payload.operationId === "string" ? [effect.payload.operationId] : []);
        const receipts = new Map(launchIds.map(id => [id, registry.spawnReceipt(id)]));
        let attempted = 0;
        let last = 0;
        for (const effect of effects) {
          assertActive();
          if (attempted >= actuationCap) break;
          last = effect.eventSeq;
          const launchId = effect.payload.operationId;
          if (typeof launchId !== "string") continue;
          const receipt = receipts.get(launchId);
          if (!receipt || (receipt.state !== "failed" && receipt.state !== "completed") || receipt.transport === "tmux") continue;
          attempted++;
          try {
            await reconcile(launchId, registry, client, { now, timeoutMs, assertActive });
            assertActive();
            reconciledLaunches.add(launchId);
          } catch (error) {
            assertActive();
            deferredLaunches.add(launchId);
            spawnDiagnosticErrorFor(receipt.clientAttemptId, "[reaper] failed launch operation reconciliation deferred", { launchId, error });
          }
        }
        terminalSpawnOperationCursors.set(registry, last === effects.at(-1)?.eventSeq && effects.length < 100 ? 0 : last);
      }
    }
    for (const receipt of registry.failedSpawnReceipts(actuationCap)) {
      assertActive();
      if (deferredLaunches.has(receipt.launchId)) continue;
      if (client && receipt.transport !== "tmux" && !reconciledLaunches.has(receipt.launchId)) {
        try {
          const reconciled = await reconcile(receipt.launchId, registry, client, { now, timeoutMs, assertActive });
          assertActive();
          if (reconciled.state !== "failed") continue;
        } catch (error) {
          assertActive();
          spawnDiagnosticErrorFor(receipt.clientAttemptId, "[reaper] failed launch operation reconciliation deferred", {
            launchId: receipt.launchId, error,
          });
          continue;
        }
      }
      registry.reportFailedLaunch(receipt, { now: now() });
    }
  }
  await registry.deliveryWrite({ label: "spawn.orphan-hygiene" }, () => {
    options.assertActive?.();
    options.signal?.throwIfAborted();
    return registry.terminalizeAbandonedSpawnEntries({ now: now(), timeoutMs, limit: actuationCap, paged: options.pageRegistry });
  });
  const openReceipts = openSpawnPage(registry, !!options.pageRegistry);
  const terminalized = deferred.terminalized;
  const recovered: string[] = [];
  let examined = deferred.examined;
  for (const receipt of openReceipts) {
    options.assertActive?.();
    if (examined >= actuationCap) break;
    if (receipt.state === "completed" || receipt.state === "failed" || receipt.state === "conflicted") continue;
    const queued = queuedPinnedSpawnForReceipt(receipt);
    if (queued) {
      if (options.actuateQueuedSpawns === false) continue;
      if (Date.parse(queued.retryAt) > now()) continue;
      if (receipt.transport === "structured" && !client) continue;
      examined += 1;
      if (receipt.workerProject) spawnWaitCursors.set(registry, receipt.launchId);
      try {
        const supersededReason = supersededQueuedSpawnReason(registry.spawnRecoverySnapshot([receipt.launchId]), receipt);
        const recoveredReceipt = supersededReason
          ? await failQueuedPinnedSpawn(registry, receipt, supersededReason)
          : await actuateQueuedPinnedSpawn(registry, client, receipt, options);
        if (recoveredReceipt.state === "failed" || recoveredReceipt.state === "conflicted") terminalized.push(receipt.launchId);
        else if (recoveredReceipt.state === "completed") recovered.push(receipt.launchId);
      } catch (error) {
        spawnDiagnosticErrorFor(receipt.clientAttemptId, "[reaper] queued pinned spawn recovery failed", {
          launchId: receipt.launchId,
          error,
        });
      }
      continue;
    }
    const createdMs = structuredSetupStartedAt(receipt);
    if (!stagedLaunchRecovery(receipt) && (!Number.isFinite(createdMs) || now() - createdMs < timeoutMs)) continue;
    if (receipt.transport === "tmux") {
      /* No release hosts a terminal pane, so a launch an older release left
         in flight on that transport has no agent to wait for. */
      examined += 1;
      try {
        await registry.failSpawnOffLoop(receipt.launchId, RETIRED_TERMINAL_TRANSPORT_REASON);
        const failed = registry.spawnReceipt(receipt.launchId);
        if (failed?.state === "failed" || failed?.state === "conflicted") terminalized.push(receipt.launchId);
      } catch (error) {
        spawnDiagnosticErrorFor(receipt.clientAttemptId, "[reaper] stale terminal-transport spawn reconciliation failed", {
          launchId: receipt.launchId,
          error,
        });
      }
      continue;
    }
    if (receipt.transport === null && !receipt.key && !receipt.pane && !receipt.verifiedHost
      && !receipt.admissionOwner && !receipt.queuedPinnedSpawn) {
      if (!client) continue;
      examined += 1;
      try {
        const operation = await client.operationStatus(receipt.launchId);
        assertActive();
        const effect = await structuredSpawnEffectForLaunch(client, receipt.launchId, assertActive);
        assertActive();
        const session = client.readSession
          ? await client.readSession({ conversationId: receipt.conversationId })
          : (await client.snapshot()).sessions.find(candidate => candidate.conversationId === receipt.conversationId);
        assertActive();
        if (operation || effect || session) continue;
        const failure = await registry.failStructuredSpawnOffLoop(receipt.launchId,
          `spawn interrupted before transport or runtime admission: ${receipt.launchId}`, {
            recoveryFence: (_file, current) => {
              assertActive();
              return current.transport === null && !current.key && !current.pane
                && !current.verifiedHost && !current.admissionOwner && !current.queuedPinnedSpawn
                && Number.isFinite(Date.parse(current.createdAt)) && now() - Date.parse(current.createdAt) >= timeoutMs;
            },
          });
        if (failure.claimed) terminalized.push(receipt.launchId);
      } catch (error) {
        assertActive();
        spawnDiagnosticErrorFor(receipt.clientAttemptId,"[reaper] unproven spawn reconciliation failed",{ launchId: receipt.launchId,error });
      }
      continue;
    }
    if (receipt.transport !== "structured") continue;
    if (!client) continue;
    examined += 1;
    try {
      const reconciled = await reconcile(receipt.launchId, registry, client, { now, timeoutMs, assertActive });
      if (reconciled.state === "failed") terminalized.push(receipt.launchId);
      else if (reconciled.state === "completed") recovered.push(receipt.launchId);
    } catch (error) {
      assertActive();
      spawnDiagnosticErrorFor(receipt.clientAttemptId, "[reaper] stale structured spawn reconciliation failed", {
        launchId: receipt.launchId,
        error,
      });
    }
  }
  return { examined, terminalized, recovered };
}

export interface StructuredSpawnInput {
  engine: AgentEngine;
  receipt: SpawnReceipt;
  spec: ResumeSpec;
  account: AccountContext;
  "prompt": string;
  /** Original stage input preparation, rerun after runtime admission and host
      setup so first-message delivery uses the current privacy view. */
  preparePrompt?: () => Promise<string>;
  /** Opaque current privacy revision attached to the durable first-message
      effect and checked again by the runtime delivery queue. */
  roleMemoryRevision?: string;
  imageRefs?: StructuredImageRef[];
  registry: AgentRegistry;
  client: RuntimeHostClient;
  /** Throws when the caller's owner no longer allows this launch's account.
      Asked again after each async boundary that precedes a side effect: once
      runtime admission returns, before the host starts, and once the host is
      set up, before it is published, by this call or by its staged probe. */
  authorize?: () => void | Promise<void>;
  /** Guard durable first-message admission during staged recovery. */
  firstMessageAdmissionGuard?: () => void | Promise<void>;
  firstMessageAdmissionGuardAsync?: () => Promise<void>;
  /** Synchronous launch fence repeated by the runtime client at socket write. */
  firstMessageBeforeWrite?: () => void;
  firstMessageAdmissionDeadline?: number;
  /** Recovery must leave unbound durable work to the next serving owner. */
  admissionActive?: () => void;
  /** Bounded no-write retry budget for setup custody, independent of the
      runtime RPC admission retry budget. Absolute caller deadlines still cap it. */
  setupCustodyRetryMs?: number;
  /** A recovery pass tries once, then durably requeues for a later tick. */
  admissionRetryMs?: number;
  /** Recovery hands its predecessor fence to the writer this spawn acquires.
      Both callbacks run synchronously beside the claim, before runtime RPC. */
  resumeAdmission?: {
    beforeClaim: () => void;
    claimed: (entry: AgentRegistryEntry) => void;
  };
}

function admittedStructuredLaunchInput(input: StructuredSpawnInput): StructuredSpawnInput {
  const receipt = input.registry.spawnReceipt(input.receipt.launchId);
  if (!receipt) throw new Error("structured spawn receipt is unavailable before launch");
  assertMemberLaunchAllowed(receipt);
  assertProjectStartLaunch(receipt, input.registry);
  if (!receipt.key && input.receipt.admissionOwner && (!receipt.admissionOwner
    || !sameRecordedProcessIdentity(input.receipt.admissionOwner, receipt.admissionOwner))) {
    throw new Error("structured spawn admission ownership changed");
  }
  if (input.spec.launchProfile?.mcpServers.includes("telegram")
    && !receipt.launchProfile.mcpServers.includes("telegram")) {
    throw new Error(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
  }
  if (receipt.launchProfile.mcpServers.includes("telegram") && receipt.telegramSeatGrant
    && !isCurrentOperatorSeat(receipt.parentConversationId ?? "", input.registry)) {
    throw new Error(TELEGRAM_SEAT_INACTIVE_BEFORE_LAUNCH);
  }
  return { ...input, receipt, spec: { ...input.spec, launchProfile: receipt.launchProfile } };
}

/** Memory preparation yields before native dispatch; a cancelled or changed
    receipt must not open an engine from its earlier options. */
function assertMemoryPreparedStartCurrent(input: StructuredSpawnInput): void {
  const current = admittedStructuredLaunchInput(input).receipt;
  if (["completed", "failed", "conflicted"].includes(current.state)
    || (input.receipt.admissionOwner && (!current.admissionOwner
      || !sameRecordedProcessIdentity(input.receipt.admissionOwner, current.admissionOwner)))
    || JSON.stringify(current.launchProfile) !== JSON.stringify(input.spec.launchProfile)) {
    throw Error("structured spawn changed during memory preparation");
  }
}

interface HostBinding {
  stopPersistence(): void | Promise<void>;
  unregister(): Promise<void>;
}

const FAILED_SPAWN_OPERATION_STATUSES = new Set([
  "failed",
  "rejected",
  "uncertain",
  "turn-started",
  "steered",
  "interrupted",
  "answered",
]);

async function projectDeadStructuredSpawn(
  client: RuntimeHostClient,
  receipt: SpawnReceipt,
  entry: { accountId: string | null; cwd: string },
  eventKey: string,
  identity?: { key: SessionKey; artifactPath: string },
): Promise<void> {
  const key = identity?.key ?? receipt.key;
  const artifactPath = identity?.artifactPath ?? receipt.artifactPath;
  if (!key || !artifactPath) return;
  await client.append({
    scope: { type: "session", id: receipt.conversationId },
    kind: "session-status",
    producer: {
      kind: runtimeHostKindForEngine(key.engine),
      eventKey,
    },
    payload: {
      conversationId: receipt.conversationId,
      sessionKey: key,
      hostKind: runtimeHostKindForEngine(key.engine),
      host: "dead",
      turn: "idle",
      provenance: "structured",
      accountId: entry.accountId,
      parentConversationId: receipt.parentConversationId,
      cwd: entry.cwd,
      artifactPath,
      capabilities: {
        ...runtimeSteerCapability(key.engine),
        structuredAttention: true,
        imageInput: runtimeImageCapability(key.engine, false),
        runtimeSettings: runtimeSettingsCapability(key.engine),
      },
      activeTurnId: null,
      writerClaim: null,
    },
  });
}

function resumeIdentityForReceipt(
  registry: AgentRegistry,
  receipt: SpawnReceipt,
): { key: SessionKey; artifactPath: string } | null {
  if (receipt.purpose !== "resume-successor") return null;
  const conversation = registry.conversation(receipt.conversationId);
  const source = conversation?.generations.find((generation) => generation.path === receipt.resumeSourcePath)
    ?? conversation?.generations.at(-1);
  return source ? { key: { engine: receipt.engine, sessionId: source.id }, artifactPath: source.path } : null;
}

/** Whether the engine session behind a staged identity actually exists (#1071).
    The only evidence is the transcript the engine writes when it creates the
    session — the same file `claude --resume` reads, so nothing weaker stands in
    for it. A registry row does not qualify: the broker opens its own row and
    emits an idle event the moment a child is spawned, before the CLI has
    created anything, so a promote inside that window would leave an event
    cursor pointing at a session that never existed. */
export function structuredSessionExists(
  identity: { artifactPath: string },
  exists: (candidate: string) => boolean = fs.existsSync,
): boolean {
  return Boolean(identity.artifactPath) && exists(identity.artifactPath);
}

export type StructuredClaudeLaunchForm =
  | { kind: "resume"; sessionId: string }
  | { kind: "fresh"; sessionId: string | undefined };

/** Which Claude CLI form a launch takes. Only a session with existence
    evidence is resumed: rebuilding a never-created session as
    `claude --resume <id>` makes the CLI exit with "No conversation found with
    session ID" and the launch can never succeed, however often it is retried.
    A retried fresh launch therefore re-runs the `--session-id` form under the
    SAME pre-allocated id, so the retry keeps the receipt's durable identity
    (#1071). */
export function structuredClaudeLaunchForm(
  input: Pick<StructuredSpawnInput, "receipt" | "registry" | "spec">,
  exists: (candidate: string) => boolean = fs.existsSync,
): StructuredClaudeLaunchForm {
  const identity = resumeIdentityForReceipt(input.registry, input.receipt);
  if (identity && structuredSessionExists(identity, exists)) {
    return { kind: "resume", sessionId: identity.key.sessionId };
  }
  return {
    kind: "fresh",
    sessionId: identity?.key.sessionId
      ?? (input.spec.transcript ? path.basename(input.spec.transcript, ".jsonl") : undefined),
  };
}

async function releaseAdoptionClaim(
  registry: AgentRegistry,
  claimed: AgentRegistryEntry,
  terminal: boolean,
): Promise<void> {
  if (!claimed.claimOwner || !claimed.structuredHost) return;
  if (terminal) {
    const projected = await registry.deliveryWriteOrBusy({ label: "registry.adoption-release-terminal" }, () => registry.setStructuredHostClaimed(claimed.key, {
      ...claimed.structuredHost!,
      endpoint: "stdio:released",
      process: null,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    }, "dead", claimed.claimOwner!, claimed.claimEpoch, true));
    if (projected) return;
  }
  await registry.deliveryWriteOrBusy({ label: "registry.adoption-release" }, () => registry.releaseStructuredHostClaim(claimed.key, claimed.claimOwner!, claimed.claimEpoch));
}

export interface StructuredSpawnDependencies {
  startHost?(input: StructuredSpawnInput, capability: string, mcpInitializeDeadline: number): Promise<SpawnedStructuredHost>;
  bindHost?(
    registry: AgentRegistry,
    key: SessionKey,
    host: SpawnedStructuredHost,
    claimOwner: string,
    claimEpoch: number,
    releasedStatus?: "unhosted" | "dead",
  ): Promise<() => void>;
  publishHost?(
    key: SessionKey,
    host: SpawnedStructuredHost,
    ownsOperation?: () => Promise<boolean>,
    stagedLaunchId?: string,
  ): Promise<() => Promise<void>>;
  deliverFirst?(input: StructuredSpawnInput, artifactPath: string): Promise<void | "held">;
  processIdentity?(): ProcessIdentity;
  durableSetupTimeoutMs?: number;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  /** Termination ladder seams for the orphan a resume stops (#2790). */
  orphanStop?: StructuredOrphanStopDependencies;
}

/** Why a queued launch from a previous generation must not be replayed, or
    null when it is still a legitimate replay candidate (#1071). Only a launch
    that never reached a live host qualifies, and only against a newer launch
    that demonstrably replaces THIS one. Two relations prove that: the durable
    supersedence edge, which a stage retry and a recovery spawn write naming the
    predecessor conversation, and an identical request digest, which a plain
    resubmission under a fresh idempotency key keeps. The digest alone is not
    enough — a retry that names its predecessor folds that name into its own
    digest, so the replacement's digest differs from the launch it replaces.
    An independent launch into the same working directory matches neither
    relation. Age alone proves nothing here, so a queued launch with no
    replacement keeps its established recovery. */
function supersededQueuedSpawnReason(
  snapshot: RegistryFile,
  receipt: SpawnReceipt,
): string | null {
  if (receipt.transport !== "structured" || receipt.purpose !== "launch") return null;
  if (receipt.state !== "starting" && receipt.state !== "path-pending") return null;
  if (receipt.artifactLifecycle !== "pending") return null;
  const entry = receipt.key ? snapshot.entries[sessionKeyId(receipt.key)] : null;
  if (entry?.structuredHost?.process || entry?.claimOwner) return null;
  const candidates = [
    ...registryRowsMatching(snapshot, "receipts", "supersedes.conversationId", receipt.conversationId),
    ...(receipt.requestDigest ? registryRowsMatching(snapshot, "receipts", "requestDigest", receipt.requestDigest) : []),
  ];
  const replaced = candidates.some((candidate) => {
    if (candidate.launchId === receipt.launchId) return false;
    if (candidate.transport !== "structured" || candidate.purpose !== "launch") return false;
    if (candidate.state === "failed" || candidate.state === "conflicted") return false;
    /* The explicit edge already names the launch it retires, so it carries its
       own direction and needs no timestamp ordering to establish one. */
    if (candidate.supersedes?.conversationId === receipt.conversationId) return true;
    return Boolean(receipt.requestDigest)
      && candidate.requestDigest === receipt.requestDigest
      && candidate.createdAt > receipt.createdAt;
  });
  return replaced
    ? "structured spawn was superseded by a newer launch of the same request"
    : null;
}

const recoveryGlobals = process as typeof process & { __llvSpawnRecoveryCursors?: WeakMap<AgentRegistry, string> };
const spawnRecoveryCursors = recoveryGlobals.__llvSpawnRecoveryCursors ??= new WeakMap<AgentRegistry, string>();

export async function recoverPendingStructuredSpawns(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  options: StructuredSpawnRecoveryOptions = {},
): Promise<void> {
  const deadline = AbortSignal.timeout(20_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const assertActive = () => { signal.throwIfAborted(); options.assertActive?.(); };
  client = withRuntimeRecoveryReads(client, signal);
  try {
    await recoverPendingStructuredSpawnPass(registry, client, { ...options, signal, assertActive });
  } catch (error) {
    // The phase budget defers durable work to later passes and the controller.
    // Operator cancellation and loss of release authority still reject boot.
    options.signal?.throwIfAborted();
    options.assertActive?.();
    if (!deadline.aborted) throw error;
  }
}

async function recoverPendingStructuredSpawnPass(
  registry: AgentRegistry,
  client: RuntimeHostClient,
  options: StructuredSpawnRecoveryOptions & { assertActive: () => void },
): Promise<void> {
  const assertActive = options.assertActive;
  const signal = options.signal;
  assertActive();
  await registry.prepareRecoveryIndexes(signal);
  /* Boot reconciliation shares the reaper's bounded contract so placeholders
     admitted by an older process settle before startup replay considers them. */
  await terminalizeStaleStructuredSpawns(registry, client, { ...options, assertActive, repairFailures: false, actuateQueuedSpawns: false });
  assertActive();
  const open = registry.openSpawnReceipts();
  const spawnEffects = new Map<string, Record<string, unknown>>();
  let afterEventSeq = 0;
  let batch = await client.effectBatch(["runtime.spawn"]);
  const activity = await readRuntimeSnapshot(client, "activity");
  assertActive();
  // One scalar watermark bounds the admitted work even while peers append.
  // The phase deadline interrupts reads; unresolved keys remain in the outbox.
  const watermark = activity.snapshotSeq;
  for (;;) {
    assertActive();
    for (const effect of batch) {
      if (effect.eventSeq > watermark) continue;
      const operationId = typeof effect.payload.operationId === "string" ? effect.payload.operationId : null;
      if (operationId) spawnEffects.set(operationId, effect.payload);
    }
    if (batch.length < 100 || batch.some(effect => effect.eventSeq >= watermark)) break;
    const next = Math.max(...batch.map(effect => effect.eventSeq));
    if (!Number.isSafeInteger(next) || next <= afterEventSeq) throw new Error("structured spawn recovery effect page did not advance");
    afterEventSeq = next;
    batch = await client.effectBatch(["runtime.spawn"], afterEventSeq);
  }
  const snapshot = await registry.prepareSpawnRecoverySnapshot([...open.map(receipt => receipt.launchId), ...spawnEffects.keys()],
    activity.sessions.filter(session => session.host !== "dead").map(session => session.conversationId), assertActive);

  // Historical failures need one identity snapshot for this pass. Fetching the
  // entire runtime once per failed receipt multiplies startup admission work
  // by both retained histories (#1552). Each receipt still
  // reads its current operations and crosses the registry's atomic settlement.
  // A failed snapshot stays unknown for this pass; it is never an empty snapshot.
  let failedReceiptRuntime: Promise<RuntimeSnapshot> | undefined;
  const failedReceiptSnapshot = () => failedReceiptRuntime ??= client.snapshot();

  const failedGroups = new Map<string, SpawnReceipt[]>();
  for (const receipt of Object.values(snapshot.receipts)) {
    if (receipt.state !== "failed" || receipt.transport === "tmux") continue;
    const id = registry.canonicalConversationId(receipt.conversationId);
    const group = failedGroups.get(id) ?? [];
    group.push(receipt);
    failedGroups.set(id, group);
  }
  await forEachStartupBatch([...failedGroups.values()], async (receipts) => {
    for (const receipt of receipts) {
      assertActive();
      await reconcileStructuredSpawnReplay(receipt.launchId, registry, client, { failedReceiptSnapshot, assertActive });
    }
  }, assertActive);
  const ordered = Object.values(snapshot.receipts).sort((a, b) => a.launchId < b.launchId ? -1 : a.launchId > b.launchId ? 1 : 0);
  const cursor = spawnRecoveryCursors.get(registry);
  const next = cursor ? ordered.findIndex(receipt => receipt.launchId > cursor) : 0;
  const selected = next > 0 ? [...ordered.slice(next), ...ordered.slice(0, next)] : ordered;
  let examined = 0;
  let previous: string | undefined;
  const reportRecovery = async () => {
    if (!options.reportProgress) return;
    const current = await registry.prepareSpawnRecoverySnapshot(selected.map(receipt => receipt.launchId), [], assertActive);
    const completed = selected.filter(receipt => ["completed", "failed", "conflicted"].includes(current.receipts[receipt.launchId]?.state ?? "")).length;
    // Deferred identities remain durably pending; examining one never closes it.
    await options.reportProgress({ examined, total: selected.length, completed, deferred: selected.length - completed });
  };
  for (const observed of selected) {
    if (previous) spawnRecoveryCursors.set(registry, previous);
    assertActive();
    if (examined % 16 === 0) await reportRecovery();
    examined += 1;
    await yieldToRuntime();
    assertActive();
    // Commit this cursor only once its observation finishes. The read cut by
    // the deadline gets the first turn in the next pass, under the same keys.
    previous = observed.launchId;
    const fresh = registry.spawnRecoverySnapshot([observed.launchId]);
    const receipt = fresh.receipts[observed.launchId];
    if (!receipt) continue;
    const effect = spawnEffects.get(receipt.launchId);
    /* Re-validate before replay (#1071): a queued launch the previous
       generation accepted is not replayed verbatim by its successor. One whose
       replacement already exists settles as failed here, so a stale
       first-generation launch can never drain into a second builder beside the
       fresh one. A live admission owner does not exempt it: a promote overlaps
       the generations, so the previous container is routinely still running,
       and its deferred execution beside the replacement IS the duplicate the
       issue reports. */
    const supersededReason = supersededQueuedSpawnReason(fresh, receipt);
    if (supersededReason) {
      const stale = await client.operationStatus(receipt.launchId);
      assertActive();
      const failure = await registry.failStructuredSpawnOffLoop(receipt.launchId, supersededReason, {
        recoveryFence: (file, current) => {
          assertActive();
          return supersededQueuedSpawnReason(file, current) === supersededReason;
        },
      });
      if (!failure.claimed) continue;
      const staleStatus = stale?.receipt.status;
      if (staleStatus === "pending" || staleStatus === "queued" || staleStatus === "delivering") {
        await client.transitionOperation(receipt.launchId, "failed", { reason: supersededReason });
      }
      const staged = receipt.key ? snapshot.entries[sessionKeyId(receipt.key)] : null;
      if (staged) {
        await projectDeadStructuredSpawn(client, receipt, staged, `structured-spawn-superseded:${receipt.launchId}`);
      }
      continue;
    }
    if (receipt.state === "failed" && receipt.transport !== "tmux") continue;
    if (queuedPinnedSpawnForReceipt(receipt)) {
      if (options.actuateQueuedSpawns !== false && receipt.queuedPinnedSpawn?.admissionDeadlineAt) {
        try { await actuateQueuedPinnedSpawn(registry, client, receipt, options); }
        catch (error) {
          assertActive();
          spawnDiagnosticErrorFor(receipt.clientAttemptId, "[recovery] direct launch admission deferred or settled", {
            launchId: receipt.launchId, error,
          });
        }
        assertActive();
      }
      continue;
    }
    if (receipt.state === "starting" && !receipt.key && receipt.transport !== "tmux") {
      // A recent pre-identity launch with a live admission owner cannot be
      // terminalized by startingRecovery. Its owner retains responsibility.
      const createdAt = structuredSetupStartedAt(receipt);
      if (receipt.admissionOwner && processIdentityStatus(receipt.admissionOwner) !== "dead"
        && (!Number.isFinite(createdAt) || (options.now ?? Date.now)() - createdAt < (options.timeoutMs ?? STALE_STRUCTURED_SPAWN_TIMEOUT_MS))) continue;
      const operation = await client.operationStatus(receipt.launchId);
      if (receipt.transport !== "structured" && !effect && !operation) continue;
      let reason: string;
      if (operation?.receipt.status === "queued" || operation?.receipt.status === "pending" || operation?.receipt.status === "delivering") {
        reason = `structured spawn interrupted before identity staging: ${receipt.launchId}`;
      } else if (!operation) {
        reason = `structured spawn interrupted before runtime admission: ${receipt.launchId}`;
      } else {
        reason = operation.receipt.reason
          ?? `structured spawn operation ended as ${operation.receipt.status} before identity staging`;
      }
      assertActive();
      const failure = await registry.failStructuredSpawnOffLoop(receipt.launchId, reason, {
        recoveryFence: () => { assertActive(); return true; },
        startingRecovery: {
          now: (options.now ?? Date.now)(),
          timeoutMs: options.timeoutMs ?? STALE_STRUCTURED_SPAWN_TIMEOUT_MS,
        },
      });
      if (!failure.claimed) continue;
      if (operation?.receipt.status === "queued" || operation?.receipt.status === "pending" || operation?.receipt.status === "delivering") {
        await client.transitionOperation(receipt.launchId, "failed", { reason });
      }
      const identity = resumeIdentityForReceipt(registry, failure.receipt ?? receipt);
      let claimed: AgentRegistryEntry | null = null;
      if (identity) {
        const entry = startupHostSnapshot(registry, identity.key).entries[sessionKeyId(identity.key)];
        if (entry?.structuredHost) {
          claimed = (await registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, registry.claimStructuredHost.bind(registry, identity.key, captureProcessIdentity(process.pid), { allowUnhosted: true })));
          if (!claimed?.claimOwner) continue;
        }
        try {
          await projectDeadStructuredSpawn(
            client,
            receipt,
            entry ?? { accountId: receipt.accountId, cwd: receipt.cwd },
            `structured-spawn-failed:${receipt.launchId}`,
            identity,
          );
        } catch (error) {
          if (claimed) await releaseAdoptionClaim(registry, claimed, false);
          throw error;
        }
        if (claimed) await releaseAdoptionClaim(registry, claimed, true);
      }
      continue;
    }
    if (stagedLaunchRecovery(receipt)) {
      await recoverStagedStructuredLaunch(receipt.launchId, registry, client, { assertActive, reap: { assertActive } });
      continue;
    }
    const createdAt = structuredSetupStartedAt(receipt);
    if (receipt.admissionOwner && processIdentityStatus(receipt.admissionOwner) !== "dead"
      && (!Number.isFinite(createdAt) || (options.now ?? Date.now)() - createdAt < (options.timeoutMs ?? STALE_STRUCTURED_SPAWN_TIMEOUT_MS))) continue;
    if (receipt.state !== "path-pending" || !receipt.key || !receipt.artifactPath) continue;
    const entry = snapshot.entries[sessionKeyId(receipt.key)];
    const operation = await client.operationStatus(receipt.launchId);
    assertActive();
    const status = operation?.receipt.status;
    if (status && FAILED_SPAWN_OPERATION_STATUSES.has(status)) {
      const stagedByAnotherOperation = typeof entry?.structuredHostOperationId === "string"
        && entry.structuredHostOperationId !== receipt.launchId;
      if (stagedByAnotherOperation) {
        await registry.failSpawnOffLoop(
          receipt.launchId,
          operation?.receipt.reason ?? `structured spawn operation ended as ${status}`,
          assertActive,
        );
        continue;
      }
      const ownedByFailedOperation = entry?.structuredHostOperationId === receipt.launchId
        || (entry?.structuredHostOperationId === undefined && entry?.pendingAction === "spawn");
      let recoveryClaim: AgentRegistryEntry | null = null;
      let releasedOwnedHost = false;
      if (entry?.structuredHost && !ownedByFailedOperation) {
        recoveryClaim = (await registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, registry.claimStructuredHost.bind(registry, receipt.key, captureProcessIdentity(process.pid), { allowUnhosted: true })));
        if (!recoveryClaim?.claimOwner) {
          await registry.failSpawnOffLoop(
            receipt.launchId,
            operation?.receipt.reason ?? `structured spawn operation ended as ${status}`,
            assertActive,
          );
          continue;
        }
      }
      try {
        const releasedHost = await releaseStructuredDeliveryHost(receipt.key);
        releasedOwnedHost = ownedByFailedOperation && releasedHost;
        if (entry?.structuredHost && ownedByFailedOperation && !releasedHost) {
          recoveryClaim = (await registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, registry.claimStructuredHost.bind(registry, receipt.key, captureProcessIdentity(process.pid), { allowUnhosted: true })));
          if (!recoveryClaim?.claimOwner) {
            throw new Error(`structured spawn failed host is still owned for ${receipt.launchId}`);
          }
        }
        if (entry) await projectDeadStructuredSpawn(
          client,
          receipt,
          entry,
          `structured-spawn-failed:${receipt.launchId}`,
        );
      } catch (error) {
        const failedClaim = recoveryClaim ?? (releasedOwnedHost ? entry : null);
        if (failedClaim) await releaseAdoptionClaim(registry, failedClaim, false);
        throw error;
      }
      await registry.failStructuredSpawnOffLoop(
        receipt.launchId,
        operation?.receipt.reason ?? `structured spawn operation ended as ${status}`,
        { recoveryFence: () => { assertActive(); return true; } },
      );
      continue;
    }
    if (status === "delivered") {
      /* A prior process may have written the runtime receipt before its
         registry settlement. Publish that staged identity only when the
         session artifact still supplies the persistence evidence. */
      if (!structuredTranscriptIsReadable(receipt.artifactPath)) continue;
      const hostReady = entry?.structuredHost?.process
        && entry.claimOwner
        && entry.status !== "dead"
        && entry.status !== "unhosted";
      if (hostReady) {
        const finalized = (await registry.deliveryWriteOrBusy({ label: "registry.finalizeStructuredSpawn" }, registry.finalizeStructuredSpawn.bind(registry, receipt.launchId)));
        if (finalized.kind === "conflict") throw new Error(`structured spawn recovery conflict: ${finalized.code}`);
      } else {
        if (!entry) throw new Error(`structured spawn recovery identity is unavailable for ${receipt.launchId}`);
        await releaseStructuredDeliveryHost(receipt.key);
        await projectDeadStructuredSpawn(
          client,
          receipt,
          entry,
          `structured-spawn-delivered-host-dead:${receipt.launchId}`,
        );
        assertActive();
        const settled = (await registry.deliveryWriteOrBusy({ label: "registry.recoverDeliveredStructuredSpawn" }, registry.recoverDeliveredStructuredSpawn.bind(registry, receipt.launchId)));
        if (settled.kind === "conflict") throw new Error(`structured spawn recovery conflict: ${settled.code}`);
      }
      continue;
    }
    if (!entry?.structuredHost || entry.status === "dead" || entry.status === "unhosted") continue;
    const prompt = typeof effect?.prompt === "string" ? effect.prompt : null;
    const imageRefs = parseStructuredImageRefs(effect?.images ?? [], 16);
    if (prompt === null || effect?.conversationId !== receipt.conversationId || effect?.cwd !== receipt.cwd) {
      throw new Error(`structured spawn recovery is missing durable prompt admission for ${receipt.launchId}`);
    }
    if (imageRefs === null) throw new Error(`structured spawn recovery has invalid image refs for ${receipt.launchId}`);
    const roleMemoryRevision = effect?.roleMemoryRevision;
    if (roleMemoryRevision !== undefined
      && (typeof roleMemoryRevision !== "string" || !/^[a-f0-9]{64}$/.test(roleMemoryRevision))) {
      throw new Error(`structured spawn recovery has invalid role-memory revision for ${receipt.launchId}`);
    }
    if (prompt.trim() || imageRefs.length) {
      const origin = spawnMessageOrigin(receipt, registry);
      const projectStartCurrent = projectStartSeatOperation(receipt.clientAttemptId)
        ? () => { assertActive(); assertProjectStartLaunch(receipt, registry); } : undefined;
      try { projectStartCurrent?.(); }
      catch { continue; }
      const delivered = await enqueueStructuredMessage({
        path: receipt.artifactPath,
        conversationId: receipt.conversationId,
        clientMessageId: `spawn_${receipt.launchId}`,
        operationId: `spawn_message_${receipt.launchId}`,
        launchId: receipt.launchId,
        text: prompt,
        imageRefs,
        ...(typeof roleMemoryRevision === "string" ? { roleMemoryRevision } : {}),
        admissionGuard: projectStartCurrent ?? assertActive,
        ...(origin ? { origin } : {}),
      }, {
        client: () => client,
        registry: () => registry,
        enabled: () => true,
        ...(projectStartCurrent ? { authorizeBeforeWrite: projectStartCurrent } : {}),
      });
      assertActive();
      if (!delivered?.ok) throw new Error(delivered?.error ?? `structured spawn recovery could not admit ${receipt.launchId}`);
      if (delivered.outcome === "held") continue;
      if (delivered.outcome !== "delivered") {
        // Durable admission is sufficient for boot. The delivery controller
        // owns transcript publication and settlement under the original key.
        continue;
      }
    }
    /* Delivery acceptance can precede lazy Codex rollout creation. Keep the
       receipt staged so replay exposes no identity while the host is live. */
    if (!structuredTranscriptIsReadable(receipt.artifactPath)) continue;
    await client.transitionOperation(receipt.launchId, "delivered");
    assertActive();
    const finalized = (await registry.deliveryWriteOrBusy({ label: "registry.finalizeStructuredSpawn" }, registry.finalizeStructuredSpawn.bind(registry, receipt.launchId)));
    if (finalized.kind === "conflict") throw new Error(`structured spawn recovery conflict: ${finalized.code}`);
  }
  if (previous) spawnRecoveryCursors.set(registry, previous);
  await reportRecovery();
}

function pendingColumns(engine: AgentEngine, eventCursor = 0, writerClaimEpoch = 0): StructuredHostColumns {
  return {
    kind: runtimeHostKindForEngine(engine),
    endpoint: "stdio:pending",
    process: null,
    eventCursor,
    protocolVersion: null,
    writerClaimEpoch,
    activeTurnRef: null,
    pendingAttention: [],
    activeFlags: [],
  };
}

function hostIdentity(engine: AgentEngine, host: SpawnedStructuredHost, input: StructuredSpawnInput): { key: SessionKey; path: string } {
  if (engine === "codex") {
    const identity = host.identity as { threadId?: string; path?: string | null };
    if (!identity.threadId) throw new Error("structured Codex spawn returned no thread identity");
    if (!identity.path) throw new Error("structured Codex spawn feature gap: app-server returned no transcript path");
    const key = sessionKey("codex", identity.threadId);
    if (!key) throw new Error("structured Codex spawn returned an invalid thread identity");
    return { key, path: identity.path };
  }
  if (engine === "copilot") {
    const identity = host.identity as { sessionId?: string; path?: string };
    const key = identity.sessionId ? sessionKey("copilot", identity.sessionId) : null;
    if (!key || !identity.path) throw new Error("structured Copilot spawn returned no session identity");
    return { key, path: identity.path };
  }
  if (engine === "antigravity") {
    const identity = host.identity as { sessionId?: string; path?: string };
    const key = identity.sessionId ? sessionKey("antigravity", identity.sessionId) : null;
    if (!key || !identity.path) throw new Error("structured Antigravity spawn returned no session identity");
    return { key, path: identity.path };
  }
  const identity = host.identity as { sessionId?: string };
  if (!identity.sessionId) throw new Error("structured Claude spawn returned no session identity");
  const key = sessionKey("claude", identity.sessionId);
  if (!key) throw new Error("structured Claude spawn returned an invalid session identity");
  return {
    key,
    path: input.spec.transcript ?? claudeTranscriptPath(input.spec.cwd, identity.sessionId, input.account.transcriptRoot),
  };
}

export interface StructuredClaudePermissionContext {
  agentInitiated: boolean;
  operatorAuthenticated: boolean;
  roleSpawn: boolean;
}

/** Viewer-managed role launches run autonomously behind prompt and tool
    fences, so a role spawn keeps the full-permission mode regardless of which
    capability lane admitted it; only a role-less agent-initiated spawn loses
    the bypass. */
export function structuredClaudePermissionMode(
  mode: string | null | undefined,
  context: StructuredClaudePermissionContext,
): string {
  if (!mode) return "default";
  if (mode !== "bypassPermissions") return mode;
  return !context.agentInitiated || context.operatorAuthenticated || context.roleSpawn ? mode : "default";
}

export function structuredClaudeSpawnPolicyBaseSettingsPath(
  account: Pick<AccountContext, "kind">,
  sharedSettingsPath: () => string | null = claudeSettingsPath,
): string | null {
  return account.kind === "managed" ? sharedSettingsPath() : null;
}

/**
 * Where one Claude host launch reads its configuration from (#1732).
 *
 * `claudeConfigDir` is what reaches `--mcp-config`. A launch without it is
 * handed a bare `--strict-mcp-config` and no server file at all, so the viewer
 * connector its launch profile granted is dropped without a word and the
 * session's next turn retracts every `mcp__viewer__*` tool as
 * `not_configured`. Boot adoption used to answer this for managed accounts
 * only, which is how a legacy-owned seat re-hosted across its own deploy came
 * back authorised and tool-less while a fresh spawn of the same account kept
 * its connector. Every launch — fresh, boot re-host, migration successor —
 * answers it from the owning account now, whatever its kind.
 */
export function claudeHostLaunchPaths(
  account: Pick<AccountContext, "kind" | "home">,
  sharedSettingsPath: () => string | null = claudeSettingsPath,
): { claudeConfigDir: string; mcpStatePath: string; spawnPolicyBaseSettingsPath: string | null } {
  return {
    claudeConfigDir: account.home,
    /* A managed home keeps its own `.claude.json`; the legacy home's sits
       beside it, one level up. */
    mcpStatePath: account.kind === "managed"
      ? path.join(account.home, ".claude.json")
      : path.join(path.dirname(account.home), ".claude.json"),
    spawnPolicyBaseSettingsPath: structuredClaudeSpawnPolicyBaseSettingsPath(account, sharedSettingsPath),
  };
}

/**
 * The Copilot host options for one launch (docs/design/copilot-engine.md 3.3).
 * Model and effort always come from the durable launch profile, on a fresh
 * start and on a resume alike: CLI 1.0.87 fixes them per process and does not
 * persist effort with the session.
 */
export function copilotHostOptions(
  input: Pick<StructuredSpawnInput, "spec" | "account">,
  access: Pick<StructuredHostAccessMaterialization, "env" | "host">,
  initialEventCursor?: number,
): CopilotAcpHostOptions {
  const profile = input.spec.launchProfile ?? {} as LaunchProfile;
  return {
    binary: resolveCopilotBinary(process.env),
    cwd: input.spec.cwd,
    copilotHome: input.account.home,
    accountId: input.account.accountId,
    model: profile.model ?? undefined,
    effort: profile.effort ?? undefined,
    /* The bypass mode is the only one that grants every tool up front; any
       other profile answers each permission request through attention. */
    allowAll: !launchProfileEngineReadOnly(profile) && explicitLaunchProfileSandbox(profile) !== "restricted"
      && (profile.permissionMode ?? "bypassPermissions") === "bypassPermissions",
    allowSubagents: profile.allowSubagents,
    mcpServers: profile.mcpServers,
    ...(access.host.releaseCleanup ? { releaseCleanup: access.host.releaseCleanup } : {}),
    initialEventCursor,
    env: access.env,
  };
}

/**
 * Starts (or, for a resume successor, adopts) the Copilot host of one
 * structured launch. `overrides` is the test seam the gated BYOK integration
 * test uses to add its loopback provider; production passes none.
 */
export async function startCopilotStructuredHost(
  input: StructuredSpawnInput,
  capability: string,
  overrides: Partial<CopilotAcpHostOptions> = {},
): Promise<CopilotAcpHost> {
  const resumeSessionId = structuredResumeSessionId(input);
  const initialEventCursor = resumeSessionId
    ? startupHostSnapshot(input.registry, { engine: "copilot", sessionId: resumeSessionId }).entries[sessionKeyId({ engine: "copilot", sessionId: resumeSessionId })]?.structuredHost?.eventCursor
    : undefined;
  const access = await materializeAttemptAccess(input, capability);
  const options = { ...copilotHostOptions(input, access, initialEventCursor), ...overrides,
    assertCurrent: () => assertMemoryPreparedStartCurrent(input) };
  await input.authorize?.();
  return resumeSessionId
    ? await CopilotAcpHost.adopt(resumeSessionId, options)
    : await CopilotAcpHost.start(options);
}

/** Antigravity host options for one launch (docs/design/antigravity-engine.md §3.3). */
export async function antigravityHostOptions(
  input: Pick<StructuredSpawnInput, "spec" | "account"> & Partial<Pick<StructuredSpawnInput, "receipt" | "registry">>,
  access: Pick<StructuredHostAccessMaterialization, "env" | "host">,
  initialEventCursor?: number,
  onMemoryPrepared?: (receipt: MemoryDeliveryReceipt) => void,
): Promise<AntigravityAcpHostOptions> {
  const profile = input.spec.launchProfile ?? {} as LaunchProfile;
  return {
    binary: resolveAntigravityBinary(process.env),
    cwd: input.spec.cwd,
    antigravityHome: input.account.home,
    accountId: input.account.accountId,
    model: profile.model ?? undefined,
    effort: profile.effort ?? undefined,
    allowAll: !launchProfileEngineReadOnly(profile) && explicitLaunchProfileSandbox(profile) !== "restricted"
      && (profile.permissionMode ?? "bypassPermissions") === "bypassPermissions",
    appendSystemPrompt: await learnedRulesForLaunchProfile(profile, input.receipt && input.registry
      ? { engine: "antigravity", ...memoryStartIdentity(input.registry, input.receipt.conversationId), cwd: input.spec.cwd, home: input.account.home, env: access.env }
      : undefined, onMemoryPrepared),
    mcpServers: profile.mcpServers,
    ...(access.host.releaseCleanup ? { releaseCleanup: access.host.releaseCleanup } : {}),
    initialEventCursor,
    env: access.env,
  };
}

/** Starts (or, for a resume successor, adopts via `session/resume`) an Antigravity ACP host. */
export async function startAntigravityStructuredHost(
  input: StructuredSpawnInput,
  capability: string,
  overrides: Partial<AntigravityAcpHostOptions> = {},
  onMemoryPrepared?: (receipt: MemoryDeliveryReceipt) => void,
): Promise<AntigravityAcpHost> {
  const profile = input.spec.launchProfile ?? {} as LaunchProfile;
  if (explicitLaunchProfileSandbox(profile) === "restricted")
    throw new Error("Antigravity cannot enforce a restricted filesystem sandbox; refusing launch");
  const resumeSessionId = structuredResumeSessionId(input);
  const initialEventCursor = resumeSessionId
    ? startupHostSnapshot(input.registry, { engine: "antigravity", sessionId: resumeSessionId }).entries[sessionKeyId({ engine: "antigravity", sessionId: resumeSessionId })]?.structuredHost?.eventCursor
    : undefined;
  const access = await materializeAttemptAccess(input, capability);
  const options = {
    ...(await antigravityHostOptions(input, access, initialEventCursor, onMemoryPrepared)),
    ...overrides,
    assertCurrent: () => assertMemoryPreparedStartCurrent(input),
  };
  await input.authorize?.();
  return resumeSessionId
    ? await AntigravityAcpHost.adopt(resumeSessionId, options)
    : await AntigravityAcpHost.start(options);
}

/** Production option builder shared by fresh and resumed Claude hosts. */
export async function claudeStructuredHostOptions(
  input: Pick<StructuredSpawnInput, "spec" | "account"> & Partial<Pick<StructuredSpawnInput, "receipt" | "registry">>,
  access: Pick<StructuredHostAccessMaterialization, "env" | "host">,
  initialEventCursor?: number,
  validateTelegramGrant?: TelegramGrantCheck,
  agentRole?: string | null,
  onMemoryPrepared?: (receipt: MemoryDeliveryReceipt) => void,
) {
  const profile = input.spec.launchProfile ?? {} as LaunchProfile;
  const launchPaths = claudeHostLaunchPaths(input.account);
  return {
    cwd: input.spec.cwd,
    claudeProjectsDir: input.account.transcriptRoot,
    ...launchPaths,
    providerAccount: Boolean(input.account.claudeProvider),
    allowSubagents: profile.allowSubagents,
    operatorDecisionForms: operatorDecisionFormsRequired(agentRole, input.spec.transcript),
    startContext: profile.startContext,
    cleanMemory: profile.cleanMemory === true,
    appendSystemPrompt: await learnedRulesForLaunchProfile(profile, input.receipt && input.registry ? { engine: "claude", ...memoryStartIdentity(input.registry, input.receipt.conversationId), cwd: input.spec.cwd, home: input.account.home, env: access.env, claudeSettingsPath: launchPaths.spawnPolicyBaseSettingsPath, providerAccount: Boolean(input.account.claudeProvider) } : undefined, onMemoryPrepared),
    mcpServers: profile.mcpServers,
    validateTelegramGrant,
    ...(profile.ownerRelayHandoffOnly ? { ownerRelayHandoffOnly: true } : {}),
    readOnly: launchProfileEngineReadOnly(profile),
    restricted: profile.sandbox === "restricted",
    model: input.account.claudeProvider
      ? profile.model === "haiku" && input.account.claudeProvider.smallFastModel
        ? input.account.claudeProvider.smallFastModel
        : input.account.claudeProvider.model
      : profile.model ?? undefined,
    effort: profile.effort ?? undefined,
    permissionMode: effectiveClaudePermissionMode({ ...profile, permissionMode: profile.permissionMode
      ?? (profile.readOnly ? "plan" : await readClaudePermissionMode(input.spec.transcript)) }),
    initialEventCursor,
    env: access.env,
    ...access.host,
  };
}

/**
 * The memory and CPU cell a structured host launches in. A fresh start, a
 * resume, boot adoption and a migration successor all build it here, so a host
 * keeps its class and its controls across restarts. Throws
 * CpuContainmentUnavailable for work that cannot be contained.
 */
export function structuredHostCell(registry: AgentRegistry, engine: AgentEngine, sessionKey: string, conversationId: ViewerConversationId | null | undefined, receipt?: SpawnReceipt): AgentMemoryCell | null {
  const { liveAgents, memberships, conversation } = registry.structuredHostPlanningFacts(conversationId);
  const cpu = planAgentCpu(workloadForMemberships(memberships));
  const profile = receipt?.launchProfile ?? conversation?.launchProfile;
  const scopes = agentMemoryScopes({ cwd: receipt?.cwd ?? profile?.cwd ?? "", project: receipt?.explicitProject ?? conversation?.project ?? profile?.project,
    role: receipt?.agentRole ?? conversation?.agentRole ?? (memberships.some(row => row.kind === "pipeline") ? PIPELINE_MEMORY_DEFAULT_ROLE : null), profile });
  const plan = planAgentMemory({ engine, sessionKey, liveAgents, cpu, memoryScopes: scopes });
  // Reconnecting the same native process keeps its original cgroup. A fresh
  // launch cannot replace this row until that scope has been retired.
  if (plan && !receipt && (engine === "codex" || engine === "claude" || engine === "copilot" || engine === "antigravity")) {
    const key: SessionKey = { engine, sessionId: sessionKey.startsWith(`${engine}:`) ? sessionKey.slice(engine.length + 1) : sessionKey };
    const retained = recordedAgentScope(startupHostSnapshot(registry, key).entries[sessionKeyId(key)]?.structuredHost);
    if (retained) {
      if (retained.bootEpoch !== systemBootEpoch()) throw new Error("retained agent scope boot identity is unavailable");
      plan.unit = retained.unit;
    }
  }
  return plan ? new AgentMemoryCell(plan) : null;
}

/** Narrow external-engine seam for launch-path tests; production passes none. */
export async function defaultStartHost(
  input: StructuredSpawnInput,
  capability: string,
  engineProcess: {
    claude?: Partial<Pick<ClaudeStreamBrokerHostOptions, "spawnProcess" | "readAuthStatus">>;
    codex?: Partial<Pick<CodexAppServerHostOptions, "spawnProcess" | "readProtocolVersion">>;
    copilot?: Partial<Pick<CopilotAcpHostOptions, "spawnProcess">>;
    antigravity?: Partial<Pick<AntigravityAcpHostOptions, "spawnProcess">>;
  } = {},
  onMemoryPrepared?: (receipt: MemoryDeliveryReceipt) => void,
  mcpInitializeDeadline?: number,
): Promise<SpawnedStructuredHost> {
  input = admittedStructuredLaunchInput(input);
  const memoryCell = structuredHostCell(input.registry, input.engine, input.receipt.launchId, input.receipt.conversationId, input.receipt);
  await input.registry.recordSpawnMemoryCapOffLoop(input.receipt.launchId, agentMemoryCapForPlan(memoryCell?.plan ?? null));
  input = admittedStructuredLaunchInput(input);
  if (input.engine === "copilot") return await startCopilotStructuredHost(input, capability, {
    ...engineProcess.copilot,
    ...(memoryCell ? { memoryCell } : {}),
  });
  if (input.engine === "antigravity") return await startAntigravityStructuredHost(input, capability, {
    ...engineProcess.antigravity,
    ...(memoryCell ? { memoryCell } : {}),
  }, onMemoryPrepared);
  const profile = input.spec.launchProfile ?? {} as LaunchProfile;
  const validateTelegramGrant: TelegramGrantCheck | undefined = profile.mcpServers.includes("telegram")
    ? () => {
      const { receipt } = admittedStructuredLaunchInput(input);
      if (telegramWithheld(id => input.registry.conversation(id as ViewerConversationId), receipt.conversationId)) return "withheld";
    }
    : undefined;
  const resumeSessionId = structuredResumeSessionId(input);
  const initialEventCursor = resumeSessionId
    ? startupHostSnapshot(input.registry, { engine: input.engine, sessionId: resumeSessionId }).entries[sessionKeyId({ engine: input.engine, sessionId: resumeSessionId })]?.structuredHost?.eventCursor
    : undefined;
  if (initialEventCursor !== undefined
    && (!Number.isSafeInteger(initialEventCursor) || initialEventCursor < 0)) {
    throw new Error("structured resume event cursor is invalid");
  }
  const access = await materializeAttemptAccess(input, capability);
  const env = access.env;
  if (mcpInitializeDeadline !== undefined) env[MCP_INITIALIZE_DEADLINE_ENV] = String(mcpInitializeDeadline);
  if (input.engine === "codex") {
    const nativeMemoryEnabled = await codexNativeMemoryEnabled(input.account.home, profile.allowSubagents, profile.cleanMemory === true);
    const options: CodexAppServerHostOptions = {
      cwd: input.spec.cwd,
      codexHome: input.account.home,
      fileAuthCredentials: input.account.kind === "managed",
      serviceTier: launchServiceTier(profile),
      model: profile.model ?? undefined,
      effort: profile.effort ?? undefined,
      allowSubagents: profile.allowSubagents,
      operatorDecisionForms: operatorDecisionFormsRequired(input.receipt.agentRole, input.receipt.artifactPath ?? input.spec.transcript),
      launchedWorker: launchedWorkerFromRecords(input.registry.conversation(input.receipt.conversationId), input.receipt, input.receipt.artifactPath ?? input.spec.transcript),
      startContext: profile.startContext,
      cleanMemory: profile.cleanMemory === true,
      nativeMemoryEnabled,
      ...(profile.ownerRelayHandoffOnly ? { ownerRelayHandoffOnly: true } : {}),
      omitSkillsInstructions: profile.omitSkillsInstructions === true || sessionOriginFor(input.receipt) === "delegated",
      developerInstructions: await learnedRulesForLaunchProfile(profile, { engine: "codex", ...memoryStartIdentity(input.registry, input.receipt.conversationId), cwd: input.spec.cwd, home: input.account.home, env, nativeMemoryEnabled }, onMemoryPrepared),
      mcpServers: profile.mcpServers,
      validateTelegramGrant,
      /* Plugin grant from the durable profile (issue #687): present only for
         an operator-launched root session that did not opt out. */
      plugins: profile.plugins,
      ...access.codex,
      ...access.host,
      approvalPolicy: profile.permissionMode ?? undefined,
      initialEventCursor,
      env,
      ...engineProcess.codex,
      assertCurrent: () => assertMemoryPreparedStartCurrent(input),
      ...(memoryCell ? { memoryCell } : {}),
    };
    try {
      await prepareDiskCleanerHost(input, access, options, input.receipt);
      await assertReadOnlyRoleSandbox(access, options);
      assertMemoryPreparedStartCurrent(input);
    } catch (error) { access.cleanup(); throw error; }
    await input.authorize?.();
    assertMemoryPreparedStartCurrent(input);
    return resumeSessionId
      ? await CodexAppServerHost.adopt(resumeSessionId, options)
      : await CodexAppServerHost.start(options);
  }
  const form = structuredClaudeLaunchForm(input);
  const options = {
    ...await claudeStructuredHostOptions(input, { env, host: access.host }, initialEventCursor, validateTelegramGrant, input.receipt.agentRole, onMemoryPrepared),
    ...engineProcess.claude,
    assertCurrent: () => assertMemoryPreparedStartCurrent(input),
    ...(memoryCell ? { memoryCell } : {}),
  };
  await input.authorize?.();
  assertMemoryPreparedStartCurrent(input);
  return form.kind === "resume"
    ? await ClaudeStreamBrokerHost.adopt(form.sessionId, options)
    : await ClaudeStreamBrokerHost.start({ ...options, ...(form.sessionId ? { sessionId: form.sessionId } : {}) });
}

export function structuredResumeSessionId(
  input: Pick<StructuredSpawnInput, "receipt" | "registry">,
): string | null {
  return resumeIdentityForReceipt(input.registry, input.receipt)?.key.sessionId ?? null;
}

async function defaultBindHost(
  registry: AgentRegistry,
  key: SessionKey,
  host: SpawnedStructuredHost,
  claimOwner: string,
  claimEpoch: number,
  releasedStatus: "unhosted" | "dead" = "unhosted",
): Promise<() => void> {
  if (key.engine === "copilot") {
    return await bindCopilotHostPersistence(registry, key, host as CopilotAcpHost, claimOwner, claimEpoch, releasedStatus);
  }
  if (key.engine === "antigravity") {
    return await bindAntigravityHostPersistence(registry, key, host as AntigravityAcpHost, claimOwner, claimEpoch, releasedStatus);
  }
  return key.engine === "codex"
    ? await bindCodexHostPersistence(registry, key, host as CodexAppServerHost, claimOwner, claimEpoch, releasedStatus)
    : await bindClaudeHostPersistence(registry, key, host as ClaudeStreamBrokerHost, claimOwner, claimEpoch, releasedStatus);
}

/**
 * Authorship of a spawn's FIRST message (#1117), from the receipt's recorded
 * delegation depth: 0 is an operator/external root whose prompt the operator
 * typed; a deeper launch was delegated, so its mandate is inter-agent traffic
 * from the parent conversation (named by its role when the registry knows one).
 * Legacy receipts without a depth stay unattributed — the feed must not guess.
 */
function spawnMessageOrigin(receipt: SpawnReceipt, registry: AgentRegistry): MessageOrigin | undefined {
  const membership = registry.readOnlySnapshot().memberships[receipt.conversationId]
    ?.find((entry) => entry.kind === "pipeline" || entry.kind === "flow");
  if (membership) return delegatusMessageOrigin(membership.kind, receipt.explicitProject ?? receipt.launchProfile.project, receipt.cwd);
  if (receipt.delegationDepth === 0) return { kind: "operator" };
  if (receipt.delegationDepth === null || receipt.delegationDepth === undefined) return undefined;
  return agentMessageOrigin(registry.readOnlySnapshot(), receipt.parentConversationId, receipt.parentConversationId
    ? registry.conversation(receipt.parentConversationId)?.agentRole : null);
}

async function defaultDeliverFirst(input: StructuredSpawnInput, artifactPath: string): Promise<void | "held"> {
  if (!input.prompt.trim() && !input.imageRefs?.length) return;
  if (input.roleMemoryRevision) {
    const clientMessageId = `spawn_${input.receipt.launchId}`;
    const priorHold = registryRowsMatching(input.registry.readOnlySnapshot(), "heldDeliveries", "clientMessageId", clientMessageId).find(delivery =>
      delivery.clientMessageId === clientMessageId
      && delivery.state === "held"
      && !!delivery.command.roleMemoryRevision
      && delivery.command.roleMemoryRevision !== input.roleMemoryRevision);
    if (priorHold) throw new RoleMemoryChanged();
  }
  const origin = spawnMessageOrigin(input.receipt, input.registry);
  const delivered = await enqueueStructuredMessage({
    path: artifactPath,
    conversationId: input.receipt.conversationId,
    clientMessageId: `spawn_${input.receipt.launchId}`,
    operationId: `spawn_message_${input.receipt.launchId}`,
    launchId: input.receipt.launchId,
    text: input.prompt,
    imageRefs: input.imageRefs,
    ...(input.roleMemoryRevision ? { roleMemoryRevision: input.roleMemoryRevision } : {}),
    ...(origin ? { origin } : {}),
  }, {
    client: () => input.client,
    registry: () => input.registry,
    enabled: () => true,
    ...(input.firstMessageAdmissionGuard ? { admissionGuard: input.firstMessageAdmissionGuard } : {}),
    ...(input.firstMessageAdmissionGuardAsync ? { admissionGuardAsync: input.firstMessageAdmissionGuardAsync } : {}),
    authorizeDispatch: input.authorize,
    authorizeBeforeWrite: projectStartSeatOperation(input.receipt.clientAttemptId) ? () => {
      input.firstMessageBeforeWrite?.();
      assertProjectStartLaunch(input.receipt, input.registry);
    } : input.firstMessageBeforeWrite,
    admissionDeadline: input.firstMessageAdmissionDeadline,
  });
  if (!delivered?.ok) {
    const message = delivered?.error ?? "structured spawn first-message delivery was unavailable";
    if (message === ROLE_MEMORY_CHANGED_MESSAGE) throw new RoleMemoryChanged();
    if (delivered?.status === 408) throw stagedLaunchDeadlineError();
    if (delivered?.transportUncertain) throw new StructuredInitialMessageTimeoutError(message);
    throw new Error(message);
  }
  if (delivered.outcome === "held") return "held";
  if (delivered.outcome !== "delivered") {
    await waitForStructuredInitialMessage(input.client, delivered.operationId);
    await settleInitialMessageReservation(input.registry, input.receipt.launchId);
  }
}

/** The terminal reason a spawned host is already dead before its first message
    landed, or null when the host is still live (or cannot be read, which stays
    recoverable reconciliation work exactly as before). */
async function terminalHostExitReason(host: SpawnedStructuredHost | null): Promise<string | null> {
  if (!host) return null;
  let state: HostState;
  try { state = await host.health(); }
  catch { return null; }
  if (state.status !== "dead") return null;
  return host.terminalExitReason?.() ?? "structured spawn host exited before its first message";
}

async function cleanupHost(host: SpawnedStructuredHost | null, binding: HostBinding, operationId: string): Promise<void> {
  await withHostStopOrigin({ path: "structured-spawn-failure-cleanup", operationId }, () => host?.release());
  let unregisterError: unknown = null;
  try {
    await binding.unregister();
  } catch (error) {
    unregisterError = error;
  }
  await binding.stopPersistence();
  if (unregisterError) throw unregisterError;
}

type SetupTreeCapture = Pick<StructuredSetupCleanupEvidence,
  "cleanupSurvivors" | "cleanupUnresolvedPids" | "cleanupIncomplete" | "cleanupTreeUnverified" | "cleanupCovered">;

/** A pre-termination snapshot is proof only for a root that was alive for the
 * whole walk. A root already dead, or one that exits during the walk, may have
 * reparented detached descendants beyond any later census, so it is recorded
 * as unresolved and unverified. */
export function captureStructuredSetupCleanupTree(roots: readonly ProcessIdentity[]): SetupTreeCapture {
  const evidence: SetupTreeCapture = {};
  const unresolvedRoot = (root: ProcessIdentity) => {
    evidence.cleanupUnresolvedPids ??= [];
    evidence.cleanupUnresolvedPids.push(root.pid);
    evidence.cleanupIncomplete = true;
    evidence.cleanupTreeUnverified = true;
  };
  try {
    for (const root of roots) {
      if (processIdentityStatus(root) !== "alive") { unresolvedRoot(root); continue; }
      const tree = captureProcessTree(root.pid);
      evidence.cleanupSurvivors ??= [];
      evidence.cleanupSurvivors.push(...tree.identities);
      if (processIdentityStatus(root) !== "alive") unresolvedRoot(root);
      else (evidence.cleanupCovered ??= []).push(root);
      if (tree.unresolved.length) {
        evidence.cleanupUnresolvedPids ??= [];
        evidence.cleanupUnresolvedPids.push(...tree.unresolved);
        evidence.cleanupIncomplete = true;
      }
    }
    evidence.cleanupSurvivors?.sort((left, right) => left.pid - right.pid
      || String(left.startIdentity).localeCompare(String(right.startIdentity)));
    evidence.cleanupUnresolvedPids?.sort((left, right) => left - right);
  } catch {
    evidence.cleanupIncomplete = true;
    evidence.cleanupTreeUnverified = true;
  }
  return evidence;
}

function processKey(identity: ProcessIdentity): string {
  return `${identity.pid}:${identity.startIdentity}`;
}

/** Merge one cleanup observation into another without discarding identities. */
export function mergeStructuredSetupCleanupEvidence(into: StructuredSetupCleanupEvidence,
  from: Partial<StructuredSetupCleanupEvidence>): void {
  for (const field of ["cleanupSurvivors", "cleanupCovered", "startWithheld", "execAckWithheld"] as const) {
    const incoming = from[field];
    if (!incoming?.length) continue;
    const known = new Set((into[field] ?? []).map(processKey));
    for (const identity of incoming) {
      if (!known.has(processKey(identity))) (into[field] ??= []).push(identity);
      known.add(processKey(identity));
    }
  }
  if (from.refused?.length) (into.refused ??= []).push(...from.refused);
  if (from.cleanupUnresolvedPids?.length) {
    into.cleanupUnresolvedPids = [...new Set([...(into.cleanupUnresolvedPids ?? []), ...from.cleanupUnresolvedPids])]
      .sort((left, right) => left - right);
  }
  if (from.cleanupIncomplete) into.cleanupIncomplete = true;
  if (from.cleanupTreeUnverified) into.cleanupTreeUnverified = true;
}

/** Snapshot every recorded or refused launch root that no transport already
 * proved gone. This is the only place the launch owner turns roots into
 * cleanup evidence; the registry decides whether that evidence is proof. */
function captureUnprovenSetupRoots(registry: AgentRegistry, launchId: string, evidence: StructuredSetupCleanupEvidence): void {
  const setup = registry.spawnReceipt(launchId)?.hostSetup;
  const known = new Set<string>();
  const roots: ProcessIdentity[] = [];
  for (const root of [...(setup?.processes ?? []), ...(evidence.refused ?? []).map(item => item.identity)]) {
    if (known.has(processKey(root))) continue;
    known.add(processKey(root));
    roots.push(root);
  }
  const proven = new Set([...(setup?.startWithheld ?? []), ...(setup?.cleanupCovered ?? []),
    ...(evidence.startWithheld ?? []), ...(evidence.cleanupCovered ?? [])].map(processKey));
  const withheldExec = [...(setup?.execAckWithheld ?? []), ...(evidence.execAckWithheld ?? [])];
  mergeStructuredSetupCleanupEvidence(evidence,
    captureStructuredSetupCleanupTree(roots.filter(root => !proven.has(processKey(root))
      && !withheldExec.some(known => known.bootEpoch === root.bootEpoch && sameRecordedProcessIdentity(known, root)))));
}

/** Replay the original owner's failure write within the foreground budget.
 * A later reaper pass can use the same evidence after writer admission returns. */
export async function settleFreshLaunchFailure(
  registry: AgentRegistry,
  launchId: string,
  reason: string,
  owner: ProcessIdentity,
  evidence: StructuredSetupCleanupEvidence,
): Promise<boolean> {
  const original = registry.spawnReceipt(launchId);
  const deadline = Date.now() + 30_000;
  let backoff = 100;
  while (Date.now() < deadline) {
    const result = await registry.failStructuredSpawnOffLoop(launchId, reason, {
      releaseSetupOwner: owner,
      setupCleanupEvidence: evidence,
      recoveryFence: (_file, current) => current.state === "starting" && !current.key && !current.pane
        && Boolean(current.admissionOwner && sameRecordedProcessIdentity(owner, current.admissionOwner)),
    });
    if (result.claimed) return true;
    const current = registry.spawnReceipt(launchId);
    if (!current || current.state !== "starting" || !current.admissionOwner
      || !sameRecordedProcessIdentity(owner, current.admissionOwner)) break;
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(backoff, Math.max(1, deadline - Date.now()))));
    backoff = Math.min(500, backoff * 2);
  }
  if (original) {
    try { await registry.retainDeferredSetupFailure(original, owner, reason, evidence); }
    catch (error) {
      spawnDiagnosticErrorFor(original.clientAttemptId, "[spawn] deferred setup cleanup evidence could not be saved", {
        launchId,
        code: (error as NodeJS.ErrnoException).code ?? "unknown",
      });
    }
  }
  return false;
}

export { stagedLaunchRecovery, type StagedLaunchRecovery };
export const STAGED_RECOVERY_BUDGET_MS = 10 * 60_000;
export const STAGED_RECOVERY_MAX_CHECKS = 16;
/**
 * How long a resume may take to publish its host (#2028, #2046).
 *
 * A resume re-opens a session that already exists: there is no first message
 * to deliver and no transcript to wait for, only a host to publish. A resume
 * that came back three seconds after the send that raised it, and runtime
 * calls measured near five seconds while a runtime-host handoff settled, both
 * fit well inside a minute. It stays far below the ten-minute settlement
 * window, so a resume that cannot publish is reported as its own failure
 * before the send it carried would be settled as unverified.
 */
export const RESUME_PUBLICATION_BOUND_MS = 60_000;

/**
 * Why a staged launch that no probe will ever advance must end now, or null.
 *
 * Two shapes: a resume still unpublished past its bound, and any recovery
 * stopped or out of budget before it published. Both were only flagged, so
 * their receipt stayed `path-pending` and the row stayed fenced for good
 * (#2028). A pipeline stage's own launch is left to the pipeline engine,
 * which fails it through its stage. Only `unpublished` qualifies: past that
 * phase a first message may have been dispatched.
 */
function unadvanceableStagedLaunch(
  receipt: SpawnReceipt,
  recovery: StagedLaunchRecovery | null,
  pipelineMember: boolean,
  now: number,
): string | null {
  if (!recovery || receipt.state !== "path-pending" || recovery.phase !== "unpublished") return null;
  const resume = receipt.purpose === "resume-successor";
  if (!resume && pipelineMember) return null;
  if (resume && now - recovery.startedAt >= RESUME_PUBLICATION_BOUND_MS) {
    return `host resume did not publish within ${RESUME_PUBLICATION_BOUND_MS / 1_000} s: ${recovery.reason}`;
  }
  if (recovery.stopped || now - recovery.startedAt >= STAGED_RECOVERY_BUDGET_MS || recovery.checks >= STAGED_RECOVERY_MAX_CHECKS) {
    return `${resume ? "host resume" : "launch"} did not publish: ${recovery.reason}`;
  }
  return null;
}

/** A dispatched launch is lookup-only. Once its observation budget ends and
 * every recorded owner is proven gone, it settles from transcript evidence or
 * reports failure. Pipeline attempts retain their engine's recovery policy. */
function lostStagedLaunch(
  file: RegistryFile,
  receipt: SpawnReceipt,
  now: number,
): boolean {
  const recovery = stagedLaunchRecovery(receipt);
  if (receipt.state !== "path-pending" || !recovery || recovery.phase === "unpublished") return false;
  if ((file.memberships[resolveConversationAlias(file, receipt.conversationId)] ?? []).some(member => member.kind === "pipeline")) return false;
  if (!recovery.stopped && now - recovery.startedAt < STAGED_RECOVERY_BUDGET_MS && recovery.checks < STAGED_RECOVERY_MAX_CHECKS) return false;
  if (receipt.admissionOwner && processIdentityStatus(receipt.admissionOwner) !== "dead") return false;
  const entry = receipt.key ? file.entries[sessionKeyId(receipt.key)] : null;
  if (entry?.structuredHost?.process && processIdentityStatus(entry.structuredHost.process) !== "dead") return false;
  if (entry?.claimOwner) {
    const owner = structuredClaimIdentity(entry.claimOwner);
    if (!owner || processIdentityStatus(owner) !== "dead") return false;
  }
  if (entry?.structuredTerminationSurvivors?.some(identity => processIdentityStatus(identity) !== "dead")) return false;
  return true;
}

/**
 * Settles a staged launch that will never publish as failed, and retires the
 * host it started (#2028). The receipt is claimed first, which also clears the
 * row's publication marker when the row names this launch, so the
 * conversation reads `reclaimed` and the next message resumes it cleanly. An
 * idle host of a finished stage loses nothing: its session is in its
 * transcript.
 */
export async function failStagedResume(
  launchId: string,
  registry: AgentRegistry,
  client: RuntimeHostClient,
  reason: string,
  options: Omit<LaunchReapOptions, "spawnStatus" | "failUnreadOperation"> = {},
): Promise<{ claimed: boolean; receipt: SpawnReceipt | null }> {
  const operation = await client.operationStatus(launchId).catch(() => null);
  options.assertActive?.();
  const failed = await failStructuredLaunchAndReap(launchId, registry, client, reason.slice(0, 240), {
    ...options,
    spawnStatus: operation?.receipt.status ?? null,
    failUnreadOperation: true,
  });
  if (failed.claimed) stagedContinuations.delete(launchId);
  return failed;
}
export async function writeStagedRecovery(registry: AgentRegistry, launchId: string, recovery: StagedLaunchRecovery, recoveryFence?: Parameters<AgentRegistry["preserveSpawnArtifactOwnership"]>[2]): Promise<boolean> {
  const observed = registry.spawnRecoverySnapshot([launchId]);
  const receipt = observed.receipts[launchId];
  const entry = receipt?.key ? observed.entries[sessionKeyId(receipt.key)] : null;
  const written = await registry.deliveryWriteOrBusy({ label: "registry.staged-recovery", operationId: launchId }, () =>
    registry.preserveSpawnArtifactOwnership(launchId, STAGED_RECOVERY_PREFIX + JSON.stringify(recovery), (file, latest) => {
      const current = latest.key ? file.entries[sessionKeyId(latest.key)] : null;
      return latest.error === receipt?.error && latest.state === receipt.state
        && current?.claimOwner === entry?.claimOwner && current?.claimEpoch === entry?.claimEpoch
        && (recoveryFence?.(file, latest) ?? true);
    }));
  if (!written && !recoveryFence) {
    const current = registry.spawnRecoverySnapshot([launchId]).receipts[launchId];
    if (current?.state === "completed" && current.conversationId === receipt?.conversationId) return true;
    throw new Error("staged launch ownership changed during registry admission");
  }
  return written;
}
export function isTransientStagedLaunchFailure(error: unknown): boolean {
  if (isRuntimeHostTransportFailure(error)) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string; status?: number }).code;
  if (["UNAUTHORIZED", "FORBIDDEN", "INVALID_REQUEST", "AUTH_REQUIRED", "ENOENT", "ECONNREFUSED"].includes(code ?? "")) return false;
  return ["ETIMEDOUT", "ECONNRESET", "EPIPE", "EBUSY", "HOST_BUSY", "RUNTIME_HOST_BUSY", "RUNTIME_HOST_UNAVAILABLE", "runtime-host-unavailable"].includes(code ?? "")
    || (error as Error & { status?: number }).status === 503
    || (error instanceof RuntimeHostUnavailableError && /\b(?:503|busy)\b/i.test(error.message))
    || error instanceof StructuredDeliveryControllerUnavailableError;
}
function stagedRecoveryFailureReason(error: unknown): string {
  return error instanceof Error ? hardenedRedact(error.message).replace(/\s+/g, " ").trim().slice(0, 240) : "runtime recovery failed";
}
type StagedContinuation = {
  host: SpawnedStructuredHost;
  pendingRelease?: { registry: AgentRegistry; owner: ProcessIdentity };
  owns: () => Promise<boolean>;
  publish: (eligible?: () => boolean) => Promise<void>;
  deliver: (eligible?: () => boolean, deadlineExpired?: () => boolean, admissionDeadline?: number) => Promise<void | "held">;
};
const stagedStore = process as typeof process & {
  __llvStagedContinuations?: Map<string, StagedContinuation>;
  __llvStagedRecoveryWork?: Map<string, Promise<SpawnReceipt>>;
};
const stagedContinuations = stagedStore.__llvStagedContinuations ??= new Map<string, StagedContinuation>();
const stagedRecoveryWork = stagedStore.__llvStagedRecoveryWork ??= new Map<string, Promise<SpawnReceipt>>();

/** Drop only the in-memory continuation whose exact launch has durably failed.
 * This also closes the receipt-settlement handoff where the failure committed
 * before the pipeline could finish replacing its attempt. */
export function releaseFailedStagedLaunchContinuation(
  launchId: string, conversationId: string, registry: AgentRegistry,
): boolean {
  const receipt = registry.spawnReceipt(launchId);
  if (receipt?.state !== "failed" || receipt.conversationId !== conversationId) return false;
  stagedContinuations.delete(launchId);
  return true;
}

/** One probe per wake. No sleep, new host, retry operation, or new message id.
 * Only the process holding the staged host can publish or dispatch. Other
 * controllers adopt the completed receipt without actuating this launch. */
export async function recoverStagedStructuredLaunch(
  launchId: string,
  registry: AgentRegistry,
  client: RuntimeHostClient,
  options: { now?: () => number; eligible?: () => boolean; assertActive?: () => void; reap?: Omit<LaunchReapOptions, "spawnStatus" | "failUnreadOperation">; curationSources?: SeatTickSources } = {},
): Promise<SpawnReceipt> {
  options.assertActive?.();
  const inFlight = stagedRecoveryWork.get(launchId);
  if (inFlight) return inFlight;
  const work = async (): Promise<SpawnReceipt> => {
    const read = () => registry.spawnReceipt(launchId)!;
    const continuation = stagedContinuations.get(launchId);
    const release = continuation?.pendingRelease;
    // Only the foreground call that finished setup can leave this handoff.
    // Retry once per wake, under the original admission owner fence. A
    // refused writer leaves both the handoff and recovery budget untouched.
    if (continuation && release?.registry === registry) {
      const result = await registry.deliveryWrite({ label: "spawn.admission.release", operationId: launchId }, () => {
        options.assertActive?.();
        if (stagedContinuations.get(launchId) !== continuation || continuation.pendingRelease !== release) return;
        return registry.releaseStructuredSpawnAdmissionOwner(launchId, release.owner);
      });
      options.assertActive?.();
      if (!result.acquired || !result.value) return read();
      if (result.value.released || !result.value.receipt.admissionOwner
        || !sameRecordedProcessIdentity(result.value.receipt.admissionOwner, release.owner)) delete continuation.pendingRelease;
    }
    const initial = registry.spawnRecoverySnapshot([launchId]);
    const receipt = initial.receipts[launchId];
    if (!receipt) throw new Error("unknown staged launch receipt");
    let recovery = stagedLaunchRecovery(receipt);
    const now = options.now ?? Date.now;
    // Foreground setup owns this launch until it explicitly hands recovery
    // back. A different live process cannot race its publication or send.
    if (receipt.admissionOwner && processIdentityStatus(receipt.admissionOwner) !== "dead") return receipt;
    const memberships = registry.conversationMemberships(registry.canonicalConversationId(receipt.conversationId));
    const pipelineMember = !receipt.workerProject && memberships.some((membership) => membership.kind === "pipeline");
    /* Before the gates below: a launch that no process can advance is exactly
       the one that must end, whoever holds its host (#2028). */
    const unadvanceable = unadvanceableStagedLaunch(receipt, recovery, pipelineMember, now());
    if (unadvanceable) {
      const key = receipt.key ? sessionKeyId(receipt.key) : null;
      const entry = key ? initial.entries[key] : null;
      const failed = await failStagedResume(launchId, registry, client, unadvanceable, {
        ...options.reap,
        assertActive: options.assertActive,
        recoveryFence: (file, current) => {
          const writer = key ? file.entries[key] : null;
          const originalProcess = entry?.structuredHost?.process;
          const process = writer?.structuredHost?.process;
          return current.state === "path-pending" && current.error === receipt.error
            && current.conversationId === receipt.conversationId && current.artifactPath === receipt.artifactPath
            && (current.key ? sessionKeyId(current.key) : null) === key
            && (!current.admissionOwner || processIdentityStatus(current.admissionOwner) === "dead")
            && writer?.structuredHostOperationId === entry?.structuredHostOperationId
            && writer?.claimOwner === entry?.claimOwner && writer?.claimEpoch === entry?.claimEpoch
            && (originalProcess ? !!process && sameRecordedProcessIdentity(process, originalProcess) : !process)
            && (options.reap?.recoveryFence?.(file, current) ?? true);
        },
      });
      return failed.receipt ?? read();
    }
    if (lostStagedLaunch(registry.readOnlySnapshot(), receipt, now())) {
      if (receipt.artifactPath && hasUserAuthoredMessage(receipt.artifactPath, receipt.engine)) {
        const entry = receipt.key ? startupHostSnapshot(registry, receipt.key).entries[sessionKeyId(receipt.key)] : null;
        const evidence = !entry && receipt.key ? {
          key: receipt.key, artifactPath: receipt.artifactPath, cwd: receipt.cwd ?? "", accountId: receipt.accountId,
          launchProfile: receipt.launchProfile, status: "dead" as const, host: null, structuredHost: null,
          claimEpoch: 0, claimOwner: null, pendingAction: null,
        } : undefined;
        const recovered = (await registry.deliveryWriteOrBusy({ label: "registry.recoverStructuredSpawnFromEvidence" }, registry.recoverStructuredSpawnFromEvidence.bind(registry, launchId, evidence)));
        if (recovered.kind === "settled") stagedContinuations.delete(launchId);
        return read();
      }
      const reason = `lost before its first turn: host exited after first-message dispatch (${recovery!.phase}); no transcript was written; last check: ${recovery!.reason}`;
      const failed = await failStagedResume(launchId, registry, client, reason, {
        ...options.reap,
        assertActive: options.assertActive,
        recoveryFence: (file, current) => current.error === receipt.error
          && current.artifactPath === receipt.artifactPath && lostStagedLaunch(file, current, now())
          && !(current.artifactPath && hasUserAuthoredMessage(current.artifactPath, current.engine)),
      });
      return failed.receipt ?? read();
    }
    // Pipeline launches are advanced only by the engine's outside-lease probe.
    // Startup reconciliation also runs under pipeline admission, and a generic
    // reaper must not dispatch through a paused or replaced attempt.
    if (!options.eligible && pipelineMember) return receipt;
    if (!recovery || receipt.state !== "path-pending" || recovery.stopped || now() < recovery.nextTryAt
      || options.eligible?.() === false) return receipt;
    if (projectStartSeatOperation(receipt.clientAttemptId)) {
      try { assertProjectStartLaunch(receipt, registry); }
      catch { return receipt; }
      const assertActive = options.assertActive;
      options = { ...options, assertActive: () => {
        assertActive?.();
        assertProjectStartLaunch(receipt, registry);
      } };
    }
    const host = continuation?.host ?? structuredDeliveryHostForConversation(receipt.conversationId);
    const writer = receipt.key ? startupHostSnapshot(registry, receipt.key).entries[sessionKeyId(receipt.key)] : null;
    // A successor with no local host still observes the original operations.
    // Publication and dispatch continue to require the current writer.
    const ownsHost = Boolean(host && writer?.claimOwner && receipt.key && (continuation ? await continuation.owns()
      : writer.claimOwner === `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`));
    options.assertActive?.();
    if (!ownsHost && writer?.claimOwner) {
      const owner = structuredClaimIdentity(writer.claimOwner);
      // A replacement writer can be starting its host while the row retains
      // the previous native process. Its live or unverified claim still owns
      // setup, regardless of that old process's death.
      if (!owner || processIdentityStatus(owner) !== "dead") return receipt;
    }
    // Downtime before the first probe is not sixteen failed checks. Start its
    // bounded observation window once, persisted before the first I/O.
    if (recovery.checks === 0 && now() - recovery.startedAt >= STAGED_RECOVERY_BUDGET_MS) {
      recovery = { ...recovery, startedAt: now() };
    }
    let observedError = receipt.error;
    const matches = (latest: SpawnReceipt | undefined, entry: AgentRegistryEntry | null | undefined) => {
      options.assertActive?.();
      return latest?.state === "path-pending" && latest.conversationId === receipt.conversationId
        && latest.error === observedError
        && (latest.key ? !!receipt.key && sessionKeyId(latest.key) === sessionKeyId(receipt.key) : !receipt.key)
        && entry?.claimOwner === writer?.claimOwner && entry?.claimEpoch === writer?.claimEpoch
        && (ownsHost ? entry?.structuredHost?.writerClaimEpoch === writer!.claimEpoch : entry?.status === writer?.status)
        && options.eligible?.() !== false;
    };
    const current = () => {
      const snapshot = registry.spawnRecoverySnapshot([launchId]);
      return matches(snapshot.receipts[launchId], receipt.key ? snapshot.entries[sessionKeyId(receipt.key)] : null);
    };
    const publicationDeadline = recovery.startedAt + (receipt.purpose === "resume-successor"
      ? RESUME_PUBLICATION_BOUND_MS : STAGED_RECOVERY_BUDGET_MS);
    const deadlineExpired = () => now() >= publicationDeadline;
    const canPublishOrDispatch = () => {
      if (deadlineExpired() || !current()) return false;
      if (!receipt.workerProject) return true;
      assertWorkerDestination(receipt);
      const worker = receipt.workerGrant && activeWorker(receipt.workerGrant.id);
      return !!worker?.dispatched && worker.binding === receipt.launchId && worker.conversation === receipt.conversationId;
    };
    const persist = async (value: StagedLaunchRecovery) => {
      // Compare the recovery record and writer inside the transaction: another
      // observer's uncertainty or a replacement writer must win over this read.
      const written = await writeStagedRecovery(registry, launchId, value, (file, latest) => Boolean(matches(latest,
        receipt.key ? file.entries[sessionKeyId(receipt.key)] : null)));
      if (written) observedError = STAGED_RECOVERY_PREFIX + JSON.stringify(value);
      return written;
    };
    const stop = async (reason: string) => {
      await persist({ ...recovery!, stopped: true, reason });
      return read();
    };
    if (now() - recovery.startedAt >= STAGED_RECOVERY_BUDGET_MS || recovery.checks >= STAGED_RECOVERY_MAX_CHECKS) {
      return stop(`runtime host recovery exhausted after ${recovery.checks} checks; original launch and first-message operation inspected; last result: ${recovery.reason}`);
    }
    recovery = { ...recovery, checks: recovery.checks + 1 };
    // Persist the next wake before I/O, so a controller restart cannot reset it.
    recovery.nextTryAt = Math.min(recovery.startedAt + STAGED_RECOVERY_BUDGET_MS,
      now() + Math.min(60_000, 1_000 * 2 ** Math.min(recovery.checks, 6)));
    if (!await persist(recovery)) return read();
    try {
      // Read ORIGINAL ids. A timeout is unknown; it cannot stand in for null.
      const launch = await client.operationStatus(launchId);
      options.assertActive?.();
      const message = await client.operationStatus(`spawn_message_${launchId}`);
      options.assertActive?.();
      if (!current()) return read();
      for (const [id, operation] of [[launchId, launch], [`spawn_message_${launchId}`, message]] as const) {
        if (operation && (operation.receipt.operationId !== id || operation.receipt.conversationId !== receipt.conversationId)) {
          return stop("runtime operation identity conflicts with the staged launch");
        }
      }
      // A successor can observe a message the old controller never recorded.
      // Its presence fences replacement even while its receipt is queued.
      if (message && recovery.phase === "unpublished") {
        recovery = { ...recovery, phase: "uncertain" };
        if (!await persist(recovery)) return read();
      }
      if (launch && FAILED_SPAWN_OPERATION_STATUSES.has(launch.receipt.status)) return stop(launch.receipt.reason ?? `original launch ended as ${launch.receipt.status}`);
      const messageFailure = failedOperationReason(message, "original first message");
      if (messageFailure === ROLE_MEMORY_CHANGED_MESSAGE) {
        const failed = await failStagedResume(launchId, registry, client, messageFailure, {
          ...options.reap, assertActive: options.assertActive,
        });
        return failed.receipt ?? read();
      }
      if (messageFailure) return stop(messageFailure);
      if (!launch) throw new RuntimeHostUnavailableError("original launch operation is not visible", "HOST_BUSY");
      const delivered = recovery.phase === "delivered" || (message && INITIAL_MESSAGE_DELIVERED.has(message.receipt.status));
      if (delivered) {
        recovery = { ...recovery, phase: "delivered" };
        if (!await persist(recovery) || !current()) return read();
        if (!receipt.artifactPath || !structuredTranscriptIsReadable(receipt.artifactPath)) return read();
        await client.transitionOperation(launchId, "delivered");
        options.assertActive?.();
        if (!current()) return read();
        const entry = receipt.key ? startupHostSnapshot(registry, receipt.key).entries[sessionKeyId(receipt.key)] : null;
        const live = entry?.structuredHost?.process && entry.claimOwner && entry.status !== "dead" && entry.status !== "unhosted";
        if (!live && (entry?.structuredHost?.process || entry?.claimOwner)) return read();
        const result = (await registry.deliveryWriteOrBusy({ label: "registry.recoverStructuredSpawnFromEvidence" }, registry.recoverStructuredSpawnFromEvidence.bind(registry, launchId)));
        if (result.kind === "conflict") return stop(`staged launch settlement conflict: ${result.code}`);
        stagedContinuations.delete(launchId);
        return read();
      }
      // A send that may have crossed the wire is lookup-only, even when a
      // successful lookup says absent. A delayed request may still arrive.
      if (recovery.phase === "uncertain" || message) {
        await persist({ ...recovery, reason: `original first-message lookup: ${message?.receipt.status ?? "absent; publication remains uncertain"}` });
        return read();
      }
      assertProactiveTaskExecution([...(receipt.failureReporting?.taskIds ?? []),
        ...proactiveConversationTaskIds([receipt.conversationId, receipt.parentConversationId], registry)], undefined, () => proactiveConversationContext(receipt.conversationId, registry, { id: receipt.accountId, engine: receipt.engine as "claude" | "codex", model: receipt.launchProfile.model }));
      if (!ownsHost || !host || !receipt.key || !receipt.artifactPath) throw new RuntimeHostUnavailableError("staged host is awaiting its original owner", "HOST_BUSY");
      if (continuation && !await continuation.owns()) return read();
      if (!current()) return read();
      let curatorAuthorize: () => void;
      try {
        const curator = await curatorReceiptAdmission(receipt, registry, options.curationSources);
        curatorAuthorize = () => {
          assertProactiveTaskExecution([...(receipt.failureReporting?.taskIds ?? []),
            ...proactiveConversationTaskIds([receipt.conversationId, receipt.parentConversationId], registry)], undefined, () => proactiveConversationContext(receipt.conversationId, registry, { id: receipt.accountId, engine: receipt.engine as "claude" | "codex", model: receipt.launchProfile.model }));
          curator();
        };
        options.assertActive?.();
        curatorAuthorize();
      } catch (error) {
        return stop(stagedRecoveryFailureReason(error));
      }
      if (!canPublishOrDispatch()) return read();
      if (continuation) await continuation.publish(canPublishOrDispatch);
      else await publishStructuredDeliveryHost({ key: receipt.key, host: host as SpawnedStructuredHost }, async () => {
        if (!canPublishOrDispatch()) return false;
        curatorAuthorize();
        return true;
      }, undefined, launchId);
      if ((continuation && !await continuation.owns()) || !canPublishOrDispatch()) return read();
      curatorAuthorize();
      if (continuation) {
        // Persist uncertainty immediately before dispatch. A crash at this
        // boundary must never authorize a second first message.
        recovery = { ...recovery, phase: "uncertain" };
        if (!await persist(recovery) || !current()) return read();
        curatorAuthorize();
        if (!canPublishOrDispatch()) {
          if (current()) await persist({ ...recovery, phase: "unpublished", reason: "publication budget expired before the first prompt" });
          return read();
        }
        const outcome = await continuation.deliver(canPublishOrDispatch, deadlineExpired, publicationDeadline);
        if (current()) {
          recovery = outcome === "held"
            ? { ...recovery, phase: "unpublished", reason: "first message held before dispatch" }
            : { ...recovery, phase: "delivered", reason: "first message delivered; transcript publication pending" };
          await persist(recovery);
        }
      } else {
        const effect = await structuredSpawnEffectForLaunch(client, launchId, options.assertActive);
        if (!effect || effect.conversationId !== receipt.conversationId || effect.cwd !== receipt.cwd) return stop("original launch payload could not be verified");
        const images = parseStructuredImageRefs(effect.images ?? [], 16);
        if (typeof effect.prompt !== "string" || images === null) return stop("original launch payload is invalid");
        const roleMemoryRevision = effect.roleMemoryRevision;
        if (roleMemoryRevision !== undefined
          && (typeof roleMemoryRevision !== "string" || !/^[a-f0-9]{64}$/.test(roleMemoryRevision))) {
          return stop("original launch role-memory revision is invalid");
        }
        if (!canPublishOrDispatch()) return read();
        curatorAuthorize();
        const origin = spawnMessageOrigin(receipt, registry);
        // Payload lookup and validation cannot publish a message. Keep their
        // failures retryable; uncertainty starts only at the dispatch boundary.
        recovery = { ...recovery, phase: "uncertain" };
        if (!await persist(recovery) || !current()) return read();
        curatorAuthorize();
        if (!canPublishOrDispatch()) {
          if (current()) await persist({ ...recovery, phase: "unpublished", reason: "publication budget expired before the first prompt" });
          return read();
        }
        const result = await enqueueStructuredMessage({ path: receipt.artifactPath, conversationId: receipt.conversationId,
          clientMessageId: `spawn_${launchId}`, operationId: `spawn_message_${launchId}`, launchId, text: effect.prompt, imageRefs: images,
          ...(typeof roleMemoryRevision === "string" ? { roleMemoryRevision } : {}),
          ...(origin ? { origin } : {}), admissionGuard: () => {
            options.assertActive?.();
            curatorAuthorize();
            if (!canPublishOrDispatch()) throw new Error("staged launch lost ownership before its first prompt");
          },
        }, { client: () => client, registry: () => registry, enabled: () => true,
          authorizeDispatch: () => {
            options.assertActive?.();
            curatorAuthorize();
            if (deadlineExpired()) throw stagedLaunchDeadlineError();
            if (!current()) throw stagedLaunchAuthorityLostError();
          },
          authorizeBeforeWrite: () => {
            options.assertActive?.();
            curatorAuthorize();
            if (deadlineExpired()) throw stagedLaunchDeadlineError();
            if (!current()) throw stagedLaunchAuthorityLostError();
          },
          admissionDeadline: publicationDeadline,
        });
        if (!result?.ok) {
          const reason = result?.error ?? "original first-message admission failed";
          if (reason === "Role-memory privacy changed; retrying before dispatch") throw new RoleMemoryChanged();
          if (result?.status === 408) throw stagedLaunchDeadlineError();
          if (result?.transportUncertain) throw new StructuredInitialMessageTimeoutError(reason);
          if (result?.status === 503) throw Object.assign(new Error(reason), { status: 503 });
          throw new Error(reason);
        }
        if (result.outcome === "held" && current()) {
          await persist({ ...recovery, phase: "unpublished", reason: "first message held before dispatch" });
        }
      }
      return read();
    } catch (error) {
      if ((error as { code?: string } | null)?.code === STAGED_LAUNCH_AUTHORITY_LOST_CODE) return read();
      if ((error as { code?: string } | null)?.code === STAGED_LAUNCH_DEADLINE_CODE) {
        const failed = await failStagedResume(launchId, registry, client,
          "staged launch publication deadline expired before the first prompt", {
            ...options.reap, assertActive: options.assertActive,
            recoveryFence: (file, latest) => deadlineExpired()
              && matches(latest, receipt.key ? file.entries[sessionKeyId(receipt.key)] : null)
              && (options.reap?.recoveryFence?.(file, latest) ?? true),
          });
        return failed.receipt ?? read();
      }
      if (!current()) return read();
      const privacyDeferral = roleMemoryDeferralReason(error);
      if (privacyDeferral) {
        if (error instanceof RoleMemoryPreparationDeferred) {
          const reason = stagedRecoveryFailureReason(error);
          spawnDiagnosticErrorFor(receipt.clientAttemptId, "[spawn] staged role-memory preparation deferred", {
            launchId, phase: recovery.phase, cause: reason,
          });
          try {
            await persist({ ...recovery, reason });
          } catch (diagnosticWriteError) {
            // A lost diagnostic ACK cannot replace the original privacy refusal
            // or skip the fenced cleanup of this already-dispatched launch.
            spawnDiagnosticErrorFor(receipt.clientAttemptId, "[spawn] staged role-memory recovery diagnostic write failed", {
              launchId, phase: recovery.phase, cause: stagedRecoveryFailureReason(diagnosticWriteError),
            });
          }
        }
        const failed = await failStagedResume(launchId, registry, client, privacyDeferral, {
          ...options.reap, assertActive: options.assertActive,
        });
        return failed.receipt ?? read();
      }
      if (!isTransientStagedLaunchFailure(error) && !(error instanceof StructuredInitialMessageTimeoutError)) return stop(stagedRecoveryFailureReason(error));
      await persist({ ...recovery, reason: stagedRecoveryFailureReason(error) });
      return read();
    }
  };
  const promise = work();
  stagedRecoveryWork.set(launchId, promise);
  try { return await promise; }
  finally { if (stagedRecoveryWork.get(launchId) === promise) stagedRecoveryWork.delete(launchId); }
}

export async function spawnStructuredConversation(
  input: StructuredSpawnInput,
  dependencies: StructuredSpawnDependencies = {},
): Promise<SpawnResponse> {
  const authorize = input.authorize;
  input = { ...input, authorize: async () => {
    assertProactiveTaskExecution([...(input.receipt.failureReporting?.taskIds ?? []),
      ...proactiveConversationTaskIds([input.receipt.conversationId, input.receipt.parentConversationId], input.registry)], undefined, () => proactiveConversationContext(input.receipt.conversationId, input.registry, { id: input.receipt.accountId, engine: input.receipt.engine as "claude" | "codex", model: input.receipt.launchProfile.model }));
    await authorize?.();
    assertProactiveTaskExecution([...(input.receipt.failureReporting?.taskIds ?? []),
      ...proactiveConversationTaskIds([input.receipt.conversationId, input.receipt.parentConversationId], input.registry)], undefined, () => proactiveConversationContext(input.receipt.conversationId, input.registry, { id: input.receipt.accountId, engine: input.receipt.engine as "claude" | "codex", model: input.receipt.launchProfile.model }));
  } };
  const assertMemberCurrent = () => {
    if (!input.receipt.launchProfile.workspace) return;
    const current = input.registry.spawnReceipt(input.receipt.launchId);
    if (!current) throw new Error("member launch receipt is unavailable");
    assertMemberLaunchAllowed(current);
  };
  if (input.receipt.launchProfile.workspace) {
    const authorize = input.authorize;
    input = { ...input, authorize: async () => {
      assertMemberCurrent();
      await authorize?.();
      assertMemberCurrent();
    } };
  }
  const bindHost = dependencies.bindHost ?? defaultBindHost;
  const publishHost = dependencies.publishHost
    ?? ((key, host, ownsOperation, stagedLaunchId) => publishStructuredDeliveryHost({ key, host }, ownsOperation, undefined, stagedLaunchId));
  const deliverFirst = dependencies.deliverFirst ?? defaultDeliverFirst;
  const processIdentity = dependencies.processIdentity ?? (() => captureProcessIdentity(process.pid));
  const now = dependencies.now ?? Date.now;
  const admissionRetry = { now, ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}) };
  const operationId = input.receipt.launchId;
  const foregroundAdmissionOwner = input.receipt.admissionOwner;
  const assertWorkerDispatch = () => {
    assertWorkerDestination(input.receipt);
    if (!input.receipt.workerProject) return;
    const worker = input.receipt.workerGrant && activeWorker(input.receipt.workerGrant.id);
    if (!worker?.dispatched || worker.binding !== operationId || worker.conversation !== input.receipt.conversationId)
      throw new Error("worker grant is no longer current");
  };
  const resumeSessionId = structuredResumeSessionId(input);
  const resumeKey = resumeSessionId ? sessionKey(input.engine, resumeSessionId) : null;
  const resumeIdentity = resumeIdentityForReceipt(input.registry, input.receipt);
  let host: SpawnedStructuredHost | null = null;
  let runtimeAdmitted = false;
  let hostStartRequested = false;
  let nativeSetupPending = false;
  let setupCleanupConfirmed = false;
  let settlingUnstagedFailure = false;
  let setupCustodyActive = true;
  const setupCleanupEvidence: StructuredSetupCleanupEvidence = {};
  const confirmSetupCleanup = async () => {
    if (foregroundAdmissionOwner && !await input.registry.deliveryWriteOrBusy({ label: "spawn.setup-cleanup", operationId }, () =>
      input.registry.confirmStructuredHostSetupCleanup(operationId, foregroundAdmissionOwner, setupCleanupEvidence)))
      throw new Error("structured setup exec custody evidence is unavailable");
    setupCleanupConfirmed = true;
    setupCustodyActive = false;
  };
  const binding: HostBinding = { stopPersistence: () => {}, unregister: async () => {} };
  let key: SessionKey | null = null;
  let forgetUnpublishedHost = () => {};
  let launchReleased = false;
  let publicationWriter: Pick<AgentRegistryEntry, "claimOwner" | "claimEpoch"> | null = null;
  let admissionDeferred = false;
  let adoptionClaim: AgentRegistryEntry | null = null;
  let adoptionClaimTransferred = false;
  let adoptionClaimContended = false;
  let durableSetupTimedOut = false;
  let durableSetupDeadline = 0;
  let caughtFailure: unknown;
  let materializationPending = false;
  let durableSetupTimer: ReturnType<typeof setTimeout> | null = null;
  let durableSetupTimeout: Promise<never> | null = null;
  const clearDurableSetupTimeout = () => {
    if (durableSetupTimer !== null) clearTimeout(durableSetupTimer);
    durableSetupTimer = null;
    durableSetupTimeout = null;
  };
  const withinDurableSetup = <T>(work: Promise<T>): Promise<T> => {
    if (!durableSetupTimeout) return work;
    return Promise.race([work, durableSetupTimeout]);
  };
  const assertAdmissionCurrent = () => {
    input.admissionActive?.();
    const current = input.registry.spawnRecoverySnapshot([operationId]).receipts[operationId];
    if (current) assertMemberLaunchAllowed(current);
    if (!current || ["failed", "conflicted", "completed"].includes(current.state)
      || (foregroundAdmissionOwner && (!current.admissionOwner
        || !sameRecordedProcessIdentity(foregroundAdmissionOwner, current.admissionOwner)))) {
      throw new Error("structured spawn admission ownership changed");
    }
  };
  try {
    input = admittedStructuredLaunchInput(input);
    // Quota queues accepted by an earlier generation start their deployment
    // budget only when capacity is admitted, before their first runtime call.
    if (foregroundAdmissionOwner && input.receipt.transport === "structured" && input.receipt.purpose === "launch"
      && input.receipt.queuedPinnedSpawn && !input.receipt.queuedPinnedSpawn.admissionDeadlineAt) {
      const admitted = await input.registry.deliveryWrite({ label: "spawn.begin-queued-admission", operationId }, () => {
        assertAdmissionCurrent();
        const current = input.registry.spawnReceipt(operationId);
        if (!current?.queuedPinnedSpawn) throw new Error("structured spawn admission payload changed");
        if (current.queuedPinnedSpawn.admissionDeadlineAt) return current;
        const startedAt = now();
        return input.registry.queuePinnedSpawn(operationId, { ...current.queuedPinnedSpawn,
          retryAt: new Date(startedAt).toISOString(),
          admissionDeadlineAt: new Date(startedAt + DEPLOY_ADMISSION_BUDGET_MS).toISOString(),
        }, current.launchProfile.title ?? current.queuedPinnedSpawn.spec.windowName);
      });
      if (!admitted.acquired) {
        return { ok: true, target: null, path: null, launchId: operationId, conversationId: input.receipt.conversationId,
          launched: false, retrySafe: false, initialMessage: "queued", state: "starting", transport: "structured" };
      }
      input = { ...input, receipt: admitted.value };
    }
    assertSpawnMemoryAvailable();
    const assertResumeSurvivorsRetired = () => {
      if (!resumeKey) return;
      const entry = startupHostSnapshot(input.registry, resumeKey).entries[sessionKeyId(resumeKey)];
      const survivors = entry?.structuredTerminationSurvivors ?? [];
      if (survivors.length > 0) {
        throw new Error(`structured resume host termination still has live survivors: termination-survivors; ${
          describeProcesses(survivors.filter(identity => processIdentityStatus(identity) !== "dead").map(identity => identity.pid))}`);
      }
    };
    /* Refuse before runtime admission, and repeat after its async boundary.
       A terminal failed spawn can clear structuredHost while its captured
       descendants remain alive; those identities fence every replacement. */
    assertResumeSurvivorsRetired();
    /* Bypass acceptance and project trust are staged in the managed home
       before runtime admission: no structured launch may ever wait at an
       interactive acceptance gate, whichever caller reached this point. */
    if (input.engine === "claude" && input.account.kind === "managed") {
      prepareManagedClaudeSpawnHome(input.account.home, input.spec.cwd);
    }
    const imageRefs = input.imageRefs ?? [];
    const content = input.prompt.trim() || imageRefs.length
      ? structuredContent(input.prompt, imageRefs)
      : null;
    // The journal can accept spawn before its RPC acknowledgement returns.
    // Publish setup ownership before that await so registering work stays live.
    if (resumeKey && resumeIdentity) {
      if (!await recoverMemberAdoption(input.registry, resumeKey, assertAdmissionCurrent)) {
        adoptionClaimContended = true;
        throw new Error("structured resume setup cleanup is pending");
      }
      assertAdmissionCurrent();
      const claimDecision: StructuredHostClaimDecision = { refusal: null };
      const claimResume = () => input.registry.deliveryWriteOrBusy({ label: "registry.resume-claim" }, () => {
        assertResumeSurvivorsRetired();
        input.resumeAdmission?.beforeClaim();
        return input.registry.claimStructuredHost(resumeKey, processIdentity(), {
          allowUnhosted: true, setupHost: pendingColumns(input.engine), decision: claimDecision,
          setupEntry: { artifactPath: resumeIdentity.artifactPath, cwd: input.spec.cwd,
            accountId: input.account.accountId, launchProfile: input.spec.launchProfile },
        });
      });
      adoptionClaim = await claimResume();
      if (!adoptionClaim && claimDecision.refusal === "writer-owned") {
        // A previous setup may have finished draining since its failure.
        // Reconcile under its original fences before retrying this claim.
        await input.registry.reconcileFailedLaunchSetup(Date.now() + 1_000);
        adoptionClaim = await claimResume();
      }
      /* Retire the exact orphan custody before retrying a refused claim.
         Terminal rows can still record a live engine (#2790); a nonterminal
         row qualifies only with a proven-dead engine. The termination ladder
         settles the scope and descendants, preserving live or uncertain
         writer claims and any unresolved survivors. */
      /* A stage resume the binding check below will refuse must be refused
         here, while the recorded process is still running (#3811): stopping
         it first left a parked attempt with neither its host nor a resume. */
      if (!adoptionClaim?.claimOwner) await assertStageGitRehostProvable(input.registry, input.receipt.conversationId, input.spec.cwd);
      const cleanup: { refusal: string | null } = { refusal: null };
      if (!adoptionClaim?.claimOwner
        && await stopTerminalStructuredOrphan(input.registry, resumeKey,
          { ...dependencies.orphanStop, onRefused: error => { cleanup.refusal = error; } }, claimDecision)) {
        assertResumeSurvivorsRetired();
        adoptionClaim = await claimResume();
      }
      /* An earlier resume of this row by this same Viewer whose setup died
         unstaged can leave its claim behind with no engine and no open
         launch; nothing would ever release it while this Viewer lives. */
      if (!adoptionClaim?.claimOwner && claimDecision.refusal === "writer-owned"
        && await input.registry.deliveryWriteOrBusy({ label: "registry.resume-abandoned-claim" }, () => {
          input.resumeAdmission?.beforeClaim();
          return input.registry.releaseAbandonedResumeSetupClaim(resumeKey, processIdentity(), operationId);
        })) {
        console.error("[structured spawn] released an abandoned resume setup claim", { key: sessionKeyId(resumeKey), launchId: operationId });
        adoptionClaim = await claimResume();
      }
      if (!adoptionClaim?.claimOwner) {
        adoptionClaimContended = true;
        const detail = await structuredClaimRefusalDetail(input.registry, resumeKey, claimDecision.refusal, cleanup.refusal, dependencies.orphanStop);
        console.error(`[structured spawn] resume of ${sessionKeyId(resumeKey)} refused: ${detail}`);
        throw new Error(`structured resume host claim is unavailable: ${detail}`);
      }
      input.resumeAdmission?.claimed(adoptionClaim);
    }
    const queuedAdmission = input.receipt.queuedPinnedSpawn;
    const admissionDeadline = queuedAdmission?.admissionDeadlineAt ? Date.parse(queuedAdmission.admissionDeadlineAt) : null;
    if (admissionDeadline !== null && now() >= admissionDeadline) {
      throw new RuntimeHostUnavailableError(queuedAdmission?.lastAdmissionError ?? "structured spawn runtime admission deadline expired");
    }
    await withRuntimeAdmissionRetry(async () => {
      assertAdmissionCurrent();
      await input.authorize?.();
      assertAdmissionCurrent();
      // The foreground request can have waited in the deferred executor.
      // A revoked reservation must not create even a runtime operation.
      if (input.receipt.workerProject || legacyQueuedWorker(input.receipt)) {
        const current = await admitQueuedWorker(input.registry, input.receipt, now());
        input = { ...input, receipt: current };
        if (current.workerHold || !current.admissionOwner) return;
        await input.authorize?.();
        assertAdmissionCurrent();
        assertWorkerDestination(current);
      }
      return input.client.command({
        kind: "spawn",
        operationId,
        idempotencyKey: operationId,
        conversationId: input.receipt.conversationId,
        engine: input.engine,
        cwd: input.spec.cwd,
        "prompt": content?.content.text ?? "",
        ...(input.roleMemoryRevision ? { roleMemoryRevision: input.roleMemoryRevision } : {}),
        ...(content?.content.images.length ? { images: content.content.images } : {}),
        ...(content ? { contentDigest: content.contentDigest } : {}),
        accountId: input.account.accountId,
        parentConversationId: input.receipt.parentConversationId,
        ...(input.receipt.purpose === "resume-successor" ? { sessionId: structuredResumeSessionId(input) } : {}),
      });
    }, { ...admissionRetry, ...(admissionDeadline !== null
      ? { deadlineMs: Math.min(input.admissionRetryMs ?? ADMISSION_RETRY_DEADLINE_MS, Math.max(0, admissionDeadline - now())) } : {}) });
    if (input.receipt.workerProject && (input.receipt.workerHold || !input.receipt.admissionOwner))
      return spawnResponseForReceipt(input.receipt);
    runtimeAdmitted = true;
    input = admittedStructuredLaunchInput(input);
    assertResumeSurvivorsRetired();
    assertAdmissionCurrent();
    await input.authorize?.();
    // These writes precede native setup. A typed admission refusal ran no
    // callback, so one further acquisition can use the original launch and
    // runtime operation without starting another host or sending its prompt.
    let preHostWriterRetried = false;
    const writeBeforeHost = async <T>(label: string, write: () => T): Promise<T> => {
      const attempt = () => input.registry.deliveryWriteOrBusy({ label, operationId }, () => {
        assertAdmissionCurrent();
        if (admissionDeadline !== null && now() >= admissionDeadline) {
          throw new RuntimeHostUnavailableError("structured spawn runtime admission deadline expired");
        }
        return write();
      });
      try { return await attempt(); }
      catch (error) {
        if (preHostWriterRetried || !isRegistryWriterBusyError(error) || error.label !== label) throw error;
        preHostWriterRetried = true;
        assertAdmissionCurrent();
        await input.authorize?.();
        assertAdmissionCurrent();
        return attempt();
      }
    };
    if (input.receipt.workerProject) {
      const current = await admitQueuedWorker(input.registry, input.receipt, now(), true);
      if (current.workerHold || !current.admissionOwner) return spawnResponseForReceipt(current);
      input = { ...input, receipt: current };
      assertAdmissionCurrent();
      await input.authorize?.();
    }
    const capability = await writeBeforeHost("registry.rotateSpawnCapabilityForReceipt", () =>
      input.registry.rotateSpawnCapabilityForReceipt(operationId));
    await writeBeforeHost("registry.setReceiptViewerMcpTransport", () =>
      input.registry.setReceiptViewerMcpTransport(operationId, viewerMcpTransportForLaunch({ ...input.account.env, LLV_SPAWN_CAPABILITY: capability })));
    if (foregroundAdmissionOwner) {
      await writeBeforeHost("spawn.begin-host-setup", () =>
        input.registry.beginStructuredHostSetup(operationId, foregroundAdmissionOwner, now()));
    }
    assertAdmissionCurrent();
    const durableSetupTimeoutMs = dependencies.durableSetupTimeoutMs
      ?? STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS;
    durableSetupDeadline = now() + durableSetupTimeoutMs;
    durableSetupTimeout = new Promise<never>((_resolve, reject) => {
      durableSetupTimer = setTimeout(() => {
        durableSetupTimedOut = true;
        reject(materializationPending
          ? new StructuredSessionMaterializationError(
            `structured spawn startup reached its ${durableSetupTimeoutMs}ms durable setup bound while session materialization was pending`,
          )
          : new Error(`structured spawn durable host setup timed out after ${durableSetupTimeoutMs}ms`));
      }, durableSetupTimeoutMs);
      durableSetupTimer.unref?.();
    });
    hostStartRequested = true;
    nativeSetupPending = true;
    /* Only a waiter held at its start gate can precede the first process
       record, so a custody refusal until then means no engine ran. */
    let engineRecorded = false;
    const writeSetupCustodyOffLoop = async (native?: ProcessIdentity, waiter = false) => {
      if (native && !waiter) engineRecorded = true;
      /* Each write gets the whole deadline, from its own first refusal: an
         earlier wait, or the time the engine took to start, costs it nothing. */
      let contention: { holder: string | undefined; since: number; deadline: number } | undefined;
      const budgetMs = Math.min(SPAWN_CUSTODY_WRITER_DEADLINE_MS, input.setupCustodyRetryMs ?? Infinity);
      let backedOff = 0;
      let backoff = 25;
      const remaining = () => Math.min(
        contention ? contention.deadline - now() : Infinity,
        budgetMs - backedOff,
        durableSetupDeadline - now(),
        admissionDeadline === null ? Infinity : admissionDeadline - now(),
      );
      const waitedMs = () => Math.round(Math.max(0, now() - contention!.since));
      const refusedPastDeadline = () => new RegistryWriterBusyError("spawn.setup-custody",
        [contention!.holder, `waited ${waitedMs()}ms`, ...(engineRecorded ? [] : [SPAWN_NOTHING_STARTED])].filter(Boolean).join("; "));
      const recordWait = (written: boolean) => {
        if (!contention) return;
        recordBlockingWait({ site: "registry-lock-async", synchronous: false, durationMs: waitedMs(),
          correlation: { label: "spawn.setup-custody", operationId }, subject: "agent-registry", refused: !written });
        console.warn(`[registry] spawn.setup-custody for ${operationId} waited ${waitedMs()}ms for the write lock and `
          + `${written ? "wrote" : "wrote nothing"}; ${contention.holder ?? "holder unknown"}`);
      };
      try {
        for (;;) {
          // Native evidence grants no publication. Keep recording cleanup custody
          // even when authority was withdrawn during host.health().
          if (!native) {
            assertAdmissionCurrent();
            await input.authorize?.();
            assertAdmissionCurrent();
            assertWorkerDispatch();
          }
          if ((!native && (durableSetupTimedOut || now() >= durableSetupDeadline
            || admissionDeadline !== null && now() >= admissionDeadline))
            || (contention && remaining() <= 0))
            throw contention ? refusedPastDeadline() : new Error("structured spawn setup deadline expired before native exec");
          try {
            if (waiter && native) input.registry.recordStructuredHostSetupWaiter(operationId, foregroundAdmissionOwner!, native);
            else input.registry.recordStructuredHostSetup(operationId, foregroundAdmissionOwner!, native);
            recordWait(true);
            return;
          } catch (error) {
            // Replay only this custody write: tryWriter refused before its
            // mutation. Never recreate the host or resend its first message.
            // The pipeline controller can retry after this in-place deadline.
            if (!isRegistryWriterBusyError(error) || error.label !== "spawn.setup-custody") throw error;
            contention ??= { holder: error.holder, since: now(), deadline: now() + budgetMs };
            contention.holder = error.holder;
            const delay = Math.min(backoff, remaining());
            if (delay <= 0) throw refusedPastDeadline();
            backedOff += delay;
            backoff = Math.min(250, backoff * 2);
            await (dependencies.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms))))(delay);
          }
        }
      } catch (error) {
        recordWait(false);
        if (native) (setupCleanupEvidence.refused ??= []).push({ identity: native, engine: !waiter });
        throw error;
      }
    };
    let setupWaiter: ProcessIdentity | undefined;
    const setupCustody = foregroundAdmissionOwner
      ? { enabled: () => setupCustodyActive,
        beforeExec: () => {
          assertWorkerDispatch();
          return input.registry.recordStructuredHostSetup(operationId, foregroundAdmissionOwner);
        },
        beforeExecOffLoop: () => writeSetupCustodyOffLoop(),
        record: (native: ProcessIdentity) => input.registry.recordStructuredHostSetup(operationId, foregroundAdmissionOwner, native),
        recordOffLoop: async (native: ProcessIdentity, unit?: string | null) => {
          if (unit && setupWaiter) {
            const scope = await captureSetupScope(setupWaiter, native, unit);
            if (scope) setupCleanupEvidence.cleanupScope = scope;
          }
          await writeSetupCustodyOffLoop(native);
        },
        recordWaiterOffLoop: async (native: ProcessIdentity) => {
          await writeSetupCustodyOffLoop(native, true);
          setupWaiter = native;
        },
        startWithheld: (waiter: ProcessIdentity) => { (setupCleanupEvidence.startWithheld ??= []).push(waiter); },
        execAckWithheld: (roots: readonly ProcessIdentity[]) => {
          mergeStructuredSetupCleanupEvidence(setupCleanupEvidence, { execAckWithheld: [...roots] });
        },
        cleanupCovered: (roots: readonly ProcessIdentity[]) => {
          mergeStructuredSetupCleanupEvidence(setupCleanupEvidence, { cleanupCovered: [...roots] });
        } }
      : null;
    // Register cleanup evidence even if member authority was withdrawn while
    // the engine awaited its protocol identity. Evidence grants no publication.
    const retainHost = async (current: SpawnedStructuredHost) => {
      if (!setupCustody) return;
      const state = await current.health();
      if (state.pid && state.pid > 1) await writeSetupCustodyOffLoop(captureProcessIdentity(state.pid, undefined, state.processStartIdentity));
    };
    let memoryDelivery: MemoryDeliveryReceipt | undefined;
    const mcpInitializeDeadline = Math.min(durableSetupDeadline, admissionDeadline ?? Infinity);
    if (input.receipt.workerProject) {
      await input.authorize?.();
      assertAdmissionCurrent();
      assertWorkerDispatch();
    }
    const startingHost = withStructuredSetupCustody(setupCustody, () => dependencies.startHost
      ? dependencies.startHost(input, capability, mcpInitializeDeadline)
      : defaultStartHost(input, capability, {}, receipt => { memoryDelivery = receipt; }, mcpInitializeDeadline));
    void startingHost.then(async (lateHost) => {
      if (!durableSetupTimedOut) { nativeSetupPending = false; return; }
      try {
        await retainHost(lateHost);
        if (foregroundAdmissionOwner) captureUnprovenSetupRoots(input.registry, operationId, setupCleanupEvidence);
        await withHostStopOrigin({ path: "structured-spawn-late-cleanup", operationId: input.receipt.launchId }, () => lateHost.release());
        await confirmSetupCleanup();
        nativeSetupPending = false;
        if (foregroundAdmissionOwner) await input.registry.deliveryWriteOrBusy({ label: "spawn.late-admission.release", operationId }, () =>
          input.registry.releaseStructuredSpawnAdmissionOwner(operationId, foregroundAdmissionOwner));
      } catch (error) {
        spawnDiagnosticErrorFor(input.receipt.clientAttemptId, "[spawn] late structured host could not be released after setup timeout", {
          launchId: input.receipt.launchId,
          error: structuredSpawnFailureReason(error),
        });
      }
    }, async error => {
      if (error instanceof StructuredHostAdoptionCleanupError) return;
      nativeSetupPending = false;
      if (durableSetupTimedOut && foregroundAdmissionOwner) {
        try {
          captureUnprovenSetupRoots(input.registry, operationId, setupCleanupEvidence);
          await confirmSetupCleanup();
          await input.registry.deliveryWriteOrBusy({ label: "spawn.late-admission.release", operationId }, () =>
            input.registry.releaseStructuredSpawnAdmissionOwner(operationId, foregroundAdmissionOwner));
        } catch { /* Durable ownership keeps revocation pending for recovery. */ }
      }
    });
    host = await withinDurableSetup(startingHost);
    await withinDurableSetup(retainHost(host));
    assertMemberCurrent();
    if (host.viewerMcpTransport) (await input.registry.deliveryWriteOrBusy({ label: "registry.setReceiptViewerMcpTransport" }, input.registry.setReceiptViewerMcpTransport.bind(input.registry, input.receipt.launchId, host.viewerMcpTransport)));
    const identity = hostIdentity(input.engine, host, input);
    key = identity.key;
    if (resumeKey && sessionKeyId(key) !== sessionKeyId(resumeKey)) {
      throw new Error("structured resume returned a different session identity");
    }
    const stagedClaimEpoch = adoptionClaim?.claimEpoch ?? 0;
    const stagedClaimOwner = adoptionClaim?.claimOwner ?? null;
    const staged = (await input.registry.deliveryWriteOrBusy({ label: "registry.stageStructuredSpawn" }, input.registry.stageStructuredSpawn.bind(input.registry, input.receipt.launchId, {
      key,
      artifactPath: identity.path,
      cwd: input.spec.cwd,
      accountId: input.account.accountId,
      launchProfile: input.spec.launchProfile,
      status: "unhosted",
      host: null,
      structuredHost: pendingColumns(
        input.engine,
        adoptionClaim?.structuredHost?.eventCursor ?? 0,
        stagedClaimEpoch,
      ),
      claimEpoch: stagedClaimEpoch,
      claimOwner: stagedClaimOwner,
      pendingAction: "spawn",
    }, memoryDelivery?.contextDelivery ?? (input.engine === "copilot" ? { rules: [], engineMemory: true } : undefined))));
    if (staged.kind === "conflict") throw new Error(`structured spawn registry conflict: ${staged.code}`);
    const stagedPath = identityMaterializationFence().allowsReceipt(staged.receipt, { structured: true })
      ? identity.path
      : null;
    const claimed = adoptionClaim
      ? staged.entry
      : (await input.registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, input.registry.claimStructuredHost.bind(input.registry, key, processIdentity(), { allowUnhosted: true })));
    if (!claimed?.claimOwner) throw new Error("structured spawn host claim is unavailable");
    publicationWriter = claimed;
    adoptionClaimTransferred = adoptionClaim !== null;
    binding.stopPersistence = await withinDurableSetup(
      bindHost(input.registry, key, host, claimed.claimOwner, claimed.claimEpoch),
    );
    // Host callbacks outlive startHost's async context. Native replacements
    // now belong to the bound host's existing claim and persistence adapter.
    setupCustodyActive = false;
    /* Still unpublished: a refusal here enters the failure path below, which
       retires the host this launch started and fails its receipt. */
    await input.authorize?.();
    assertMemberCurrent();
    await withinDurableSetup(confirmMemoryDelivery(memoryDelivery));
    assertMemberCurrent();
    const ownsLaunch = () => {
      if (durableSetupTimedOut || launchReleased || (durableSetupTimer && now() >= durableSetupDeadline)) return false;
      const snapshot = input.registry.spawnRecoverySnapshot([input.receipt.launchId]);
      const current = snapshot.receipts[input.receipt.launchId];
      const entry = snapshot.entries[sessionKeyId(key!)];
      return current?.state === "path-pending" && current.conversationId === input.receipt.conversationId
        && !!current.key && sessionKeyId(current.key) === sessionKeyId(key!)
        && current.artifactPath === identity.path && entry?.artifactPath === identity.path
        && entry.structuredHostOperationId === input.receipt.launchId
        && entry.claimOwner === claimed.claimOwner && entry.claimEpoch === claimed.claimEpoch;
    };
    /* The registration awaits the host and the journal after the check above,
       so it asks the account fence again at each of its own boundaries. A
       refusal there leaves the host unregistered and is raised once the
       registration returns, into the same failure path as any other. */
    const publishAuthorized = async (eligible: () => boolean = () => true): Promise<() => Promise<void>> => {
      let refusal: { error: unknown } | null = null;
      const unregister = await publishHost(key!, host!, async () => {
        if (refusal || !ownsLaunch() || !eligible()) return false;
        try {
          await input.authorize?.();
        } catch (error) {
          refusal = { error };
          return false;
        }
        return ownsLaunch() && eligible();
      }, operationId);
      const refused = refusal as { error: unknown } | null;
      if (refused) throw refused.error;
      return unregister;
    };
    const recovery: StagedLaunchRecovery = { phase: "unpublished", startedAt: now(), checks: 0, nextTryAt: now(), reason: "host publication pending" };
    const publicationDeadline = recovery.startedAt + (input.receipt.purpose === "resume-successor"
      ? RESUME_PUBLICATION_BOUND_MS : STAGED_RECOVERY_BUDGET_MS);
    const launchDeadlineExpired = () => now() >= publicationDeadline;
    await writeStagedRecovery(input.registry, operationId, recovery);
    const deliverCurrentFirst = async (
      eligible: () => boolean = () => true,
      deliver: typeof deliverFirst = deliverFirst,
      deadlineExpired: () => boolean = launchDeadlineExpired,
      admissionDeadline = publicationDeadline,
    ): Promise<void | "held"> => {
      await input.authorize?.();
      let deliveryInput = input;
      if (input.preparePrompt) {
        deliveryInput = await withCurrentRoleMemory(async () => {
          const prompt = await withoutStoredLessonsAsync(await input.preparePrompt!());
          return { ...input, prompt, roleMemoryRevision: roleMemoryRevisionToken() };
        });
      }
      const revision = deliveryInput.roleMemoryRevision;
      const authorizeAdmission = () => {
        if (deadlineExpired()) throw stagedLaunchDeadlineError();
        if (!ownsLaunch() || !eligible()) throw stagedLaunchAuthorityLostError();
        if (revision && roleMemoryRevisionToken() !== revision) throw new RoleMemoryChanged();
      };
      const authorizeAdmissionAsync = async () => {
        await input.authorize?.();
        authorizeAdmission();
      };
      const authorizeDispatch = authorizeAdmissionAsync;
      return await deliver({ ...deliveryInput, authorize: authorizeDispatch,
        firstMessageAdmissionGuard: authorizeAdmission,
        firstMessageAdmissionGuardAsync: authorizeAdmissionAsync,
        firstMessageBeforeWrite: authorizeAdmission,
        firstMessageAdmissionDeadline: admissionDeadline }, identity.path);
    };
    const continuation: StagedContinuation = {
      host,
      owns: async () => ownsLaunch() && input.registry.ownsStructuredHostClaim(key!, claimed.claimOwner!, claimed.claimEpoch),
      publish: async (eligible) => {
        await input.authorize?.();
        binding.unregister = await publishAuthorized(eligible);
        if (eligible?.() !== false && ownsLaunch()) forgetUnpublishedHost();
      },
      deliver: (eligible, deadlineExpired, admissionDeadline) => deliverCurrentFirst(eligible, deliverFirst, deadlineExpired, admissionDeadline),
    };
    stagedContinuations.set(operationId, continuation);
    forgetUnpublishedHost = retainUnpublishedStructuredLaunchHost({ key, host, registry: input.registry,
      release: async () => {
        launchReleased = true;
        stagedContinuations.delete(operationId);
        await cleanupHost(host, binding, input.receipt.launchId);
      },
    });
    binding.unregister = await withinDurableSetup(publishAuthorized());
    forgetUnpublishedHost();
    if (!ownsLaunch()) throw new Error("staged launch was released before publication completed");
    await writeStagedRecovery(input.registry, operationId, { ...recovery, phase: "uncertain", reason: "first-message acknowledgement pending" });
    let initialMessage: void | "held";
    let uncertainFirstMessage = false;
    try {
      await input.authorize?.();
      initialMessage = await withinDurableSetup(continuation.deliver());
    } catch (error) {
      /* Host identity and ownership are durable by this point. A caller
         timeout becomes reconciliation work and never enters host cleanup. */
      if (!(error instanceof StructuredInitialMessageTimeoutError)) throw error;
      /* A CLI that could not start at all — "No conversation found with session
         ID" and its immediate-exit siblings — leaves an already dead host and
         a first message that will never land. That is terminal, not a slow
         launch: it enters the failure path below so the receipt and its runtime
         operation settle as failed and the caller can resubmit, instead of
         reporting `queued` forever (#1071). */
      const terminal = await terminalHostExitReason(host);
      if (terminal) throw new Error(terminal);
      uncertainFirstMessage = true;
      await markInitialMessageTimeout(input.registry, input.receipt.launchId, error);
      initialMessage = "held";
    }
    if (initialMessage === "held") {
      if (!uncertainFirstMessage) {
        await writeStagedRecovery(input.registry, operationId, { ...recovery, reason: "first message held before dispatch" });
        // The injected delivery seam reports the hold; recovery retries via
        // the real durable queue while refreshing the prompt and revision.
        continuation.deliver = (eligible, deadlineExpired, admissionDeadline) => deliverCurrentFirst(eligible, defaultDeliverFirst, deadlineExpired, admissionDeadline);
      }
      clearDurableSetupTimeout();
      (await input.registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredSpawnAdmissionOwner" }, input.registry.releaseStructuredSpawnAdmissionOwner.bind(input.registry, input.receipt.launchId, input.receipt.admissionOwner ?? processIdentity())));
      return {
        ok: true,
        target: null,
        path: stagedPath,
        ...(input.engine === "claude"
          ? { effectivePermissionMode: input.spec.launchProfile?.permissionMode ?? "default" }
          : {}),
        launchId: input.receipt.launchId,
        memoryCap: input.registry.spawnReceipt(input.receipt.launchId)?.memoryCap,
        conversationId: input.receipt.conversationId,
        launched: true,
        retrySafe: false,
        initialMessage: "queued",
        state: "path-pending",
        transport: "structured",
      };
    }
    await writeStagedRecovery(input.registry, operationId, { ...recovery, phase: "delivered", reason: "transcript publication pending" });
    if (!content && !structuredTranscriptIsReadable(identity.path)) {
      clearDurableSetupTimeout();
      (await input.registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredSpawnAdmissionOwner" }, input.registry.releaseStructuredSpawnAdmissionOwner.bind(input.registry, input.receipt.launchId, input.receipt.admissionOwner ?? processIdentity())));
      return {
        ok: true,
        target: null,
        path: stagedPath,
        ...(input.engine === "claude"
          ? { effectivePermissionMode: input.spec.launchProfile?.permissionMode ?? "default" }
          : {}),
        launchId: input.receipt.launchId,
        memoryCap: input.registry.spawnReceipt(input.receipt.launchId)?.memoryCap,
        conversationId: input.receipt.conversationId,
        launched: true,
        retrySafe: false,
        initialMessage: "pending",
        state: "path-pending",
        transport: "structured",
      };
    }
    if (content) {
      const sleep = dependencies.sleep
        ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      materializationPending = true;
      try {
        /* The id the engine wire actually carries: the drain stamps the spawn
           first message with the OPERATION id (`spawn_message_<launchId>`),
           not the held delivery's `spawn_<launchId>` clientMessageId, and the
           persisted rollout item echoes the wire id. Hunting the wrong id
           left materialization pending forever (#1332). */
        await withinDurableSetup(waitForStructuredSessionMaterialization(
          host,
          identity.path,
          `spawn_message_${input.receipt.launchId}`,
          {
            now,
            sleep,
            timeoutMs: Math.max(0, durableSetupDeadline - now()),
            requireDeliveryEvidence: input.receipt.engine === "antigravity",
          },
        ));
      } finally {
        materializationPending = false;
      }
    }
    await withinDurableSetup(
      withRuntimeAdmissionRetry(() => input.client.transitionOperation(operationId, "delivered"), admissionRetry),
    );
    // Both the staged identity and delivery are durable. A refused writer
    // leaves settlement to replay under the original operation. Running the
    // setup failure path here would tear down a host that received its turn.
    const settled = await input.registry.deliveryWriteOrBusy({ label: "registry.finalizeStructuredSpawn", operationId },
      () => input.registry.finalizeStructuredSpawn(operationId)).catch(error => {
      if (isRegistryWriterBusyError(error) && error.label === "registry.finalizeStructuredSpawn") return null;
      throw error;
    });
    if (!settled) {
      clearDurableSetupTimeout();
      return {
        ok: true, target: null, path: null, launchId: operationId, conversationId: input.receipt.conversationId,
        memoryCap: input.receipt.memoryCap, launched: true, retrySafe: false, initialMessage: "delivered",
        state: "path-pending", transport: "structured",
        ...(input.engine === "claude" ? { effectivePermissionMode: input.spec.launchProfile?.permissionMode ?? "default" } : {}),
      };
    }
    stagedContinuations.delete(operationId);
    if (settled.kind === "conflict") throw new Error(`structured spawn registry conflict: ${settled.code}`);
    clearDurableSetupTimeout();
    return {
      ok: true,
      target: null,
      path: identityMaterializationFence().allowsReceipt(settled.receipt, { structured: true })
        ? identity.path
        : null,
      ...(input.engine === "claude"
        ? { effectivePermissionMode: input.spec.launchProfile?.permissionMode ?? "default" }
        : {}),
      launchId: input.receipt.launchId,
      memoryCap: settled.receipt.memoryCap,
      conversationId: settled.conversation.id,
      launched: true,
      retrySafe: false,
      initialMessage: "delivered",
      state: "settled",
      transport: "structured",
    };
  } catch (error) {
    caughtFailure = error;
    if (error instanceof Error && error.name === "CleanerDrainHold" && !host && !hostStartRequested) throw error;
    try { return await withoutOperationLease(async () => {
        clearDurableSetupTimeout();
        const pending = input.registry.spawnReceipt(operationId) ?? undefined;
        // Admission succeeded, but this owner never called startHost. Preserve the
        // existing prepublication class; recovery still requires the original journal.
        const preHostReason = input.receipt.purpose === "launch" && runtimeAdmitted && !hostStartRequested
          && isRegistryWriterBusyError(error)
          ? `structured spawn interrupted before identity staging: ${structuredSpawnFailureReason(error)}` : null;
        if (!host && !key && !(error instanceof StructuredHostAdoptionCleanupError)
          && pending?.queuedPinnedSpawn) input.admissionActive?.();
        if (!host && !adoptionClaim && !(error instanceof StructuredHostAdoptionCleanupError)
          && (!pending || ["failed", "conflicted", "completed"].includes(pending.state)
          || (foregroundAdmissionOwner && (!pending.admissionOwner
            || !sameRecordedProcessIdentity(foregroundAdmissionOwner, pending.admissionOwner))))) throw error;
        if (!host && !key && !adoptionClaim && !(error instanceof StructuredHostAdoptionCleanupError)
          && foregroundAdmissionOwner && pending?.queuedPinnedSpawn?.admissionDeadlineAt) {
          if (isRuntimeHostTransportFailure(error)
            && await input.registry.deliveryWriteOrBusy({ label: "spawn.defer-admission", operationId }, () =>
              input.registry.deferStructuredSpawnAdmission(operationId, foregroundAdmissionOwner, now(), admissionTransportReason(error)))) {
            admissionDeferred = true;
            return { ok: true, target: null, path: null, launchId: operationId, conversationId: input.receipt.conversationId,
              launched: false, retrySafe: false, initialMessage: "queued", state: "starting", transport: "structured" };
          }
          const reason = preHostReason ?? (isRuntimeHostTransportFailure(error) ? admissionTransportReason(error) : structuredSpawnFailureReason(error));
          const failed = await input.registry.failStructuredSpawnOffLoop(operationId, reason, { recoveryFence: (_file, current) =>
            current.state === "starting" && !current.key && !current.pane && Boolean(current.admissionOwner
              && sameRecordedProcessIdentity(foregroundAdmissionOwner, current.admissionOwner)) });
          if (failed.claimed) await input.client.transitionOperation(operationId, "failed", { reason }).catch(() => {});
          throw error;
        }
        const currentWriter = key && publicationWriter ? input.registry.hostEntry(key) : null;
        if (currentWriter?.structuredHostOperationId === operationId && publicationWriter && currentWriter.claimOwner
          && (currentWriter.claimOwner !== publicationWriter.claimOwner || currentWriter.claimEpoch !== publicationWriter.claimEpoch)) {
          stagedContinuations.delete(operationId);
          forgetUnpublishedHost();
          binding.stopPersistence();
          throw new Error("staged launch writer was replaced during publication", { cause: error });
        }
        const recovery = stagedLaunchRecovery(pending);
        if (host && key && recovery && !durableSetupTimedOut && isTransientStagedLaunchFailure(error)) {
          await writeStagedRecovery(input.registry, operationId, { ...recovery, reason: stagedRecoveryFailureReason(error) });
          (await input.registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredSpawnAdmissionOwner" }, input.registry.releaseStructuredSpawnAdmissionOwner.bind(input.registry, operationId, input.receipt.admissionOwner ?? processIdentity())));
          return { ok: true, target: null, path: null, launchId: operationId, memoryCap: pending?.memoryCap, conversationId: input.receipt.conversationId,
            launched: true, retrySafe: false, initialMessage: "queued", state: "path-pending", transport: "structured" };
        }
        stagedContinuations.delete(operationId);
        forgetUnpublishedHost();
        const failureReason = preHostReason ?? structuredSpawnFailureReason(error);
        await input.client.transitionOperation(operationId, "failed", {
          reason: failureReason,
        }).catch(() => {});
        if (!host && error instanceof StructuredHostAdoptionCleanupError) {
          host = error.host as SpawnedStructuredHost;
          if (resumeKey && adoptionClaim?.claimOwner) {
            key = resumeKey;
            binding.stopPersistence = await bindHost(
              input.registry,
              resumeKey,
              host,
              adoptionClaim.claimOwner,
              adoptionClaim.claimEpoch,
              "dead",
            );
          }
        }
        let cleanupError: unknown = null;
        // Some transports must terminate their own process before this outer
        // cleanup runs. Their pre-termination snapshot is merged first, so the
        // general capture below only has to observe roots nobody proved gone.
        for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
          const evidence = (cause as Error & { structuredSetupCleanupEvidence?: StructuredSetupCleanupEvidence })
            .structuredSetupCleanupEvidence;
          if (evidence) mergeStructuredSetupCleanupEvidence(setupCleanupEvidence, evidence);
        }
        if (foregroundAdmissionOwner) captureUnprovenSetupRoots(input.registry, operationId, setupCleanupEvidence);
        try {
          await cleanupHost(host, binding, input.receipt.launchId);
        } catch (failure) {
          cleanupError = failure;
          setupCleanupEvidence.cleanupIncomplete = true;
        }
        if (foregroundAdmissionOwner && !nativeSetupPending) {
          try { await confirmSetupCleanup(); }
          catch (failure) { cleanupError ??= failure; }
        }
        const transcriptFailureMustSettle = input.receipt.purpose === "launch"
          && (error instanceof StructuredTranscriptMaterializationError
            || error instanceof StructuredSessionMaterializationError);
        settlingUnstagedFailure = input.receipt.purpose === "launch" && hostStartRequested
          && !key && !adoptionClaim && !nativeSetupPending;
        if (cleanupError !== null && !transcriptFailureMustSettle && !settlingUnstagedFailure) {
          if (!key && !nativeSetupPending && adoptionClaim && foregroundAdmissionOwner
            && input.receipt.purpose === "resume-successor") {
            // Terminalize this attempt without releasing a possibly live tree.
            // Reconciliation can release only this exact writer after proof.
            await input.registry.failStructuredSpawnOffLoop(operationId, failureReason, {
              releaseSetupOwner: foregroundAdmissionOwner, setupCleanupEvidence,
              resumeClaimEpoch: adoptionClaim.claimEpoch,
              recoveryFence: (_file, receipt) => receipt.state === "starting" && !receipt.key
                && !!receipt.admissionOwner && sameRecordedProcessIdentity(receipt.admissionOwner, foregroundAdmissionOwner),
            });
          }
          throw error;
        }
        let failedEntry: AgentRegistryEntry | null = null;
        let failedIdentity = resumeIdentity;
        if (key) {
          const entry = startupHostSnapshot(input.registry, key).entries[sessionKeyId(key)];
          if (entry) {
            failedEntry = entry;
            failedIdentity = { key, artifactPath: entry.artifactPath };
          }
        } else {
          if (resumeIdentity) {
            failedEntry = startupHostSnapshot(input.registry, resumeIdentity.key).entries[sessionKeyId(resumeIdentity.key)] ?? null;
          }
        }
        if (typeof failedEntry?.structuredHostOperationId === "string"
          && failedEntry.structuredHostOperationId !== input.receipt.launchId) {
          failedIdentity = null;
        }
        let projectionSucceeded = cleanupError === null;
        if (failedIdentity && !adoptionClaimContended && cleanupError === null) {
          try {
            await projectDeadStructuredSpawn(
              input.client,
              input.receipt,
              failedEntry ?? { accountId: input.account.accountId, cwd: input.spec.cwd },
              `structured-spawn-failed:${input.receipt.launchId}`,
              failedIdentity,
            );
          } catch {
            projectionSucceeded = false;
          }
        }
        if (adoptionClaim && (!adoptionClaimTransferred || !projectionSucceeded)) {
          await releaseAdoptionClaim(input.registry, adoptionClaim, projectionSucceeded);
        }
        const terminalFreshLaunch = input.receipt.purpose === "launch";
        if (projectionSucceeded || terminalFreshLaunch) {
          if (key) {
            await input.registry.failStructuredSpawnOffLoop(input.receipt.launchId, failureReason, {
              retainRegisteredHost: cleanupError !== null,
            });
          } else {
            if (foregroundAdmissionOwner) {
              const settled = await settleFreshLaunchFailure(input.registry, input.receipt.launchId,
                failureReason, foregroundAdmissionOwner, setupCleanupEvidence);
              if (!settled) {
                spawnDiagnosticErrorFor(input.receipt.clientAttemptId, "[spawn] failed launch settlement remains pending", {
                  launchId: input.receipt.launchId,
                  reason: failureReason,
                });
              }
            } else {
              await input.registry.failSpawnOffLoop(input.receipt.launchId, failureReason);
            }
          }
        }
        if (cleanupError !== null) {
          spawnDiagnosticErrorFor(input.receipt.clientAttemptId, "[spawn] failed host cleanup remained unconfirmed", {
            launchId: input.receipt.launchId,
            error: structuredSpawnFailureReason(cleanupError),
          });
        }
        throw error;
    }); } catch (cleanupFailure) {
      // Keep the proven pre-delivery refusal through lost cleanup/write ACKs.
      // This grants only reconciliation of the original launch, never a resend.
      if (roleMemoryDeferralReason(error)) throw error;
      throw cleanupFailure;
    }
  } finally {
    // This call no longer advances setup, including when cleanup/projection
    // failed. Hand recovery back without releasing a newer admission owner.
    const { durableHost, neverExecuted } = withoutOperationLease(() => {
      const bound = key ? input.registry.hostEntry(key) : null;
      return { durableHost: bound?.structuredHostOperationId === operationId && bound.structuredHost?.process,
        neverExecuted: !host && !nativeSetupPending && input.registry.spawnReceipt(operationId)?.hostSetup?.phase === "preparing" };
    });
    if (foregroundAdmissionOwner && !admissionDeferred && !settlingUnstagedFailure
      && (!hostStartRequested || neverExecuted || setupCleanupConfirmed || durableHost) && !(durableSetupTimedOut && nativeSetupPending)) {
      try {
        const released = await withoutOperationLease(() => input.registry.deliveryWrite({ label: "spawn.admission.release", operationId },
          () => input.registry.releaseStructuredSpawnAdmissionOwner(operationId, foregroundAdmissionOwner)));
        const continuation = stagedContinuations.get(operationId);
        if (!released.acquired && continuation && continuation.host === host) {
          continuation.pendingRelease = { registry: input.registry, owner: foregroundAdmissionOwner };
        }
      } catch (releaseError) {
        const privacyDeferral = roleMemoryDeferralReason(caughtFailure);
        spawnDiagnosticErrorFor(input.receipt.clientAttemptId, "[spawn] structured admission owner release acknowledgement failed", {
          launchId: operationId,
          error: admissionTransportReason(releaseError),
          ...(privacyDeferral ? { preservedFailure: privacyDeferral } : {}),
        });
        if (!privacyDeferral) throw releaseError;
      }
    }
  }
}
