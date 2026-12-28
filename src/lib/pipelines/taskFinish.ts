import { settledPublicationForHead } from "./publicationEvidence";
import type { Pipeline, PipelineState } from "./types";

/*
 * A pipeline that finishes its task (#2187 §5), the rules both the finish
 * sweep (`src/lib/forge/autoMerge.ts`) and the board read. Pure, so the board
 * imports it without the sweep's `gh` runner.
 */

/** A lane can leave only controller-owned outputs after the base or the
    last published revision. A symbolic base cannot prove equality. */
export function laneHasNoImplementation(pipeline: Pipeline, since = pipeline.baseRef): boolean {
  const exact = /^[0-9a-f]{40}$/i.test(since);
  if (exact && pipeline.lastPassedCommit === since) return true;
  const attempts = pipeline.runs.flatMap((run) => run.attempts
    .filter((attempt) => !attempt.historical && attempt.state !== "pending" && attempt.state !== "skipped")
    .map((attempt) => ({ attempt, readOnly: pipeline.stages.some((stage) => stage.id === run.stageId && stage.kind === "run")
      && attempt.effectiveRole?.access === "read-only" })));
  // Read-only outputs are committed by the controller. Those commits do not
  // turn a research or design lane into an implementation awaiting a PR.
  if (attempts.length && attempts.every((entry) => entry.readOnly)) return true;
  // outputBaseHead is observed at settlement, after the preceding writers.
  // A stage report alone precedes settlement and cannot prove no later commit.
  const writers = attempts.filter((entry) => !entry.readOnly);
  return exact && attempts.some(({ attempt: output, readOnly }) => readOnly
    && output.state === "passed" && output.outputBaseHead === since
    && writers.every(({ attempt: writer }) => Date.parse(writer.completedAt ?? "") < Date.parse(output.completedAt ?? "")));
}

/** Compare the accepted revision with publication evidence, independent of
    the requested publication mode or the owner's release at completion. */
export function laneHasUnpublishedChanges(pipeline: Pipeline): boolean {
  if (pipeline.state !== "completed") return false;
  if (pipeline.remoteUnpublished) return true;
  return pipeline.merge?.state !== "merged" && pipeline.boardPublishedHead !== pipeline.lastPassedCommit
    && /^[0-9a-f]{40}$/i.test(pipeline.baseRef) && /^[0-9a-f]{40}$/i.test(pipeline.lastPassedCommit)
    && pipeline.lastPassedCommit !== pipeline.baseRef
    && !settledPublicationForHead(pipeline, pipeline.lastPassedCommit)
    && !laneHasNoImplementation(pipeline, pipeline.publishedCommit ?? pipeline.baseRef);
}

/** The states of another pipeline on the task that hold its move to Done
    (§5.3). A draft asks nothing yet; completed and closed have ended. */
export const TASK_FINISH_HOLDING_STATES: ReadonlySet<PipelineState> = new Set(["provisioning", "running", "paused", "needs_review", "needs_decision"]);

/** The sweep also checks delivery of each completed co-finisher. The editor
    counts active peers only, without consulting the forge. */
export function openPipelinesOnTask(pipelines: readonly Pipeline[], taskId: string, except: string, finished?: (lane: Pipeline) => boolean): string[] {
  return pipelines
    .filter(candidate => candidate.id !== except && candidate.taskIds?.includes(taskId)
      && (TASK_FINISH_HOLDING_STATES.has(candidate.state)
        || (finished && candidate.state === "completed" && finishesTask(candidate, taskId)
          && !candidate.taskFinishes?.some(entry => entry.taskId === taskId) && !finished(candidate))))
    .map((candidate) => candidate.id)
    .sort();
}

export function finishesTask(pipeline: Pipeline, taskId: string): boolean {
  return (pipeline.finishesTaskIds ?? []).includes(taskId) && (pipeline.taskIds ?? []).includes(taskId);
}

/** What the lane row says about the task it sits on (§6): it finished it, its
    finished move waits on `open` other pipelines, or it is marked to finish
    it. Null for a lane that does not finish this task. */
export type PipelineTaskFinishState =
  | { kind: "finished" }
  | { kind: "waits"; open: number }
  | { kind: "marked" };

export function pipelineTaskFinishState(pipeline: Pipeline, taskId: string): PipelineTaskFinishState | null {
  if ((pipeline.taskFinishes ?? []).some((finish) => finish.taskId === taskId)) return { kind: "finished" };
  if (!finishesTask(pipeline, taskId)) return null;
  const wait = (pipeline.taskFinishWaits ?? []).find((entry) => entry.taskId === taskId);
  return wait && wait.open.length > 0 ? { kind: "waits", open: wait.open.length } : { kind: "marked" };
}

/** How many more pipelines a task's move to Done waits on, the most any of
    its finished marked lanes recorded (§5.3); 0 when nothing waits. */
export function taskFinishWaitCount(pipelines: readonly Pipeline[], taskId: string): number {
  let open = 0;
  for (const pipeline of pipelines) {
    const state = pipelineTaskFinishState(pipeline, taskId);
    if (state?.kind === "waits") open = Math.max(open, state.open);
  }
  return open;
}
