import { activeWorker } from "@/lib/state/workerIdentity";
import { assertWorkerCurrent, recoverWorker, releaseUnclaimedWorker, WorkerRecoveryHeld } from "./workerCustody";
import { recordedAgentScope, sameAgentScope, type AgentScopeIdentity } from "./agentScope";
import { agentScopeBlockers, describeAgentScope, describeProcesses, recordReleasedAgentScope } from "./agentScopeLeftovers";
import fs from "node:fs";
import { orchestratorSeatStoreSignature } from "@/lib/orchestrator/seatStore";
import { verifiedBackgroundWork } from "@/lib/pipelines/backgroundTasks";
import { agentScopeProcesses, backgroundCommandSpareFor, type BackgroundCommandSpare } from "./backgroundCommandSpare";
import { ORPHANED_HOST_REAP, recordHostStop, withHostStopOrigin } from "./hostExit";
import { startupHostSnapshot, startupStructuredHostEntries } from "./startupSnapshot";
import { forEachCooperatively, yieldToRuntime } from "@/lib/cooperative";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { performanceSpans } from "@/lib/performanceSpans";
import { withoutOperationLease } from "@/lib/operationLease";
import { CODEX_MISSING_ROLLOUT_REASON, isMissingCodexRolloutError } from "./hostEndCause";
import { verifiedCodexSocketOwner } from "./codexSocketTransport";
import { InterruptionJournalBusyError } from "./interruptionObligations";
import { recordOrphanedSeatCut } from "./orphanedSeatCut";
import { forgetOrphanedHostGrace, ORPHANED_SEAT_BACKGROUND_GRACE_MS, orphanedHostFirstObservedAt, protectsSeatRecipient, structuredHostOrphaned } from "./orphanedHost";
import { recordedHostHeld } from "@/lib/recordedChecks/store";
import { confirmMemoryDelivery, type MemoryDeliveryReceipt } from "@/lib/memory/deliveryLedger";
import type {
  AgentHostStatus,
  AgentRegistry,
  AgentRegistryEntry,
  ProcessIdentity,
  RegistryConversation,
  RegistryFile,
  StructuredHostColumns,
  StructuredTerminationCapture,
  StructuredHostClaimDecision,
  StructuredTerminationDecisionContext,
} from "@/lib/agent/registry";
import { adoptionRefusal } from "@/lib/links/adoptionGuard";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { readStableTailRecords } from "@/lib/scanner/activity";
import {
  captureProcessIdentity,
  processIdentityMayOwn,
  processIdentityProvenDead,
  processIdentityStatus,
  sameRecordedProcessIdentity,
} from "@/lib/processIdentity";

import { CodexAppServerHost, type CodexAppServerHostOptions } from "./codexAppServerHost";
import { ClaudeStreamBrokerHost, type ClaudeStreamBrokerHostOptions } from "./claudeStreamBrokerHost";
import type { CopilotAcpHost } from "./copilotAcpHost";
import type { AntigravityAcpHost } from "./antigravityAcpHost";
import { StructuredHostAdoptionCleanupError, type HostState } from "./engineHost";
import { structuredHostsEnabled } from "./flags";
import { conversationTurnLiveness, engineRecordSince, hostTurnReading, readTranscriptCutEvidence, type TurnLivenessDependencies } from "./liveness";
import { restartCutEvidenceHolds } from "./restartCutHold";
import { verifiedSignalDomainProcesses } from "./agentSignalSandbox";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { registryConversationsForEntryKey, registryKeysMatchingBounded, registryStartupSelectionUnchanged } from "@/lib/agent/sqliteRegistryStore";
import { entryRevision, readAgentProjection, subjectId as agentStateSubjectId } from "@/lib/agentState/store";
import { cachedAgentObservationForRevision } from "@/lib/agentState/projectionCache";
import { fileSignature } from "@/lib/agentState/transcript";
import { hostTurnRecordIdentity, readHostTurnRecord } from "./eventStore";
import type { StructuredHostTerminationDependencies } from "./structuredHostControl";
import { assertMemberLaunchAllowed } from "@/lib/team/memberLaunchAuthority";
import { recoverMemberAdoption } from "./memberAdoptionRecovery";
import { withStructuredSetupCustody } from "./structuredSetupCustody";

export { structuredHostsEnabled };

/** Boot adoption keeps the original launch's tombstone and writer claim
    through native preparation, including a reconnect or fallback. */
function memberAdoptionGuard(registry: AgentRegistry, entry: AgentRegistryEntry): (() => void) | undefined {
  const profile = entry.launchProfile ?? registry.launchProfileForPath(entry.artifactPath);
  if (!profile?.workspace || profile.workspace.fromMessage) return;
  const receipt = registry.spawnReceiptForHost(entry.key);
  return () => {
    assertMemberLaunchAllowed({ launchProfile: profile, memberRevocationId: receipt?.memberRevocationId });
    if (!registry.ownsStructuredHostClaim(entry.key, entry.claimOwner!, entry.claimEpoch))
      throw new Error("member host adoption ownership changed");
  };
}

async function memberAdoptionCustody(registry: AgentRegistry, entry: AgentRegistryEntry, owner: ProcessIdentity,
  guard: (() => void) | undefined) {
  if (!guard) return null;
  const receipt = registry.spawnReceiptForHost(entry.key);
  if (!receipt) throw new Error("member adoption launch receipt is unavailable");
  await registry.deliveryWriteOrBusy({ label: "adoption.begin-setup", operationId: receipt.launchId }, () => {
    guard();
    registry.beginStructuredHostAdoption(receipt.launchId, entry.key, owner, entry.claimEpoch);
  });
  let active = true;
  return {
    enabled: () => active,
    beforeExec: () => { guard(); registry.recordStructuredHostSetup(receipt.launchId, owner); },
    record: (native: ProcessIdentity) => registry.recordStructuredHostSetup(receipt.launchId, owner, native),
    checkpoint: (persisted: AgentRegistryEntry) => {
      if (!active) return;
      if (persisted.structuredHost?.process) registry.completeStructuredHostAdoption(receipt.launchId, owner);
      else {
        if (!registry.confirmStructuredHostSetupCleanup(receipt.launchId, owner))
          throw new Error("structured setup exec custody evidence is unavailable");
        registry.releaseStructuredSpawnAdmissionOwner(receipt.launchId, owner);
      }
      active = false;
    },
    cleanup: async () => {
      await registry.deliveryWriteOrBusy({ label: "adoption.setup-cleanup", operationId: receipt.launchId }, () => {
        if (!registry.confirmStructuredHostSetupCleanup(receipt.launchId, owner))
          throw new Error("structured setup exec custody evidence is unavailable");
        registry.releaseStructuredSpawnAdmissionOwner(receipt.launchId, owner);
      });
      active = false;
    },
  };
}

