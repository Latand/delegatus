import { AsyncLocalStorage } from "node:async_hooks";

import { withHostStopOrigin } from "./hostExit";
import type { EngineHost } from "./engineHost";
import { requestDeliveryRecoveryTick } from "@/lib/runtime/deliveryRecoverySignal";
import { selectHeadlessAccount } from "@/lib/accounts/headlessSelection";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { turboCreditExemptFor } from "@/lib/accounts/turboCreditExemption";
import { accountManager } from "@/lib/accounts/manager";
import { advanceConversationMigration } from "@/lib/accounts/migration/manualSwitch";
import { captureCodexSourceAuthority, preflightCodexSource, RegisteredSuccessorProvider, SourceOwnershipChangedError } from "@/lib/accounts/migration/provider";
import { HistorySecurityError, MissingSourceAncestorError, sanitizeProviderError } from "@/lib/accounts/migration/safeHistoryCopy";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { agentRegistry, REGISTRY_WRITER_BUSY, type AgentRegistry, type RegistryConversation } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import type { ProcessIdentity } from "@/lib/processIdentity";
import type { SessionKey } from "@/lib/agent/sessionKey";

import type { PipelineSwitchFence } from "@/lib/pipelines/runtimeSwitchFence";
import type { StructuredReconfigureEffect } from "./structuredDeliveryQueue";
import { recoverDeadStructuredConversation } from "./structuredRecovery";
import { OWNER_QUOTA_SWITCH_PREFIX } from "@/lib/externalRelay/ownerQuota";

/** `writer-busy`: the delivery record's write lock stayed held past its bound
    and the step wrote nothing; the next pass repeats it. */
export type StructuredReconfigureOutcome = "applied" | "pending" | "writer-busy";

class StructuredReconfigureSupersededError extends Error {
  constructor() {
    super("superseded");
    this.name = "StructuredReconfigureSupersededError";
  }
}

/** The operation was withdrawn before its claim, or the switch it owned was cancelled (#1705): it never applies. */
export class StructuredReconfigureCancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "StructuredReconfigureCancelledError";
  }
}

class AntigravityLiveReconfigureRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AntigravityLiveReconfigureRefusedError";
  }
}

class AntigravityLiveReconfigureRollbackError extends Error {
  readonly rollbackFailed = true;
  constructor(message: string) {
    super(message);
    this.name = "AntigravityLiveReconfigureRollbackError";
  }
}

const liveReconfigureHostStorage = new AsyncLocalStorage<EngineHost | null>();

/** Binds the currently resolved live host for an in-flight reconfigure call so
    idle Antigravity hosts can apply `session/set_config_option` in place without
    restarting the child process. */
export function withLiveReconfigureHost<T>(host: EngineHost | null, fn: () => T): T {
  return liveReconfigureHostStorage.run(host, fn);
}

const settledElsewhere = (error: unknown) => error instanceof StructuredReconfigureSupersededError || error instanceof StructuredReconfigureCancelledError;
/** A registry write the lock refused: nothing was settled, and the queue keeps
    the switch listed (docs/design/delivery-progress-and-drain.md, C3). */
const registryBusy = (error: unknown) => error instanceof Error && error.message === REGISTRY_WRITER_BUSY;
const SETTLE_WRITE_ATTEMPTS = 6;

type ReleasedHostCustody = {
  claimEpoch: number;
  claimOwner: string | null;
  process: ProcessIdentity | null;
  writerClaimEpoch: number | null;
};

function captureReleasedHostCustody(registry: AgentRegistry, key: SessionKey): ReleasedHostCustody | null {
  const entry = registry.readOnlySnapshot().entries[sessionKeyId(key)];
  if (!entry) return null;
  return {
    claimEpoch: entry.claimEpoch,
    claimOwner: entry.claimOwner,
    process: entry.structuredHost?.process ?? null,
    writerClaimEpoch: entry.structuredHost?.writerClaimEpoch ?? null,
  };
}

function sameProcess(left: ProcessIdentity | null, right: ProcessIdentity | null): boolean {
  return left === null || right === null
    ? left === right
    : left.pid === right.pid
      && left.startIdentity === right.startIdentity
      && left.bootEpoch === right.bootEpoch;
}

