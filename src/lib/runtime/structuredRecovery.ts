import fs from "node:fs";
import { dirname } from "node:path";
import { assertManagedListenerWriter, managedListenerHandoff, managedQueueRecovery, matchesManagedListener, SETTLED_STAGE_ATTEMPT_STATES } from "./managedListenerHandoff";
import { withHostStopOrigin } from "./hostExit";
import { sessionOriginFor } from "@/lib/agent/pluginAllowlist";
import { AccountMutationBusyError } from "@/lib/accounts/accountMutation";
import type { AccountContext } from "@/lib/accounts/contracts";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { resolveContinuityAccount } from "@/lib/accounts/manager";
import { emptyLaunchProfile, type ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { telegramWithheld } from "./telegramAuthority";
import { requestAccountMigrationTick } from "@/lib/accounts/migration/controllerSignal";
import type { ResumeSpec } from "@/lib/agent/cli";
import { conversationIdsResolvingTo, agentRegistry, storedPaneAgentRuns, type AgentRegistry, type ProcessIdentity, type RegistryFile, type SpawnBeginResult } from "@/lib/agent/registry";
import { livenessProbe, receiptProcessEvidence } from "@/lib/agent/accountLiveness";
import { entryOwners } from "@/lib/lifecycle/owners";
import { DEFAULT_STALL_AFTER_MS } from "@/lib/lifecycle/limits";
import { readLivenessTranscriptEvidence } from "@/lib/lifecycle/transcript";
import { procBackend } from "@/lib/proc";
import { conversationAgentRole } from "@/lib/agent/spawnAdmission";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { cachedLimitsProvenance } from "@/lib/limits";
import { captureProcessIdentity, processIdentityMayOwn, processIdentityStatus, sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { derivedSpawnTitle, durableSemanticTitle } from "@/lib/title";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { DeliveryAdmissionRefusedError, type DeliveryAdmissionGuard } from "@/lib/deliveryAdmission";
import type { MessageOrigin } from "./messageOrigin";

import { accountPark, type AccountPark } from "./accountPark";
import { RuntimeHostUnavailableError, runtimeHostClient, type RuntimeHostClient } from "./client";
import { hasOpenStartupOperation } from "./deploymentLedger";
import { CHECKOUT_MERGER_OPERATION_PREFIX, checkoutMergerCustody, checkoutMergerCutForOperation, currentCheckoutMerger } from "./checkoutMergerRecovery";
import { hasRuntimeSwitchKill } from "@/lib/pipelines/runtimeSwitch";
import { bindCodexHostPersistence, matchesStructuredHostCustody, reconcileDeadStructuredRegistryHostOffLoop, stopOrphanedStructuredHost, type StructuredOrphanStopDependencies } from "./registry";
import { deliverOrphanedSeatCut } from "./orphanedSeatCut";
import { forgetOrphanedHostGrace, ORPHANED_HOST_IN_FLIGHT_GRACE_MS, ORPHANED_HOST_STOP_REFUSED_HOLD_MS, structuredHostOrphaned } from "./orphanedHost";
import { restartCutEvidenceHolds } from "./restartCutHold";
import { assertPipelineTurnAllowed } from "./accountCreditGuard";
import { assertStageAttemptNotSettled, StageAttemptSettledError, stageGitEnvironment } from "./stageGitEnvironment";
import { StructuredRecoveryContendedError } from "./structuredRecoveryContention";
import { stagedLaunchRecovery } from "./stagedRecovery";
import {
  failStagedResume,
  recoverStagedStructuredLaunch,
  RESUME_PUBLICATION_BOUND_MS,
  spawnStructuredConversation,
  structuredHostCell,
} from "./structuredSpawn";
import { runtimeSwitchRetirementReason } from "@/lib/pipelines/runtimeSwitchFence";
import { structuredTransportAvailable } from "./spawnTransport";
import { statePath } from "@/lib/configDir";
import { recipientPipelineEvidenceRevision } from "@/lib/state/sqliteStateStore";
import { loadPipelineOwnershipForStartupAsync, pipelineStartupAttemptMatches, findPipelineRecord, withPipelineStartupAdmission } from "@/lib/pipelines/store";
import { instanceCpuPrioritySource } from "./cpuAdmissionScope";
import { cpuPriorityEnv } from "./cpuPriority";
import { withoutUnsupportedApiCredentials } from "@/lib/environmentIsolation";
import { verifiedCodexSocketOwner } from "./codexSocketTransport";
import { CodexAppServerHost } from "./codexAppServerHost";
import { claudeApiRequestHasTerminalReceipt } from "./claudeStreamBrokerHost";
import { hostProviderRetryAt } from "@/lib/limitsThrottle";
import { processLaunchedAt } from "./liveness";
import { recordedAgentScope, recordedScopeProcess, sameAgentScope } from "./agentScope";
import { branchSharesRootHost } from "@/lib/conversation/branchControl";
import { verifiedSignalDomainProcesses } from "./agentSignalSandbox";

export const DEAD_STAGE_HOST_REASON = "stage host is gone; retry the stage, then send the message again";

/** A negative delivery result, fenced against any journal actuation that won meanwhile. */
export class StructuredStageHostGoneError extends Error {
  constructor(reason: string) { super(reason); this.name = "StructuredStageHostGoneError"; }
}

/** An unactuated follow-up belongs to the stage controller once its published
    host is proven gone. Missing or unreadable identity never supplies that proof. */
export function deadStageHostReason(registry: AgentRegistry, conversationId: string, pathname: string,
  generationId?: string | null): string | null {
  try {
    const conversation = registry.conversation(conversationId as ViewerConversationId);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation || generation.path !== pathname
      || generationId !== undefined && generation.id !== generationId) return null;
    const membership = registry.conversationMemberships(conversation.id).filter(row => row.kind === "pipeline");
    if (membership.length !== 1) return null;
    const member = membership[0]!;
    const pipeline = findPipelineRecord(member.containerId);
    const run = pipeline?.runs.find(row => row.stageId === member.stageId);
    const attempt = run?.attempts.at(-1);
    if (!pipeline || !["running", "paused", "needs_decision"].includes(pipeline.state)
      || pipeline.closedAt || pipeline.cursor?.stageId !== member.stageId
      || !attempt || attempt.n !== member.round || attempt.paneId || !attempt.startedAt
      || attempt.sessionId !== generation.id || attempt.agentPath !== generation.path
      || !attempt.conversationId || registry.canonicalConversationId(attempt.conversationId as ViewerConversationId) !== conversation.id) return null;
    const snapshot = registry.livenessConversationSnapshot(conversation.id);
    const current = snapshot.conversations[conversation.id]?.generations.at(-1);
    if (current?.id !== generation.id || current.path !== pathname) return null;
    const entry = snapshot.entries[sessionKeyId({ engine: conversation.engine, sessionId: generation.id })];
    const published = entry?.structuredHost?.process ?? entry?.hostExitProcess;
    if (!entry || !published || entry.claimEpoch < 1 || entry.pendingAction !== null
      || entry.status === "starting" || entry.status === "handoff"
      || processIdentityStatus(published) !== "dead") return null;
    const probe = livenessProbe();
    if (entryOwners(entry, probe).owners.some(owner => owner.identities.some(identity => processIdentityStatus(identity) !== "dead"))) return null;
    // A launch still publishing, or any surviving receipt owner, keeps custody.
    if (Object.values(snapshot.receipts).some(receipt =>
      receiptProcessEvidence(receipt, probe)?.state !== "gone")) return null;
    return DEAD_STAGE_HOST_REASON;
  } catch {
    return null;
  }
}

export interface StructuredRecoveryRequest {
  /** Reconnect a verified native listener without a successor. Ordinary
      recovery also does this when a live Codex process has no local host. */
  reconnectLiveHost?: boolean;
  /** Explicit resume of the exact Claude request observed before taking the lock. */
  stalledClaudeRequest?: { id: string; at: number; transcriptIdentity: string; claimEpoch: number };
  /** Fresh autonomous seat authority, re-read after recovery's lock waits. */
  admissionGuard?: DeliveryAdmissionGuard;
  /** Seat authority after reservation, independent of this launch's new identity. */
  authorityGuard?: () => void;
  /** Hand predecessor evidence to the verified successor before attachment
      writes its ledger. Called synchronously after this recovery proves custody. */
  acceptSuccessorClaim?: (key: SessionKey) => void;
  path: string;
  conversationId?: string | null;
  origin?: MessageOrigin;
  operationId?: string;
  /** Immutable journal admission time when no registry reservation exists. */
  admittedAt?: string;
}

/** No successor receipt exists yet; callers keep the original message queued. */
export class StructuredRecoveryHeldForUpdateError extends Error {
  constructor(message = "new autonomous recovery is held for the automatic update", options?: ErrorOptions) {
    super(message, options);
    this.name = "StructuredRecoveryHeldForUpdateError";
  }
}

/** Startup holds a predecessor's row until its restart cut evidence is decided
    (docs/design/restart-cut-recognition.md): nothing retires or replaces it
    before then, whoever asks. The caller keeps its message queued. */
function assertRestartCutEvidenceDecided(key: SessionKey): void {
  if (restartCutEvidenceHolds(sessionKeyId(key))) {
    throw new StructuredRecoveryHeldForUpdateError("recovery is held until the conversation's restart cut evidence is decided");
  }
}

function assertRecoveryAdmission(request: StructuredRecoveryRequest, registry: AgentRegistry): void {
  if (request.origin?.kind !== "agent") return;
  const hold = activeDrain();
  if (!hold) return;
  const acceptedAt = request.operationId ? registry.deliveryAdmissionAtForOperation(request.operationId) : null;
  const accepted = Date.parse(acceptedAt ?? request.admittedAt ?? "");
  if (!Number.isFinite(accepted) || accepted >= Date.parse(hold.since)) throw new StructuredRecoveryHeldForUpdateError();
}

export interface StructuredRecoveryResult {
  target: null;
  path: string;
  conversationId: ViewerConversationId;
  spawned: boolean;
  /** A live native listener was connected and published without a new process. */
  reconnected?: boolean;
  /** Rechecked when a recovered conversation accepts its queued message. */
  admissionGuard?: DeliveryAdmissionGuard;
  /** Set when the live host handed back cannot accept a turn yet because the
      provider has parked its account (#611). The host is healthy and keeps its
      claim; what it cannot do is start a turn before `hold.until`. A caller
      that can wait must hold the message rather than enqueue it — a queued
      item nobody watches is exactly the stall this reports. When
      `hold.resetKnown` is false the provider named no reset, so `until` is the
      bounded recheck the park reports instead of a deadline: the caller waits
      the same way, and says the reset is unknown while it does. */
  hold?: AccountPark | null;
}

/** Resolves whether the account behind a live host is parked by the provider.
    Injectable so a test states the provider's answer instead of reaching for
    the machine's limits cache. */
export type StructuredHostParkResolver = (
  engine: "claude" | "codex",
  accountId: string | null,
  snapshot: Pick<RegistryFile, "quotaObservations">,
  model?: string | null,
) => AccountPark | null;

const defaultParkResolver: StructuredHostParkResolver = (engine, accountId, snapshot, model) => accountPark(engine, accountId, {
  quotaObservation: (forEngine, id) => snapshot.quotaObservations[forEngine]?.[id],
  limitsProvenance: cachedLimitsProvenance,
  model,
});

export interface StructuredRecoveryDependencies {
  /** Whether this deployment can host the recovered conversation. Without a
      structured transport there is nothing to start, and recovery answers null. */
  transportAvailable?: () => boolean;
  registry?: AgentRegistry;
  client?: RuntimeHostClient | null;
  resolveAccount?: (engine: "claude" | "codex" | "copilot" | "antigravity", accountId: string | null, project: string | null) => AccountContext;
  spawn?: typeof spawnStructuredConversation;
  processIdentity?: () => ProcessIdentity;
  requestDeliveryDrain?: () => void;
  park?: StructuredHostParkResolver;
  ownership?: {
    operationId: string;
    revision: number;
    owns: () => Promise<boolean>;
    /** Synchronous durable recheck for destructive writes after admission. */
    assertCurrent?: () => void;
    releaseHost: (key: SessionKey) => Promise<boolean>;
    /** Throws when the operation's owner no longer allows the account the
        successor host would start on. A recorded account resumes through
        continuity, which asks no project pool, so the owner is asked here. */
    authorizeAccount?: (accountId: string | null) => void | Promise<void>;
  };
  /** The staged-launch probe and settlement a resume's publication is driven
      through; tests substitute the runtime boundary behind them. */
  probeStagedLaunch?: typeof recoverStagedStructuredLaunch;
  failStagedLaunch?: typeof failStagedResume;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Termination ladder seams for an orphan whose owner process is gone. */
  orphanStop?: StructuredOrphanStopDependencies;
  /** Sends a resumed seat the notice of the background work its stop cut. */
  deliverCutNotice?: typeof deliverOrphanedSeatCut;
}

/** A resume whose publication ended in failure (#2046), including an immediate
    terminal exit or a staged attempt that exhausted its publication bound. */
export class StructuredResumeUnpublishedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "StructuredResumeUnpublishedError";
  }
}

