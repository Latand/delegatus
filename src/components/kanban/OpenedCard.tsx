"use client";

import { MessageCircleQuestion } from "lucide-react";
import type { ReactNode } from "react";

import { needLabel } from "@/components/attention/decision";
import { rowStateWord } from "@/components/mobile/mobileBoardModel";
import { isSeatTickNotice } from "@/components/orchestrator/openSeatTick";
import { useTaskChipAttached, useTaskChipsFull, type TaskChip } from "@/components/orchestrator/taskChips";
import type { ConversationDrafts } from "@/components/pipelines/conversationDraftClient";
import { conversationDraftLane, DraftStartButton, DraftStartNote } from "@/components/pipelines/DraftStageControls";
import { laneQuestion } from "@/components/pipelines/laneQuestion";
import { LaneAnswerDeliveryLine } from "@/components/pipelines/LaneQuestionForm";
import { AnswerReport, UnreviewedNote } from "@/components/pipelines/PipelineBlock";
import { pipelineAnswers, pipelineEnded } from "@/components/pipelines/pipelineBlockModel";
import { CardPrototypeButton } from "@/components/prototypeReview/PrototypeReviewButton";
import { noteShownBesideSummary } from "@/components/tasks/TaskSummaryPanel";
import { cleanTitle } from "@/components/utils";
import type { WorkLinkTarget } from "@/components/workLinks/workLinksContext";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import { taskChipTitle } from "@/lib/selection/selectedContext";
import type { FileEntry } from "@/lib/types";

import { askOrchestratorAboutTask } from "./askOrchestrator";
import { CardFacts, CardSummary, cardNews } from "./CardFacts";
import { laneFace, stopNote, type CardFace, type LaneFace } from "./cardFace";
import { CardInlineText, type CardEditField } from "./CardInlineText";
import { ConversationDraftNotice, EditNotices, SeatTickNoticeButton, UnstartedLaunches } from "./CardNotices";
import { laneState } from "./cardState";
import { CardTechnical } from "./CardTechnical";
import { CardDrafts } from "./KanbanDrafts";
import type { KanbanCard as KanbanCardModel, KanbanMember, KanbanUnstartedLaunch } from "./kanbanModel";
import type { PastAttempt } from "./pipelineGraph";
import type { PipelinePorts } from "./pipelinePorts";
import { stageNames } from "./PipelineSection";
import { RemoteAgents, type RemoteAgentView } from "./RemoteAgents";
import { HostChip, RemoteLanes } from "./RemoteLanes";
import type { RemoteCard } from "./remoteFeed";
import type { StageDrafts } from "./stageDrafts";
import { TaskAgents, type LooseTalk } from "./TaskAgents";
import { taskChronology } from "./taskChronologyModel";
import { TaskStepsLine } from "./TaskStepsLine";

/*
 * An opened card under its title (docs/design/board-rewrite/README.md): the
 * summary, the agents, the news and the pictures, «Ask», and the technical
 * details folded at the end. The desktop card and the phone's draw this one
 * body; what differs between them comes through the ports and the slots.
 */

/** The title, description or details being edited on the card, and what the server said about the last save. */
export interface CardEditing {
  /** The field being edited, with its draft. */
  editing: { field: CardEditField; draft: string } | null;
  /** A save the server refused: the draft is kept for Retry. */
  failedEdit: { field: CardEditField; draft: string; message: string } | null;
  /** Text an agent wrote to the field being edited, offered beside the draft. */
  incomingEdit: { field: CardEditField; value: string } | null;
  onEditDraft: (cardId: string, draft: string) => void;
  onCommitEdit: (cardId: string) => void;
  onCancelEdit: (cardId: string) => void;
  onRetryEdit: (cardId: string) => void;
  onDiscardEdit: (cardId: string) => void;
  onUseTheirs: (cardId: string) => void;
  onKeepMine: (cardId: string) => void;
}