async function terminateReleasedHost(
  registry: AgentRegistry,
  key: SessionKey,
  conversationId: ViewerConversationId,
  custody: ReleasedHostCustody | null,
  stillOwned: (conversation: RegistryConversation | undefined) => boolean,
): Promise<void> {
  await registry.deliveryWriteOrBusy({ label: "registry.terminateStructuredHost" }, () => {
    const conversation = registry.conversation(conversationId) ?? undefined;
    if (!stillOwned(conversation) || !custody) return false;
    const entry = registry.hostEntry(key);
    if (!entry
      || entry.claimEpoch !== custody.claimEpoch
      || entry.claimOwner !== custody.claimOwner
      || (entry.structuredHost?.writerClaimEpoch ?? null) !== custody.writerClaimEpoch
      || !sameProcess(entry.structuredHost?.process ?? null, custody.process)) return false;
    return registry.terminateStructuredHost(key, custody.process ?? undefined, [], custody);
  });
}

async function releaseStructuredHost(key: SessionKey, assertCurrent?: () => void): Promise<boolean> {
  const { releaseStructuredDeliveryHost } = await import("./structuredDeliveryController");
  assertCurrent?.();
  return await releaseStructuredDeliveryHost(key);
}

async function reconfigureIdleHostInstance(
  host: EngineHost,
  key: SessionKey,
  settings: { model?: string | null; effort?: string | null },
): Promise<boolean> {
  if (typeof host.reconfigure !== "function") return false;
  let health;
  try { health = await host.health(); }
  catch { return false; }
  if (health.status !== "idle" || health.activeTurnRef !== null || health.sessionKey !== key.sessionId) return false;
  try {
    await host.reconfigure(settings);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if ((error as Error & { rollbackFailed?: unknown }).rollbackFailed === true) {
      throw new AntigravityLiveReconfigureRollbackError(message);
    }
    const rpcCode = (error as Error & { rpcCode?: unknown }).rpcCode;
    if (typeof rpcCode === "number") {
      throw new AntigravityLiveReconfigureRefusedError(message);
    }
    return false;
  }
}

async function tryLiveAntigravityReconfigure(
  key: SessionKey,
  settings: { model?: string | null; effort?: string | null },
  override?: (key: SessionKey, settings: { model?: string | null; effort?: string | null }) => Promise<boolean>,
): Promise<boolean> {
  if (override) return await override(key, settings);
  const scopedHost = liveReconfigureHostStorage.getStore();
  if (scopedHost) {
    return await reconfigureIdleHostInstance(scopedHost, key, settings);
  }
  const { reconfigureLiveStructuredDeliveryHost } = await import("./structuredDeliveryController");
  return await reconfigureLiveStructuredDeliveryHost(key, settings);
}

export interface StructuredReconfigureDependencies {
  registry?: AgentRegistry;
  validateAccount?: (engine: "claude" | "codex", accountId: string) => Promise<void>;
  resolveAccount?: typeof accountManager.resolveSpawn;
  preflightSource?: typeof preflightCodexSource;
  reconfigureLiveHost?: (key: SessionKey, settings: { model?: string | null; effort?: string | null }) => Promise<boolean>;
  releaseHost?: (key: SessionKey) => Promise<boolean>;
  recover?: typeof recoverDeadStructuredConversation;
  ownsOperation?: () => Promise<boolean>;
  /** The pipeline switch that issued this operation, or null for a conversation's own reconfigure. */
  pipelineSwitch?: (operationId: string) => PipelineSwitchFence | null | Promise<PipelineSwitchFence | null>;
  migrate?: (
    conversationId: ViewerConversationId,
    targetAccountId: string,
    registry: AgentRegistry,
    ownsOperation: () => Promise<boolean>,
    reconfigureOperationId?: string,
    authorizeTarget?: () => void | Promise<void>,
    assertCurrent?: () => void,
  ) => Promise<RegistryConversation>;
  /** Sends the queue holds behind this switch and never dispatched. Their
      claims on the predecessor go back to holds the switch carries, so the
      switch never waits for a message that waits for it. */
  carriedSends?: readonly string[];
}

