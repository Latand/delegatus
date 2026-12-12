import fs from "node:fs";
import path from "node:path";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { structuredClaimIdentity } from "@/lib/agent/structuredClaimIdentity";
import type { SeatTickAdmissionSources } from "@/lib/monitor/seatTickAdmissionSources";
import { processIdentityStatus, sameRecordedProcessIdentity, type ProcessIdentity } from "@/lib/processIdentity";
import { HOT_STATE_BACKEND, readHotStateAuthority, readHotStateReleaseTarget } from "@/lib/state/hotStateAuthority";
import { artifactKey } from "@/runtime-host/deploymentArtifacts";
import { patchPass, type CuratorPass } from "./store";

export const HANDOFF_PENDING = "waiting for verified seat host handoff";
const REFUSED = "seat host handoff could not be verified";
type Proof = typeof import("@/runtime-host/candidateLiveHandoff");

// The adapter publishes its census by atomic replacement. Pin the exact
// artifact so synchronous commit and disclosure checks need only a stat.
function censusIdentity(file: string) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!s.isFile()) throw Error(REFUSED);
  return [s.dev, s.ino, s.size, s.ctimeNs].join(":");
}

/** Only the current native generation in the controller's live-host census
 * can bridge a release cut. The obligation survives loss of the marker, the
 * deployment record, or the Viewer that first observed it. */
