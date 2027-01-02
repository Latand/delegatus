"use client";

import { taskBoardStatus } from "@/lib/tasks/boardStatus";
import { TaskStatusNote } from "@/components/tasks/TaskStatusNote";
import { noteShownBesideSummary, TaskSummaryPanel } from "@/components/tasks/TaskSummaryPanel";
import { ArrowDown, ArrowLeftRight, Bot, ArrowRight, ArrowUp, ArrowUpDown, Ban, Boxes, Check, ChevronDown, CircleCheck, CircleX, Eye, EyeOff, Flag, Inbox, Link2, Minus, Palette, Pause, Pencil, Play, Plus, ScrollText, Timer, UserRoundCheck, Workflow } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { browserZone, dateTimeText } from "@/components/activity/format";
import { roleNameById } from "@/components/builderCopy";
import { EngineMark } from "@/components/EngineMark";
import { ChevronRight } from "@/components/icons";
import { TaskMotionLine } from "@/components/kanban/TaskMotionLine";
import { TaskStepsLine } from "@/components/kanban/TaskStepsLine";
import { TaskHoldEditor } from "@/components/kanban/TaskHoldEditor";
import { TASK_COLOR_HEX } from "@/components/kanban/KanbanCard";
import { dismissUnstartedLaunch, dismissUnstartedLaunches } from "@/components/kanban/kanbanAssignments";
import { KANBAN_STATUSES, summarizePipeline, workingStageConversations, type KanbanPipeline, type KanbanRecordedConversation, type KanbanStageConversation, type KanbanUnstartedLaunch } from "@/components/kanban/kanbanModel";
import { cardWaitsForCpu, pastAttemptLabel, pastAttemptState, pastAttemptTone, pipelineTitle } from "@/components/kanban/PipelineSection";
import { browserPipelinePorts, type PipelinePorts } from "@/components/kanban/pipelinePorts";
import { RemoteLane, useManagedOnText } from "@/components/kanban/RemoteLanes";
import { remoteCardFor, useRemoteFeed, type RemoteCard } from "@/components/kanban/remoteFeed";
import { textField, withField } from "@/components/kanban/taskText";
import { useTaskMutations, type FieldEditOutcome, type StatusMoveOutcome, type StatusMoveOptions, type TaskMutationPorts } from "@/components/kanban/useTaskMutations";
import { isSeatTickNotice } from "@/components/orchestrator/openSeatTick";
import { addTaskChip } from "@/components/orchestrator/taskChips";
import { designatedManagerConversationId } from "@/components/voice/managerIdentity";
import { PipelineBlock, PipelineCreationBlock } from "@/components/pipelines/PipelineBlock";
import { BranchName } from "@/components/pipelines/BranchName";
import { conversationSourceFile, type ConversationDraftAttempt, type ConversationDrafts } from "@/components/pipelines/conversationDraftClient";
import { conversationRefusalText, useConversationDraftAttempt, useConversationPreview, useDroppedFocus, useLandedDraft } from "@/components/pipelines/useConversationDraft";
import { PhoneAlbumRow } from "@/components/taskAlbum/AlbumButton";
import { PhoneTaskSpend } from "@/components/kanban/TaskSpend";
import { PhonePrototypeRow } from "@/components/prototypeReview/PrototypeReviewButton";
import { finishesTaskOffer, toggleFinishesTask } from "@/components/pipelines/finishesTask";
import { taskFinishWaitCount } from "@/lib/pipelines/taskFinish";
import { blockAgeSeconds, laneMergeUnsettled, pipelineEnded, screenCurrentStageId } from "@/components/pipelines/pipelineBlockModel";
import { attemptConversation, latestAttempt, stageConfigurable, stageDisplayName, stageNames } from "@/components/pipelines/pipelineModel";
import { stageConversationFile } from "@/components/pipelines/cloudConversation";
import { isCloudConversationPath } from "@/lib/pipelines/cloudStage";
import { humanizeDuration } from "@/components/turnDuration";
import { fileModelLabel } from "@/components/utils";
import { WorkLinkRow, WorkLinksPanel } from "@/components/workLinks/WorkLinkChips";
import { useWorkLinks, type WorkLinkTarget } from "@/components/workLinks/workLinksContext";
import { formatConversationHash } from "@/lib/accounts/identity";
import { workLinkUrl, type ResolvedWorkLinks } from "@/lib/forge/workLinks";
import { projectLabel } from "@/lib/displayNames";
import { useLocale, type MessageKey, type TFunction } from "@/lib/i18n";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import { TASK_COLORS, TASK_PRIORITIES, taskHasOwner, taskPriority, type BoardTask, type TaskColor, type TaskPriority, type TaskStatus, type TaskHold } from "@/lib/tasks/types";
import { taskChipTitle } from "@/lib/selection/selectedContext";
import { cleanTitle } from "@/lib/title";
import type { FileEntry } from "@/lib/types";

import { ConversationRow } from "./MobileBoard";
import { BADGE_LABEL, launchedAt, mobileRowState, nowFragment, type MobileBoardConversation } from "./mobileBoardModel";
import { attentionReason } from "../attention";
import { takeRequestedLane } from "./taskLaneRequest";
import { requestPipelineStage } from "./pipelineStageRequest";
import { TaskChronology } from "@/components/kanban/TaskChronology";
import { cardState, laneState } from "@/components/kanban/cardState";
import { CardStateLine } from "@/components/kanban/CardStateLine";
import { progressLine } from "@/components/kanban/TaskProgressBar";
import { laneAnswerItems, stopLinkAnswers } from "@/components/kanban/laneAnswerMenu";
import { hasTaskMeta, TaskMeta } from "@/components/kanban/TaskMeta";
import { taskChronology } from "@/components/kanban/taskChronologyModel";
import { LaneAnswerRows, mobilePipelineActions, pendingPipelineActs, usePhonePipelineActs, useScrolledAway, type PendingPipelineActs } from "./MobilePipelineScreen";
import { showReceipt } from "./MobileReceipt";
import type { MobileRowActionTarget } from "./MobileRowActions";
import { MobileSheet, MobileSheetCell, MobileSheetCells, MobileSheetDivider, MobileSheetRow } from "./MobileSheet";
import { MobileSeatTickSheet } from "./MobileSeatTickSheet";
import { TaskReadNotice } from "@/components/kanban/FullRecordReader";
import { useTaskRecord } from "@/hooks/useFiles";
import { MobileShell, type MobileShellHost, type SheetRenderer } from "./MobileShell";
import { MobileSwipeRow, type MobileRowAction } from "./MobileSwipeRow";
import { useMobileNav, useMobileNavStore, useMobileScreenState, useMobileScrollMemory, useSheetSelection } from "./mobileNav";
import { cardOfTask, usePhoneBoardModel, type PhoneBoardInput, type TaskMutations } from "./usePhoneBoard";

/*
 * One task on the phone (#2072 slice 5; docs/design/phone-kanban.md §3.5,
 * §3.7). Every phone door into a task lands here: a card in the columns, a
 * card that needs the operator, the ⋯ › Tasks list, a conversation's task
 * strip, a pipeline's linked tasks and a task link a conversation carries.
 *
 * The bar says where the task stands ("Assigned · 3 agents · 2 pipelines")
 * and takes the title once the body's title scrolls away. The body, one
 * scroll:
 *
 *   1. the title, whole, edited in place with a tap;
 *   2. the pipelines, one block each at task density: what needs the operator
 *      first, then running, provisioning and paused. A decision or a spent
 *      review budget is answered inside its block; the block's head opens the
 *      pipeline screen and each stage pill its conversation. Finished lanes
 *      fold behind one row that names their PRs;
 *   3. a question or a plan approval an agent is waiting on, with Answer;
 *   4. the links attached to the task by hand (each lane's own ride its block);
 *   5. the description, one line until a tap opens it whole to edit;
 *   6. the agents, working first, each opening its conversation, keeping the
 *      board rows' swipe actions (this screen has no pager to fight them);
 *   7. the agent-facing details and the earlier attempts, folded.
 *
 * The bottom bar holds the status and + Agent, in thumb reach. The status is a
 * sheet of the four columns, and a choice moves the task through the desktop's
 * optimistic, revision-guarded mutation with a receipt that carries Undo;
 * nothing moves it on one tap. What the old phone task editor listed beside
 * that — raw assignment rows and a send-to checklist — is not here: the
 * agents are the task's conversations, and + Agent starts one on it.
 */

const STATUS_LABEL: Record<TaskStatus, MessageKey> = {
  inbox: "kanban.status.inbox",
  assigned: "kanban.status.assigned",
  blocked: "kanban.status.blocked",
  done: "kanban.status.done",
};
const STATUS_ICON: Record<TaskStatus, typeof Inbox> = { inbox: Inbox, assigned: UserRoundCheck, blocked: Ban, done: CircleCheck };

/** Lanes in the order the operator acts on them (§3.5); the model's newest
    first holds inside each rank. */
const LANE_RANK: Record<Pipeline["state"], number> = {
  needs_decision: 0, needs_review: 0, running: 1, provisioning: 2, paused: 3, draft: 4, completed: 5, closed: 5,
};

const SECTION = "flex min-h-[30px] items-center gap-1.5 px-1 text-ui font-semibold text-secondary";
const ROW = "flex min-h-11 w-full items-center gap-2 rounded-[12px] bg-card px-3 py-2 text-left shadow-1 active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40";
const NEEDS_EDGE = "shadow-[inset_3px_0_0_var(--color-warning),var(--shadow-1)]";
const Sep = () => <span aria-hidden className="shrink-0 opacity-60">·</span>;

