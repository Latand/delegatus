import type { BoardTask } from "./types";

/* Paging of older finished tasks on `GET /api/tasks`
   (docs/design/board-cold-load-summary.md, "Paging older finished tasks"). */

/** At most this many `id` values in one read. */
export const TASK_ID_LIMIT = 50;
/** A page of older finished tasks when the caller names no `limit`. */
export const TASK_PAGE_DEFAULT = 50;
export const TASK_PAGE_MAX = 100;
export const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** When a task finished, for the newest-first page order. */
export const finishedAt = (task: Pick<BoardTask, "doneAt" | "updatedAt">) => task.doneAt ?? task.updatedAt;

/** The finish instant in the one format the decoder accepts. A stored stamp
    may carry an offset or no fraction; the sort and the cursor compare instants,
    so the canonical UTC form names the same boundary. */
function canonicalInstant(stamp: string): string {
  const ms = Date.parse(stamp);
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
}

/** `instant|id`, base64url: opaque to the caller, validated on the way back. */
export function encodeTaskCursor(task: Pick<BoardTask, "id" | "doneAt" | "updatedAt">): string {
  return Buffer.from(`${canonicalInstant(finishedAt(task))}|${task.id}`, "utf8").toString("base64url");
}

export function decodeTaskCursor(value: string): { at: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,400}$/.test(value)) return null;
  const text = Buffer.from(value, "base64url").toString("utf8");
  if (Buffer.from(text, "utf8").toString("base64url") !== value) return null;
  const bar = text.indexOf("|");
  if (bar < 0) return null;
  const at = text.slice(0, bar);
  const id = text.slice(bar + 1);
  return ISO_INSTANT.test(at) && Number.isFinite(Date.parse(at)) && id.length > 0 && !id.includes("|") ? { at, id } : null;
}

/** Newest finished first; ties by id, descending, so a page boundary is exact. */
export function newerFirst(left: Pick<BoardTask, "id" | "doneAt" | "updatedAt">, right: Pick<BoardTask, "id" | "doneAt" | "updatedAt">): number {
  const byTime = Date.parse(finishedAt(right)) - Date.parse(finishedAt(left));
  return byTime || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0);
}
