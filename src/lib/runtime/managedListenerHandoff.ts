import fs from "node:fs";
import path from "node:path";

import type { AgentRegistry, AgentRegistryEntry, RegistryFile } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { accountSwitchHoldsDelivery, conversationIdsResolvingTo } from "@/lib/agent/registry";
import { orchestratorSeatWriteStanding } from "@/lib/orchestrator/seats";
import { stageGitGuardIsRetired } from "@/lib/git/stageAttemptGuard";
import { attemptAwaitsAnswer } from "@/lib/pipelines/parkedAttempt";
import { isStoredPipeline, pipelineStartupAttemptMatches } from "@/lib/pipelines/store";
import { readRecipientPipelineEvidence } from "@/lib/state/sqliteStateStore";
import { statePath } from "@/lib/configDir";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { structuredClaimIdentity } from "@/lib/agent/structuredClaimIdentity";
import { captureProcessIdentity, processIdentityStatus, sameRecordedProcessIdentity, systemBootEpoch, type ProcessIdentity } from "@/lib/processIdentity";
import { HOT_STATE_BACKEND, hotStateWriterRevision, readHotStateAuthority, readHotStateReleaseTarget } from "@/lib/state/hotStateAuthority";
import { artifactKey } from "@/runtime-host/deploymentArtifacts";
import { verifiedCodexSocketOwner } from "./codexSocketTransport";
import { RuntimeHostUnavailableError, type RuntimeHostClient } from "./client";
import { activePromotion, startupQueueEntry } from "./deploymentLedger";
import type { NativeQueuedSubmission } from "./nativeCodexQueue";
import { nativeQueueInputMatches } from "./nativeQueueContent";
import { sameNativeQueueBinding } from "./nativeQueueContracts";
import { StructuredSendRefusedError } from "./engineHost";

type Listener = {
  endpoint: string;
  process: ProcessIdentity;
  activation: string;
  predecessor: string | null;
  fenceClaim: number;
  /** Only advances when this Viewer commits a claim on this socket. */
  epoch: number;
};
export type ManagedListeners = ReadonlyMap<string, Listener>;
export const SETTLED_STAGE_ATTEMPT_STATES: ReadonlySet<string> = new Set(["passed", "failed", "needs_decision", "skipped"]);

export function confirmedLocalExit(writer: ProcessIdentity | null): boolean {
  if (!writer?.startIdentity || !Number.isSafeInteger(writer.pid) || writer.pid <= 0
    || !writer.bootEpoch || writer.bootEpoch !== systemBootEpoch()) return false;
  if (process.platform === "linux" && (!writer.startIdentity.startsWith(`${writer.pid}:`) || !/^\d+:\d+$/.test(writer.startIdentity))) return false;
  return processIdentityStatus(writer) === "dead";
}

function deadWriter(claim: string): boolean {
  return confirmedLocalExit(structuredClaimIdentity(claim));
}

function recordedListenerClaim(entry: AgentRegistryEntry, activation: string, fenceClaim: number): boolean {
  const saved = entry.managedListenerClaim;
  const host = entry.structuredHost;
  return !!saved && saved.activation === activation && saved.fenceClaim === fenceClaim
    && Number.isSafeInteger(entry.claimEpoch) && entry.claimEpoch > fenceClaim && saved.epoch === entry.claimEpoch
    && !!host?.process && saved.endpoint === host.endpoint && !!saved.process?.bootEpoch
    && sameRecordedProcessIdentity(host.process, saved.process);
}

function managedActivation(directory: string) {
  const target = readHotStateReleaseTarget(directory);
  if (target?.hotStateBackend !== HOT_STATE_BACKEND || !("container" in target) || typeof target.container !== "string"
    || !("artifactEvidence" in target) || target.artifactEvidence !== true || hotStateWriterRevision(directory) !== target.revision) return null;
  const authority = readHotStateAuthority(directory);
  // HTTP readiness can be published while structured startup reads its
  // snapshot. Bind to the active writer and epoch throughout that window.
  if (authority?.mode !== "sqlite" || authority.releaseRevision !== target.revision
    || !authority.activationOwner?.bootEpoch || !authority.activationOwner.startIdentity
    || !sameRecordedProcessIdentity(captureProcessIdentity(process.pid), authority.activationOwner)) return null;
  return { target, container: target.container, authority, activation: JSON.stringify([target.container, target.revision, authority.epoch]) };
}