const RESUME_PUBLICATION_POLL_MS = 1_000;

/**
 * Drives a resume that came back staged to publication, or to a failure that
 * names why, within {@link RESUME_PUBLICATION_BOUND_MS} (#2046).
 *
 * A resume used to be answered "did not publish its transcript" the moment
 * its launch came back staged, while it went on publishing: the send that
 * raised it failed, and an identical resend seconds later found the host up.
 * The send now waits for the resume it caused. The probe is the launch's own
 * staged recovery, admitted here whatever the conversation belongs to: a
 * resume carries no first message, so the probe can only publish the host.
 */
async function awaitResumePublication(
  launchId: string,
  registry: AgentRegistry,
  client: RuntimeHostClient,
  dependencies: StructuredRecoveryDependencies,
  authorize: () => Promise<void>,
): Promise<string | null> {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const probe = dependencies.probeStagedLaunch ?? recoverStagedStructuredLaunch;
  const staged = registry.spawnReceipt(launchId) ?? undefined;
  const deadline = (stagedLaunchRecovery(staged)?.startedAt ?? now()) + RESUME_PUBLICATION_BOUND_MS;
  for (;;) {
    /* The probe may publish a host that no continuation of this process holds,
       so the owner is asked before each one. A refused resume ends here: its
       receipt fails and the host it started is retired. */
    try {
      await authorize();
    } catch (error) {
      await (dependencies.failStagedLaunch ?? failStagedResume)(launchId, registry, client,
        error instanceof Error ? error.message : "structured recovery account is no longer allowed");
      throw error;
    }
    const receipt = await probe(launchId, registry, client, { now, eligible: () => true });
    if (receipt.state === "completed") return receipt.artifactPath;
    if (receipt.state === "failed" || receipt.state === "conflicted") {
      throw new StructuredResumeUnpublishedError(receipt.error ?? "host resume did not publish");
    }
    if (now() >= deadline) {
      const reason = `host resume did not publish within ${RESUME_PUBLICATION_BOUND_MS / 1_000} s: ${stagedLaunchRecovery(receipt)?.reason ?? "publication pending"}`;
      const failed = await (dependencies.failStagedLaunch ?? failStagedResume)(launchId, registry, client, reason);
      const settled = failed.receipt ?? registry.spawnReceipt(launchId);
      if (settled?.state === "completed") return settled.artifactPath;
      throw new StructuredResumeUnpublishedError(settled?.error ?? reason);
    }
    await sleep(Math.min(RESUME_PUBLICATION_POLL_MS, Math.max(0, deadline - now())));
  }
}

/**
 * Ends the resume that fences a row whose recorded process still lives, when
 * that resume can no longer publish (#2028). Such a row made every recovery
 * throw {@link StructuredRecoverySynchronizingError} for good: the relay or
 * drain that meets the fence is where it gets settled. Answers whether the
 * fencing launch left its staged state, so the caller reads the row again.
 */
async function settleParkedResumeFence(
  registry: AgentRegistry,
  key: SessionKey,
  client: RuntimeHostClient | null,
  dependencies: StructuredRecoveryDependencies,
): Promise<boolean> {
  if (!client) return false;
  const launchId = registry.structuredRecoveryFacts(key).entries[sessionKeyId(key)]?.structuredHostOperationId;
  const receipt = launchId ? registry.spawnReceipt(launchId) : null;
  if (!launchId || !receipt || receipt.purpose !== "resume-successor"
    || receipt.state !== "path-pending" || !stagedLaunchRecovery(receipt)) return false;
  const settled = await (dependencies.probeStagedLaunch ?? recoverStagedStructuredLaunch)(launchId, registry, client, {
    now: dependencies.now,
  });
  return settled.state !== "path-pending";
}

