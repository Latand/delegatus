import { checkpointControlFacts, hostControlFactsFromHealth } from "@/lib/agentState/control";
import { integrationAuthorityRefusal } from "@/lib/pipelines/integrationAuthority";
import { redactBounded } from "@/lib/monitor/redact";
import { INTEGRATION_STAGES } from "@/lib/pipelines/integration";
import { isRepositoryResolver, holdsRepositoryResolverCapacity } from "@/lib/forge/autoRefresh";
import type { MessageOrigin } from "./messageOrigin";
import { yieldToRuntime } from "@/lib/cooperative";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { accountManager } from "@/lib/accounts/manager";
import { withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { accountCreditGuardBlock } from "@/lib/accounts/creditPolicy";
import { turboCreditExemptFor } from "@/lib/accounts/turboCreditExemption";
import { requestAccountMigrationTick } from "@/lib/accounts/migration/controllerSignal";
import type { AgentRegistry, RegistryConversation } from "@/lib/agent/registry";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { findPipelineRecord, loadPipelinesForRetirement, pipelineIntegrationResolverCandidates, pipelineRequiresNewerReader, PIPELINES_SCHEMA_VERSION } from "@/lib/pipelines/store";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { openRuntimeSwitch } from "@/lib/pipelines/runtimeSwitch";
import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { StructuredSendRefusedError, StructuredDispatchDeferredError, type EngineHost } from "./engineHost";
import { delegatusMessageOrigin } from "./agentMessageAuthor";
import type { StructuredMessageRequest, StructuredMessageResult } from "./structuredMessageDelivery";
import { interruptionObligationDirectory, accountGuardObligationRevision, accountGuardObligationStore, submittedContinuationOutcome, STAGE_CUT_RESOLUTION, REVIEWER_CUT_RESOLUTION } from "./interruptionObligations";

function pipelineOwner(conversationId: string, registry?: AgentRegistry) {
  const conversation = registry?.conversation(conversationId as ViewerConversationId);
  const pipelines = conversation ? registry!.conversationMemberships(conversation.id)
    .filter(membership => membership.kind === "pipeline").flatMap(membership => {
      const pipeline = findPipelineRecord(membership.containerId);
      return pipeline ? [pipeline] : [];
    }) : loadPipelinesForRetirement();
  for (const pipeline of pipelines) {
    for (const run of pipeline.runs) {
      for (const attempt of run.attempts) {
        if (attempt.conversationId === conversationId || attempt.conversationId && conversation
          && registry!.canonicalConversationId(attempt.conversationId as ViewerConversationId) === conversation.id) return { pipeline, attempt,
          stage: pipeline.stages.find(stage => stage.id === run.stageId) };
      }
    }
  }
  return null;
}

/** A rollback reader retains queued work whose pipeline semantics it cannot
 * execute. Read the raw keyed owner because ordinary projections quarantine it. */
export function pipelineRequiresReaderUpgrade(conversationId: string, registry: AgentRegistry): boolean {
  if (PIPELINES_SCHEMA_VERSION >= 6) return false;
  try {
    return registry.conversationMemberships(conversationId as ViewerConversationId).some(member => {
      if (member.kind !== "pipeline") return false;
      if (pipelineRequiresNewerReader(member.containerId)) return true;
      return ["integration-resolve", "integration-review", "integration-fix"].includes(member.stageId ?? "")
        && !findPipelineRecord(member.containerId);
    });
  } catch {
    throw new StructuredDispatchDeferredError("pipeline format authority is temporarily unreadable");
  }
}

/** Metadata already retained by the held delivery or native queue version. */
export interface PipelineDispatchContext {
  operationId: string;
  clientMessageId?: string;
  /** Native edits retain the add operation that owns the held delivery. */
  deliveryOperationId?: string;
  origin?: MessageOrigin;
  now?: number;
}

function authorityReadDeferred(scope: "queue" | "execution", cause: unknown): StructuredDispatchDeferredError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new StructuredDispatchDeferredError(redactBounded(
    `pipeline ${scope} authority is temporarily unreadable: ${detail}`, 240,
  ), { cause });
}

/** Keep revocable integration input in our journal, outside the provider's
 * automatic queue. Membership and candidate-owner reads are keyed. */
