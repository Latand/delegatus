"use client";

import { usePipelineFullRecord, useTaskRecord } from "@/hooks/useFiles";

/** An opened card reads at most this many of its lanes in full. */
const FULL_LANE_READS = 8;

function LaneRecordReader({ id }: { id: string }): null {
  usePipelineFullRecord(id, true);
  return null;
}

function TaskRecordReader({ id }: { id: string }): null {
  useTaskRecord(id, true);
  return null;
}

/**
 * Marks an opened surface's records wanted while it is mounted, and draws
 * nothing (docs/design/board-cold-load-summary.md, "Card open"). The board
 * summary carries card fields only; while this is mounted the files cache
 * reads the task (`/api/tasks?id=`) and its lanes (`GET /api/pipelines/:id`)
 * and shows them in place of their summary rows, revision for revision.
 */
export function FullRecordReader({ taskId, pipelineIds = [] }: { taskId?: string | null; pipelineIds?: readonly string[] }) {
  return (
    <>
      {taskId ? <TaskRecordReader id={taskId} /> : null}
      {pipelineIds.slice(0, FULL_LANE_READS).map((id) => <LaneRecordReader key={id} id={id} />)}
    </>
  );
}
