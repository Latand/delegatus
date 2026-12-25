import { commitCloudTaskStart, withdrawCloudTaskStart } from "@/lib/tasks/membership";

import { cloudSubmissionUnknown, type CloudStageAttempt } from "./cloudStage";
import type { Pipeline, PipelineStageAttempt } from "./types";

/*
 * A cloud stage opens no launch, so no launch admission moves its tasks. The
 * controller applies the same status rule from the attempt's durable submission
 * record (docs/design/task-states-and-reasons.md).
 */

/** A task receipt, or a submission that may have reached the provider. */
function cloudMayRun(cloud: CloudStageAttempt): boolean {
  return Boolean(cloud.taskId) || cloudSubmissionUnknown(cloud);
}

/** Brings the listed tasks in line with the lane's current cloud attempt. True
    when the attempt's own record of that changed; a lane with nothing new to
    apply reads no task. The task holds the fact that decides, so a pass whose
    lane save failed is simply repeated. */
export async function syncCloudTaskStart(pipeline: Pipeline, stageId: string, attempt: PipelineStageAttempt, assertCurrent: () => void = () => {}): Promise<boolean> {
  const cloud = attempt.cloud, applied = attempt.cloudTaskSync;
  if (!cloud || attempt.historical) return false;
  const key = JSON.stringify([pipeline.id, stageId, attempt.n]);
  if (cloudMayRun(cloud)) {
    /* A local fallback's own launch moves its tasks. */
    if (cloud.fallback || pipeline.state !== "running" || ["passed", "failed", "needs_decision", "skipped"].includes(attempt.state)) return false;
    const known = applied?.state === "started" ? applied.taskIds : [];
    const fresh = pipeline.taskIds.filter((id) => !known.includes(id));
    if (!fresh.length) return false;
    await commitCloudTaskStart(key, fresh, assertCurrent);
    attempt.cloudTaskSync = { state: "started", taskIds: [...known, ...fresh] };
    return true;
  }
  /* Proven never started. A retry that is still due keeps the tasks where they
     are; a failed or fallen-back attempt and a stopped lane give them back. */
  if (applied?.state === "returned" || cloud.phase !== "failed" && pipeline.state === "running") return false;
  await withdrawCloudTaskStart(key, assertCurrent);
  attempt.cloudTaskSync = { state: "returned", taskIds: [] };
  return true;
}