/** A live structured process is still fenced while its durable row carries a
    lifecycle action. Spawning a successor in that window cannot claim the
    existing writer and would perturb the live runtime session first. */
export class StructuredRecoverySynchronizingError extends Error {
  constructor() {
    super("structured recovery is synchronizing while a live host owner remains");
    this.name = "StructuredRecoverySynchronizingError";
  }
}

/** The host's recorded owner process is gone while its engine still has work
    in flight. A seat with an open turn waits for a verified boundary or engine
    exit; one left with background work, and other orphans, get a bounded grace.
    The caller holds its message and retries. */
export class StructuredOrphanGraceError extends Error {
  /** When the wait is asked again: its end where it is bounded. */
  constructor(detail: string, readonly until: number | null = null, readonly protectedSeat = false) {
    super(detail);
    this.name = "StructuredOrphanGraceError";
  }
}

/** The host's recorded owner process is gone, and its stop was refused: a
    pending action owns the row, the engine's identity cannot be verified, or
    processes survived the ladder. While `holding`, the caller keeps its
    message held and asks again; past `until` it fails the message with this
    reason. The row's seat holds an alarm naming the conversation. */
export class StructuredOrphanStopRefusedError extends Error {
  readonly until: number;
  readonly holding: boolean;
  constructor(detail: string, until: number, holding: boolean, readonly protectedSeat = false) {
    super(holding
      ? `the orphaned host could not be stopped (${detail}); the send is held until ${new Date(until).toISOString()} and the seat is alerted`
      : `the orphaned host could not be stopped (${detail}); its seat is alerted to stop or rotate it`);
    this.name = "StructuredOrphanStopRefusedError";
    this.until = until;
    this.holding = holding;
  }
}

/** Only recovery can attest to the seat guard and its retry window. */
export function waitingForOrchestrator(error: unknown): boolean {
  return (error instanceof StructuredOrphanGraceError || error instanceof StructuredOrphanStopRefusedError && error.holding)
    && error.protectedSeat && error.until !== null && Date.now() < error.until;
}

class StructuredRecoverySupersededError extends Error {
  constructor() {
    super("structured recovery operation is superseded");
    this.name = "StructuredRecoverySupersededError";
  }
}

interface RecoveryCandidate {
  conversationId: ViewerConversationId;
  engine: "claude" | "codex" | "copilot" | "antigravity";
  key: SessionKey;
  path: string;
  accountId: string | null;
  /** The project this conversation's work belongs to, so a resume that has to
      CHOOSE an account draws from that project's pool (#1279). */
  project: string | null;
  parentConversationId: ViewerConversationId | null;
  spec: ResumeSpec;
  /** A non-terminal row's recorded structured process is alive or
      unverifiable, so recovery must not issue a successor spawn while the
      durable row is unsettled. */
  hostProcessLive: boolean;
  /** The engine process is alive, but its recorded claim owner is proven
      gone: nobody can reach it, so ordinary recovery never hands it back as
      live. An explicit ownership takeover still releases it as before. */
  ownerOrphaned: boolean;
  /** The registered host is process-alive, claim-owned and not terminal. */
  hostLive: boolean;
  /** The provider limit parking that live host's account, if any. */
  park: AccountPark | null;
  /** A live host the provider has NOT parked: ready to receive a turn. */
  publishReady: boolean;
}

export function structuredHostProcessAlive(identity: ProcessIdentity | null): boolean {
  return identity ? processIdentityMayOwn(identity) : false;
}

const recoveryStore = globalThis as typeof globalThis & {
  __llvStructuredRecovery?: Map<string, Promise<StructuredRecoveryResult | null>>;
};
const recoveries = recoveryStore.__llvStructuredRecovery ??= new Map();
export function structuredRecoveryPending(conversationId: string): boolean {
  return [...recoveries.keys()].some(key => key.includes(`:${conversationId}:`));
}

function candidateFor(
  registry: AgentRegistry,
  request: StructuredRecoveryRequest,
  durableProfileWins = false,
  park: StructuredHostParkResolver = defaultParkResolver,
): RecoveryCandidate | null {
  const conversation = request.conversationId?.startsWith("conversation_")
    ? registry.conversation(request.conversationId as `conversation_${string}`)
    : registry.conversationForPath(request.path);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return null;
  const key = { engine: conversation.engine, sessionId: generation.id } as const;
  const snapshot = registry.structuredRecoveryFacts(key, { conversationId: conversation.id });
  const entry = snapshot.entries[sessionKeyId(key)];
  /* Captured survivors fence every replacement path, including recovery whose
     old root is already dead. Only a successful termination retry can verify
     and clear this evidence. */
  if ((entry?.structuredTerminationSurvivors?.length ?? 0) > 0) return null;
  /* A stored row can name a pane agent that still runs after the upgrade. It
     may write this transcript, so no second writer is started beside it. */
  if (storedPaneAgentRuns(entry, procBackend)) return null;
  /* Every registered transcript reaches its host through this recovery path,
     including conversations that predate registry entries. */
  const terminal = entry?.status === "dead" || entry?.status === "unhosted";
  const hostProcessLive = Boolean(!terminal
    && structuredHostProcessAlive(entry?.structuredHost?.process ?? null));
  const ownerOrphaned = hostProcessLive && structuredHostOrphaned(entry);
  const hostLive = Boolean(hostProcessLive
    && entry?.claimOwner
    && entry.pendingAction === null
    && !terminal);
  /* #611: a process-alive claim-owned host whose account the provider has
     parked cannot accept a turn, however alive it looks. Readiness says so
     here, so the enqueue that would sit `queued` past the parked window never
     happens; the host itself is untouched and keeps its claim. An exhaustion
     the provider named no reset for withholds publication the same way: it is
     reported with the bounded recheck the park carries, so the caller waits a
     wait that ends rather than enqueuing into a spent account. */
  const hostAccountId = entry?.accountId ?? generation.accountId ?? null;
  const inheritedProfile = emptyLaunchProfile(durableProfileWins ? {
    ...(entry?.launchProfile ?? {}),
    ...generation.launchProfile,
    cwd: generation.launchProfile.cwd || entry?.launchProfile?.cwd || entry?.cwd,
  } : {
    ...generation.launchProfile,
    ...(entry?.launchProfile ?? {}),
    cwd: entry?.launchProfile?.cwd || generation.launchProfile.cwd || entry?.cwd,
  });
  /* Copilot reports no plan limits (design 3.11); Antigravity quota lands in Slice 4. */
  const hostPark = hostLive && conversation.engine !== "copilot" && conversation.engine !== "antigravity"
    ? park(conversation.engine, hostAccountId, snapshot, inheritedProfile.model)
    : null;
  const publishReady = hostLive && !hostPark;
  const inheritedTitle = durableSemanticTitle(generation.launchProfile.title, 120)
    ?? durableSemanticTitle(entry?.launchProfile?.title, 120);
  const profile = emptyLaunchProfile({
    ...inheritedProfile,
    title: inheritedTitle ?? derivedSpawnTitle(
      "recovery",
      inheritedProfile.goal?.objective ?? inheritedProfile.cwd,
      "Conversation recovery",
    ),
  });
  const recordedParent = snapshot.lineageEdges[conversation.id]?.parentConversationId
    ?? profile.parentConversationId;
  const parentConversationId = recordedParent && recordedParent !== conversation.id
    ? registry.canonicalConversationId(recordedParent)
    : null;
  return {
    conversationId: conversation.id,
    engine: conversation.engine,
    key,
    path: generation.path,
    accountId: generation.accountId ?? entry?.accountId ?? null,
    /* A getter, because deriving a project can read the disk and most calls
       here never reach the account resolution — a live host is handed straight
       back. The MERGED profile, not the generation's own: a conversation the
       Viewer ADOPTED rather than spawned carries an empty generation profile,
       and the registry entry's durable one, folded in above, is the only thing
       left naming a project or a cwd to derive one from. */
    get project() { return conversationProjectKey(conversation.projectOwnership, profile); },
    parentConversationId: parentConversationId === conversation.id ? null : parentConversationId,
    spec: {
      command: "",
      cwd: profile.cwd,
      windowName: "structured-resume",
      engine: conversation.engine,
      "transcript": generation.path,
      launchProfile: profile,
    },
    hostProcessLive,
    ownerOrphaned,
    hostLive,
    park: hostPark,
    publishReady,
  };
}

