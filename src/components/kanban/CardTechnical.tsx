"use client";

import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";

import { WorkLinkRow } from "@/components/workLinks/WorkLinkChips";
import { useWorkLinks, type WorkLinkTarget } from "@/components/workLinks/workLinksContext";
import { intlLocale } from "@/components/activity/format";
import { cleanTitle, fmtAgeSeconds } from "@/components/utils";
import type { FullRecordRead } from "@/hooks/useFiles";
import { useLocale } from "@/lib/i18n";
import { workLinkUrl } from "@/lib/forge/workLinks";
import type { Pipeline } from "@/lib/pipelines/types";
import { formatDue } from "@/lib/tasks/helpers";
import type { BoardTask } from "@/lib/tasks/types";

import { dayText } from "./cardFace";
import { CardInlineText, type CardEditField } from "./CardInlineText";
import { FinishWaitLine } from "./CardNotices";
import { TaskReadNotice } from "./FullRecordReader";
import { MoreGlyph } from "./kanbanGlyphs";
import type { KanbanCard } from "./kanbanModel";
import type { PastAttempt } from "./pipelineGraph";
import { MergeNote } from "@/components/pipelines/PipelineBlock";
import { sameName } from "./taskWork";
import { GraphEditLine, PastAttempts, pipelineTitle, stageNames } from "./PipelineSection";

/*
 * «Technical details», folded under everything a person reads first
 * (docs/design/board-rewrite/README.md): the branch, the dates, the ordinary
 * events by their number, what an agent was told, the links, and one ⋯ per
 * pipeline with the rarer actions the card's own menu leaves out.
 */

export interface CardTechnicalProps {
  card: KanbanCard;
  title: string;
  /** The read of the whole task, while the board holds only its summary row. */
  record?: { read: FullRecordRead; retry: () => void };
  /** Events too ordinary for the news. */
  routine: number;
  /** The estimate in words, on a board whose dot opens no facts. */
  progress?: string | null;
  lead: Pipeline | null;
  editing: { field: CardEditField; draft: string } | null;
  nowMs: number;
  onStartEdit: (card: KanbanCard, field: CardEditField) => void;
  onEditDraft: (cardId: string, draft: string) => void;
  onCommitEdit: (cardId: string) => void;
  onCancelEdit: (cardId: string) => void;
  onWorkLinks?: (target: WorkLinkTarget, anchor: HTMLElement) => void;
  onPipelineMenu: (cardId: string, pipeline: Pipeline, anchor: HTMLElement) => void;
  onOpenAttempt: (conversation: PastAttempt["conversation"]) => void;
  onFocusCard: (cardId: string) => void;
  onOpenConversations: () => void;
}

export function CardTechnical(props: CardTechnicalProps) {
  const { card, editing } = props;
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const id = useId();
  /* Editing what an agent was told opens the fold, and a save that leaves the field still shows the text. */
  const editingDetails = editing?.field === "details";
  const shown = open || editingDetails;
  return (
    <section className="bc-technical" data-technical={card.id}>
      <button type="button" className="bc-fold" aria-expanded={shown} aria-controls={id} data-technical-toggle={card.id} onClick={() => setOpen(editingDetails ? open : !open)}>
        {t("boardCard.technical")}<ChevronDown aria-hidden />
      </button>
      {shown ? <TechnicalBody id={id} {...props} /> : null}
    </section>
  );
}

