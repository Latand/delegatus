"use client";

import { CardStatusBadge } from "@/components/CardStatusBadge";
import { rowStateWord } from "@/components/mobile/mobileBoardModel";

import { Bot, Flag } from "lucide-react";
import { memo, useMemo, useRef, useState } from "react";

import { conversationIdentity } from "@/lib/accounts/identity";
import { useLocale, type TFunction } from "@/lib/i18n";
import { taskFinishWaitCount } from "@/lib/pipelines/taskFinish";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import type { GroupResurfaceReason } from "@/lib/tasks/groupHide";
import type { TaskStatus, TaskHold } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { workLinkUrl, type ResolvedWorkLinks } from "@/lib/forge/workLinks";
import { EngineMark } from "@/components/EngineMark";
import { cleanTitle, fmtAge } from "@/components/utils";
import { taskChipTitle } from "@/lib/selection/selectedContext";
import { latestAttempt, stageAttemptPlace, stageCardLabel, stageCardLabelParts, stageLabelTitle } from "@/components/pipelines/pipelineModel";
import { PipelineBlock, PipelineCreationBlock } from "@/components/pipelines/PipelineBlock";
import type { ConversationDrafts } from "@/components/pipelines/conversationDraftClient";
import { conversationDraftLane, DraftStartButton, DraftStartNote } from "@/components/pipelines/DraftStageControls";
import { conversationRefusalText, useConversationDraftAttempt, useDroppedFocus } from "@/components/pipelines/useConversationDraft";
import { laneMergeUnsettled } from "@/components/pipelines/pipelineBlockModel";
import { needLabel } from "@/components/attention/decision";
import type { NeedReason } from "@/components/attention/needReason";

import { CardAlbumButton } from "@/components/taskAlbum/AlbumButton";
import { CardPrototypeButton } from "@/components/prototypeReview/PrototypeReviewButton";
import { TaskIcon } from "@/components/tasks/TaskIcon";
import { TASK_COLOR_HEX } from "@/components/tasks/taskColorHex";
import { WorkLinkRow } from "@/components/workLinks/WorkLinkChips";
import { useWorkLinks, type WorkLinkTarget } from "@/components/workLinks/workLinksContext";

import { TaskHoldEditor } from "./TaskHoldEditor";
import { TaskMotionLine } from "./TaskMotionLine";
import { TaskStepsLine } from "./TaskStepsLine";
import { isSeatTickNotice, requestSeatTickPanel } from "@/components/orchestrator/openSeatTick";
import { useSeatSignal } from "./kanbanSeatStore";
import { useTaskChipAttached, useTaskChipsFull, type TaskChip } from "@/components/orchestrator/taskChips";
import { askOrchestratorAboutTask } from "./askOrchestrator";
import { TaskStatusNote } from "@/components/tasks/TaskStatusNote";
import { noteShownBesideSummary, TaskSummaryPanel } from "@/components/tasks/TaskSummaryPanel";
import { CardInlineText, withinEdit, type CardEditField } from "./CardInlineText";
import { CardDrafts } from "./KanbanDrafts";
import { TaskReadNotice } from "./FullRecordReader";
import { useTaskRecord } from "@/hooks/useFiles";
import { engineWord } from "./identityMarks";
import { ChevronDown, ChevronRight, CloseGlyph, MoreGlyph, svgProps } from "./kanbanGlyphs";
import { cardAnswers, cardCheckLane, cardState, laneState, type CardState } from "./cardState";
import { laneAnswerItems, stopLinkAnswers, type LaneAnswerItem } from "./laneAnswerMenu";
import { CardStateLine, PriorityMark } from "./CardStateLine";
import { TaskSpendMarks } from "./TaskSpend";
import type { AgentRef } from "./NativeSubagents";
import { TaskChronology } from "./TaskChronology";
import { hasTaskMeta, TaskMeta } from "./TaskMeta";
import { taskChronology } from "./taskChronologyModel";
import type { KanbanCard as KanbanCardModel, KanbanMember, KanbanPipeline, KanbanUnstartedLaunch } from "./kanbanModel";
import { cardWaitsForCpu, PastAttempts, stageNames } from "./PipelineSection";
import type { PastAttempt } from "./pipelineGraph";
import type { PipelinePorts } from "./pipelinePorts";
import { RemoteAgents, type RemoteAgentView } from "./RemoteAgents";
import { HostChip, RemoteLanes } from "./RemoteLanes";
import type { RemoteCard } from "./remoteFeed";
import type { StageDrafts } from "./stageDrafts";
import type { PipelineActionKind } from "./stagesModel";

/* One card of the kanban board, in the approved prototype's anatomy
   (`renderCard`) made flat (#2072, docs/design/desktop-flat-cards.md §4,
   variant B): colour label, saving bar, the task's icon (#2102), title and
   tools, the links no lane row draws, description, the collapsed Details row
   carrying the agent's context (#1834), one lane row per pipeline
   (`PipelineBlock` at task density), the conversations as rows, and the
   footer: the age, who is working and how many conversations the card holds.

   The column the card stands in names its status, so the card does not
   repeat it (#2148): status changes from the card's ⋯ ("Move to"), the S key
   or a drag. That ⋯ is the card's one menu: each lane's actions are a group
   in it, and a lane's stage chain is its head row.

   The card is the only frame. A lane is set apart by space, a stage pill
   is an outline with no fill, and a conversation is a row. What the old
   activity line said moved to where it belongs: "needs you" to the amber edge
   and the lane's own state word, the working and conversation counts to the
   footer, and the stages still waiting to their dashed pills.

   A card is closed by default (docs/design/calm-task-cards-build.md §6.1):
   its head, one state line saying who has it and what stopped, «Answer» only
   where the operator owes one, and its top lane's chain with the PR. Opened,
   it keeps everything it shows today without a single answer button, plus
   the task's timeline. The answers, Dismiss and its Undo are the card's ⋯. */

/** Pipelines that have ended: the rows a card folds away once it holds many. */
const ENDED_PIPELINE_STATES: ReadonlySet<string> = new Set(["completed", "closed"]);
/** Rows a card draws in full before the finished ones fold behind their count. */
const PIPELINE_ROWS_BEFORE_FOLD = 3;

/** When a pipeline ended, for the newest-first order of the folded rows. */
function pipelineEndedAtMs(pipeline: Pipeline): number {
  const ended = Date.parse(pipeline.closedAt ?? pipeline.createdAt ?? "");
  return Number.isFinite(ended) ? ended : 0;
}

const LockGlyph = () => <svg {...svgProps}><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>;

export { TASK_COLOR_HEX };

export function resurfaceText(t: TFunction, reason: GroupResurfaceReason): string {
  return t(`kanban.resurfaced.${reason.kind}`);
}

export function statusLabel(t: TFunction, status: TaskStatus): string {
  return t(`kanban.status.${status}`);
}

/** The stages whose latest own attempt's conversation is open in the agent
    window's list (the attempt a node opens, never a lineage-adopted helper),
    or whose first message is. */