/** Where the opened card's rows lead. */
export interface OpenedCardPorts {
  onOpenMember: (file: FileEntry) => void;
  /** Every conversation of the task: the desktop's large window, the phone's task screen. */
  onOpenTalks: (card: KanbanCardModel) => void;
  onOpenStage: (pipeline: Pipeline, stage: PipelineStage, cardId: string) => void;
  onFocusCard: (cardId: string) => void;
  onOpenConversations: () => void;
  onStartEdit: (card: KanbanCardModel, field: CardEditField) => void;
  onHide: (card: KanbanCardModel) => void;
  /** Opens the conversation an earlier attempt or review round kept. */
  onOpenAttempt: (conversation: PastAttempt["conversation"]) => void;
  /** Dismisses launches of this task that did not start: one row's, or all of them. Absent, the rows still say so and offer nothing. */
  onDismissLaunch?: (card: KanbanCardModel, launches: readonly KanbanUnstartedLaunch[]) => void;
  /** One pipeline's full list of actions, from its row in the technical details. */
  onPipelineMenu: (cardId: string, pipeline: Pipeline, anchor: HTMLElement) => void;
  /** Every PR and issue link of the task or one of its pipelines, with the attach form (#2059). */
  onWorkLinks?: (target: WorkLinkTarget, anchor: HTMLElement) => void;
  pipelinePorts: PipelinePorts;
}

export interface OpenedCardProps extends CardEditing, OpenedCardPorts {
  card: KanbanCardModel;
  title: string;
  nowMs: number;
  /** The state in words, as the closed card says it. */
  face: CardFace;
  words: Parameters<typeof laneFace>[0];
  /** The card's own state line, where the chain does not tell it. */
  plain: ReactNode;
  dot: ReactNode;
  capsule: ReactNode;
  answer: ReactNode;
  /** A stage asks and its form stands here, so no button repeats it. */
  asked: boolean;
  remote: RemoteCard | null;
  remoteAgents?: readonly RemoteAgentView[];
  /** «Ask about this task», where a seat can take it. */
  ask: ReactNode;
  /** The estimate in words, for a board whose dot opens no facts. */
  progress?: string | null;
  /** The project's seat conversations: the news names their answers the orchestrator's. */
  seatConversationIds?: readonly string[];
  /** Drafts made from a conversation the card holds: the one being made, and Start on a draft lane. */
  conversationDrafts?: ConversationDrafts;
  drafts?: StageDrafts;
}

function talkOf(t: TFunction, card: KanbanCardModel, member: KanbanMember): LooseTalk {
  const { file } = member;
  const taken = card.task?.assignments.find((entry) => (entry.conversationId && entry.conversationId === file.conversationId) || entry.path === file.path);
  const started = Date.parse(taken?.at ?? "");
  return {
    key: member.key,
    title: cleanTitle(file.title ?? "", 80) || t("kanban.untitledConversation"),
    engine: file.engine,
    state: member.need && member.needsYou ? needLabel(t, member.need) : rowStateWord(t, { key: member.state, activity: member.activity }),
    asks: member.needsYou,
    working: member.working,
    startedMs: Number.isFinite(started) ? started : null,
    endedMs: member.working ? null : file.mtime * 1000,
    file,
  };
}