export function pipelineRequiresDispatchGuard(conversationId: string, registry: AgentRegistry): boolean {
  try {
    return registry.conversationMemberships(conversationId as ViewerConversationId).some(m => {
      if (m.kind !== "pipeline" || !INTEGRATION_STAGES.includes(m.stageId as typeof INTEGRATION_STAGES[number])) return false;
      const pipeline = findPipelineRecord(m.containerId);
      // A missing owner remains fenced. An ordinary pipeline may legitimately
      // use this stage name without ever having an integration reservation.
      return !pipeline || !!pipeline.merge?.integration || !!pipeline.merge?.refresh;
    });
  } catch (error) {
    throw authorityReadDeferred("queue", error);
  }
}

/** A stopped attempt retains its checkout until its controller replaces it.
 * At actual dispatch, resolve current integration authority from durable state;
 * a request-local admission closure cannot authorize a delayed journal entry. */
export function assertPipelineTurnAllowed(conversationId: string, registry?: AgentRegistry, dispatch?: PipelineDispatchContext): void {
  if (registry && pipelineRequiresReaderUpgrade(conversationId, registry)) {
    throw new StructuredDispatchDeferredError("pipeline requires a newer reader; queued input is retained");
  }
  try { assertCurrentPipelineTurn(conversationId, registry, dispatch); }
  catch (error) {
    if (error instanceof StructuredSendRefusedError || error instanceof StructuredDispatchDeferredError) throw error;
    throw authorityReadDeferred("execution", error);
  }
}

function assertCurrentPipelineTurn(conversationId: string, registry?: AgentRegistry, dispatch?: PipelineDispatchContext): void {
  const owner = pipelineOwner(conversationId, registry);
  if (owner?.pipeline.state === "paused" || owner?.attempt.suspension) {
    throw new StructuredSendRefusedError("pipeline attempt is suspended; its controller owns recovery");
  }
  // Host recovery alone starts no turn. The queued input is checked below when
  // its operation actually reaches the host, including after a process restart.
  if (!dispatch) return;
  const member = !owner && registry && pipelineRequiresDispatchGuard(conversationId, registry);
  if (!owner && !member) return;
  if (owner && (!owner.stage || !INTEGRATION_STAGES.includes(owner.stage.id as typeof INTEGRATION_STAGES[number]))) return;
  const deliveryOperationId = dispatch.deliveryOperationId ?? dispatch.operationId;
  const delivery = registry
    ? Object.values(registry.deliverySnapshotForOperation(deliveryOperationId).heldDeliveries)
      .find(row => row.command.operationId === deliveryOperationId) : undefined;
  // Native clientUserMessageId names the operation, whereas the held record
  // retains the pipeline's original provider-cut idempotency key.
  const key = delivery?.clientMessageId ?? dispatch.clientMessageId ?? dispatch.operationId;
  const origin = dispatch.origin ?? delivery?.command.origin;
  if (!owner) {
    if (member && origin?.kind !== "operator") throw new StructuredSendRefusedError("integration delivery has no current pipeline owner");
    return;
  }
  const { pipeline, attempt, stage } = owner;
  if (!stage || !INTEGRATION_STAGES.includes(stage.id as typeof INTEGRATION_STAGES[number])) return;
  if (!pipeline.merge?.integration) {
    if (!pipeline.merge?.refresh) return;
    if (origin?.kind !== "operator") throw new StructuredSendRefusedError("integration delivery authority is unavailable");
    return;
  }
  // Explicit human discussion of a terminal outcome remains available. An old
  // automatic continuation cannot regain execution authority through that path.
  if (origin?.kind === "operator" && pipeline.state !== "running") return;
  const current = pipeline.runs.find(run => run.stageId === stage.id)?.attempts.filter(a => !a.historical).at(-1);
  const startsAttempt = key.startsWith("stage-provider-") || key.startsWith("stage-restore-")
    || dispatch.operationId.startsWith("spawn_message_");
  // Publication/summary repairs can address the accepted producer while the
  // current cursor publishes a later review. They retain the live grant; a
  // provider continuation or first prompt must own the unfinished cursor too.
  if (pipeline.state !== "running" || pipeline.closedAt || pipeline.hiddenAt
    || !current || current.n !== attempt.n || current.launchId !== attempt.launchId || attempt.historical
    || startsAttempt && (pipeline.cursor?.stageId !== stage.id || attempt.report || attempt.verdict)
    || !pipeline.delivery?.active
    || pipeline.delivery.disposition !== "owner" || pipeline.delivery.ownerId !== pipeline.id
    || attempt.providerWait?.retryCancelled) {
    throw new StructuredSendRefusedError("integration delivery no longer owns its outcome or attempt");
  }
  if (key.startsWith("stage-provider-") && key !== `stage-provider-${pipeline.id}-${stage.id}-${attempt.n}-${attempt.providerWait?.turnTs}`
    || key.startsWith("stage-restore-") && key !== attempt.restartRecovery?.clientMessageId) {
    throw new StructuredSendRefusedError("integration continuation belongs to an earlier interrupted turn");
  }
  const refusal = integrationAuthorityRefusal(pipeline, dispatch.now ?? Date.now());
  if (refusal) throw new StructuredSendRefusedError(refusal);
  if (isRepositoryResolver(pipeline) && pipelineIntegrationResolverCandidates(pipeline.delivery.target.repository)
    .some(peer => peer.id !== pipeline.id && holdsRepositoryResolverCapacity(peer, false))) {
    throw new StructuredDispatchDeferredError("waiting for repository resolver capacity");
  }
}