/** A provisional reconnect can reach native dispatch before persistence
 * installs the ordinary writer fence. Both authorities must still hold. */
export function assertManagedListenerWriter(registry: AgentRegistry, entry: AgentRegistryEntry): void {
  if (!entry.claimOwner || entry.managedListenerClaim?.epoch !== entry.claimEpoch
    || managedActivation(path.dirname(registry.filename))?.activation !== entry.managedListenerClaim.activation
    || !registry.ownsStructuredHostClaim(entry.key, entry.claimOwner, entry.claimEpoch)) {
    throw new RuntimeHostUnavailableError("managed listener lost release or writer authority");
  }
}

/** Membership is optional for older attempts. Use the same indexed path,
 * session and alias references as startup admission. Its revision fence
 * remains in force until dispatch. */
export function pipelineQueueState(registry: AgentRegistry, entry: AgentRegistryEntry, id: ViewerConversationId,
  parked?: string[]): "ready" | "paused" | "settled" {
  const snapshot = registry.startupHostSnapshot(entry.key);
  const conversationIds = conversationIdsResolvingTo(snapshot, id);
  const memberships = conversationIds.flatMap(key => snapshot.memberships[key] ?? []).filter(item => item.kind === "pipeline");
  const generation = registry.conversation(id)?.generations.at(-1);
  const recipient = {
    ids: [...new Set(memberships.map(item => item.containerId))], conversationIds, sessionIds: [entry.key.sessionId],
    agentPaths: [entry.artifactPath, generation?.path].filter((value): value is string => !!value),
  };
  let settled = false;
  for (const { key, value } of readRecipientPipelineEvidence(statePath("state.sqlite"), recipient)) {
    if (!isStoredPipeline(value) || value.id !== key) throw new RuntimeHostUnavailableError("recipient pipeline cannot be verified");
    if (value.state === "paused") return "paused";
    if (value.state === "closed" || value.state === "completed" || value.closedAt) settled = true;
    for (const run of value.runs) {
      for (const attempt of run.attempts) {
        if (!pipelineStartupAttemptMatches(attempt, recipient)
          && !memberships.some(member => member.containerId === key && member.stageId === run.stageId && member.round === attempt.n)) continue;
        if (attempt.suspension) return "paused";
        if (SETTLED_STAGE_ATTEMPT_STATES.has(attempt.state)) {
          if (!attemptAwaitsAnswer(value, run.stageId, attempt) || !attempt.launchId) settled = true;
          else parked?.push(attempt.launchId);
        }
      }
    }
  }
  return settled ? "settled" : "ready";
}

/** A seat can be revoked while its previously accepted input is awaiting
 * withdrawal. Check its current standing even if the journal still owes work. */
