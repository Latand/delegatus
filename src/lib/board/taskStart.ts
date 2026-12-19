import fs from "node:fs";

import { statePath } from "@/lib/configDir";
import { historyProjectionReady } from "@/lib/state/historyProjection";
import { pipelineTaskMembershipReady } from "@/lib/state/pipelineEvidenceIndex";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import type { BoardTask } from "@/lib/tasks/types";

/**
 * A task's own first start, from durable records only (board-timeline-work-truth §5):
 * the earliest attempt start across every lane of the task, live and archived, and the
 * earliest assignment time on the task record. The board payload holds only live lanes,
 * so a start derived from it moves when a lane archives; this value does not.
 *
 * The attempt side is one keyed query: the membership index joins a task to its lanes
 * and the history projection holds each lane's attempt start in milliseconds. A lane the
 * projection has not caught up with yet, or a store without those tables, sends the task
 * through `decoded`, which reads its lanes whole. An assignment's `at` is the time of its
 * last delivery attempt, so the earliest one only ever lies later than the true start.
 */
export interface TaskStartSources {
  /** The earliest attempt start in ms for each task, or null when the keyed index cannot answer for it. */
  indexed(taskIds: readonly string[]): Map<string, number | null> | null;
  /** The earliest attempt start in ms from the task's whole lanes. */
  decoded(taskId: string): number | null;
  tasks(taskIds: readonly string[]): BoardTask[];
}

function placeholders(count: number): string { return Array.from({ length: count }, () => "?").join(","); }

export function indexedAttemptStarts(filename: string, taskIds: readonly string[]): Map<string, number | null> | null {
  if (!taskIds.length || !fs.existsSync(filename)) return null;
  try {
    const db = sharedStateReadonlyDatabase(filename);
    const names = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE 'pipeline_task_membership%'").all().map(row => row.name));
    if (!pipelineTaskMembershipReady(names) || !historyProjectionReady(db)) return null;
    const marks = placeholders(taskIds.length);
    // A lane whose attempts are still queued for projection makes the minimum an upper bound only.
    const pending = new Set(db.query<{ task_id: string }, string[]>(`
      SELECT DISTINCT m.task_id FROM pipeline_task_membership m INDEXED BY pipeline_task_membership_lookup
      JOIN history_pending p ON p.collection=m.collection AND p.row_key=m.row_key
      WHERE m.task_id IN (${marks})`).all(...taskIds).map(row => row.task_id));
    const starts = new Map<string, number | null>();
    for (const row of db.query<{ task_id: string; at: number | null }, string[]>(`
      SELECT m.task_id, MIN(a.startedMs) AS at FROM pipeline_task_membership m INDEXED BY pipeline_task_membership_lookup
      LEFT JOIN history_attempts a ON a.collection=m.collection AND a.row_key=m.row_key
      WHERE m.task_id IN (${marks}) GROUP BY m.task_id`).all(...taskIds)) {
      if (!pending.has(row.task_id)) starts.set(row.task_id, row.at);
    }
    for (const id of taskIds) if (!starts.has(id) && !pending.has(id)) starts.set(id, null);
    for (const id of pending) starts.delete(id);
    return starts;
  } catch {
    return null;
  }
}

export async function productionTaskStartSources(): Promise<TaskStartSources> {
  const [{ loadTasksByIds }, { loadPipelinesForTask }] = await Promise.all([import("@/lib/tasks/store"), import("@/lib/pipelines/store")]);
  const filename = statePath("state.sqlite");
  return {
    indexed: ids => indexedAttemptStarts(filename, ids),
    decoded(taskId) {
      let first: number | null = null;
      for (const lane of loadPipelinesForTask(taskId)) for (const run of lane.runs) for (const attempt of run.attempts) {
        const ms = Date.parse(attempt.startedAt ?? "");
        if (Number.isFinite(ms)) first = Math.min(first ?? Infinity, ms);
      }
      return first;
    },
    tasks: ids => loadTasksByIds(new Set(ids)),
  };
}

/** The first start of each requested task; a task that does not exist answers null. */
export async function firstStartedAtMs(taskIds: readonly string[], sources?: TaskStartSources): Promise<Record<string, { firstStartedAtMs: number | null } | null>> {
  const source = sources ?? await productionTaskStartSources();
  const found = new Map(source.tasks(taskIds).map(task => [task.id, task]));
  const indexed = source.indexed(taskIds.filter(id => found.has(id)));
  const answer: Record<string, { firstStartedAtMs: number | null } | null> = {};
  for (const id of taskIds) {
    const task = found.get(id);
    if (!task) { answer[id] = null; continue; }
    let attempts: number | null | undefined = indexed?.get(id);
    if (attempts === undefined) {
      // Without the lanes the start would be a later upper bound that moves when they are read: unknown is the stable answer.
      try { attempts = source.decoded(id); } catch { answer[id] = null; continue; }
    }
    let first = attempts ?? null;
    for (const assignment of task.assignments ?? []) {
      const ms = Date.parse(assignment.at ?? "");
      if (Number.isFinite(ms)) first = Math.min(first ?? Infinity, ms);
    }
    answer[id] = { firstStartedAtMs: first };
  }
  return answer;
}