function selectedStages(pipeline: Pipeline, readerKeys: readonly string[], drafts: readonly OpenDraftLine[]): Set<string> {
  const open = new Set(readerKeys);
  const selected = new Set<string>(drafts.filter((draft) => draft.pipelineId === pipeline.id).map((draft) => draft.stageId));
  for (const run of pipeline.runs) {
    const attempt = latestAttempt(pipeline, run.stageId);
    const identity = attempt?.conversationId ?? attempt?.agentPath;
    if (identity && open.has(identity)) selected.add(run.stageId);
  }
  return selected;
}

/** A waiting stage of this card whose first message is open in the agent window, as the board encodes it: `pipelineId\tstageId`. */
interface OpenDraftLine {
  pipelineId: string;
  stageId: string;
}

function parseOpenDrafts(encoded: string): OpenDraftLine[] {
  return encoded ? encoded.split("\n").map((line) => {
    const [pipelineId = "", stageId = ""] = line.split("\t");
    return { pipelineId, stageId };
  }) : [];
}

function parseActing(encoded: string): Map<string, PipelineActionKind> {
  return new Map(encoded ? encoded.split("\n").map((line) => line.split("\t") as [string, PipelineActionKind]) : []);
}

function memberRole(t: TFunction, member: KanbanMember): string {
  if (member.stage) return stageCardLabel(t, member.stage.stage, stageAttemptPlace(member.stage.pipeline, member.stage.stage.id, member.file));
  return cleanTitle(member.file.title ?? "", 80) || t("kanban.untitledConversation");
}

const MemberTile = memo(function MemberTile({ member, workspace, open, onOpen }: { member: KanbanMember; workspace: boolean; open: boolean; onOpen: (file: FileEntry) => void }) {
  const { t } = useLocale();
  const role = memberRole(t, member);
  /* A tile that needs the operator names why in its title. */
  const reason = member.needsYou && member.need ? needLabel(t, member.need) : undefined;
  /* A stage's tile sets its attempt apart as a muted suffix that survives the
     name's truncation, and names the role preset only in its tooltip (#1865). */
  const place = member.stage ? stageAttemptPlace(member.stage.pipeline, member.stage.stage.id, member.file) : null;
  const parts = member.stage && place ? stageCardLabelParts(t, member.stage.stage, place) : null;
  const engine = member.file.engine === "claude" || member.file.engine === "codex" || member.file.engine === "antigravity" ? engineWord(member.file.engine) : null;
  const hint = member.stage && place ? stageLabelTitle(t, member.stage.stage, place, engine) : undefined;
  const state = rowStateWord(t, { key: member.state, activity: member.activity });
  const stateClass = member.needsYou ? "needs" : member.working ? "working" : member.state;
  return (
    <button
      type="button"
      role="listitem"
      className={`tile${workspace ? "" : " fill"}${member.working ? " working" : ""}${member.needsYou ? " needs" : ""}${open ? " open" : ""}`}
      data-member={member.file.path}
      data-member-open={open ? "" : undefined}
      title={reason}
      aria-label={t("kanban.openMember", { role, state })}
      onClick={() => onOpen(member.file)}
    >
      <span className="row">
        <EngineMark engine={member.file.engine} size={12} className="engine" label={member.file.engine} working={member.working} />
        <span className="role" title={hint}>{parts ? parts.name : role}</span>
        {parts && parts.attempt !== null ? <span className="attempt"> · {parts.attempt}</span> : null}
        {member.file.agentActivity && member.file.proc === "running" ? <CardStatusBadge file={member.file} /> : <span className={`state ${stateClass}`}>{state}</span>}
      </span>
      {member.latest ? <span className="latest">{member.latest}</span> : null}
      <span className="age">{fmtAge(member.file.mtime)}</span>
    </button>
  );
});

export interface KanbanCardProps {
  holdEditing?: boolean;
  onSaveHold?: (card: KanbanCardModel, hold: Partial<TaskHold> | null) => void;
  onCancelHold?: () => void;
  remoteAgents?: readonly RemoteAgentView[];
  /** The task runs on another linked machine: the card takes the remote
      look, draws that machine's lanes, and says where to manage it. */
  remote?: RemoteCard | null;
  card: KanbanCardModel;
  status: TaskStatus;
  pending: boolean;
  collapsed: boolean;
  nowMs: number;
  onToggleCollapsed: (id: string) => void;
  onCardMenu: (card: KanbanCardModel, anchor: HTMLElement) => void;
  onKey: (card: KanbanCardModel, event: React.KeyboardEvent<HTMLElement>) => void;
  onPointerDown: (card: KanbanCardModel, event: React.PointerEvent<HTMLElement>) => void;
  onOpenMember: (file: FileEntry) => void;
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
  /** The icon before the title opens the task icon picker (#2102). Absent,
      the icon is drawn and changes nothing. */
  onIconMenu?: (card: KanbanCardModel, anchor: HTMLElement) => void;
  /** Open the conversation an earlier attempt or review round kept. */
  onOpenAttempt: (conversation: PastAttempt["conversation"]) => void;
  /** Dismiss launches of this task that did not start: one row's, or all of
      them. Absent, the rows still say so and offer nothing. */
  onDismissLaunch?: (card: KanbanCardModel, launches: readonly KanbanUnstartedLaunch[]) => void;
  /** This card's conversations open in the agent window's list, by
      conversation identity, one per line — a string so an unchanged set never
      re-renders the card. The card only marks them; it never hosts one. */
  readerKeys: string;
  /** This card's waiting stages whose first message is open in the agent
      window, one per line (see `OpenDraftLine`). The card only marks them. */
  openDrafts: string;
  /** Pipeline actions this page sent and the server has not answered: `pipelineId\taction` per line. */
  acting: string;
  drafts: StageDrafts;
  pipelinePorts: PipelinePorts;
  onOpenSheet: (cardId: string, pipeline: Pipeline, stageId?: string, options?: { graph?: boolean }) => void;
  onPipelineMenu: (cardId: string, pipeline: Pipeline, anchor: HTMLElement) => void;
  /** A manual answer pressed as a link on a lane's stop entry. */
  onLaneAnswer: (cardId: string, pipeline: Pipeline, answer: LaneAnswerItem) => void;
  /** «+ Agent» in the footer: a draft on this card, seeded with the task's text (K9a). */
  onAddAgent?: (card: KanbanCardModel) => void;
  /** «Ask» attached this task's chip: the board confirms it where the press was. */
  onAsked?: (project: string, chip: TaskChip) => void;
  /** Cross-project Overview (#1820): display name per project key. Cards from
      several projects share the columns there, so each one says which project
      it belongs to. Absent on a project's own board, where every card on
      screen is already that project's. */
  projectNames?: Readonly<Record<string, string>> | null;
  /** The card's project label opens that project's own board. */
  onOpenProject?: (project: string) => void;
  /** Every PR and issue link of the task or one of its pipelines, with the
      attach form (#2059). */
  onWorkLinks?: (target: WorkLinkTarget, anchor: HTMLElement) => void;
  /** «Answer» on a closed card the operator owes an answer: the form, the
      conversation or the lane's menu, by what the state line names. */
  onAnswerCard?: (card: KanbanCardModel, state: CardState, anchor: HTMLElement) => void;
  /** The project's seat conversations: the timeline names their answers the orchestrator's. */
  seatConversationIds?: readonly string[];
  /** Drafts made from a conversation the card holds: the one being made, and Start on a draft lane. */
  conversationDrafts?: ConversationDrafts;
}