/** A finding an agent reported again: how many times, and when last. */
function FindingRecurrence({ finding, nowMs }: { finding: NonNullable<BoardTask["finding"]>; nowMs: number }) {
  const { t, locale } = useLocale();
  const seen = Date.parse(finding.lastSeenAt);
  const date = new Date(seen).toLocaleString(intlLocale(locale), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return <p data-finding-recurrence="">{t("kanban.finding.count", { count: finding.count })} · {t("kanban.finding.lastSeen")} <time dateTime={finding.lastSeenAt} title={date}>{fmtAgeSeconds(Math.max(0, (nowMs - seen) / 1000))}</time></p>;
}

function TechnicalBody({ id, ...props }: { id: string } & CardTechnicalProps) {
  const { card, title, routine, progress, lead, editing, nowMs, onWorkLinks } = props;
  const { t, locale } = useLocale();
  const linkIndex = useWorkLinks();
  const words = { t, locale, nowMs };
  const { task } = card;
  const editingDetails = editing?.field === "details";
  const created = Date.parse(task?.createdAt ?? "");
  const line = [
    routine ? t("boardCard.routine", { count: routine }) : null,
    lead?.branch ? (lead.baseBranch ? t("boardCard.branchFrom", { branch: lead.branch, base: lead.baseBranch }) : t("boardCard.branch", { branch: lead.branch })) : null,
    card.priority !== "normal" ? t(`kanban.priorityMark.${card.priority}`) : null,
    Number.isFinite(created) ? t("boardCard.created", { date: dayText(words, created) }) : null,
    card.updatedAtMs ? t("boardCard.edited", { date: dayText(words, card.updatedAtMs) }) : null,
    task?.dueAt && task.dueTz ? t("boardCard.due", { date: formatDue(task.dueAt, task.dueTz, locale) }).toLocaleLowerCase(locale) : null,
  ].filter(Boolean).join(", ");
  /* The pull request or issue the task waits for, on its forge. */
  const taskLinks = task ? linkIndex.of({ kind: "task", id: task.id }) : null;
  /* A pipeline's row below holds its own links; the task's row has the rest. */
  const onLanes = new Set(card.pipelines.flatMap(({ pipeline }) => linkIndex.of({ kind: "pipeline", id: pipeline.id })?.links.map((link) => link.key) ?? []));
  const ownLinks = taskLinks && { ...taskLinks, links: taskLinks.links.filter((link) => !onLanes.has(link.key)) };
  const holdUrl = (task?.hold?.kind === "pr" || task?.hold?.kind === "issue") && /^\d+$/.test(task.hold.ref ?? "") && taskLinks?.repository
    ? workLinkUrl(taskLinks.repository, Number(task.hold.ref), task.hold.kind) : null;
  const helpers = card.past.filter((row) => row.kind === "helper");
  /* What was told to an agent, and which other conversations worked, come with the whole task: one line says both are being read. */
  const partial = Boolean(task?.omitted?.details || task?.omitted?.recorded);
  const elsewhere = task?.omitted?.recorded ? [] : card.notLoadedRefs;
  return (
    <div id={id} className="bc-technical-body">
      {progress ? <p data-technical-progress="">{progress}</p> : null}
      {line ? <p data-technical-line="">{line}</p> : null}
      {task?.finding && task.finding.count > 1 ? <FindingRecurrence finding={task.finding} nowMs={nowMs} /> : null}
      {task?.summary && card.description && editing?.field !== "description" ? (
        <button type="button" className="bc-text" data-describe={card.id} aria-label={t("kanban.editDescription")} onClick={() => props.onStartEdit(card, "description")}>{card.description}</button>
      ) : null}
      {partial && props.record ? <TaskReadNotice failed={props.record.read !== "loading"} retry={props.record.retry} /> : null}
      {editingDetails ? (
        <CardInlineText field="details" draft={editing!.draft} onDraft={(draft) => props.onEditDraft(card.id, draft)} onCommit={() => props.onCommitEdit(card.id)} onCancel={() => props.onCancelEdit(card.id)} />
      ) : card.details ? (
        <button type="button" className="details-text" data-details-text={card.id} aria-label={t("kanban.editDetails")} onClick={() => props.onStartEdit(card, "details")}>{card.details}</button>
      ) : null}
      {task?.hold?.kind === "task" && task.hold.ref && card.holdTarget ? (
        <button type="button" className="bc-link" data-hold-target={task.hold.ref} onClick={() => props.onFocusCard(`task:${task.hold!.ref}`)}>{t("kanban.hold.task", { ref: card.holdTarget.title })}</button>
      ) : null}
      {holdUrl && task?.hold ? <a className="bc-link" href={holdUrl} target="_blank" rel="noreferrer">{t(task.hold.kind === "pr" ? "kanban.hold.pr" : "kanban.hold.issue", { ref: task.hold.ref! })}</a> : null}
      <FinishWaitLine taskId={task?.id ?? null} pipelines={card.pipelines} />
      {task ? (
        <div className="bc-links-row">
          <WorkLinkRow resolved={ownLinks} showNoPr={false} className="links" testId={task.id} onMore={onWorkLinks ? (anchor) => onWorkLinks({ kind: "task", id: task.id }, anchor) : undefined} />
          {onWorkLinks ? <button type="button" className="bc-link" data-attach-link={task.id} onClick={(event) => onWorkLinks({ kind: "task", id: task.id }, event.currentTarget)}>{t("workLinks.attach")}</button> : null}
        </div>
      ) : null}
      {card.pipelines.map(({ pipeline }) => {
        const name = pipelineTitle(t, pipeline);
        return (
          <div key={pipeline.id} className="bc-lane-row" data-lane-row={pipeline.id}>
            <div><span>{sameName(name, title) ? t("boardCard.taskLane") : name}</span>{pipeline.graphEdits?.length ? <GraphEditLine edit={pipeline.graphEdits.at(-1)!} /> : null}<MergeNote pipeline={pipeline} /><WorkLinkRow resolved={linkIndex.of({ kind: "pipeline", id: pipeline.id })} showNoPr={false} className="links" testId={pipeline.id} onMore={onWorkLinks ? (anchor) => onWorkLinks({ kind: "pipeline", id: pipeline.id }, anchor) : undefined} /></div>
            <button type="button" className="icon-btn" aria-haspopup="menu" aria-label={t("boardCard.laneMenu", { title: name || title })} data-lane-menu={pipeline.id} onClick={(event) => props.onPipelineMenu(card.id, pipeline, event.currentTarget)}><MoreGlyph /></button>
          </div>
        );
      })}
      {helpers.length || elsewhere.length ? (
        <PastAttempts rows={helpers} elsewhere={elsewhere} names={new Map(card.pipelines.map(({ pipeline }) => [pipeline.id, stageNames(t, pipeline)] as const))} nowMs={nowMs} onOpen={props.onOpenAttempt} />
      ) : null}
      {card.mirrors.map((mirror) => (
        <button key={mirror.key} type="button" className="bc-link" data-mirror={mirror.primaryCardId} onClick={() => props.onFocusCard(mirror.primaryCardId)}>
          {t("kanban.alsoOn", { title: cleanTitle(mirror.file.title ?? "", 48) || t("kanban.untitledConversation"), card: mirror.primaryTitle })}
        </button>
      ))}
      {card.otherSurfaces ? <button type="button" className="bc-link" data-other-surfaces="" onClick={props.onOpenConversations}>{t("kanban.otherSurfaces", { count: card.otherSurfaces })}</button> : null}
    </div>
  );
}
