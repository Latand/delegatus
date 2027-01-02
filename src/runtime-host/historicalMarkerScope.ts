import { deliverySnapshot } from "@/lib/runtime/claudeDeliveryStore";
import { stateLockAttempt } from "@/lib/state/lockWait";
import { markerProgressCurrent } from "./markerDeliveryProgress";
import { markerJournalCurrent, readMarkerJournal } from "./historicalJournal";
import { markerRegistryCurrent, markerRegistryPosition, markerGenerationRecipientsMatch, nativeMarkerCut } from "./markerNativeSettlement";
import { markerWitnessCurrent, watchMarkerSources, type MarkerWitness } from "./markerWitness";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { Database } from "bun:sqlite";
import { stableJson } from "./journal";
import { artifactKey } from "./deploymentArtifacts";
import path from "node:path";
import { acknowledgeReplayQueue, bindReplayWitness, replayQueueStillAcknowledged, type ReplayWitness } from "@/lib/runtime/handoffReplayWitness";
import { interruptionObligationDirectory, recipientInterruptionEvidence, withInterruptionHandoffAdmission } from "@/lib/runtime/interruptionObligations";
import { HOT_STATE_BACKEND, withHotStateAuthorityAttempt, readHotStateAuthority, readHotStateReleaseTarget, type HotStateAuthority } from "@/lib/state/hotStateAuthority";
import type { ViewerReleaseIdentity } from "@/lib/runtime/contracts";
import { processIdentityStatus, sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { subjectId } from "@/lib/agentState/store";
import type { AgentProjection } from "@/lib/agentState/model";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { conversationIdsResolvingTo, normalizeRegistry, resolveConversationAlias, structuredClaimIdentity, unfinishedStructuredAdoption, unconfirmedLaunchSetup, type AgentRegistryEntry, type RegistryFile } from "@/lib/agent/registry";
import { SqliteAgentRegistryStore, registryConversationsForEntryKey, registryConversationsForPath, registryKeysMatchingBounded, registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import type { ProcessIdentity, ProcessIdentityStatus } from "@/lib/processIdentity";
import { candidateHandoffAdopted, candidateHandoffMarkers, readCandidateHandoffRows, readyActivation, historicalMarkerIdentity, type observeHistoricalDeaths, type HistoricalMarkerIdentity, type MarkerDeathObservation, type CandidateHandoffFence } from "./candidateLiveHandoff";

/** The IDs and admission positions belong to one authoritative registry read.
 * They scope the independent journal, native and replay reads. */
function historicalMarkerScope(file: RegistryFile, key: string, death: HistoricalMarkerIdentity,
  status: (identity: ProcessIdentity) => ProcessIdentityStatus) {
  const entry = file.entries[key];
  if (!entry || sessionKeyId(entry.key) !== key
    || JSON.stringify(historicalMarkerIdentity(entry, status)) !== JSON.stringify(death)) return null;
  if (registryRowsMatching(file, "entries", "artifactPath", entry.artifactPath).some(other => sessionKeyId(other.key) !== key)) return null;
  const conversations = [...registryConversationsForEntryKey(file, key), ...registryConversationsForPath(file, entry.artifactPath)];
  const targets = new Set(conversations.map(row => resolveConversationAlias(file, row.id)));
  if (targets.size !== 1) return null;
  const [id] = targets;
  if (!id) return null;
  const current = file.conversations[id];
  if (!current || current.id !== id || file.conversationAliases[current.id] || current.engine !== entry.key.engine
    || !current.generations.some(row => row.id === entry.key.sessionId && row.path === entry.artifactPath)) return null;
  const ids = conversationIdsResolvingTo(file, current.id).sort();
  if (ids.length > 64 || entry.structuredHostOperationId && !file.receipts[entry.structuredHostOperationId]) return null;
  const generations = new Map<string, string>();
  const admissions = [];
  const delivered = new Set<string>();
  if (registryKeysMatchingBounded(file, "pendingSupersedence", [], 1).length
    || registryKeysMatchingBounded(file, "migrationIntents", [{ field: "engine", value: entry.key.engine }, { field: "state", value: "draining" }], 1).length) return null;
  for (const recipient of ids) {
    if (file.pendingSupersedence[recipient] || file.deliveryEvidenceCompactions[recipient] || file.memberships[recipient]?.length) return null;
    const row = file.conversations[recipient];
    if (!row) continue; // Aliases without their own row still participate in every delivery lookup.
    if (row.id !== recipient || !row.deliveryEvidenceTracked || row.incomingDeliveryHealth?.uncertain || row.switchHold
      || row.supersededBy || row.reconfigure?.status === "applying" || row.reconfigure?.keepsHeldFrom
      || (row.migration && !["committed", "rolled-back"].includes(row.migration.phase))
      || (row.turn.state !== "terminal" && row.turn.state !== "idle")) return null;
    const seq = row.deliveryAdmissionSeq ?? 0;
    if (!Number.isSafeInteger(seq) || seq < 0) return null;
    const owners = registryRowsMatching(file, "deliveryOperationOwners", "conversationId", recipient);
    const positions = new Set<number>();
    for (const owner of owners) {
      if (owner.command.kind !== "send" || owner.directAdmission || owner.retryOfOperationId || owner.terminalState !== "delivered"
        || owner.terminalDisposition !== "delivered" || owner.targetGenerationId !== entry.key.sessionId || !ids.includes(owner.runtimeConversationId)
        || !Number.isSafeInteger(owner.admissionSeq) || owner.admissionSeq! < 1 || owner.admissionSeq! > seq) return null;
      positions.add(owner.admissionSeq!);
      delivered.add(owner.command.operationId);
    }
    if (positions.size !== seq) return null;
    admissions.push({ recipient, seq });
    for (const gen of row.generations) {
      const genKey = sessionKeyId({ engine: row.engine, sessionId: gen.id });
      if (!gen.path || (generations.has(genKey) && generations.get(genKey) !== gen.path)) return null;
      generations.set(genKey, gen.path);
    }
  }
  for (const field of ["conversationId", "runtimeConversationId"] as const) {
    const filter = { field, value: ids };
    if (registryKeysMatchingBounded(file, "heldDeliveries", [filter, { field: "state", value: ["held", "assigned", "delivery-uncertain", "failed"] }], 1).length
      || registryKeysMatchingBounded(file, "deliveryOperationOwners", [filter, { field: "custodyState", value: "pending" }], 1).length
      || registryRowsMatching(file, "deliveryOperationOwners", field, ids).some(owner =>
        owner.terminalDisposition !== "delivered" && owner.terminalDisposition !== "lost")) return null;
  }
  if (registryKeysMatchingBounded(file, "pendingSuccessorCleanups", [{ field: "conversationId", value: ids }], 1).length) return null;
  const receipts = [...registryRowsMatching(file, "receipts", "conversationId", ids),
  ...registryRowsMatching(file, "receipts", "supersedes.conversationId", ids),
  ...registryRowsMatching(file, "receipts", "key.sessionId", [...generations.keys()].map(k => k.slice(k.indexOf(":") + 1)))];
  if (unfinishedStructuredAdoption(file, entry.key)) return null;
  for (const receipt of receipts) {
    if (!["completed", "failed", "conflicted"].includes(receipt.state) || receipt.pendingSpawnCapability
      || receipt.queuedPinnedSpawn || unconfirmedLaunchSetup(receipt)) return null;
    if (receipt.purpose === "launch" && receipt.state === "completed" && receipt.transport === "structured") {
      const firstMessage = "spawn_message_" + receipt.launchId;
      const owner = file.deliveryOperationOwners[firstMessage];
      if (!receipt.key || sessionKeyId(receipt.key) !== key || receipt.artifactPath !== entry.artifactPath
        || !ids.includes(receipt.conversationId) || !delivered.has(firstMessage)
        || owner?.clientMessageId !== "spawn_" + receipt.launchId) return null;
    } else if (receipt.admissionOwner || (receipt.hostSetup && !receipt.hostSetup.cleanupConfirmed)) return null;
  }
  return { ids, admissions, delivered: [...delivered].sort(), generations: [...generations].sort(([a], [b]) => a.localeCompare(b)) };
}


type RegistryScope = NonNullable<ReturnType<typeof historicalMarkerScope>>;

export interface MarkerSourceObservation {
  identity: HistoricalMarkerIdentity;
  scope: RegistryScope;
  replay: ReplayWitness[];
  journal: NonNullable<ReturnType<typeof readMarkerJournal>>;
  registry: NonNullable<ReturnType<typeof markerRegistryPosition>>;
  native: NonNullable<ReturnType<typeof nativeMarkerCut>>;
}

export interface MarkerFenceObservations {
  fence: HotStateAuthority;
  boundary: string;
  markers: Record<string, MarkerSourceObservation>;
}

export function markerFenceBoundary(candidate: ViewerReleaseIdentity, predecessor: ViewerReleaseIdentity, fence: HotStateAuthority) {
  return createHash("sha256").update(stableJson([candidate, predecessor, fence])).digest("hex");
}

function markerBinding(boundary: string, key: string, identity: HistoricalMarkerIdentity, scope: RegistryScope,
  registry: MarkerSourceObservation["registry"], journal: MarkerSourceObservation["journal"], native: MarkerSourceObservation["native"]) {
  return createHash("sha256").update(JSON.stringify([boundary, key, identity, scope, registry, journal, native])).digest("hex");
}

/** Only the actual fence can qualify an earlier death observation. Every
 * marker stays in the obligation map, including when an optional source is
 * unavailable. The replay queue's acknowledgement speaks only for that queue. */
export function readMarkerFenceObservations(directory: string, candidate: ViewerReleaseIdentity, predecessor: ViewerReleaseIdentity,
  fence: HotStateAuthority, census: CandidateHandoffFence, before: MarkerDeathObservation | undefined,
  status: (process: ProcessIdentity) => ProcessIdentityStatus, witness?: MarkerWitness): MarkerFenceObservations | undefined {
  if (!witness || candidate.artifactEvidence !== true || candidate.hotStateBackend !== HOT_STATE_BACKEND
    || predecessor.hotStateBackend !== HOT_STATE_BACKEND || fence.mode !== "fencing" || !fence.checkpoint || fence.releaseRevision !== predecessor.revision || !before
    || !fence.activationOwner?.startIdentity || !fence.activationOwner.bootEpoch || !before.activationOwner
    || !sameRecordedProcessIdentity(before.activationOwner, fence.activationOwner)
    || stableJson(before.candidate) !== stableJson(candidate) || stableJson(before.predecessor) !== stableJson(predecessor)
    || before.predecessorEpoch + 1 !== fence.epoch || !before.markers) return undefined;
  const keys = Object.keys(census.pendingMarkers).filter(key => Object.hasOwn(before.markers, key) && !Object.hasOwn(census.hosts, key));
  if (!keys.length || keys.length > 64) return undefined;
  const boundary = markerFenceBoundary(candidate, predecessor, fence);
  const markers: Record<string, MarkerSourceObservation> = Object.create(null);
  let store: SqliteAgentRegistryStore | undefined;
  try {
    const registryFile = path.join(directory, "agent-registry.sqlite");
    const replayFile = path.join(directory, "handoff-queue.sqlite");
    const journalFile = process.env.LLV_RUNTIME_JOURNAL || path.join(directory, "runtime-events.sqlite");
    if (!watchMarkerSources(witness, [], [registryFile, replayFile, journalFile])) return;
    const registry = markerRegistryPosition(registryFile);
    if (!registry) return;
    store = new SqliteAgentRegistryStore(registryFile, {
      readOnly: true, normalize: normalizeRegistry, initialSnapshot: () => { throw new Error("registry source missing"); },
    });
    for (const key of keys) {
      try {
        const identity = before.markers[key];
        if (!identity || !key.startsWith("claude:") || census.pendingMarkers[key] !== identity.claimEpoch) continue;
        const selected = store.read(file => {
          const scope = historicalMarkerScope(file, key, identity, status);
          const entry = file.entries[key];
          if (!entry || !scope || scope.generations.length !== 1 || scope.generations[0]![0] !== key) return null;
          const observation = file.agentStates[subjectId(entry)];
          if (!observation) return null;
          // The store owns its lazy rows. Detach just this subject before
          // opening the journal or reading the native ledgers.
          return JSON.parse(JSON.stringify({ scope, entry, observation })) as {
            scope: RegistryScope; entry: AgentRegistryEntry; observation: AgentProjection;
          };
        }, { skipColdKeyInitialization: true });
        if (!selected) continue;
        const { scope, entry, observation } = selected;
        if (!markerGenerationRecipientsMatch(registryFile, key, scope.ids)) continue;
        const identityBinding = createHash("sha256").update(JSON.stringify([boundary, key, identity])).digest("hex");
        const originalReplay = acknowledgeReplayQueue(replayFile, boundary, identityBinding, scope.ids, [key]);
        if (!originalReplay) continue;
        const journal = readMarkerJournal(journalFile, scope.ids, key, scope.generations[0]![1], boundary, identity.markerEpoch, scope.delivered);
        if (!journal) continue;
        const native = nativeMarkerCut(directory, entry, observation, identity, scope.ids, scope.delivered, journal, witness, boundary);
        if (!native) continue;
        const binding = markerBinding(boundary, key, identity, scope, registry, journal, native);
        const replay = bindReplayWitness(replayFile, boundary, identityBinding, binding, originalReplay);
        if (replay) markers[key] = { identity, scope, replay, registry, journal, native };
      } catch { /* Incomplete evidence leaves this marker pending. */ }
    }
  } catch { return undefined; }
  finally { store?.close(); }
  return Object.keys(markers).length ? { fence, boundary, markers } : undefined;
}

/** Credit only the exact marker in this cut. A process restart drops its file
 * witness. A superseding fence or a changed writer then requires adoption. */
export function settledMarkerKeys(directory: string, candidate: ViewerReleaseIdentity, predecessor: ViewerReleaseIdentity | null | undefined,
  epoch: number | undefined, census: CandidateHandoffFence, sources: MarkerFenceObservations | undefined,
  rows: Parameters<typeof observeHistoricalDeaths>[0], status: (process: ProcessIdentity) => ProcessIdentityStatus, witness?: MarkerWitness, journalDb?: Database,
  admittedCuts?: (ids: readonly string[]) => ReturnType<typeof recipientInterruptionEvidence>): string[] {
  if (!sources || !witness || candidate.artifactEvidence !== true || candidate.hotStateBackend !== HOT_STATE_BACKEND
    || predecessor?.hotStateBackend !== HOT_STATE_BACKEND) return [];
  const settled: string[] = [];
  try {
    if (sources.fence.mode !== "fencing" || !sources.fence.checkpoint || sources.fence.epoch !== epoch
      || sources.fence.releaseRevision !== predecessor.revision || markerFenceBoundary(candidate, predecessor, sources.fence) !== sources.boundary
      || !markerWitnessCurrent(witness)) return [];
    const journalFile = process.env.LLV_RUNTIME_JOURNAL || path.join(directory, "runtime-events.sqlite");
    const cuts = interruptionObligationDirectory(path.join(directory, "agent-registry.json"));
    const readCuts = admittedCuts ?? (ids => withInterruptionHandoffAdmission(cuts, read => read(ids)));
    const otherHosts = Object.keys(census.hosts);
    for (const [key, row] of Object.entries(sources.markers)) {
      const marker = rows.get(key);
      if (!marker || JSON.stringify(historicalMarkerIdentity(marker, status)) !== JSON.stringify(row.identity)
        || Object.hasOwn(census.hosts, key) || !Object.hasOwn(census.pendingMarkers, key)
        || row.identity.claimEpoch !== census.pendingMarkers[key] || row.native.token !== witness.token
        || row.scope.generations.length !== 1 || row.scope.generations[0]![0] !== key) continue;
      const expected = [...row.scope.ids.map(id => "recipient:" + id), "generation:" + key];
      if (row.replay.length === expected.length && expected.every((scope, i) => row.replay[i]?.scope === scope)
        && markerProgressCurrent(path.join(directory, "delivery-progress.sqlite"), sources.boundary, key, row.native.progressCut)
        && markerRegistryCurrent(path.join(directory, "agent-registry.sqlite"), row.registry, otherHosts)
        && replayQueueStillAcknowledged(path.join(directory, "handoff-queue.sqlite"), sources.boundary,
          markerBinding(sources.boundary, key, row.identity, row.scope, row.registry, row.journal, row.native), row.replay)
        && (deliverySnapshot({ filename: journalFile, session: key.slice("claude:".length), action: "revision" })?.revision ?? null) === row.native.deliveryRevision
        && markerJournalCurrent(journalFile, sources.boundary, key, row.scope.ids, row.journal.tokens, journalDb)
        && readCuts(row.scope.ids).revision === row.native.interruptionRevision) settled.push(key);
    }
    return markerWitnessCurrent(witness) ? settled : [];
  } catch { return []; }
}

/** Acquire without waiting in journal, authority, registry, replay, delivery
 * progress, interruption journal, state order. Any refusal unwinds all earlier acquisitions before
 * the coordinator yields. Hold the fallback admission and SQLite writers
 * through the synchronous deployment commit. */
export function guardHistoricalHandoffCommit(directory: string, candidate: ViewerReleaseIdentity, censusDigest: string,
  activation: string, witness: MarkerWitness, commit: () => void, journal: Database) {
  const status = processIdentityStatus;
  const bytes = fs.readFileSync(path.join(directory, "deployments", "artifact-evidence", artifactKey(candidate.container) + ".handoff.json"));
  if (createHash("sha256").update(bytes).digest("hex") !== censusDigest) throw new Error("the verified handoff census changed");
  const record = JSON.parse(bytes.toString());
  if (record.revision !== candidate.revision || record.fenced !== true || !record.markerSources) throw new Error("historical handoff evidence is incomplete");
  const census: CandidateHandoffFence = record.census;
  const markerKeys = Object.keys(census.pendingMarkers);
  const keys = [...Object.keys(census.hosts), ...markerKeys];
  withHotStateAuthorityAttempt(directory, () => {
    const authority = readHotStateAuthority(directory);
    const target = readHotStateReleaseTarget(directory);
    if (!authority?.activationOwner || authority.epoch !== record.fenceEpoch + 1 || target?.revision !== candidate.revision
      || target.endpoint !== candidate.endpoint || !("image" in target) || target.image !== candidate.image
      || !("container" in target) || target.container !== candidate.container
      || readyActivation(authority, candidate.revision, status) !== activation) {
      throw new Error("promoted activation changed before handoff commit");
    }
    const activationOwner = authority.activationOwner;
    const reservations: Database[] = [];
    try {
      const reserve = (file: string) => stateLockAttempt("runtime.handoff." + file, () => {
        const db = new Database(path.join(directory, file), { readwrite: true, create: false });
        reservations.push(db);
        db.exec("PRAGMA busy_timeout=0");
        db.exec("BEGIN IMMEDIATE");
      });
      reserve("agent-registry.sqlite");
      reserve("handoff-queue.sqlite");
      reserve("delivery-progress.sqlite");
      const cuts = interruptionObligationDirectory(path.join(directory, "agent-registry.json"));
      withInterruptionHandoffAdmission(cuts, readCuts => {
        reserve("state.sqlite");
        const rows = readCandidateHandoffRows(directory, true, { purpose: "adoption", pollKeys: keys, markerKeys });
        const settled = new Set(settledMarkerKeys(directory, candidate, record.predecessor, record.fenceEpoch, census,
          record.markerSources, rows, status, witness, journal, readCuts));
        const owns = (owner: string, native: ProcessIdentity) => {
          const claimant = structuredClaimIdentity(owner);
          return !!claimant && sameRecordedProcessIdentity(claimant, activationOwner) && status(native) === "alive";
        };
        const adoption = candidateHandoffAdopted(census.hosts, rows, owns);
        const markers = candidateHandoffMarkers(census.pendingMarkers, rows, owns, status, settled, record.markerSources.markers);
        if (adoption.completed !== adoption.total || markers.completed !== markers.total || status(activationOwner) !== "alive"
          || (settled.size && !markerWitnessCurrent(witness))) throw new Error("historical handoff evidence changed before commit");
        commit();
      });
    } finally { for (const db of reservations.reverse()) db.close(); }
  });
}