export async function managedQueueRecovery(
  registry: AgentRegistry, entry: AgentRegistryEntry, id: ViewerConversationId, client: RuntimeHostClient | null,
  allowed: (head?: string) => boolean, assertDispatch: (registry: AgentRegistry, id: string) => void,
) {
  const recipients = () => conversationIdsResolvingTo(registry.startupHostSnapshot(entry.key), id);
  const parked: string[] = [];
  const activeAttempt = pipelineQueueState(registry, entry, id, parked) === "ready"
    && !(await Promise.all(parked.map(stageGitGuardIsRetired))).some(Boolean);
  let observed: { id: string; entryId: string; revision: number | null } | undefined;
  const canRecoverIdleQueue = (head?: string) => {
    if (!activeAttempt) return false;
    const conversation = registry.conversation(id);
    if (!conversation || conversation.supersededBy || accountSwitchHoldsDelivery(conversation)) return false;
    const standing = orchestratorSeatWriteStanding(recipients());
    if (standing.kind === "unknown") throw new RuntimeHostUnavailableError("managed recipient authority is unavailable");
    if (standing.kind !== "clear" || !allowed(head)) return false;
    try { assertDispatch(registry, id); }
    catch (error) {
      if (error instanceof StructuredSendRefusedError) return false;
      throw error;
    }
    // An edit or delete can win while the acknowledgement is in flight.
    // Independent seat work cannot override the entry's mutation fence.
    if (head !== undefined) {
      if (!observed || observed.id !== head) return false;
      const latest = startupQueueEntry(path.dirname(registry.filename), observed.entryId);
      if (latest.state === "unreadable") throw new RuntimeHostUnavailableError(latest.error);
      const record = latest.value;
      if (!record || observed.revision === null) return !record && observed.revision === null;
      const generation = registry.conversation(id)?.generations.at(-1);
      return !!generation && generation.id === entry.key.sessionId && record.state === "queued"
        && record.mutationOperationId === null && !record.proof && record.revision === observed.revision
        && record.nativeSubmissionId === head && record.entryId === observed.entryId && record.clientUserMessageId === observed.entryId
        && recipients().includes(record.conversationId as ViewerConversationId)
        && sameNativeQueueBinding(record.binding, { threadId: generation.id, accountId: generation.accountId });
    }
    return true;
  };
  const observeIdleQueue = async (items: readonly NativeQueuedSubmission[]) => {
    const head = items[0];
    if (!head || !canRecoverIdleQueue()) return false;
    const row = startupQueueEntry(path.dirname(registry.filename), head.clientUserMessageId);
    if (row.state === "unreadable") throw new RuntimeHostUnavailableError(row.error);
    const record = row.value;
    observed = { id: head.id, entryId: head.clientUserMessageId, revision: record?.revision ?? null };
    // Non-Viewer input still needs independent authority at dispatch.
    if (!record) return true;
    const generation = registry.conversation(id)?.generations.at(-1);
    if (!generation || generation.id !== entry.key.sessionId || !recipients().includes(record.conversationId as ViewerConversationId)
      || !sameNativeQueueBinding(record.binding, { threadId: generation.id, accountId: generation.accountId })
      || record.entryId !== head.clientUserMessageId || record.clientUserMessageId !== head.clientUserMessageId
      || record.proof || (record.nativeSubmissionId && record.nativeSubmissionId !== head.id)
      || items.filter(item => item.clientUserMessageId === head.clientUserMessageId).length !== 1) return false;
    const version = record.versions.find(item => item.revision === record.revision);
    if (!version?.input || !nativeQueueInputMatches(version, head.input)) return false;
    if (!record.mutationOperationId) return record.state === "queued" && record.nativeSubmissionId === head.id;
    // The predecessor may have lost the acknowledgement of an add or
    // update. Record exactly what Codex returned using the normal journal
    // transition. Never replay the mutation or start through a pending delete.
    if (record.mutationOperationId !== version.operationId || !["admitted", "queued", "uncertain"].includes(record.state)) return false;
    if (!client?.nativeQueueTransition) throw new RuntimeHostUnavailableError("native queue journal is unavailable");
    if (!canRecoverIdleQueue()) return false;
    await client.nativeQueueTransition(record.mutationOperationId, { phase: "observed-queued", submission: head });
    return true;
  };
  return { canRecoverIdleQueue, observeIdleQueue };
}

/** A deployment requests a writer for each live process it fenced. An idle
 * listener may have no pending turn to select it during normal startup.
 * Capture just its socket identity, never the registry snapshot. */