export async function startCodexStructuredHost(
  options: CodexAppServerHostOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CodexAppServerHost> {
  if (!structuredHostsEnabled(env)) throw new Error("structured hosts are disabled");
  return CodexAppServerHost.start(options);
}

export async function startClaudeStructuredHost(
  options: ClaudeStreamBrokerHostOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClaudeStreamBrokerHost> {
  if (!structuredHostsEnabled(env)) throw new Error("structured hosts are disabled");
  return ClaudeStreamBrokerHost.start(options);
}

function registryStatus(state: HostState): AgentHostStatus {
  if (state.status === "active" || state.status === "attention") return "live";
  if (state.status === "idle") return "idle";
  if (state.status === "unhosted") return "unhosted";
  return "dead";
}

function registryProcess(state: HostState): ProcessIdentity | null {
  if (state.signalDomain && (state.pid !== null || state.signalDomain.retired !== true)) return { ...state.signalDomain.native };
  if (state.pid === null && state.scope && state.exitProcess) return { ...state.exitProcess };
  return state.pid === null ? null : captureProcessIdentity(state.pid, undefined, state.processStartIdentity);
}

function launcherCustody(state: HostState): Pick<StructuredHostColumns, "installId" | "supportProcesses"> {
  const installId = process.env.LLV_LAUNCHER_INSTALL_ID;
  return {
    ...(installId ? { installId } : {}),
    ...(state.supportProcesses?.length ? { supportProcesses: state.supportProcesses } : {}),
  };
}

export function codexHostColumns(state: HostState, writerClaimEpoch: number): StructuredHostColumns {
  return {
    ...launcherCustody(state),
    ...(state.exitProcess ? { exitProcess: state.exitProcess } : {}),
    ...(state.viewerMcp ? { viewerMcp: state.viewerMcp } : {}),
    kind: "codex-app-server",
    endpoint: state.endpoint,
    process: registryProcess(state),
    eventCursor: state.eventCursor,
    protocolVersion: state.protocolVersion,
    writerClaimEpoch,
    activeTurnRef: state.activeTurnRef,
    attentionVerified: true,
    ...(state.agentStateAttention ? { agentStateAttention: state.agentStateAttention } : {}),
    agentStateTurnStartedAt: state.agentStateTurnStartedAt ?? null,
    agentStateNativeTurnId: state.agentStateNativeTurnId ?? null,
    agentStateNativePromptOrdinal: state.agentStateNativePromptOrdinal ?? null,
    agentStateNativePromptAnchor: state.agentStateNativePromptAnchor ?? null,
    pendingAttention: state.pendingAttention,
    ...(state.memory ? { memory: state.memory } : {}),
    ...(state.scope ? { scope: state.scope } : {}),
    ...(state.signalDomain ? { signalDomain: state.signalDomain } : {}),
    ...(state.signalBoundary ? { signalBoundary: state.signalBoundary } : {}),
    activeFlags: state.activeFlags,
  };
}

export function claudeHostColumns(state: HostState, writerClaimEpoch: number): StructuredHostColumns {
  return {
    ...launcherCustody(state),
    ...(state.exitProcess ? { exitProcess: state.exitProcess } : {}),
    kind: "claude-broker",
    endpoint: state.endpoint,
    process: registryProcess(state),
    eventCursor: state.eventCursor,
    protocolVersion: state.protocolVersion,
    writerClaimEpoch,
    activeTurnRef: state.activeTurnRef,
    attentionVerified: true,
    ...(state.agentStateAttention ? { agentStateAttention: state.agentStateAttention } : {}),
    agentStateTurnStartedAt: state.agentStateTurnStartedAt ?? null,
    agentStateNativeTurnId: state.agentStateNativeTurnId ?? null,
    agentStateNativePromptOrdinal: state.agentStateNativePromptOrdinal ?? null,
    agentStateNativePromptAnchor: state.agentStateNativePromptAnchor ?? null,
    pendingAttention: state.pendingAttention,
    ...(state.pendingPermissions?.length ? { pendingPermissions: state.pendingPermissions } : {}),
    ...(state.pendingQuestions?.length ? { pendingQuestions: state.pendingQuestions } : {}),
    ...(state.pendingToolUses?.length ? { pendingToolUses: state.pendingToolUses } : {}),
    ...(state.providerRetry ? { providerRetry: state.providerRetry } : {}),
    ...(state.memory ? { memory: state.memory } : {}),
    ...(state.scope ? { scope: state.scope } : {}),
    ...(state.signalDomain ? { signalDomain: state.signalDomain } : {}),
    ...(state.signalBoundary ? { signalBoundary: state.signalBoundary } : {}),
    ...(state.ended ? { ended: state.ended } : {}),
    activeFlags: state.activeFlags,
  };
}

export function copilotHostColumns(state: HostState, writerClaimEpoch: number): StructuredHostColumns {
  return {
    ...launcherCustody(state),
    ...(state.exitProcess ? { exitProcess: state.exitProcess } : {}),
    kind: "copilot-acp",
    endpoint: state.endpoint,
    process: registryProcess(state),
    eventCursor: state.eventCursor,
    protocolVersion: state.protocolVersion,
    writerClaimEpoch,
    activeTurnRef: state.activeTurnRef,
    attentionVerified: true,
    ...(state.agentStateAttention ? { agentStateAttention: state.agentStateAttention } : {}),
    agentStateTurnStartedAt: state.agentStateTurnStartedAt ?? null,
    agentStateNativeTurnId: state.agentStateNativeTurnId ?? null,
    agentStateNativePromptOrdinal: state.agentStateNativePromptOrdinal ?? null,
    agentStateNativePromptAnchor: state.agentStateNativePromptAnchor ?? null,
    pendingAttention: state.pendingAttention,
    ...(state.memory ? { memory: state.memory } : {}),
    ...(state.scope ? { scope: state.scope } : {}),
    ...(state.signalDomain ? { signalDomain: state.signalDomain } : {}),
    ...(state.signalBoundary ? { signalBoundary: state.signalBoundary } : {}),
    activeFlags: state.activeFlags,
  };
}

export function antigravityHostColumns(state: HostState, writerClaimEpoch: number): StructuredHostColumns {
  return {
    ...launcherCustody(state),
    ...(state.exitProcess ? { exitProcess: state.exitProcess } : {}),
    kind: "antigravity-acp",
    endpoint: state.endpoint,
    process: registryProcess(state),
    eventCursor: state.eventCursor,
    protocolVersion: state.protocolVersion,
    writerClaimEpoch,
    activeTurnRef: state.activeTurnRef,
    attentionVerified: true,
    ...(state.agentStateAttention ? { agentStateAttention: state.agentStateAttention } : {}),
    agentStateTurnStartedAt: state.agentStateTurnStartedAt ?? null,
    agentStateNativeTurnId: state.agentStateNativeTurnId ?? null,
    agentStateNativePromptOrdinal: state.agentStateNativePromptOrdinal ?? null,
    agentStateNativePromptAnchor: state.agentStateNativePromptAnchor ?? null,
    pendingAttention: state.pendingAttention,
    ...(state.memory ? { memory: state.memory } : {}),
    ...(state.scope ? { scope: state.scope } : {}),
    ...(state.signalDomain ? { signalDomain: state.signalDomain } : {}),
    ...(state.signalBoundary ? { signalBoundary: state.signalBoundary } : {}),
    activeFlags: state.activeFlags,
  };
}

export async function persistCodexHost(
  registry: AgentRegistry,
  key: SessionKey,
  host: CodexAppServerHost,
  claimOwner: string,
  writerClaimEpoch: number,
): Promise<AgentRegistryEntry> {
  const state = await host.health();
  const persisted = (await registry.deliveryWriteOrBusy({ label: "registry.setStructuredHostClaimed" }, registry.setStructuredHostClaimed.bind(registry, key, codexHostColumns(state, writerClaimEpoch), registryStatus(state), claimOwner, writerClaimEpoch)));
  if (!persisted) throw new Error("structured host writer claim is stale");
  return persisted;
}

export interface StructuredHostPersistenceOptions {
  /** Runs inside the checkpoint writer, including a deferred first write. */
  onCheckpoint?: (entry: AgentRegistryEntry) => void;
  cursorDebounceMs?: number;
  /** Initial retry delay, doubled on consecutive refusals up to the cursor interval or 30 s. */
  checkpointRetryMs?: number;
  /** Termination ladder seams for the tree a host stop captured (#2790). */
  terminationStop?: StructuredOrphanStopDependencies;
  /** How long a captured tree that outlived its ladder waits before the next one. */
  terminationRetryMs?: number;
}

interface ObservableStructuredHost {
  pendingEventSync?(): Promise<void> | undefined;
  health(): Promise<HostState>;
  release(): Promise<void>;
  setWriterFence(check: () => boolean): void;
  setPersistenceFlush?(flush: () => Promise<void>): void;
  onStateChange(listener: (state: HostState) => void): () => void;
  setTerminationCapture?(listener: ((root: number, tree: readonly ProcessIdentity[]) => boolean | Promise<boolean>) | null): void;
}

const DEFAULT_TERMINATION_RETRY_MS = 5_000;
const HOST_STOP_SOURCE = "structured-host-stop";

export const DEFAULT_CURSOR_DEBOUNCE_MS = 30_000;

/** The row is held by a termination's captured tree and this writer still owns
    its claim. The write waits; nothing about the host is decided by it. */
class StructuredHostWriteHeld extends Error {
  constructor() { super("structured host row is held by a captured termination tree"); }
}

class StructuredHostClaimLost extends Error {
  constructor() { super("structured host writer claim is stale"); }
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameMaterialHostState(left: HostState, right: HostState): boolean {
  return isDeepStrictEqual(left.viewerMcp, right.viewerMcp)
    && left.status === right.status
    && left.endpoint === right.endpoint
    && left.pid === right.pid
    && left.processStartIdentity === right.processStartIdentity
    && isDeepStrictEqual(left.signalDomain, right.signalDomain)
    && isDeepStrictEqual(left.signalBoundary, right.signalBoundary)
    && isDeepStrictEqual(left.scope, right.scope)
    && left.protocolVersion === right.protocolVersion
    && left.activeTurnRef === right.activeTurnRef
    && sameStrings(left.pendingAttention, right.pendingAttention)
    && (left.providerRetry?.at ?? null) === (right.providerRetry?.at ?? null)
    && (left.memory?.kills ?? 0) === (right.memory?.kills ?? 0)
    && (left.memory?.lastKill?.fatal ?? false) === (right.memory?.lastKill?.fatal ?? false)
    && sameStrings(left.activeFlags, right.activeFlags);
}

export type StructuredHostPersistenceStop = (() => Promise<void>) & {
  flush(): Promise<void>;
  custody: AdoptedHostCustody;
};

const persistenceGlobal = globalThis as typeof globalThis & {
  __delegatusHostPersistence?: WeakMap<object, StructuredHostPersistenceStop>;
};
const hostPersistence = persistenceGlobal.__delegatusHostPersistence ??= new WeakMap<object, StructuredHostPersistenceStop>();

/** Release acknowledgements include every checkpoint the host already emitted.
 * Weak keys follow host lifetime; compiled Viewer bundles share this owner. */
export async function flushStructuredHostPersistence(host: object): Promise<void> {
  await hostPersistence.get(host)?.flush();
}

async function bindStructuredHostPersistence(
  registry: AgentRegistry,
  key: SessionKey,
  host: ObservableStructuredHost,
  claimOwner: string,
  writerClaimEpoch: number,
  releasedStatus: "unhosted" | "dead",
  columnsFromState: (state: HostState, writerClaimEpoch: number) => StructuredHostColumns,
  options: StructuredHostPersistenceOptions,
): Promise<StructuredHostPersistenceStop> {
  // A launched host outlives the controller pass that admitted it. Its
  // callbacks keep the durable writer claim as their authority; they must not
  // inherit that pass's revocable scheduling lease.
  host.setWriterFence(() => withoutOperationLease(() => registry.ownsStructuredHostClaim(key, claimOwner, writerClaimEpoch)));
  const initialState = await host.health();
  /* Whether the tree holding the row is the one this host's own stop
     captured. Another stop's capture is that stop's to finish, so this
     binding gives its terminal write up to it; its own it finishes itself. */
  let ownCapture = false;
  const cursorDebounceMs = Number.isFinite(options.cursorDebounceMs)
    ? Math.max(0, options.cursorDebounceMs!)
    : DEFAULT_CURSOR_DEBOUNCE_MS;
  const checkpointRetryMs = Number.isFinite(options.checkpointRetryMs)
    ? Math.min(30_000, Math.max(1, options.checkpointRetryMs!))
    : 1_000;
  const checkpointRetryCapMs = Math.max(checkpointRetryMs,
    Math.min(cursorDebounceMs || DEFAULT_CURSOR_DEBOUNCE_MS, DEFAULT_CURSOR_DEBOUNCE_MS));
  let checkpointRetryDelayMs = 0;
  const persist = async (state: HostState, terminal = false): Promise<AgentRegistryEntry> => {
    try {
      const columns = columnsFromState(state, writerClaimEpoch);
      const persisted = await registry.deliveryWriteOrBusy({ label: "registry.host-checkpoint" }, () => {
        const entry = registry.setStructuredHostClaimed(
          key,
          /* `unhosted` releases the writer claim permanently. Keeping its wrapper
             PID would make the released row appear owned for every successor. */
          terminal && state.status === "unhosted" ? { ...columns, process: null } : columns,
          terminal && releasedStatus === "dead" ? "dead" : registryStatus(state),
          claimOwner,
          writerClaimEpoch,
          terminal,
        );
        if (entry) options.onCheckpoint?.(entry);
        return entry;
      });
      if (!persisted) {
        /* Two refusals share one null. A captured termination tree holds the row
           while this writer still owns it; a lost claim means another writer does. */
        if ((!terminal || ownCapture) && registry.structuredHostWriteHeldByTermination(key, claimOwner, writerClaimEpoch)) {
          throw new StructuredHostWriteHeld();
        }
        throw new StructuredHostClaimLost();
      }
      if (checkpointRetryDelayMs > 0) {
        console.info("[runtime] host checkpoint recovered");
        checkpointRetryDelayMs = 0;
      }
      return persisted;
    } catch (error) {
      if (!(error instanceof StructuredHostClaimLost) && !(error instanceof StructuredHostWriteHeld)) {
        if (checkpointRetryDelayMs === 0) console.warn("[runtime] host checkpoint deferred", error instanceof Error ? error.message : String(error));
        checkpointRetryDelayMs = checkpointRetryDelayMs === 0
          ? checkpointRetryMs
          : Math.min(checkpointRetryCapMs, checkpointRetryDelayMs * 2);
      }
      throw error;
    }
  };
  let failed = false;
  let stopped = false;
  let claimReleased = false;
  let pendingState: HostState | null = null;
  let pendingMaterial = false;
  let lastQueuedState = initialState;
  let cursorTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe = () => {};
  /* A host stop signals its child's process group, and a tool that left the
     group keeps writing in the worktree after the child exits (#2790). The
     tree the host read before its first signal is captured onto the row, and
     the terminal write that releases this claim waits until the shared ladder
     proves every captured process gone. Until then the row keeps its root,
     its capture and this claim, so no successor can claim it. */
  let heldTerminal: HostState | null = null;
  let settling = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const terminationRetryMs = Number.isFinite(options.terminationRetryMs)
    ? Math.max(0, options.terminationRetryMs!)
    : DEFAULT_TERMINATION_RETRY_MS;
  /* The host signals nothing until its still-owned row records the tree
     (#2790). That capture refuses a successor once the child is gone. A row
     recording another live process cannot take it; a refusal keeps the
     child running under its own fence. */
  host.setTerminationCapture?.((rootPid, tree) => withoutOperationLease(() => registry.deliveryWriteBatchOrBusy({ label: "registry.host-stop-capture" }, () => {
    let entry = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
    let root = entry?.structuredHost?.process ?? null;
    /* The first checkpoint may still be deferred over a pending row or the
       dead predecessor a reclaim retained. Keep the process we bound, even
       if newer health is terminal. Install it only under this live claim,
       then capture the tree in the same batch before its first signal. */
    const columns = columnsFromState(initialState, writerClaimEpoch);
    const boundRoot = columns.process;
    if (!boundRoot || boundRoot.pid !== rootPid || !boundRoot.startIdentity || !boundRoot.bootEpoch) return false;
    if (entry?.structuredHost && (!root || !sameRecordedProcessIdentity(root, boundRoot)) && entry.claimOwner === claimOwner
      && entry.claimEpoch === writerClaimEpoch && entry.structuredHost.writerClaimEpoch === writerClaimEpoch) {
      if (root && !processIdentityProvenDead(root)) return false;
      const bound = registry.setStructuredHostClaimed(key, columns, registryStatus(initialState), claimOwner, writerClaimEpoch);
      if (!bound) return false;
      entry = bound;
      root = bound.structuredHost?.process ?? null;
    }
    if (!entry || !root || !sameRecordedProcessIdentity(root, boundRoot)) return false;
    if (entry.claimOwner !== claimOwner || entry.claimEpoch !== writerClaimEpoch
      || entry.structuredHost?.writerClaimEpoch !== writerClaimEpoch) return false;
    if (!root.startIdentity || !root.bootEpoch) return false;
    const prior = (entry.structuredTerminationSurvivors?.length ?? 0) > 0;
    const capture = registry.captureStructuredTerminationSurvivors(key, root, tree, HOST_STOP_SOURCE);
    if (!capture) return false;
    /* Another stop's capture is that stop's to finish, unless this one named
       a process it had not. */
    if (!failed && entry.claimOwner === claimOwner && entry.claimEpoch === writerClaimEpoch
      && (!prior || capture.added.length > 0)) ownCapture = true;
    return true;
  })));

  let updates = Promise.resolve();
  let checkpointQueued = false;
  const enqueue = (write: () => Promise<void>) => {
    // The durable writer claim owns every checkpoint, including the initial
    // write and its retry timers, beyond the pass that bound this host.
    const next = withoutOperationLease(() => updates.then(write));
    updates = next.catch(() => {});
    return next;
  };
  const clearCursorTimer = () => {
    if (cursorTimer === null) return;
    clearTimeout(cursorTimer);
    cursorTimer = null;
  };
  const releaseClaim = async () => {
    if (claimReleased) return;
    await registry.deliveryWriteOrBusy({ label: "registry.host-release" }, () => registry.releaseStructuredHostClaim(key, claimOwner, writerClaimEpoch));
    claimReleased = true;
  };
  const fail = async () => {
    if (failed) return;
    failed = true;
    stopped = true;
    pendingState = null;
    clearCursorTimer();
    unsubscribe();
    try { await releaseClaim(); } finally {
      /* A release that could not record its child's tree sends nothing and
         says so; the child keeps its own fence, so nothing here awaits it. */
      void withHostStopOrigin({ path: "host-checkpoint-failure", operationId: sessionKeyId(key) }, () => host.release()).catch(() => undefined);
    }
  };
  const persistPending = async () => {
    if (failed || stopped) return;
    const state = pendingState;
    const material = pendingMaterial;
    pendingState = null;
    pendingMaterial = false;
    clearCursorTimer();
    if (!state) return;
    const terminal = state.status === "unhosted" || (state.status === "dead" && state.pid === null);
    try {
      await persist(state, terminal);
      if (terminal) {
        claimReleased = true;
        stopped = true;
        unsubscribe();
      }
    } catch (error) {
      // A flush must still report that it did not land. Keep its newest state
      // for the paced retry, without releasing a host whose claim is unproven.
      if (error instanceof StructuredHostClaimLost) {
        await fail();
      } else if (terminal && error instanceof StructuredHostWriteHeld) {
        heldTerminal = pendingState ?? state;
        pendingState = null;
        clearCursorTimer();
        settleHeldTerminal();
        // This host's durable capture owns terminal completion now. Release
        // may acknowledge the stop while that capture still fences takeover.
        return;
      } else {
        pendingState ??= state;
        pendingMaterial ||= material;
        clearCursorTimer();
        schedulePending(error instanceof StructuredHostWriteHeld ? cursorDebounceMs : checkpointRetryDelayMs);
      }
      throw error;
    }
  };
  const schedulePending = (delayMs = cursorDebounceMs) => {
    if (cursorTimer !== null) return;
    cursorTimer = setTimeout(() => {
      cursorTimer = null;
      queueCheckpoint();
    }, delayMs);
    cursorTimer.unref?.();
  };
  const continuePending = () => {
    if (failed || stopped || pendingState === null || cursorTimer !== null) return;
    if (checkpointRetryDelayMs > 0) schedulePending(checkpointRetryDelayMs);
    else if (pendingMaterial) queueCheckpoint();
    else schedulePending();
  };
  /* Notifications retain one newest snapshot while admission is in flight.
     A refusal paces that snapshot and every material event superseding it. */
  const queueCheckpoint = () => {
    if (checkpointQueued || failed || stopped || pendingState === null) return;
    checkpointQueued = true;
    void enqueue(async () => {
      try {
        // An explicit flush ahead of us may have installed a fresh retry.
        if (cursorTimer === null) await persistPending();
      }
      catch { /* persistPending retained the checkpoint and its retry. */ }
      finally {
        checkpointQueued = false;
        continuePending();
      }
    }).catch(() => {});
  };
  const settleHeldTerminal = () => {
    if (settling || failed || heldTerminal === null) return;
    settling = true;
    void endHostStopCapture(registry, key, claimOwner, writerClaimEpoch, options.terminationStop)
      .catch(() => "retry" as const)
      .then(async (outcome) => {
        settling = false;
        const state = heldTerminal;
        if (failed || state === null) return;
        if (outcome === "lost") {
          heldTerminal = null;
          await fail();
          return;
        }
        let retryDelayMs = terminationRetryMs;
        if (outcome === "settled") {
          try {
            await persist(state, true);
            heldTerminal = null;
            claimReleased = true;
            stopped = true;
            unsubscribe();
            return;
          } catch (error) {
            if (error instanceof StructuredHostClaimLost) {
              heldTerminal = null;
              await fail();
              return;
            }
            if (!(error instanceof StructuredHostWriteHeld)) retryDelayMs = checkpointRetryDelayMs;
          }
        }
        settleTimer = setTimeout(() => {
          settleTimer = null;
          settleHeldTerminal();
        }, retryDelayMs);
        settleTimer.unref?.();
      });
  };
  const stop = () => withoutOperationLease(() => enqueue(async () => {
    const sync = host.pendingEventSync?.();
    if (sync) await sync;
    if (stopped) return;
    /* The held terminal write releases the claim once the tree is gone. */
    if (heldTerminal !== null) {
      stopped = true;
      unsubscribe();
      return;
    }
    try {
      await persistPending();
    } catch (error) {
      /* A held final checkpoint is dropped; the caller stopping this binding
         keeps deciding about the host. */
      if (error instanceof StructuredHostClaimLost) {
        await fail();
        return;
      }
      if (!(error instanceof StructuredHostWriteHeld)) throw error;
    }
    if (heldTerminal !== null) {
      stopped = true;
      unsubscribe();
      return;
    }
    pendingState = null;
    clearCursorTimer();
    unsubscribe();
    await releaseClaim();
    stopped = true;
  }));

  // Queue the initial write before subscribing. The first snapshot may
  // arrive synchronously, and later states must stay behind it during admission.
  checkpointQueued = true;
  const initialWrite = enqueue(async () => {
    try {
      await persist(initialState);
    } catch (error) {
      if (error instanceof StructuredHostClaimLost) throw error;
      pendingState ??= initialState;
      clearCursorTimer();
      schedulePending(checkpointRetryDelayMs || checkpointRetryMs);
    } finally {
      checkpointQueued = false;
      continuePending();
    }
  });

  unsubscribe = host.onStateChange((observed) => withoutOperationLease(() => {
    if (failed || stopped) return;
    const state = structuredClone(observed);
    const terminal = state.status === "unhosted" || (state.status === "dead" && state.pid === null);
    if (heldTerminal !== null) {
      if (terminal) heldTerminal = state;
      return;
    }
    // A queued terminal checkpoint cannot be replaced by a late running state.
    if (!terminal && (lastQueuedState.status === "unhosted"
      || (lastQueuedState.status === "dead" && lastQueuedState.pid === null))) return;
    const material = terminal || !sameMaterialHostState(lastQueuedState, state);
    if (material) lastQueuedState = state;
    pendingState = state;
    pendingMaterial ||= material;
    if (checkpointQueued) return;
    if (material && checkpointRetryDelayMs === 0) {
      clearCursorTimer();
      queueCheckpoint();
    } else continuePending();
  }));
  try {
    await initialWrite;
  } catch (error) {
    failed = true;
    stopped = true;
    pendingState = null;
    clearCursorTimer();
    unsubscribe();
    await withHostStopOrigin({ path: "host-checkpoint-failure", operationId: sessionKeyId(key) }, () => host.release());
    throw error;
  }
  if (stopped) unsubscribe();
  const { endpoint, process } = columnsFromState(initialState, writerClaimEpoch);
  const binding = Object.assign(stop, {
    flush: () => withoutOperationLease(() => enqueue(async () => {
      // The corresponding state notification runs when the prefix settles.
      const sync = host.pendingEventSync?.();
      if (sync) await sync;
      await withoutOperationLease(persistPending);
    })),
    custody: { claimOwner, claimEpoch: writerClaimEpoch, writerEpoch: writerClaimEpoch, endpoint, process },
  });
  hostPersistence.set(host, binding);
  host.setPersistenceFlush?.(binding.flush);
  return binding;
}

/** Ends what a host stop captured on its own row, once the host's child is
    gone: `settled` when no capture remains, `retry` while one still may run,
    and `lost` when the row or the claim moved on and the capture is no
    longer this binding's to finish. */
async function endHostStopCapture(
  registry: AgentRegistry,
  key: SessionKey,
  claimOwner: string,
  claimEpoch: number,
  dependencies: StructuredOrphanStopDependencies = {},
): Promise<"settled" | "retry" | "lost"> {
  const ours = (entry: AgentRegistryEntry | undefined, root: ProcessIdentity) => Boolean(entry)
    && entry!.structuredHost?.process != null
    && sameRecordedProcessIdentity(entry!.structuredHost.process, root)
    && (entry!.claimOwner === null || (entry!.claimOwner === claimOwner && entry!.claimEpoch === claimEpoch));
  const entry = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
  const root = entry?.structuredHost?.process ?? null;
  if (!entry || !root || !ours(entry, root)) return "lost";
  if ((entry.structuredTerminationSurvivors?.length ?? 0) === 0) return "settled";
  if (await endRecordedStructuredTree(registry, key, root, HOST_STOP_SOURCE,
    (current) => ours(current, root), dependencies)) return "settled";
  return ours(startupHostSnapshot(registry, key).entries[sessionKeyId(key)], root) ? "retry" : "lost";
}

export async function bindCodexHostPersistence(
  registry: AgentRegistry,
  key: SessionKey,
  host: CodexAppServerHost,
  claimOwner: string,
  writerClaimEpoch: number,
  releasedStatus: "unhosted" | "dead" = "unhosted",
  options: StructuredHostPersistenceOptions = {},
): Promise<StructuredHostPersistenceStop> {
  return bindStructuredHostPersistence(
    registry,
    key,
    host,
    claimOwner,
    writerClaimEpoch,
    releasedStatus,
    codexHostColumns,
    options,
  );
}

export async function bindClaudeHostPersistence(
  registry: AgentRegistry,
  key: SessionKey,
  host: ClaudeStreamBrokerHost,
  claimOwner: string,
  writerClaimEpoch: number,
  releasedStatus: "unhosted" | "dead" = "unhosted",
  options: StructuredHostPersistenceOptions = {},
): Promise<StructuredHostPersistenceStop> {
  return bindStructuredHostPersistence(
    registry,
    key,
    host,
    claimOwner,
    writerClaimEpoch,
    releasedStatus,
    claudeHostColumns,
    options,
  );
}

export async function bindCopilotHostPersistence(
  registry: AgentRegistry,
  key: SessionKey,
  host: CopilotAcpHost,
  claimOwner: string,
  writerClaimEpoch: number,
  releasedStatus: "unhosted" | "dead" = "unhosted",
  options: StructuredHostPersistenceOptions = {},
): Promise<StructuredHostPersistenceStop> {
  return bindStructuredHostPersistence(
    registry,
    key,
    host,
    claimOwner,
    writerClaimEpoch,
    releasedStatus,
    copilotHostColumns,
    options,
  );
}

export async function bindAntigravityHostPersistence(
  registry: AgentRegistry,
  key: SessionKey,
  host: AntigravityAcpHost,
  claimOwner: string,
  writerClaimEpoch: number,
  releasedStatus: "unhosted" | "dead" = "unhosted",
  options: StructuredHostPersistenceOptions = {},
): Promise<StructuredHostPersistenceStop> {
  return bindStructuredHostPersistence(
    registry,
    key,
    host,
    claimOwner,
    writerClaimEpoch,
    releasedStatus,
    antigravityHostColumns,
    options,
  );
}

export interface AdoptedHostCustody {
  claimOwner: AgentRegistryEntry["claimOwner"];
  claimEpoch: number;
  writerEpoch: StructuredHostColumns["writerClaimEpoch"];
  endpoint: string;
  process: ProcessIdentity | null;
}

export function structuredHostCustody(entry: AgentRegistryEntry | null | undefined): AdoptedHostCustody | null {
  if (!entry?.structuredHost) return null;
  const { endpoint, process, writerClaimEpoch } = entry.structuredHost;
  return { claimOwner: entry.claimOwner, claimEpoch: entry.claimEpoch, writerEpoch: writerClaimEpoch, endpoint, process };
}

export function matchesStructuredHostCustody(
  custody: AdoptedHostCustody | null | undefined,
  entry: AgentRegistryEntry | null | undefined,
): boolean {
  const host = entry?.structuredHost;
  return Boolean(custody && entry && host && entry.claimOwner === custody.claimOwner && entry.claimEpoch === custody.claimEpoch
    && host.writerClaimEpoch === custody.writerEpoch && host.endpoint === custody.endpoint
    && (custody.process && host.process
      ? sameRecordedProcessIdentity(host.process, custody.process) && host.process.bootEpoch === custody.process.bootEpoch
      : host.process === custody.process));
}

export interface AdoptedCodexHost {
  key: SessionKey;
  host: CodexAppServerHost;
  custody?: AdoptedHostCustody;
}

export interface AdoptedClaudeHost {
  key: SessionKey;
  host: ClaudeStreamBrokerHost;
  custody?: AdoptedHostCustody;
}

export type StructuredHostAdoptionFilter = (entry: AgentRegistryEntry) => boolean;
export type StructuredHostAdoptionProgress = (entry: AgentRegistryEntry) => void;
/** Receiptless adoption has no spawn setup journal. Arm only a fresh
 * reservation. A failed or interrupted exec must never re-arm its proof. */
async function bootPreparation(registry: AgentRegistry, claimed: AgentRegistryEntry, grant: string | null) {
  if (!grant || claimed.structuredHost?.process) return null;
  const row = activeWorker(grant);
  if (!row || row.dispatched || !row.binding || registry.spawnReceipt(row.binding)) return null;
  await registry.deliveryWriteOrBusy({ label: "adoption.worker-prepare", operationId: grant },
    () => registry.setWorkerPreparation(claimed, grant, true));
  let preparing = true;
  const permit = () => {
    assertWorkerCurrent(grant);
    if (preparing) {
      registry.setWorkerPreparation(claimed, grant, false);
      preparing = false;
    }
  };
  return { beforeExec: permit, record: permit };
}

/** Setup can outlast the reservation's authority. A worker hold here has
 * not reached native startup and must not mark the host dead. */
async function admitClaimedWorker(registry: AgentRegistry, claimed: AgentRegistryEntry, worker: string | null,
  reconnect: boolean, assertActive?: () => void): Promise<boolean> {
  try {
    if (worker) await recoverWorker(registry, registry.conversationForPath(claimed.artifactPath), claimed,
      undefined, reconnect, { expected: worker });
    assertActive?.();
    if (!registry.ownsStructuredHostClaim(claimed.key, claimed.claimOwner!, claimed.claimEpoch)) throw new WorkerRecoveryHeld();
    assertWorkerCurrent(worker);
    return true;
  } catch (error) {
    if (!(error instanceof WorkerRecoveryHeld)) throw error;
    await registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" },
      registry.releaseStructuredHostClaim.bind(registry, claimed.key, claimed.claimOwner!, claimed.claimEpoch));
    return false;
  }
}

type AdoptionOptions<T> = T & { memoryDelivery?: MemoryDeliveryReceipt };
const STRUCTURED_CLAIM_PREFIX = "structured-host:";
const ORPHAN_TERM_GRACE_MS = 250;
const ORPHAN_KILL_GRACE_MS = 1_000;

function claimOwnerBlocksOrphanReap(claimOwner: string | null): boolean {
  if (!claimOwner) return false;
  if (!claimOwner.startsWith(STRUCTURED_CLAIM_PREFIX)) return true;
  let identity: Partial<ProcessIdentity>;
  try { identity = JSON.parse(claimOwner.slice(STRUCTURED_CLAIM_PREFIX.length)) as Partial<ProcessIdentity>; }
  catch { return true; }
  if (!Number.isInteger(identity.pid) || identity.pid! <= 0) return true;
  return processIdentityMayOwn({
    pid: identity.pid!,
    startIdentity: typeof identity.startIdentity === "string" ? identity.startIdentity : null,
    ...(typeof identity.bootEpoch === "string" ? { bootEpoch: identity.bootEpoch } : {}),
  });
}

function structuredCustodyIdentity(entry: AgentRegistryEntry | null | undefined): string {
  return JSON.stringify([entry?.claimOwner, entry?.claimEpoch, entry?.structuredHostOperationId,
    entry?.structuredHost?.writerClaimEpoch, entry?.structuredHost?.process]);
}

/** Clears one structured ownership claim only when its recorded engine process
    identity is provably gone. */
export function reconcileDeadStructuredRegistryHost(
  registry: AgentRegistry,
  conversationId: RegistryConversation["id"],
  key: SessionKey,
): boolean {
  const entry = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
  const structuredProcess = entry?.structuredHost?.process;
  if (!entry || !structuredProcess) return false;
  return Boolean(registry.terminateInactiveStructuredHost(conversationId, key, {
    process: structuredProcess,
    claimEpoch: entry.claimEpoch,
  }));
}

/** Bounded reconciliation pass for completed conversation rows. Active conversation
    recovery stays demand-driven. `shouldRetain` protects rows the same startup
    pass will re-host; every other terminal row releases its dead process claim.
    By default a row startup holds for its restart cut evidence is retained. */
export function reconcileDeadStructuredRegistryHosts(
  registry: AgentRegistry,
  shouldRetain: StructuredHostAdoptionFilter = (entry) => restartCutEvidenceHolds(sessionKeyId(entry.key)),
): void {
  const snapshot = registry.readOnlySnapshot();
  for (const entry of registry.structuredHostEntries()) {
    if (!entry.structuredHost?.process) continue;
    const key = entry.key;
    const conversation = registryConversationsForEntryKey(snapshot, sessionKeyId(key)).find(candidate =>
      candidate.engine === key.engine && candidate.generations.at(-1)?.id === key.sessionId);
    if (!conversation) continue;
    if (conversation.turn.state !== "terminal" && !conversation.supersededBy) continue;
    if (shouldRetain(entry)) continue;
    reconcileDeadStructuredRegistryHost(registry, conversation.id, key);
  }
}

async function waitForVerifiedProcessExit(processIdentity: ProcessIdentity, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!processIdentityProvenDead(processIdentity) && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  return processIdentityProvenDead(processIdentity);
}

/** Ends one process the registry recorded, fenced on its full identity. A
    recycled pid or boot epoch belongs to another process and receives no signal. */
async function terminateVerifiedProcess(processIdentity: ProcessIdentity): Promise<boolean> {
  const status = processIdentityStatus(processIdentity);
  if (status === "dead") return true;
  if (processIdentity.pid === process.pid || status !== "alive") return false;
  const withdraw = recordHostStop(processIdentity, "SIGTERM", "registry-recovery");
  if (processIdentityStatus(processIdentity) !== "alive") { withdraw?.(); return processIdentityProvenDead(processIdentity); }
  try { process.kill(processIdentity.pid, "SIGTERM"); } catch { withdraw?.(); }
  if (await waitForVerifiedProcessExit(processIdentity, ORPHAN_TERM_GRACE_MS)) return true;
  const withdrawKill = recordHostStop(processIdentity, "SIGKILL", "registry-recovery");
  if (processIdentityStatus(processIdentity) !== "alive") { withdrawKill?.(); return processIdentityProvenDead(processIdentity); }
  try { process.kill(processIdentity.pid, "SIGKILL"); } catch { withdrawKill?.(); }
  return waitForVerifiedProcessExit(processIdentity, ORPHAN_KILL_GRACE_MS);
}

/** The Viewer owned the pipes. Losing it says nothing about the work still
    owned by a seat's engine. Use the same row-scoped alias and membership
    evidence for startup, terminal recovery and a queued send. */
function orphanSeatEvidence(snapshot: RegistryFile) {
  const signature = orchestratorSeatStoreSignature();
  return { protectedSeat: !signature || protectsSeatRecipient(snapshot), signature };
}

function orphanArtifactVersion(entry: AgentRegistryEntry): string | null {
  try { return entry.artifactPath ? fileSignature(fs.statSync(entry.artifactPath, { bigint: true })) : null; }
  catch { return null; }
}

/** Whether the turn a row still names ended after its host stopped recording.
    The host's ledger says which turn it started last; only the engine's own
    records since that turn's boundary can show it ended. A turn the engine has
    not written about yet, or evidence that cannot be read, proves nothing. */
async function abandonedTurnEnded(engine: "claude" | "codex", sessionId: string, transcriptPath: string): Promise<boolean> {
  const ledger = readHostTurnRecord(sessionId, { frames: engine === "claude" });
  const host = hostTurnReading(ledger);
  if (host.state === "unreadable") return false;
  const record = engineRecordSince(engine, ledger, await readStableTailRecords(transcriptPath));
  return record === "closed" || host.state === "closed" && record === "empty";
}

/** A checkpoint can predate the last tool call. Require an unchanged native
    boundary before signalling a surviving seat. The row's turn ref counts as
    open work while its owner may still clear it; once that owner is proven gone
    nothing ever will, and the engine's own records decide. Answers the check to
    repeat before every signal, or why the seat keeps its engine. */
async function seatStopGuard(entry: AgentRegistryEntry, { protectedSeat, signature }: ReturnType<typeof orphanSeatEvidence>) {
  const host = entry.structuredHost;
  const process = host?.process;
  if (!host || !process || processIdentityProvenDead(process)) return () => true;
  // A designation during a grace or a wait for the writer invalidates the
  // earlier permission to stop an ordinary orphan.
  if (!protectedSeat) return () => orchestratorSeatStoreSignature() === signature;
  const version = orphanArtifactVersion(entry);
  const engine = entry.key.engine;
  const hold = (detail: string, proven: boolean) => ({ detail, proven });
  if (host.pendingAttention.length) return hold("an unanswered permission or question", true);
  if (!version || !entry.artifactPath || (engine !== "claude" && engine !== "codex"))
    return hold("a transcript that cannot be read", false);
  if (host.activeTurnRef && !structuredHostOrphaned(entry)) return hold("an open turn", true);
  const evidence = await readTranscriptCutEvidence(engine, entry.artifactPath);
  if (!evidence.verified) return hold("a transcript that cannot be read", false);
  if (evidence.turn !== "terminal"
    || host.activeTurnRef && !await abandonedTurnEnded(engine, entry.key.sessionId, entry.artifactPath)) return hold("a turn not proven finished", evidence.turn === "busy");
  return (current: AgentRegistryEntry | undefined) => !!current?.structuredHost
    && (current.structuredHost.activeTurnRef ?? null) === (host.activeTurnRef ?? null) && !current.structuredHost.pendingAttention.length
    && current.artifactPath === entry.artifactPath && orphanArtifactVersion(current) === version;
}

/** Ends an orphaned engine process and every process it started, fenced on
    the identity the row records, and true only once all of them are proven
    gone (#2790). Signalling the recorded pid alone let a detached shell or
    tool the engine started outlive it, still writing in the worktree, while
    a successor claimed the session beside it; once its parent had exited no
    later walk could find it. So the tree is captured onto the row before the
    first signal and ended through the same ladder an operator kill uses.
    Whatever outlives that ladder stays captured on the row, which refuses
    every claim, so no successor starts and no identity is dropped until a
    later stop confirms each one gone. */
async function terminateVerifiedStructuredOrphan(
  registry: AgentRegistry,
  key: SessionKey,
  processIdentity: ProcessIdentity,
  claimOwner: string | null,
  dependencies: StructuredOrphanStopDependencies = {},
  mayEnd: (current: AgentRegistryEntry | undefined) => boolean = () => true,
  decision?: StructuredTerminationDecisionContext,
): Promise<boolean> {
  if (claimOwnerBlocksOrphanReap(claimOwner)) return false;
  const snapshot = startupHostSnapshot(registry, key);
  const entry = snapshot.entries[sessionKeyId(key)];
  if (!entry) return false;
  const custody = structuredCustodyIdentity(entry);
  const seatIdle = await seatStopGuard(entry, orphanSeatEvidence(snapshot));
  if (typeof seatIdle !== "function") return false;
  // Every recovery caller shares this fence, including terminal rows and
  // skipped adoption. A closed foreground turn does not settle native jobs.
  // A proven-dead root still owes the existing captured-descendant cleanup.
  let backgroundStands: (current: AgentRegistryEntry | undefined) => boolean = () => true;
  if (key.engine === "claude" && !processIdentityProvenDead(processIdentity)) {
    const pathname = entry?.artifactPath;
    if (!pathname) return false;
    let version: string;
    try { version = fileSignature(fs.statSync(pathname, { bigint: true })); } catch { return false; }
    const background = await verifiedBackgroundWork(pathname, Date.now());
    if (background.state !== "read" || background.names.length) return false;
    backgroundStands = current => {
      if (current?.artifactPath !== pathname) return false;
      try { return fileSignature(fs.statSync(pathname, { bigint: true })) === version; } catch { return false; }
    };
  }
  return endRecordedStructuredTree(registry, key, processIdentity, "structured-orphan-stop",
    (current) => structuredCustodyIdentity(current) === custody
      && !claimOwnerBlocksOrphanReap(current?.claimOwner ?? null) && seatIdle(current) && backgroundStands(current) && mayEnd(current), dependencies, decision);
}

/** A native-settled stdio orphan cannot receive accepted work. Reap it only
    when the central projection and the durable obligation ledger agree, then
    let the ordinary recovery path resume that same delivery under setup custody. */
function settledOrphanWithPendingDelivery(registry: AgentRegistry, entry: AgentRegistryEntry, now = Date.now(), expectedFactsRevision?: string): boolean {
  const persisted = registry.agentStateRead(file => file.entries[sessionKeyId(entry.key)]);
  if (!persisted) return false;
  entry = persisted;
  const process = entry.structuredHost?.process;
  if (!process || claimOwnerBlocksOrphanReap(entry.claimOwner) || !entry.structuredHost || entry.structuredHost.activeTurnRef !== null
    || entry.structuredHost.pendingAttention.length || entry.pendingAction) return false;
  const subject = agentStateSubjectId(entry);
  const currentRevision = entryRevision(entry);
  // Tree capture may update termination metadata during the stop ladder. Once
  // the initial current-row match has been made, callbacks stay pinned to that
  // facts revision and separately recheck the exact process/claim/obligation
  // identities below.
  const factsRevision = expectedFactsRevision ?? currentRevision;
  const projection = cachedAgentObservationForRevision(subject, factsRevision)
    ?? readAgentProjection(registry, subject);
  if (!projection || projection.entryKey !== sessionKeyId(entry.key) || projection.subject !== agentStateSubjectId(entry)
    || projection.facts.revision !== factsRevision || projection.verdict.state !== "unowned"
    || projection.verdict.quality !== "verified" || projection.verdict.missing.length !== 0) return false;
  const { process: proc, owner, turn, attention, transcript, obligations } = projection.facts;
  const fresh = [proc, owner, turn, attention, transcript, obligations].every(fact => fact.determined
    && (fact.evidence.validUntil === undefined || fact.evidence.validUntil >= now));
  if (!fresh || !proc.determined || proc.value.status !== "alive" || !sameRecordedProcessIdentity(proc.value.identity, process)
    || !owner.determined || owner.value !== "absent" || !turn.determined || turn.value.state === "open"
    || !attention.determined || attention.value.length !== 0 || !transcript.determined || !obligations.determined) return false;
  if (turn.evidence.source === "operation-ledger" && hostTurnRecordIdentity(entry.key.sessionId) !== turn.evidence.ref) return false;
  const expectedProcessSignature = (() => {
    try { return fileSignature(fs.statSync(entry.artifactPath!, { bigint: true })); } catch { return null; }
  })();
  if (!entry.artifactPath || !expectedProcessSignature || transcript.value.signature !== expectedProcessSignature) return false;
  const durable = registry.agentStateRead(file => {
    const conversations = registryConversationsForEntryKey(file, sessionKeyId(entry.key));
    const ids = conversations.map(row => row.id);
    const receipts = registryKeysMatchingBounded(file, "receipts", [
      { field: "key.sessionId", value: entry.key.sessionId },
      { field: "state", value: ["starting", "path-pending", "pane-bound", "host-verified", "prompt-delivered"] },
    ], 33).map(key => file.receipts[key]!).filter(row => row.key?.engine === entry.key.engine);
    const deliveries = registryKeysMatchingBounded(file, "heldDeliveries", [
      { field: "conversationId", value: ids }, { field: "state", value: ["held", "assigned", "delivery-uncertain"] },
    ], 33).map(key => file.heldDeliveries[key]!);
    const owners = registryKeysMatchingBounded(file, "deliveryOperationOwners", [
      { field: "conversationId", value: ids }, { field: "custodyState", value: "pending" },
    ], 33).map(key => file.deliveryOperationOwners[key]!);
    const current = file.entries[sessionKeyId(entry.key)];
    const facts = [
      ...(current?.pendingAction ? [`pending-${current.pendingAction}`] : []),
      ...receipts.map(row => `launch:${row.state}`),
      ...deliveries.map(row => `delivery:${row.state}`),
      ...owners.map(() => "delivery-owner"),
      ...((current?.structuredTerminationSurvivors?.length ?? 0) ? ["retained-descendants"] : []),
    ].sort();
    return { complete: Math.max(receipts.length, deliveries.length, owners.length) < 33, facts,
      hasAcceptedWork: deliveries.length > 0 && deliveries.every(row => row.state === "assigned" || row.state === "held" || row.state === "delivery-uncertain") };
  });
  const result = durable.complete && durable.hasAcceptedWork
    && JSON.stringify([...obligations.value].sort()) === JSON.stringify(durable.facts.filter(fact => fact !== "retained-descendants"));
  return result;
}

async function stopSettledOrphanForPendingDelivery(
  registry: AgentRegistry,
  entry: AgentRegistryEntry,
  dependencies: StructuredOrphanStopDependencies = {},
  decision?: StructuredTerminationDecisionContext,
): Promise<boolean> {
  const persisted = registry.agentStateRead(file => file.entries[sessionKeyId(entry.key)]);
  if (!persisted) return false;
  entry = persisted;
  const process = entry.structuredHost?.process;
  if (process && processIdentityProvenDead(process)) {
    // A dead root can still hold recorded writers. End its captured tree
    // before retrying the claim, even when its last turn stayed open.
    const custody = structuredCustodyIdentity(entry);
    return terminateVerifiedStructuredOrphan(registry, entry.key, process, entry.claimOwner, dependencies,
      current => structuredCustodyIdentity(current) === custody && current?.artifactPath === entry.artifactPath, decision);
  }
  if (!process || (entry.structuredTerminationSurvivors?.length ?? 0) > 0
    || !settledOrphanWithPendingDelivery(registry, entry)) return false;
  const key = entry.key;
  const host = entry.structuredHost!;
  const projection = readAgentProjection(registry, agentStateSubjectId(entry));
  if (!projection) return false;
  const expectedProjectionRevision = projection.revision;
  const expectedFactsRevision = projection.facts.revision;
  const originalClaimOwner = entry.claimOwner;
  const originalStatus = entry.status;
  const originalArtifactPath = entry.artifactPath;
  const originalEndpoint = host.endpoint;
  const mayEnd = (current: AgentRegistryEntry | undefined) => Boolean(current
    && current.key.sessionId === key.sessionId && current.key.engine === key.engine
    && current.claimOwner === originalClaimOwner && current.claimEpoch === entry.claimEpoch
    && current.status === originalStatus && current.artifactPath === originalArtifactPath
    && current.structuredHost?.writerClaimEpoch === host.writerClaimEpoch
    && current.structuredHost.endpoint === originalEndpoint
    && current.structuredHost.activeTurnRef === null
    && current.structuredHost.process !== null && sameRecordedProcessIdentity(current.structuredHost.process, process)
    && readAgentProjection(registry, agentStateSubjectId(entry))?.revision === expectedProjectionRevision
    && readAgentProjection(registry, agentStateSubjectId(entry))?.facts.revision === expectedFactsRevision
    && settledOrphanWithPendingDelivery(registry, current, Date.now(), expectedFactsRevision));
  return terminateVerifiedStructuredOrphan(registry, key, process, entry.claimOwner, dependencies, mayEnd, decision);
}

/** Ends the process a row records and every process captured beside it,
    through the shared identity-fenced ladder, and true only once each is
    proven gone. `mayEnd` is asked again before every signal, against the row
    as it is then: a claim taken or the row rebound while the ladder waited
    means the tree is no longer this stop's to end. Whatever outlives the
    ladder stays captured on the row. */
async function endRecordedStructuredTree(
  registry: AgentRegistry,
  key: SessionKey,
  processIdentity: ProcessIdentity,
  source: string,
  mayEnd: (current: AgentRegistryEntry | undefined) => boolean,
  dependencies: StructuredOrphanStopDependencies,
  decision?: StructuredTerminationDecisionContext,
): Promise<boolean> {
  const { startIdentity, bootEpoch } = processIdentity;
  if (!startIdentity || !bootEpoch) return false;
  const engine = key.engine;
  if (engine !== "claude" && engine !== "codex" && engine !== "copilot" && engine !== "antigravity") return false;
  const root: ProcessIdentity = { pid: processIdentity.pid, startIdentity, bootEpoch };
  const targetScope = recordedAgentScope(startupHostSnapshot(registry, key).entries[sessionKeyId(key)]?.structuredHost);
  const recordedDomain = startupHostSnapshot(registry, key).entries[sessionKeyId(key)]?.structuredHost?.signalDomain;
  const domainProcesses = recordedDomain ? verifiedSignalDomainProcesses(recordedDomain) : [];
  if (!domainProcesses || (recordedDomain && !sameRecordedProcessIdentity(recordedDomain.native, root))) return false;
  /* Background commands the agent's transcript still holds running (a
     remote test-runner client an hour into its job) outlive this stop, and the
     resumed agent reads their result. */
  let spared: BackgroundCommandSpare | null = null;
  const spareSource = dependencies.spareBackgroundCommands !== undefined ? dependencies.spareBackgroundCommands
    : () => backgroundCommandSpareFor(engine, key.sessionId,
      startupHostSnapshot(registry, key).entries[sessionKeyId(key)]?.artifactPath, Date.now());
  const spareBackgroundCommands = async () => {
    spared = typeof spareSource === "function" ? await spareSource() : spareSource;
    return spared;
  };
  let capture: StructuredTerminationCapture | null = null;
  let releasedMembers: readonly number[] | null = null;
  let blockedScope: string | null = null;
  const authorize = (): { status: 409; error: string } | null => {
    const current = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
    const recorded = current?.structuredHost?.process ?? null;
    if (!current || !recorded || !sameRecordedProcessIdentity(recorded, root)) {
      return { status: 409, error: "the row no longer records this process" };
    }
    if (!sameAgentScope(recordedAgentScope(current.structuredHost), targetScope)) return { status: 409, error: "agent scope target changed" };
    if (!mayEnd(current)) return { status: 409, error: "a live writer claim owns this process" };
    return null;
  };
  const { terminateStructuredHostTree } = await import("./structuredHostControl");
  if (authorize()) return false;
  const outcome = await terminateStructuredHostTree({
    kind: "structured", pid: root.pid, startIdentity, bootEpoch, engine, sessionId: key.sessionId, conversationId: null,
    seat: null, turnBusy: null, owned: false, lastActiveAt: null,
  }, {
    stopOrigin: { path: source, operationId: sessionKeyId(key) },
    orphanAlarmRegistry: registry,
    scope: targetScope,
    retainedSurvivors: [...startupHostSnapshot(registry, key).entries[sessionKeyId(key)]?.structuredTerminationSurvivors ?? [], ...domainProcesses],
    authorize,
    /* No runtime holds this tree: an orphan's claim owner is gone, and a
       host stop's own child has already exited. */
    terminateOwnedHost: async () => false,
    persistCapturedTree: (identities) => registry.deliveryWriteOrBusy({ label: "registry.orphan-capture" }, () => {
      if (authorize()) return false;
      capture = registry.captureStructuredTerminationSurvivors(key, root, identities, source, decision);
      return capture !== null;
    }),
    withdrawCapturedTree: () => registry.deliveryWriteOrBusy({ label: "registry.orphan-withdraw" }, () => {
      if (capture) registry.withdrawStructuredTerminationSurvivors(key, root, capture, source);
    }),
    retireRegistryEntry: (target, expected, confirmed, _custody, confirmedScope) =>
      registry.deliveryWriteOrBusy({ label: "registry.orphan-settle" }, () => {
        if (authorize()) return false;
        return registry.settleStructuredTerminationSurvivors(target, expected, confirmed, source, confirmedScope);
      }),
    ...dependencies,
    /* Recovery acts without an operator's request, so it ends only the
       identities captured from the recorded root's tree. A process the agent
       detached into its scope (a long test run) can outlive the engine by
       hours; killing the whole cgroup once the root was dead ended such a run
       during a startup retry, and keeping the row on that scope refused every
       resume until the run ended. So the scope is put on record and released:
       its processes run on, and the successor starts in a scope of its own. */
    scopeMembers: "verified",
    releaseScope: async scope => {
      if (engine !== "claude" && engine !== "codex" || !processIdentityProvenDead(root)) return false;
      // A setup still adopting this row owns its cleanup, its scope included.
      const { unfinishedStructuredAdoption } = await import("@/lib/agent/registry");
      if (registry.agentStateRead(file => unfinishedStructuredAdoption(file, key))) return false;
      const members = await (dependencies.scopeProcesses ?? agentScopeProcesses)(scope);
      const blockers = agentScopeBlockers(members, key.sessionId);
      const [blocker] = blockers;
      if (blocker) {
        blockedScope = `${scope.unit} holds ${describeProcesses(members, blockers)}`;
        throw new Error(`the agent scope cannot be released over pid ${blocker[0]}: ${blocker[1]}`);
      }
      await recordReleasedAgentScope(registry.filename, { key: sessionKeyId(key), scope, root, releasedAt: new Date().toISOString() });
      releasedMembers = members;
      return true;
    },
    spareBackgroundCommands,
  });
  if (outcome.ok) {
    const left = spared as BackgroundCommandSpare | null;
    if (left) console.error("[structured hosts] recovery left the agent's running background commands in place", {
      key: sessionKeyId(key), pid: root.pid, source, tasks: left.taskIds,
    });
    const members = releasedMembers as readonly number[] | null;
    if (members) console.error(`[structured hosts] released ${targetScope!.unit} of exited host ${sessionKeyId(key)}; still running there: ${describeProcesses(members)}`);
    return true;
  }
  if (dependencies.onRefused) dependencies.onRefused(outcome.error);
  else if (blockedScope) console.error(`[structured hosts] cleanup of exited host ${sessionKeyId(key)} refused: ${outcome.error}; ${blockedScope}`);
  if (outcome.terminationStarted && outcome.survivors.length > 0) {
    (await registry.deliveryWriteOrBusy({ label: "registry.recordStructuredTerminationSurvivors" }, registry.recordStructuredTerminationSurvivors.bind(registry, key, root, outcome.survivors)));
  }
  return false;
}

/** Test seams for the termination ladder an orphan stop runs. */
export type StructuredOrphanStopDependencies = Pick<StructuredHostTerminationDependencies,
  "signal" | "sleep" | "graceMs" | "deadlineMs" | "protectedPids" | "stopScope" | "scopeLoadState"
  | "spareBackgroundCommands"> & {
    /** Every pid the recorded scope holds. */
    scopeProcesses?(scope: AgentScopeIdentity): Promise<number[]>;
    /** Told why the stop refused, by a caller that reports it itself. */
    onRefused?(error: string): void;
  };

/** Stops the engine process a terminal row still records, and everything it
    started, once no live writer claim owns that row, so a claim refused over
    it can be asked again (#2790). The row says its stream is gone: nothing
    can deliver to that process, and a successor started beside it would be a
    second writer in its worktree. True only when every captured process is
    proven gone; survivors stay on the row and refuse the claim. A nonterminal
    row left by a lost Viewer can use the same scope retirement only when its
    recorded engine is already proven dead. */
export async function stopTerminalStructuredOrphan(
  registry: AgentRegistry,
  key: SessionKey,
  dependencies: StructuredOrphanStopDependencies = {},
  claimDecision?: StructuredHostClaimDecision,
): Promise<boolean> {
  const entry = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
  const orphan = entry?.structuredHost?.process ?? null;
  if (!entry || !orphan || (entry.status !== "dead" && entry.status !== "unhosted"
    && !processIdentityProvenDead(orphan))) return false;
  return terminateVerifiedStructuredOrphan(registry, key, orphan, entry.claimOwner ?? null, dependencies, undefined,
    { caller: "terminal-recovery", claimRefusal: claimDecision?.refusal ?? null });
}

/** Why a resume could not claim its row: the refusal code, whether the
    recorded engine still runs, why its cleanup refused, and the processes its
    scope or an unfinished stop still holds, the blocking ones first. */
export async function structuredClaimRefusalDetail(
  registry: AgentRegistry,
  key: SessionKey,
  refusal: StructuredHostClaimDecision["refusal"],
  cleanupRefusal: string | null,
  dependencies: StructuredOrphanStopDependencies = {},
): Promise<string> {
  const entry = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
  const engine = entry?.structuredHost?.process;
  const parts: string[] = [refusal ?? "unknown"];
  if (engine) parts.push(`recorded engine pid ${engine.pid} is ${processIdentityStatus(engine)}`);
  if (cleanupRefusal) parts.push(`its cleanup refused: ${cleanupRefusal.slice(0, 200)}`);
  const survivors = (entry?.structuredTerminationSurvivors ?? []).filter(identity => processIdentityStatus(identity) !== "dead");
  if (survivors.length) parts.push(`an unfinished stop holds ${describeProcesses(survivors.map(identity => identity.pid))}`);
  const scope = recordedAgentScope(entry?.structuredHost);
  if (scope) parts.push(await describeAgentScope(scope, dependencies.scopeProcesses ?? agentScopeProcesses, key.sessionId));
  return parts.join("; ");
}

export type OrphanedStructuredHostStop =
  | { state: "stopped" }
  /** The row is no orphan any more (claimed again, ended, or retired) by the
      time the stop looked; the caller reads it again. */
  | { state: "not-orphaned" }
  | { state: "grace"; protectedSeat: boolean; detail: string; until: number | null }
  /** The stop cannot proceed now. `until` bounds how long a send stays held
      behind it; `firstObserved` is true for the call that recorded the first
      refusal of this orphan, which raises the alarm. */
  | { state: "refused"; protectedSeat: boolean; detail: string; until: number; firstObserved: boolean };

/** Work an orphan may still finish on its own: an open turn, pending
    attention, or Claude background shells. Unreadable background evidence
    counts as work. Null when none is in flight. `turnEnded`: the caller has
    proven the turn the row names over. `background` names the work when that is
    all there is. */
async function orphanedHostInFlightWork(entry: AgentRegistryEntry, now: number, turnEnded: boolean): Promise<{ detail: string; background: string[] } | null> {
  const host = entry.structuredHost;
  const work = (detail: string, background: string[] = []) => ({ detail, background });
  if (host?.activeTurnRef && !turnEnded) return work("an open turn");
  if (host?.pendingAttention.length) return work("pending attention");
  if (entry.key.engine !== "claude") return null;
  if (!entry.artifactPath) return work("background work that cannot be read");
  const background = await verifiedBackgroundWork(entry.artifactPath, now);
  if (background.state !== "read") return work(`background work that cannot be read (${background.reason})`);
  return background.names.length ? work(`background work (${background.names.join(", ")})`, background.names) : null;
}

/**
 * Stops an orphaned structured host so its conversation can be resumed: the
 * engine still runs while the process recorded as its
 * claim owner is gone, so its stdio reaches nobody and no resume can
 * reconnect it. It goes through the same identity-fenced ladder as every
 * other orphan stop.
 *
 * A surviving seat keeps an open turn, an unanswered request and anything
 * that cannot be read through settlement or exit. One whose turn is proven
 * over and which holds only background work waits at most
 * `ORPHANED_SEAT_BACKGROUND_GRACE_MS` from the first durable observation of
 * that, and its resumed engine is told what was cut. Other
 * orphans with work in flight get a bounded grace first and are left alone
 * until `graceMs` after the later of `admittedAt`, the durable admission of
 * the send that needs it, and the first durable observation of this orphan
 * with work in flight. A send that waited behind a handover longer than the
 * grace still leaves the orphan its whole grace, and a restart neither resets
 * nor extends the bound. A host whose owner may still run is never touched,
 * and the fence is asked again before every signal.
 *
 * A stop that cannot proceed (a pending action owns the row, the engine's
 * identity cannot be verified, or processes survived the ladder) is refused
 * with its reason and a deadline `refusedHoldMs` after the later of
 * `admittedAt` and the first durable observation of the refusal, anchored the
 * same way as the grace.
 */
export async function stopOrphanedStructuredHost(
  registry: AgentRegistry,
  key: SessionKey,
  options: { admittedAt: string | null; now: () => number; graceMs: number; refusedHoldMs: number; recheck?: () => void },
  dependencies: StructuredOrphanStopDependencies = {},
): Promise<OrphanedStructuredHostStop> {
  const snapshot = startupHostSnapshot(registry, key);
  const entry = snapshot.entries[sessionKeyId(key)];
  const engine = entry?.structuredHost?.process ?? null;
  if (!entry || !engine || !structuredHostOrphaned(entry) || claimOwnerBlocksOrphanReap(entry.claimOwner)) {
    return { state: "not-orphaned" };
  }
  const rowKey = sessionKeyId(key);
  const admitted = Date.parse(options.admittedAt ?? "");
  const seat = orphanSeatEvidence(snapshot);
  const refused = async (detail: string): Promise<OrphanedStructuredHostStop> => {
    const now = options.now();
    const observed = await orphanedHostFirstObservedAt(registry.filename, rowKey, engine, now, "stop-refused");
    const until = Math.max(observed, Number.isFinite(admitted) ? admitted : observed) + options.refusedHoldMs;
    console.error("[structured hosts] orphaned host whose owner process is gone could not be stopped", {
      key: rowKey, pid: engine.pid, detail, firstRefusedAt: new Date(observed).toISOString(), holdUntil: new Date(until).toISOString(),
    });
    return { state: "refused", protectedSeat: seat.protectedSeat, detail, until, firstObserved: observed === now };
  };
  if (entry.pendingAction !== null) return refused(`a pending ${entry.pendingAction} owns the row`);
  if (!engine.startIdentity || !engine.bootEpoch) {
    return refused("the engine process's start identity cannot be verified, so no signal can be fenced to it");
  }
  const custody = structuredCustodyIdentity(entry);
  const now = options.now();
  const seatIdle = await seatStopGuard(entry, seat);
  // An inconclusive read forbids a signal. Only proven work renews a send.
  if (typeof seatIdle !== "function") {
    return { state: "grace", protectedSeat: true, until: seatIdle.proven ? now + options.graceMs : null,
      detail: `the orchestrator engine still holds ${seatIdle.detail}; waiting for settlement or exit` };
  }
  const work = await orphanedHostInFlightWork(entry, now, seat.protectedSeat);
  if (work && !work.background.length && seat.protectedSeat)
    return { state: "grace", protectedSeat: true, until: null, detail: work.detail };
  const inFlight = work?.detail ?? null;
  if (inFlight) {
    const observed = await orphanedHostFirstObservedAt(registry.filename, rowKey, engine, now);
    const until = seat.protectedSeat ? observed + Math.min(options.graceMs, ORPHANED_SEAT_BACKGROUND_GRACE_MS)
      : Math.max(observed, Number.isFinite(admitted) ? admitted : observed) + options.graceMs;
    if (now < until) {
      const detail = `the orphaned host still has in-flight work (${inFlight}); `
        + `it is stopped at ${new Date(until).toISOString()} unless it settles first`;
      // Recorded once, when its grace starts; the held send names it on every retry.
      if (observed === now) console.error("[structured hosts] orphaned host whose owner process is gone held for its grace", {
        key: rowKey, pid: engine.pid, inFlight, firstObservedAt: new Date(observed).toISOString(), until: new Date(until).toISOString(),
      });
      return { state: "grace", protectedSeat: seat.protectedSeat, detail, until };
    }
  }
  options.recheck?.();
  let withdrawCut: (() => Promise<void>) | null = null;
  if (seat.protectedSeat && work) {
    try { withdrawCut = await recordOrphanedSeatCut(registry, entry, work.background, now); }
    catch (error) {
      // A held journal is released in moments; anything else must not keep the messages waiting.
      if (error instanceof InterruptionJournalBusyError) {
        return { state: "grace", protectedSeat: true, until: now + 1_000, detail: "the notice of the background work its stop ends is waiting to be written" };
      }
      console.error("[structured hosts] a seat's cut background work could not be recorded", { key: rowKey, error: String(error) });
    }
  }
  const stopped = await endRecordedStructuredTree(registry, key, engine, ORPHANED_HOST_REAP,
    /* Asked before every signal and again at retirement, when the engine is
       already gone: it pins custody and the gone owner, not the engine. */
    current => structuredCustodyIdentity(current) === custody && current?.pendingAction === null && seatIdle(current)
      && !claimOwnerBlocksOrphanReap(current.claimOwner ?? null), dependencies);
  console.error(`[structured hosts] orphaned host whose owner process is gone ${stopped ? "stopped" : "survived its stop"}`, {
    key: rowKey, pid: engine.pid, inFlight, graceEnded: inFlight !== null,
  });
  if (stopped) {
    await forgetOrphanedHostGrace(registry.filename, rowKey);
    return { state: "stopped" };
  }
  // Refused before the engine ended: its background work was not cut.
  if (!processIdentityProvenDead(engine)) await withdrawCut?.().catch(error =>
    console.error("[structured hosts] an unneeded cut notice could not be withdrawn", { key: rowKey, error: String(error) }));
  const after = startupHostSnapshot(registry, key).entries[rowKey];
  if (!after || !structuredHostOrphaned(after)) return { state: "not-orphaned" };
  const survivors = after.structuredTerminationSurvivors?.length ?? 0;
  return refused(survivors > 0
    ? `${survivors} process${survivors === 1 ? "" : "es"} of the orphaned host survived its stop`
    : "the orphaned host's stop did not prove every process gone");
}

/**
 * Ends a structured host process that evidence shows is severed, for a caller
 * that has already established nothing in this Viewer owns it (#1282).
 *
 * This is the gap the incident fell into. `terminateInactiveStructuredHost`
 * refuses while the recorded process is alive — correctly, since a live host is
 * usually somebody's live work — and the claim owner is this Viewer itself, so
 * the orphan reap above refuses too. A host adopted at boot but never claimed by
 * the delivery controller satisfies both refusals at once and becomes
 * unkillable: the operator's kill effect blocks the conversation's whole drain
 * forever, taking every message queued behind it with it.
 *
 * The two fences that make the signal safe are independent of each other: the
 * caller has proven no registration resolves this host, and the liveness
 * decision has proven from process and transcript evidence that the turn is
 * severed (#1281). A host that is working, or that cannot be shown not to be,
 * is left strictly alone.
 */
export async function reapSeveredStructuredHost(
  registry: AgentRegistry,
  conversationId: RegistryConversation["id"],
  key: SessionKey,
  dependencies: TurnLivenessDependencies = {},
): Promise<{ reaped: boolean; reason: string } | null> {
  const entry = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
  const structuredProcess = entry?.structuredHost?.process;
  if (!structuredProcess) return null;
  const liveness = await conversationTurnLiveness(registry, conversationId, dependencies);
  if (liveness?.state !== "severed") return null;
  if (sessionKeyId(liveness.key) !== sessionKeyId(key)) return null;
  return withHostStopOrigin({ path: "registry-recovery", operationId: randomUUID() }, async () =>
    ({ reaped: await terminateVerifiedProcess(structuredProcess), reason: liveness.reason }));
}

/** Admits consecutive dead-process reconciles in one hold. It answers a
    non-empty prefix of the rows, in order; the caller offers the rest again. */
export type StructuredDemotionBatchAdmission = (
  rows: ReadonlyArray<{ entry: AgentRegistryEntry; mutation: () => boolean | undefined }>,
) => Promise<Array<boolean | undefined>>;

/** Reconciles claimable structured ownership for rows excluded by startup adoption. */
export async function demoteSkippedStructuredRegistryHosts(
  registry: AgentRegistry,
  shouldAdopt: StructuredHostAdoptionFilter,
  admit: <T>(entry: AgentRegistryEntry, mutation: () => T) => Promise<T | undefined> = async (_entry, mutation) => registry.deliveryWriteOrBusy({ label: "registry.startup-demote" }, mutation),
  orphanStop: StructuredOrphanStopDependencies = {},
  assertActive: () => void = () => {},
  admitBatch?: StructuredDemotionBatchAdmission,
  preparedSnapshot?: RegistryFile,
): Promise<void> {
  const reuse = preparedSnapshot && registryStartupSelectionUnchanged(preparedSnapshot) === true;
  const prepared = reuse ? preparedSnapshot : typeof registry.prepareReadOnlySnapshot === "function" ? await registry.prepareReadOnlySnapshot() : undefined;
  const rows: AgentRegistryEntry[] = [];
  const selected = prepared ? await startupStructuredHostEntries(prepared, assertActive) : registry.structuredHostEntries();
  await withViewerOperation("runtime.startup", () => forEachCooperatively(selected, entry => {
    performanceSpans.sync("runtime.startup.select", () => {
      if (entry.structuredHost && !shouldAdopt(entry)) {
        const current = reuse ? startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)] : entry;
        if (current?.structuredHost && (!reuse || !shouldAdopt(current))) rows.push(current);
      }
    });
  }, { batchSize: 16, timeBudgetMs: 8 }));
  /* A row whose recorded process is gone settles in one write. A startup
     with a thousand such rows admitted each alone, paying a lease and a
     loop turn per row; a batch admission answers them in bounded holds. A
     refused reconcile falls through to the claim path, in row order. */
  const pending: Array<{ entry: AgentRegistryEntry; mutation: () => boolean | undefined }> = [];
  const batchLimit = admitBatch ? 16 : 1;
  const flush = async () => {
    while (pending.length > 0) {
      const answered = admitBatch ? await admitBatch(pending) : [await admit(pending[0]!.entry, pending[0]!.mutation)];
      if (answered.length === 0 || answered.length > pending.length) throw new Error("structured demotion admission answered no prefix of its rows");
      const done = pending.splice(0, answered.length);
      for (const [index, reconciled] of answered.entries()) {
        if (reconciled === false && !claimFencedBySurvivors(done[index]!.entry)) await demoteClaimedRow(done[index]!.entry);
      }
    }
  };
  let slice = performance.now();
  for (const [index, entry] of rows.entries()) {
    if (index > 0 && (index % 16 === 0 || performance.now() - slice >= 8)) {
      await yieldToRuntime();
      slice = performance.now();
    }
    const host = entry.structuredHost!;
    const alreadyDead = entry.status === "dead"
      && host.process === null
      && entry.claimOwner === null
      && host.endpoint === "stdio:released"
      && host.activeTurnRef === null
      && host.pendingAttention.length === 0
      && host.activeFlags.length === 0;
    if (alreadyDead) continue;
    const conversation = registry.conversationForPath(entry.artifactPath);
    if (conversation && host.process) {
      pending.push({ entry, mutation: () => {
        const latest = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
        return latest && !shouldAdopt(latest) ? reconcileDeadStructuredRegistryHost(registry, conversation.id, entry.key) : undefined;
      } });
      if (pending.length >= batchLimit) await flush();
      continue;
    }
    await flush();
    await demoteClaimedRow(entry);
  }
  await flush();

  /* Retained termination survivors refuse the reconcile above and every
     claim until something settles them, so the claim path below can change
     nothing for such a row. On a production copy 969 of 1,105 dead-process
     rows held survivors, and each still paid an operation lock and a
     single-row admission per boot. A broker row with a recorded process keeps
     the claim path, whose refusal may stop that orphan. Reads the latest row:
     survivors settled meanwhile take the claim path as before. */
  function claimFencedBySurvivors(entry: AgentRegistryEntry): boolean {
    const latest = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
    if (!latest || (latest.structuredTerminationSurvivors?.length ?? 0) === 0) return false;
    return !(latest.structuredHost?.kind === "claude-broker" && latest.structuredHost.process !== null);
  }

  async function demoteClaimedRow(entry: AgentRegistryEntry): Promise<void> {
    const owner = captureProcessIdentity(process.pid);
    try {
      await registry.withOperationLock(entry.key, owner, async () => {
        const current = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
        if (!current?.structuredHost || shouldAdopt(current)) return;
        if (current.structuredHost.process && processIdentityStatus(current.structuredHost.process) !== "dead") return;
        /* A PID-only claim cannot prove ownership across reboot. Runtime and
           transcript signals already excluded this row from adoption, so the
           startup demotion may replace that unverifiable owner and settle the
           retained receipt through the ordinary terminal path. */
        const claimDecision: StructuredHostClaimDecision = { refusal: null };
        let claimed = await admit(entry, () => {
          const latest = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
          if (!latest?.structuredHost || structuredCustodyIdentity(latest) !== structuredCustodyIdentity(current) || shouldAdopt(latest)) return undefined;
          return registry.claimStructuredHost(entry.key, owner, { allowUnhosted: true, reclaimUnverifiedOwner: true, decision: claimDecision });
        });
        if (claimed === undefined) return;
        if (!claimed) {
          const current = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
          const orphan = current?.structuredHost?.kind === "claude-broker"
            ? current.structuredHost.process
            : null;
          if (orphan && current && !shouldAdopt(current)
            && await terminateVerifiedStructuredOrphan(registry, entry.key, orphan, current.claimOwner ?? null, orphanStop, undefined,
              { caller: "startup-demotion", claimRefusal: claimDecision.refusal })) {
            claimed = await admit(entry, () => {
              const latest = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
              if (!latest?.structuredHost || structuredCustodyIdentity(latest) !== structuredCustodyIdentity(current) || shouldAdopt(latest)) return undefined;
              return registry.claimStructuredHost(entry.key, owner, { allowUnhosted: true, reclaimUnverifiedOwner: true, decision: claimDecision });
            });
          }
        }
        if (!claimed?.structuredHost || !claimed.claimOwner) return;
        const claim = claimed;
        const columns = claimed.structuredHost;
        const demoted = await admit(entry, () => {
          const latest = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
          if (!latest?.structuredHost || shouldAdopt(latest)) return undefined;
          return registry.setStructuredHostClaimed(entry.key, {
          ...columns,
          endpoint: "stdio:released",
          process: null,
          activeTurnRef: null,
          pendingAttention: [],
          activeFlags: [],
        }, "dead", claim.claimOwner!, claim.claimEpoch, true);
        });
        if (demoted === undefined) {
          (await registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, registry.releaseStructuredHostClaim.bind(registry, entry.key, claim.claimOwner!, claim.claimEpoch)));
          return;
        }
        if (!demoted) throw new Error("structured host writer claim is stale");
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "agent registry is busy") {
        if (error instanceof Error) Object.assign(error, { hostKey: sessionKeyId(entry.key) });
        throw error;
      }
    }
  }
}