async function readPipelineSwitch(operationId: string): Promise<PipelineSwitchFence | null> {
  if (!operationId.startsWith("pswitch-")) return null;
  const { pipelineSwitchFence } = await import("@/lib/pipelines/runtimeSwitchFence");
  return pipelineSwitchFence(operationId);
}

async function validateAccountAuthentication(engine: "claude" | "codex", accountId: string): Promise<void> {
  const account = await accountManager.status(engine, accountId, true);
  if (account.auth.state !== "authenticated") throw new Error(`${engine} account requires authentication`);
}

async function migrateConversation(
  conversationId: ViewerConversationId,
  targetAccountId: string,
  registry: AgentRegistry,
  ownsOperation: () => Promise<boolean>,
  reconfigureOperationId?: string,
  authorizeTarget?: () => void | Promise<void>,
  assertCurrent?: () => void,
): Promise<RegistryConversation> {
  /* The established provider keeps one Viewer conversation identity while it
     creates an account-owned resume artifact. Codex forks the rollout under
     the target sessions root; Claude resumes the same native session id under
     the target config root. Registry continuity paths keep scanner output on
     the existing card, lineage edge, and task assignments. */
  return await advanceConversationMigration(
    conversationId,
    registry,
    new RegisteredSuccessorProvider(),
    { ownsOperation, reconfigureOperationId, assertCurrent, ...(authorizeTarget ? { authorizeTarget } : {}) },
  );
}

/* A pipeline switch names its speed exactly, so a tier the profile already held never outlives the choice. */
function profilePatch(effect: StructuredReconfigureEffect, fence: PipelineSwitchFence | null) {
  return { model: effect.model, effort: effect.effort, fast: effect.fast,
    ...(fence && fence.serviceTier !== undefined ? { serviceTier: fence.serviceTier } : {}) };
}

function failureMessage(error: unknown): string {
  if (error instanceof HistorySecurityError || error instanceof MissingSourceAncestorError) return sanitizeProviderError(error).message;
  return error instanceof Error ? error.message : String(error);
}

