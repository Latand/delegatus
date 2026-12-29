"use client";

import { taskBoardStatus } from "@/lib/tasks/boardStatus";
import { ChevronLeft } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { X } from "@/components/icons";
import { useOlderFinished, useOlderFinishedPages, useWhenVisible, type OlderFinished } from "@/components/kanban/olderFinished";
import { fmtAge } from "@/components/utils";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTaskDraft } from "@/hooks/useTaskDraft";
import { projectDisplayName } from "@/lib/displayNames";
import { useLocale } from "@/lib/i18n";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { createTask, sendTask } from "./taskApi";
import { TaskComposer } from "./TaskComposer";
import { TASK_TONES, taskTitle } from "./taskModel";
import { TargetChecklist } from "./TargetChecklist";
import { pushTaskToast, sendSummary } from "./taskToast";
import { Z } from "@/components/layers";

export type TaskSheetView = "list" | "new";

/** Create view: the shared task composer (text, voice, images, deadline) plus
    the target checkboxes. Commits an `unplaced` task — placement is a board
    gesture the phone defers to `place on map`. */
function NewTaskView({
  project,
  files,
  onCreated,
}: {
  project: string;
  files: FileEntry[];
  onCreated: (task: BoardTask) => void;
}) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  /* The composer needs its `submit` at construction, before `save` exists; a
     ref (updated in an effect) bridges the two without a forward reference. */
  const saveRef = useRef<(text?: string) => void | Promise<void>>(() => {});
  const draft = useTaskDraft(project, (overrideText) => saveRef.current(overrideText));
  const { composer } = draft;

  const save = async (overrideText?: string) => {
    const payloadText = (overrideText ?? composer.textRef.current).trim();
    // The latest save sees voiceSending during the recording's own handoff.
    if (composer.busy || (composer.voiceSending && overrideText === undefined)) return;
    if (!payloadText) {
      composer.setStatus({ kind: "err", text: t("tasks.composerNeedsText") });
      return;
    }
    composer.setBusy(true);
    composer.setStatus(null);
    try {
      /* Images were uploaded to durable, task-ownable refs the moment they were
         picked, so a create-with-images (even without targets) can never drop
         them and the refs already survived any reload. */
      const created = await createTask({
        project,
        text: payloadText,
        placement: "unplaced",
        dueAt: draft.dueAt,
        dueTz: draft.dueTz,
        attachments: draft.stagedAttachments(),
        clientRequestId: draft.getRequestId(),
      });
      if ("error" in created) {
        composer.setStatus({ kind: "err", text: created.error });
        return;
      }
      const targets = [...checked];
      if (targets.length) {
        /* Send carries the durable attachment paths in the delivery text —
           no separate image hop that could strand images on a failed target. */
        const sent = await sendTask(created.task.id, targets);
        if ("error" in sent) pushTaskToast("err", sent.error);
        else {
          const summary = sendSummary(sent, files);
          pushTaskToast(summary.kind, summary.text);
        }
      }
      draft.reset();
      onCreated(created.task);
    } finally {
      composer.setBusy(false);
    }
  };
  useEffect(() => {
    saveRef.current = save;
  });

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void draft.composer.submit();
      }}
      className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3"
    >
      <div className="flex flex-col gap-1.5">
        <TaskComposer
          draft={draft}
          placeholder={t("tasks.newPlaceholder")}
          createLabel={t("tasks.sheetCreate")}
          /* The phone's tools row has no room for the count beside the date
              chip, so it moves to the checklist heading there. */
          leftSlot={isMobile ? undefined : (
            <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-sunken px-1.5 py-1 text-[9.5px] font-semibold text-secondary">
              <span className="truncate whitespace-nowrap">{t("tasks.sheetTargets", { count: checked.size })}</span>
            </span>
          )}
        />
      </div>
      <div className="flex flex-col gap-1 rounded-[10px] border border-border bg-card p-1.5">
        <div className="flex items-center justify-between gap-2 px-1 text-[10.5px] font-bold text-muted">
          <span>{t("tasks.pickerTitle")}</span>
          {isMobile ? <span className="whitespace-nowrap">{t("tasks.sheetTargets", { count: checked.size })}</span> : null}
        </div>
        <TargetChecklist files={files} project={project} checked={checked} onChange={setChecked} maxHeight={9999} />
      </div>
    </form>
  );
}

function TaskSheetRow({ task, onOpen }: { task: BoardTask; onOpen: () => void }) {
  const { t } = useLocale();
  const tone = TASK_TONES[taskBoardStatus(task)];
  /* A board summary row carries some of the task's assignments and says how
     many it left out: the row counts them all, as the full record does. */
  const assigned = task.assignments.length + (task.omitted?.assignments ?? 0);
  return (
    <button
      type="button"
      className={`flex w-full min-w-0 flex-col gap-0.5 rounded-[10px] border border-border bg-card px-2.5 py-2 text-left shadow-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
        task.status === "done" ? "opacity-60" : ""
      }`}
      data-task-sheet-row={task.id}
      onClick={onOpen}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          className="shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-bold"
          style={{ backgroundColor: tone.soft, color: tone.color }}
        >
          {t(`tasks.status.${taskBoardStatus(task)}`)}
        </span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold">
          {taskTitle(task.text) || t("tasks.untitled")}
        </span>
      </span>
      <span className="flex items-center gap-2 pl-0.5 text-[10.5px] text-muted">
        {assigned ? <span data-task-sheet-assigned={assigned}>⤷ {assigned}</span> : null}
        <span>{fmtAge(new Date(task.updatedAt).getTime() / 1000)}</span>
      </span>
    </button>
  );
}