/** A terminal boot refusal remains on the row until an explicit resume replaces it. */
export function codexBootAdoptionRetired(entry: AgentRegistryEntry): boolean {
  return entry.key.engine === "codex" && entry.structuredHost?.kind === "codex-app-server"
    && entry.structuredHost.ended?.reason === CODEX_MISSING_ROLLOUT_REASON;
}

/** Boot seam: resume selected durable Codex rows when structured hosting is enabled. */
export async function adoptCodexRegistryHosts(
  registry: AgentRegistry,
  optionsFor: (entry: AgentRegistryEntry) => AdoptionOptions<CodexAppServerHostOptions> | Promise<AdoptionOptions<CodexAppServerHostOptions>>,
  env: NodeJS.ProcessEnv = process.env,
  shouldAdopt: StructuredHostAdoptionFilter = () => true,
  processed?: StructuredHostAdoptionProgress,
  dependencies: {
    adoptHost?: (sessionId: string, options: CodexAppServerHostOptions) => Promise<CodexAppServerHost>;
    onAdopted?: (item: AdoptedCodexHost) => void;
    onFailure?: (entry: AgentRegistryEntry, error: unknown) => void;
    workerHeld?: (entry: AgentRegistryEntry) => void;
    claimHost?: (entry: AgentRegistryEntry, owner: ProcessIdentity) => Promise<AgentRegistryEntry | null>;
    /** The ownership check before `adopt`; production resolves the tasks. */
    admit?: (entry: AgentRegistryEntry, snapshot: RegistryFile) => { error: string } | null;
    /** Termination ladder seams for an orphan stopped before adoption (#2790). */
    orphanStop?: StructuredOrphanStopDependencies;
    assertActive?: () => void;
    /** Selection only; ownership and grants are rechecked by key. */
    preparedSnapshot?: RegistryFile;
  } = {},
): Promise<AdoptedCodexHost[]> {
  if (!structuredHostsEnabled(env)) return [];
  const candidate: StructuredHostAdoptionFilter = entry => !codexBootAdoptionRetired(entry) && shouldAdopt(entry);
  const prepared = dependencies.preparedSnapshot ?? (typeof registry.prepareReadOnlySnapshot === "function" ? await registry.prepareReadOnlySnapshot() : undefined);
  const rows = (prepared ? await startupStructuredHostEntries(prepared, dependencies.assertActive) : registry.structuredHostEntries()).filter((entry) =>
    entry.key.engine === "codex"
    && entry.structuredHost?.kind === "codex-app-server"
    && candidate(entry));
  const adopted: AdoptedCodexHost[] = [];
  for (const [index, entry] of rows.entries()) {
    if (index > 0 && index % 16 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const owner = captureProcessIdentity(process.pid);
    let worker: string | null = null;
    try {
      await registry.withOperationLock(entry.key, owner, async () => {
        const current = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
        if (!current?.structuredHost || !candidate(current)) return;
        if (!await recoverMemberAdoption(registry, current.key, dependencies.assertActive)) return;
        dependencies.assertActive?.();
        const claimDecision: StructuredHostClaimDecision = { refusal: null };
        const socketOwner = current.structuredHost.process && verifiedCodexSocketOwner({ endpoint: current.structuredHost.endpoint, process: current.structuredHost.process })
          ? {
            endpoint: current.structuredHost.endpoint, process: current.structuredHost.process,
            signalDomain: current.structuredHost.signalDomain, signalBoundary: current.structuredHost.signalBoundary,
            supportProcesses: current.structuredHost.supportProcesses,
          } : undefined;
        if (!socketOwner && current.structuredHost.process && processIdentityStatus(current.structuredHost.process) === "alive") {
          if (!settledOrphanWithPendingDelivery(registry, current)
            || !await stopSettledOrphanForPendingDelivery(registry, current, dependencies.orphanStop,
              { caller: "codex-adoption", claimRefusal: claimDecision.refusal })) return;
          dependencies.assertActive?.();
        }
        const recordedConversation = registryConversationsForEntryKey(startupHostSnapshot(registry, entry.key), sessionKeyId(entry.key))[0];
        if (recordedConversation && recordedHostHeld(recordedConversation.id) && !socketOwner) return;
        try {
          worker = await recoverWorker(registry, registry.conversationForPath(current.artifactPath), current, undefined, Boolean(socketOwner), "reserve");
        } catch (error) {
          if (!(error instanceof WorkerRecoveryHeld)) throw error;
          dependencies.workerHeld?.(entry);
          return;
        }
        dependencies.assertActive?.();
        let claimed = (dependencies.claimHost ? await dependencies.claimHost(entry, owner) : (await registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, registry.claimStructuredHost.bind(registry, entry.key, owner, { allowUnhosted: true, reconnectCodex: socketOwner, decision: claimDecision }))));
        if (!claimed?.structuredHost && !socketOwner) {
          const current = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
          if (current && await stopSettledOrphanForPendingDelivery(registry, current, dependencies.orphanStop,
              { caller: "codex-adoption", claimRefusal: claimDecision.refusal })) {
            dependencies.assertActive?.();
            const fresh = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
            if (fresh) claimed = dependencies.claimHost
              ? await dependencies.claimHost(fresh, owner)
              : await registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, registry.claimStructuredHost.bind(registry, entry.key, owner, { allowUnhosted: true, decision: claimDecision }));
          }
        }
        // Lost stdio is observed until native completion and the ordinary
        // retirement rule. A resume cannot reconnect those pipes.
        if (!claimed?.structuredHost) return;
        if (!candidate(claimed)) {
          (await registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, registry.releaseStructuredHostClaim.bind(registry, entry.key, claimed.claimOwner!, claimed.claimEpoch)));
          return;
        }
        /* M.4 seam 4: reopening the process is new work for every task the
           conversation holds; one that runs on another linked machine leaves
           the row stopped and opens nothing. */
        const admissionSnapshot = startupHostSnapshot(registry, entry.key, true);
        const refused = (dependencies.admit ?? adoptionRefusal)(claimed, admissionSnapshot);
        if (refused) {
          console.error(`[linked boards] boot adoption of ${sessionKeyId(entry.key)} refused: ${refused.error}`);
          if (socketOwner) {
            (await registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, registry.releaseStructuredHostClaim.bind(registry, entry.key, claimed.claimOwner!, claimed.claimEpoch)));
            return;
          }
          (await registry.deliveryWriteOrBusy({ label: "registry.setStructuredHostClaimed" }, registry.setStructuredHostClaimed.bind(registry, entry.key, {
            ...claimed.structuredHost,
            endpoint: "stdio:released",
            process: null,
            activeTurnRef: null,
            pendingAttention: [],
            activeFlags: [],
          }, "dead", claimed.claimOwner!, claimed.claimEpoch, true)));
          return;
        }
        let custody: Awaited<ReturnType<typeof memberAdoptionCustody>> = null;
        try {
          const memberCurrent = memberAdoptionGuard(registry, claimed);
          memberCurrent?.();
          const retainedProtocolVersion = claimed.structuredHost.protocolVersion;
          const { memoryDelivery, ...preparedOptions } = await optionsFor(claimed);
          const options = {
            ...preparedOptions,
            initialEventCursor: claimed.structuredHost.eventCursor,
            ...(socketOwner ? { socketOwner, readProtocolVersion: () => retainedProtocolVersion ?? "unknown" } : {}),
          };
          const previousGuard = options.assertCurrent;
          if (memberCurrent) options.assertCurrent = () => { previousGuard?.(); memberCurrent(); };
          // Preparing memory can wait for state admission. Recheck both the
          // writer claim and admission before opening a new engine generation.
          const fresh = startupHostSnapshot(registry, entry.key, true);
          const current = fresh.entries[sessionKeyId(entry.key)];
          if (!current || !registry.ownsStructuredHostClaim(entry.key, claimed.claimOwner!, claimed.claimEpoch)
            || !candidate(current) || (dependencies.admit ?? adoptionRefusal)(current, fresh)) {
            (await registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, registry.releaseStructuredHostClaim.bind(registry, entry.key, claimed.claimOwner!, claimed.claimEpoch)));
            options.releaseCleanup?.();
            return;
          }
          /* The production static method calls `this.open`; keep its class
             receiver instead of extracting it into an unbound function. */
          custody = await memberAdoptionCustody(registry, claimed, owner, memberCurrent);
          const preparation = custody ?? await bootPreparation(registry, claimed, worker);
          if (!await admitClaimedWorker(registry, claimed, worker, Boolean(socketOwner), dependencies.assertActive)) {
            dependencies.workerHeld?.(entry);
            try { await custody?.cleanup(); } finally { options.releaseCleanup?.(); }
            return;
          }
          const host = await withStructuredSetupCustody(preparation, () => dependencies.adoptHost
            ? dependencies.adoptHost(entry.key.sessionId, options)
            : CodexAppServerHost.adopt(entry.key.sessionId, options));
          memberCurrent?.();
          const binding = await bindCodexHostPersistence(registry, entry.key, host, claimed.claimOwner!, claimed.claimEpoch,
            "unhosted", { onCheckpoint: custody?.checkpoint });
          if (!socketOwner) {
            try { await confirmMemoryDelivery(memoryDelivery); }
            catch (error) { await host.release(); await binding(); throw error; }
          }
          const item = { key: entry.key, host, custody: binding.custody };
          adopted.push(item);
          dependencies.onAdopted?.(item);
        } catch (error) {
          try { await custody?.cleanup(); } catch { /* live setup remains durably owned for reconciliation */ }
          if (error instanceof StructuredHostAdoptionCleanupError
            && error.host instanceof CodexAppServerHost) {
            try {
              await bindCodexHostPersistence(
                registry,
                entry.key,
                error.host,
                claimed.claimOwner!,
                claimed.claimEpoch,
                "dead",
              );
              await withHostStopOrigin({ path: "startup-adoption-cleanup", operationId: sessionKeyId(entry.key) }, () => error.host.release());
              await custody?.cleanup();
            } catch { /* retain the live process and claim until its late reap is observed */ }
            return;
          }
          // The thread is terminal only on an explicit native missing-rollout refusal.
          // Dropping its socket reference leaves a shared app-server alive.
          dependencies.onFailure?.(entry, error);
          const missingRollout = isMissingCodexRolloutError(error);
          console.error(`[structured hosts] boot adoption of ${sessionKeyId(entry.key)} failed: ${missingRollout ? CODEX_MISSING_ROLLOUT_REASON : error instanceof Error ? error.message : String(error)}`);
          if (!missingRollout && socketOwner && !processIdentityProvenDead(socketOwner.process)) {
            (await registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, registry.releaseStructuredHostClaim.bind(registry, entry.key, claimed.claimOwner!, claimed.claimEpoch)));
            return;
          }
          const domain = claimed.structuredHost.signalDomain;
          (await registry.deliveryWriteOrBusy({ label: "registry.setStructuredHostClaimed" }, registry.setStructuredHostClaimed.bind(registry, entry.key, {
            ...claimed.structuredHost,
            endpoint: "stdio:released",
            // Keep the protected invocation's root available to an explicit
            // orphan stop after this thread's terminal refusal.
            process: missingRollout && domain && domain.retired !== true ? claimed.structuredHost.process : null,
            activeTurnRef: null,
            pendingAttention: [],
            activeFlags: [],
            ...(missingRollout ? { ended: {
              kind: "host-fault" as const, reason: CODEX_MISSING_ROLLOUT_REASON,
              code: null, signal: null, signalledByHost: false, at: new Date().toISOString(),
            } } : {}),
          }, missingRollout ? "unhosted" : "dead", claimed.claimOwner!, claimed.claimEpoch, true)));
        }
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "agent registry is busy") {
        if (error instanceof Error) Object.assign(error, { hostKey: sessionKeyId(entry.key) });
        throw error;
      }
    } finally {
      await releaseUnclaimedWorker(worker);
      processed?.(entry);
    }
  }
  return adopted;
}