export async function applyStructuredReconfigure(
  effect: StructuredReconfigureEffect,
  dependencies: StructuredReconfigureDependencies = {},
): Promise<StructuredReconfigureOutcome> {
  const registry = dependencies.registry ?? agentRegistry();
  const conversationId = effect.conversationId as ViewerConversationId;
  const conversation = registry.conversation(conversationId);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) throw new Error("viewer conversation is unknown");
  const engine = conversation.engine;
  const key = { engine, sessionId: generation.id } as const;
  const targetAccountId = effect.accountId ?? generation.accountId;
  const switchingAccount = Boolean(effect.accountId && effect.accountId !== generation.accountId);
  if (engine === "copilot" && switchingAccount) {
    throw new Error("a Copilot session stays in its account's COPILOT_HOME; account changes require a new conversation");
  }
  if (engine === "antigravity" && switchingAccount) {
    throw new Error("an Antigravity session uses the host's signed-in account; account changes are not supported");
  }
  const ownsOperation = dependencies.ownsOperation ?? (async () => true);
  const release = (key: SessionKey, assertCurrent?: () => void) => withHostStopOrigin({ path: "structured-reconfigure", operationId: effect.operationId }, async () => {
    assertCurrent?.();
    if (dependencies.releaseHost) return dependencies.releaseHost(key);
    const released = await releaseStructuredHost(key, assertCurrent);
    if (!released && registry.hostEntry(key)?.structuredWriterRetired) {
      const { retireMigratedStructuredHost } = await import("./structuredHostControl");
      assertCurrent?.();
      await retireMigratedStructuredHost(registry, conversationId, key, effect.operationId);
    }
    return released;
  });
  const originalCustody = captureReleasedHostCustody(registry, key);
  const recover = dependencies.recover ?? recoverDeadStructuredConversation;
  const inheritedApplyingOperation = conversation.reconfigure?.status === "applying";
  const assertSource = switchingAccount && engine === "codex"
    ? captureCodexSourceAuthority(registry, conversationId, generation)
    : () => {};

  if (!await ownsOperation()) throw new StructuredReconfigureSupersededError();
  assertSource();
  if (effect.operationId.startsWith(OWNER_QUOTA_SWITCH_PREFIX)) {
    throw new Error("Automatic account switching has retired");
  }
  const fence: PipelineSwitchFence | null = await (dependencies.pipelineSwitch ?? readPipelineSwitch)(effect.operationId);
  assertSource();
  /* Off the loop (docs/design/delivery-progress-and-drain.md, C3): it binds
     the conversation's kept deliveries. Refused, nothing changed, and the
     queue keeps the switch listed for its next pass. */
  const claimed = await registry.deliveryWrite({ label: "delivery.reconfigure", operationId: effect.operationId },
    () => { assertSource(); return registry.claimConversationReconfigure(conversationId, {
      operationId: effect.operationId,
      revision: effect.eventSeq,
      profile: profilePatch(effect, fence),
      ...(effect.previousProfile ? { previousProfile: effect.previousProfile } : {}),
      ...(effect.accountId ? { accountId: effect.accountId } : {}),
    }); });
  if (!claimed.acquired) throw new Error(REGISTRY_WRITER_BUSY);
  const claim = claimed.value;
  if (claim.kind === "withdrawn") throw new StructuredReconfigureCancelledError();
  if (claim.kind === "stale") throw new StructuredReconfigureSupersededError();
  if (claim.state.status === "cancelled") throw new StructuredReconfigureCancelledError();
  if (claim.state.status === "applied") return "applied";
  if (claim.state.status === "failed") throw new Error(claim.state.error ?? "structured reconfigure failed");
  const assertOperation = () => {
    const owner = registry.conversation(conversationId)?.reconfigure;
    if (owner?.operationId !== effect.operationId || owner.revision !== effect.eventSeq || owner.status !== "applying") {
      throw new StructuredReconfigureSupersededError();
    }
    fence?.authorize();
  };
  const assertBeforeSuccessor = () => {
    assertSource();
    assertOperation();
    if (switchingAccount && targetAccountId && (engine === "claude" || engine === "codex")) {
      const project = conversationProjectKey(conversation.projectOwnership, generation.launchProfile);
      const selected = selectHeadlessAccount([{ id: targetAccountId, authPresent: true }],
        registry.quotaObservations(engine), targetAccountId, [], Date.now(), effect.model,
        id => engine === "codex" && turboCreditExemptFor(project, id));
      if (selected.kind !== "available") throw new Error("The requested account has no available capacity");
    }
  };

  const settle = async (status: "applied" | "failed", error: unknown = null): Promise<void> => {
    if (!await ownsOperation()) throw new StructuredReconfigureSupersededError();
    /* The switch itself has already happened or failed by now, so a settle
       the lock refused is asked for again before it is given up; given up,
       nothing is settled either way and the queue keeps the switch listed. */
    let written: { acquired: true; value: ReturnType<AgentRegistry["settleConversationReconfigure"]> } | { acquired: false } = { acquired: false };
    for (let attempt = 0; attempt < SETTLE_WRITE_ATTEMPTS && !written.acquired; attempt += 1) {
      written = await registry.deliveryWrite({ label: "delivery.reconfigure", operationId: effect.operationId },
        () => registry.settleConversationReconfigure(
          conversationId,
          effect.operationId,
          effect.eventSeq,
          status,
          status === "failed" ? failureMessage(error) : null,
        ));
    }
    if (!written.acquired) throw new Error(REGISTRY_WRITER_BUSY);
    const settled = written.value;
    if (settled.kind === "stale") throw new StructuredReconfigureSupersededError();
  };

  const ownsDurableReconfigure = async (status: "applying" | "failed"): Promise<boolean> => {
    if (!await ownsOperation()) return false;
    const owner = registry.conversation(conversationId)?.reconfigure;
    return owner?.operationId === effect.operationId
      && owner.revision === effect.eventSeq
      && owner.status === status;
  };

  const recoveryOwnership = (status: "applying" | "failed") => ({
    operationId: effect.operationId,
    revision: effect.eventSeq,
    owns: () => ownsDurableReconfigure(status),
    assertCurrent: () => {
      const owner = registry.conversation(conversationId)?.reconfigure;
      if (owner?.operationId !== effect.operationId || owner.revision !== effect.eventSeq || owner.status !== status) {
        throw new StructuredReconfigureSupersededError();
      }
    },
    releaseHost: release,
    /* The project may drop an account while a host is being released: every
       recovery this operation asks for, the restorations after a failure
       included, asks the pipeline again about the account it would start on. */
    ...(fence ? { authorizeAccount: (accountId: string | null) => fence.authorize(accountId) } : {}),
  });

  /* A pipeline's project may have dropped the target account since the switch
     was admitted: asked here, before anything is released or launched. */
  if (switchingAccount || fence) {
    try {
      fence?.authorize();
      if (switchingAccount) {
        if (engine === "codex") {
          await (dependencies.preflightSource ?? preflightCodexSource)(generation, undefined, assertBeforeSuccessor);
          assertBeforeSuccessor();
        }
        await (dependencies.validateAccount ?? validateAccountAuthentication)(engine as "claude" | "codex", targetAccountId!);
        if (!await ownsOperation()) throw new StructuredReconfigureSupersededError();
        assertBeforeSuccessor();
        (dependencies.resolveAccount ?? accountManager.resolveSpawn)(engine, targetAccountId);
      }
    } catch (error) {
      if (settledElsewhere(error) || error instanceof SourceOwnershipChangedError) throw error;
      await settle("failed", error);
      if (inheritedApplyingOperation) {
        const restored = await recover({ path: generation.path, conversationId }, {
          registry,
          ownership: recoveryOwnership("failed"),
        });
        if (!restored) throw new Error("structured conversation preflight rollback recovery is unavailable");
      }
      throw error;
    }
  }

  const restoreCommittedSuccessor = async (successorId: string): Promise<void> => {
    if (!await ownsDurableReconfigure("failed")) throw new StructuredReconfigureSupersededError();
    const latest = registry.conversation(conversationId);
    const successor = latest?.generations.at(-1);
    if (!latest || latest.migration?.phase !== "committed" || successor?.id !== successorId) {
      throw new Error("committed structured successor is unavailable for profile restoration");
    }
    const successorKey = { engine: latest.engine, sessionId: successor.id } as const;
    const custody = captureReleasedHostCustody(registry, successorKey);
    await release(successorKey);
    if (!await ownsDurableReconfigure("failed")) throw new StructuredReconfigureSupersededError();
    await terminateReleasedHost(registry, successorKey, conversationId, custody, (current) =>
      current?.reconfigure?.operationId === effect.operationId
      && current.reconfigure.revision === effect.eventSeq
      && current.reconfigure.status === "failed");
    if (!await ownsDurableReconfigure("failed")) throw new StructuredReconfigureSupersededError();
    const restored = await recover({ path: successor.path, conversationId }, {
      registry,
      ownership: recoveryOwnership("failed"),
    });
    if (!restored) throw new Error("structured successor profile restoration is unavailable");
    if (!await ownsDurableReconfigure("failed")) throw new StructuredReconfigureSupersededError();
  };

  if (effect.accountId
    && effect.accountId === generation.accountId
    && conversation.migration?.phase === "committed") {
    try {
      const predecessor = conversation.generations.at(-2);
      if (predecessor) {
        const predecessorKey = { engine: conversation.engine, sessionId: predecessor.id } as const;
        const predecessorCustody = captureReleasedHostCustody(registry, predecessorKey);
        await release(predecessorKey);
        await terminateReleasedHost(registry, predecessorKey, conversationId, predecessorCustody, (current) =>
          current?.reconfigure?.operationId === effect.operationId
          && current.reconfigure.revision === effect.eventSeq
          && current.reconfigure.status === "applying");
      }
      if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
      const custody = captureReleasedHostCustody(registry, key);
      await release(key);
      if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
      await terminateReleasedHost(registry, key, conversationId, custody, (current) =>
        current?.reconfigure?.operationId === effect.operationId
        && current.reconfigure.revision === effect.eventSeq
        && current.reconfigure.status === "applying");
      if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
      const recovered = await recover({ path: generation.path, conversationId }, {
        registry,
        ownership: recoveryOwnership("applying"),
      });
      if (!recovered) throw new Error("structured successor profile application is unavailable");
      if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
      await settle("applied");
      return "applied";
    } catch (error) {
      if (settledElsewhere(error) || registryBusy(error)) throw error;
      await settle("failed", error);
      await restoreCommittedSuccessor(generation.id);
      throw error;
    }
  }

  /* The owner this executor claimed was cancelled while it ran: nothing more is requested or applied. */
  const ownerCancelled = () => {
    const owner = registry.conversation(conversationId)?.reconfigure;
    return owner?.operationId === effect.operationId && owner.revision === effect.eventSeq && owner.status === "cancelled";
  };

  if (switchingAccount) {
    try {
      /* Off the loop (C3): the reseat binds the conversation's held sends to
         the switch. Refused, nothing changed: the claim stays `applying`, the
         queue keeps the switch listed and blocking those sends, and its next
         pass repeats the claim and this write under the same operation. */
      const reseated = await registry.deliveryWrite({ label: "delivery.reseat", operationId: effect.operationId },
        () => { assertBeforeSuccessor(); return registry.requestConversationReseat(conversationId, targetAccountId!, {
          operationId: effect.operationId,
          revision: effect.eventSeq,
        }); });
      if (!reseated.acquired) throw new Error(REGISTRY_WRITER_BUSY);
    } catch (error) {
      if (registryBusy(error)) throw error;
      if (ownerCancelled()) throw new StructuredReconfigureCancelledError();
      throw error;
    }
    assertBeforeSuccessor();
    const handover = await registry.holdUndispatchedClaimsForSwitch(conversationId, dependencies.carriedSends ?? [], effect.operationId);
    assertBeforeSuccessor();
    if (!handover.acquired) return "writer-busy";
    const committedSuccessorAfterCapturedPredecessor = (): RegistryConversation["generations"][number] | null => {
      const latest = registry.conversation(conversationId);
      if (!latest) return null;
      const predecessorIndex = latest.generations.findIndex((candidate) =>
        candidate.id === generation.id && candidate.path === generation.path);
      const predecessor = latest.generations[predecessorIndex];
      const successor = latest.generations[predecessorIndex + 1];
      const current = latest.generations.at(-1);
      if (predecessorIndex < 0
        || !predecessor
        || predecessor.archivedAt === null
        || !successor
        || successor.accountId !== targetAccountId
        || !current
        || (current.id === predecessor.id && current.path === predecessor.path)) return null;
      return successor;
    };
    const cleanupCommittedPredecessorAfterSupersedence = async (): Promise<void> => {
      const successor = committedSuccessorAfterCapturedPredecessor();
      if (!successor) return;
      const custody = captureReleasedHostCustody(registry, key);
      await release(key);
      const confirmed = committedSuccessorAfterCapturedPredecessor();
      if (!confirmed || confirmed.id !== successor.id || confirmed.path !== successor.path) return;
      await terminateReleasedHost(registry, key, conversationId, custody, (current) => {
        const migrated = current?.migration?.phase === "committed"
          && current.generations.some(generation => generation.id === confirmed.id && generation.path === confirmed.path);
        return Boolean(migrated);
      });
    };
    let committedSuccessorId: string | null = null;
    try {
      const migrated: RegistryConversation = await (dependencies.migrate ?? migrateConversation)(
        conversationId,
        targetAccountId!,
        registry,
        ownsOperation,
        effect.operationId,
        fence ? () => fence.authorize() : undefined,
        assertBeforeSuccessor,
      );
      if (ownerCancelled()) throw new StructuredReconfigureCancelledError();
      const owns = await ownsOperation();
      const owner = registry.conversation(conversationId)?.reconfigure;
      if (!owns || owner?.operationId !== effect.operationId || owner.revision !== effect.eventSeq) {
        await cleanupCommittedPredecessorAfterSupersedence();
        throw new StructuredReconfigureSupersededError();
      }
      const current = migrated.generations.at(-1);
      if (migrated.migration?.phase === "failed-recoverable") {
        throw new Error(migrated.migration.error ?? "account switch failed");
      }
      if (current?.accountId !== targetAccountId || migrated.migration?.phase !== "committed") {
        return "pending";
      }
      committedSuccessorId = current.id;
      assertOperation();
      const custody = captureReleasedHostCustody(registry, key);
      await release(key, () => {
        assertOperation();
        const latest = registry.conversation(conversationId)?.generations.at(-1);
        const owner = captureReleasedHostCustody(registry, key);
        if (latest?.id !== current.id || latest.path !== current.path
          || !originalCustody || !owner || owner.claimOwner !== originalCustody.claimOwner
          || owner.claimEpoch !== originalCustody.claimEpoch || owner.writerClaimEpoch !== originalCustody.writerClaimEpoch
          || !sameProcess(owner.process, originalCustody.process)) throw new StructuredReconfigureSupersededError();
      });
      await terminateReleasedHost(registry, key, conversationId, custody, (latest) =>
        latest?.reconfigure?.operationId === effect.operationId
        && latest.reconfigure.revision === effect.eventSeq
        && latest.reconfigure.status === "applying");
      await settle("applied");
      return "applied";
    } catch (error) {
      if (settledElsewhere(error) || registryBusy(error)) throw error;
      await settle("failed", error);
      if (committedSuccessorId) await restoreCommittedSuccessor(committedSuccessorId);
      throw error;
    } finally {
      // Admission may have ticked while this executor still owned the switch.
      // Wake again after commit so its assigned messages dispatch immediately.
      if (committedSuccessorId) requestDeliveryRecoveryTick();
    }
  }

  if (engine === "antigravity") {
    try {
      if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
      const appliedLive = await tryLiveAntigravityReconfigure(
        key,
        { model: effect.model, effort: effect.effort },
        dependencies.reconfigureLiveHost,
      );
      if (appliedLive) {
        if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
        await settle("applied");
        return "applied";
      }
    } catch (error) {
      if (settledElsewhere(error) || registryBusy(error)) throw error;
      const rollbackFailed = error instanceof AntigravityLiveReconfigureRollbackError
        || (error as Error & { rollbackFailed?: unknown })?.rollbackFailed === true;
      if (rollbackFailed) {
        await settle("failed", error);
        const custody = captureReleasedHostCustody(registry, key);
        await release(key);
        await terminateReleasedHost(registry, key, conversationId, custody, (current) =>
          current?.reconfigure?.operationId === effect.operationId
          && current.reconfigure.revision === effect.eventSeq
          && current.reconfigure.status === "failed");
        await recover({ path: generation.path, conversationId }, {
          registry,
          ownership: recoveryOwnership("failed"),
        }).catch(() => null);
        throw error;
      }
      const rpcCode = (error as Error & { rpcCode?: unknown })?.rpcCode;
      if (error instanceof AntigravityLiveReconfigureRefusedError || typeof rpcCode === "number") {
        await settle("failed", error);
        throw error;
      }
      // If the host died or became unavailable mid-reconfigure, fall back to restart recovery below.
    }
  }

  try {
    if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
    const custody = captureReleasedHostCustody(registry, key);
    await release(key);
    if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
    await terminateReleasedHost(registry, key, conversationId, custody, (current) =>
      current?.reconfigure?.operationId === effect.operationId
      && current.reconfigure.revision === effect.eventSeq
      && current.reconfigure.status === "applying");
    if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
    const recovered = await recover({ path: generation.path, conversationId }, {
      registry,
      ownership: recoveryOwnership("applying"),
    });
    if (!recovered) throw new Error("structured conversation recovery is unavailable");
    if (!await ownsDurableReconfigure("applying")) throw new StructuredReconfigureSupersededError();
    await settle("applied");
    return "applied";
  } catch (error) {
    if (settledElsewhere(error) || registryBusy(error)) throw error;
    await settle("failed", error);
    await recover({ path: generation.path, conversationId }, {
      registry,
      ownership: recoveryOwnership("failed"),
    }).catch(() => null);
    throw error;
  }
}
