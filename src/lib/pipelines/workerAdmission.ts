import { statePath } from "@/lib/configDir";
import { projectWorkerLimit, readWorkerLimits, WORKER_LIMIT_DEFAULT } from "@/lib/operator/workerLimit";
import { projectWorkerCounts } from "@/lib/orchestrator/workerCount";
import { canonicalProject } from "@/lib/projects/aliases";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import type { Pipeline } from "./types";

/** The caller holds the pipeline writer lease until the state transition is
 * durable. Count indexed active rows even in a single-lane controller pass.
 * The current row can keep its own place on a retry. */
function workerAvailable(lane: Pipeline): boolean {
  const limits = readWorkerLimits();
  if (limits.unreadable) return false;
  const limit = projectWorkerLimit(lane.project, limits)?.value ?? limits.machine?.value ?? WORKER_LIMIT_DEFAULT;
  const pipelines = () => sharedStateReadonlyDatabase(statePath("state.sqlite")).query<{
    project: string; state: string; closedAt: string | null; hiddenAt: string | null; dismissedAt: string | null;
  }, [string]>(`SELECT json_extract(r.value_json,'$.project') AS project, w.kind AS state,
      json_extract(r.value_json,'$.closedAt') AS closedAt, json_extract(r.value_json,'$.hiddenAt') AS hiddenAt,
      json_extract(r.value_json,'$.dismissedAt') AS dismissedAt
    FROM pipeline_controller_work w JOIN state_rows r ON r.collection='pipelines' AND r.row_key=w.row_key
    WHERE w.kind IN ('running','provisioning') AND w.row_key != ?`).all(lane.id);
  const counts = projectWorkerCounts({ pipelines }, { resolveSeatDirectories: false });
  return (counts.byProject.get(canonicalProject(lane.project)) ?? 0) < limit;
}

/** Preserve the accepted cursor and any decision receipt. A capacity pause
 * has no operator pause condition and only this marker allows automatic wake. */
export function admitPipelineWorker(lane: Pipeline): void {
  if (lane.state !== "running" && lane.state !== "provisioning") return;
  delete lane.workerWait;
  if (workerAvailable(lane)) return;
  lane.workerWait = { detail: lane.stateDetail };
  lane.pausedState = lane.state;
  lane.state = "paused";
  lane.stateDetail = "Waiting for a project worker";
}

export function wakePipelineWorker(lane: Pipeline): boolean {
  if (!lane.workerWait || lane.state !== "paused" || lane.pause || lane.hiddenAt || lane.closedAt
    || (lane.pausedState !== "running" && lane.pausedState !== "provisioning") || !workerAvailable(lane)) return false;
  lane.state = lane.pausedState;
  lane.pausedState = null;
  lane.stateDetail = lane.workerWait.detail;
  delete lane.workerWait;
  return true;
}
