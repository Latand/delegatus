import { structuredClaimIdentity } from "@/lib/agent/structuredClaimIdentity";
import { activeWorker, conversationWorker } from "@/lib/state/workerIdentity";
import type { AgentRegistry, AgentRegistryEntry, RegistryConversation } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { activeWorkers, acquireWorker, releaseWorker, rememberWorkerWait, workerWait } from "@/lib/state/workerSlots";
import { processIdentityStatus } from "@/lib/processIdentity";
import { workerWaitDetail } from "@/lib/state/workerPolicy";

export class WorkerRecoveryHeld extends Error {
  constructor() { super(workerWaitDetail); }
}

async function releaseExitedHost(registry: AgentRegistry, grant: string, conversation: RegistryConversation,
  entry: AgentRegistryEntry, launchId: string | null) {
  const { probePipelineStageHostTermination, workerTerminationProbe, pipelineStageHostTerminationSourceCurrent } = await import("@/lib/pipelines/hostTermination");
  const proof = await workerTerminationProbe(grant, input =>
    probePipelineStageHostTermination({ stageId: "worker", attempt: 1, paneId: null,
      conversationId: conversation.id, launchId, agentPath: entry.artifactPath }, input, registry));
  if (proof.terminated && proof.sourceRevision) await releaseWorker(grant, "verified-exit", () => {
    const current = registry.hostEntry(entry.key);
    return !!current && current.claimEpoch === entry.claimEpoch && !current.claimOwner
      && current.structuredHostOperationId === entry.structuredHostOperationId
      && pipelineStageHostTerminationSourceCurrent(proof.sourceRevision!, registry);
  });
}

/** A migration may borrow a live source's grant. Only a separate grant
 * bound to the exact failed operation can be retired by its proof. */
export async function releaseRetiredSuccessor(registry: AgentRegistry, conversation: RegistryConversation) {
  const grant = conversation.migration?.retiredWorkerGrant;
  if (!grant) return;
  const worker = activeWorker(grant);
  if (!worker || worker.conversation !== conversation.id || worker.binding !== conversation.migration?.operationId) return;
  await releaseWorker(grant, "no-dispatch", () => {
    const current = registry.conversation(conversation.id)?.migration;
    return current?.operationId === worker.binding && current?.retiredWorkerGrant === grant
      && (current.phase === "failed-recoverable" || current.phase === "rolled-back");
  });
}

function bootNeverStarted(entry: AgentRegistryEntry | null, grant: string, dispatched: boolean) {
  if (!entry || entry.pendingAction || entry.pendingHostExits?.length || entry.structuredTerminationSurvivors?.length
    || entry.structuredHost?.process || entry.paneAgent || entry.hostExitProcess
    || entry.structuredHost?.signalDomain && !entry.structuredHost.signalDomain.retired
    || (entry.status !== "dead" && entry.status !== "unhosted")) return false;
  const claimant = entry.claimOwner && structuredClaimIdentity(entry.claimOwner);
  if (entry.claimOwner && (!claimant || processIdentityStatus(claimant) !== "dead")) return false;
  return !dispatched || entry.workerPreparation?.grant === grant && entry.workerPreparation.epoch === entry.claimEpoch;
}

/** A terminal status alone cannot retire a worker. Probe the owning generation
 * and its recorded tree, then compare the grant again under the state writer. */
export async function reconcileWorkerHosts(registry: AgentRegistry) {
  for (const worker of activeWorkers()) {
    if (!worker.conversation || !worker.binding) continue;
    const receipt = registry.spawnReceipt(worker.binding);
    if (receipt && worker.kind !== "helper") continue;
    if (receipt && (receipt.state === "failed" || receipt.state === "conflicted") && !receipt.key
      && !receipt.verifiedHost && !receipt.admissionOwner && (!receipt.hostSetupStartedAt || receipt.hostSetup?.cleanupConfirmed)) {
      await releaseWorker(worker.grant_id, "no-dispatch", () => {
        const latest = registry.spawnReceipt(receipt.launchId);
        return !!latest && latest.state === receipt.state && !latest.key && !latest.verifiedHost && !latest.admissionOwner
          && (!latest.hostSetupStartedAt || latest.hostSetup?.cleanupConfirmed === true);
      });
      continue;
    }
    const conversation = registry.conversation(worker.conversation as RegistryConversation["id"]);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation) continue;
    // Before publication the registry's latest generation is still the
    // predecessor. Never use that evidence to release its successor.
    const migration = conversation.migration;
    const successor = migration?.operationId === worker.binding;
    if (successor && migration.retiredWorkerGrant === worker.grant_id) {
      await releaseRetiredSuccessor(registry, conversation);
      continue;
    }
    if (migration?.phase === "successor-starting" || migration?.phase === "verifying"
      || successor && migration?.phase !== "committed") continue;
    const migrated = migration?.phase === "committed" && migration.providerReceipt?.nativeId === generation.id;
    const key = { engine: conversation.engine, sessionId: generation.id };
    const entry = registry.structuredRecoveryFacts(key).entries[sessionKeyId(key)];
    if (!receipt && !successor && entry?.artifactPath === generation.path
      && (worker.binding === entry.structuredHostOperationId || worker.binding === sessionKeyId(key))
      && bootNeverStarted(entry, worker.grant_id, !!worker.dispatched)) {
      await releaseWorker(worker.grant_id, worker.dispatched ? "no-dispatch" : "unstarted", () => {
        const current = registry.hostEntry(key);
        return current?.claimEpoch === entry.claimEpoch && current.artifactPath === entry.artifactPath
          && current.structuredHostOperationId === entry.structuredHostOperationId
          && bootNeverStarted(current, worker.grant_id, !!worker.dispatched);
      });
      continue;
    }
    if (worker.kind !== "helper") continue;
    if (!entry || entry.artifactPath !== generation.path || entry.pendingAction || entry.claimOwner
      || entry.pendingHostExits?.length || entry.status === "starting" || entry.status === "handoff"
      || entry.structuredHost?.process && processIdentityStatus(entry.structuredHost.process) === "alive") continue;
    if (!migrated && receipt && (!receipt.key || sessionKeyId(receipt.key) !== sessionKeyId(key))) continue;
    if (!migrated && !receipt && !successor && worker.binding !== entry.structuredHostOperationId && worker.binding !== sessionKeyId(key)) continue;
    await releaseExitedHost(registry, worker.grant_id, conversation, entry, migrated ? null : receipt?.launchId ?? null);
  }
}

