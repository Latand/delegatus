"use client";

import { MessageCircleQuestion } from "lucide-react";
import { memo, useRef, type ReactNode } from "react";

import { needLabel } from "@/components/attention/decision";
import type { NeedReason } from "@/components/attention/needReason";
import { rowStateWord } from "@/components/mobile/mobileBoardModel";
import { isSeatTickNotice } from "@/components/orchestrator/openSeatTick";
import { useTaskChipAttached, useTaskChipsFull, type TaskChip } from "@/components/orchestrator/taskChips";
import { conversationDraftLane, DraftStartButton, DraftStartNote } from "@/components/pipelines/DraftStageControls";
import type { ConversationDrafts } from "@/components/pipelines/conversationDraftClient";
import { laneQuestion } from "@/components/pipelines/laneQuestion";
import { LaneAnswerDeliveryLine } from "@/components/pipelines/LaneQuestionForm";
import { AnswerReport, PipelineCreationBlock, UnreviewedNote } from "@/components/pipelines/PipelineBlock";
import { pipelineAnswers, pipelineEnded } from "@/components/pipelines/pipelineBlockModel";
import { CardPrototypeButton } from "@/components/prototypeReview/PrototypeReviewButton";
import { TaskIcon } from "@/components/tasks/TaskIcon";
import { TASK_COLOR_HEX } from "@/components/tasks/taskColorHex";
import { noteShownBesideSummary } from "@/components/tasks/TaskSummaryPanel";
import { useWorkLinks, type WorkLinkTarget } from "@/components/workLinks/workLinksContext";
import { cleanTitle } from "@/components/utils";
import { compact } from "@/components/activity/tokenParts";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import { taskChipTitle } from "@/lib/selection/selectedContext";
import type { TaskSpendSummary } from "@/lib/activity/taskLimitSpendTypes";
import type { GroupResurfaceReason } from "@/lib/tasks/groupHide";
import type { TaskHold, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { askOrchestratorAboutTask } from "./askOrchestrator";
import { CardFacts, CardSummary, cardNews } from "./CardFacts";
import { cardFace, haltName, laneFace, stopNote, type CardFace, type LaneFace } from "./cardFace";
import { CardInlineText, type CardEditField } from "./CardInlineText";
import { ConversationDraftNotice, EditNotices, SeatTickNoticeButton, UnstartedLaunches } from "./CardNotices";
import { cardAnswers, cardState, laneState, type CardState } from "./cardState";
import { CardTechnical } from "./CardTechnical";
import { CardDrafts } from "./KanbanDrafts";
import { MoreGlyph } from "./kanbanGlyphs";
import type { KanbanCard as KanbanCardModel, KanbanMember, KanbanUnstartedLaunch } from "./kanbanModel";
import type { PastAttempt } from "./pipelineGraph";
import type { PipelinePorts } from "./pipelinePorts";
import { stageNames } from "./PipelineSection";
import { RemoteAgents, type RemoteAgentView } from "./RemoteAgents";
import { HostChip, RemoteLanes, useManagedOnText } from "./RemoteLanes";
import type { RemoteCard } from "./remoteFeed";
import { ProgressCapsule, StageChain, StateDot, StillDot } from "./StageChain";
import type { StageDrafts } from "./stageDrafts";
import { TaskAgents, type LooseTalk } from "./TaskAgents";
import { taskChronology } from "./taskChronologyModel";
import { TaskHoldEditor } from "./TaskHoldEditor";
import { SpendFlap, SpendTokens, useSpendFlap } from "./TaskSpendFlap";
import { useTaskSpend } from "./taskSpendSummaries";
import { TaskStepsLine } from "./TaskStepsLine";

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

export interface KanbanCardProps {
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
  onOpenMember: (file: FileEntry) => void;
  /** Every conversation of the task in the large window. */
  onOpenTalks: (card: KanbanCardModel) => void;
  onOpenStage: (pipeline: Pipeline, stage: PipelineStage, cardId: string) => void;
  onFocusCard: (cardId: string) => void;
  onOpenConversations: () => void;
  /** The title, description or details being edited on this card, with its draft. */
  editing: { field: CardEditField; draft: string } | null;
  /** A save the server refused: the draft is kept for Retry. */
  failedEdit: { field: CardEditField; draft: string; message: string } | null;
  /** Text an agent wrote to the field being edited, offered beside the draft. */
  incomingEdit: { field: CardEditField; value: string } | null;
  onStartEdit: (card: KanbanCardModel, field: CardEditField) => void;
  onEditDraft: (cardId: string, draft: string) => void;
  onCommitEdit: (cardId: string) => void;
  onCancelEdit: (cardId: string) => void;
  onRetryEdit: (cardId: string) => void;
  onDiscardEdit: (cardId: string) => void;
  onUseTheirs: (cardId: string) => void;
  onKeepMine: (cardId: string) => void;
  onHide: (card: KanbanCardModel) => void;
  /** Opens the conversation an earlier attempt or review round kept. */
  onOpenAttempt: (conversation: PastAttempt["conversation"]) => void;
  /** Dismisses launches of this task that did not start: one row's, or all of them. Absent, the rows still say so and offer nothing. */
  onDismissLaunch?: (card: KanbanCardModel, launches: readonly KanbanUnstartedLaunch[]) => void;
  drafts: StageDrafts;
  pipelinePorts: PipelinePorts;
  /** One pipeline's full list of actions, from its row in the technical details. */
  onPipelineMenu: (cardId: string, pipeline: Pipeline, anchor: HTMLElement) => void;
  /** «Ask» attached this task's chip: the board confirms it where the press was. */
  onAsked?: (project: string, chip: TaskChip) => void;
  /** Cross-project Overview (#1820): display name per project key. Absent on a project's own board, where every card is that project's. */
  projectNames?: Readonly<Record<string, string>> | null;
  /** The card's project label opens that project's own board. */
  onOpenProject?: (project: string) => void;
  /** Every PR and issue link of the task or one of its pipelines, with the attach form (#2059). */
  onWorkLinks?: (target: WorkLinkTarget, anchor: HTMLElement) => void;
  /** «Answer»: the question's form, the conversation or the lane's menu, by what the state names. */
  onAnswerCard?: (card: KanbanCardModel, state: CardState, anchor: HTMLElement) => void;
  /** The project's seat conversations: the news names their answers the orchestrator's. */
  seatConversationIds?: readonly string[];
  /** Drafts made from a conversation the card holds: the one being made, and Start on a draft lane. */
  conversationDrafts?: ConversationDrafts;
}

/** The card's reason, for its label: the oldest one's, and how many more there are. */
function reasonsText(t: TFunction, reasons: readonly NeedReason[]): string {
  const first = needLabel(t, reasons[0]!);
  return reasons.length > 1 ? `${first} ${t("needs.more", { count: reasons.length - 1 })}` : first;
}

const isLane = (state: CardState | null) => (state?.subject.kind === "lane" ? state.subject.lane : null);

/* A narrow card's tokens stand beside the chain's first line where it leaves
   them room, else on a line of their own. The first line's words are known
   here, so nothing is measured. */
const NARROW_PX = 194;
const CHAR_PX = 6.6;

function tokensPlace(t: TFunction, face: CardFace, spend: TaskSpendSummary, locale: Parameters<typeof compact>[1]): "chain" | "foot" {
  if (!face.lane || face.line) return "foot";
  const { places, summary } = face.lane;
  const past = places.filter((place) => place.at === "past");
  const here = places.find((place) => place.at === "here");
  const names = stageNames(t, summary.pipeline);
  const nameOf = (place: (typeof places)[number]) => (place.chip ? names.get(place.chip.stage.id) ?? place.chip.stage.id : haltName(t, place));
  const first = !here ? t("boardCard.stages", { count: past.length }) : past.length > 1 ? t("boardCard.passed", { count: past.length }) : nameOf(past[0] ?? here);
  const tokens = spend.providers.reduce((sum, provider) => sum + 26 + compact(provider.tokens, locale).length * CHAR_PX, 0);
  return 18 + first.length * CHAR_PX + (past.length ? 0 : 60) + tokens <= NARROW_PX ? "chain" : "foot";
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

/** Where a remote card's work is managed, and how fresh its picture is. */
function RemoteLine({ remote }: { remote: RemoteCard }) {
  const { label, hint } = useManagedOnText(remote);
  return <p className="bc-plain" data-remote-line="" title={hint}><StillDot doing="wait" /><span>{label}</span></p>;
}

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
  const plain = face.line === null ? null : (
    <div className="bc-plain" data-card-line=""><span className="bc-marks">{dot}{capsule}</span><span className="bc-say">{face.line}</span>{answer}</div>
  );

  /* A card that waits with no reason of its own waits on its prototype review. */
  const reasons = card.reasons.length ? reasonsText(t, card.reasons) : !card.needsYou ? "" : t(task?.prototypeReview?.asks === "questions" ? "proto.notice.questions" : "proto.notice.ready");
  const aria = [title, statusLabel(t, status), card.working ? t("kanban.activityWorking", { count: card.working }) : "", reasons, collapsed ? t("kanban.collapsed") : "", remote ? t("kanban.remote.hint", { host: remote.host }) : "", card.holdsSeat ? t("kanban.staysOnBoard") : ""].filter(Boolean).join(", ");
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
        {spend && task ? <SpendTokens taskId={task.id} summary={spend} flap={flap} place={collapsed ? tokensPlace(t, face, spend, locale) : "foot"} /> : null}
        {collapsed ? (
          <div className="bc-state">
            {plain}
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
      {collapsed ? null : <OpenedCard {...props} title={title} remote={remote} face={face} words={words} plain={plain} dot={dot} capsule={capsule} answer={answer} asked={asked} />}
      {flap.open && spend && task ? <SpendFlap taskId={task.id} summary={spend} /> : null}
    </article>
  );
});

/** Everything under the title of an opened card, from what a returning person reads first to the technical details. */
function OpenedCard({ title, face, words, plain, dot, capsule, answer, asked, remote, ...props }: KanbanCardProps & {
  title: string;
  face: CardFace;
  words: Parameters<typeof laneFace>[0];
  plain: ReactNode;
  dot: ReactNode;
  capsule: ReactNode;
  answer: ReactNode;
  asked: boolean;
}) {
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
    const draft = store && conversationDraftLane(pipeline);
    return <>
      {answers ? <div className="bc-asked" data-answer={answers.kind}><AnswerReport pipeline={pipeline} answers={answers} names={names} nameOf={nameOf} reason={yours} ports={props.pipelinePorts} />{leads && !asked ? answer : null}</div> : <LaneAnswerDeliveryLine pipeline={pipeline} nameOf={(id) => names.get(id) ?? id} />}
      {draft ? <div className="bc-asked">
        <DraftStartButton pipeline={pipeline} title={title} store={store} drafts={props.drafts} ports={props.pipelinePorts} variant="board" />
        <DraftStartNote pipeline={pipeline} store={store} drafts={props.drafts} ports={props.pipelinePorts} variant="board" />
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
          <span className="msg">{t("kanban.resurfacedLine", { reason: resurfaceText(t, resurfaced) })}</span>
          {card.holdsSeat ? null : <button type="button" onClick={() => props.onHide(card)}>{t("kanban.hideAgain")}</button>}
        </div>
      ) : null}
      {task ? (
        <div className="bc-foot">
          {/* Not on the Overview: cards of several projects stand there and no seat is on screen to take the chip. */}
          {props.projectNames ? null : <AskButton card={card} taskId={task.id} title={title} onAsked={props.onAsked} />}
          <CardPrototypeButton task={task} title={title} />
        </div>
      ) : null}
      <CardTechnical card={card} title={title} routine={routine} lead={lead?.summary.pipeline ?? null} editing={editing} nowMs={nowMs}
        onStartEdit={props.onStartEdit} onEditDraft={props.onEditDraft} onCommitEdit={props.onCommitEdit} onCancelEdit={props.onCancelEdit}
        onWorkLinks={props.onWorkLinks} onPipelineMenu={props.onPipelineMenu} onOpenAttempt={props.onOpenAttempt} onFocusCard={props.onFocusCard} onOpenConversations={props.onOpenConversations} />
    </div>
  );
}

/** «Ask about this task» puts the task into the orchestrator's composer as a chip; it stays pressed while the chip is there, so the card says it took even when the seat is out of sight. */
function AskButton({ card, taskId, title, onAsked }: { card: KanbanCardModel; taskId: string; title: string; onAsked?: (project: string, chip: TaskChip) => void }) {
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
      onClick={(event) => askOrchestratorAboutTask(event.currentTarget.closest<HTMLElement>(".card"), project, { id: taskId, title: taskChipTitle(title), color: card.color, icon: card.icon }, attached, (chip) => onAsked?.(project, chip))}
    >
      <MessageCircleQuestion aria-hidden />{t("boardCard.ask")}
    </button>
  );
}