/** Where "+ Agent" would start work here, a passive pill says where it starts. */
function RemoteHostPill({ remote }: { remote: RemoteCard }) {
  const { label, hint } = useManagedOnText(remote);
  return (
    <span data-phone-task-host={remote.install} title={hint} className="inline-flex min-h-11 min-w-0 items-center gap-1.5 rounded-full border border-border bg-card px-4 text-body font-semibold text-secondary">
      <ArrowLeftRight className="h-4 w-4 shrink-0 text-info" aria-hidden />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}

export interface MobileTaskScreenProps extends PhoneBoardInput {
  catalogReady?: boolean;
  taskId: string;
  /** The task mutations the phone's screens share; absent, the screen keeps its own. */
  mutations?: TaskMutations;
  mutationPorts?: TaskMutationPorts;
  host?: MobileShellHost | null;
  renderSheet?: SheetRenderer;
  /** The project's display name, for the seat tick sheet the tick notice opens. */
  projectName?: string;
  /** What an agent row offers on a swipe: the board rows' own actions. */
  rowActions?: (target: MobileRowActionTarget) => readonly MobileRowAction[];
  /** Lanes whose close is on their way: gone from the screen on the tap. */
  closing?: readonly string[];
  /** A stage's or an agent's conversation, pushed over this screen so ‹ returns here. */
  onOpenConversation: (file: FileEntry) => void;
  onOpenPipeline: (pipeline: Pipeline) => void;
  /** Pipelines drafted from the task's conversation (variant 3), shared with the board and the pipeline screen. */
  conversationDrafts?: ConversationDrafts;
  /** An agent draft this task holds, not launched yet. */
  onOpenDraft?: (draftId: string) => void;
  /** «+ Agent»: a draft on the task, seeded with its text, as the desktop card's. */
  onAddAgent?: (band: { id: string; task: BoardTask; title: string }) => void;
  /** The conversations the screen draws, for presence. */
  onShown?: (paths: readonly string[]) => void;
  /** A lane whose sheet the screen opens with: «Answer» on the board's card. */
  openLane?: string;
  /** Test seams: the held-act store and the pipeline route. */
  acts?: PendingPipelineActs;
  ports?: PipelinePorts;
}

type EditField = "title" | "description" | "details";

interface Editing {
  baseline?: BoardTask;
  field: EditField;
  draft: string;
  /** The field as the edit found it: a save whose stored field still reads
      this goes onto the stored text, whatever else moved there. */
  base: string;
  /** A refusal's words, or the text an agent wrote meanwhile. */
  note: { kind: "failed"; text: string } | { kind: "incoming"; value: string } | null;
}

interface Agent {
  file: FileEntry;
  stage: { pipeline: Pipeline; stage: PipelineStage } | null;
}

/** Links a lane block on screen already draws, taken off the task's own row. */
function withoutShown(resolved: ResolvedWorkLinks | null, shown: ReadonlySet<string>): ResolvedWorkLinks | null {
  if (!resolved || !shown.size) return resolved;
  return { ...resolved, links: resolved.links.filter((link) => !shown.has(link.key)) };
}

function agentRank(file: FileEntry, now: number): number {
  const state = mobileRowState(file, now);
  if (state.key === "working" || state.key === "held") return 0;
  if (state.badge) return 1;
  return 2;
}

function agentAt(file: FileEntry): number {
  return typeof file.lastAgentWorkAt === "number" && Number.isFinite(file.lastAgentWorkAt) ? file.lastAgentWorkAt : file.mtime * 1000;
}

function contextLine(t: TFunction, status: TaskStatus, agents: number, pipelines: number): string {
  return [
    t(STATUS_LABEL[status]),
    agents ? t("mobile2.kanban.agents", { count: agents }) : null,
    pipelines ? t("mobile2.task.pipelines", { count: pipelines }) : null,
  ].filter(Boolean).join(" · ");
}

/* ── The editor ─────────────────────────────────────────────────────────── */

/** A field edited in place: Enter saves a title, Save saves any field,
    leaving the field saves, Esc and Cancel drop the draft. */
function FieldEditor({ field, editing, onDraft, onSave, onCancel, onUseTheirs }: {
  field: EditField;
  editing: Editing;
  onDraft: (draft: string) => void;
  onSave: (blur?: boolean) => void;
  onCancel: () => void;
  onUseTheirs: () => void;
}) {
  const { t } = useLocale();
  const ref = useRef<HTMLTextAreaElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const grow = () => {
    const element = ref.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(field === "title" ? 180 : 320, element.scrollHeight + 2)}px`;
  };
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
    grow();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);
  const label = field === "title" ? t("kanban.editTitleAria") : field === "details" ? t("kanban.editDetailsAria") : t("kanban.editDescriptionAria");
  /* The editor's own buttons keep the focus, so pressing them is not leaving. */
  const keep = (event: { preventDefault: () => void }) => event.preventDefault();
  const button = "inline-flex min-h-11 min-w-11 items-center justify-center rounded-full px-4 text-ui font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
  return (
    <div ref={wrap} data-phone-task-editor={field} className="flex flex-col gap-1.5">
      <textarea
        ref={ref}
        value={editing.draft}
        aria-label={label}
        rows={field === "title" ? 2 : 4}
        maxLength={field === "title" ? 200 : undefined}
        placeholder={field === "title" ? t("kanban.editTitlePlaceholder") : field === "details" ? t("kanban.editDetailsPlaceholder") : t("kanban.editDescriptionPlaceholder")}
        className={`w-full resize-none rounded-[10px] border border-border bg-card px-3 py-2 text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${field === "title" ? "text-title font-semibold leading-[1.3]" : field === "details" ? "font-mono text-ui leading-[1.45]" : "text-body leading-[1.45]"}`}
        onChange={(event) => {
          onDraft(event.target.value);
          grow();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          } else if (event.key === "Enter" && (field === "title" || event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            onSave();
          }
        }}
        onBlur={(event) => {
          if (wrap.current && event.relatedTarget instanceof Node && wrap.current.contains(event.relatedTarget)) return;
          onSave(true);
        }}
      />
      {editing.note ? (
        <div role={editing.note.kind === "failed" ? "alert" : "status"} data-phone-task-edit-note={editing.note.kind} className={`flex flex-col gap-1 rounded-[10px] px-3 py-2 text-label ${editing.note.kind === "failed" ? "bg-danger-soft text-danger" : "bg-info-soft text-secondary"}`}>
          <span className="[overflow-wrap:anywhere]">
            {editing.note.kind === "failed"
              ? t("kanban.notSaved", { error: editing.note.text })
              : t(field === "title" ? "kanban.incomingTitle" : "kanban.incomingDescription", { value: editing.note.value })}
          </span>
          {editing.note.kind === "incoming" ? (
            <button type="button" className={`${button} self-start px-0 text-accent`} onPointerDown={keep} onMouseDown={keep} onClick={onUseTheirs}>
              {t("kanban.useTheirs")}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <button type="button" data-phone-task-edit-cancel className={`${button} text-secondary active:bg-sunken`} onPointerDown={keep} onMouseDown={keep} onClick={onCancel}>
          {t("kanban.editCancel")}
        </button>
        <button type="button" data-phone-task-edit-save className={`${button} bg-accent text-white active:opacity-90`} onPointerDown={keep} onMouseDown={keep} onClick={() => onSave()}>
          {t("kanban.editSave")}
        </button>
      </div>
    </div>
  );
}

/* ── Sections ───────────────────────────────────────────────────────────── */

/** A pipeline being drafted from the task's conversation, or the answer that it was not, in place on the task. */
function ConversationDraftNote({ attempt, store }: { attempt: ConversationDraftAttempt; store: ConversationDrafts }) {
  const { t } = useLocale();
  const ref = useRef<HTMLDivElement>(null);
  useDroppedFocus(ref, attempt.phase);
  const title = cleanTitle(attempt.source.title, 90);
  const button = "inline-flex min-h-11 items-center rounded-[8px] px-2 text-ui font-semibold text-accent underline underline-offset-2 active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
  if (attempt.phase === "creating" || attempt.phase === "checking") {
    return (
      <p role="status" data-conversation-draft={attempt.phase} className="m-0 shrink-0 rounded-[12px] bg-accent-soft px-3 py-2.5 text-ui text-accent [overflow-wrap:anywhere]">
        {attempt.phase === "creating" ? t("kanban.fromConversation.preparing", { title, branch: attempt.source.branch }) : t("kanban.fromConversation.checking", { title })}
      </p>
    );
  }
  if (attempt.phase === "checked" && attempt.checked) {
    /* What the conversation reads now, before anything is posted for it. */
    const checked = attempt.checked;
    return (
      <div ref={ref} role="status" data-conversation-draft="checked" className="flex shrink-0 flex-col gap-1 rounded-[12px] bg-accent-soft px-3 pt-2.5 pb-1 text-ui text-accent">
        <p className="m-0 [overflow-wrap:anywhere]">{t("kanban.fromConversation.checked", { title, branch: attempt.source.branch })}</p>
        <span className="flex flex-wrap gap-x-2">
          <button type="button" className={button} data-conversation-draft-create="" onClick={() => void store.create(attempt.taskId, checked)}>{t("kanban.fromConversation.create")}</button>
          <button type="button" className={button} data-conversation-draft-dismiss="" onClick={() => store.dismiss(attempt.taskId)}>{t("common.close")}</button>
        </span>
      </div>
    );
  }
  const unknown = attempt.phase === "unknown";
  const changed = !unknown && !attempt.refusal?.retryable;
  return (
    <div ref={ref} role={unknown ? "status" : "alert"} data-conversation-draft={attempt.phase} data-conversation-draft-code={attempt.refusal?.code ?? ""} className={`flex shrink-0 flex-col gap-1 rounded-[12px] px-3 pt-2.5 pb-1 text-ui ${unknown ? "bg-warning-soft text-primary" : "bg-danger-soft text-danger"}`}>
      <p className="m-0 [overflow-wrap:anywhere]">{unknown ? t("kanban.fromConversation.unknown") : t("kanban.fromConversation.notCreated", { reason: conversationRefusalText(t, attempt.refusal) })}</p>
      <span className="flex flex-wrap gap-x-2">
        <button type="button" className={button} data-conversation-draft-retry="" onClick={() => void store.retry(attempt.taskId)}>
          {unknown ? t("kanban.pipelineAct.checkAgain") : changed ? t("kanban.fromConversation.refresh") : t("kanban.retry")}
        </button>
        {unknown ? null : <button type="button" className={button} data-conversation-draft-dismiss="" onClick={() => store.dismiss(attempt.taskId)}>{t("common.close")}</button>}
      </span>
    </div>
  );
}

/** A conversation owed an answer the task's blocks do not already carry: a
    question or a plan to approve (§3.5, 3). */
function AskCard({ file, now, onOpen }: { file: FileEntry; now: number; onOpen: () => void }) {
  const { t } = useLocale();
  const state = mobileRowState(file, now);
  const question = file.pendingQuestion?.questions?.[0]?.question?.trim() || cleanTitle(file.title ?? "", 140);
  const model = fileModelLabel(file);
  return (
    <div data-phone-task-ask={file.path} className={`flex flex-col gap-1.5 rounded-[12px] bg-card px-3 pb-1 pt-2.5 ${NEEDS_EDGE}`}>
      <span className="flex min-w-0 items-center gap-[5px] text-label tabular-nums text-muted">
        {state.badge ? (
          <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-warning-soft px-[7px] text-caption font-semibold leading-none text-warning">{t(BADGE_LABEL[state.badge])}</span>
        ) : null}
        <span className="inline-flex shrink-0"><EngineMark engine={file.engine} size={16} working={state.key === "working"} /></span>
        {model ? <span className="min-w-0 truncate">{model}</span> : null}
        {state.seconds !== null ? <><Sep /><span className="shrink-0">{humanizeDuration(blockAgeSeconds(state.seconds))}</span></> : null}
      </span>
      <p className="m-0 line-clamp-3 text-body leading-[1.35] text-primary [overflow-wrap:anywhere]">{question}</p>
      <button
        type="button"
        data-phone-task-answer={file.path}
        className="inline-flex min-h-11 items-center gap-1 self-end rounded-full px-3 text-ui font-semibold text-accent active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        onClick={onOpen}
      >
        {t("mobile2.task.answer")}
        <ChevronRight className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}

const openRecorded = (ref: KanbanRecordedConversation) => { window.location.hash = formatConversationHash({ conversationId: ref.conversationId ?? undefined, path: ref.path ?? "" }); };

function RecordedConversations({ rows }: { rows: readonly KanbanRecordedConversation[] }) {
  const { t } = useLocale();
  return (
    <ul className="m-0 flex max-h-[240px] list-none flex-col overflow-y-auto p-0">
      {rows.map((ref, index) => (
        <li key={ref.key} className="border-t border-border">
          <button
            type="button"
            data-phone-task-not-loaded={ref.key}
            aria-label={t("kanban.past.elsewhereOpenAria", { n: index + 1 })}
            className="flex min-h-11 w-full items-center gap-2 py-1.5 pl-3 pr-2.5 text-left text-ui font-semibold text-primary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
            onClick={() => openRecorded(ref)}
          >
            <span className="min-w-0 flex-1 truncate">{t("kanban.past.elsewhereRow", { n: index + 1 })}</span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The conversations the task's lanes ran, newest first, each named by its
    stage and attempt over its date and lane. The list scrolls inside 4.6 rows
    of 57 px: the cut shows the next row's name, so the list reads as going on. */
function EarlierConversations({ taskId, rows, pipelines }: { taskId: string; rows: readonly KanbanStageConversation[]; pipelines: readonly Pipeline[] }) {
  const { t, locale } = useLocale();
  const [open, setOpen] = useMobileScreenState({ kind: "task", id: taskId }, "stageConversations", false);
  return (
    <div className="shrink-0 overflow-hidden rounded-[12px] bg-card shadow-1">
      <button type="button" className={`${ROW} min-h-12`} data-phone-task-earlier="" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <ScrollText className="h-4 w-4 shrink-0 text-muted" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-body font-semibold text-primary">{t("mobile2.task.earlierConversations", { count: rows.length })}</span>
        <ChevronRight className={`h-[18px] w-[18px] shrink-0 text-muted ${open ? "rotate-90" : ""}`} aria-hidden />
      </button>
      {open ? (
        <ul className="m-0 flex max-h-[262px] list-none flex-col overflow-y-auto p-0">
          {rows.map((ref) => {
            const pipeline = pipelines.find((one) => one.id === ref.laneId);
            const stage = pipeline?.stages.find((one) => one.id === ref.stageId);
            const name = stage || ref.stageId ? stageDisplayName(t, stage ?? { id: ref.stageId!, kind: "run" }) : roleNameById(t, "reviewer");
            const label = pastAttemptLabel(t, ref.place, name);
            const detail = [
              ref.atMs ? dateTimeText(ref.atMs, locale, browserZone()) : null,
              ref.relaunch ? t("mobile2.task.earlierRelaunch", { n: ref.relaunch }) : null,
              pipeline ? pipelineTitle(t, pipeline) : ref.laneId ? t("mobile2.task.earlierLane", { id: ref.laneId }) : null,
            ].filter(Boolean).join(" · ");
            return (
              <li key={ref.key} className="shrink-0 border-t border-border">
                <button
                  type="button"
                  data-phone-task-not-loaded={ref.key}
                  aria-label={t("kanban.past.openAria", { label: [label, detail].filter(Boolean).join(", ") })}
                  className="flex min-h-14 w-full items-center gap-2 py-1.5 pl-3 pr-2.5 text-left active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
                  onClick={() => openRecorded(ref)}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-ui font-semibold text-primary">{label}</span>
                    {detail ? <span className="truncate text-label tabular-nums text-muted">{detail}</span> : null}
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

/** Earlier attempts and review rounds of the task's lanes, newest first,
    folded to one row (§3.5, 7). A row whose transcript is in the scan opens it. */
function EarlierAttempts({ taskId, lanes, past, elsewhere, files, nowMs, onOpen }: {
  taskId: string;
  lanes: readonly KanbanPipeline[];
  past: NonNullable<ReturnType<typeof cardOfTask>>["past"];
  /** The task's conversations this board did not load: one line, never rows of their own. */
  elsewhere: readonly KanbanRecordedConversation[];
  files: readonly FileEntry[];
  nowMs: number;
  onOpen: (file: FileEntry) => void;
}) {
  const { t } = useLocale();
  /* Open or folded as the operator left it when Back returns here (#2105). */
  const [open, setOpen] = useMobileScreenState({ kind: "task", id: taskId }, "earlier", false);
  const [listed, setListed] = useState(false);
  const names = useMemo(() => new Map(lanes.map((lane) => [lane.pipeline.id, stageNames(t, lane.pipeline)] as const)), [lanes, t]);
  if (!past.length && !elsewhere.length) return null;
  const age = (atMs: number) => (atMs ? humanizeDuration(blockAgeSeconds((nowMs - atMs) / 1000)) : "");
  return (
    <section data-phone-task-past={past.length} data-phone-task-elsewhere={elsewhere.length} className="shrink-0 overflow-hidden rounded-[12px] bg-card shadow-1">
      <button
        type="button"
        aria-expanded={open}
        data-phone-task-past-toggle=""
        className="flex min-h-11 w-full items-center gap-2 px-3 text-left text-body font-semibold text-secondary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
        onClick={() => setOpen((value) => !value)}
      >
        <ScrollText className="h-4 w-4 shrink-0 text-muted" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{past.length ? t("kanban.past.head", { count: past.length }) : t("kanban.past.elsewhereHead", { count: elsewhere.length })}</span>
        <ChevronRight className={`h-[18px] w-[18px] shrink-0 text-muted transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} aria-hidden />
      </button>
      {open ? (
        <ul className="m-0 flex list-none flex-col p-0">
          {past.map((row) => {
            const label = pastAttemptLabel(t, row, names.get(row.pipelineId)?.get(row.stageId) ?? row.stageId);
            const state = pastAttemptState(t, row);
            const tone = pastAttemptTone(row);
            const file = stageConversationFile(t, lanes.map((lane) => lane.pipeline), files, { conversationId: row.conversation.conversationId, agentPath: row.conversation.path });
            const Tag = file ? "button" : "div";
            return (
              <li key={row.key} className="border-t border-border">
                <Tag
                  {...(file ? { type: "button" as const, onClick: () => onOpen(file), "aria-label": t("kanban.past.openAria", { label }) } : {})}
                  data-phone-task-past-row={row.key}
                  className={`flex min-h-11 w-full items-center gap-2 py-1.5 pl-3 pr-2.5 text-left text-label tabular-nums ${file ? "active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40" : ""}`}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="min-w-0 truncate text-ui font-semibold text-primary">{label}</span>
                    <span className="min-w-0 truncate text-muted">
                      {state ? <span className={tone === "ok" ? "text-success" : tone === "bad" ? "text-danger" : ""}>{state}</span> : null}
                      {state && row.atMs ? " · " : ""}
                      {age(row.atMs)}
                      {file ? "" : `${state || row.atMs ? " · " : ""}${t("kanban.past.none")}`}
                    </span>
                  </span>
                  {file ? <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden /> : null}
                </Tag>
              </li>
            );
          })}
        </ul>
      ) : null}
      {open && elsewhere.length ? (
        <div className="border-t border-border">
          <button
            type="button"
            aria-expanded={listed}
            data-phone-task-elsewhere-toggle=""
            className="flex min-h-11 w-full items-center gap-2 px-3 text-left text-label text-muted active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
            onClick={() => setListed((value) => !value)}
          >
            <span className="min-w-0 flex-1 truncate">{t("kanban.past.elsewhere", { count: elsewhere.length })} · {t(listed ? "kanban.past.elsewhereHide" : "kanban.past.elsewhereShow")}</span>
            <ChevronRight className={`h-4 w-4 shrink-0 transition-transform motion-reduce:transition-none ${listed ? "rotate-90" : ""}`} aria-hidden />
          </button>
          {listed ? (
            <RecordedConversations rows={elsewhere} />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/* ── The screen ─────────────────────────────────────────────────────────── */

/** The task's launches that did not start. One is its own row; more fold
    behind one summary row that opens on tap, with Dismiss all beside it. */
function UnstartedLaunches({ taskId, title, launches, onOpen }: {
  taskId: string;
  title: string;
  launches: readonly KanbanUnstartedLaunch[];
  onOpen: (file: FileEntry) => void;
}) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const action = "min-h-11 shrink-0 rounded-[8px] px-3 text-ui font-semibold text-accent active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
  const frame = (failed: boolean) => `flex min-h-14 w-full flex-wrap items-center gap-x-2 rounded-[12px] border px-3 py-2 ${failed ? "border-danger/40" : "border-dashed border-border"}`;
  const words = (failed: boolean) => `min-w-0 flex-1 truncate text-body ${failed ? "font-semibold text-danger" : "text-muted"}`;
  const row = (launch: KanbanUnstartedLaunch) => (
    <div
      key={launch.key}
      data-phone-task-unstarted={launch.key}
      data-phone-task-launch-failed={launch.failed ? launch.key : undefined}
      title={t(launch.failed ? "kanban.launchFailedHint" : "kanban.launchNotStartedHint")}
      className={frame(Boolean(launch.failed))}
    >
      <span className={words(Boolean(launch.failed))}>
        {t(launch.failed ? "kanban.launchFailed" : "kanban.launchNotStarted")}
      </span>
      {launch.failed ? (
        <button
          type="button"
          data-phone-launch-open={launch.key}
          aria-label={t("kanban.openFailedLaunchAria", { title })}
          className={action}
          onClick={() => onOpen(launch.failed!.file)}
        >
          {t("kanban.openFailedLaunch")}
        </button>
      ) : null}
      {launch.dismissable ? (
        <button
          type="button"
          data-phone-launch-dismiss={launch.key}
          aria-label={t("kanban.dismissLaunchAria", { title })}
          className={action}
          onClick={() => { void dismissUnstartedLaunch(taskId, launch); }}
        >
          {t("kanban.dismissLaunch")}
        </button>
      ) : null}
      {launch.failed?.error ? (
        <p data-phone-launch-error={launch.key} className="m-0 line-clamp-2 basis-full break-words pb-1 text-ui text-secondary">{launch.failed.error}</p>
      ) : null}
    </div>
  );
  if (launches.length === 1) return row(launches[0]!);
  const dismissable = launches.filter((launch) => launch.dismissable);
  const failed = launches.some((launch) => launch.failed);
  return (
    <>
      <div data-phone-task-unstarted-summary={launches.length} className={frame(failed)}>
        <button
          type="button"
          aria-expanded={open}
          aria-label={t(open ? "kanban.launchesNotStartedHide" : "kanban.launchesNotStartedShow", { count: launches.length })}
          data-phone-launches-toggle=""
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-[8px] text-left active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          onClick={() => setOpen((value) => !value)}
        >
          <ChevronRight className={`h-[18px] w-[18px] shrink-0 text-muted transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} aria-hidden />
          <span className={words(failed)}>{t("kanban.launchesNotStarted", { count: launches.length })}</span>
        </button>
        {dismissable.length ? (
          <button
            type="button"
            data-phone-launches-dismiss-all=""
            aria-label={t("kanban.dismissAllLaunchesAria", { count: dismissable.length, title })}
            className={action}
            onClick={() => { void dismissUnstartedLaunches(taskId, dismissable); }}
          >
            {t("kanban.dismissAllLaunches")}
          </button>
        ) : null}
      </div>
      {open ? launches.map(row) : null}
    </>
  );
}

export function MobileTaskScreen(props: MobileTaskScreenProps) {
  const { t } = useLocale();
  const { taskId, files, flows, now } = props;
  const nav = useMobileNavStore();
  const navState = useMobileNav();
  const linkIndex = useWorkLinks();
  const own = useTaskMutations(props.allTasks, props.mutationPorts);
  const mutations = props.mutations ?? own;
  const { controller, statuses } = mutations;
  const { model, allTasks } = usePhoneBoardModel(props, mutations);
  const stored = useRef(new Map<string, BoardTask>());
  stored.current = new Map(props.allTasks.map((entry) => [entry.id, entry] as const));
  const task = allTasks.find((entry) => entry.id === taskId) ?? null;
  /* A task another machine runs draws that machine's lanes and says where it is managed. */
  const remoteFeed = useRemoteFeed(props.project);
  const remote = useMemo(() => remoteCardFor(task, remoteFeed), [task, remoteFeed]);
  const card = useMemo(() => cardOfTask(model, taskId), [model, taskId]);
  const status: TaskStatus = card?.status ?? statuses.get(taskId) ?? (task ? taskBoardStatus(task) : "inbox");
  const nowMs = now * 1000;
  /* The head's status when a lane waits on the operator's answer or launches with it (#5088). */
  const headState = card ? cardState(card, now) : null;
  const answerHead = headState?.subject.kind === "lane" && headState.subject.lane.answer ? headState : null;

  const lane = usePhonePipelineActs({ ports: props.ports ?? browserPipelinePorts, acts: props.acts ?? pendingPipelineActs });

  /* The task's lanes: the card's, else the ones that name the task (a task
     the board draws no card for still shows its work). A lane whose close is
     on its way is gone on the tap. */
  const closing = props.closing;
  const lanes = useMemo(() => {
    const flowsById = new Map(flows.map((flow) => [flow.id, flow] as const));
    if (card) return card.pipelines.filter((summary) => !closing?.includes(summary.pipeline.id));
    const named = props.pipelines.filter((pipeline) => pipeline.taskIds?.includes(taskId) && !closing?.includes(pipeline.id));
    const working = workingStageConversations(named, files, now);
    return named.map((pipeline) => summarizePipeline(pipeline, flowsById, working));
  }, [card, props.pipelines, flows, files, now, taskId, closing]);
  const ordered = useMemo(() => lanes
    .map((summary, index) => ({ summary, index }))
    .sort((a, b) => LANE_RANK[a.summary.pipeline.state] - LANE_RANK[b.summary.pipeline.state] || a.index - b.index)
    .map((entry) => entry.summary), [lanes]);
  /* A completed lane whose merge still moves or stopped on the operator stays
     out of the fold (#2187 §6). */
  const folds = (summary: KanbanPipeline) => pipelineEnded(summary.pipeline) && !laneMergeUnsettled(summary.pipeline);
  const live = ordered.filter((summary) => !folds(summary));
  const ended = ordered.filter(folds);
  /* The finished lanes stay open or folded as the operator left them when
     Back returns here (#2105). */
  const [endedOpen, setEndedOpen] = useMobileScreenState({ kind: "task", id: taskId }, "ended", false);

  /* The task's conversations: its members and the ones it shares with
     another card, working first, then those that ask, then by recency. */
  const agents = useMemo<Agent[]>(() => {
    const seen = new Set<string>();
    const list: Agent[] = [];
    const add = (file: FileEntry, stage: Agent["stage"]) => {
      if (seen.has(file.path)) return;
      seen.add(file.path);
      list.push({ file, stage });
    };
    if (card) {
      for (const member of card.members) add(member.file, member.stage);
      for (const mirror of card.mirrors) add(mirror.file, null);
    } else if (task) {
      const byPath = new Map(files.map((file) => [file.path, file] as const));
      for (const assignment of task.assignments) {
        const file = assignment.path ? byPath.get(assignment.path) : undefined;
        if (file) add(file, null);
      }
    }
    return list.sort((a, b) => agentRank(a.file, now) - agentRank(b.file, now) || agentAt(b.file) - agentAt(a.file));
  }, [card, task, files, now]);
  const partialRefs = Boolean(task?.omitted?.recorded);
  const notLoadedRefs = partialRefs ? [] : card?.notLoadedRefs ?? [];
  const stageRefs = partialRefs ? [] : card?.stageRefs ?? [];
  const unstarted = card?.unstarted ?? [];
  const asks = agents.filter(({ file }) => {
    const badge = mobileRowState(file, now).badge;
    return badge === "question" || badge === "plan";
  });
  const onShown = props.onShown;
  const shownKey = agents.map((agent) => agent.file.path).join("\n");
  useEffect(() => {
    onShown?.(shownKey ? shownKey.split("\n") : []);
  }, [shownKey, onShown]);

  /* The card decides the name, borrowed title included: a placeholder no
     agent will name reads the same here as on the board. */
  const title = task ? (card?.titlePending ? t("kanban.untitled") : (card?.title || textField(task.text, "title")) || t("kanban.untitled")) : "";
  const pendingTitle = card ? card.titlePending : Boolean(task && !textField(task.text, "title"));
  const description = task ? textField(task.text, "description") : "";
  const tickNotice = task ? isSeatTickNotice(task.text) : false;
  const details = task?.details ?? "";
  /* The screen is the opened card: it reads the full task, and the details
     stay closed to edits until that record is here
     (docs/design/board-cold-load-summary.md, "Card open"). A restored screen
     whose task the summary left out reads it the same way. */
  const fullTask = useTaskRecord(taskId, task ? Boolean(task.omitted) : props.catalogReady !== false);
  const detailsOmitted = Boolean(task?.omitted?.details);
  const receiptTitle = cleanTitle(title, 48);
  const chipTitle = taskChipTitle(title);

  /* ── Edits ────────────────────────────────────────────────────────────── */
  const [editing, setEditing] = useState<Editing | null>(null);
  /* The edit on screen. A save takes it once: Save, Enter and the field's
     blur can all ask for the same edit, and only the first one writes. */
  const activeEdit = useRef<Editing | null>(null);
  activeEdit.current = editing;
  const [detailsOpen, setDetailsOpen] = useMobileScreenState({ kind: "task", id: taskId }, "details", false);
  const readingDetails = detailsOpen && detailsOmitted;
  const startEdit = (field: EditField) => {
    if (!task) return;
    /* Until the full record is here the row opens and says it is loading. */
    if (field === "details" && task.omitted?.details) { setDetailsOpen(true); return; }
    const base = field === "details" ? details : textField(task.text, field);
    setEditing({ field, baseline: field === "details" ? task : undefined, draft: field === "title" ? (pendingTitle ? "" : title) : base, base, note: null });
    if (field === "details") setDetailsOpen(true);
  };
  const save = async (entry: Editing): Promise<void> => {
    const raw = stored.current.get(taskId);
    if (!raw || !task || activeEdit.current !== entry) return;
    if (entry.field === "details" && (raw.omitted?.details || task.omitted?.details)) return;
    activeEdit.current = null;
    const value = entry.draft.trim();
    setEditing(null);
    let outcome: FieldEditOutcome;
    if (entry.field === "details") {
      if ((task.details ?? "") === value) return;
      const theirs = task.details ?? "";
      if (entry.base !== theirs) {
        setEditing({ ...entry, base: theirs, baseline: task, note: { kind: "incoming", value: theirs } });
        return;
      }
      outcome = await controller.edit(entry.baseline ?? raw, { field: "details", value });
    } else {
      const field = entry.field;
      if (field === "title" && !value) {
        setEditing({ ...entry, note: { kind: "failed", text: t("kanban.titleRequired") } });
        return;
      }
      if (textField(task.text, field) === value && !(field === "title" && pendingTitle)) return;
      outcome = await controller.edit(raw, {
        field: "text",
        value: withField(task.text, field, value),
        rebase: (storedText) => (textField(storedText, field) === entry.base ? withField(storedText, field, value) : null),
      });
    }
    if (outcome.kind === "failed") {
      const error = outcome.error.trim();
      setEditing({ ...entry, note: { kind: "failed", text: /[.!?…]$/.test(error) ? error : `${error}.` } });
    } else if (outcome.kind === "conflict") {
      /* An agent wrote this field meanwhile: the editor comes back with the
         operator's draft, and their text beside it. */
      const server = typeof outcome.serverValue === "string" ? outcome.serverValue : "";
      const theirs = entry.field === "details" ? server : textField(server, entry.field);
      if (theirs !== value) setEditing({ ...entry, base: theirs, baseline: outcome.task, note: { kind: "incoming", value: theirs } });
    }
  };
  const editorFor = (field: EditField) => (editing?.field === field ? (
    <FieldEditor
      field={field}
      editing={editing}
      onDraft={(draft) => setEditing((current) => (current ? { ...current, draft } : current))}
      onSave={(blur) => {
        if (editing && !(blur && editing.note?.kind === "incoming")) void save(editing);
      }}
      onCancel={() => setEditing(null)}
      onUseTheirs={() => setEditing((current) => (current?.note?.kind === "incoming" ? { ...current, draft: current.note.value, base: current.note.value, note: null } : current))}
    />
  ) : null);

  /* ── Status, colour, hide ─────────────────────────────────────────────── */
  const [holdEditing, setHoldEditing] = useState(false);
  const move = (from: TaskStatus, to: TaskStatus, receipt: boolean, options: StatusMoveOptions = {}): void => {
    const raw = stored.current.get(taskId);
    if (!raw || (from === to && !Object.hasOwn(options, "hold") && !Object.hasOwn(options, "restoreHold"))) return;
    void controller.move(raw, to, options).then((outcome: StatusMoveOutcome) => {
      if (outcome.kind === "saved" && receipt) showReceipt(t("mobile2.kanban.moved", { column: t(STATUS_LABEL[outcome.task.status]) }), {
        kind: "undo",
        run: () => move(outcome.task.status, outcome.from, false, { fenced: true, lineage: outcome.lineage, restoreHold: outcome.fromHold }),
      });
      if (outcome.kind === "failed") showReceipt(t("kanban.moveFailed", { title: receiptTitle, error: outcome.error }), null, { error: true });
      else if (outcome.kind === "conflict") showReceipt(t("kanban.movedElsewhere", { title: receiptTitle, status: t(STATUS_LABEL[outcome.serverStatus]) }), null, { error: true });
    });
  };
  const setColour = (color: TaskColor | null): void => {
    const raw = stored.current.get(taskId);
    if (!raw) return;
    void controller.edit(raw, { field: "color", value: color }).then((outcome) => {
      if (outcome.kind === "failed") showReceipt(t("kanban.colorFailed", { title: receiptTitle, error: outcome.error }), null, { error: true });
    });
  };
  const setPriority = (priority: TaskPriority): void => {
    const raw = stored.current.get(taskId);
    if (!raw) return;
    void controller.edit(raw, { field: "priority", value: priority }).then((outcome) => {
      if (outcome.kind === "failed") showReceipt(t("kanban.priorityFailed", { title: receiptTitle, error: outcome.error }), null, { error: true });
    });
  };
  const hidden = Boolean(task?.groupHidden);
  const setHidden = (hide: boolean, receipt = true): void => {
    const raw = stored.current.get(taskId);
    if (!raw) return;
    if (receipt) {
      showReceipt(
        hide
          ? card?.working ? t("kanban.hiddenReceiptWorking", { title: receiptTitle, count: card.working }) : t("kanban.hiddenReceipt", { title: receiptTitle })
          : t("kanban.restoredReceipt", { title: receiptTitle }),
        { kind: "undo", run: () => setHidden(!hide, false) },
      );
    }
    void controller.edit(raw, hide ? { field: "hide", value: true, replaces: raw.groupHidden?.at ?? null } : { field: "hide", value: false }).then((outcome) => {
      if (outcome.kind !== "failed") return;
      showReceipt(
        !hide ? t("kanban.showFailed", { title: receiptTitle, error: outcome.error })
          : outcome.code === "TASK_HIDE_PROTECTED" ? t("kanban.hideProtected", { title: receiptTitle }) : t("kanban.hideFailed", { title: receiptTitle, error: outcome.error }),
        null,
        { error: true },
      );
    });
  };
  /* «Ask»: this task becomes a chip in the project's orchestrator composer,
     and the operator goes to the seat's conversation to say what about it. The
     screen is pushed over the board, so ‹ from the seat comes back here. */
  const askOrchestrator = () => {
    if (!task) return;
    if (!addTaskChip(props.project, { id: task.id, title: chipTitle, color: task.color ?? null, icon: task.icon ?? null })) {
      showReceipt(t("taskChip.full"), null, { error: true });
      return;
    }
    void designatedManagerConversationId(props.project).then((seatId) => {
      const seat = seatId ? files.find((entry) => entry.conversationId === seatId) : undefined;
      if (seat) props.onOpenConversation(seat);
      else showReceipt(t("taskChip.added", { title: receiptTitle }));
    });
  };
  const addAgent = () => {
    if (!task || !props.onAddAgent) return;
    props.onAddAgent({ id: card?.id ?? `task:${task.id}`, task: stored.current.get(taskId) ?? task, title });
  };

  /* ── Lanes ────────────────────────────────────────────────────────────── */
  const stageFile = (pipeline: Pipeline, stageId: string): FileEntry | null => stageConversationFile(t, [pipeline], files, attemptConversation(pipeline, stageId, latestAttempt(pipeline, stageId)));
  const openStage = (pipeline: Pipeline, stage: PipelineStage): void => {
    const file = stageFile(pipeline, stage.id);
    /* A stage with no conversation yet is configured on its pipeline's screen,
       which opens on that stage's ⚙ sheet when it has not started. */
    if (file) {
      props.onOpenConversation(file);
      return;
    }
    if (stageConfigurable(pipeline, stage.id)) requestPipelineStage(pipeline.id, stage.id);
    props.onOpenPipeline(pipeline);
  };
  /* «Answer» on the board's card can open this screen with a lane's sheet open (§4.3). */
  const [laneFor, setLaneFor] = useState<string | null>(() => props.openLane ?? takeRequestedLane(taskId));
  const openedLane = useRef(laneFor);
  useEffect(() => {
    if (openedLane.current) nav.openSheet("lane");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the lane the screen opened with
  }, []);
  const [linksFor, setLinksFor] = useState<WorkLinkTarget | null>(null);
  const [menuFace, setMenuFace] = useState<"task" | "colour" | "priority">("task");
  useEffect(() => {
    if (navState.sheet !== "menu") setMenuFace("task");
  }, [navState.sheet]);
  const openLinks = (target: WorkLinkTarget) => {
    setLinksFor(target);
    nav.openSheet("links");
  };
  /* «Pipeline from conversation…» (variant 3): the menu sheet names the
     source and its branch, read while the sheet shows the task's own face. */
  const drafts = props.conversationDrafts ?? null;
  const sourceFile = useMemo(() => (card && !remote ? conversationSourceFile(card.members.map((member) => member.file)) : null), [card, remote]);
  const menuShown = navState.sheet === "menu" && menuFace === "task" && Boolean(task) && Boolean(drafts);
  const sourcePreview = useConversationPreview(sourceFile, task ? taskId : null, menuShown);
  const draftAttempt = useConversationDraftAttempt(drafts, taskId);
  const landed = useLandedDraft(drafts, taskId);
  /* The draft the server answered opens as the pipeline screen over this task, once the scan carries it. */
  const { pipelines: projectPipelines, onOpenPipeline } = props;
  useEffect(() => {
    if (!landed || !drafts) return;
    const pipeline = projectPipelines.find((entry) => entry.id === landed);
    if (!pipeline) return;
    drafts.take(taskId);
    onOpenPipeline(pipeline);
  }, [landed, drafts, projectPipelines, onOpenPipeline, taskId]);
  const laneBlock = (summary: KanbanPipeline) => {
    const { pipeline } = summary;
    /* Amber only where a form waits on the operator; a parked lane is its seat's. */
    const needs = laneState(pipeline).owner === "you";
    /* A live lane shows its stages as the pipeline screen draws them (#2148):
       numbered rows with who runs each, and the current stage's report and
       "Open conversation", so the usual next tap is on this screen. A
       finished lane keeps the one-row chain. */
    if (!pipelineEnded(pipeline)) {
      return (
        <div key={pipeline.id} data-phone-task-lane={pipeline.id} data-needs={needs ? "1" : undefined} className="shrink-0">
          <PipelineBlock
            summary={summary}
            density="screen"
            embedded
            nowMs={nowMs}
            ports={props.ports}
            taskId={taskId}
            acting={lane.acting(pipeline)}
            onOpenStage={openStage}
            onOpenStages={props.onOpenPipeline}
            onMenu={(entry) => {
              setLaneFor(entry.id);
              nav.openSheet("lane");
            }}
          />
        </div>
      );
    }
    return (
      <div
        key={pipeline.id}
        data-phone-task-lane={pipeline.id}
        data-needs={needs ? "1" : undefined}
        className={`phone-lane shrink-0 rounded-[12px] bg-card px-3 pb-1.5 pt-1 ${needs ? NEEDS_EDGE : "shadow-1"} ${pipelineEnded(pipeline) ? "bg-quiet" : ""}`}
      >
        <PipelineBlock
          summary={summary}
          density="task"
          nowMs={nowMs}
          ports={props.ports}
          taskTitle={pendingTitle ? null : title}
          taskId={taskId}
          acting={lane.acting(pipeline)}
          onOpenStage={openStage}
          onOpenStages={props.onOpenPipeline}
          onMenu={(entry) => {
            setLaneFor(entry.id);
            nav.openSheet("lane");
          }}
          onWorkLinks={(target) => openLinks(target)}
        />
      </div>
    );
  };
  /* The task's own row keeps only the links no lane block on screen draws. */
  const laneLinks = new Set(lanes.flatMap((summary) => linkIndex.of({ kind: "pipeline", id: summary.pipeline.id })?.links.map((link) => link.key) ?? []));
  const taskLinks = withoutShown(linkIndex.of({ kind: "task", id: taskId }), laneLinks);
  const endedPrs = ended.flatMap((summary) => {
    const pr = linkIndex.of({ kind: "pipeline", id: summary.pipeline.id })?.links.find((link) => link.kind === "pr");
    return pr ? [`#${pr.number}`] : [];
  });

  const chronology = useMemo(() => (card ? taskChronology({
    taskCreatedAt: task?.createdAt ?? null,
    pipelines: lanes.map((summary) => summary.pipeline),
    past: card.past,
    cleared: card.cleared,
    seatConversationIds: [...(props.seatRefs?.conversationIds ?? []), ...(props.seatRefs?.previous?.conversationIds ?? [])],
  }) : []), [card, task?.createdAt, lanes, props.seatRefs]);
  const finishWaits = taskFinishWaitCount(lanes.map((summary) => summary.pipeline), taskId);

  /* ── Sheets ───────────────────────────────────────────────────────────── */
  const laneSummary = laneFor ? lanes.find((summary) => summary.pipeline.id === laneFor) ?? null : null;
  /* The lane's menu and the links sheet show what this screen chose to open
     them on; an entry that came back without it closes (#2105). */
  useSheetSelection("lane", laneSummary !== null);
  useSheetSelection("links", linksFor !== null);
  /* The sheet row: the conversation and its branch under the label, and a
     reason that holds it back in its own line at full contrast. */
  const fromConversationRow = (close: () => void): ReactNode => {
    if (!drafts || !sourceFile?.conversationId || !task) return null;
    const fileTitle = cleanTitle(sourceFile.title ?? "", 90) || t("kanban.untitledConversation");
    const existing = lanes.find((summary) => summary.pipeline.state === "draft" && summary.pipeline.conversationSource?.conversationId === sourceFile.conversationId)?.pipeline ?? null;
    const state = sourcePreview.state;
    /* A request on its way, or one that may have landed, keeps its own source:
       the row names it and never posts under a new key. */
    const creating = draftAttempt?.phase === "creating" || draftAttempt?.phase === "checking";
    const unanswered = !existing && draftAttempt?.phase === "unknown";
    const held = !existing && (creating || unanswered) && draftAttempt ? { title: cleanTitle(draftAttempt.source.title, 90) || fileTitle, branch: draftAttempt.source.branch } : null;
    const source = state?.kind === "ready" ? state.source : null;
    /* The conversation's name on one line and its branch on the next, as frame 3a draws them. */
    const hint: { title: string; branch?: string } = existing ? { title: fileTitle, branch: existing.conversationSource!.branch }
      : held ?? (source ? { title: cleanTitle(source.title, 90) || fileTitle, branch: source.branch }
        : { title: !state || state.kind === "pending" ? t("kanban.fromConversation.checking", { title: fileTitle }) : fileTitle });
    const reason = existing || creating ? null
      : unanswered ? t("kanban.fromConversation.unknownRow")
        : state?.kind === "failed" ? conversationRefusalText(t, state.refusal)
          : source && !source.canCreate ? conversationRefusalText(t, source.refusal ?? null) : null;
    const transient = !unanswered && state?.kind === "failed" && (!state.refusal || state.refusal.retryable === true);
    const enabled = Boolean(existing) || unanswered || transient || (Boolean(source?.canCreate) && !creating);
    return (
      <>
        <MobileSheetRow
          icon={<Workflow className="h-[18px] w-[18px]" aria-hidden />}
          label={(
            <span className="flex flex-col gap-0.5 py-1.5">
              <span className="block whitespace-normal [overflow-wrap:anywhere]">{t("kanban.fromConversation.menu")}</span>
              <span className="block whitespace-normal text-label font-normal text-muted" data-phone-from-conversation-hint="">
                <span className="block [overflow-wrap:anywhere]">{hint.title}</span>
                {hint.branch ? <BranchName branch={hint.branch} /> : null}
              </span>
            </span>
          )}
          disabled={!enabled}
          onSelect={() => {
            if (existing) {
              close();
              props.onOpenPipeline(existing);
            } else if (unanswered) {
              close();
              void drafts.retry(taskId);
            } else if (transient) {
              sourcePreview.reload();
            } else if (source?.canCreate) {
              close();
              void drafts.create(taskId, source);
            }
          }}
          attrs={{ "data-phone-task-menu": "fromConversation", "data-phone-from-conversation": existing ? "open" : state?.kind ?? "pending" }}
        />
        {reason ? <p data-phone-task-menu-note="fromConversation" role="status" className="m-0 px-4 pb-1 pl-[46px] text-label text-secondary">{reason}</p> : null}
      </>
    );
  };

  const sheets: SheetRenderer = (name, close) => {
    if (name === "status") {
      return (
        <MobileSheet name="status" title={t("mobile2.task.statusTitle")} onClose={() => { setHoldEditing(false); close(); }}>
          {holdEditing ? <div className="px-4"><TaskHoldEditor hold={task?.hold} onCancel={() => setHoldEditing(false)} onSave={(hold: Partial<TaskHold> | null) => {
            setHoldEditing(false); close();
            move(status, hold ? "blocked" : task && taskHasOwner(task) ? "assigned" : "inbox", true, { hold });
          }} /></div> : <div role="menu" aria-label={t("mobile2.task.statusTitle")} data-phone-task-status-sheet="" className="flex flex-col py-1">
            {KANBAN_STATUSES.map((entry) => {
              const Icon = STATUS_ICON[entry];
              return (
                <MobileSheetRow
                  key={entry}
                  icon={<Icon className="h-[18px] w-[18px]" aria-hidden />}
                  label={(
                    <span className="flex min-w-0 flex-col">
                      <span className="text-body font-semibold text-primary">{t(STATUS_LABEL[entry])}</span>
                      <span className="text-label font-normal text-muted">{t(`kanban.statusHint.${entry}`)}</span>
                    </span>
                  )}
                  selected={entry === status}
                  trailing={entry === status ? <Check className="h-4 w-4 text-accent" aria-hidden /> : undefined}
                  onSelect={() => {
                    if (entry === "blocked") setHoldEditing(true);
                    else { close(); move(status, entry, true); }
                  }}
                  attrs={{ "data-phone-task-status": entry }}
                />
              );
            })}
            <MobileSheetRow label={t("kanban.hold.edit")} onSelect={() => setHoldEditing(true)} attrs={{ "data-phone-task-hold": "" }} />
          </div>}
        </MobileSheet>
      );
    }
    if (name === "lane") {
      if (!laneSummary) return null;
      const { pipeline } = laneSummary;
      const current = screenCurrentStageId(laneSummary);
      const currentFile = current ? stageFile(pipeline, current) : null;
      const stageName = current ? stageNames(t, pipeline).get(current) ?? current : "";
      const acting = lane.acting(pipeline);
      const icons = { pause: Pause, stopNow: CircleX, resume: Play, archive: CircleX } as const;
      const laneTitle = cleanTitle(pipelineTitle(t, pipeline), 90);
      const finish = finishesTaskOffer(pipeline, taskId, lanes.map((summary) => summary.pipeline));
      return (
        <MobileSheet name="lane" title={laneTitle} onClose={close}>
          <div role="menu" aria-label={laneTitle} className="flex flex-col py-1" data-phone-task-lane-sheet={pipeline.id}>
            <MobileSheetRow
              icon={<Boxes className="h-[18px] w-[18px]" aria-hidden />}
              label={t("mobile2.task.openPipeline")}
              trailing={<ChevronRight className="h-4 w-4" aria-hidden />}
              onSelect={() => {
                close();
                props.onOpenPipeline(pipeline);
              }}
              attrs={{ "data-phone-task-lane-action": "open-pipeline" }}
            />
            {currentFile ? (
              <MobileSheetRow
                icon={<ArrowRight className="h-[18px] w-[18px]" aria-hidden />}
                label={t("mobile2.task.openStage", { stage: stageName })}
                trailing={<ChevronRight className="h-4 w-4" aria-hidden />}
                onSelect={() => {
                  close();
                  props.onOpenConversation(currentFile);
                }}
                attrs={{ "data-phone-task-lane-action": "open-conversation" }}
              />
            ) : null}
            {finish ? (
              /* #2187 §6: one toggle, its hint, and the count of other open
                 lanes Done would wait for, in warning ink. The hints wrap,
                 which the one-line sheet row cannot. */
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={finish.checked}
                disabled={Boolean(acting)}
                data-phone-task-lane-action="finishes-task"
                onClick={() => {
                  close();
                  void toggleFinishesTask(props.ports ?? browserPipelinePorts, pipeline, taskId, laneTitle, t, (text, error) => showReceipt(text, null, error ? { error: true } : undefined));
                }}
                className={`flex min-h-11 w-full items-start gap-3 px-4 py-2.5 text-left active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-45 ${finish.checked ? "text-accent" : "text-primary"}`}
              >
                <span className="flex h-[22px] w-[18px] shrink-0 items-center justify-center text-secondary"><Flag className="h-[18px] w-[18px]" aria-hidden /></span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-body font-semibold">{t("pipelineBlock.finish.menu")}</span>
                  <span className="text-label font-normal text-muted">{t("pipelineBlock.finish.menuWhy")}</span>
                  {finish.open ? <span className="text-label font-normal text-warning" data-finish-open={finish.open}>{t("pipelineBlock.finish.menuOpen", { count: finish.open })}</span> : null}
                </span>
                <span className="flex h-[22px] w-5 shrink-0 items-center justify-center">{finish.checked ? <Check className="h-[18px] w-[18px] text-accent" aria-hidden /> : null}</span>
              </button>
            ) : null}
            {mobilePipelineActions(pipeline).length ? <MobileSheetDivider /> : null}
            {mobilePipelineActions(pipeline).map((spec) => {
              const Icon = icons[spec.key];
              return (
                <MobileSheetRow
                  key={spec.key}
                  icon={<Icon className="h-[18px] w-[18px]" aria-hidden />}
                  label={t(`mobile2.pipeline.${spec.key}`)}
                  danger={spec.key === "archive" || spec.key === "stopNow"}
                  disabled={Boolean(acting)}
                  onSelect={() => {
                    close();
                    if (spec.key === "archive") lane.closeLane(pipeline);
                    else lane.start(pipeline, spec.action, spec.key === "stopNow");
                  }}
                  attrs={{ "data-phone-task-lane-action": spec.key, "data-mobile2-pipeline-patch": spec.action }}
                />
              );
            })}
            <LaneAnswerRows pipeline={pipeline} acting={acting} onAnswer={lane.answer} close={close} stopLinks />
          </div>
        </MobileSheet>
      );
    }
    /* The tick notice's own sheet: the project's seat tick panel, over this
       screen, through the same sheet the seat card opens from its seat sheet. */
    if (name === "tick" && tickNotice) {
      return <MobileSeatTickSheet project={props.project} projectName={projectLabel(t, props.project, props.projectName)} onClose={close} />;
    }
    if (name === "links" && linksFor) {
      return (
        <MobileSheet name="links" title={t("workLinks.listTitle")} onClose={close}>
          <div data-mobile2-links-sheet={linksFor.id} className="px-3 pb-3 [&_button]:min-h-11 [&_input]:min-h-11">
            <WorkLinksPanel target={linksFor} resolved={linkIndex.of(linksFor)} />
          </div>
        </MobileSheet>
      );
    }
    if (name === "menu" && menuFace === "colour" && task) {
      return (
        <MobileSheet name="menu" title={t("kanban.colour")} onClose={close}>
          <div role="menu" aria-label={t("kanban.colour")} className="flex flex-col py-1" data-phone-task-colours="">
            {[null, ...TASK_COLORS].map((color) => (
              <MobileSheetRow
                key={color ?? "none"}
                icon={color
                  ? <span aria-hidden className="h-4 w-4 rounded-full" style={{ backgroundColor: TASK_COLOR_HEX[color] }} />
                  : <span aria-hidden className="h-4 w-4 rounded-full border border-dashed border-strong" />}
                label={t(color ? `kanban.color.${color}` : "kanban.color.none")}
                selected={(task.color ?? null) === color}
                trailing={(task.color ?? null) === color ? <Check className="h-4 w-4 text-accent" aria-hidden /> : undefined}
                onSelect={() => {
                  close();
                  setColour(color);
                }}
                attrs={{ "data-phone-task-colour": color ?? "none" }}
              />
            ))}
          </div>
        </MobileSheet>
      );
    }
    if (name === "menu" && menuFace === "priority" && task) {
      const current = taskPriority(task);
      const glyph = { high: ArrowUp, normal: Minus, low: ArrowDown } as const;
      return (
        <MobileSheet name="menu" title={t("kanban.priority")} onClose={close}>
          <div role="menu" aria-label={t("kanban.priority")} className="flex flex-col py-1" data-phone-task-priorities="">
            {TASK_PRIORITIES.map((priority) => {
              const Icon = glyph[priority];
              return (
                <MobileSheetRow
                  key={priority}
                  icon={<Icon className="h-[18px] w-[18px]" aria-hidden />}
                  label={t(`kanban.priority.${priority}`)}
                  checked={current === priority}
                  selected={current === priority}
                  trailing={current === priority ? <Check className="h-4 w-4 text-accent" aria-hidden /> : undefined}
                  onSelect={() => {
                    close();
                    setPriority(priority);
                  }}
                  attrs={{ "data-phone-task-priority": priority }}
                />
              );
            })}
          </div>
        </MobileSheet>
      );
    }
    if (name === "menu" && menuFace === "task" && task) {
      const row = (key: string, icon: ReactNode, label: string, run: () => void, trailing?: ReactNode) => (
        <MobileSheetRow key={key} icon={icon} label={label} trailing={trailing} onSelect={run} attrs={{ "data-phone-task-menu": key }} />
      );
      const cell = (key: string, icon: ReactNode, caption: string, label: string, run: () => void) => (
        <MobileSheetCell key={key} icon={icon} caption={caption} label={label} onSelect={run} attrs={{ "data-phone-task-menu": key }} />
      );
      const hides = !card?.holdsSeat && !hidden;
      /* The frequent actions are a row of cells, and what stays a row opens a
         picker (docs/design/compact-card-menu.md). The board's own menu is one
         Back away, on the board. */
      return (
        <MobileSheet name="menu" title={cleanTitle(title, 90)} onClose={close}>
          <div role="menu" aria-label={cleanTitle(title, 90)} className="flex flex-col py-1" data-phone-task-menu-sheet={taskId}>
            <MobileSheetCells attrs={{ "data-phone-task-menu-cells": "" }}>
              {cell("rename", <Pencil className="h-[18px] w-[18px]" aria-hidden />, t("kanban.menu.cell.rename"), t("kanban.rename"), () => { close(); startEdit("title"); })}
              {cell("details", <ScrollText className="h-[18px] w-[18px]" aria-hidden />, t("kanban.details"), t("kanban.details"), () => { close(); startEdit("details"); })}
              {cell("links", <Link2 className="h-[18px] w-[18px]" aria-hidden />, t("kanban.menu.cell.links"), t("workLinks.attach"), () => openLinks({ kind: "task", id: taskId }))}
              {card?.holdsSeat ? null : hidden
                ? cell("show", <Eye className="h-[18px] w-[18px]" aria-hidden />, t("kanban.menu.cell.show"), t("mobile2.task.showOnBoard"), () => { close(); setHidden(false); })
                : cell("hide", <EyeOff className="h-[18px] w-[18px]" aria-hidden />, t("kanban.menu.cell.hide"), t("kanban.hideFromBoard"), () => { close(); setHidden(true); })}
            </MobileSheetCells>
            {/* What hiding leaves running, in words where the cell is. */}
            {hides ? (
              <p data-phone-task-menu-note="hide" className="px-4 pb-1 text-label text-muted">
                {t("kanban.menu.cell.hide")}: {card?.working ? t("kanban.hideNoteWorking", { count: card.working }) : t("kanban.hideNote")}
              </p>
            ) : null}
            {fromConversationRow(close)}
            <MobileSheetDivider />
            {row("priority", <ArrowUpDown className="h-[18px] w-[18px]" aria-hidden />, t("kanban.priority"), () => setMenuFace("priority"), <ChevronRight className="h-4 w-4" aria-hidden />)}
            {row("colour", <Palette className="h-[18px] w-[18px]" aria-hidden />, t("kanban.colour"), () => setMenuFace("colour"), <ChevronRight className="h-4 w-4" aria-hidden />)}
          </div>
        </MobileSheet>
      );
    }
    return props.renderSheet?.(name, close) ?? null;
  };

  /* ── The bar and the bottom bar ───────────────────────────────────────── */
  const body = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const titleAway = useScrolledAway(heading, body);
  /* Back to this task lands where the operator left it (#2105). */
  useMobileScrollMemory(body, { kind: "task", id: taskId }, Boolean(task));
  const context = contextLine(t, status, agents.length, lanes.length);
  const barTitle = task && (
    <span className="flex min-w-0 flex-1 flex-col">
      {titleAway ? <span data-mobile2-title-text className="min-w-0 truncate text-title font-semibold leading-tight text-primary">{title}</span> : null}
      <span data-phone-task-context="" className={`min-w-0 truncate tabular-nums ${titleAway ? "text-label text-muted" : "text-ui text-secondary"}`}>{context}</span>
    </span>
  );
  const bottomBar = task ? (
    <div data-phone-task-bar="" className="flex items-center justify-between gap-3">
      <button
        type="button"
        data-phone-task-status-pill={status}
        aria-label={t("mobile2.task.statusAria", { status: t(STATUS_LABEL[status]) })}
        aria-haspopup="dialog"
        aria-expanded={navState.sheet === "status"}
        className="inline-flex min-h-11 min-w-0 items-center gap-1.5 rounded-full bg-accent-soft px-4 text-body font-semibold text-accent active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        onClick={() => nav.openSheet("status")}
      >
        <span className="min-w-0 truncate">{t(STATUS_LABEL[status])}</span>
        <ChevronDown className="h-4 w-4 shrink-0" aria-hidden />
      </button>
      <span className="flex min-w-0 items-center gap-2">
      <button
        type="button"
        data-phone-task-ask-orchestrator=""
        aria-label={t("taskChip.askAria", { title: receiptTitle })}
        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-accent/50 px-4 text-body font-semibold text-accent active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        onClick={askOrchestrator}
      >
        <Bot className="h-4 w-4" aria-hidden />
        {t("taskChip.ask")}
      </button>
      {remote ? <RemoteHostPill remote={remote} /> : props.onAddAgent ? (
        <button
          type="button"
          data-phone-task-add-agent=""
          aria-label={t("kanban.addAgentAria", { title: receiptTitle })}
          className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-accent/50 px-4 text-body font-semibold text-accent active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          onClick={addAgent}
        >
          <Plus className="h-4 w-4" aria-hidden />
          {t("kanban.addAgent")}
        </button>
      ) : null}
      </span>
    </div>
  ) : undefined;

  const agentTitle = (agent: Agent): string => {
    const own = cleanTitle(agent.file.title ?? "", 90) || t("kanban.untitledConversation");
    if (!agent.stage) return own;
    const stage = stageNames(t, agent.stage.pipeline).get(agent.stage.stage.id) ?? agent.stage.stage.id;
    return lanes.length > 1 ? `${stage} · ${cleanTitle(pipelineTitle(t, agent.stage.pipeline), 60)}` : stage;
  };

  return (
    <MobileShell screen="task" screenId={taskId} back title={barTitle} host={props.host} renderSheet={sheets} dock={bottomBar}>
      <div ref={body} data-phone-task-body={taskId} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden overscroll-y-contain px-3 pb-4 pt-3">
        {!task ? (
          fullTask.read === "missing" ? (
            <p data-phone-task-gone="" className="m-0 px-1 py-8 text-center text-body text-muted">{t("mobile2.task.gone")}</p>
          ) : (
            <TaskReadNotice failed={fullTask.read === "failed"} retry={fullTask.retry} />
          )
        ) : (
          <>
            {/* 1. The title, whole; a tap edits it in place. The wrapper stays
                through an edit, so the bar keeps watching the same element. */}
            <div ref={heading} className="shrink-0">
              {editorFor("title") ?? (
                <h1 className="m-0"><button
                  type="button"
                  data-phone-task-title=""
                  aria-label={pendingTitle ? t("kanban.renamePending") : t("kanban.renameAria", { title })}
                  className={`min-h-11 w-full rounded-[8px] px-1 py-0.5 text-left text-title leading-[1.3] [overflow-wrap:anywhere] active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${pendingTitle ? "font-normal italic text-muted" : "font-semibold text-primary"}`}
                  onClick={() => startEdit("title")}
                >
                  {title}
                </button></h1>
              )}
              {card ? <>
                {/* A lane's question waiting on the operator, or their accepted
                    answer waiting for its launch (#5088), is the screen's status:
                    the card's own line says it, in place of the motion. */}
                {answerHead ? <CardStateLine state={answerHead} nowMs={now * 1000} title={title} phone motion={null} /> : <TaskMotionLine motion={card.motion} working={card.working} nowMs={now * 1000} full taskTitle={card.holdTarget?.title} cpuWaiting={cardWaitsForCpu(card.pipelines, card.working)}
                  onOpenTask={task?.hold?.kind === "task" && task.hold.ref ? () => nav.push({ kind: "task", id: task.hold!.ref! }) : undefined}
                  referenceUrl={task?.hold && ["pr", "issue"].includes(task.hold.kind)
                    ? taskLinks?.links.find(link => String(link.number) === task.hold!.ref && link.kind === task.hold!.kind)?.url
                      ?? (taskLinks?.repository && /^\d+$/.test(task.hold.ref ?? "") ? workLinkUrl(taskLinks.repository, Number(task.hold.ref), task.hold.kind as "pr" | "issue") : null)
                    : null}
                />}
                {task && hasTaskMeta(task) ? <span className="card-meta-line phone"><TaskMeta task={task} nowMs={now * 1000} /></span> : null}
                {/* The card's bar prints no number: its value, age and author are said here. */}
                {task?.progress ? <span className="card-meta-line phone" data-phone-task-progress={task.progress.value}>{progressLine(t, task.progress, now * 1000)}</span> : null}
                <TaskStepsLine summary={card.stepSummary} />
              </> : null}
              {/* Slot for the needs-you question below the motion line. */}
              {finishWaits ? (
                /* #2187 §5.3: the move to Done waits on other open pipelines. */
                <p data-task-finish-wait={finishWaits} className="m-0 flex items-start gap-1 px-1 text-label text-muted [overflow-wrap:anywhere]">
                  <Flag className="mt-[2px] h-3 w-3 shrink-0" aria-hidden />
                  {t("pipelineBlock.finish.cardWaits", { count: finishWaits })}
                </p>
              ) : null}
            </div>

            {/* Groups under the title, 24 px apart and 8 px inside (#2148):
                the stages, what agents ask, the task with its agents, and
                its history. */}
            <div data-phone-task-groups="" className="flex shrink-0 flex-col gap-6">
              {/* 1. The task's summary, first under the title: how the task works now. */}
              <TaskSummaryPanel phone summary={task?.summary} pipelines={lanes.map((summary) => summary.pipeline)} nowMs={nowMs} />
              {/* 2a. A task another machine runs: its lanes in the frame a finished
                  lane uses, with the remote surface, drawn by the same block with
                  no control. No sheet opens on them. */}
              {remote?.lanes.length ? (
                <section data-phone-task-remote-lanes={remote.lanes.length} className="flex shrink-0 flex-col gap-2">
                  {remote.lanes.map((remoteLane) => (
                    <div
                      key={remoteLane.k}
                      data-phone-task-lane={remoteLane.k.slice(2)}
                      className="phone-lane remote-surface shrink-0 rounded-[12px] bg-card px-3 pb-1.5 pt-1"
                      style={{ boxShadow: "var(--shadow-1), inset 0 0 0 1px var(--remote-edge)" }}
                    >
                      <RemoteLane lane={remoteLane} host={remote.host} title={pendingTitle ? "" : title} density="task" nowMs={nowMs} />
                    </div>
                  ))}
                </section>
              ) : null}
              {/* 2. The pipelines: what needs the operator first; finished ones folded. */}
              {card?.creations?.map(creation => <PipelineCreationBlock key={creation.id} creation={creation} />)}
              {live.length || ended.length ? (
                <section data-phone-task-lanes={lanes.length} className="flex shrink-0 flex-col gap-2">
                  {live.map(laneBlock)}
                  {ended.length ? (
                    <>
                      <button
                        type="button"
                        data-phone-task-ended={ended.length}
                        aria-expanded={endedOpen}
                        aria-label={t(endedOpen ? "kanban.pipelines.completedHide" : "kanban.pipelines.completedShow", { count: ended.length })}
                        className="flex min-h-11 w-full items-center gap-2 rounded-[12px] border border-dashed border-border px-3 text-left text-ui tabular-nums text-secondary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
                        onClick={() => setEndedOpen((open) => !open)}
                      >
                        <Check className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                        <span className="min-w-0 flex-1 truncate">
                          {[t("mobile2.pipelines.completed", { count: ended.length }), ...endedPrs].join(" · ")}
                        </span>
                        <ChevronDown className={`h-[18px] w-[18px] shrink-0 text-muted transition-transform motion-reduce:transition-none ${endedOpen ? "rotate-180" : ""}`} aria-hidden />
                      </button>
                      {endedOpen ? ended.map(laneBlock) : null}
                    </>
                  ) : null}
                </section>
              ) : null}
              {/* 2b. A pipeline being drafted from the task's conversation, or why it was not. */}
              {draftAttempt && drafts ? <ConversationDraftNote attempt={draftAttempt} store={drafts} /> : null}
              {/* 3. What an agent asks that no block carries. */}
              {asks.length ? (
                <section data-phone-task-needs={asks.length} className="flex shrink-0 flex-col gap-2">
                  <h2 className={`${SECTION} m-0`}>{t("mobile2.attention.title")}</h2>
                  {asks.map(({ file }) => <AskCard key={file.path} file={file} now={now} onOpen={() => props.onOpenConversation(file)} />)}
                </section>
              ) : null}
              <div data-phone-task-group="task" className="flex shrink-0 flex-col gap-2">
                {/* 4. Links attached to the task by hand. */}
                <WorkLinkRow resolved={taskLinks} showNoPr={false} className="phone-task-links" testId={taskId} onMore={() => openLinks({ kind: "task", id: taskId })} />

                {/* 5. The description: one line, whole and editable on a tap. */}
                {editorFor("description") ?? (
                  <button
                    type="button"
                    data-phone-task-description=""
                    aria-label={description ? t("kanban.editDescription") : t("kanban.addDescription")}
                    className={`${ROW} shrink-0 min-h-12`}
                    onClick={() => startEdit("description")}
                  >
                    <span className="flex min-w-0 flex-1 items-baseline gap-[5px] text-body">
                      <span className="shrink-0 font-semibold text-primary">{t("mobile2.task.description")}</span>
                      <Sep />
                      <span className={`min-w-0 truncate ${description ? "text-secondary" : "italic text-muted"}`}>{description ? description.split(/\r?\n/, 1)[0] : t("kanban.addDescription")}</span>
                    </span>
                    <ChevronRight className="h-[18px] w-[18px] shrink-0 text-muted" aria-hidden />
                  </button>
                )}

                <TaskStatusNote note={noteShownBesideSummary(task.note, task.summary)} nowMs={now * 1000} full />

                {/* The standing tick notice opens the panel that holds the setting it describes. */}
                {tickNotice ? (
                  <button
                    type="button"
                    data-phone-task-tick-open={props.project}
                    className={`${ROW} shrink-0 min-h-12`}
                    onClick={() => nav.openSheet("tick")}
                  >
                    <Timer className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-body font-semibold text-primary">{t("kanban.tickNotice.open")}</span>
                    <ChevronRight className="h-[18px] w-[18px] shrink-0 text-muted" aria-hidden />
                  </button>
                ) : null}

                {/* The task's prototype review: highlighted while a round waits. */}
                {task ? <PhonePrototypeRow task={task} title={title} rowClass={`${ROW} shrink-0 min-h-12`} /> : null}

                {/* The task's album: every picture its agents made or looked at. */}
                <PhoneAlbumRow taskId={taskId} title={title} pipelines={lanes.map((summary) => summary.pipeline)} files={files} filesAvailable={!remote && lanes.length > 0} rowClass={`${ROW} shrink-0 min-h-12`} />

                {/* The task's limit spend: the numbers its card's marks stand for. */}
                {remote ? null : <PhoneTaskSpend taskId={taskId} headingClass={SECTION} />}

                {/* 6. The agents, working first. */}
                <section data-phone-task-agents={agents.length} className="flex shrink-0 flex-col gap-2">
                  {agents.length || !stageRefs.length ? (
                    <h2 className={`${SECTION} m-0`}>
                      {t("mobile2.task.agents")}
                      <Sep />
                      <span className="text-label font-semibold tabular-nums text-muted">{agents.length}</span>
                    </h2>
                  ) : null}
                  {agents.map((agent) => {
                    const rowTitle = agentTitle(agent);
                    const row: MobileBoardConversation = {
                      file: agent.file,
                      path: agent.file.path,
                      title: rowTitle,
                      state: mobileRowState(agent.file, now),
                      now: nowFragment(agent.file),
                      launchedAt: launchedAt(agent.file),
                      crowned: false,
                    };
                    const reason = row.state.key === "waiting" ? attentionReason(agent.file, now) : null;
                    const actions = props.rowActions?.({ kind: "conversation", row: { path: agent.file.path, title: rowTitle, conversationId: agent.file.conversationId ?? null, reasonId: reason?.id ?? null } }) ?? [];
                    const view = <ConversationRow row={row} now={now} onOpen={props.onOpenConversation} />;
                    return (
                      <div key={agent.file.path} data-phone-task-agent={agent.file.path} data-phone-task-agent-stage={agent.stage?.stage.id}>
                        {actions.length ? <MobileSwipeRow id={`task:${taskId}:${agent.file.path}`} title={rowTitle} actions={actions}>{view}</MobileSwipeRow> : view}
                      </div>
                    );
                  })}
                  {(card?.drafts ?? []).map((draftId) => (
                    <button
                      key={draftId}
                      type="button"
                      data-phone-task-draft={draftId}
                      className={`${ROW} min-h-14 bg-quiet shadow-none ring-1 ring-inset ring-border`}
                      disabled={!props.onOpenDraft}
                      onClick={() => props.onOpenDraft?.(draftId)}
                    >
                      <Plus className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-body font-semibold text-secondary">{t("mobile2.task.draft")}</span>
                      <ChevronRight className="h-[18px] w-[18px] shrink-0 text-muted" aria-hidden />
                    </button>
                  ))}
                  {/* A launch that did not start opens nothing: it says so, and
                      can be dismissed. A failed one says so at once, with its
                      error, and opens its launch view, where Retry lives. Two or
                      more fold behind one summary row. */}
                  {unstarted.length ? <UnstartedLaunches taskId={taskId} title={title} launches={unstarted} onOpen={props.onOpenConversation} /> : null}
                  {stageRefs.length ? <EarlierConversations taskId={taskId} rows={stageRefs} pipelines={props.pipelines} /> : null}
                  {!remote && !agents.length && !stageRefs.length && !unstarted.length && !card?.drafts.length && !partialRefs && !notLoadedRefs.length ? (
                    <p className="m-0 px-1 text-ui text-muted">{t("mobile2.kanban.noAgents")}</p>
                  ) : null}
                </section>
              </div>
              <div data-phone-task-group="history" className="flex shrink-0 flex-col gap-2 empty:hidden">
                {/* 7. The agent's context and the earlier attempts, folded. */}
                {editing?.field === "details" && detailsOmitted ? <TaskReadNotice failed={fullTask.read === "failed"} retry={fullTask.retry} /> : null}
                {editorFor("details") ?? (details || detailsOmitted ? (
                  <section data-phone-task-details="" className="shrink-0 overflow-hidden rounded-[12px] bg-card shadow-1">
                    <button
                      type="button"
                      aria-expanded={detailsOpen}
                      data-phone-task-details-toggle=""
                      aria-label={t(detailsOpen ? "kanban.detailsHide" : "kanban.detailsShow", { title: receiptTitle })}
                      className="flex min-h-11 w-full items-center gap-2 px-3 text-left text-body font-semibold text-secondary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
                      onClick={() => setDetailsOpen((open) => !open)}
                    >
                      <ScrollText className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{t("kanban.details")}</span>
                      <ChevronRight className={`h-[18px] w-[18px] shrink-0 text-muted transition-transform motion-reduce:transition-none ${detailsOpen ? "rotate-90" : ""}`} aria-hidden />
                    </button>
                    {readingDetails ? (
                      <TaskReadNotice failed={fullTask.read === "failed"} retry={fullTask.retry} />
                    ) : detailsOpen ? (
                      <button
                        type="button"
                        data-phone-task-details-text=""
                        aria-label={t("kanban.editDetails")}
                        className="block max-h-[320px] w-full overflow-y-auto whitespace-pre-wrap border-t border-border px-3 py-2 text-left font-mono text-ui leading-[1.45] text-secondary [overflow-wrap:anywhere] active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
                        onClick={() => startEdit("details")}
                      >
                        {details}
                      </button>
                    ) : null}
                  </section>
                ) : null)}
                {/* The task's events in order (§6.3); a stop's ⋯ opens its lane's sheet. */}
                {card ? (
                  <TaskChronology
                    phone
                    entries={chronology}
                    pipelines={lanes.map((summary) => summary.pipeline)}
                    nowMs={nowMs}
                    onOpen={(conversation) => {
                      const file = isCloudConversationPath(conversation.path)
                        ? stageConversationFile(t, lanes.map((lane) => lane.pipeline), files, { conversationId: null, agentPath: conversation.path })
                        : files.find((entry) => (conversation.conversationId && entry.conversationId === conversation.conversationId) || (conversation.path && entry.path === conversation.path));
                      if (file) props.onOpenConversation(file);
                    }}
                    stopLinks={(pipelineId) => {
                      const summary = lanes.find((entry) => entry.pipeline.id === pipelineId);
                      if (!summary) return [];
                      const names = stageNames(t, summary.pipeline);
                      const owner = laneState(summary.pipeline).owner;
                      return stopLinkAnswers(laneAnswerItems(t, summary.pipeline, owner, (stage) => names.get(stage.id) ?? stage.id), owner);
                    }}
                    onStopLink={(pipelineId, answer) => {
                      const summary = lanes.find((entry) => entry.pipeline.id === pipelineId);
                      if (summary) lane.answer(summary.pipeline, answer);
                    }}
                    linksBusy={(pipelineId) => {
                      const summary = lanes.find((entry) => entry.pipeline.id === pipelineId);
                      return Boolean(summary && lane.acting(summary.pipeline));
                    }}
                    onStopMenu={(pipelineId) => {
                      setLaneFor(pipelineId);
                      nav.openSheet("lane");
                    }}
                  />
                ) : null}
                {/* Attempts and rounds are the timeline's; the helpers and the conversations not loaded stay here. */}
                {partialRefs && !readingDetails ? <TaskReadNotice failed={fullTask.read === "failed"} retry={fullTask.retry} /> : null}
                <EarlierAttempts taskId={taskId} lanes={lanes} past={(card?.past ?? []).filter((row) => row.kind === "helper")} elsewhere={notLoadedRefs} files={files} nowMs={nowMs} onOpen={props.onOpenConversation} />
              </div>
            </div>
          </>
        )}
      </div>
    </MobileShell>
  );
}