/** A draft being made from the card's conversation, or the answer that it was not (variant 3). */
function ConversationDraftNotice({ store, taskId }: { store: ConversationDrafts; taskId: string }) {
  const { t } = useLocale();
  const attempt = useConversationDraftAttempt(store, taskId);
  const ref = useRef<HTMLDivElement>(null);
  useDroppedFocus(ref, attempt?.phase ?? null);
  if (!attempt) return null;
  const title = cleanTitle(attempt.source.title, 90);
  if (attempt.phase === "creating") {
    return (
      <div ref={ref} className="draft-notice info" role="status" data-conversation-draft="creating">
        <span className="msg-text">{t("kanban.fromConversation.preparing", { title, branch: attempt.source.branch })}</span>
      </div>
    );
  }
  if (attempt.phase === "checking") {
    return (
      <div ref={ref} className="draft-notice info" role="status" data-conversation-draft="checking">
        <span className="msg-text">{t("kanban.fromConversation.checking", { title })}</span>
      </div>
    );
  }
  if (attempt.phase === "checked" && attempt.checked) {
    /* What the conversation reads now, before anything is posted for it. */
    const checked = attempt.checked;
    return (
      <div ref={ref} className="draft-notice info" role="status" data-conversation-draft="checked">
        <span className="msg-text">{t("kanban.fromConversation.checked", { title, branch: attempt.source.branch })}</span>
        <span className="acts">
          <button type="button" data-conversation-draft-create="" onClick={() => void store.create(taskId, checked)}>{t("kanban.fromConversation.create")}</button>
          <button type="button" data-conversation-draft-dismiss="" onClick={() => store.dismiss(taskId)}>{t("common.close")}</button>
        </span>
      </div>
    );
  }
  if (attempt.phase === "unknown") {
    return (
      <div ref={ref} className="draft-notice warn" role="status" data-conversation-draft="unknown">
        <span className="msg-text">{t("kanban.fromConversation.unknown")}</span>
        <button type="button" data-conversation-draft-check="" onClick={() => void store.retry(taskId)}>{t("kanban.pipelineAct.checkAgain")}</button>
      </div>
    );
  }
  const changed = !attempt.refusal?.retryable;
  return (
    <div ref={ref} className="draft-notice error" role="alert" data-conversation-draft="refused" data-conversation-draft-code={attempt.refusal?.code ?? ""}>
      <span className="msg-text">{t("kanban.fromConversation.notCreated", { reason: conversationRefusalText(t, attempt.refusal) })}</span>
      <span className="acts">
        <button type="button" data-conversation-draft-retry="" onClick={() => void store.retry(taskId)}>{changed ? t("kanban.fromConversation.refresh") : t("kanban.retry")}</button>
        <button type="button" data-conversation-draft-dismiss="" onClick={() => store.dismiss(taskId)}>{t("common.close")}</button>
      </span>
    </div>
  );
}

/** The card's reason, for its label: the oldest one's, and how many more there are. */
function reasonsText(t: TFunction, reasons: readonly NeedReason[]): string {
  const first = needLabel(t, reasons[0]!);
  return reasons.length > 1 ? `${first} ${t("needs.more", { count: reasons.length - 1 })}` : first;
}



/** Links a lane row on the card already draws, taken off the task's own row,
    so every link appears once on screen (variant B). What stays is what no
    lane row on screen draws: a folded lane's links and the ones attached to
    the task by hand. */
function withoutShown(resolved: ResolvedWorkLinks | null, shown: ReadonlySet<string>): ResolvedWorkLinks | null {
  if (!resolved || !shown.size) return resolved;
  return { ...resolved, links: resolved.links.filter((link) => !shown.has(link.key)) };
}

function ageLabel(t: TFunction, updatedAtMs: number, nowMs: number): string {
  if (!updatedAtMs) return "";
  if (nowMs - updatedAtMs < 60_000) return t("kanban.justNow");
  return fmtAge(updatedAtMs / 1000);
}

/** The launches of a task that did not start. One is its own row; more fold
    behind one summary row that opens on click, with Dismiss all beside it. */
function UnstartedLaunches({ card, title, nowMs, onOpen, onDismiss }: {
  card: KanbanCardModel;
  title: string;
  nowMs: number;
  onOpen: (file: FileEntry) => void;
  onDismiss?: (card: KanbanCardModel, launches: readonly KanbanUnstartedLaunch[]) => void;
}) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const launches = card.unstarted;
  const row = (launch: KanbanUnstartedLaunch) => (
    <div
      key={launch.key}
      role="listitem"
      className={`unstarted-row${launch.failed ? " failed" : ""}`}
      data-launch-not-started={launch.key}
      data-launch-failed={launch.failed ? launch.key : undefined}
      title={t(launch.failed ? "kanban.launchFailedHint" : "kanban.launchNotStartedHint")}
    >
      <span className="what">{t(launch.failed ? "kanban.launchFailed" : "kanban.launchNotStarted")}</span>
      <span className="age num">{ageLabel(t, launch.atMs, nowMs)}</span>
      {/* A failed launch opens its launch view: the error in full and Retry. */}
      {launch.failed ? (
        <button
          type="button"
          className="open"
          data-launch-open={launch.key}
          aria-label={t("kanban.openFailedLaunchAria", { title })}
          onClick={() => onOpen(launch.failed!.file)}
        >
          {t("kanban.openFailedLaunch")}
        </button>
      ) : null}
      {onDismiss && launch.dismissable ? (
        <button
          type="button"
          className="dismiss"
          data-launch-dismiss={launch.key}
          aria-label={t("kanban.dismissLaunchAria", { title })}
          onClick={() => onDismiss(card, [launch])}
        >
          {t("kanban.dismissLaunch")}
        </button>
      ) : null}
      {launch.failed?.error ? <span className="error" data-launch-error={launch.key}>{launch.failed.error}</span> : null}
    </div>
  );
  if (launches.length === 1) {
    return <div className="unstarted" role="list" aria-label={t("kanban.launchNotStarted")}>{row(launches[0]!)}</div>;
  }
  const dismissable = launches.filter((launch) => launch.dismissable);
  return (
    <div className="unstarted" data-launches-not-started={launches.length}>
      <div className={`unstarted-row summary${launches.some((launch) => launch.failed) ? " failed" : ""}`}>
        <button
          type="button"
          className="fold"
          aria-expanded={open}
          aria-label={t(open ? "kanban.launchesNotStartedHide" : "kanban.launchesNotStartedShow", { count: launches.length })}
          data-launches-toggle={card.id}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <ChevronDown /> : <ChevronRight />}
          <span className="what">{t("kanban.launchesNotStarted", { count: launches.length })}</span>
        </button>
        {onDismiss && dismissable.length ? (
          <button
            type="button"
            className="dismiss"
            data-launches-dismiss-all={card.id}
            aria-label={t("kanban.dismissAllLaunchesAria", { count: dismissable.length, title })}
            onClick={() => onDismiss(card, dismissable)}
          >
            {t("kanban.dismissAllLaunches")}
          </button>
        ) : null}
      </div>
      {open ? <div className="unstarted-list" role="list" aria-label={t("kanban.launchNotStarted")}>{launches.map(row)}</div> : null}
    </div>
  );
}