/** Everything under the title of an opened card, from what a returning person reads first to the technical details. */
export function OpenedCard({ title, face, words, plain, dot, capsule, answer, asked, remote, ask, progress = null, ...props }: OpenedCardProps) {
  const { card, editing, failedEdit, incomingEdit, nowMs } = props;
  const { t } = useLocale();
  const { task } = card;
  const pipelines = card.pipelines.map((summary) => summary.pipeline);
  const lead = face.lane;
  const ended = (lane: LaneFace) => pipelineEnded(lane.summary.pipeline);
  /* The answer form under the chain asks the question in full, so the line above it only says whose turn it is. */
  const asks = (lane: LaneFace): LaneFace => (laneQuestion(lane.summary.pipeline) && laneState(lane.summary.pipeline).owner === "you" ? { ...lane, line: t("cardState.you.plain") } : lane);
  const lanes = card.pipelines
    .map((summary) => asks(summary === lead?.summary ? lead : laneFace(words, summary)))
    .sort((a, b) => Number(ended(a)) - Number(ended(b)));
  const entries = taskChronology({ taskCreatedAt: task?.createdAt ?? null, pipelines, past: card.past, cleared: card.cleared, seatConversationIds: props.seatConversationIds ?? [] });
  /* A note the state line already says is no news. */
  const said = lead ? stopNote(task, laneState(lead.summary.pipeline)) : null;
  const { news, routine } = cardNews(entries, said ? undefined : noteShownBesideSummary(task?.note, task?.summary));
  const store = props.conversationDrafts;
  /* What a lane asks of the operator, or offers, under its own stages. */
  const under = (pipeline: Pipeline) => {
    const names = stageNames(t, pipeline);
    const nameOf = (stage: PipelineStage) => names.get(stage.id) ?? stage.id;
    const yours = laneState(pipeline).owner === "you";
    /* The state line already gives a stopped merge's reason. */
    const stopped = pipelineAnswers(pipeline, nameOf);
    const answers = stopped && (yours || stopped.kind !== "merge") ? stopped : null;
    const leads = pipeline.id === lead?.summary.pipeline.id && !plain;
    const drafts = props.drafts;
    const draft = store && drafts && conversationDraftLane(pipeline);
    return <>
      {answers ? <div className="bc-asked" data-answer={answers.kind}><AnswerReport pipeline={pipeline} answers={answers} names={names} nameOf={nameOf} reason={yours} ports={props.pipelinePorts} />{leads && !asked ? answer : null}</div> : <LaneAnswerDeliveryLine pipeline={pipeline} nameOf={(id) => names.get(id) ?? id} />}
      {draft ? <div className="bc-asked">
        <DraftStartButton pipeline={pipeline} title={title} store={store} drafts={drafts} ports={props.pipelinePorts} variant="board" />
        <DraftStartNote pipeline={pipeline} store={store} drafts={drafts} ports={props.pipelinePorts} variant="board" />
      </div> : null}
      <UnreviewedNote pipeline={pipeline} />
    </>;
  };
  const resurfaced = task && !card.hide.hidden ? card.hide.resurfaced : null;
  return (
    <div className="bc-open" data-card-still="">
      {plain}
      {editing?.field === "description" ? (
        <CardInlineText field="description" draft={editing.draft} onDraft={(draft) => props.onEditDraft(card.id, draft)} onCommit={() => props.onCommitEdit(card.id)} onCancel={() => props.onCancelEdit(card.id)} />
      ) : null}
      <EditNotices cardId={card.id} failed={failedEdit} incoming={incomingEdit} onRetry={props.onRetryEdit} onDiscard={props.onDiscardEdit} onUseTheirs={props.onUseTheirs} onKeepMine={props.onKeepMine} onCommit={props.onCommitEdit} />
      {task?.summary ? <CardSummary summary={task.summary} /> : card.description && editing?.field !== "description" ? (
        task ? <button type="button" className="bc-text" data-describe={card.id} aria-label={t("kanban.editDescription")} onClick={() => props.onStartEdit(card, "description")}>{card.description}</button> : <p className="bc-text">{card.description}</p>
      ) : null}
      {task && isSeatTickNotice(task.text) ? <SeatTickNoticeButton project={card.project} /> : null}
      <TaskAgents
        lanes={lanes}
        open={lanes.filter((lane) => !ended(lane)).length}
        talks={card.members.filter((member) => member.stage === null).map((member) => talkOf(t, card, member))}
        conversations={card.conversations}
        lead={lead && !plain ? { pipelineId: lead.summary.pipeline.id, dot, capsule } : null}
        under={under}
        onOpenStage={(pipeline, stage) => props.onOpenStage(pipeline, stage, card.id)}
        onOpenTalk={props.onOpenMember}
        onOpenAll={() => props.onOpenTalks(card)}
      />
      {remote ? <><RemoteLanes remote={remote} title={title} nowMs={nowMs} /><HostChip remote={remote} /></> : null}
      {props.remoteAgents?.length ? <RemoteAgents rows={props.remoteAgents} nowMs={nowMs} /> : null}
      <CardFacts taskId={task?.id ?? null} title={title} news={news} steps={card.stepSummary ? <TaskStepsLine summary={card.stepSummary} /> : null} pipelines={pipelines} files={card.members.map((member) => member.file)} filesAvailable={!remote && pipelines.length > 0} nowMs={nowMs} />
      {card.unstarted.length ? <UnstartedLaunches card={card} title={title} nowMs={nowMs} onOpen={props.onOpenMember} onDismiss={props.onDismissLaunch} /> : null}
      {task && store ? <ConversationDraftNotice store={store} taskId={task.id} /> : null}
      <CardDrafts ids={card.drafts} />
      {resurfaced ? (
        <div className="notice info resurfaced" role="status" data-resurfaced={resurfaced.kind}>
          <span className="msg">{t("kanban.resurfacedLine", { reason: t(`kanban.resurfaced.${resurfaced.kind}`) })}</span>
          {card.holdsSeat ? null : <button type="button" onClick={() => props.onHide(card)}>{t("kanban.hideAgain")}</button>}
        </div>
      ) : null}
      {task ? (
        <div className="bc-foot">
          {ask}
          <CardPrototypeButton task={task} title={title} />
        </div>
      ) : null}
      <CardTechnical card={card} title={title} routine={routine} progress={progress} lead={lead?.summary.pipeline ?? null} editing={editing} nowMs={nowMs}
        onStartEdit={props.onStartEdit} onEditDraft={props.onEditDraft} onCommitEdit={props.onCommitEdit} onCancelEdit={props.onCancelEdit}
        onWorkLinks={props.onWorkLinks} onPipelineMenu={props.onPipelineMenu} onOpenAttempt={props.onOpenAttempt} onFocusCard={props.onFocusCard} onOpenConversations={props.onOpenConversations} />
    </div>
  );
}

