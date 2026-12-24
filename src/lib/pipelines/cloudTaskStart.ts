import { commitCloudTaskStart, withdrawCloudTaskStart } from "@/lib/tasks/membership";

import { cloudSubmissionUnknown, type CloudStageAttempt } from "./cloudStage";
import { loadPipelinesForTask } from "./store";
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

/** Whether a recorded cloud start still holds the task in Assigned, as a
    launch's live assignment row does. */
export function cloudStartHolds(taskId: string): boolean {
  return loadPipelinesForTask(taskId).some((pipeline) => pipeline.runs.some((run) => run.attempts.some((attempt) =>
    attempt.cloudTaskStarts?.[taskId] !== undefined && !!attempt.cloud && cloudMayRun(attempt.cloud))));
}

/** Brings the listed tasks in line with the lane's current cloud attempt and
    records that on the attempt. True when the attempt changed; a lane with
    nothing new to apply reads no task. */
export async function syncCloudTaskStart(pipeline: Pipeline, attempt: PipelineStageAttempt, assertCurrent: () => void = () => {}): Promise<boolean> {
  const cloud = attempt.cloud;
  if (!cloud || attempt.historical) return false;
  const starts = attempt.cloudTaskStarts ?? {};
  if (cloudMayRun(cloud)) {
    /* A local fallback's own launch moves its tasks. */
    if (cloud.fallback || pipeline.state !== "running" || ["passed", "failed", "needs_decision", "skipped"].includes(attempt.state)) return false;
    const fresh = pipeline.taskIds.filter((id) => !Object.hasOwn(starts, id));
    if (!fresh.length) return false;
    attempt.cloudTaskStarts = { ...starts, ...await commitCloudTaskStart(fresh, assertCurrent) };
    return true;
  }
  /* Proven never started. A retry that is still due keeps the tasks where they
     are; a failed or fallen-back attempt and a stopped lane give them back. */
  if (cloud.phase !== "failed" && pipeline.state === "running") return false;
  const moved = Object.keys(starts).filter((id) => starts[id]);
  if (!moved.length) return false;
  const returned = new Set(await withdrawCloudTaskStart(moved, cloudStartHolds, assertCurrent));
  /* A returned task is forgotten, so a resumed submission moves it again. One
     that stayed, or that somebody else had already moved, is left alone. */
  attempt.cloudTaskStarts = Object.fromEntries(Object.keys(starts).filter((id) => !returned.has(id)).map((id) => [id, false]));
  return true;
}
