"use client";

import { usePipelineFullRecord } from "@/hooks/useFiles";
import { useLocale } from "@/lib/i18n";

/**
 * One rendering for a record that is being read or could not be read, shared
 * by tasks and lanes on every surface (`.read-notice` in kanbanBoard.css). A
 * card keeps its own notice density through the `notice` classes.
 */
function ReadNotice({ kind, failed, retry }: { kind: "task" | "lane"; failed: boolean; retry: () => void }) {
  const { t } = useLocale();
  const state = failed ? "failed" : "loading";
  const mark = kind === "task" ? { "data-task-read": state } : { "data-lane-read": state };
  return failed ? (
    <div role="alert" {...mark} className="read-notice notice error">
      <span className="msg">{t(kind === "task" ? "kanban.taskReadFailed" : "kanban.laneReadFailed")}</span>
      <button type="button" onClick={retry}>{t("kanban.retry")}</button>
    </div>
  ) : (
    <p role="status" aria-busy="true" {...mark} className="read-notice">{t("common.loadingCap")}</p>
  );
}

/** One read supplies both details and conversation references. */
export function TaskReadNotice({ failed, retry }: { failed: boolean; retry: () => void }) {
  return <ReadNotice kind="task" failed={failed} retry={retry} />;
}

/** Reads the lane and draws nothing: for a surface that says what it shows by itself. */
export function LaneRead({ id }: { id: string }) {
  usePipelineFullRecord(id, true);
  return null;
}

/** Only opened stages, prompt previews and report bodies need a full lane. */
export function LaneReadNotice({ id }: { id: string }) {
  const { read, retry } = usePipelineFullRecord(id, true);
  if (read === "ready") return null;
  return <ReadNotice kind="lane" failed={read !== "loading"} retry={retry} />;
}