/** The live host as recovery hands it back. A publish-ready host is returned
    exactly as before; a host that is alive but not publish-ready is returned
    with the park that makes it unready, so the caller can wait for it instead
    of enqueuing into a host that cannot start the turn. */
function liveHostResult(candidate: RecoveryCandidate): StructuredRecoveryResult {
  return {
    target: null,
    path: candidate.path,
    conversationId: candidate.conversationId,
    spawned: false,
    ...(candidate.publishReady ? {} : { hold: candidate.park }),
  };
}

async function stopStalledClaudeHost(
  request: StructuredRecoveryRequest,
  registry: AgentRegistry,
  candidate: RecoveryCandidate,
  now: () => number,
): Promise<boolean> {
  const stall = request.stalledClaudeRequest!;
  const key = candidate.key;
  const entry = () => registry.structuredRecoveryFacts(key, { conversationId: candidate.conversationId }).entries[sessionKeyId(key)];
  const captured = entry();
  const process = captured?.structuredHost?.process;
  if (key.engine !== "claude" || captured?.structuredHost?.kind !== "claude-broker" || !process?.startIdentity
    || captured.claimEpoch !== stall.claimEpoch || !captured.claimOwner || processIdentityStatus(process) !== "alive") {
    throw new Error("stalled Claude host custody is unavailable");
  }
  const [{ structuredDeliveryRegistration, releaseStructuredDeliveryHost }, { treeHasOnlyMcpChildren },
    { structuredHostKillRefFromRegistry, terminateStructuredHostTree }] = await Promise.all([
    import("./structuredDeliveryController"), import("./structuredHostRetirement"), import("./structuredHostControl"),
  ]);
  const host = structuredDeliveryRegistration(registry, key)?.host;
  if (!host) throw new Error("stalled Claude host custody is unavailable");
  const health = await host.health();
  const scope = recordedAgentScope(captured.structuredHost);
  const domain = captured.structuredHost.signalDomain;
  const domainProcesses = domain ? verifiedSignalDomainProcesses(domain) : [];
  if (!domainProcesses || domain && !sameRecordedProcessIdentity(domain.native, process)) {
    throw new Error("stalled Claude signal domain is unavailable");
  }
  const custody = { claimEpoch: captured.claimEpoch, claimOwner: captured.claimOwner,
    writerClaimEpoch: captured.structuredHost.writerClaimEpoch, process: recordedScopeProcess(captured.structuredHost) };
  const built = structuredHostKillRefFromRegistry(key, {
    snapshot: () => registry.startupHostSnapshot(key), conversationId: candidate.conversationId,
  });
  if (!built.ok || !custody.process || !sameRecordedProcessIdentity(custody.process, process)
    || !sameRecordedProcessIdentity(built.ref, process)) throw new Error("stalled Claude process identity is unavailable");
  let stopping = false;
  let terminal = false;
  let capture: ReturnType<typeof registry.captureStructuredTerminationSurvivors> = null;
  const changed = { status: 409 as const, error: "stalled Claude request or host custody changed before recovery" };
  const authorize = () => {
    const current = entry();
    const currentProcess = recordedScopeProcess(current?.structuredHost);
    const conversation = registry.conversation(candidate.conversationId);
    request.admissionGuard?.(key);
    request.authorityGuard?.();
    assertRestartCutEvidenceDecided(key);
    assertPipelineTurnAllowed(candidate.conversationId, registry);
    if (!stopping) assertRecoveryAdmission(request, registry);
    if (runtimeSwitchRetirementReason(candidate.conversationId, registry)) return changed;
    if (conversation?.id !== candidate.conversationId || conversation.supersededBy || conversation.generations.at(-1)?.id !== key.sessionId
      || conversation.generations.at(-1)?.path !== candidate.path
      || branchSharesRootHost(registry, conversation)
      || current?.claimEpoch !== stall.claimEpoch
      || current.claimOwner !== captured.claimOwner && !(stopping && current.claimOwner === null
        && capture && current.structuredTerminationCaptureId === capture.captureId)
      || capture && current.structuredTerminationCaptureId !== capture.captureId
      || current.pendingAction !== null || current.structuredHost?.writerClaimEpoch !== stall.claimEpoch
      || !currentProcess || !sameRecordedProcessIdentity(currentProcess, process)
      || !sameAgentScope(recordedAgentScope(current.structuredHost), scope)
      || JSON.stringify(current.structuredHost?.signalDomain) !== JSON.stringify(domain)) return changed;
    if (stopping) return null;
    const memory = host.agentStateMemory?.();
    const registration = structuredDeliveryRegistration(registry, key);
    if (registration?.host !== host || !matchesStructuredHostCustody(registration.custody, current)
      || !memory || memory.attentionUnverified || memory.terminalPending
      || memory.eventCursor !== health.eventCursor || memory.activeTurnRef !== health.activeTurnRef
      || (memory.lastActivityAt ?? stall.at) > stall.at || memory.pendingAttention.length
      || !treeHasOnlyMcpChildren(process, current.structuredTerminationSurvivors?.filter(identity =>
        !domainProcesses.some(member => sameRecordedProcessIdentity(member, identity))))) return changed;
    try {
      const stat = fs.statSync(candidate.path, { bigint: true });
      if (`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}` !== stall.transcriptIdentity) return changed;
    } catch { return changed; }
    return null;
  };
  const authorizeAsync = async () => {
    if (stopping) return authorize();
    await assertStageAttemptNotSettled(registry, candidate.conversationId, candidate.spec.cwd);
    const evidence = await readLivenessTranscriptEvidence("claude", candidate.path);
    const at = now();
    const launchAt = processLaunchedAt(process.startIdentity);
    if (health.pid !== process.pid || health.processStartIdentity !== process.startIdentity
      || health.status !== "active" && health.status !== "idle"
      || hostProviderRetryAt(health.providerRetry, at) !== null
      || launchAt === null || stall.at < launchAt || at - stall.at < DEFAULT_STALL_AFTER_MS
      || evidence?.identity !== stall.transcriptIdentity || evidence.claudeApiRequest?.id !== stall.id
      || evidence.claudeApiRequest.at !== stall.at || !evidence.nativeTail || evidence.activityFacts?.backgroundVerified !== true
      || evidence.activityFacts.openCall || evidence.activityFacts.background?.length) return changed;
    if (await claudeApiRequestHasTerminalReceipt(key.sessionId, process, health.activeTurnRef, evidence.nativeTail, evidence.claudeApiRequest)) {
      terminal = true;
      return changed;
    }
    return authorize();
  };
  const refusal = await authorizeAsync();
  if (terminal) return false;
  if (refusal) throw new Error(refusal.error);
  const source = "claude-api-stall-recovery";
  const write = <T>(action: () => T) => registry.deliveryWriteOrBusy({ label: source, operationId: request.operationId }, action);
  const outcome = await terminateStructuredHostTree(built.ref, {
    stopOrigin: { path: source, operationId: request.operationId ?? key.sessionId },
    scope, registryCustody: custody, retainedSurvivors: [...captured.structuredTerminationSurvivors ?? [], ...domainProcesses],
    authorize, authorizeAsync,
    onFirstEffect: () => { stopping = true; },
    terminateOwnedHost: async () => false,
    keepReleasedScopes: true,
    persistCapturedTree: identities => write(() => {
      if (authorize()) return false;
      capture = registry.captureStructuredTerminationSurvivors(key, process, identities, source);
      return capture !== null;
    }),
    withdrawCapturedTree: () => write(() => {
      if (capture) registry.withdrawStructuredTerminationSurvivors(key, process, capture, source);
    }),
    retireRegistryEntry: (target, expected, confirmed, expectedCustody, confirmedScope) => write(() => {
      const claimOwner = entry()?.claimOwner;
      if (claimOwner === undefined || authorize() || !expectedCustody) return false;
      return registry.terminateStructuredHost(target, expected, confirmed,
        { ...expectedCustody, claimOwner }, confirmedScope);
    }),
  });
  if (!outcome.ok) {
    if (terminal && !stopping) return false;
    throw new Error(outcome.error);
  }
  await releaseStructuredDeliveryHost(key, host);
  return true;
}

