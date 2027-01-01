import type { BoardTask } from "@/lib/tasks/types";
import type { Pipeline } from "@/lib/pipelines/types";
import type { LinkedContext } from "@/lib/links/linked";
import { compareKeys, feedCaps } from "./seatFeed";

type Row = { id: string; updatedAt?: string; createdAt: string; closedAt?: string | null };
const recentFirst = (a: Row, b: Row) => compareKeys(b.updatedAt ?? b.closedAt ?? b.createdAt, a.updatedAt ?? a.closedAt ?? a.createdAt) || compareKeys(a.id, b.id);

/** Keep the newest K during a source publication. The root is the oldest
 * retained candidate. An oversized active board costs O(N log K) once. */
class Candidates<T extends Row> {
  readonly heap: T[] = [];
  count = 0;
  constructor(private readonly cap: number) {}
  add(row: T) {
    const { heap: newest, cap } = this;
    this.count++;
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
}

/** Filled by the cooperative source grouping pass. Task routing at read time
 * combines at most two bounded heaps (unassigned and this installation). */
export class FeedBoardIndex {
  readonly tasks = new Map<string, BoardTask>();
  readonly lanes = new Map<string, Pipeline>();
  readonly laneCounts = new Map<string, number>();
  readonly recentLanes = new Candidates<Pipeline>(feedCaps.lane);
  private readonly byMachine = new Map<string, Candidates<BoardTask>>();

  addTask(task: BoardTask) {
    this.tasks.set(task.id, task);
    if (task.status === "done") return;
    const machine = task.machine ?? "";
    let group = this.byMachine.get(machine);
    if (!group) this.byMachine.set(machine, group = new Candidates(feedCaps.task));
    group.add(task);
  }

  taskCandidates(linked: LinkedContext) {
    const unassigned = this.byMachine.get("");
    const local = linked.self?.id ? this.byMachine.get(linked.self.id) : undefined;
    const newest = [...(unassigned?.heap ?? []), ...(local?.heap ?? [])].sort(recentFirst).slice(0, feedCaps.task);
    return { byId: this.tasks, newest, count: (unassigned?.count ?? 0) + (local?.count ?? 0) };
  }

  addLane(lane: Pipeline) {
    this.lanes.set(lane.id, lane);
    this.recentLanes.add(lane);
  }

  addOpenLink(taskId: string) {
    this.laneCounts.set(taskId, (this.laneCounts.get(taskId) ?? 0) + 1);
  }
}

export function indexedFeedBoard(tasks: FeedBoardIndex, lanes: FeedBoardIndex, linked: LinkedContext, immutableTasks: boolean, immutableLanes: boolean) {
  return { tasks: tasks.taskCandidates(linked),
    lanes: { byId: lanes.lanes, newest: [...lanes.recentLanes.heap].sort(recentFirst), count: lanes.recentLanes.count },
    laneCounts: lanes.laneCounts, linked, immutableTasks, immutableLanes };
}

export function feedBoard(tasks: readonly BoardTask[], lanes: readonly Pipeline[], linked: LinkedContext) {
  const index = new FeedBoardIndex();
  for (const task of tasks) index.addTask(task);
  for (const lane of lanes) {
    index.addLane(lane);
    if (!lane.closedAt && !lane.hiddenAt && !lane.dismissedAt && lane.state !== "completed" && lane.state !== "closed") {
      for (const id of new Set(lane.taskIds)) index.addOpenLink(id);
    }
  }
  return indexedFeedBoard(index, index, linked, false, false);
}
export type FeedBoard = ReturnType<typeof indexedFeedBoard>;
