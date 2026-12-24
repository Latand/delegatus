import type { BoardTask } from "./types";

/* Paging of older finished tasks on `GET /api/tasks`
   (docs/design/board-cold-load-summary.md, "Paging older finished tasks"). */

/** At most this many `id` values in one read. */
export const TASK_ID_LIMIT = 50;
/** A page of older finished tasks when the caller names no `limit`. */
export const TASK_PAGE_DEFAULT = 50;
export const TASK_PAGE_MAX = 100;
export const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

type Finished = Pick<BoardTask, "id" | "doneAt" | "updatedAt">;
/** A page boundary: the last row's finish instant and id. */
export interface TaskCursor { at: number; id: string }

/** When a task finished, for the newest-first page order. A legacy stamp may
    carry an offset or no fraction, so instants are compared as milliseconds;
    an unreadable one sorts last instead of breaking the order. */
export function finishedMs(task: Pick<BoardTask, "doneAt" | "updatedAt">): number {
  const ms = Date.parse(task.doneAt ?? task.updatedAt);
  return Number.isFinite(ms) ? ms : 0;
}

/** `[milliseconds, id]` as JSON, base64url: opaque to the caller, validated on
    the way back. JSON carries every id the store accepts, whatever characters
    it holds; the server's own request-line limit is the only bound on length,
    so the route never refuses a cursor it issued. */
export function encodeTaskCursor(task: Finished): string {
  return Buffer.from(JSON.stringify([finishedMs(task), task.id]), "utf8").toString("base64url");
}

export function decodeTaskCursor(value: string): TaskCursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [at, id] = parsed as [unknown, unknown];
  if (typeof at !== "number" || !Number.isFinite(new Date(at).getTime()) || typeof id !== "string") return null;
  // Only the exact text this route writes names a boundary.
  return Buffer.from(JSON.stringify([at, id]), "utf8").toString("base64url") === value ? { at, id } : null;
}

const order = (leftAt: number, leftId: string, rightAt: number, rightId: string) =>
  rightAt - leftAt || (leftId < rightId ? 1 : leftId > rightId ? -1 : 0);

/** Newest finished first; ties by id, descending, so a page boundary is exact. */
export function newerFirst(left: Finished, right: Finished): number {
  return order(finishedMs(left), left.id, finishedMs(right), right.id);
}

/** Whether `task` comes after the boundary `cursor` names. */
export function newerThan(cursor: TaskCursor, task: Finished): boolean {
  return order(cursor.at, cursor.id, finishedMs(task), task.id) < 0;
}