async function coordinationRole(registry: AgentRegistry, conversation: RegistryConversation) {
  const [{ activeOrchestratorSeats }, { productionDeputyPrincipal }] = await Promise.all([
    import("@/lib/orchestrator/seats"), import("@/lib/orchestrator/deputies"),
  ]);
  const same = (id: string) => registry.canonicalConversationId(id as RegistryConversation["id"]) === conversation.id;
  return activeOrchestratorSeats().some(seat => seat.conversationId && same(seat.conversationId))
    || !!productionDeputyPrincipal(conversation.id);
}

/** Upgrade only. Remote execution has no local process to import at boot.
 * `importHosts` counts live hosts a refused boot skipped before new workers
 * are admitted again. */
export async function adoptCloudWorkers(assertActive: () => void, importHosts?: () => Promise<void>) {
  const { selectControllerPipelines, resumePipelineControllerUpgrade } = await import("@/lib/pipelines/store");
  const { sharedStateReadonlyDatabase, stateTransactionAsync } = await import("@/lib/state/sqliteStateStore");
  const { statePath } = await import("@/lib/configDir");
  await resumePipelineControllerUpgrade();
  assertActive();
  const file = statePath("state.sqlite");
  const upgrading = sharedStateReadonlyDatabase(file).query("SELECT 1 FROM worker_cloud_upgrade WHERE id=1").get();
  for (const lane of await selectControllerPipelines("legacy-cloud")) {
    for (const run of lane.runs) for (const attempt of run.attempts) {
      const cloud = attempt.cloud;
      if (attempt.workerGrant || !cloud || cloud.submissionAbandoned || cloud.fallback || cloud.phase === "completed" || cloud.failureConfirmed
        || !cloud.taskId && (cloud.phase !== "submitting" && !cloud.submissionUnresolved
          && !(cloud.phase === "failed" && cloud.submissionUnresolved === undefined && (cloud.accountId || attempt.accountId)))) continue;
      assertActive();
      const result = await acquireWorker({ owner: "lane:" + lane.id, project: lane.project, directory: lane.repoDir,
        generation: JSON.stringify([run.stageId, attempt.n, "cloud"]), kind: "cloud", readOnly: attempt.effectiveRole.access === "read-only",
        dispatch: true, origin: "adoption" });
      if (result.hold && result.hold.reason !== "predecessor") throw new WorkerRecoveryHeld();
    }
  }
  await importHosts?.();
  if (upgrading) await stateTransactionAsync(file, "worker.cloud-adoption", db => {
    assertActive();
    db.exec("DELETE FROM worker_cloud_upgrade WHERE id=1");
  });
}

/** For boot adoption a live process is imported even when the limit was
 * lowered. A new process must reserve before the claim and again before exec. */
