import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { cacheEntryPath, statePath } from "@/lib/configDir";
import { legatusDecisionsEnabled } from "@/lib/operator/settings";
import { legatusReachableProjects, localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import type { PipelinePorts } from "@/lib/pipelines/engine";
import { activeRestartGate } from "@/lib/selfUpdate/restartGate";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { incidentLaneDue, incidentRef, nextIncidentLane, recordIncidentLane, type LegatusIncident } from "./legatusIncidents";

function authorizedSeat() {
  if (!legatusDecisionsEnabled() || !viewerReleaseOwnsTraffic() || activeDrain() || activeRestartGate(statePath("self-update", "auto-admission.json"))) return null;
  const project = localLegatusProject();
  const seat = project ? orchestratorSeatFor(project).active : null;
  return seat?.conversationId && legatusReachableProjects(seat) === null ? seat : null;
}

export async function createIncidentLane(row: LegatusIncident, assertCurrent: () => void,
  pipelinePorts?: PipelinePorts, repoDir = cacheEntryPath("legatus-investigations")): Promise<string> {
  const seat = authorizedSeat();
  if (!seat?.conversationId) throw new Error("Legatus seat unavailable");
  const guard = () => {
    assertCurrent();
    const current = authorizedSeat();
    if (current?.conversationId !== seat.conversationId || current?.seatEpoch !== seat.seatEpoch)
      throw new Error("Legatus incident authority changed");
  };
  guard();
  // Legatus runs in the operator's home. Give investigations a private
  // project of their own for the normal local repository admission.
  await mkdir(repoDir, { recursive: true, mode: 0o700 });
  const { createPipelineFromRequest } = await import("@/lib/pipelines/engine");
  guard();
  const key = incidentRef(row);
  const answer = await createPipelineFromRequest({
    repoDir, task: "Investigate a Delegatus incident", spec: row.opening_detail!,
    publication: "internal", stages: [{ id: "investigate", kind: "run", access: "read-only", engine: "codex",
      runtime: "local", role: { roleId: "verifier", params: { claims: row.opening_detail! } }, prompt: "Examine the recorded measurements in the specification and report the cause and next step.", next: null }],
  }, pipelinePorts, {
    creationRequest: { key, digest: createHash("sha256").update(key).digest("hex") },
    creatorLineage: { srcConversationId: seat.conversationId, srcPath: seat.path },
    ...(seat.workspace ? { workspace: seat.workspace } : {}),
    admitConversationCreate: guard,
  });
  if (!answer.pipeline) throw new Error(answer.error ?? "incident lane creation deferred");
  return answer.pipeline.id;
}

export async function reconcileIncidentLane(now: number, ports = {
  enabled: legatusDecisionsEnabled, next: nextIncidentLane, current: incidentLaneDue,
  create: createIncidentLane, record: recordIncidentLane,
}) {
  if (!ports.enabled()) return;
  const row = ports.next(now);
  if (!row) return;
  const guard = () => {
    if (!ports.enabled() || !ports.current(row)) throw new Error("Legatus incident closed or disabled");
  };
  try {
    guard();
    const lane = await ports.create(row, guard);
    await ports.record(row, lane, 0);
  } catch (error) {
    // Move this row behind other due incidents. The same creation key also
    // recovers a lane committed before its acknowledgement reached this store.
    await ports.record(row, null, now + 5 * 60_000);
    throw error;
  }
}

let inFlight: Promise<void> | null = null;
export function sweepIncidentLanes() {
  return inFlight ??= reconcileIncidentLane(Date.now()).finally(() => { inFlight = null; });
}