interface GuardPassState {
  registryRevision: number;
  obligationRevision: number;
  hosts: unknown;
  fallbackAt: number;
  cursor: string;
  store: ReturnType<typeof accountGuardObligationStore>;
  running?: Promise<void>;
}
const shared = process as typeof process & { __llvAccountGuardPasses?: WeakMap<AgentRegistry, GuardPassState> };
const passes = shared.__llvAccountGuardPasses ??= new WeakMap<AgentRegistry, GuardPassState>();
export const ACCOUNT_GUARD_FALLBACK_MS = 30_000;

function recoveryCustody(conversation: RegistryConversation): string {
  const generation = conversation.generations.at(-1);
  const migration = conversation.migration;
  const reconfigure = conversation.reconfigure;
  return JSON.stringify([conversation.id, generation?.id, generation?.path, generation?.accountId,
    migration && [migration.operationId, migration.intentId, migration.revision, migration.phase, migration.targetId,
      migration.sourceGenerationId, migration.creditGuard],
    reconfigure && [reconfigure.operationId, reconfigure.revision, reconfigure.status]]);
}

/** Stop every locally owned credited turn at the cutoff. The durable cut is
 * written before releasing its host. Ordinary stages retain their controller's
 * retry policy; other conversations keep one continuation behind the existing
 * conversation-scoped migration and delivery receipts. */