/** Boot seam: resume selected durable Claude broker rows when structured hosting is enabled. */
export async function adoptClaudeRegistryHosts(
  registry: AgentRegistry,
  optionsFor: (entry: AgentRegistryEntry) => AdoptionOptions<ClaudeStreamBrokerHostOptions> | Promise<AdoptionOptions<ClaudeStreamBrokerHostOptions>>,
  env: NodeJS.ProcessEnv = process.env,
  shouldAdopt: StructuredHostAdoptionFilter = () => true,
  processed?: StructuredHostAdoptionProgress,
  dependencies: {
    adoptHost?: (sessionId: string, options: ClaudeStreamBrokerHostOptions) => Promise<ClaudeStreamBrokerHost>;
    onAdopted?: (item: AdoptedClaudeHost) => void;
    onFailure?: (entry: AgentRegistryEntry, error: unknown) => void;
    workerHeld?: (entry: AgentRegistryEntry) => void;
    claimHost?: (entry: AgentRegistryEntry, owner: ProcessIdentity) => Promise<AgentRegistryEntry | null>;
    /** The ownership check before `adopt`; production resolves the tasks. */
    admit?: (entry: AgentRegistryEntry, snapshot: RegistryFile) => { error: string } | null;
    /** Termination ladder seams for an orphan stopped before adoption (#2790). */
    orphanStop?: StructuredOrphanStopDependencies;
    assertActive?: () => void;
    /** Selection only; ownership and grants are rechecked by key. */
    preparedSnapshot?: RegistryFile;
  } = {},
): Promise<AdoptedClaudeHost[]> {
  if (!structuredHostsEnabled(env)) return [];
  const prepared = dependencies.preparedSnapshot ?? (typeof registry.prepareReadOnlySnapshot === "function" ? await registry.prepareReadOnlySnapshot() : undefined);
  const rows = (prepared ? await startupStructuredHostEntries(prepared, dependencies.assertActive) : registry.structuredHostEntries()).filter((entry) =>
    entry.key.engine === "claude"
    && entry.structuredHost?.kind === "claude-broker"
    && shouldAdopt(entry));
  const adopted: AdoptedClaudeHost[] = [];
  for (const [index, entry] of rows.entries()) {
    if (index > 0 && index % 16 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const owner = captureProcessIdentity(process.pid);
    let worker: string | null = null;
    try {
      await registry.withOperationLock(entry.key, owner, async () => {
        let eligible = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
        if (!eligible?.structuredHost || !shouldAdopt(eligible)) return;
        if (!await recoverMemberAdoption(registry, eligible.key, dependencies.assertActive)) return;
        dependencies.assertActive?.();
        const claimDecision: StructuredHostClaimDecision = { refusal: null };
        if (eligible.structuredHost.process && processIdentityStatus(eligible.structuredHost.process) === "alive") {
          if (!settledOrphanWithPendingDelivery(registry, eligible)
            || !await stopSettledOrphanForPendingDelivery(registry, eligible, dependencies.orphanStop,
              { caller: "claude-adoption", claimRefusal: claimDecision.refusal })) return;
          dependencies.assertActive?.();
          eligible = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
          if (!eligible?.structuredHost || !shouldAdopt(eligible)) return;
        }
        try {
          worker = await recoverWorker(registry, registry.conversationForPath(eligible.artifactPath), eligible, undefined, false, "reserve");
        } catch (error) {
          if (!(error instanceof WorkerRecoveryHeld)) throw error;
          dependencies.workerHeld?.(entry);
          return;
        }
        dependencies.assertActive?.();
        let claimed = (dependencies.claimHost ? await dependencies.claimHost(eligible, owner) : (await registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, registry.claimStructuredHost.bind(registry, entry.key, owner, { allowUnhosted: true, decision: claimDecision }))));
        if (!claimed?.structuredHost) {
          const current = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
          if (current && await stopSettledOrphanForPendingDelivery(registry, current, dependencies.orphanStop,
              { caller: "claude-adoption", claimRefusal: claimDecision.refusal })) {
            dependencies.assertActive?.();
            const fresh = startupHostSnapshot(registry, entry.key).entries[sessionKeyId(entry.key)];
            if (fresh) claimed = dependencies.claimHost
              ? await dependencies.claimHost(fresh, owner)
              : await registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, registry.claimStructuredHost.bind(registry, entry.key, owner, { allowUnhosted: true, decision: claimDecision }));
          }
        }
        // Lost stdio is observed until native completion and the ordinary
        // retirement rule. A resume cannot reconnect those pipes.
        if (!claimed?.structuredHost) return;
        if (!shouldAdopt(claimed)) {
          (await registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, registry.releaseStructuredHostClaim.bind(registry, entry.key, claimed.claimOwner!, claimed.claimEpoch)));
          return;
        }
        /* M.4 seam 4: reopening the process is new work for every task the
           conversation holds; one that runs on another linked machine leaves
           the row stopped and opens nothing. */
        const admissionSnapshot = startupHostSnapshot(registry, entry.key, true);
        const refused = (dependencies.admit ?? adoptionRefusal)(claimed, admissionSnapshot);
        if (refused) {
          console.error(`[linked boards] boot adoption of ${sessionKeyId(entry.key)} refused: ${refused.error}`);
          (await registry.deliveryWriteOrBusy({ label: "registry.setStructuredHostClaimed" }, registry.setStructuredHostClaimed.bind(registry, entry.key, {
            ...claimed.structuredHost,
            endpoint: "stdio:released",
            process: null,
            activeTurnRef: null,
            pendingAttention: [],
            activeFlags: [],
          }, "dead", claimed.claimOwner!, claimed.claimEpoch, true)));
          return;
        }
        let custody: Awaited<ReturnType<typeof memberAdoptionCustody>> = null;
        try {
          const memberCurrent = memberAdoptionGuard(registry, claimed);
          memberCurrent?.();
          const { memoryDelivery, ...preparedOptions } = await optionsFor(claimed);
          const options = {
            ...preparedOptions,
            initialEventCursor: claimed.structuredHost.eventCursor,
          };
          const previousGuard = options.assertCurrent;
          if (memberCurrent) options.assertCurrent = () => { previousGuard?.(); memberCurrent(); };
          // Preparing memory can wait for state admission. Recheck both the
          // writer claim and admission before opening a new engine generation.
          const fresh = startupHostSnapshot(registry, entry.key, true);
          const current = fresh.entries[sessionKeyId(entry.key)];
          if (!current || !registry.ownsStructuredHostClaim(entry.key, claimed.claimOwner!, claimed.claimEpoch)
            || !shouldAdopt(current) || (dependencies.admit ?? adoptionRefusal)(current, fresh)) {
            (await registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, registry.releaseStructuredHostClaim.bind(registry, entry.key, claimed.claimOwner!, claimed.claimEpoch)));
            options.releaseCleanup?.();
            return;
          }
          /* Claude adoption has the same receiver-bound static open seam. */
          custody = await memberAdoptionCustody(registry, claimed, owner, memberCurrent);
          const preparation = custody ?? await bootPreparation(registry, claimed, worker);
          if (!await admitClaimedWorker(registry, claimed, worker, false, dependencies.assertActive)) {
            dependencies.workerHeld?.(entry);
            try { await custody?.cleanup(); } finally { options.releaseCleanup?.(); }
            return;
          }
          const host = await withStructuredSetupCustody(preparation, () => dependencies.adoptHost
            ? dependencies.adoptHost(entry.key.sessionId, options)
            : ClaudeStreamBrokerHost.adopt(entry.key.sessionId, options));
          memberCurrent?.();
          const binding = await bindClaudeHostPersistence(registry, entry.key, host, claimed.claimOwner!, claimed.claimEpoch,
            "unhosted", { onCheckpoint: custody?.checkpoint });
          try { await confirmMemoryDelivery(memoryDelivery); }
          catch (error) { await host.release(); await binding(); throw error; }
          const item = { key: entry.key, host, custody: binding.custody };
          adopted.push(item);
          dependencies.onAdopted?.(item);
        } catch (error) {
          try { await custody?.cleanup(); } catch { /* live setup remains durably owned for reconciliation */ }
          if (error instanceof StructuredHostAdoptionCleanupError
            && error.host instanceof ClaudeStreamBrokerHost) {
            try {
              await bindClaudeHostPersistence(
                registry,
                entry.key,
                error.host,
                claimed.claimOwner!,
                claimed.claimEpoch,
                "dead",
              );
              await withHostStopOrigin({ path: "startup-adoption-cleanup", operationId: sessionKeyId(entry.key) }, () => error.host.release());
              await custody?.cleanup();
            } catch { /* retain the live process and claim until its late reap is observed */ }
            return;
          }
          // A refused cell (work that cannot be contained) or a failed open; the next message relaunches it.
          dependencies.onFailure?.(entry, error);
          console.error(`[structured hosts] boot adoption of ${sessionKeyId(entry.key)} failed: ${error instanceof Error ? error.message : String(error)}`);
          (await registry.deliveryWriteOrBusy({ label: "registry.setStructuredHostClaimed" }, registry.setStructuredHostClaimed.bind(registry, entry.key, {
            ...claimed.structuredHost,
            endpoint: "stdio:released",
            process: null,
            activeTurnRef: null,
            pendingAttention: [],
            activeFlags: [],
          }, "dead", claimed.claimOwner!, claimed.claimEpoch, true)));
        }
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "agent registry is busy") {
        if (error instanceof Error) Object.assign(error, { hostKey: sessionKeyId(entry.key) });
        throw error;
      }
    } finally {
      await releaseUnclaimedWorker(worker);
      processed?.(entry);
    }
  }
  return adopted;
}

