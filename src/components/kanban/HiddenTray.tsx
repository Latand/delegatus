"use client";

import { taskBoardStatus } from "@/lib/tasks/boardStatus";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { EngineMark } from "@/components/EngineMark";
import { cleanTitle, fmtAge } from "@/components/utils";

import { statusLabel } from "./KanbanCard";
import type { KanbanCard as KanbanCardModel } from "./kanbanModel";
import { KanbanPopover } from "./kanbanMenus";
import { useOlderFinishedPages, useWhenVisible, type OlderFinished } from "./olderFinished";

/**
 * Everything the kanban board is not drawing, in one place (#1695 K4b,
 * prototype `openTray`): task groups hidden with `×` or a column's menu, empty
 * tasks taken off the board, and conversations closed on the board. Each row
 * brings its item back; nothing here stops, deletes or sends anything.
 *
 * Section heads appear only when more than one kind is hidden, so the common
 * case reads exactly as the prototype's single list.
 */
export function HiddenTray({ anchor, groups, offBoard, closed, older = null, focusTask = null, nowMs, onClose, onShowGroup, onShowTask, onOpenOlder, onRestore }: {
  anchor: HTMLElement;
  /** The task the tray was opened for (a link to a task the board draws no
      card of): its row's Show takes the keyboard and is scrolled into view.
      Read at open; without it, or when no row is that task's, the first
      button takes focus as always. */
  focusTask?: string | null;
  groups: readonly KanbanCardModel[];
  offBoard: readonly BoardTask[];
  closed: readonly FileEntry[];
  /** Finished tasks the board summary left out, paged in on scroll. */
  older?: OlderFinished | null;
  nowMs: number;
  onClose: (refocus: boolean) => void;
  onShowGroup: (card: KanbanCardModel) => void;
  /** Bring an ordinary row back. The owner decides how: a finished task past
      its retention is read as `onOpenOlder` reads it, every other row has its
      stored `board` preference written. */
  onShowTask: (task: BoardTask) => void;
  /** Stand an older finished task's card on the board with its full record.
      It is a read: the stored `board` preference cannot bring back a task
      past its retention, so the row never goes through `onShowTask`. */
  onOpenOlder: (task: BoardTask) => void;
  onRestore: (file: FileEntry) => void;
}) {
  const { t } = useLocale();
  const olderCount = older?.count ?? 0;
  const total = groups.length + offBoard.length + closed.length + olderCount;
  const sections = [groups.length, offBoard.length, closed.length, olderCount].filter(Boolean).length;
  const head = (label: string) => (sections > 1 ? <div className="sec-label" role="presentation">{label}</div> : null);
  const titleOf = (text: string) => text.split(/\r?\n/, 1)[0]?.trim() || t("kanban.untitled");
  const [target] = useState(() => (focusTask !== null && (groups.some((card) => card.task?.id === focusTask) || offBoard.some((task) => task.id === focusTask)) ? focusTask : null));
  const targeted = (id: string | undefined) => (target !== null && id === target ? { "data-tray-target": "" } : {});
  return (
    <KanbanPopover anchor={anchor} label={t("kanban.hiddenTitle")} onClose={onClose} className="hidden-tray" holdsFocus={olderCount > 0 && sections === 1} initialFocus={target !== null ? "[data-tray-target] .show" : undefined}>
      <div className="head">{t("kanban.hiddenTitle")} <span className="n">· {total}</span></div>
      {groups.length ? (
        <div className="tray-section" data-tray-section="groups">
          {head(t("kanban.trayGroupsHead"))}
          {groups.map((card) => {
            const hide = card.task?.groupHidden;
            const since = hide ? Date.parse(hide.at) : Number.NaN;
            const age = Number.isFinite(since) ? (nowMs - since < 60_000 ? t("kanban.justNow") : fmtAge(since / 1000)) : "";
            return (
              <div key={card.id} className="row" data-hidden-group={card.task?.id} {...targeted(card.task?.id)}>
                <span className="pill" data-status={card.status} style={{ pointerEvents: "none" }}>{statusLabel(t, card.status)}</span>
                <span className="t">
                  <span className="title">{card.titlePending ? t("kanban.untitled") : card.title}</span>
                  <span className="meta">
                    {card.working ? <><span className="working">{t("kanban.trayWorking", { count: card.working })}</span> · </> : null}
                    {t("kanban.trayConversations", { count: card.conversations })}
                    {hide ? <> · {t("kanban.trayGroupMeta", { who: t(hide.by === "agent" ? "kanban.hiddenBy.agent" : "kanban.hiddenBy.operator"), age })}</> : null}
                  </span>
                </span>
                <button type="button" className="show" onClick={() => { onClose(false); onShowGroup(card); }}>{t("kanban.showOnBoard")}</button>
              </div>
            );
          })}
        </div>
      ) : null}
      {offBoard.length ? (
        <div className="tray-section" data-tray-section="empty">
          {head(t("kanban.trayEmptyHead"))}
          {offBoard.map((task) => (
            <div key={task.id} className="row" data-hidden-task={task.id} {...targeted(task.id)}>
              <span className="pill" data-status={taskBoardStatus(task)} style={{ pointerEvents: "none" }}>{statusLabel(t, taskBoardStatus(task))}</span>
              <span className="t">
                <span className="title">{titleOf(task.text)}</span>
                <span className="meta">{t("kanban.offBoardMeta")}</span>
              </span>
              <button type="button" className="show" onClick={() => { onClose(false); onShowTask(task); }}>{t("kanban.showOnBoard")}</button>
            </div>
          ))}
        </div>
      ) : null}
      {older && olderCount ? (
        <OlderSection key={older.key} older={older} known={offBoard} head={head} onClose={onClose} onOpenTask={onOpenOlder} />
      ) : null}
      {closed.length ? (
        <div className="tray-section" data-tray-section="closed">
          {head(t("kanban.trayClosedHead"))}
          {closed.map((file) => (
            <div key={file.path} className="row" data-closed-conversation={file.path}>
              <EngineMark engine={file.engine} size={12} className="engine" label={file.engine} />
              <span className="t">
                <span className="title">{cleanTitle(file.title ?? "", 80) || t("kanban.untitledConversation")}</span>
                <span className="meta">{t("kanban.trayClosedMeta")}</span>
              </span>
              <button type="button" className="show" onClick={() => { onClose(false); onRestore(file); }}>{t("kanban.trayRestore")}</button>
            </div>
          ))}
        </div>
      ) : null}
      <p className="note">{total ? t("kanban.trayNote") : t("kanban.trayNothing")}</p>
    </KanbanPopover>
  );
}