/** Finished tasks the board summary left out, paged in newest first as the
    end of the list scrolls into view. A task opens on the same task screen as
    any row above. */
function OlderTasks({ older, known, hidden, onOpen }: {
  older: OlderFinished;
  known: readonly BoardTask[];
  hidden?: (task: BoardTask) => boolean;
  onOpen: (task: BoardTask) => void;
}) {
  const { t } = useLocale();
  const pages = useOlderFinishedPages(older, new Set(known.map((task) => task.id)));
  const end = useWhenVisible<HTMLDivElement>(pages.more, pages.state === "idle");
  const rows = hidden ? pages.rows.filter((task) => !hidden(task)) : pages.rows;
  return (
    <section data-task-sheet-older={older.count} className="flex flex-col gap-1">
      <p className="m-0 px-1 pt-2 text-[11px] font-bold text-muted">{t("kanban.trayOlderHead")} · {t("kanban.trayOlderCount", { count: older.count })}</p>
      {rows.map((task) => (
        <TaskSheetRow key={task.id} task={task} onOpen={() => { if (pages.current(task)) onOpen(task); }} />
      ))}
      {pages.state === "failed" ? (
        <div role="alert" data-task-sheet-older-failed="" className="flex min-h-11 items-center gap-2 px-1 text-[11.5px] text-danger">
          <span className="min-w-0 flex-1">{t("kanban.trayOlderFailed")}</span>
          <button type="button" className="min-h-11 rounded-[8px] border border-border bg-card px-3 font-semibold text-accent" onClick={pages.more}>{t("kanban.retry")}</button>
        </div>
      ) : pages.state !== "end" ? (
        <div ref={end} data-task-sheet-older-more={pages.state} aria-busy={pages.state === "loading" || undefined} className="px-1 py-2 text-[11px] text-muted">{t("common.loadingCap")}</div>
      ) : null}
    </section>
  );
}

/**
 * The phone's task list and its create view, full-screen over the screen it
 * was opened on. A task in the list, and a task just created, open on the
 * phone's task screen (#2072 slice 5), which is where a task's status, text,
 * pipelines and agents live; this sheet has no editor of its own.
 */
export function TaskSheet({
  project,
  projectName,
  tasks,
  files,
  initialView,
  onClose,
  onOpenTask,
  olderHidden,
}: {
  project: string;
  projectName?: string;
  tasks: BoardTask[];
  files: FileEntry[];
  initialView: TaskSheetView;
  /** Tasks the board hides from a task list (a seat's own task): the older
      finished pages leave them out the same way. */
  olderHidden?: (task: BoardTask) => boolean;
  onClose: () => void;
  /** The task screen's opener: a row of the list, or the task just created. */
  onOpenTask: (task: BoardTask, from: "list" | "new") => void;
}) {
  const { t } = useLocale();
  const [view, setView] = useState<TaskSheetView>(initialView);
  const older = useOlderFinished(project);
  const rows = useMemo(
    () =>
      [...tasks].sort((a, b) => {
        const doneRank = (task: BoardTask) => (task.status === "done" ? 1 : 0);
        return doneRank(a) - doneRank(b) || b.updatedAt.localeCompare(a.updatedAt);
      }),
    [tasks],
  );

  return (
    <div data-mobile2-sheet="tasks" className={`fixed inset-0 ${Z.sheet} flex flex-col bg-canvas pb-[env(safe-area-inset-bottom)]`}>
      <div className="flex min-h-[52px] shrink-0 items-center gap-2 border-b border-border bg-card px-2 py-1.5">
        {view !== "list" ? (
          <button
            type="button"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] border border-border bg-canvas text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            aria-label={t("tasks.sheetBack")}
            onClick={() => setView("list")}
          >
            <ChevronLeft className="h-5 w-5" aria-hidden />
          </button>
        ) : null}
        <span className="shrink-0 pl-1 text-[13px] font-bold">
          {view === "new" ? t("tasks.sheetNew") : t("tasks.panelTitle")}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted" title={projectName ?? project}>{projectDisplayName(project, projectName)}</span>
        <button
          type="button"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] border border-border bg-canvas text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          aria-label={t("common.close")}
          onClick={onClose}
        >
          <X className="h-5 w-5" aria-hidden />
        </button>
      </div>

      {view === "list" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
          <button
            type="button"
            className="flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-[10px] border border-dashed border-accent/50 text-[13px] font-bold text-accent hover:bg-accent/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            onClick={() => setView("new")}
          >
            + {t("tasks.sheetNew")}
          </button>
          {rows.map((task) => <TaskSheetRow key={task.id} task={task} onOpen={() => onOpenTask(task, "list")} />)}
          {older ? (
            <OlderTasks key={older.key} older={older} known={rows} hidden={olderHidden} onOpen={(task) => onOpenTask(task, "list")} />
          ) : !rows.length ? <div className="px-2 py-4 text-center text-[11.5px] text-muted">{t("tasks.sheetEmpty")}</div> : null}
        </div>
      ) : (
        <NewTaskView project={project} files={files} onCreated={(task) => onOpenTask(task, "new")} />
      )}
    </div>
  );
}
