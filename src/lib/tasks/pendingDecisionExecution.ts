import type { PipelineStage } from "@/lib/pipelines/types";
import { ROLE_DEFAULTS } from "@/lib/roles/defaults";
import { OperatorDecisionPendingError, operatorDecisionPendingMessage, pendingOperatorRound } from "./pendingDecision";
import { loadTasksByIds, TASKS_FILE } from "./store";
import type { BoardTask } from "./types";

/**
 * Starting work on a task that waits for a person
 * (docs/design/urgent-and-nonurgent-tasks.md §2.2). Consulted wherever work
 * binds to a task or starts on it, beside the proactive fence
 * (`proactiveExecution.ts`). Research that changes nothing stays allowed; work
 * already running when the form was published finishes.
 */
const REFUSED = "start write-capable work on it";

/** A read-only stage that delivers a document is design work, which is what
    the open questions are about. */
export function stageWriteCapable(stage: Pick<PipelineStage, "effectiveRole" | "outputs">): boolean {
  return stage.effectiveRole.access !== "read-only" || !!stage.outputs?.length;
}

/** A stage launch records its access on the profile; any other launch takes
    its role's. A launch without a role can write. */
export function launchWriteCapable(launch: { role?: string | null; readOnly?: boolean | null }): boolean {
  return launch.readOnly !== true && !ROLE_DEFAULTS.some(role => role.id === launch.role && role.capabilities.includes("read-only"));
}

export function pendingDecisionTasksError(tasks: readonly BoardTask[]): string | null {
  for (const task of tasks) {
    const round = pendingOperatorRound(task);
    if (round) return operatorDecisionPendingMessage(task.id, round.id, REFUSED);
  }
  return null;
}

/** One keyed read, and none at all for work that writes nothing or names no task. */
export function pendingDecisionExecutionError(taskIds: readonly string[], writeCapable: boolean, file = TASKS_FILE): string | null {
  return writeCapable && taskIds.length ? pendingDecisionTasksError(loadTasksByIds(new Set(taskIds), file)) : null;
}

export function assertNoPendingDecision(taskIds: readonly string[], writeCapable: boolean, file = TASKS_FILE): void {
  const error = pendingDecisionExecutionError(taskIds, writeCapable, file);
  if (error) throw new OperatorDecisionPendingError(error);
}