/** Finished tasks the board summary left out: the count, then the rows,
    paged in as the end of the section scrolls into view. The count, the
    loading line and the failure line are `line` rows: they say something and
    are no row to act on, so they take no hover fill. */
function OlderSection({ older, known, head, onClose, onOpenTask }: {
  older: OlderFinished;
  known: readonly BoardTask[];
  head: (label: string) => ReactNode;
  onClose: (refocus: boolean) => void;
  onOpenTask: (task: BoardTask) => void;
}) {
  const { t } = useLocale();
  const knownIds = new Set(known.map((task) => task.id));
  const pages = useOlderFinishedPages(older, knownIds);
  const end = useWhenVisible<HTMLDivElement>(pages.more, pages.state === "idle");
  const titleOf = (text: string) => text.split(/\r?\n/, 1)[0]?.trim() || t("kanban.untitled");
  /* A tray that opened with only this section had no row to focus and holds
     focus itself. Its first row, or Retry on a refused list, takes focus when
     it arrives, while focus still rests on the tray; later pages move nothing. */
  const section = useRef<HTMLDivElement>(null);
  const actionable = pages.rows.length > 0 || pages.state === "failed";
  useLayoutEffect(() => {
    if (!actionable) return;
    const tray = section.current?.closest<HTMLElement>('[role="dialog"]');
    if (tray && document.activeElement === tray) tray.querySelector<HTMLElement>("button")?.focus();
  }, [actionable]);
  return (
    <div ref={section} className="tray-section" data-tray-section="older" data-older-count={older.count}>
      {head(t("kanban.trayOlderHead"))}
      <div className="row line" data-older-summary="" role="presentation">
        <span className="t"><span className="meta">{t("kanban.trayOlderCount", { count: older.count })}</span></span>
      </div>
      {pages.rows.map((task) => (
        <div key={task.id} className="row" data-older-task={task.id}>
          <span className="pill" data-status={taskBoardStatus(task)} style={{ pointerEvents: "none" }}>{statusLabel(t, taskBoardStatus(task))}</span>
          <span className="t">
            <span className="title">{titleOf(task.text)}</span>
          </span>
          <button type="button" className="show" onClick={() => { if (pages.current(task)) { onClose(false); onOpenTask(task); } }}>{t("kanban.showOnBoard")}</button>
        </div>
      ))}
      {pages.state === "failed" ? (
        <div className="row line" role="alert" data-older-failed="">
          <span className="t"><span className="meta">{t("kanban.trayOlderFailed")}</span></span>
          <button type="button" className="show" onClick={pages.more}>{t("kanban.retry")}</button>
        </div>
      ) : pages.state !== "end" ? (
        <div ref={end} className="row line" data-older-more={pages.state} aria-busy={pages.state === "loading" || undefined}>
          <span className="t"><span className="meta">{t("common.loadingCap")}</span></span>
        </div>
      ) : null}
    </div>
  );
}
