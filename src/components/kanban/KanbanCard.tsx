"use client";

import { memo, useRef } from "react";

import type { TaskChip } from "@/components/orchestrator/taskChips";
import type { ConversationDrafts } from "@/components/pipelines/conversationDraftClient";
import { PipelineCreationBlock } from "@/components/pipelines/PipelineBlock";
import { pipelineEnded } from "@/components/pipelines/pipelineBlockModel";
import { TaskIcon } from "@/components/tasks/TaskIcon";
import { TASK_COLOR_HEX } from "@/components/tasks/taskColorHex";
import { useWorkLinks } from "@/components/workLinks/workLinksContext";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { GroupResurfaceReason } from "@/lib/tasks/groupHide";
import type { TaskHold, TaskStatus } from "@/lib/tasks/types";

import { cardFace, remoteFace } from "./cardFace";
import { CardInlineText } from "./CardInlineText";
import { cardLabel, tokensRoom } from "./cardLabel";
import { RemoteLine } from "./CardNotices";
import { cardAnswers, cardState, type CardState } from "./cardState";
import { MoreGlyph } from "./kanbanGlyphs";
import type { KanbanCard as KanbanCardModel } from "./kanbanModel";
import { AskButton, OpenedCard, type CardEditing, type OpenedCardPorts } from "./OpenedCard";
import type { RemoteAgentView } from "./RemoteAgents";
import type { RemoteCard } from "./remoteFeed";
import { ProgressCapsule, StageChain, StateDot, StillDot } from "./StageChain";
import type { StageDrafts } from "./stageDrafts";
import { TaskHoldEditor } from "./TaskHoldEditor";
import { SpendFlap, SpendTokens, useSpendFlap } from "./TaskSpendFlap";
import { useTaskSpend } from "./taskSpendSummaries";

/*
 * One card of the kanban board, the "Stage chain" variant
 * (docs/design/board-rewrite/README.md). Closed, it says two things: the
 * title and the chain of stages, with the card's one dot on the place the
 * lane has reached and the state written there. The only control at rest is
 * «Answer», and only while the operator owes one; the ⋯ rides the card's top
 * edge under the pointer or the focus. A press on the title or the body opens
 * the card in place. Opened, it reads from what a returning person needs
 * first to the technical details, folded at the end.
 */

export { TASK_COLOR_HEX };

export function resurfaceText(t: TFunction, reason: GroupResurfaceReason): string {
  return t(`kanban.resurfaced.${reason.kind}`);
}

export function statusLabel(t: TFunction, status: TaskStatus): string {
  return t(`kanban.status.${status}`);
}

export interface KanbanCardProps extends CardEditing, OpenedCardPorts {
  card: KanbanCardModel;
  status: TaskStatus;
  pending: boolean;
  collapsed: boolean;
  nowMs: number;
  /** The waiting reason and its return, edited on the card. */
  holdEditing?: boolean;
  onSaveHold?: (card: KanbanCardModel, hold: Partial<TaskHold> | null) => void;
  onCancelHold?: () => void;
  remoteAgents?: readonly RemoteAgentView[];
  /** The task runs on another linked machine: the card takes the remote look, draws that machine's lanes and says where to manage it. */
  remote?: RemoteCard | null;
  onToggleCollapsed: (id: string) => void;
  onCardMenu: (card: KanbanCardModel, anchor: HTMLElement) => void;
  onKey: (card: KanbanCardModel, event: React.KeyboardEvent<HTMLElement>) => void;
  onPointerDown: (card: KanbanCardModel, event: React.PointerEvent<HTMLElement>) => void;
  drafts: StageDrafts;
  /** «Ask» attached this task's chip: the board confirms it where the press was. */
  onAsked?: (project: string, chip: TaskChip) => void;
  /** Cross-project Overview (#1820): display name per project key. Absent on a project's own board, where every card is that project's. */
  projectNames?: Readonly<Record<string, string>> | null;
  /** The card's project label opens that project's own board. */
  onOpenProject?: (project: string) => void;
  /** «Answer»: the question's form, the conversation or the lane's menu, by what the state names. */
  onAnswerCard?: (card: KanbanCardModel, state: CardState, anchor: HTMLElement) => void;
  /** The project's seat conversations: the news names their answers the orchestrator's. */
  seatConversationIds?: readonly string[];
  /** Drafts made from a conversation the card holds: the one being made, and Start on a draft lane. */
  conversationDrafts?: ConversationDrafts;
}