/** The tick notice's «Tick settings» button. It is offered while a live seat
    holds the project, because that seat's chip is what answers; a folded seat
    unfolds to show it, and a project with no live seat has no chip to open. */
function SeatTickNoticeButton({ project }: { project: string }) {
  const { t } = useLocale();
  const live = useSeatSignal(project)?.live ?? false;
  if (!live) return null;
  return (
    <button
      type="button"
      className="btn quiet"
      data-open-seat-tick={project}
      onClick={() => requestSeatTickPanel(project)}
    >
      <span>{t("kanban.tickNotice.open")}</span>
      <ChevronRight />
    </button>
  );
}

export const KanbanCard = memo(function KanbanCard(props: KanbanCardProps) {
  const { card, status, pending, collapsed, nowMs, editing, failedEdit, incomingEdit } = props;
  /* The card holding the orchestrator's conversation stays on the board. */
  const protectedSeat = card.holdsSeat;
  const resurfaced = card.task && !card.hide.hidden ? card.hide.resurfaced : null;
  const { t } = useLocale();
  const linkIndex = useWorkLinks();
  const onWorkLinks = props.onWorkLinks;
  const workspace = status === "assigned";
  const footWorked = card.lastAgentWorkAtMs > 0;
  const title = card.titlePending ? t("kanban.untitled") : card.title;
  /* A placeholder's text is no title to guess an icon from: it gets the quiet default. */
  const iconTitle = card.titlePending ? "" : card.title;
  const statusText = statusLabel(t, status);
  /* A pipeline stage's conversation is reached through its stage chip, as in
     the prototype; tiles are the conversations that run outside a pipeline. */
  const tiles = card.members.filter((member) => member.stage === null);
  /* Every agent the card stands for, a finished stage's included: their native subagents are behind its engine marks. */
  const agents = useMemo<AgentRef[]>(() => [
    ...card.members.map((member) => member.file),
    ...card.mirrors.map((mirror) => mirror.file),
    ...card.pipelines.flatMap((summary) => summary.pipeline.runs.flatMap((run) => run.attempts.map((attempt) => ({ conversationId: attempt.conversationId, path: attempt.agentPath })))),
    ...card.past.map((past) => past.conversation),
    ...card.notLoadedRefs,
  ], [card]);
  const readerKeys = props.readerKeys ? props.readerKeys.split("\n") : [];
  const openDrafts = parseOpenDrafts(props.openDrafts);
  const acting = parseActing(props.acting);
  /* An agent or a waiting stage's first message opened from the card opens in
     the agent window and leaves the card as it was: only an agent draft, a
     launch form with no agent yet, stands in the card. */
  const reading = !collapsed && card.drafts.length > 0;
  const openKeys = new Set(readerKeys);
  /* A card that waits with no reason of its own waits on its prototype
     review: its review button says so in words, and the card's label names
     it for assistive tech. The choice clears it, so there is no dismissal. */
  const reasons = card.reasons.length ? reasonsText(t, card.reasons) : !card.needsYou ? "" : t(card.task?.prototypeReview?.asks === "questions" ? "proto.notice.questions" : "proto.notice.ready");
  const remote = card.task ? props.remote ?? null : null;
  const aria = [title, statusText, card.working ? t("kanban.activityWorking", { count: card.working }) : "", reasons, collapsed ? t("kanban.collapsed") : "", remote ? t("kanban.remote.hint", { host: remote.host }) : ""]
    .filter(Boolean)
    .join(", ");
  /* The card's one status hue is its edge (§3.4): amber while it owes the
     operator an answer, which the foot names. A stalled member keeps its red
     state word on its tile and no longer colours the card. */
  const attention = card.motion.key === "needs-you" ? "needs" : undefined;
  /* The flag's Dismiss and its Undo live in the card's ⋯ (§2.2). */
  /* A stuck delivery is a reason too, so it dismisses though it owes no answer. */
  const dismissable = card.reasons.length > 0 || (!card.needsYou && card.cleared.length > 0);
  /* Who has the card now (§5): the state line, the dot and «Answer» read it. */
  const state = cardState(card, nowMs / 1000);
  const checkLane = cardCheckLane(state);
  const answers = collapsed && cardAnswers(state) && props.onAnswerCard ? props.onAnswerCard : null;
  /* A stage's question is answered in the lane's own form, which the open card shows (#5088). */
  const askedHere = state?.subject.kind === "lane" && state.subject.lane.answer === "question";
  /* What is happening now, never a status, at the foot of the open card: who
     is working, and how many conversations it holds or that nothing is on it.
     Why it needs the operator, and who cleared it, the state line and the
     timeline say (§2.2). */
  const footMeta = (
    <>
      {card.working && !(card.motion.key === "working" && card.working > 0) ? <span className="foot-meta working num" data-foot-working={card.working}>{t("kanban.activityWorking", { count: card.working })}</span> : null}
      {card.conversations
        ? <span className="foot-meta num" data-foot-conversations={card.conversations}>{t("kanban.activityConversations", { count: card.conversations })}</span>
        : card.pipelines.length === 0 && !remote ? <span className="foot-meta" data-foot-none="">{t("kanban.activityNoAgent")}</span> : null}
    </>
  );
  /* Several pipelines on one card: the running ones stay on top, and once the
     card holds more than three rows the finished ones fold behind one count,
     newest first (#1765). */
  const [completedOpen, setCompletedOpen] = useState(false);
  /* Agent-facing details (#1834): one row, closed on every fresh render of the
     board, which is what makes a reload show it closed again. Editing it opens
     the row, so a save that leaves the field still shows the text. */
  const [detailsOpen, setDetailsOpen] = useState(false);
  const editingDetails = editing?.field === "details";
  const detailsShown = detailsOpen || editingDetails;
  /* The board summary leaves `details` out (docs/design/board-cold-load-summary.md):
     an opened card reads its full record, and until it arrives the row says
     it is loading and takes no edit, so a save can never start from an empty
     draft. */
  const partialRefs = Boolean(card.task?.omitted?.recorded);
  const fullTask = useTaskRecord(card.task?.id, !collapsed && Boolean(card.task?.omitted));
  const detailsOmitted = Boolean(card.task?.omitted?.details);
  const readingDetails = detailsOpen && detailsOmitted;
  /* A completed lane whose merge still moves or stopped on the operator is
     not folded with the finished ones (#2187 §6). */
  const folds = (summary: KanbanPipeline) => ENDED_PIPELINE_STATES.has(summary.pipeline.state) && !laneMergeUnsettled(summary.pipeline);
  const livePipelines = card.pipelines.filter((summary) => !folds(summary));
  const endedPipelines = card.pipelines
    .filter(folds)
    .sort((a, b) => pipelineEndedAtMs(b.pipeline) - pipelineEndedAtMs(a.pipeline));
  const foldCompleted = card.pipelines.length > PIPELINE_ROWS_BEFORE_FOLD && endedPipelines.length > 0;
  const shownPipelines = foldCompleted ? livePipelines : [...livePipelines, ...endedPipelines];
  const foldedPipelines = foldCompleted ? endedPipelines : [];
  /* The task's own row keeps only the links no lane row on screen draws. */
  const drawnLanes = collapsed ? [] : completedOpen ? card.pipelines : shownPipelines;
  const drawnLinks = new Set(drawnLanes.flatMap((summary) => linkIndex.of({ kind: "pipeline", id: summary.pipeline.id })?.links.map((link) => link.key) ?? []));
  const taskLinks = withoutShown(linkIndex.of({ kind: "task", id: card.task?.id ?? "" }), drawnLinks);
  /* The foot dates the last agent work as a bare age, and a card nobody worked
     on as its last edit, worded as one so the two never read alike. A lane row
     or an agent row on screen already states when its work moved, so the foot
     says it only where no row does. */
  const rowDatesWork = drawnLanes.length > 0 || (!collapsed && tiles.length > 0);
  const footAge = footWorked
    ? rowDatesWork ? "" : ageLabel(t, card.lastAgentWorkAtMs, nowMs)
    : card.updatedAtMs ? t("kanban.editedAge", { age: ageLabel(t, card.updatedAtMs, nowMs) }) : "";
  const pipelineRow = (summary: KanbanPipeline) => (
    <PipelineBlock
      key={summary.pipeline.id}
      summary={summary}
      density="task"
      checksInHeader={checkLane === summary.pipeline.id}
      nowMs={nowMs}
      ports={props.pipelinePorts}
      taskTitle={card.titlePending ? null : card.title}
      taskId={card.task?.id ?? null}
      selected={selectedStages(summary.pipeline, readerKeys, openDrafts)}
      acting={acting.get(summary.pipeline.id) ?? null}
      onOpenGraph={(pipeline) => props.onOpenSheet(card.id, pipeline, undefined, { graph: true })}
      onOpenStage={(pipeline, stage) => props.onOpenStage(pipeline, stage, card.id)}
      onOpenStages={(pipeline) => props.onOpenSheet(card.id, pipeline)}
      /* A task's card has one ⋯, and the lane's actions are a group in it. A
         pipeline on no task has no card menu, so its lane keeps its own. */
      onMenu={card.task ? undefined : (pipeline, anchor) => props.onPipelineMenu(card.id, pipeline, anchor)}
      onWorkLinks={onWorkLinks}
      start={props.conversationDrafts && conversationDraftLane(summary.pipeline)
        ? <DraftStartButton pipeline={summary.pipeline} title={title} store={props.conversationDrafts} drafts={props.drafts} ports={props.pipelinePorts} variant="board" />
        : undefined}
      startNote={props.conversationDrafts && conversationDraftLane(summary.pipeline)
        ? <DraftStartNote pipeline={summary.pipeline} store={props.conversationDrafts} drafts={props.drafts} ports={props.pipelinePorts} variant="board" />
        : undefined}
    />
  );
  /* The closed card's one chain row (§6.1): the lane on top, the PR at its
     end, and how many other lanes are still open. */
  const topLane = livePipelines[0] ?? endedPipelines[0] ?? null;
  const otherOpen = Math.max(0, livePipelines.length - (topLane && livePipelines[0] === topLane ? 1 : 0));
  /* A summary written after the agent's note says more: the note shows only when newer. */
  const shownNote = noteShownBesideSummary(card.task?.note, card.task?.summary);
  const chronology = collapsed ? [] : taskChronology({
    taskCreatedAt: card.task?.createdAt ?? null,
    pipelines: card.pipelines.map((summary) => summary.pipeline),
    past: card.past,
    cleared: card.cleared,
    seatConversationIds: props.seatConversationIds ?? [],
  });
  const motionReference = card.task?.hold && ["pr", "issue"].includes(card.task.hold.kind)
    ? taskLinks?.links.find(link => String(link.number) === card.task!.hold!.ref && link.kind === card.task!.hold!.kind)?.url
      ?? (taskLinks?.repository && /^\d+$/.test(card.task.hold.ref ?? "") ? workLinkUrl(taskLinks.repository, Number(card.task.hold.ref), card.task.hold.kind as "pr" | "issue") : null)
    : null;
  const openHoldTask = card.holdTarget && card.task?.hold?.ref ? () => props.onFocusCard(`task:${card.task!.hold!.ref}`) : undefined;
  /* Under a state line the motion line is its sentence, so a lane row never quiets it. */
  const motionLine = (plain: boolean) => (
    <TaskMotionLine finding={card.task?.finding} motion={card.motion} working={card.working} nowMs={nowMs} plain={plain} laneShown={!state && !collapsed && card.pipelines.length > 0} cpuWaiting={cardWaitsForCpu(card.pipelines, card.working)}
      taskTitle={card.holdTarget ? `${card.holdTarget.title}${card.holdTarget.done ? ` (${statusLabel(t, "done")})` : ""}` : undefined}
      onOpenTask={openHoldTask}
      referenceUrl={motionReference}
    />
  );
  /* A motion line that links somewhere stays a link: the state line around it is then no toggle. */
  const motionLinks = state?.subject.kind === "motion" && Boolean(openHoldTask || motionReference);
  const projectName = props.projectNames?.[card.project] ?? null;
  const hex = card.color ? TASK_COLOR_HEX[card.color] : null;
  const style = hex ? ({ "--label": hex, "--label-strong": hex } as React.CSSProperties) : undefined;
  return (
    <article
      className={`card${status === "done" ? " done" : ""} ${workspace ? "work" : "shelf"}${collapsed ? " folded" : ""}${reading ? " has-reader" : ""}${remote ? " remote remote-surface" : ""}`}
      data-id={card.id}
      data-remote={remote ? remote.install : undefined}
      data-kanban-card={card.id}
      data-pending={pending ? "1" : "0"}
      data-collapsed={collapsed ? "1" : "0"}
      data-color={card.color ?? "none"}
      data-attention={attention}
      data-protected={protectedSeat ? "1" : undefined}
      style={style}
      tabIndex={0}
      aria-label={protectedSeat ? `${aria}, ${t("kanban.staysOnBoard")}` : aria}
      onKeyDown={(event) => props.onKey(card, event)}
      onPointerDown={(event) => props.onPointerDown(card, event)}
    >
      <span className="label" aria-hidden="true" />
      <span className="saving" aria-hidden="true" />
      {projectName ? (
        /* #699's lesson holds: the card itself is inert, so this is one
           explicit target with its own bounds and nothing nests inside it. */
        <button
          type="button"
          className="project-chip"
          data-project-chip={card.project}
          aria-label={t("kanban.openProjectBoard", { project: projectName })}
          title={t("kanban.openProjectBoard", { project: projectName })}
          onClick={() => props.onOpenProject?.(card.project)}
        >
          <span className="clamp">{projectName}</span>
        </button>
      ) : null}
      <div className="head">
        {/* The icon leads the title in a fixed box and never takes the
            title's room (#2102): stored, else suggested by the title, else a
            quiet default. On a task it is the picker's button. */}
        {card.task && props.onIconMenu ? (
          <button
            type="button"
            className="task-icon"
            data-icon-menu={card.id}
            aria-haspopup="dialog"
            aria-label={t("kanban.iconChange", { title })}
            title={t("kanban.iconChange", { title })}
            onClick={(event) => props.onIconMenu?.(card, event.currentTarget)}
          >
            <TaskIcon icon={card.icon} title={iconTitle} />
          </button>
        ) : (
          <span className="task-icon">
            <TaskIcon icon={card.icon} title={iconTitle} />
          </span>
        )}
        {editing?.field === "title" ? (
          <CardInlineText
            field="title"
            draft={editing.draft}
            onDraft={(draft) => props.onEditDraft(card.id, draft)}
            onCommit={() => props.onCommitEdit(card.id)}
            onCancel={() => props.onCancelEdit(card.id)}
          />
        ) : (
          <h3 className={`title${card.titlePending ? " pending" : ""}`}>
            {card.task ? (
              <button
                type="button"
                className="title-trigger"
                data-rename={card.id}
                aria-label={card.titlePending ? t("kanban.renamePending") : t("kanban.renameAria", { title })}
                title={card.title.length > 80 ? card.title : t("kanban.renameHint")}
                onClick={() => props.onStartEdit(card, "title")}
              >
                <span className="clamp">{title}</span>
              </button>
            ) : (
              <span className="clamp" title={card.title.length > 80 ? card.title : undefined}>{title}</span>
            )}
          </h3>
        )}
        <div className="tools">
          <button
            type="button"
            className="icon-btn fold"
            aria-expanded={!collapsed}
            aria-label={t(collapsed ? "kanban.expandCard" : "kanban.collapseCard", { title })}
            title={t(collapsed ? "kanban.expandCardShort" : "kanban.collapseCardShort")}
            onClick={() => props.onToggleCollapsed(card.id)}
          >
            {collapsed ? <ChevronRight /> : <ChevronDown />}
          </button>
          {card.task && protectedSeat ? (
            <span className="icon-btn lock" role="img" aria-label={t("kanban.seatProtected")} title={t("kanban.seatProtected")} data-lock="">
              <LockGlyph />
            </span>
          ) : card.task ? (
            <button
              type="button"
              className="icon-btn hide"
              data-hide={card.id}
              aria-label={t("kanban.hideAria", { title })}
              title={t("kanban.hideHint")}
              onClick={() => props.onHide(card)}
            >
              <CloseGlyph />
            </button>
          ) : null}
          {/* A task's card always has its ⋯; a card with no task has one only while it holds a flag to clear or restore. */}
          {card.task || dismissable ? (
            <button
              type="button"
              className="icon-btn"
              aria-label={t("kanban.cardActions", { title })}
              aria-haspopup="menu"
              data-menu={card.id}
              onClick={(event) => props.onCardMenu(card, event.currentTarget)}
            >
              <MoreGlyph />
            </button>
          ) : null}
        </div>
      </div>
      {state ? (
        <CardStateLine
          state={state}
          nowMs={nowMs}
          title={title}
          motion={motionLine(!motionLinks)}
          priority={card.task ? card.priority : undefined}
          spend={card.task && !remote ? <TaskSpendMarks taskId={card.task.id} agents={agents} interactive /> : undefined}
          onToggle={motionLinks ? undefined : () => props.onToggleCollapsed(card.id)}
          expanded={!collapsed}
          progress={card.task?.progress ? { progress: card.task.progress, running: card.workingSinceMs !== null, color: hex } : undefined}
        />
      ) : collapsed && card.task && card.priority !== "normal" ? (
        /* A closed card that has not started keeps its priority mark, which is how the Inbox reads at a glance. */
        <div className="card-state prio-only">{motionLine(false)}<PriorityMark priority={card.priority} /></div>
      ) : motionLine(false)}
      {/* The task's deadline and images, closed and open alike: the old Tasks panel's two facts. */}
      {card.task && hasTaskMeta(card.task) ? <div className="card-meta-line"><TaskMeta task={card.task} nowMs={nowMs} /></div> : null}
      {answers && state ? (
        <div className="card-answer-row">
          <button
            type="button"
            className="btn card-answer"
            data-card-answer={state.subject.kind}
            aria-haspopup={state.subject.kind === "lane" && !askedHere ? "menu" : undefined}
            aria-label={t("cardState.answerAria", { title })}
            onClick={(event) => (askedHere ? props.onToggleCollapsed(card.id) : answers(card, state, event.currentTarget))}
          >
            {t("cardState.answer")}
          </button>
        </div>
      ) : null}
      {/* The task's summary, under its state: what a returning person reads first. */}
      {!collapsed && card.task?.summary ? <TaskSummaryPanel summary={card.task.summary} pipelines={card.pipelines.map((summary) => summary.pipeline)} nowMs={nowMs} /> : null}
      {card.creations?.map(creation => <PipelineCreationBlock key={creation.id} creation={creation} />)}
      {collapsed && topLane ? (
        <div className="card-chain" data-card-chain={topLane.pipeline.id}>
          <PipelineBlock
            summary={topLane}
            density="card"
            nowMs={nowMs}
            taskTitle={card.titlePending ? null : card.title}
            reasonLine={false}
            aside={otherOpen ? t("cardState.moreLanes", { count: otherOpen }) : undefined}
            onOpenStage={(pipeline, stage) => props.onOpenStage(pipeline, stage, card.id)}
          />
        </div>
      ) : null}
      {collapsed ? null : <TaskStepsLine summary={card.stepSummary} />}
      {props.holdEditing && props.onSaveHold && props.onCancelHold ? <TaskHoldEditor hold={card.task?.hold} onSave={hold => props.onSaveHold?.(card, hold)} onCancel={props.onCancelHold} /> : null}
      {/* Slot reserved for the needs-you question from the sibling card lane. */}
      {card.titlePending && editing?.field !== "title" ? <p className="pending-line">{t("kanban.namePending")}</p> : null}
      {collapsed ? null : <TaskStatusNote note={shownNote} nowMs={nowMs} />}
      {/* #2059: the task's own links and every pipeline's, deduplicated. The
          closed card draws only its top lane's PR, on its chain row. */}
      {card.task && !collapsed ? (
        <WorkLinkRow
          resolved={taskLinks}
          showNoPr={false}
          className="links"
          testId={card.task.id}
          onMore={onWorkLinks ? (anchor) => onWorkLinks({ kind: "task", id: card.task!.id }, anchor) : undefined}
        />
      ) : null}
      {collapsed ? null : editing?.field === "description" ? (
        <CardInlineText
          field="description"
          draft={editing.draft}
          onDraft={(draft) => props.onEditDraft(card.id, draft)}
          onCommit={() => props.onCommitEdit(card.id)}
          onCancel={() => props.onCancelEdit(card.id)}
        />
      ) : card.task && (card.description || workspace) ? (
        <>
          {/* Under a summary the description carries its label, so it never reads as the summary's last sentence. */}
          {card.task.summary ? <h4 className="chronology-head desc-head" data-describe-head="">{t("mobile2.task.description")}</h4> : null}
          <button
            type="button"
            className={`desc${card.description ? "" : " placeholder"}`}
            data-describe={card.id}
            aria-label={card.description ? t("kanban.editDescription") : t("kanban.addDescription")}
            onClick={() => props.onStartEdit(card, "description")}
          >
            <span className="clamp">{card.description || t("kanban.addDescription")}</span>
          </button>
        </>
      ) : card.description ? (
        <p className="desc"><span className="clamp">{card.description}</span></p>
      ) : null}
      {!collapsed ? <TaskStatusNote note={shownNote} nowMs={nowMs} full /> : null}
      {/* The standing tick notice opens the panel that holds the setting it
          describes. */}
      {!collapsed && card.task && isSeatTickNotice(card.task.text) ? <SeatTickNoticeButton project={card.project} /> : null}
      {collapsed ? null : <FinishWaitLine taskId={card.task?.id ?? null} pipelines={card.pipelines} />}

      {/* The agent's context, folded away: one row while closed, the whole text
          scrolling inside itself while open, and nothing at all when the task
          has no details (#1834). */}
      {!collapsed && (card.details || editingDetails || detailsOmitted) ? (
        <div className="details" data-details={card.id}>
          <button
            type="button"
            className="btn quiet details-toggle"
            aria-expanded={detailsShown}
            aria-label={t(detailsShown ? "kanban.detailsHide" : "kanban.detailsShow", { title })}
            data-details-toggle={card.id}
            onClick={() => setDetailsOpen((open) => (editingDetails ? open : !open))}
          >
            {detailsShown ? <ChevronDown /> : <ChevronRight />}
            <span>{t("kanban.details")}</span>
          </button>
          {editingDetails && detailsOmitted ? <TaskReadNotice failed={fullTask.read === "failed"} retry={fullTask.retry} /> : null}
          {editingDetails ? (
            <CardInlineText
              field="details"
              draft={editing.draft}
              onDraft={(draft) => props.onEditDraft(card.id, draft)}
              onCommit={() => props.onCommitEdit(card.id)}
              onCancel={() => props.onCancelEdit(card.id)}
            />
          ) : readingDetails ? (
            <TaskReadNotice failed={fullTask.read === "failed"} retry={fullTask.retry} />
          ) : detailsShown ? (
            <button
              type="button"
              className="details-text"
              data-details-text={card.id}
              aria-label={t("kanban.editDetails")}
              onClick={() => props.onStartEdit(card, "details")}
            >
              {card.details}
            </button>
          ) : null}
        </div>
      ) : null}

      {!collapsed && failedEdit ? (
        <div className="notice error" role="alert" data-edit-failed={failedEdit.field}>
          <span className="msg">{t("kanban.notSaved", { error: failedEdit.message })}</span>
          <button type="button" onClick={() => props.onRetryEdit(card.id)}>{t("kanban.retry")}</button>
          <button type="button" onClick={() => props.onDiscardEdit(card.id)}>{t("kanban.discard")}</button>
        </div>
      ) : null}
      {!collapsed && incomingEdit ? (
        /* Part of the edit: pressing its buttons, however slowly, never counts
           as leaving the field, and only leaving both saves. */
        <div
          className="notice info"
          role="status"
          data-edit-incoming={incomingEdit.field}
          data-edit-scope=""
          onBlur={(event) => {
            const cardElement = event.currentTarget.closest<HTMLElement>("[data-kanban-card]");
            setTimeout(() => {
              if (!cardElement?.isConnected || withinEdit(cardElement, document.activeElement)) return;
              props.onCommitEdit(card.id);
            }, 0);
          }}
        >
          <span className="msg">{t(incomingEdit.field === "title" ? "kanban.incomingTitle" : "kanban.incomingDescription", { value: incomingEdit.value })}</span>
          <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => props.onUseTheirs(card.id)}>{t("kanban.useTheirs")}</button>
          <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => props.onKeepMine(card.id)}>{t("kanban.keepMine")}</button>
        </div>
      ) : null}
      {!collapsed && resurfaced ? (
        <div className="notice info resurfaced" role="status" data-resurfaced={resurfaced.kind}>
          <span className="msg">{t("kanban.resurfacedLine", { reason: resurfaceText(t, resurfaced) })}</span>
          {protectedSeat ? null : <button type="button" onClick={() => props.onHide(card)}>{t("kanban.hideAgain")}</button>}
        </div>
      ) : null}

      {chronology.length ? (
        <TaskChronology
          entries={chronology}
          checkLane={checkLane}
          pipelines={card.pipelines.map((summary) => summary.pipeline)}
          nowMs={nowMs}
          onOpen={props.onOpenAttempt}
          stopLinks={(pipelineId) => {
            const summary = card.pipelines.find((entry) => entry.pipeline.id === pipelineId);
            if (!summary) return [];
            const names = stageNames(t, summary.pipeline);
            return stopLinkAnswers(laneAnswerItems(t, summary.pipeline, laneState(summary.pipeline).owner, (stage) => names.get(stage.id) ?? stage.id), laneState(summary.pipeline).owner);
          }}
          onStopLink={(pipelineId, answer) => {
            const summary = card.pipelines.find((entry) => entry.pipeline.id === pipelineId);
            if (summary) props.onLaneAnswer(card.id, summary.pipeline, answer);
          }}
          linksBusy={(pipelineId) => acting.has(pipelineId)}
          onStopMenu={(pipelineId, anchor) => {
            const summary = card.pipelines.find((entry) => entry.pipeline.id === pipelineId);
            if (summary) props.onPipelineMenu(card.id, summary.pipeline, anchor);
          }}
        />
      ) : null}

      {!collapsed ? (
        <>
          {shownPipelines.map(pipelineRow)}
          {foldedPipelines.length ? (
            <div className="done-pipelines" data-completed-pipelines={foldedPipelines.length}>
              <button
                type="button"
                className="btn quiet completed-toggle"
                aria-expanded={completedOpen}
                aria-label={t(completedOpen ? "kanban.pipelines.completedHide" : "kanban.pipelines.completedShow", { count: foldedPipelines.length })}
                data-completed-toggle={card.id}
                onClick={() => setCompletedOpen((open) => !open)}
              >
                {completedOpen ? <ChevronDown /> : <ChevronRight />}
                <span>{t("kanban.pipelines.completed", { count: foldedPipelines.length })}</span>
              </button>
              {completedOpen ? foldedPipelines.map(pipelineRow) : null}
            </div>
          ) : null}
          {remote ? <RemoteLanes remote={remote} title={title} nowMs={nowMs} /> : null}
          {card.task && props.conversationDrafts ? <ConversationDraftNotice store={props.conversationDrafts} taskId={card.task.id} /> : null}
        </>
      ) : null}

      {!collapsed && tiles.length ? (
        <div className="members" role="list" aria-label={t("kanban.conversations")}>
          {tiles.map((member) => (
            <MemberTile key={member.key} member={member} workspace={workspace} open={openKeys.has(conversationIdentity(member.file))} onOpen={props.onOpenMember} />
          ))}
        </div>
      ) : null}
      {!collapsed && props.remoteAgents?.length ? <RemoteAgents rows={props.remoteAgents} nowMs={nowMs} /> : null}

      {!collapsed ? <CardDrafts ids={card.drafts} /> : null}

      {/* Attempts and review rounds are the timeline's; the section keeps the
          helper conversations and those this board did not load (§2.3). */}
      {!collapsed && partialRefs && !readingDetails ? <TaskReadNotice failed={fullTask.read === "failed"} retry={fullTask.retry} /> : null}
      {!collapsed && (card.past.some((row) => row.kind === "helper") || (!partialRefs && card.notLoadedRefs.length)) ? (
        <PastAttempts
          rows={card.past.filter((row) => row.kind === "helper")}
          elsewhere={partialRefs ? [] : card.notLoadedRefs}
          names={new Map(card.pipelines.map((summary) => [summary.pipeline.id, stageNames(t, summary.pipeline)] as const))}
          nowMs={nowMs}
          onOpen={props.onOpenAttempt}
        />
      ) : null}

      {!collapsed && card.unstarted.length ? (
        <UnstartedLaunches card={card} title={title} nowMs={nowMs} onOpen={props.onOpenMember} onDismiss={props.onDismissLaunch} />
      ) : null}

      {!collapsed && (card.mirrors.length || card.otherSurfaces) ? (
        <div className="refs">
          {card.mirrors.map((mirror) => (
            <button key={mirror.key} type="button" className="ref" onClick={() => props.onFocusCard(mirror.primaryCardId)}>
              {t("kanban.alsoOn", { title: cleanTitle(mirror.file.title ?? "", 48) || t("kanban.untitledConversation"), card: mirror.primaryTitle })}
            </button>
          ))}
          {card.otherSurfaces ? (
            <button type="button" className="ref quiet" onClick={props.onOpenConversations}>
              {t("kanban.otherSurfaces", { count: card.otherSurfaces })}
            </button>
          ) : null}
        </div>
      ) : null}

      {collapsed ? null : card.task ? (
        <div className="foot">
          {/* High and low only, a status mark with no action, leading the
              foot so the title keeps its width in the narrow Inbox: normal
              draws nothing, and the ⋯ menu is where priority changes. With a
              state line, the mark ends that line instead. */}
          {state ? null : <PriorityMark priority={card.priority} />}
          {footAge ? <span className="age num" title={t(footWorked ? "kanban.worked" : "kanban.updated", { age: footWorked ? footAge : ageLabel(t, card.updatedAtMs, nowMs) })}>{footAge}</span> : null}
          {footMeta}
          <span className="spacer" />
          {/* The task's prototype review: highlighted while a round waits. */}
          <CardPrototypeButton task={card.task} title={title} />
          {/* The task's album: every picture its agents made or looked at. */}
          <CardAlbumButton
            taskId={card.task.id}
            title={title}
            pipelines={card.pipelines.map((summary) => summary.pipeline)}
            files={card.members.map((member) => member.file)}
            filesAvailable={!remote && card.pipelines.length > 0}
          />
          {/* The orchestrator's composer takes a reference to this task as a chip
              (never text in the input). Not on the Overview, where cards of
              several projects stand and no seat is on screen to take it. */}
          {/* «Ask» and «+ Agent» wrap together: neither is left alone on a line. */}
          {!props.projectNames || (!remote && props.onAddAgent) ? (
            <span className="foot-acts">
              {!props.projectNames ? <AskOrchestratorButton onAsked={props.onAsked} cardId={card.id} project={card.project} taskId={card.task.id} title={title} color={card.color} icon={card.icon} /> : null}
              {!remote && props.onAddAgent ? (
                <button type="button" className="add" data-add-agent={card.id} aria-label={t("kanban.addAgentAria", { title })} onClick={() => props.onAddAgent!(card)}>
                  <span className="plus" aria-hidden="true">+</span> {t("kanban.addAgent")}
                </button>
              ) : null}
            </span>
          ) : null}
          {remote ? <HostChip remote={remote} /> : null}
        </div>
      ) : (
        <div className="foot">
          <span className="origin-chip">{t(`kanban.origin.${card.origin}`)}</span>
          {footAge ? <span className="age num">{footAge}</span> : null}
          {footMeta}
        </div>
      )}
    </article>
  );
});