/** «Ask about this task» puts the task into the orchestrator's composer as a chip; it stays pressed while the chip is there, so the card says it took even when the seat is out of sight. */
export function AskButton({ card, taskId, title, onAsked, onAsk }: {
  card: KanbanCardModel;
  taskId: string;
  title: string;
  onAsked?: (project: string, chip: TaskChip) => void;
  /** The phone's way: the seat's conversation is a screen of its own, so asking goes there. */
  onAsk?: () => void;
}) {
  const { t } = useLocale();
  const { project } = card;
  const attached = useTaskChipAttached(project, taskId);
  /* The wire carries a bounded list: a card not yet attached cannot join a full one. */
  const full = useTaskChipsFull(project) && !attached;
  return (
    <button
      type="button"
      className="bc-ask"
      data-ask-orchestrator={card.id}
      aria-pressed={attached}
      aria-label={t("taskChip.askAria", { title })}
      title={t(attached ? "taskChip.askOnHint" : full ? "taskChip.full" : "taskChip.askHint")}
      disabled={full}
      onClick={(event) => onAsk ? onAsk() : askOrchestratorAboutTask(event.currentTarget.closest<HTMLElement>(".card"), project, { id: taskId, title: taskChipTitle(title), color: card.color, icon: card.icon }, attached, (chip) => onAsked?.(project, chip))}
    >
      <MessageCircleQuestion aria-hidden />{t("boardCard.ask")}
    </button>
  );
}