async function runAccountCreditGuard(registry: AgentRegistry,
  hosts: readonly { key: SessionKey; host: EngineHost }[],
  stop: (key: SessionKey, host: EngineHost) => Promise<boolean>,
  operatorStopped: (conversationId: string, since: string) => Promise<boolean>,
  resumeCurrent: (request: StructuredMessageRequest) => Promise<StructuredMessageResult | null>): Promise<void> {
  const state = passes.get(registry)!;
  const store = state.store;
  const blockedAccounts = new Set(registry.quotaObservations("codex")
    .filter(row => accountCreditGuardBlock("codex", row.accountId, row.limits)).map(row => row.accountId));
  const stops = await Promise.allSettled([...hosts.map(async item => {
    if (item.key.engine !== "codex" || blockedAccounts.size === 0) return;
    const entry = registry.hostEntry(item.key);
    if (!entry?.artifactPath) return;
    const conversation = registry.conversationForPath(entry.artifactPath);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation || generation.id !== item.key.sessionId) return;
    if (!generation.accountId || !blockedAccounts.has(generation.accountId)) return;
    /* Turbo's paid-credit approval covers this project's conversations on the named accounts only. */
    if (turboCreditExemptFor(conversationProjectKey(conversation.projectOwnership, generation.launchProfile), generation.accountId)) return;
    const owner = pipelineOwner(conversation.id, registry);
    if (owner && openRuntimeSwitch(owner.attempt)) return;
    const reviewer = registry.conversationMemberships(conversation.id).some(membership => membership.kind === "flow" && membership.role === "reviewer");
    const seat = activeOrchestratorSeats().find(item => item.conversationId?.startsWith("conversation_")
      && registry.canonicalConversationId(item.conversationId as ViewerConversationId) === conversation.id);
    const health = await item.host.health().catch(() => null);
    const stillBlocked = () => accountCreditGuardBlock("codex", generation.accountId, registry.quotaObservations("codex").find(row => row.accountId === generation.accountId)?.limits);
    if (!stillBlocked()) return;
    const facts = item.host.agentControlState?.() ?? (health && hostControlFactsFromHealth(health));
    const turnRef = facts ? facts.turnId : checkpointControlFacts(entry.structuredHost).turnId;
    if (!turnRef && (facts ? facts.status !== "active" && facts.status !== "attention" : entry.status !== "live")) return;
    const { obligation: currentCut } = await store.record({ conversationId: conversation.id, engine: "codex", hostKey: sessionKeyId(item.key), path: generation.path,
      owner: health?.pid ? { pid: health.pid, startIdentity: health.processStartIdentity } : entry.structuredHost?.process ?? null,
      claimEpoch: entry.claimEpoch, turnRef, boundary: "paid-credit-guard", reason: "account-guard",
      checkpoint: { lastEventKind: null, lastEventAt: Date.now() }, seat: seat ? { project: seat.project, seatEpoch: seat.seatEpoch } : null,
      ...(owner?.stage?.kind === "run" ? { answeredBy: STAGE_CUT_RESOLUTION } : reviewer ? { answeredBy: REVIEWER_CUT_RESOLUTION } : {}) });
    // A native directory cursor can move while older pointers are removed.
    // Verify an empty cleanup pass before stopping; each read still admits
    // at most 64 records, and each discharge keeps its ordinary durable row.
    for (;;) {
      let discharged = false;
      for await (const page of store.conversationPages(conversation.id)) for (const older of page) {
        if (older.id !== currentCut.id && older.reason === "account-guard" && older.state === "owed" && older.conversationId === conversation.id) {
          await store.update(older.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "a newer active turn owns recovery" });
          discharged = true;
          await yieldToRuntime();
        }
      }
      if (!discharged) break;
    }
    if (!stillBlocked()) return;
    if (!await stop(item.key, item.host)) throw new Error("paid-credit guard could not confirm host termination");
  })]);
  const failures = stops.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), "paid-credit guard termination remains pending");
  const { obligations: page, nextCursor, acknowledge } = await store.scanPage();
  for (const obligation of page) {
    if (obligation.reason !== "account-guard") continue;
    if (obligation.state === "submitted") {
      const outcome = submittedContinuationOutcome(obligation, registry.readOnlySnapshot(), id => registry.canonicalConversationId(id));
      if (outcome) {
        await store.update(obligation.id, { state: outcome.state, resolvedAt: outcome.at ?? new Date().toISOString(), resolution: outcome.resolution });
        continue;
      }
    }
    if (obligation.state !== "owed" && obligation.state !== "submitted") continue;
    const conversation = registry.conversation(obligation.conversationId);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation || conversation.supersededBy) continue;
    if (obligation.seat && !activeOrchestratorSeats().some(seat => seat.project === obligation.seat!.project
      && seat.seatEpoch === obligation.seat!.seatEpoch && seat.conversationId?.startsWith("conversation_")
      && registry.canonicalConversationId(seat.conversationId as ViewerConversationId) === conversation.id)) {
      await store.update(obligation.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "the orchestrator seat was rotated" });
      continue;
    }
    const moved = sessionKeyId({ engine: conversation.engine, sessionId: generation.id }) !== obligation.hostKey;
    const sourceIndex = conversation.generations.findIndex(item => sessionKeyId({ engine: conversation.engine, sessionId: item.id }) === obligation.hostKey);
    const migrationSourceIndex = conversation.generations.findIndex(item => item.id === conversation.migration?.sourceGenerationId);
    // Each guard reseat starts at the latest generation. The cut and its
    // continuation identity still belong to the original interrupted turn.
    const guardReseatIntent = conversation.creditGuardReseat
      ? registry.migrationIntent(conversation.creditGuardReseat.intentId)
      : undefined;
    const retainedGuardLineage = guardReseatIntent?.scope === "conversation"
      && guardReseatIntent.state === "stopped"
      && guardReseatIntent.requestIds.includes(`reseat:${conversation.id}:${generation.id}`);
    const migrationOwner = conversation.migration ? registry.migrationIntent(conversation.migration.intentId) : null;
    const unrelatedMigrationOwnsRecovery = Boolean(migrationOwner?.state === "draining"
      && conversation.migration?.intentId !== conversation.creditGuardReseat?.intentId);
    // An engine-wide drain may already have enrolled this conversation even
    // after a stopped guard reseat cleared its own migration. Keep the cut owed
    // until that independent owner settles; otherwise its held-delivery fence
    // can outlive the delivery when the drain is stopped.
    if (unrelatedMigrationOwnsRecovery) continue;
    if (moved && !retainedGuardLineage
      && (!conversation.migration?.creditGuard || sourceIndex < 0 || migrationSourceIndex < sourceIndex)) {
      await store.update(obligation.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "another runtime selection moved the conversation" });
      continue;
    }
    const owner = pipelineOwner(conversation.id, registry);
    const eligible = () => {
      if (pipelineRequiresReaderUpgrade(conversation.id, registry)) return false;
      const current = pipelineOwner(conversation.id, registry);
      return !current || current.pipeline.state === "running" && !current.pipeline.closedAt
        && !current.attempt.suspension && !openRuntimeSwitch(current.attempt);
    };
    if (!eligible() || conversation.reconfigure?.status === "applying") continue;
    const custody = recoveryCustody(conversation);
    if (await operatorStopped(conversation.id, obligation.recordedAt)) {
      await store.update(obligation.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "operator stopped the conversation after the guard" });
      continue;
    }
    // The stop may have failed after writing its cut. Never create a successor
    // while the source still has a registered or recorded resident host.
    const entry = registry.hostEntry(obligation.hostKey);
    if (entry && entry.status !== "dead" && entry.status !== "unhosted") continue;
    const project = owner?.pipeline.project ?? conversationProjectKey(conversation.projectOwnership, generation.launchProfile);
    const resolve = accountManager.resolveProjectSpawn.bind(accountManager);
    const sourceCanResume = !conversation.migration || ["committed", "rolled-back"].includes(conversation.migration.phase);
    const recoveredSource = !moved && sourceCanResume && generation.accountId && !blockedAccounts.has(generation.accountId)
      ? resolve("codex", { project, model: generation.launchProfile.model, requireCapacity: true, requestedId: generation.accountId }) : null;
    let selection = recoveredSource?.kind === "available" ? recoveredSource
      : resolve("codex", { project, model: generation.launchProfile.model, requireCapacity: true,
        ...(moved ? { requestedId: generation.accountId } : { unavailableIds: generation.accountId ? [generation.accountId] : [] }) });
    if (moved && selection.kind !== "available") {
      selection = resolve("codex", { project, model: generation.launchProfile.model, requireCapacity: true,
        unavailableIds: generation.accountId ? [generation.accountId] : [] });
    }
    if (selection.kind !== "available" || !selection.account.accountId) continue;
    const target = selection.account.accountId;
    const assertSeatEpoch = () => {
      if (obligation.seat && !activeOrchestratorSeats().some(seat => seat.project === obligation.seat!.project
        && seat.seatEpoch === obligation.seat!.seatEpoch && seat.conversationId?.startsWith("conversation_")
        && registry.canonicalConversationId(seat.conversationId as ViewerConversationId) === conversation.id)) {
        throw new Error("paid-credit recovery lost orchestrator seat custody");
      }
    };
    const authorizeTarget = () => {
      if (!eligible()) throw new Error("paid-credit recovery lost pipeline custody");
      const latest = registry.conversation(conversation.id);
      if (!latest || latest.supersededBy || latest.reconfigure?.status === "applying"
        || recoveryCustody(latest) !== custody) {
        throw new Error("paid-credit recovery lost conversation custody");
      }
      const latestProfile = latest?.generations.at(-1)?.launchProfile;
      const latestProject = pipelineOwner(conversation.id, registry)?.pipeline.project
        ?? conversationProjectKey(latest?.projectOwnership, latestProfile);
      const selected = resolve("codex", { project: latestProject, model: latestProfile?.model, requestedId: target, requireCapacity: true });
      if (selected.kind !== "available" || selected.account.accountId !== target) throw new Error("paid-credit recovery target is no longer admissible");
      // Resolve the target before the final seat check. Seat changes share the
      // account mutation lock held around the eventual registry write.
      assertSeatEpoch();
    };
    authorizeTarget();
    if (target !== generation.accountId) {
      const reseated = await withAccountMutationLockAsync(() =>
        registry.deliveryWriteOrBusy({ label: "account-credit-guard.reseat", operationId: obligation.id }, () => {
          authorizeTarget();
          return registry.requestConversationReseat(conversation.id, target, undefined, undefined, true, obligation.id);
        }), { caller: "account-credit-guard.reseat" });
      // A stopped attempt on unchanged dead evidence leaves this obligation
      // owed. Its durable receipt survives hygiene and the next process.
      if (reseated.migration && !["committed", "rolled-back"].includes(reseated.migration.phase)) requestAccountMigrationTick();
      continue;
    }
    if (obligation.state === "submitted") continue;
    const current = registry.conversation(conversation.id);
    if (current?.generations.at(-1)?.accountId !== target
      || moved && current.migration?.phase !== "committed" && !retainedGuardLineage) continue;
    authorizeTarget();
    const deliveries = registry.conversationDeliverySnapshot({ conversationId: conversation.id });
    const newerDelivery = Object.values(deliveries.heldDeliveries).some(delivery => delivery.clientMessageId !== obligation.id
      && delivery.state !== "failed" && Date.parse(delivery.createdAt) > Date.parse(obligation.recordedAt));
    if (newerDelivery) {
      await store.update(obligation.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "a newer message continues the conversation" });
      requestAccountMigrationTick();
      continue;
    }
    const text = "The paid-credit guard stopped your previous turn. Continue the same work from the preserved transcript and checkout; verify interrupted operations before repeating them.";
    const origin = delegatusMessageOrigin("runtime-host", project, generation.launchProfile.cwd);
    if (!moved) {
      const result = await resumeCurrent({ conversationId: conversation.id, path: generation.path,
        clientMessageId: obligation.id, operationId: obligation.id, text, origin, recoveryAuthorityGuard: authorizeTarget });
      if (result?.ok) await store.update(obligation.id, { state: result.outcome === "delivered" ? "delivered" : "submitted",
        operationId: result.operationId, attempts: obligation.attempts + 1,
        ...(result.outcome === "delivered" ? { resolvedAt: new Date().toISOString(), resolution: "delivered" } : {}) });
      else throw new Error(result?.error ?? "credit-guard continuation could not be admitted");
      continue;
    }
    const held = await registry.deliveryWriteOrBusy({ label: "account-credit-guard.continue", operationId: obligation.id }, () => {
      authorizeTarget();
      return registry.holdDelivery(conversation.id,
      text,
      obligation.id, "text", [], null, { operationId: obligation.id, kind: "send", policy: "queue", turnId: null,
        origin });
    });
    await store.update(obligation.id, { state: "submitted", operationId: held.command.operationId, attempts: obligation.attempts + 1 });
    requestAccountMigrationTick();
  }
  acknowledge();
  state.cursor = nextCursor ?? "";
}

