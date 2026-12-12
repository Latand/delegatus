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
  const unavailable = pinned ? HANDOFF_PENDING : REFUSED;
  const registry = sources.registry();
  const directory = path.dirname(registry.filename);
  const launched = Date.parse(pass.launchedAt!);
  let authority;
  try { authority = readHotStateAuthority(directory); }
  catch { return unavailable; }
  if (!pinned && identity && authority?.mode === "sqlite" && Date.parse(authority.updatedAt) < launched) return null;

  const ledger = sources.latestDeployment();
  const deploy = ledger.state === "ok" ? ledger.value : null;
  const candidate = deploy?.candidate, previous = deploy?.previous;
  if (!deploy || candidate?.artifactEvidence !== true || candidate.hotStateBackend !== HOT_STATE_BACKEND
    || previous?.hotStateBackend !== HOT_STATE_BACKEND || candidate.revision === previous.revision
    || !["promoting", "post-promotion-health", "host-handoff", "succeeded"].includes(deploy.phase)
    || Date.parse(deploy.createdAt) < launched) {
    if (pinned) return HANDOFF_PENDING;
    if (authority?.mode === "fencing" || authority?.activationReadyAt && Date.parse(authority.activationReadyAt) > launched) return REFUSED;
    return null;
  }
  if (!authority || deploy.revision !== candidate.revision || !deploy.deploymentId || !pass.admittedHost
    || !(Date.parse(deploy.createdAt) >= launched && Date.parse(deploy.createdAt) <= sources.now())) return unavailable;

  const id = pass.admittedHost.conversationId as `conversation_${string}`;
  const snapshot = registry.conversationRetentionSnapshot(id);
  const seat = snapshot.conversations[id];
  const generation = seat?.generations.at(-1);
  if (!seat || seat.id !== id || snapshot.conversationAliases[id] || seat.supersededBy || seat.migration
    || !generation || generation.archivedAt) return REFUSED;
  const key = sessionKeyId({ engine: seat.engine, sessionId: generation.id });
  const row = snapshot.entries[key];
  if (!row || sessionKeyId(row.key) !== key || row.artifactPath !== generation.path) return unavailable;

  const file = path.join(directory, "deployments", "artifact-evidence", artifactKey(candidate.container) + ".handoff.json");
  let census;
  try { census = censusIdentity(file); }
  catch { return unavailable; }
  if (!pinned) {
    let record;
    try { record = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { return REFUSED; }
    const claimEpoch = record?.census?.hosts?.[key];
    if (record?.revision !== candidate.revision || record.predecessor?.revision !== previous.revision
      || record.predecessor.container !== previous.container || record.predecessor.image !== previous.image
      || record.predecessor.endpoint !== previous.endpoint || !Number.isSafeInteger(claimEpoch) || claimEpoch < 0
      || !Number.isSafeInteger(row.claimEpoch) || row.claimEpoch < claimEpoch) return REFUSED;
    // The retiring Viewer cannot write during fencing. Only the promoted
    // Viewer can persist the final epoch, which can exceed the initial census.
    if (authority.mode === "fencing" && authority.releaseRevision === previous.revision
      && deploy.phase === "promoting" && deploy.terminal === false) return HANDOFF_PENDING;
    const fenceEpoch = record.fenceEpoch;
    if (record.fenced !== true || !Number.isSafeInteger(fenceEpoch) || fenceEpoch < 1
      || authority.releaseRevision !== candidate.revision || authority.epoch !== fenceEpoch + 1) return REFUSED;
    if (authority.mode !== "sqlite") return HANDOFF_PENDING;
    try { if (censusIdentity(file) !== census) return REFUSED; }
    catch { return REFUSED; }
    patchPass(pass.id, { seatHandoff: { deploymentId: deploy.deploymentId, revision: candidate.revision, key, fenceEpoch, claimEpoch, census } });
    // A guard issued before the cut cannot cross it. Re-enter with fresh liveness.
    return HANDOFF_PENDING;
  }

  if (pinned.deploymentId !== deploy.deploymentId || pinned.revision !== candidate.revision || pinned.key !== key
    || pinned.census !== census || deploy.terminal !== true || deploy.phase !== "succeeded" || !identity?.startIdentity || !proof
    || authority.epoch !== pinned.fenceEpoch + 1 || !authority.activationOwner
    || row.structuredWriterRetired || row.pendingAction !== null || row.structuredHost?.releaseHandoffClaimEpoch !== undefined
    || !Number.isSafeInteger(pinned.claimEpoch) || pinned.claimEpoch < 0) return HANDOFF_PENDING;
  let target;
  try { target = readHotStateReleaseTarget(directory); }
  catch { return HANDOFF_PENDING; }
  const owner = authority.activationOwner;
  if (target?.revision !== candidate.revision || target.endpoint !== candidate.endpoint || target.hotStateBackend !== HOT_STATE_BACKEND
    || !("container" in target) || target.container !== candidate.container || !("image" in target) || target.image !== candidate.image
    || !proof.readyActivation(authority, candidate.revision, processIdentityStatus)) return HANDOFF_PENDING;
  const adopted = proof.candidateHandoffAdopted({ [key]: pinned.claimEpoch }, new Map([[key, row]]), (claim, native) => {
    const writer = structuredClaimIdentity(claim);
    return !!writer && sameRecordedProcessIdentity(writer, owner)
      && sameRecordedProcessIdentity(native, identity)
      && proof.handoffProcessStatus(owner, processIdentityStatus) === "alive"
      && proof.handoffProcessStatus(native, processIdentityStatus) === "alive";
  });
  return adopted.completed === 1 ? null : HANDOFF_PENDING;
}