export function seatHandoffHold(pass: CuratorPass, sources: SeatTickAdmissionSources,
  identity: ProcessIdentity | null, proof: Proof | null) {
  const pinned = pass.seatHandoff;
  const registry = sources.registry();
  const directory = path.dirname(registry.filename);
  const launched = Date.parse(pass.launchedAt!);
  let authority;
  try {
    authority = readHotStateAuthority(directory);
    if (!authority && readHotStateReleaseTarget(directory)?.hotStateBackend === HOT_STATE_BACKEND) return HANDOFF_PENDING;
  } catch { return HANDOFF_PENDING; }
  // The retiring Viewer cannot write a pin during fencing. The durable
  // activation boundary still fences the incumbent on the first successor
  // read, even if the journal or final census is temporarily unavailable.
  if (authority?.mode === "fencing" || authority?.mode === "preparing") return HANDOFF_PENDING;
  const activated = authority?.mode === "sqlite" ? Date.parse(authority.activationReadyAt ?? authority.updatedAt) : null;
  if (activated !== null && (!Number.isFinite(activated) || activated > sources.now())) return HANDOFF_PENDING;
  const crossed = activated !== null && activated >= launched;
  if (!pinned && identity && !crossed && authority?.mode === "sqlite" && Date.parse(authority.updatedAt) < launched) return null;
  if (pinned && (typeof pinned.deploymentId !== "string" || !pinned.deploymentId)) return HANDOFF_PENDING;
  const ledger = pinned ? sources.deployment?.(pinned.deploymentId) : sources.latestDeployment();
  const deploy = ledger?.state === "ok" ? ledger.value : null;
  const candidate = deploy?.candidate, previous = deploy?.previous;
  if (!deploy || candidate?.artifactEvidence !== true || candidate.hotStateBackend !== HOT_STATE_BACKEND
    || previous?.hotStateBackend !== HOT_STATE_BACKEND || candidate.revision === previous.revision
    || !["promoting", "post-promotion-health", "host-handoff", "succeeded"].includes(deploy.phase)
    || Date.parse(deploy.createdAt) < launched) {
    return pinned || crossed ? HANDOFF_PENDING : null;
  }
  if (!crossed || authority?.mode !== "sqlite" || !authority.activationReadyAt || authority.releaseRevision !== candidate.revision
    || deploy.revision !== candidate.revision || typeof deploy.deploymentId !== "string" || !deploy.deploymentId || !pass.admittedHost
    || typeof candidate.container !== "string" || !candidate.container || !candidate.image || !candidate.endpoint
    || !previous.revision || !previous.container || !previous.image || !previous.endpoint
    || !(Date.parse(deploy.createdAt) >= launched && Date.parse(deploy.createdAt) <= activated)) return HANDOFF_PENDING;
  let target;
  try { target = readHotStateReleaseTarget(directory); }
  catch { return HANDOFF_PENDING; }
  if (target?.revision !== candidate.revision || target.endpoint !== candidate.endpoint || target.hotStateBackend !== HOT_STATE_BACKEND
    || !("container" in target) || target.container !== candidate.container || !("image" in target) || target.image !== candidate.image) return HANDOFF_PENDING;

  const id = pass.admittedHost.conversationId as `conversation_${string}`;
  const snapshot = registry.conversationRetentionSnapshot(id);
  const seat = snapshot.conversations[id];
  const generation = seat?.generations.at(-1);
  if (!seat || seat.id !== id || snapshot.conversationAliases[id] || seat.supersededBy || seat.migration
    || !generation || generation.archivedAt) return HANDOFF_PENDING;
  const key = sessionKeyId({ engine: seat.engine, sessionId: generation.id });
  const row = snapshot.entries[key];
  if (!row || sessionKeyId(row.key) !== key || row.artifactPath !== generation.path) return HANDOFF_PENDING;

  const file = path.join(directory, "deployments", "artifact-evidence", artifactKey(candidate.container) + ".handoff.json");
  let census;
  try { census = censusIdentity(file); }
  catch { return HANDOFF_PENDING; }
  if (!pinned) {
    let record;
    try { record = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { return HANDOFF_PENDING; }
    if (record?.revision !== candidate.revision || record.predecessor?.revision !== previous.revision
      || record.predecessor.container !== previous.container || record.predecessor.image !== previous.image
      || record.predecessor.endpoint !== previous.endpoint) return HANDOFF_PENDING;
    const fenceEpoch = record.fenceEpoch;
    if (record.fenced !== true || !Number.isSafeInteger(fenceEpoch) || fenceEpoch < 1
      || authority.epoch !== fenceEpoch + 1) return HANDOFF_PENDING;
    try { if (censusIdentity(file) !== census) return HANDOFF_PENDING; }
    catch { return HANDOFF_PENDING; }
    const hosts = record.census?.hosts;
    if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) return HANDOFF_PENDING;
    if (!Object.hasOwn(hosts, key)) return REFUSED;
    const claimEpoch = hosts[key];
    if (!Number.isSafeInteger(claimEpoch) || claimEpoch < 0
      || !Number.isSafeInteger(row.claimEpoch) || row.claimEpoch < claimEpoch) return HANDOFF_PENDING;
    patchPass(pass.id, { seatHandoff: { deploymentId: deploy.deploymentId, revision: candidate.revision, key, fenceEpoch, claimEpoch, census } });
    // A guard issued before the cut cannot cross it. Re-enter with fresh liveness.
    return HANDOFF_PENDING;
  }

  if (pinned.deploymentId !== deploy.deploymentId || pinned.revision !== candidate.revision || pinned.key !== key
    || pinned.census !== census || deploy.terminal !== true || deploy.phase !== "succeeded" || !identity?.startIdentity || !proof
    || authority.epoch !== pinned.fenceEpoch + 1 || !authority.activationOwner
    || row.structuredWriterRetired || row.pendingAction !== null || row.structuredHost?.releaseHandoffClaimEpoch !== undefined
    || !Number.isSafeInteger(pinned.claimEpoch) || pinned.claimEpoch < 0) return HANDOFF_PENDING;
  const owner = authority.activationOwner;
  if (!proof.readyActivation(authority, candidate.revision, processIdentityStatus)) return HANDOFF_PENDING;
  const adopted = proof.candidateHandoffAdopted({ [key]: pinned.claimEpoch }, new Map([[key, row]]), (claim, native) => {
    const writer = structuredClaimIdentity(claim);
    return !!writer && sameRecordedProcessIdentity(writer, owner)
      && sameRecordedProcessIdentity(native, identity)
      && proof.handoffProcessStatus(owner, processIdentityStatus) === "alive"
      && proof.handoffProcessStatus(native, processIdentityStatus) === "alive";
  });
  return adopted.completed === 1 ? null : HANDOFF_PENDING;
}