type GuardHosts = Parameters<typeof runAccountCreditGuard>[1];
export function enforceAccountCreditGuard(registry: AgentRegistry, hosts: GuardHosts | (() => GuardHosts),
  stop: Parameters<typeof runAccountCreditGuard>[2], operatorStopped: Parameters<typeof runAccountCreditGuard>[3],
  resumeCurrent: Parameters<typeof runAccountCreditGuard>[4], options: { onlyIfChanged?: boolean; now?: number } = {}): Promise<void> {
  let state = passes.get(registry);
  const directory = interruptionObligationDirectory(registry.filename);
  if (!state) {
    state = { registryRevision: -1, obligationRevision: -1, hosts: null, fallbackAt: 0, cursor: "",
      store: accountGuardObligationStore(directory) };
    passes.set(registry, state);
  }
  if (state.running) return state.running;
  const registryRevision = registry.accountCreditGuardRevision();
  const obligationRevision = accountGuardObligationRevision(directory);
  const hostToken = Array.isArray(hosts) && hosts.length === 0 ? null : hosts;
  const now = options.now ?? performance.now();
  if (options.onlyIfChanged && !state.cursor && state.registryRevision === registryRevision && state.obligationRevision === obligationRevision
    && state.hosts === hostToken && now < state.fallbackAt) return Promise.resolve();
  const current = state;
  const work = withViewerOperation("controller.account-credit-guard", () =>
    runAccountCreditGuard(registry, typeof hosts === "function" ? hosts() : hosts, stop, operatorStopped, resumeCurrent));
  current.running = work.then(() => {
    // Remember the revision that was actually inspected. Changes during any
    // await stay dirty, including a cut or receipt this pass wrote itself.
    current.registryRevision = registryRevision;
    current.obligationRevision = obligationRevision;
    current.hosts = hostToken;
    current.fallbackAt = now + ACCOUNT_GUARD_FALLBACK_MS;
  }).catch(error => {
    // Even a fallback pass can fail at an unchanged revision. Keep it dirty
    // until its retained page has been reconciled and acknowledged.
    current.cursor = "pending";
    throw error;
  }).finally(() => { current.running = undefined; });
  return current.running;
}