/** Inside a narrow card, for the tokens beside the chain's first line. */
const NARROW_PX = 194;

const isLane = (state: CardState | null) => (state?.subject.kind === "lane" ? state.subject.lane : null);

/* A press on these does its own thing and never opens or closes the card. */
const OWN_PRESS = "button, a, input, textarea, select, summary, label, [role='button'], [data-card-still]";

export const KanbanCard = memo(function KanbanCard(props: KanbanCardProps) {
  const { card, status, pending, collapsed, nowMs, editing } = props;
  const { t, locale } = useLocale();
  const { task } = card;
  const ref = useRef<HTMLElement>(null);
  const flap = useSpendFlap(ref);
  const remote = task ? props.remote ?? null : null;
  const spend = useTaskSpend(task && !remote ? task.id : null);
  const links = useWorkLinks();
  const title = card.titlePending ? t("kanban.untitled") : card.title;
  const toggle = () => props.onToggleCollapsed(card.id);

  /* Who has the card now, and the words for it. */
  const state = cardState(card, nowMs / 1000);
  const words = { t, locale, nowMs, prOf: (id: string) => links.of({ kind: "pipeline", id })?.links.find((link) => link.kind === "pr")?.number ?? null };
  const face = cardFace(words, card, state);
  const dot = <StateDot doing={face.doing} title={title} facts={face.facts} />;
  const capsule = <ProgressCapsule progress={task?.progress} title={title} nowMs={nowMs} />;
  const lane = isLane(state);
  const asked = lane?.answer === "question";
  const answer = cardAnswers(state) && props.onAnswerCard ? (
    <button
      type="button"
      className="bc-answer"
      data-card-answer={state!.subject.kind}
      aria-haspopup={lane && !asked ? "menu" : undefined}
      aria-label={t("cardState.answerAria", { title })}
      onClick={(event) => props.onAnswerCard!(card, state!, event.currentTarget)}
    >
      {t("cardState.answer")}
    </button>
  ) : null;
  /* The task runs on another machine: the lane that machine sent says how it stands, and nothing is said without one. */
  const away = remote ? remoteFace(words, remote, title) : null;
  const plain = face.line === null || (remote && !answer) ? null : (
    <div className="bc-plain" data-card-line=""><span className="bc-marks">{dot}{capsule}</span><span className="bc-say">{face.line}</span>{answer}</div>
  );

  const aria = cardLabel(t, { card, status, title, folded: collapsed, host: remote?.host ?? null });
  /* A task's card always has its ⋯; one with no task has it while it holds a flag to clear or restore, or a pipeline to act on. */
  const hasMenu = Boolean(task) || card.reasons.length > 0 || card.cleared.length > 0 || card.pipelines.length > 0;
  const projectName = props.projectNames?.[card.project] ?? null;
  const openLanes = card.pipelines.filter(({ pipeline }) => !pipelineEnded(pipeline)).length;
  const others = face.lane ? openLanes - (pipelineEnded(face.lane.summary.pipeline) ? 0 : 1) : 0;
  const hex = card.color ? TASK_COLOR_HEX[card.color] : null;
  return (
    <article
      ref={ref}
      className={`card${status === "done" ? " done" : ""} ${status === "assigned" ? "work" : "shelf"}${collapsed ? " folded" : ""}${!collapsed && card.drafts.length ? " has-reader" : ""}${remote ? " remote remote-surface" : ""}`}
      data-id={card.id}
      data-kanban-card={card.id}
      data-doing={face.doing}
      data-remote={remote?.install}
      data-pending={pending ? "1" : "0"}
      data-collapsed={collapsed ? "1" : "0"}
      data-color={card.color ?? "none"}
      data-attention={card.motion.key === "needs-you" ? "needs" : undefined}
      data-protected={card.holdsSeat ? "1" : undefined}
      data-spending={flap.open ? "" : undefined}
      style={hex ? ({ "--label": hex } as React.CSSProperties) : undefined}
      tabIndex={0}
      aria-label={aria}
      onKeyDown={(event) => props.onKey(card, event)}
      onPointerDown={(event) => props.onPointerDown(card, event)}
      onClick={(event) => {
        if ((event.target as Element).closest(OWN_PRESS) || window.getSelection()?.isCollapsed === false) return;
        toggle();
      }}
      onContextMenu={(event) => {
        const more = hasMenu ? event.currentTarget.querySelector<HTMLElement>("[data-menu]") : null;
        if (!more || (event.target as Element).closest("a, input, textarea")) return;
        event.preventDefault();
        props.onCardMenu(card, more);
      }}
    >
      {hex ? <span className="label" aria-hidden /> : null}
      <span className="saving" aria-hidden />
      {hasMenu ? (
        <button type="button" className="bc-more" data-menu={card.id} aria-haspopup="menu" aria-expanded={false} aria-label={t("kanban.cardActions", { title })} onClick={(event) => props.onCardMenu(card, event.currentTarget)}><MoreGlyph /></button>
      ) : null}
      {projectName ? (
        <button type="button" className="bc-kicker" data-project-chip={card.project} title={t("kanban.openProjectBoard", { project: projectName })} aria-label={t("kanban.openProjectBoard", { project: projectName })} onClick={() => props.onOpenProject?.(card.project)}>{projectName}</button>
      ) : null}
      {task ? null : <span className="bc-kicker" data-origin={card.origin}>{t(`kanban.origin.${card.origin}`)}</span>}
      <div className="bc-face">
        {editing?.field === "title" ? (
          <CardInlineText field="title" draft={editing.draft} onDraft={(draft) => props.onEditDraft(card.id, draft)} onCommit={() => props.onCommitEdit(card.id)} onCancel={() => props.onCancelEdit(card.id)} />
        ) : (
          <h3 className={`bc-title${card.titlePending ? " pending" : ""}`}>
            {card.icon ? <TaskIcon icon={card.icon} title={title} size={14} /> : null}
            <button type="button" className="title-trigger" aria-expanded={!collapsed} title={title.length > 80 ? title : undefined} onClick={toggle}>{title}</button>
          </h3>
        )}
        {spend && task ? <SpendTokens taskId={task.id} summary={spend} flap={flap} place={collapsed && (tokensRoom(t, face, spend, locale) ?? Infinity) <= NARROW_PX ? "chain" : "foot"} /> : null}
        {collapsed ? (
          <div className="bc-state">
            {plain}
            {away ? <StageChain lane={away} dot={<StillDot doing={away.doing} />} capsule={answer ? null : capsule} /> : null}
            {remote ? <RemoteLine remote={remote} /> : null}
            {/* One stage the card's own line has already spoken for adds nothing. */}
            {face.lane && (face.lane.line || face.lane.places.length > 1) ? <StageChain lane={face.lane} dot={plain ? <StillDot doing={face.lane.doing} /> : dot} capsule={plain ? null : capsule} answer={plain ? null : answer} onOpenStage={(pipeline, stage) => props.onOpenStage(pipeline, stage, card.id)} /> : null}
            {others > 0 ? <p className="bc-others" data-more-lanes={others}>{t("boardCard.moreLanes", { count: others })}</p> : null}
          </div>
        ) : null}
      </div>
      {card.titlePending && editing?.field !== "title" ? <p className="bc-hint">{t("kanban.namePending")}</p> : null}
      {card.creations?.map((creation) => <PipelineCreationBlock key={creation.id} creation={creation} />)}
      {props.holdEditing && props.onSaveHold && props.onCancelHold ? <TaskHoldEditor hold={task?.hold} onSave={(hold) => props.onSaveHold?.(card, hold)} onCancel={props.onCancelHold} /> : null}
      {collapsed ? null : (
        <OpenedCard {...props} title={title} remote={remote} face={face} words={words} plain={plain} dot={dot} capsule={capsule} answer={answer} asked={asked}
          /* Not on the Overview: cards of several projects stand there and no seat is on screen to take the chip. */
          ask={task && !props.projectNames ? <AskButton card={card} taskId={task.id} title={title} onAsked={props.onAsked} /> : null} />
      )}
      {flap.open && spend && task ? <SpendFlap taskId={task.id} summary={spend} /> : null}
    </article>
  );
});
