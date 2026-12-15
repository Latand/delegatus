"use client";

import { usePipelineFullRecord, useTaskRecord } from "@/hooks/useFiles";
import { useLocale } from "@/lib/i18n";

/** One read supplies both details and conversation references. */
export function TaskReadNotice({ failed, retry }: { failed: boolean; retry: () => void }) {
  const { t } = useLocale();
  return failed ? (
    <div role="alert" data-task-read="failed" className="notice error flex flex-wrap items-center justify-center gap-2 px-2 py-1 text-ui text-danger">
      <span className="msg">{t("kanban.taskReadFailed")}</span>
      <button type="button" className="pointer-coarse:min-h-11 px-3 font-semibold underline" onClick={retry}>{t("kanban.retry")}</button>
    </div>
  ) : (
    <p role="status" aria-busy="true" data-task-read="loading" className="m-0 px-1 py-2 text-center text-ui text-muted">{t("common.loadingCap")}</p>
  );
}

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