async function recoverCandidate(
  request: StructuredRecoveryRequest,
  dependencies: StructuredRecoveryDependencies,
  registry: AgentRegistry,
  candidate: RecoveryCandidate,
): Promise<StructuredRecoveryResult | null> {
  const ownership = dependencies.ownership;
  const assertOwnership = async (): Promise<void> => {
    const retired = runtimeSwitchRetirementReason(candidate.conversationId, registry);
    if (retired) throw new Error(retired);
    if (ownership && !await ownership.owns()) throw new StructuredRecoverySupersededError();
    assertPipelineTurnAllowed(candidate.conversationId, registry);
  };
  const owner = (dependencies.processIdentity ?? (() => captureProcessIdentity(process.pid)))();
  return registry.withOperationLock(candidate.key, owner, async () => {
    await assertOwnership();
    /* Again under the lock: a startup pass may have held the row meanwhile. */
    assertRestartCutEvidenceDecided(candidate.key);
    const park = dependencies.park ?? defaultParkResolver;
    let current = candidateFor(registry, request, Boolean(ownership), park);
    if (!current) return null;
    const client = dependencies.client === undefined ? runtimeHostClient() : dependencies.client;
    if (request.stalledClaudeRequest && current.hostLive && !current.ownerOrphaned) {
      if (current.park) return liveHostResult(current);
      if (!client) throw new Error("structured recovery runtime host is unavailable");
      const stopped = await stopStalledClaudeHost(request, registry, current, dependencies.now ?? Date.now);
      await assertOwnership();
      current = candidateFor(registry, request, Boolean(ownership), park);
      if (!current || current.key.sessionId !== candidate.key.sessionId || current.path !== candidate.path) {
        throw new StructuredRecoverySupersededError();
      }
      if (!stopped && current.hostLive && !current.ownerOrphaned) return liveHostResult(current);
      if (!stopped || current.hostProcessLive) throw new Error("stalled Claude host termination is unconfirmed");
    }
    if (request.reconnectLiveHost && !ownership && client && current.engine === "codex") {
      const entry = registry.structuredRecoveryFacts(current.key, { conversationId: current.conversationId })
        .entries[sessionKeyId(current.key)];
      const native = entry?.structuredHost;
      const socketOwner = native?.process ? { endpoint: native.endpoint, process: native.process,
        signalDomain: native.signalDomain, signalBoundary: native.signalBoundary } : null;
      if (entry?.pendingAction === null && socketOwner && verifiedCodexSocketOwner(socketOwner)) {
        const { publishStructuredDeliveryHost, structuredDeliveryHostForConversation, structuredDeliveryRegistration } = await import("./structuredDeliveryController");
        if (!structuredDeliveryHostForConversation(current.conversationId)) {
          const account = (dependencies.resolveAccount ?? resolveContinuityAccount)(current.engine, current.accountId, current.project);
          const recipientSelection = (snapshot = registry.startupHostSnapshot(current!.key)) => {
            const conversationIds = conversationIdsResolvingTo(snapshot,current!.conversationId);
            const entry = snapshot.entries[sessionKeyId(current!.key)];
            const generation = registry.conversation(current!.conversationId)?.generations.at(-1);
            return { ids: [...new Set(conversationIds.flatMap(id => (snapshot.memberships[id] ?? [])
              .filter(item => item.kind === "pipeline").map(item => item.containerId)))], conversationIds,
              agentPaths: [...new Set([entry?.artifactPath, generation?.path].filter((value): value is string => !!value))],
              sessionIds: [current!.key.sessionId] };
          };
          const recipient = recipientSelection();
          const recipientIdentity = JSON.stringify(recipient);
          const recipientVersion = recipientPipelineEvidenceRevision(statePath("state.sqlite"), recipient);
          const authorize = () => {
            if (!recipientVersion) throw new StructuredRecoveryHeldForUpdateError("recipient pipeline ownership index is unavailable for native reconnect");
            if (recipientPipelineEvidenceRevision(statePath("state.sqlite"), recipient) !== recipientVersion) {
              throw new StructuredRecoveryHeldForUpdateError("recipient pipeline authority changed during native reconnect");
            }
            if (JSON.stringify(recipientSelection()) !== recipientIdentity) throw new StructuredRecoverySupersededError();
            if (registry.conversation(current!.conversationId)?.generations.at(-1)?.id !== current!.key.sessionId
              || registry.conversation(current!.conversationId)?.supersededBy) throw new StructuredRecoverySupersededError();
            assertRecoveryAdmission(request, registry);
            request.authorityGuard?.();
            request.admissionGuard?.();
            assertRestartCutEvidenceDecided(current!.key);
            assertPipelineTurnAllowed(current!.conversationId, registry);
          };
          authorize();
          let settledAttempt = false;
          const claim = await withPipelineStartupAdmission(async available => {
            if (!available) throw new StructuredRecoveryHeldForUpdateError("pipeline authority is unavailable for native reconnect");
            const owners = await loadPipelineOwnershipForStartupAsync(recipient.ids,new Set(recipient.conversationIds),recipient);
            settledAttempt = owners.some(row => row.attempts.some(attempt =>
              pipelineStartupAttemptMatches(attempt, recipient) && SETTLED_STAGE_ATTEMPT_STATES.has(attempt.state)));
            if (owners.some(row => row.survivors.some(identity => processIdentityStatus(identity) !== "dead")
              || row.attempts.some(attempt => pipelineStartupAttemptMatches(attempt,recipient) && attempt.suspended))) {
              throw new StructuredRecoveryHeldForUpdateError("recipient pipeline custody is unresolved for native reconnect");
            }
            return registry.deliveryWriteOrBusy({ label: "registry.reconnect-startup-host" }, () => {
              authorize();
              const snapshot = registry.startupHostSnapshot(current!.key);
              if (JSON.stringify(recipientSelection(snapshot)) !== recipientIdentity
                || registry.conversation(current!.conversationId)?.generations.at(-1)?.id !== current!.key.sessionId) {
                throw new StructuredRecoverySupersededError();
              }
              // An addressed send can reach a fenced socket ahead of the
              // startup sweep. Its writer must pass the same publication check.
              const listener = managedListenerHandoff(dirname(registry.filename), snapshot)
                .get(sessionKeyId(current!.key));
              if (listener && !matchesManagedListener(snapshot.entries[sessionKeyId(current!.key)]!, listener)) {
                throw new StructuredRecoveryHeldForUpdateError("managed socket could not be verified for reconnect");
              }
              return registry.claimStructuredHost(current!.key, owner, {
                allowUnhosted: true, reconnectCodex: socketOwner, managedListener: listener,
              });
            });
          }, "reconnecting requested startup host", undefined, true, { recipient });
          if (claim?.structuredHost && claim.claimOwner) {
            let host: CodexAppServerHost | undefined;
            const releaseConnection = async () => {
              await host?.detachForViewerRestart();
              await registry.deliveryWriteOrBusy({ label: "registry.release-startup-reconnect" },
                () => registry.releaseStructuredHostClaim(current!.key, claim.claimOwner!, claim.claimEpoch));
            };
            try {
              if (!registry.ownsStructuredHostClaim(current.key, claim.claimOwner, claim.claimEpoch)) {
                throw new StructuredRecoverySupersededError();
              }
              request.acceptSuccessorClaim?.(current.key);
              request.admissionGuard?.(current.key);
              authorize();
              const retainedProtocolVersion = claim.structuredHost.protocolVersion;
              // The send requesting this socket can be discarded during
              // initialization. A current seat or an earlier acknowledged
              // submission at the observed native head can still resume.
              const operationId = request.operationId;
              const managed = claim.pendingManagedListenerEpoch === claim.claimEpoch;
              const assertCurrent = () => {
                authorize();
                if (managed) assertManagedListenerWriter(registry, claim);
              };
              const canRecoverIdleQueue = managed
                ? (nativeHead?: string) => {
                    // The final native dispatch occurs after initialization.
                    // Keep the recipient's lease evidence current here too.
                    if (settledAttempt) return false;
                    assertCurrent();
                    const generation = registry.conversation(current!.conversationId)?.generations.at(-1);
                    if (!generation || generation.id !== current!.key.sessionId) return false;
                    const ids = conversationIdsResolvingTo(registry.startupHostSnapshot(claim.key), current!.conversationId);
                    if (activeOrchestratorSeats().some(seat => seat.state === "active"
                      && ids.some(id => id === seat.conversationId))) return true;
                    const open = hasOpenStartupOperation(dirname(registry.filename), ids,
                      { threadId: generation.id, accountId: generation.accountId }, operationId, nativeHead);
                    if (open.state === "unreadable") throw new RuntimeHostUnavailableError(open.error);
                    return open.value;
                  } : undefined;
              host = await CodexAppServerHost.adopt(current.key.sessionId, {
                ...(canRecoverIdleQueue && managedQueueRecovery(registry, claim, current.conversationId, client, canRecoverIdleQueue)),
                startContext: current.spec.launchProfile?.startContext,
                omitSkillsInstructions: current.spec.launchProfile?.omitSkillsInstructions === true
                  || sessionOriginFor(registry.conversation(current.conversationId) ?? {}) === "delegated",
                ...(current.spec.launchProfile?.ownerRelayHandoffOnly ? { ownerRelayHandoffOnly: true } : {}),
                cwd: current.spec.cwd, codexHome: account.home,
                mcpServers: current.spec.launchProfile?.mcpServers ?? ["viewer"],
                validateTelegramGrant: () => {
                  if (telegramWithheld(id => registry.conversation(id as ViewerConversationId), current!.conversationId)) return "withheld";
                },
                plugins: current.spec.launchProfile?.plugins ?? [],
                env: { ...withoutUnsupportedApiCredentials(account.env),
                  ...await stageGitEnvironment(registry, current.conversationId, entry.structuredHostOperationId, current.spec.cwd) }, socketOwner,
                assertCurrent,
                initialEventCursor: claim.structuredHost.eventCursor,
                readProtocolVersion: () => retainedProtocolVersion ?? "unknown",
                memoryCell: structuredHostCell(registry, "codex", sessionKeyId(current.key), current.conversationId),
              });
              await bindCodexHostPersistence(registry, current.key, host, claim.claimOwner, claim.claimEpoch);
              const owns = async () => {
                authorize();
                return registry.ownsStructuredHostClaim(current!.key, claim.claimOwner!, claim.claimEpoch)
                  && registry.conversation(current!.conversationId)?.generations.at(-1)?.id === current!.key.sessionId;
              };
              const unregister = await publishStructuredDeliveryHost({ key: current.key, host, writerEpoch: claim.claimEpoch }, owns);
              const reconnected = structuredDeliveryHostForConversation(current.conversationId) === host;
              if (!reconnected) await releaseConnection();
              else {
                if (claim.pendingManagedListenerEpoch === claim.claimEpoch) {
                  try {
                    await registry.deliveryWriteOrBusy({ label: "registry.publishManagedListener" }, () => {
                      authorize();
                      const registered = structuredDeliveryRegistration(registry, claim.key);
                      if (!registered || registered.host !== host || registered.writerEpoch !== claim.claimEpoch
                        || !matchesStructuredHostCustody(registered.custody, registry.hostEntry(claim.key))
                        || !registry.publishManagedListener(claim.key, claim.claimOwner!, claim.claimEpoch)) {
                        throw new StructuredRecoverySupersededError();
                      }
                    });
                  } catch (error) {
                    await unregister();
                    throw error;
                  }
                }
                /* The host is claimed again: an orphan alarm raised before the
                   reconnect no longer holds. */
                try {
                  const { closeOrphanedHostAlarm } = await import("./orphanedHostAlarm");
                  await closeOrphanedHostAlarm(registry, current.key);
                } catch (error) {
                  console.error("[structured recovery] orphaned host alarm closure deferred", { key: sessionKeyId(current.key), error: String(error) });
                }
              }
              dependencies.requestDeliveryDrain?.();
              return { ...liveHostResult(current), reconnected, ...(request.admissionGuard ? { admissionGuard: request.admissionGuard } : {}) };
            } catch (error) {
              try { await releaseConnection(); }
              catch { console.error("[structured recovery] native reconnect claim cleanup is pending"); }
              throw error;
            }
          }
        }
      }
    }
    /* A settled stage attempt is never rehosted (stageGitEnvironment.ts). Say
       so before a parked fence is settled, a dead claim is retired or a resume
       is reserved, so the send that asked ends now instead of waiting on a
       host that cannot come back. */
    if (!ownership && !current.hostLive) {
      await assertStageAttemptNotSettled(registry, current.conversationId, current.spec.cwd);
    }
    /* A live engine whose recorded owner process is gone, typically one
       that outlived a release handover. A Codex socket that could be reconnected was reconnected above;
       anything else is stopped through the identity-fenced orphan ladder, after
       checking for surviving seat work or an ordinary orphan's grace.
       A host whose owner may still run never reaches this. */
    if (current.ownerOrphaned && !ownership) {
      request.admissionGuard?.();
      const operationAdmittedAt = request.operationId ? registry.deliveryAdmissionAtForOperation(request.operationId) : null;
      const orphanKey = current.key;
      const now = dependencies.now ?? Date.now;
      const stop = await stopOrphanedStructuredHost(registry, orphanKey, {
        admittedAt: operationAdmittedAt ?? request.admittedAt ?? null,
        now,
        graceMs: ORPHANED_HOST_IN_FLIGHT_GRACE_MS,
        refusedHoldMs: ORPHANED_HOST_STOP_REFUSED_HOLD_MS,
        recheck: () => {
          request.admissionGuard?.();
          request.authorityGuard?.();
          assertRestartCutEvidenceDecided(orphanKey);
        },
      }, dependencies.orphanStop);
      if (stop.state === "grace") throw new StructuredOrphanGraceError(stop.detail, stop.until, stop.protectedSeat);
      if (stop.state === "refused") {
        const holding = now() < stop.until;
        /* The seat hears of it once, when the refusal is first seen, and again
           when the held send gives up, so a lost first card is replaced. */
        if (stop.firstObserved || !holding) {
          try {
            const { raiseOrphanedHostAlarm } = await import("./orphanedHostAlarm");
            await raiseOrphanedHostAlarm(registry, orphanKey, stop.detail);
          } catch (error) {
            console.error("[structured recovery] orphaned host alarm publication deferred", { key: sessionKeyId(orphanKey), error: String(error) });
          }
        }
        throw new StructuredOrphanStopRefusedError(stop.detail, stop.until, holding, stop.protectedSeat);
      }
      await assertOwnership();
      current = candidateFor(registry, request, Boolean(ownership), park);
      if (!current) return null;
    } else if (!current.ownerOrphaned) {
      /* An orphan that exited on its own, or was claimed again, leaves its
         grace and refusal records behind; a later orphan of the same row
         would replace them, but nothing else reads them. */
      await forgetOrphanedHostGrace(registry.filename, sessionKeyId(current.key));
    }
    if (current.hostProcessLive && !current.hostLive
      && await settleParkedResumeFence(registry, current.key, client, dependencies)) {
      current = candidateFor(registry, request, Boolean(ownership), park);
      if (!current) return null;
    }
    if (current.hostProcessLive && !current.hostLive) {
      throw new StructuredRecoverySynchronizingError();
    }
    /* A host wrapper can disappear before its live Viewer writer releases the
       claim. Retire that claim only through the registry's PID/start-identity
       check; a live or unverifiable host remains fenced. */
    if (!current.hostLive) {
      request.admissionGuard?.();
      if (await reconcileDeadStructuredRegistryHostOffLoop(registry, current.conversationId, current.key, () => {
        request.admissionGuard?.();
        assertRestartCutEvidenceDecided(candidate.key);
      })) {
        request.admissionGuard?.(current.key);
      }
      current = candidateFor(registry, request, Boolean(ownership), park);
      if (!current) return null;
    }
    if (current.hostLive) {
      /* A parked host is reported held, never replaced: the park belongs to the
         account, so a successor would start parked too, and terminating this
         one would throw away the very continuation the caller is trying to
         reach. An explicit ownership takeover still reseats. */
      if (!ownership) return {
        ...liveHostResult(current),
        ...(request.admissionGuard ? { admissionGuard: request.admissionGuard } : {}),
      };
      const releasedKey = current.key;
      const releasedEntry = registry.structuredRecoveryFacts(releasedKey).entries[sessionKeyId(releasedKey)];
      const releasedCustody = releasedEntry ? {
        claimEpoch: releasedEntry.claimEpoch,
        claimOwner: releasedEntry.claimOwner,
        writerClaimEpoch: releasedEntry.structuredHost?.writerClaimEpoch ?? null,
        process: releasedEntry.structuredHost?.process ?? null,
      } : null;
      await withHostStopOrigin({ path: "structured-recovery", operationId: ownership.operationId }, () => ownership.releaseHost(releasedKey));
      await assertOwnership();
      await registry.deliveryWriteOrBusy({ label: "registry.terminateStructuredHost" }, () => {
        request.authorityGuard?.();
        ownership.assertCurrent?.();
        assertPipelineTurnAllowed(candidate.conversationId, registry);
        return registry.terminateStructuredHost(releasedKey, undefined, [], releasedCustody);
      });
      await assertOwnership();
      current = candidateFor(registry, request, true, park);
      if (!current) return null;
    }
    if (!client) throw new Error("structured recovery runtime host is unavailable");
    /* #1279: a resume whose conversation RECORDS an account continues on it —
       the session lives in that home and nothing is being chosen. A resume of a
       conversation that records none was choosing one, silently, from engine
       routing; that half now asks the project's pool and its capacity like
       every other automatic pick, and refuses before the spawn reservation
       exists when the binding record cannot be read. */
    const account = (dependencies.resolveAccount ?? resolveContinuityAccount)(
      current.engine,
      current.accountId,
      current.project,
    );
    let admissionGuard = request.admissionGuard;
    const assertAuthority = () => {
      assertRecoveryAdmission(request, registry);
      const retired = runtimeSwitchRetirementReason(current.conversationId, registry);
      if (retired) throw new Error(retired);
      if (request.stalledClaudeRequest) {
        const conversation = registry.conversation(candidate.conversationId);
        const generation = conversation?.generations.at(-1);
        if (conversation?.id !== candidate.conversationId || conversation.supersededBy
          || generation?.id !== candidate.key.sessionId || generation.path !== candidate.path) {
          throw new StructuredRecoverySupersededError();
        }
      }
      request.authorityGuard?.();
    };
    const assertAccountAuthorized = async (): Promise<void> => {
      assertAuthority();
      admissionGuard?.();
      await ownership?.authorizeAccount?.(account.accountId ?? null);
      assertAuthority();
      admissionGuard?.();
    };
    let begun: SpawnBeginResult;
    try {
      await assertAccountAuthorized();
      begun = await registry.beginSpawnRequestAsync({
          engine: current.engine,
          cwd: current.spec.cwd,
          transport: "structured",
          accountId: account.accountId,
          conversationId: current.conversationId,
          parentConversationId: current.parentConversationId,
          purpose: "resume-successor",
          origin: { kind: "successor" },
          expectedArtifactPath: current.path,
          launchProfile: current.spec.launchProfile,
        }, () => {
          // Recheck authority after both authorization and writer admission.
          assertAuthority();
          admissionGuard?.();
        });
    } catch (error) {
      /* #1716: the lock throws its typed busy refusal from the acquire, before
         the reservation's transaction is admitted, so this recovery reserved
         nothing and started nothing and may be tried again. Only this call can
         say so: the same error raised later in recovery reaches the caller
         unchanged. */
      if (error instanceof AccountMutationBusyError) throw new StructuredRecoveryContendedError(error);
      throw error;
    }
    if (begun.kind !== "created") throw new Error("structured recovery reservation is unavailable");
    const launchId = begun.receipt.launchId;
    const surface = request.origin?.kind === "agent"
      ? request.origin.role === "seat-tick" ? "seat-tick" : "agent"
      : request.origin?.kind === "operator" ? "operator" : "unspecified";
    console.error(`[structured recovery] reserved ${launchId}; source=${surface}`);
    const predecessorOperation = registry.structuredRecoveryFacts(current.key).entries[sessionKeyId(current.key)]?.structuredHostOperationId;
    let claimed = false;
    let predecessorEpoch = 0;
    let successorEpoch: number | null = null;
    let ownsSuccessor = () => false;
    try {
      await assertOwnership();
    } catch (error) {
      await registry.failSpawnOffLoop(begun.receipt.launchId, "structured recovery operation was superseded");
      throw error;
    }
    try {
      await assertAccountAuthorized();
    } catch (error) {
      /* Off the loop (rule c). Refused for the lock, the launch is left to the
         stale-launch convergence (C5) and the held send to the next pass. */
      await registry.failSpawnOffLoop(begun.receipt.launchId, "structured recovery account is no longer allowed");
      throw error;
    }
    let response: Awaited<ReturnType<typeof spawnStructuredConversation>>;
    try {
      const pipelineTaskIds = registry.conversationMemberships(current.conversationId)
        .filter(membership => membership.kind === "pipeline")
        .flatMap(membership => findPipelineRecord(membership.containerId)?.taskIds ?? []);
      const recoveredAccount = {
        ...account,
        env: { ...account.env, ...cpuPriorityEnv(instanceCpuPrioritySource(pipelineTaskIds)) },
      };
      response = await (dependencies.spawn ?? spawnStructuredConversation)({
        engine: current.engine,
        receipt: begun.receipt,
        spec: current.spec,
        account: recoveredAccount,
        "prompt": "",
        registry,
        client,
        authorize: assertAccountAuthorized,
        resumeAdmission: {
          beforeClaim: () => {
            assertAuthority(); admissionGuard?.();
            predecessorEpoch = registry.structuredRecoveryFacts(current.key).entries[sessionKeyId(current.key)]?.claimEpoch ?? 0;
          },
          claimed: claim => {
            const claimOwner = claim.claimOwner;
            const claimEpoch = claim.claimEpoch;
            if (claimEpoch !== predecessorEpoch + 1 || claim.structuredHostOperationId !== predecessorOperation)
              throw new DeliveryAdmissionRefusedError("structured-recovery-superseded");
            successorEpoch = claimEpoch;
            ownsSuccessor = () => !!claimOwner && registry.ownsStructuredHostClaim(current.key, claimOwner, claimEpoch);
            // The spawn supplies the claim it just acquired, before yielding.
            // Later checks accept only this reservation, writer and current generation.
            admissionGuard = () => {
              assertAuthority();
              if (!request.authorityGuard) request.admissionGuard?.();
              const snapshot = registry.structuredRecoveryFacts(current.key, { launchId });
              const receipt = snapshot.receipts[launchId];
              const entry = snapshot.entries[sessionKeyId(current.key)];
              if (!claimOwner || !receipt || receipt.conversationId !== current.conversationId
                || registry.conversation(current.conversationId)?.generations.at(-1)?.id !== current.key.sessionId
                || receipt.accountId !== account.accountId || receipt.purpose !== "resume-successor"
                || receipt.state === "failed" || receipt.state === "conflicted"
                || entry?.claimOwner !== claimOwner || entry.claimEpoch !== claimEpoch
                || entry.structuredHost?.writerClaimEpoch !== claimEpoch
                || entry.structuredHostOperationId !== (receipt.key ? launchId : predecessorOperation)) {
                throw new DeliveryAdmissionRefusedError("structured-recovery-superseded");
              }
            };
            claimed = true;
            admissionGuard();
            request.acceptSuccessorClaim?.(current.key);
            admissionGuard();
          },
        },
      });
    } catch (error) {
      // A terminal CLI exit can throw before returning the staged response.
      // Only its settled receipt and released host prove unpublished failure;
      // unconfirmed cleanup or an unsettled receipt keeps the original retry.
      if (error instanceof DeliveryAdmissionRefusedError) throw error;
      await assertOwnership();
      // A failed spawn releases its own claim. Classify that terminal receipt
      // with current authority; its released writer cannot pass the live guard.
      if (!claimed) admissionGuard?.();
      await ownership?.authorizeAccount?.(account.accountId ?? null);
      assertAuthority();
      const snapshot = registry.structuredRecoveryFacts(current.key, { launchId: begun.receipt.launchId });
      const receipt = snapshot.receipts[begun.receipt.launchId];
      const entry = snapshot.entries[sessionKeyId(current.key)];
      if ((receipt?.state === "failed" || receipt?.state === "conflicted")
        && (successorEpoch === null || entry?.claimEpoch === successorEpoch)
        && (!entry?.structuredHostOperationId || entry.structuredHostOperationId === launchId || entry.structuredHostOperationId === predecessorOperation)
        && !entry?.host && !entry?.claimOwner && !entry?.structuredHost?.process
        && !entry?.pendingAction && !(entry?.structuredTerminationSurvivors?.length)) {
        /* The attempt settled after the check above: the same answer, by name. */
        if (error instanceof StageAttemptSettledError) throw error;
        throw new StructuredResumeUnpublishedError(receipt.error ?? (error instanceof Error ? error.message : "host resume did not publish"));
      }
      throw error;
    }
    let publishedPath = response.ok ? response.path : null;
    /* A staged resume with no path has not published its host yet. One that
       names its path has, and only its transcript is pending. */
    if (response.ok && !publishedPath && response.state === "path-pending") {
      publishedPath = await awaitResumePublication(response.launchId ?? begun.receipt.launchId, registry, client, dependencies, assertAccountAuthorized)
        ?? current.path;
    }
    if (!response.ok || !publishedPath) throw new Error("structured recovery host did not publish its transcript");
    try {
      await assertOwnership();
      await assertAccountAuthorized();
    } catch (error) {
      if (ownsSuccessor()) {
        const successorEntry = registry.structuredRecoveryFacts(current.key).entries[sessionKeyId(current.key)];
        const successorCustody = successorEntry ? {
          claimEpoch: successorEntry.claimEpoch,
          claimOwner: successorEntry.claimOwner,
          writerClaimEpoch: successorEntry.structuredHost?.writerClaimEpoch ?? null,
          process: successorEntry.structuredHost?.process ?? null,
        } : null;
        await withHostStopOrigin({ path: "structured-recovery-successor-cleanup", operationId: ownership?.operationId ?? begun.receipt.launchId }, () => ownership?.releaseHost(current.key));
        await registry.deliveryWriteOrBusy({ label: "registry.terminateStructuredHost" }, () => {
          request.authorityGuard?.();
          ownership?.assertCurrent?.();
          assertPipelineTurnAllowed(current!.conversationId, registry);
          if (ownsSuccessor()) registry.terminateStructuredHost(current!.key, undefined, [], successorCustody);
        });
      }
      throw error;
    }
    (dependencies.requestDeliveryDrain ?? requestAccountMigrationTick)();
    return {
      target: null,
      path: publishedPath,
      conversationId: current.conversationId,
      spawned: true,
      ...(admissionGuard ? { admissionGuard } : {}),
    };
  });
}