export function managedListenerHandoff(directory: string, snapshot: RegistryFile, previous?: ManagedListeners) {
  const unverified = new Set<string>();
  const listeners = Object.assign(new Map<string, Listener>(), { unverified });
  const current = managedActivation(directory);
  if (!current) return listeners;
  const { target, container, authority, activation } = current;
  const active = activePromotion(directory);
  if (active.state === "ok") {
    const candidate = active.value?.candidate;
    if (active.value?.revision !== target.revision || candidate?.revision !== target.revision || candidate.container !== target.container
      || candidate.endpoint !== target.endpoint || !("image" in target) || candidate.image !== target.image) return listeners;
  }
  const file = path.join(directory, "deployments", "artifact-evidence", artifactKey(container) + ".handoff.json");
  let record;
  try { record = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return listeners;
    throw error;
  }
  if (record?.fenced !== true || record.revision !== target.revision || record.fenceEpoch !== authority.epoch - 1) return listeners;
  for (const [key, epoch] of Object.entries(record.census?.hosts ?? {})) {
    if (!key.startsWith("codex:") || typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) continue;
    const entry = snapshot.entries[key];
    const retained = previous?.get(key);
    // A rejected identity is still fenced. Pending input must not select
    // it through ordinary adoption or an addressed reconnect instead.
    if (entry?.structuredHost?.kind === "codex-app-server" && entry.pendingAction === null
      && (entry.status === "idle" || entry.status === "live")
      && (retained || entry.structuredHost.endpoint.startsWith("codex-unix:") || entry.managedListenerClaim?.activation === activation)) {
      const owner = entry.claimOwner && structuredClaimIdentity(entry.claimOwner);
      const published = owner && sameRecordedProcessIdentity(authority.activationOwner!, owner)
        && entry.pendingManagedListenerEpoch === undefined && recordedListenerClaim(entry, activation, epoch);
      if (!published) unverified.add(key);
    }
    if (retained?.activation === activation && retained.fenceClaim === epoch) {
      // A retry scoped to a different row has no snapshot of this key.
      if (!entry || matchesListenerRecord(entry, retained) || awaitingPublication(entry, retained)) {
        listeners.set(key, retained);
        continue;
      }
      // Only a later claim of the original socket may replace this proof.
      if (entry.claimEpoch <= retained.epoch || entry.structuredHost?.endpoint !== retained.endpoint
        || !entry.structuredHost.process || !sameRecordedProcessIdentity(entry.structuredHost.process, retained.process)) continue;
    }
    const host = entry?.structuredHost;
    if (!entry || sessionKeyId(entry.key) !== key || !host?.process?.bootEpoch) continue;
    // A replacement Viewer can see a later writer epoch even before
    // publication. Only this activation's recorded socket can carry it.
    if (entry.claimEpoch !== epoch && !recordedListenerClaim(entry, activation, epoch)) continue;
    const listener = { endpoint: host.endpoint, process: host.process, epoch: entry.claimEpoch, activation, fenceClaim: epoch, predecessor: entry.claimOwner };
    // A local addressed reconnect can already hold the operation lock.
    // Remember its obligation in case it releases before publication. Only
    // the normal operation lock and atomic writer claim can grant custody.
    if (awaitingPublication(entry, listener)) {
      listeners.set(key, { ...listener, predecessor: null });
      continue;
    }
    // Forced retirement can leave the exact former writer in the row.
    if (entry.claimOwner !== null && !deadWriter(entry.claimOwner)) continue;
    // This is an obligation, not permission to attach. An unavailable
    // socket here must not turn a later reconnect into an ordinary launch.
    if (matchesListenerRecord(entry, listener)) listeners.set(key, listener);
  }
  // Retry an unavailable journal only when a socket needs an admission
  // decision. A definitive miss above also skips old census files on disk.
  for (const key of listeners.keys()) unverified.delete(key);
  if ((listeners.size || unverified.size) && active.state === "unreadable") throw new RuntimeHostUnavailableError(active.error);
  return listeners;
}

// A bound adapter can start work before another startup row fails. Retry
// publication of its exact local claim without ever admitting a new writer.
function awaitingPublication(entry: AgentRegistryEntry, listener: Listener): boolean {
  const owner = entry.claimOwner && structuredClaimIdentity(entry.claimOwner);
  const host = entry.structuredHost;
  return !!owner && sameRecordedProcessIdentity(captureProcessIdentity(process.pid), owner)
    && (entry.status === "live" || entry.status === "idle") && entry.pendingAction === null
    && entry.claimEpoch === listener.epoch && entry.pendingManagedListenerEpoch === listener.epoch
    && recordedListenerClaim(entry, listener.activation, listener.fenceClaim)
    && host?.writerClaimEpoch === listener.epoch && host.endpoint === listener.endpoint && !!host.process
    && sameRecordedProcessIdentity(host.process, listener.process);
}