/** The exact live native listener is handed to the next Viewer. Its process
 * and endpoint remain recorded; only the current writer claim is released. */
export async function detachCodexHostForViewerRestart(registry: AgentRegistry, key: SessionKey, host: import("./engineHost").EngineHost): Promise<boolean> {
  if (!(host instanceof CodexAppServerHost)) return false;
  const state = await host.health();
  const entry = startupHostSnapshot(registry, key).entries[sessionKeyId(key)];
  if (!entry?.claimOwner || !entry.structuredHost?.process
    || state.pid !== entry.structuredHost.process.pid
    || state.processStartIdentity !== entry.structuredHost.process.startIdentity
    || state.endpoint !== entry.structuredHost.endpoint) return false;
  if (!await host.detachForViewerRestart()) return false;
  (await registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, registry.releaseStructuredHostClaim.bind(registry, key, entry.claimOwner, entry.claimEpoch)));
  return true;
}

export async function reconcileDeadStructuredRegistryHostOffLoop(
  registry: AgentRegistry, conversationId: RegistryConversation["id"], key: SessionKey,
  assertActive: () => void = () => {},
): Promise<boolean> {
  const observed = structuredCustodyIdentity(startupHostSnapshot(registry, key).entries[sessionKeyId(key)]);
  return registry.deliveryWriteOrBusy({ label: "registry.dead-host" }, () => {
    assertActive();
    if (structuredCustodyIdentity(startupHostSnapshot(registry, key).entries[sessionKeyId(key)]) !== observed) return false;
    return reconcileDeadStructuredRegistryHost(registry, conversationId, key);
  });
}

