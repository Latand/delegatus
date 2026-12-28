import { taskHasOwner, type BoardTask, type TaskStatus } from "./types";

/** Only the owner knows why a linked task is blocked. Local tasks retain
 * their existing column and full hold routing. */
export function linkedWaiting(task: Pick<BoardTask, "status" | "operatorWait" | "runsHere">, status = task.status) {
  if (task.runsHere !== false || status !== "blocked") return null;
  return task.operatorWait === true ? "operator" : "open";
}

/** Use the same open column as a released hold. Keep the task itself intact
 * for edits, undo and synchronization. */
export function taskBoardStatus(task: BoardTask, status: TaskStatus = task.status): TaskStatus {
  if (linkedWaiting(task, status) !== "open") return status;
  return taskHasOwner(task) ? "assigned" : "inbox";
}