/** The card's one «Ask» button. It stays pressed while the task is attached to
    the orchestrator's composer, so the card itself says it took, even when the
    seat is scrolled out of sight above the column. */
function AskOrchestratorButton({ onAsked, cardId, project, taskId, title, color, icon }: {
  onAsked?: (project: string, chip: TaskChip) => void;
  cardId: string;
  project: string;
  taskId: string;
  title: string;
  color: KanbanCardModel["color"];
  icon: string | null;
}) {
  const { t } = useLocale();
  const attached = useTaskChipAttached(project, taskId);
  /* The wire carries a bounded list: a card not yet attached cannot join a full one. */
  const full = useTaskChipsFull(project) && !attached;
  return (
    <button
      type="button"
      className={`add ask${attached ? " on" : ""}`}
      data-ask-orchestrator={cardId}
      aria-pressed={attached}
      aria-label={t("taskChip.askAria", { title })}
      title={t(attached ? "taskChip.askOnHint" : full ? "taskChip.full" : "taskChip.askHint")}
      disabled={full}
      onClick={(event) => askOrchestratorAboutTask(event.currentTarget.closest<HTMLElement>(".card"), project, { id: taskId, title: taskChipTitle(title), color, icon }, attached, (chip) => onAsked?.(project, chip))}
    >
      <Bot aria-hidden /> {t("taskChip.ask")}
    </button>
  );
}

/** #2187 §5.3: the task's move to Done waits on other open pipelines, said
    once, muted, under the description. */
function FinishWaitLine({ taskId, pipelines }: { taskId: string | null; pipelines: readonly KanbanPipeline[] }) {
  const { t } = useLocale();
  const open = taskId ? taskFinishWaitCount(pipelines.map((summary) => summary.pipeline), taskId) : 0;
  if (!open) return null;
  return (
    <p className="finish-wait" data-task-finish-wait={open}>
      <Flag className="finish-wait-icon" aria-hidden />
      {t("pipelineBlock.finish.cardWaits", { count: open })}
    </p>
  );
}