export async function recoverDeadStructuredConversation(
  request: StructuredRecoveryRequest,
  dependencies: StructuredRecoveryDependencies = {},
): Promise<StructuredRecoveryResult | null> {
  if (!(dependencies.transportAvailable ?? structuredTransportAvailable)()) return null;
  const registry = dependencies.registry ?? agentRegistry();
  if (request.operationId?.startsWith(CHECKOUT_MERGER_OPERATION_PREFIX)) {
    const { conversationId, operationId, admissionGuard, authorityGuard } = request;
    const cut = conversationId && checkoutMergerCutForOperation(registry.filename, conversationId, operationId);
    const client = dependencies.client === undefined ? runtimeHostClient() : dependencies.client;
    if (!cut || !client) return null;
    const snapshot = () => registry.livenessConversationSnapshot(cut.conversationId);
    if (checkoutMergerCustody(snapshot(), cut) !== "ended"
      || await hasRuntimeSwitchKill(client, cut.conversationId, cut.capturedAt, [], true, true)
      || checkoutMergerCustody(snapshot(), cut) !== "ended") return null;
    const authorize = () => {
      const file = snapshot();
      const current = currentCheckoutMerger(file, cut);
      if (!checkoutMergerCutForOperation(registry.filename, cut.conversationId, operationId)
        || !current || current.claimEpoch !== cut.claimEpoch + 1 && checkoutMergerCustody(file, cut) !== "ended") {
        throw new DeliveryAdmissionRefusedError("checkout merger recovery authority changed");
      }
    };
    request = { ...request,
      admissionGuard: key => { admissionGuard?.(key); authorize(); },
      authorityGuard: () => { (authorityGuard ?? admissionGuard)?.(); authorize(); },
    };
    authorize();
  }
  if (dependencies.ownership && !await dependencies.ownership.owns()) {
    throw new StructuredRecoverySupersededError();
  }
  const candidate = candidateFor(
    registry,
    request,
    Boolean(dependencies.ownership),
    dependencies.park ?? defaultParkResolver,
  );
  if (!candidate) return null;
  const retired = runtimeSwitchRetirementReason(candidate.conversationId, registry);
  if (retired) throw new Error(retired);
  let admittedRequest = request;
  if (!dependencies.ownership && request.reconnectLiveHost === undefined
    && candidate.engine === "codex" && candidate.hostProcessLive) {
    const { structuredDeliveryHostForConversation } = await import("./structuredDeliveryController");
    /* A native process may outlive its Viewer writer. Its registry claim alone
       does not prove this Viewer holds a transport that can deliver a turn.
       Reuse the socket-owner and claim fences below before reporting recovery. */
    if (!structuredDeliveryHostForConversation(candidate.conversationId)) {
      admittedRequest = { ...request, reconnectLiveHost: true };
    }
  }
  const admissionSnapshot = registry.livenessConversationSnapshot(candidate.conversationId);
  if (conversationAgentRole(admissionSnapshot, candidate.conversationId) === "curator") {
    const [{ curatorRecoveryGuard }, { defaultSeatTickAdmissionSources }] = await Promise.all([
      import("@/lib/memory/curation/admission"), import("@/lib/monitor/seatTickAdmissionSources"),
    ]);
    const curatorGuard = await curatorRecoveryGuard(candidate.conversationId, {
      ...defaultSeatTickAdmissionSources(), registry: () => registry,
    });
    const admissionGuard: DeliveryAdmissionGuard = key => {
      request.admissionGuard?.(key);
      curatorGuard();
    };
    admittedRequest = { ...admittedRequest, admissionGuard, authorityGuard: () => {
      (request.authorityGuard ?? request.admissionGuard)?.();
      curatorGuard();
    } };
    admissionGuard();
  }
  assertRestartCutEvidenceDecided(candidate.key);
  const recoveryKey = dependencies.ownership
    ? `${registry.filename}:${candidate.conversationId}:${dependencies.ownership.operationId}:${dependencies.ownership.revision}`
    : `${registry.filename}:${candidate.conversationId}:${request.operationId ?? "operator"}`;
  const pending = recoveries.get(recoveryKey);
  if (pending) {
    admittedRequest.admissionGuard?.();
    if (!admittedRequest.admissionGuard && !admittedRequest.authorityGuard) return pending;
    return pending.then((result: StructuredRecoveryResult | null) => result && {
      ...result,
      admissionGuard: () => {
        result.admissionGuard?.();
        (admittedRequest.authorityGuard ?? admittedRequest.admissionGuard)?.();
      },
    });
  }
  if (candidate.hostLive && !candidate.ownerOrphaned && !dependencies.ownership
    && !admittedRequest.reconnectLiveHost && !admittedRequest.stalledClaudeRequest) return { ...liveHostResult(candidate), ...(admittedRequest.admissionGuard ? { admissionGuard: admittedRequest.admissionGuard } : {}) };
  const recovery = recoverCandidate(admittedRequest, dependencies, registry, candidate);
  recoveries.set(recoveryKey, recovery);
  try {
    const result = await recovery;
    /* Not awaited: the letters that asked for this resume do not wait for it. */
    if (result?.spawned) void (dependencies.deliverCutNotice ?? deliverOrphanedSeatCut)(registry,
      dependencies.client === undefined ? runtimeHostClient() : dependencies.client, candidate.key).catch(error =>
      console.error("[structured recovery] the notice of cut background work stays owed", { key: sessionKeyId(candidate.key), error: String(error) }));
    return result;
  } finally {
    if (recoveries.get(recoveryKey) === recovery) recoveries.delete(recoveryKey);
  }
}
