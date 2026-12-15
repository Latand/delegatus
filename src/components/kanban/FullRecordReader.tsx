"use client";

import { usePipelineFullRecord } from "@/hooks/useFiles";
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

/** Only opened stages, prompt previews and report bodies need a full lane. */
export function LaneReadNotice({ id }: { id: string }) {
  const { t } = useLocale();
  const { read, retry } = usePipelineFullRecord(id, true);
  if (read === "ready") return null;
  if (read === "loading") return <p role="status" data-lane-read="loading" aria-busy="true">{t("common.loadingCap")}</p>;
  return (
    <div role="alert" data-lane-read="failed" className="notice error flex flex-wrap items-center justify-center gap-2">
      <span className="msg">{t("kanban.laneReadFailed")}</span>
      <button type="button" className="min-h-11 px-3 font-semibold underline" onClick={retry}>{t("kanban.retry")}</button>
    </div>
  );
}
