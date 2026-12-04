import type { BoardTask } from "@/lib/tasks/types";
import type { Pipeline } from "@/lib/pipelines/types";
import { runsHere, type LinkedContext } from "@/lib/links/linked";
import { compareKeys, feedCaps } from "./seatFeed";

type Row = { id: string; updatedAt?: string; createdAt: string; closedAt?: string | null };
type Candidates<T> = { byId: ReadonlyMap<string, T>; newest: T[]; count: number };
const recentFirst = (a: Row, b: Row) => compareKeys(b.updatedAt ?? b.closedAt ?? b.createdAt, a.updatedAt ?? a.closedAt ?? a.createdAt) || compareKeys(a.id, b.id);

/** Keep the newest K during a source publication. The root is the oldest
 * retained candidate. An oversized active board costs O(N log K) once. */
function indexRows<T extends Row>(rows: readonly T[], include: (row: T) => boolean, cap: number, knownRows?: ReadonlyMap<string, T>): Candidates<T> {
  const byId = knownRows ? undefined : new Map<string, T>();
  const newest: T[] = [];
  let count = 0;
  for (const row of rows) {
    byId?.set(row.id, row);
    if (!include(row)) continue;
    count++;
    if (newest.length < cap) {
      let i = newest.length;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (recentFirst(row, newest[parent]!) <= 0) break;
        newest[i] = newest[parent]!;
        i = parent;
      }
      newest[i] = row;
    } else if (recentFirst(row, newest[0]!) < 0) {
      let i = 0;
      while (2 * i + 1 < cap) {
        let child = 2 * i + 1;
        if (child + 1 < cap && recentFirst(newest[child + 1]!, newest[child]!) > 0) child++;
        if (recentFirst(row, newest[child]!) >= 0) break;
        newest[i] = newest[child]!;
        i = child;
      }
      newest[i] = row;
    }
  }
  return { byId: knownRows ?? byId!, newest: newest.sort(recentFirst), count };
}

const taskViews = new WeakMap<readonly BoardTask[], { local: string | null; rows: Candidates<BoardTask> }>();
const laneViews = new WeakMap<readonly Pipeline[], { rows: Candidates<Pipeline>; counts: Map<string, number> }>();

/** Inputs have already been grouped by canonical project. Only a published,
 * immutable source may reuse its candidate selection between checks. */
export function feedBoard(tasks: readonly BoardTask[], lanes: readonly Pipeline[], linked: LinkedContext,
  immutableTasks = false, immutableLanes = false, sourceById?: ReadonlyMap<string, BoardTask>) {
  const local = linked.self?.id ?? null;
  let taskView = immutableTasks ? taskViews.get(tasks) : undefined;
  if (!taskView || taskView.local !== local) {
    taskView = { local, rows: indexRows(tasks, row => row.status !== "done" && runsHere(row, linked), feedCaps.task, sourceById) };
    if (immutableTasks) taskViews.set(tasks, taskView);
  }
  let laneView = immutableLanes ? laneViews.get(lanes) : undefined;
  if (!laneView) {
    const counts = new Map<string, number>();
    for (const lane of lanes) {
      if (lane.closedAt || lane.hiddenAt || lane.dismissedAt || lane.state === "completed" || lane.state === "closed") continue;
      for (const id of new Set(lane.taskIds)) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    laneView = { rows: indexRows(lanes, () => true, feedCaps.lane), counts };
    if (immutableLanes) laneViews.set(lanes, laneView);
  }
  return { tasks: taskView.rows, lanes: laneView.rows, laneCounts: laneView.counts, linked, immutableTasks, immutableLanes };
}
export type FeedBoard = ReturnType<typeof feedBoard>;