export function pendingListenerPublication(entry: AgentRegistryEntry, listener: Listener): boolean {
  return entry.claimEpoch >= listener.epoch && awaitingPublication(entry, { ...listener, epoch: entry.claimEpoch });
}

function matchesListenerRecord(entry: AgentRegistryEntry, listener: Listener | undefined): boolean {
  const host = entry.structuredHost;
  if (!listener || entry.key.engine !== "codex" || (entry.status !== "idle" && entry.status !== "live") || entry.pendingAction !== null
    || host?.kind !== "codex-app-server"
    || host.writerClaimEpoch !== entry.claimEpoch || !host.process || host.endpoint !== listener.endpoint
    || !host.endpoint.startsWith("codex-unix:") || !sameRecordedProcessIdentity(host.process, listener.process)) return false;
  if (entry.claimEpoch !== listener.epoch) return false;
  if (entry.claimOwner === null) return true;
  if (entry.claimOwner === listener.predecessor) return deadWriter(entry.claimOwner);
  const owner = structuredClaimIdentity(entry.claimOwner);
  return !!owner && sameRecordedProcessIdentity(captureProcessIdentity(process.pid), owner);
}

/** Verify the live socket on both sides of the writer claim. */
export function matchesManagedListener(entry: AgentRegistryEntry, listener: Listener | undefined): boolean {
  return !!listener && matchesListenerRecord(entry, listener) && verifiedCodexSocketOwner(listener);
}

/** A failed addressed reconnect can advance a passive row before selection.
 * The claim re-reads the deployment evidence before accepting that epoch. */
export function managedListenerEligible(entry: AgentRegistryEntry, listener: Listener | undefined): boolean {
  if (!listener) return false;
  // An active socket normally needs its own reason for adoption. A Viewer
  // crash after a verified claim is also a reason, even if work began during
  // the reconnect. In either case its next writer still owes publication.
  const idle = entry.status === "idle" && entry.structuredHost?.activeTurnRef === null
    && entry.structuredHost.pendingAttention?.length === 0;
  if (!idle && !recordedListenerClaim(entry, listener.activation, listener.fenceClaim)) return false;
  if (entry.claimEpoch === listener.epoch) return matchesListenerRecord(entry, listener);
  return entry.claimEpoch > listener.epoch && entry.claimOwner === null
    && recordedListenerClaim(entry, listener.activation, listener.fenceClaim)
    && matchesListenerRecord(entry, { ...listener, epoch: entry.claimEpoch });
}

/** A failed socket open releases the writer without rolling back its epoch.
 * Keep that exact increment for retries and later reconciliation passes. */
export function rememberManagedClaim(listeners: ManagedListeners, claimed: AgentRegistryEntry): void {
  const listener = listeners.get(sessionKeyId(claimed.key));
  if (listener && claimed.claimOwner && claimed.claimEpoch === listener.epoch + 1
    && matchesListenerRecord(claimed, { ...listener, epoch: claimed.claimEpoch })) listener.epoch = claimed.claimEpoch;
}

/** An addressed send may have attempted the same reconnect since the
 * startup census. Never downgrade its successor to an ordinary claim. */
export function listenerForStartupClaim(directory: string, snapshot: RegistryFile, entry: AgentRegistryEntry, listeners: ManagedListeners) {
  const key = sessionKeyId(entry.key);
  const prior = listeners.get(key);
  if (!prior || matchesManagedListener(entry, prior)) return prior;
  const fresh = managedListenerHandoff(directory, snapshot, listeners).get(key);
  if (!fresh || fresh.activation !== prior.activation || fresh.fenceClaim !== prior.fenceClaim
    || fresh.epoch <= prior.epoch || !matchesManagedListener(entry, fresh)) {
    throw new RuntimeHostUnavailableError("managed listener changed before startup could claim it");
  }
  prior.epoch = fresh.epoch;
  prior.predecessor = fresh.predecessor;
  return prior;
}
