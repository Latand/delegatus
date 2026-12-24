/*
 * What the task screen opens on when a board card sends the operator there:
 * one lane's sheet, or one of the task's texts already being edited
 * (docs/design/board-rewrite/README.md, "The phone"). The card asks here
 * before it pushes the screen; the screen takes the request once, for its own
 * task, when it mounts.
 */

export type TaskScreenRequest = { lane: string } | { edit: "title" | "description" | "details" };

let requested: { taskId: string; request: TaskScreenRequest } | null = null;

export function requestTaskScreen(taskId: string, request: TaskScreenRequest): void {
  requested = { taskId, request };
}

/** The request for this task, once; any other task's is dropped. */
export function takeTaskScreenRequest(taskId: string): TaskScreenRequest | null {
  const found = requested;
  requested = null;
  return found && found.taskId === taskId ? found.request : null;
}