export async function reconcileDeadStructuredRegistryHostsOffLoop(
  registry: AgentRegistry,
  shouldRetain: StructuredHostAdoptionFilter = entry => restartCutEvidenceHolds(sessionKeyId(entry.key)),
  assertActive: () => void = () => {},
  preparedSnapshot?: RegistryFile,
): Promise<void> {
  const reuse = preparedSnapshot && registryStartupSelectionUnchanged(preparedSnapshot) === true;
  function* pagedRows() {
    for (const key of registry.reaperKeys("structured")) {
      const row = registry.reaperEntry(key);
      if (row) yield row;
    }
  }
  const rows = !reuse && registry.usesPagedInventory() ? pagedRows()
    : await startupStructuredHostEntries(reuse ? preparedSnapshot : await registry.prepareReadOnlySnapshot(), assertActive);
  let index = 0;
  for (const selected of rows) {
    assertActive();
    if (!selected.structuredHost?.process) continue;
    const observed = reuse ? startupHostSnapshot(registry, selected.key).entries[sessionKeyId(selected.key)] : selected;
    if (!observed?.structuredHost?.process) continue;
    if (++index % 16 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
    await registry.deliveryWriteOrBusy({ label: "registry.dead-hosts" }, () => {
      assertActive();
      const snapshot = startupHostSnapshot(registry, observed.key);
      const key = sessionKeyId(observed.key);
      const entry = snapshot.entries[key];
      if (!entry?.structuredHost?.process || structuredCustodyIdentity(entry) !== structuredCustodyIdentity(observed) || shouldRetain(entry)) return;
      const conversation = registryConversationsForEntryKey(snapshot, key).find(candidate =>
        candidate.engine === entry.key.engine && candidate.generations.at(-1)?.id === entry.key.sessionId);
      if (!conversation || conversation.turn.state !== "terminal" && !conversation.supersededBy) return;
      reconcileDeadStructuredRegistryHost(registry, conversation.id, entry.key);
    });
  }
}