export async function recoverWorker(registry: AgentRegistry, conversation: RegistryConversation | null,
  entry: AgentRegistryEntry | null, operation?: string, reconnect = false, reservation?: "reserve" | { expected: string }) {
  const generation = conversation?.generations.at(-1);
  const key = entry?.key ?? (generation && conversation ? { engine: conversation.engine, sessionId: generation.id } : null);
  if (!key) throw new WorkerRecoveryHeld();
  const id = conversation?.id ?? sessionKeyId(key);
  const prior = conversationWorker(id);
  const memberships = conversation ? registry.conversationMemberships(conversation.id) : [];
  const pipelineLinks = memberships.filter(member => member.kind === "pipeline");
  const bound = entry?.structuredHostOperationId ?? prior?.binding;
  const candidate = bound ? registry.spawnReceipt(bound) : null;
  const receipt = candidate?.key && sessionKeyId(candidate.key) === sessionKeyId(key)
    && candidate.conversationId === id ? candidate : null;
  if (!prior && conversation && !receipt?.workerProject && !conversation.launcher && !pipelineLinks.length
    && conversation.operatorOrigin && !conversation.delegationDepth
    && !registry.structuredRecoveryFacts(key, { conversationId: conversation.id }).lineageEdges[conversation.id]) return null;
  if (conversation && await coordinationRole(registry, conversation)) {
    if (typeof reservation === "object") throw new WorkerRecoveryHeld();
    return null;
  }

  const cwd = entry?.cwd ?? generation?.launchProfile.cwd;
  let project = receipt?.workerProject ?? conversationProjectKey(conversation?.projectOwnership, generation?.launchProfile, { cwd });
  let owner = "agent:" + id;
  let token = operation ?? receipt?.launchId ?? entry?.structuredHostOperationId ?? sessionKeyId(key);
  let kind: "helper" | "local" = "helper";
  let readOnly = false;
  if (pipelineLinks.length && conversation) {
    const { findPipelineRecord } = await import("@/lib/pipelines/store");
    for (const member of pipelineLinks) {
      const lane = findPipelineRecord(member.containerId);
      const attempt = lane?.runs.find(run => run.stageId === member.stageId)?.attempts.at(-1);
      if (!lane || !attempt || attempt.n !== member.round
        || attempt.conversationId !== conversation.id || attempt.historical) continue;
      // Close clears the cursor while a claimed host can still owe a
      // delivery. Keep its exact reservation through the pre-exec check.
      // The writer rechecks the grant, generation, binding and project.
      const closingReservation = lane.state === "closed" && typeof reservation === "object"
        && prior?.grant_id === reservation.expected && prior.owner === "lane:" + lane.id;
      if (lane.cursor?.stageId !== member.stageId && !closingReservation) continue;
      kind = "local";
      owner = "lane:" + lane.id;
      token = JSON.stringify([member.stageId, attempt.n, kind]);
      project = lane.project;
      readOnly = attempt.effectiveRole.access === "read-only";
      break;
    }
  }
  const live = !!entry?.structuredHost?.process && processIdentityStatus(entry.structuredHost.process) === "alive";
  const binding = operation ?? receipt?.launchId ?? entry?.structuredHostOperationId ?? sessionKeyId(key);
  // Migration replaces the native session of the same logical worker. The
  // coordinator fences the operation and revision again before each effect.
  // Never charge the source twice or let an unrelated operation borrow it.
  const migration = conversation?.migration;
  if (prior?.dispatched && prior.owner === owner && prior.kind === kind && migration && generation) {
    if (operation === migration.operationId && migration.sourceGenerationId === generation.id
      && (migration.phase === "successor-starting" || migration.phase === "verifying")
      && (typeof reservation !== "object" || reservation.expected === prior.grant_id)
      && activeWorker(prior.grant_id)) return prior.grant_id;
    if (reconnect && live && migration.phase === "committed" && migration.providerReceipt?.nativeId === key.sessionId
      && entry?.artifactPath === generation.path && activeWorker(prior.grant_id)) return prior.grant_id;
  }
  if (prior && reconnect && live && (prior.binding === binding || prior.binding === sessionKeyId(key))) return prior.grant_id;
  if (!project) throw new WorkerRecoveryHeld();
  // A running lane can lose its native host without changing its cursor.
  // Its ordinary terminal reaper will not run until the continuation finishes.
  // Retire only the exact old launch after proving its whole tree exited.
  if (reservation === "reserve" && operation === sessionKeyId(key) && conversation && generation && entry
    && prior?.dispatched && prior.owner === owner && prior.binding && prior.binding !== binding
    && prior.binding === entry.structuredHostOperationId && entry.artifactPath === generation.path
    && !entry.claimOwner && !entry.pendingAction && !live && !entry.pendingHostExits?.length
    && (entry.status === "dead" || entry.status === "unhosted")) {
    await releaseExitedHost(registry, prior.grant_id, conversation, entry, prior.binding);
  }
  const wait = workerWait(owner, token);
  const decision = await acquireWorker({ owner, project, directory: cwd, generation: token, binding, since: wait?.since,
    expected: typeof reservation === "object" ? reservation.expected : undefined,
    conversation: id, kind, readOnly, origin: reconnect && live ? "adoption" : "recovery", dispatch: reconnect && live || reservation !== "reserve" });
  if (wait || decision.hold) {
    try { await rememberWorkerWait(owner, token, decision.hold); }
    catch (error) {
      if (!decision.hold) throw error;
      // A fenced or unavailable writer must still defer the host claim.
      console.warn("[worker admission] cannot persist recovery wait", error instanceof Error ? error.name : "unknown");
    }
  }
  if (decision.hold) throw new WorkerRecoveryHeld();
  return decision.grant.id;
}

export async function releaseUnclaimedWorker(grant: string | null) {
  const row = grant && activeWorker(grant);
  if (grant && row && row.kind === "helper" && !row.dispatched) {
    await releaseWorker(grant, "unstarted");
  }
}

export function assertWorkerCurrent(grant: string | null) {
  if (grant && !activeWorker(grant)) throw new WorkerRecoveryHeld();
}
