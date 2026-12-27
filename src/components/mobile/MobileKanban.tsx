"use client";
import { taskBoardStatus } from "@/lib/tasks/boardStatus";
import { openOlderTaskRecord, readBoardTasks, useMaterializedCreationIds } from "@/hooks/useFiles";

import { CardStatusBadge } from "@/components/CardStatusBadge";

import { TaskStatusNote } from "@/components/tasks/TaskStatusNote";
import { BoardTimeline } from "@/components/kanban/BoardTimeline";
import { seatKey } from "@/lib/seatWords";
import { resolvedTimelineMembers } from "@/lib/board/taskTimelineMembers";
import { useBoardTimeline } from "@/components/kanban/boardTimelineStore";
import { ArrowDown, ArrowLeftRight, ArrowRight, ArrowUp, Ban, Check, CircleCheck, EyeOff, Inbox, MessageSquare, Plus, TriangleAlert, UserRoundCheck } from "lucide-react";
import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type TouchEvent as ReactTouchEvent,
} from "react";

import { createPortal } from "react-dom";

import { clearedLine, needLabel } from "@/components/attention/decision";
import { sendDismissal } from "@/components/attention/dismissalOverlay";
import { EngineMark } from "@/components/EngineMark";
import { ChevronRight } from "@/components/icons";
import { Z } from "@/components/layers";
import { KANBAN_STATUSES, type KanbanCard as KanbanCardModel } from "@/components/kanban/kanbanModel";
import { subjectOf } from "@/components/kanban/cardDismissal";
import { SeatActionWires } from "@/components/kanban/SeatActionWires";
import { TaskMotionLine } from "@/components/kanban/TaskMotionLine";
import { cardAnswers, cardState, formAnswerTarget, type CardState } from "@/components/kanban/cardState";
import { CardStateLine } from "@/components/kanban/CardStateLine";
import { progressLine } from "@/components/kanban/TaskProgressBar";
import { TaskSpendMarks, useTaskSpendLabel } from "@/components/kanban/TaskSpend";
import { hasTaskMeta, TaskMeta } from "@/components/kanban/TaskMeta";
import { openPrototypeReview } from "@/hooks/usePrototypeReview";
import { requestTaskLane } from "./taskLaneRequest";
import { TaskStepsLine } from "@/components/kanban/TaskStepsLine";
import { TaskHoldEditor } from "@/components/kanban/TaskHoldEditor";
import { statusLabel, TASK_COLOR_HEX } from "@/components/kanban/KanbanCard";
import { RemoteAgents, type RemoteAgentView } from "@/components/kanban/RemoteAgents";
import { useManagedOnText } from "@/components/kanban/RemoteLanes";
import { remoteCardsFor, useRemoteFeed, type RemoteCard } from "@/components/kanban/remoteFeed";
import { remoteLaneNote, remoteLaneSummary } from "@/components/pipelines/remoteLaneSummary";
import { cardWaitsForCpu, pipelineTitle } from "@/components/kanban/PipelineSection";
import { useTaskMutations, type StatusMoveOutcome, type StatusMoveOptions, type TaskMutationPorts } from "@/components/kanban/useTaskMutations";
import { PipelineBlock, PipelineCreationBlock, stageAt } from "@/components/pipelines/PipelineBlock";
import { attemptConversation } from "@/components/pipelines/pipelineModel";
import { stageConversationFile } from "@/components/pipelines/cloudConversation";
import { isCloudConversationPath } from "@/lib/pipelines/cloudStage";
import { latestAttempt } from "@/lib/pipelines/stageChip";
import { formatConversationHash } from "@/lib/accounts/identity";
import { notePhoneBoard } from "@/lib/client/phoneOpen";
import { PhoneCardPrototypeButton, usePrototypeButton } from "@/components/prototypeReview/PrototypeReviewButton";
import { TaskIcon } from "@/components/tasks/TaskIcon";
import { blockAgeSeconds } from "@/components/pipelines/pipelineBlockModel";
import { humanizeDuration } from "@/components/turnDuration";
import { fileModelLabel } from "@/components/utils";
import { useLocale, type MessageKey, type TFunction } from "@/lib/i18n";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import type { BoardTask, TaskHold, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { BADGE_LABEL, statePhrase } from "./MobileBoard";
import { showReceipt } from "./MobileReceipt";
import type { MobileRowActionTarget } from "./MobileRowActions";
import { MobileSheet, MobileSheetCell, MobileSheetCells } from "./MobileSheet";
import { ROW_ACTION_TONE, type MobileRowAction } from "./MobileSwipeRow";
import { useMobileNav, useMobileNavStore, useSheetSelection } from "./mobileNav";
import { mobileRowState } from "./mobileBoardModel";
import { buildPhoneKanban, columnEmpty, nearestWithWork, type PhoneCard, type PhoneRow, type PhoneColumn } from "./phoneKanbanModel";
import { firstScreenCards, PhoneColumnCards, usePhoneColumnFill } from "./phoneColumnFill";
import { readPlace, usePhoneKanbanColumn, usePhoneKanbanDoneShown, writePlace } from "./phoneKanbanPlace";
import { PhoneCardSkeleton } from "../skeletons";
import { armTouchGuard, beginCardLift, CARD_LIFT_MS, liftStore } from "./phoneCardLift";
import { LONG_PRESS_MS, SWIPE_LOCK_PX } from "./swipeIntent";
import { cardOfTask, usePhoneBoardModel, type PhoneBoardInput, type TaskMutations } from "./usePhoneBoard";
import { standOlderTask } from "./phoneOpenedOlder";
import { finishedPastRetention } from "@/lib/tasks/boardVisibility";
import { OVERVIEW } from "@/components/projectModel";
import { useOlderFinished, useOlderFinishedPages, useWhenVisible, type OlderFinished } from "@/components/kanban/olderFinished";

/*
 * The phone's board as status columns (#2072 slice 4; docs/design/phone-kanban.md
 * §3.1-§3.4, §3.7-§3.9). The desktop's four columns, one at a time: a tab strip
 * with each column's count and its ●working and ⚠needs-you marks, and under it
 * a horizontal scroll-snap pager, one column per page, each page scrolling on
 * its own. The tabs follow the pager and the pager follows the tabs; the
 * column and every page's offset are kept per project for the session
 * (`phoneKanbanPlace`), so ‹ from a card lands where the operator left.
 *
 * The cards are the desktop's cards (`useBands` → `buildKanbanModel`, with the
 * seat taken out), read by `phoneKanbanModel`: what needs the operator first,
 * in the attention queue's order, then the desktop's order; Done windowed;
 * Inbox ending with Not on a task. A card is one button, and its pipeline is
 * the one pipeline block at card density. A long-press opens the card's
 * sheet: Move to, Hide from board, Open first agent — the moves ride the
 * desktop's optimistic, revision-guarded mutations and answer with a receipt
 * that carries Undo. Nothing on the board swipes sideways: the pager owns
 * that gesture (§3.8).
 */

const CARD = "flex w-full min-h-14 flex-col gap-1.5 rounded-[12px] bg-card px-3 py-2.5 text-left shadow-1 active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40";
/* A card with a Dismiss beside its body, or an Undo or review button under it:
   the frame holds both, so the card's own button and the control never overlap
   (#699). */
const FRAME = "flex w-full min-w-0 items-stretch rounded-[12px] bg-card shadow-1";
const BODY = "flex min-h-14 min-w-0 flex-1 flex-col gap-1.5 rounded-[12px] py-2.5 pl-3 text-left active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40";
const QUIET = "bg-quiet shadow-none ring-1 ring-inset ring-border";
const EDGE: Record<"warning" | "danger", string> = {
  warning: "shadow-[inset_3px_0_0_var(--color-warning),var(--shadow-1)]",
  danger: "shadow-[inset_3px_0_0_var(--color-danger),var(--shadow-1)]",
};
const BADGE_TONE: Record<"warning" | "danger", string> = {
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
};
const STATUS_LABEL: Record<TaskStatus, MessageKey> = {
  inbox: "kanban.status.inbox",
  assigned: "kanban.status.assigned",
  blocked: "kanban.status.blocked",
  done: "kanban.status.done",
};
const STATUS_ICON: Record<TaskStatus, typeof Inbox> = { inbox: Inbox, assigned: UserRoundCheck, blocked: Ban, done: CircleCheck };
/** How long a click the browser makes after a long-press is swallowed. */
const SWALLOW_CLICK_MS = 600;
/** Two opens this close together are one press, shorter than any press. */
const DEDUPE_MS = 300;

export interface MobileKanbanProps extends PhoneBoardInput {
  onFirstScreen?: () => void;
  displayedProjects?: readonly string[];
  /** The attention queue's order (`attentionKey`): the pin walks it as ⚠ does. */
  attention: readonly string[];
  /** The orchestrator card above the tabs; the dock takes its place later (§3.6). */
  seat?: ReactNode;
  mutationPorts?: TaskMutationPorts;
  /** The task mutations the phone's screens share; absent, the board keeps its own. */
  mutations?: TaskMutations;
  /** What a row no task owns offers on a long-press: the board rows' own actions. */
  rowActions?: (target: MobileRowActionTarget) => readonly MobileRowAction[];
  onOpenTask: (task: BoardTask) => void;
  onOpenConversation: (file: FileEntry) => void;
  onOpenPipeline: (pipeline: Pipeline) => void;
  onNewTask?: () => void;
  onTellOrchestrator?: () => void;
  /** The conversations the visible column draws, in order, for presence. */
  onShown?: (paths: readonly string[]) => void;
  /** Lanes whose close is on its way: a lane no task owns is gone on the tap. */
  closing?: readonly string[];
  /** The name a card's project reads by. The Overview spans every project
      (#2098), so each of its cards says whose it is; a project's own board
      passes nothing. Null for a project with no readable name: a card never
      shows a raw key. */
  projectLabel?: (project: string) => string | null;
  /** What an empty column says in place of its own copy, told whether another
      column has work: the Overview's permanent narrowing to live work
      (#1820), which no action undoes. */
  emptyCopy?: ((status: TaskStatus, elsewhere: boolean) => { title: string; body: string }) | null;
  /** How many tasks the board does not draw (hidden groups and empty tasks
      taken off it), for the ⋯ menu's Hidden tasks row. */
  onHiddenCount?: (count: number) => void;
}

function shortTitle(t: TFunction, item: PhoneCard): string {
  const title = item.kind === "pipeline" && item.shown ? pipelineTitle(t, item.shown.pipeline) : item.card.titlePending ? t("kanban.untitled") : item.card.title;
  return title.length > 48 ? `${title.slice(0, 46).trimEnd()}…` : title;
}

/** An age on a card, with a unit (§3.4: "4m", "1h 5m"); a day or more reads
    in days, as a task that has waited since yesterday does. */
function cardAge(t: TFunction, seconds: number): string {
  const total = Math.max(0, seconds);
  if (total >= 86_400) return t("mobile2.kanban.ageDays", { count: Math.floor(total / 86_400) });
  return humanizeDuration(blockAgeSeconds(total));
}

function ageText(t: TFunction, ms: number, nowMs: number): string {
  return cardAge(t, (nowMs - ms) / 1000);
}

/* ── Long-press ─────────────────────────────────────────────────────────── */

/** What a hold on a movable card lifts it for: the column it is in, and the
    move a release over another column asks for. */
interface Lift {
  status: TaskStatus;
  onDrop: (to: TaskStatus) => void;
}

/**
 * A held finger (or a right click, or the keyboard's menu key) opens the
 * card's sheet, and the click the lift would leave behind is swallowed. A
 * finger that moves is the pager or the column scrolling: the press is off.
 *
 * A movable card is different for a finger: held `CARD_LIFT_MS` it lifts, with
 * a dock of the four columns (`phoneCardLift.ts`), and the sheet opens only if
 * the finger lets go where it lifted.
 */
function usePress(onLongPress: (() => void) | null, lift: Lift | null) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const held = useRef(false);
  const lifting = useRef(false);
  const disarm = useRef<(() => void) | null>(null);
  const openedAt = useRef(-Infinity);
  const swallowUntil = useRef(0);
  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => () => { cancel(); disarm.current?.(); }, []);
  const open = (byFinger: boolean) => {
    /* One press opens one sheet: the browser's own long-press menu event
       arrives beside the timer, while the finger that opened it is down. No
       second press can come sooner than a press lasts. */
    if (!onLongPress || held.current || performance.now() - openedAt.current < DEDUPE_MS) return;
    openedAt.current = performance.now();
    cancel();
    start.current = null;
    held.current = byFinger;
    swallowUntil.current = performance.now() + SWALLOW_CLICK_MS;
    onLongPress();
  };
  const settle = () => {
    disarm.current?.();
    disarm.current = null;
  };
  if (!onLongPress) return {};
  return {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      cancel();
      settle();
      held.current = false;
      start.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
      const touch = event.pointerType !== "mouse";
      const element = event.currentTarget;
      if (lift && touch) disarm.current = armTouchGuard(element);
      timer.current = setTimeout(() => {
        timer.current = null;
        const from = start.current;
        if (!from) return;
        if (!lift || !touch) { open(true); return; }
        /* Lifted: the finger now belongs to the drag, and the sheet waits for its release. */
        start.current = null;
        lifting.current = true;
        swallowUntil.current = performance.now() + SWALLOW_CLICK_MS;
        beginCardLift({
          element, pointerId: from.id, x: from.x, y: from.y, status: lift.status,
          onDrop: lift.onDrop,
          onMenu: () => open(true),
          onEnd: () => {
            lifting.current = false;
            swallowUntil.current = performance.now() + SWALLOW_CLICK_MS;
            settle();
          },
        });
      }, lift && touch ? CARD_LIFT_MS : LONG_PRESS_MS);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      const from = start.current;
      if (!from || event.pointerId !== from.id) return;
      if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > SWIPE_LOCK_PX) {
        cancel();
        start.current = null;
        settle();
      }
    },
    onPointerUp: () => {
      cancel();
      start.current = null;
      if (!lifting.current) settle();
      /* However long the finger stayed down after the sheet opened, its lift
         still belongs to the press. */
      if (held.current) swallowUntil.current = performance.now() + SWALLOW_CLICK_MS;
      held.current = false;
    },
    onPointerCancel: () => {
      cancel();
      start.current = null;
      held.current = false;
      if (!lifting.current) settle();
    },
    onClickCapture: (event: ReactMouseEvent<HTMLElement>) => {
      if (performance.now() >= swallowUntil.current) return;
      swallowUntil.current = 0;
      event.preventDefault();
      event.stopPropagation();
    },
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
      event.preventDefault();
      /* The browser's menu event arrives under a finger that is dragging a card. */
      if (lifting.current) return;
      open(false);
    },
    onTouchEnd: (event: ReactTouchEvent<HTMLElement>) => {
      if (event.cancelable && performance.now() < swallowUntil.current) event.preventDefault();
    },
  };
}

/* `waits` marks the card the «Needs you» filter keeps lit (globals.css): the
   outer shell carries it, so the whole card dims as one layer. */
function Pressable({ onLongPress, lift, waits, children }: { onLongPress: (() => void) | null; lift: Lift | null; waits: boolean; children: ReactNode }) {
  const press = usePress(onLongPress, lift);
  return <div className="select-none [-webkit-touch-callout:none]" data-phone-card-shell="" data-attention={waits ? "needs" : undefined} {...press}>{children}</div>;
}

/** The four columns a lifted card can be let go over. The lift draws and
    highlights its tiles by hand; this only says what they are. */
function ColumnDock() {
  const { t } = useLocale();
  const lifted = useSyncExternalStore(liftStore.subscribe, liftStore.get, () => null);
  if (!lifted || typeof document === "undefined") return null;
  return createPortal(
    <div
      data-phone-dock=""
      aria-hidden="true"
      className={`fixed inset-x-0 bottom-0 ${Z.dock} border-t border-border bg-canvas px-3 pt-2 pb-[calc(10px+env(safe-area-inset-bottom))] shadow-2`}
    >
      <div className="pb-2 text-center text-label font-semibold text-secondary">{t("mobile2.kanban.dockHint")}</div>
      <div className="grid grid-cols-4 gap-2">
        {KANBAN_STATUSES.map((status) => {
          const Icon = STATUS_ICON[status];
          const here = status === lifted.from;
          return (
            <div
              key={status}
              data-phone-dock-tile={status}
              data-here={here ? "" : undefined}
              className={`flex min-h-20 min-w-0 flex-col items-center justify-center gap-1.5 rounded-[14px] px-1 text-ui font-semibold ${here ? "border-2 border-dashed border-border text-muted" : "bg-card text-primary shadow-1"} data-[over]:bg-accent data-[over]:text-white`}
            >
              <Icon className="h-5 w-5" aria-hidden />
              <span className="max-w-full truncate">{here ? t("mobile2.kanban.dockHere") : t(STATUS_LABEL[status])}</span>
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}

/* ── Cards ──────────────────────────────────────────────────────────────── */

function NeedBadge({ item }: { item: PhoneCard }) {
  const { t } = useLocale();
  const need = item.need;
  if (!need) return null;
  /* A lane's chip names its reason and the stage it stopped on
     (docs/design/needs-attention.md §4); a conversation's badge names its own. */
  if (need.kind === "pipeline") {
    return <span className="pstate-chip mt-px min-w-0 truncate" data-phone-card-badge="" data-pstate={need.pipeline.state}>{needLabel(t, need.reason)}</span>;
  }
  const badge = need.state.badge;
  if (!badge) return null;
  return (
    <span data-phone-card-badge="" className={`mt-px inline-flex h-5 shrink-0 items-center rounded-full px-[7px] text-caption font-semibold leading-none ${BADGE_TONE[need.state.edge ?? "warning"]}`}>
      {t(BADGE_LABEL[badge])}
    </span>
  );
}

/** The engine mark and the model, the way a board row names an agent. */
function Agent({ file, working = false }: { file: FileEntry; working?: boolean }) {
  const model = fileModelLabel(file);
  return (
    <>
      <span data-mobile2-engine={file.engine} className="inline-flex shrink-0"><EngineMark engine={file.engine} size={16} working={working} /></span>
      {model ? <span className="shrink-0">{model}</span> : null}
    </>
  );
}

const Sep = () => <span aria-hidden className="shrink-0 opacity-60">·</span>;

/** What a conversation that asks says besides its badge: its question when
    it wrote one, else nothing — the badge already says the reason, once
    (P2-8). */
function askDetail(item: PhoneCard): string | null {
  if (item.need?.kind !== "conversation") return null;
  const file = item.need.member.file;
  /* An agent that asked in prose ("Asks you"): the sentence that asks. */
  const asked = item.need.state.badge === "ask" ? file.operatorAsk?.gist?.trim() : null;
  return file.pendingQuestion?.questions?.[0]?.question?.trim() || asked || null;
}

/** What a conversation that asks nothing still has to say about itself: a
    stalled turn and a wall keep their words, in their tone, without the edge or
    the badge a reason gets (docs/design/needs-attention.md §3, reasons 4, 7). */
function quietState(t: TFunction, file: FileEntry | null, now: number): { text: string; tone: string; stalled: boolean } | null {
  if (!file) return null;
  const state = mobileRowState(file, now);
  if (state.key === "stalled") return { text: statePhrase(t, state, now), tone: "font-semibold text-danger", stalled: true };
  if (state.key === "limit") return { text: statePhrase(t, state, now), tone: "font-semibold text-warning", stalled: false };
  return null;
}

/** How long the conversation has asked, with a unit. */
function askAge(t: TFunction, item: PhoneCard): string | null {
  if (item.need?.kind !== "conversation" || item.need.state.seconds === null) return null;
  return cardAge(t, item.need.state.seconds);
}

/** A conversation that asks, on a task's card: who, what, and how long. */
function AskLine({ item }: { item: PhoneCard }) {
  const { t } = useLocale();
  if (item.need?.kind !== "conversation") return null;
  const detail = askDetail(item);
  const age = askAge(t, item);
  return (
    <span data-phone-card-ask="" className="flex min-w-0 items-center gap-[5px] text-label tabular-nums text-muted">
      <Agent file={item.need.member.file} />
      {detail ? <><Sep /><span className="min-w-0 truncate">{detail}</span></> : null}
      {age ? <><Sep /><span className="shrink-0">{age}</span></> : null}
    </span>
  );
}

/** A row no task owns (§3.2): the agent, what it asks when it asks, that it is
    on no task, and its age. One line; the badge says the state. */
function LooseLine({ item, now }: { item: PhoneCard; now: number }) {
  const { t } = useLocale();
  const file = item.need?.kind === "conversation" ? item.need.member.file : item.firstAgent;
  const detail = askDetail(item);
  const quiet = item.need || (file?.agentActivity && file.proc === "running") ? null : quietState(t, file, now);
  const at = item.card.lastAgentWorkAtMs > 0 ? item.card.lastAgentWorkAtMs : file ? file.mtime * 1000 : 0;
  /* A stalled phrase already says how long it has been quiet. */
  const age = askAge(t, item) ?? (at > 0 && !quiet?.stalled ? ageText(t, at, now * 1000) : null);
  return (
    <span data-phone-card-meta="" className="flex min-w-0 items-center gap-[5px] text-label tabular-nums text-muted">
      {file ? <><Agent file={file} working={mobileRowState(file, now).key === "working"} /><Sep /></> : null}
      {detail ? <><span className="min-w-0 truncate">{detail}</span><Sep /></> : null}
      {quiet ? <><span data-phone-card-state="" className={`min-w-0 truncate ${quiet.tone}`}>{quiet.text}</span><Sep /></> : null}
      <span className="shrink-0">{t("mobile2.kanban.notOnTask")}</span>
      {age ? <><Sep /><span className="shrink-0">{age}</span></> : null}
    </span>
  );
}

/** What agents do that the pipeline line does not already say (§3.4). */
function AgentsLine({ item, nowMs, remote }: { item: PhoneCard; nowMs: number; remote: boolean }) {
  const { t } = useLocale();
  const agents = item.agents;
  if (!agents) return null;
  /* A synced task has no local agents by design: the peer runs them, and its
     lane above says so. The word "no agents yet" would contradict that lane,
     so a remote card keeps the working count and the age and drops the word
     (the desktop card does the same). */
  /* The motion line already says "Working · N" for these agents, so the
     count word would repeat the same fact; it stays when some agents idle. */
  const loose = item.kind === "conversation" || item.kind === "flow";
  const motionCountsAgents = !(loose && item.firstAgent?.agentActivity) && item.card.motion.key === "working"
    && item.card.working > 0 && !cardWaitsForCpu(item.card.pipelines, item.card.working) && agents.conversations <= item.card.working;
  const word = agents.conversations ? (motionCountsAgents ? null : t("mobile2.kanban.agents", { count: agents.conversations })) : remote ? null : t("mobile2.kanban.noAgents");
  const showWorking = agents.working > 0 && item.card.motion.key !== "working";
  const lead = Boolean(showWorking || word);
  if (!lead && agents.atMs <= 0) return null;
  return (
    <span data-phone-card-agents="" className="flex min-w-0 items-center gap-[5px] text-label tabular-nums text-muted">
      {showWorking ? (
        <>
          <span data-foot-working={agents.working} className="inline-flex shrink-0 items-center gap-1 font-semibold text-success">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-success motion-safe:animate-pulse" />
            {t("mobile2.kanban.working", { count: agents.working })}
          </span>
          {word || agents.atMs > 0 ? <Sep /> : null}
        </>
      ) : null}
      {word ? <span className="shrink-0">{word}</span> : null}
      {agents.atMs > 0 ? <>{word ? <Sep /> : null}<span className="shrink-0">{agents.worked ? ageText(t, agents.atMs, nowMs) : t("kanban.editedAge", { age: ageText(t, agents.atMs, nowMs) })}</span></> : null}
    </span>
  );
}

function othersText(t: TFunction, item: PhoneCard): string | null {
  const parts = [
    item.others.needs ? t("mobile2.kanban.othersNeeds", { count: item.others.needs }) : null,
    item.others.running ? t("mobile2.kanban.othersRunning", { count: item.others.running }) : null,
    item.others.paused ? t("mobile2.kanban.othersPaused", { count: item.others.paused }) : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** Who cleared a card and how long ago: the muted line a cleared card keeps
    while what it cleared is still live. */
function ClearedLine({ item, nowMs }: { item: PhoneCard; nowMs: number }) {
  const { t } = useLocale();
  const cleared = item.cleared;
  if (!cleared) return null;
  return (
    <span data-phone-card-cleared={cleared.by.kind} className="min-w-0 truncate text-label text-muted">
      {clearedLine(t, cleared, nowMs / 1000)}
    </span>
  );
}

/** The one lane of a remote task the board card shows: an open one before an
    ended one, the newest first (the feed is ordered newest first). */
function shownRemoteLane(remote: RemoteCard) {
  return remote.lanes.find((lane) => lane.s !== "completed" && lane.s !== "closed") ?? remote.lanes[0] ?? null;
}

/** A task that runs on another machine: its lane as the card density draws it,
    then the passive line naming where it is managed (docs/design/synced-task-card.md §8). */
function RemoteCardLines({ remote, title, nowMs, withLane }: { remote: RemoteCard; title: string; nowMs: number; withLane: boolean }) {
  const { t, locale } = useLocale();
  const { label, hint } = useManagedOnText(remote);
  const lane = withLane ? shownRemoteLane(remote) : null;
  const summary = useMemo(() => (lane ? remoteLaneSummary(lane, title) : null), [lane, title]);
  const managedOn = useMemo(() => (lane ? remoteLaneNote(t, lane, remote.host, lane.stale ? { asOf: lane.asOf, locale } : null) : null), [t, locale, lane, remote.host]);
  return (
    <>
      {summary && managedOn ? <PipelineBlock summary={summary} density="card" nowMs={nowMs} taskTitle={title} managedOn={managedOn} /> : null}
      <span data-phone-card-host={remote.install} title={hint} className="flex min-w-0 items-center gap-1 text-label font-semibold leading-tight text-secondary">
        <ArrowLeftRight className="h-3 w-3 shrink-0 text-info" aria-hidden />
        <span className="min-w-0 truncate">{label}</span>
      </span>
    </>
  );
}

function CardView({ item, now, project, remoteAgents, remote, onOpen, onOpenStage, onLongPress, lift, onDismiss, onUndo, onAnswer, holdEditing, onSaveHold, onCancelHold }: {
  item: PhoneCard;
  /** The task runs on another linked machine. */
  remote: RemoteCard | null;
  /** Epoch seconds. */
  now: number;
  /** The card's project, on a board that spans several (#2098). */
  project: string | null;
  remoteAgents: readonly RemoteAgentView[];
  onOpen: (() => void) | null;
  /** A tap on a stage pill of the card's lane opens that stage's agent; a tap anywhere else is `onOpen`. */
  onOpenStage: ((pipeline: Pipeline, stage: PipelineStage) => void) | null;
  onLongPress: (() => void) | null;
  /** A task card can be lifted and dropped on a column. */
  lift: Lift | null;
  /** Dismiss what the card asks (docs/design/needs-attention.md §5). */
  onDismiss: (() => void) | null;
  /** Bring back what the card shows as cleared. */
  onUndo: (() => void) | null;
  /** «Answer» (docs/design/calm-task-cards-build.md §4.3): where the operator answers what the card asks. */
  onAnswer: ((state: CardState) => void) | null;
  holdEditing?: boolean;
  onSaveHold?: (hold: Partial<TaskHold> | null) => void;
  onCancelHold?: () => void;
}) {
  const { t } = useLocale();
  const holdEditorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (holdEditing) requestAnimationFrame(() => holdEditorRef.current?.querySelector<HTMLElement>("[data-hold-editor]")?.scrollIntoView({ block: "center", behavior: "auto" }));
  }, [holdEditing]);
  const { card } = item;
  const nowMs = now * 1000;
  const pending = item.kind === "task" && card.titlePending;
  const title = item.kind === "pipeline" && item.shown ? pipelineTitle(t, item.shown.pipeline) : pending ? t("kanban.untitled") : card.title;
  /* One coloured edge at most: the need's hue, else the task's colour label. */
  const colour = !item.edge && card.color ? { boxShadow: `inset 3px 0 0 ${TASK_COLOR_HEX[card.color]}, var(--shadow-1)` } : undefined;
  const loose = item.kind === "conversation" || item.kind === "flow";
  /* High and low only, as on the desktop card; the card's label says it. */
  const priority = item.kind === "task" && card.priority !== "normal" ? card.priority : null;
  /* Who has the card (§5), said in one line in place of its motion and the lane's reason. */
  const state = item.kind === "task" ? cardState(card, now) : null;
  /* A loose row that shows the agent's activity badge in its head draws no motion line. */
  /* Under a state line the motion line is its sentence, so a lane row never quiets it. */
  const motion = loose && item.firstAgent?.agentActivity ? null : <TaskMotionLine finding={card.task?.finding} motion={card.motion} working={card.working} nowMs={nowMs} plain laneShown={Boolean(!state && item.shown && !loose)} taskTitle={card.holdTarget?.title} cpuWaiting={cardWaitsForCpu(card.pipelines, card.working)} />;
  /* The task's review row is already where a waiting round is answered. */
  const answerRow = onAnswer && state && cardAnswers(state) && !(state.subject.kind === "form" && item.waitsOnPrototype) ? state : null;
  /* The task's limit spend: passive marks on the state line, read into the face's one label. */
  const spendTask = item.kind === "task" && card.task && !remote ? card.task.id : null;
  const spendLabel = useTaskSpendLabel(spendTask);
  const label = [t(item.kind === "task" ? "mobile2.kanban.openTask" : "mobile2.kanban.openRow", { title }), priority ? t(`kanban.priorityMark.${priority}`) : null, item.waitsOnPrototype ? t(card.task?.prototypeReview?.asks === "questions" ? "proto.notice.questions" : "proto.notice.ready") : null, project, state && item.kind === "task" && card.task?.progress ? progressLine(t, card.task.progress, nowMs) : null, state ? spendLabel : null].filter(Boolean).join(", ");
  const body = (
    <>
      {project ? (
        /* Passive text: the card is one button (#699), so the project is said
           here and its board is one tap on the bar's title cell away. */
        <span data-phone-card-project={item.card.project} className="-mb-0.5 min-w-0 truncate text-label font-semibold leading-tight text-muted">
          {project}
        </span>
      ) : null}
      <span className="flex min-w-0 items-start gap-2">
        {/* The task's icon, as the desktop card resolves it (#2102), in the
            task's colour (#2190). It sits level with the first title line and
            the title wraps under itself; a task with no icon draws none, and
            its title keeps the card's edge. */}
        {item.kind === "task" ? (
          <TaskIcon
            icon={card.icon}
            title={pending ? "" : card.title}
            tint={card.color ? TASK_COLOR_HEX[card.color] : null}
            omitDefault
            className="mt-[calc((1.25em-16px)/2)] text-body"
          />
        ) : null}
        <span
          data-phone-card-title=""
          className={`min-w-0 flex-1 line-clamp-2 text-body leading-[1.25] [overflow-wrap:anywhere] ${pending ? "font-normal italic text-muted" : "font-semibold text-primary"}`}
        >
          {title}
        </span>
        {priority ? (
          <span aria-hidden data-phone-card-priority={priority} className={`mt-[calc((1.25em-14px)/2)] shrink-0 text-body ${priority === "high" ? "text-secondary" : "text-muted"}`}>
            {priority === "high" ? <ArrowUp className="h-[14px] w-[14px]" /> : <ArrowDown className="h-[14px] w-[14px]" />}
          </span>
        ) : null}
        {loose && item.firstAgent?.agentActivity ? <CardStatusBadge file={item.firstAgent} /> : null}
        {/* A fault the state line already names (a message stuck in delivery) draws no badge beside it. */}
        {state?.subject.kind === "fault" ? null : <NeedBadge item={item} />}
      </span>
      {state ? (
        <CardStateLine state={state} nowMs={nowMs} title={title} phone motion={motion} spend={spendTask ? <TaskSpendMarks taskId={spendTask} interactive={false} /> : undefined}
          progress={item.kind === "task" && card.task?.progress ? { progress: card.task.progress, running: card.workingSinceMs !== null, color: card.color ? TASK_COLOR_HEX[card.color] : null } : undefined} />
      ) : motion}
      {item.kind === "task" && card.task && hasTaskMeta(card.task) ? <span className="card-meta-line"><TaskMeta task={card.task} nowMs={nowMs} /></span> : null}
      <TaskStepsLine summary={card.stepSummary} />
      {card.creations?.map(creation => <PipelineCreationBlock key={creation.id} creation={creation} controls={false} />)}
      {/* The needs-you question has its own slot below motion. */}
      {item.kind === "task" ? <TaskStatusNote note={card.task?.note} nowMs={nowMs} /> : null}
      {item.shown && !loose ? (
        <PipelineBlock summary={item.shown} density="card" nowMs={nowMs} taskTitle={item.kind === "task" ? title : null} aside={othersText(t, item)} reasonLine={!state || Boolean(item.shown.pipeline.provisioningStep)} onOpenStage={onOpen ? onOpenStage ?? undefined : undefined} stagesInFace />
      ) : null}
      {loose ? <LooseLine item={item} now={now} /> : <AskLine item={item} />}
      <AgentsLine item={item} nowMs={nowMs} remote={remote !== null} />
      <ClearedLine item={item} nowMs={nowMs} />
      {remote ? <RemoteCardLines remote={remote} title={title} nowMs={nowMs} withLane={!item.shown} /> : null}
    </>
  );
  const quiet = item.kind === "task" && item.finished && !item.need;
  const tone = `${quiet ? QUIET : ""} ${item.edge ? EDGE[item.edge] : ""}${remote ? " remote-surface" : ""}`;
  /* Dismiss is a narrow icon column beside the face. Undo is a word, so it
     takes its own row under the face and never reserves width from the lines
     above it. */
  const undoRow = !onDismiss && onUndo ? onUndo : null;
  /* The task's prototype review has its own button under the face, so the
     card's one tap still opens the task and the review is one tap away. */
  const review = usePrototypeButton(item.kind === "task" ? card.task ?? null : null);
  const framed = Boolean(onDismiss || undoRow || review || answerRow);
  const className = framed ? `${BODY}${onDismiss ? "" : " pr-3"}${review || undoRow ? " pb-1" : ""}` : `${CARD} ${tone}`;
  /* The phone draws no borders, so the remote card's tinted line joins the
     shadows its colour edge and its lift already write. */
  const faceStyle = framed ? undefined : remote
    ? { boxShadow: [colour ? colour.boxShadow : quiet ? null : "var(--shadow-1)", "inset 0 0 0 1px var(--remote-edge)"].filter(Boolean).join(", ") }
    : colour;
  const data = {
    "data-phone-card": item.key,
    "data-phone-card-kind": item.kind,
    "data-needs": item.need ? "1" : undefined,
    "data-edge": item.edge ?? (colour ? "colour" : undefined),
    "data-phone-card-agent": item.kind === "task" ? undefined : item.firstAgent?.path,
    "data-phone-card-pipeline": item.shown?.pipeline.id,
  };
  const face = onOpen ? (
    <button type="button" {...data} aria-label={remote ? `${label}, ${t("kanban.remote.hint", { host: remote.host })}` : label} className={className} style={faceStyle} onClick={(event) => {
      /* The pills are not buttons here (the face is one), so the tap is read against them. */
      const hit = onOpenStage && item.shown ? stageAt(event.currentTarget, event.clientX, event.clientY) : null;
      const stage = hit && item.shown?.pipeline.id === hit.pipelineId ? item.shown.pipeline.stages.find((candidate) => candidate.id === hit.stageId) : undefined;
      if (stage) onOpenStage!(item.shown!.pipeline, stage);
      else onOpen();
    }}>{body}</button>
  ) : (
    <div {...data} className={className} style={faceStyle}>{body}</div>
  );
  return (
    <>
    <Pressable onLongPress={onLongPress} lift={lift} waits={item.reasons.length > 0 || item.waitsOnPrototype}>
      {framed ? (
        <div data-phone-card-frame={item.key} className={`${FRAME} ${review || answerRow || undoRow ? "flex-col" : ""} ${tone}`} style={colour}>
          {onDismiss ? <div className="flex w-full min-w-0 items-stretch">{face}
            <button
              type="button"
              data-phone-card-dismiss={item.key}
              aria-label={t("needs.dismissAria", { title })}
              title={t("needs.dismissHint")}
              className="grid h-11 w-11 shrink-0 place-items-center self-start rounded-[12px] text-muted active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
              onClick={onDismiss}
            >
              <Check className="h-[18px] w-[18px]" aria-hidden />
            </button>
          </div> : face}
          {undoRow ? (
            <div data-phone-card-undo-row="" className="flex justify-end px-1 pb-1">
              <button
                type="button"
                data-phone-card-undo={item.key}
                aria-label={t("needs.undoAria", { title })}
                className="inline-flex h-11 shrink-0 items-center rounded-[12px] px-3 text-ui font-semibold text-accent active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
                onClick={undoRow}
              >
                {t("needs.undo")}
              </button>
            </div>
          ) : null}
          {review && card.task ? (
            <div data-phone-card-review-row="" className="flex justify-end px-1 pb-1">
              <PhoneCardPrototypeButton task={card.task} title={title} review={review} />
            </div>
          ) : null}
          {answerRow ? (
            <div className="px-1 pb-1">
              <button
                type="button"
                data-phone-card-answer={answerRow.subject.kind}
                aria-label={t("cardState.answerAria", { title })}
                className="inline-flex min-h-11 w-full items-center justify-center rounded-[12px] border border-border bg-card px-3 text-ui font-semibold text-primary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
                onClick={() => onAnswer?.(answerRow)}
              >
                {t("cardState.answer")}
              </button>
            </div>
          ) : null}
        </div>
      ) : face}
    </Pressable>
    {holdEditing && onSaveHold && onCancelHold ? <div ref={holdEditorRef} data-phone-hold-editor={item.card.task?.id ?? item.key} className="mx-2 mb-2 rounded-xl border border-border bg-card p-3"><TaskHoldEditor hold={item.card.task?.hold} onSave={onSaveHold} onCancel={onCancelHold} /></div> : null}
    {remoteAgents.length ? <div className="rounded-b-xl bg-card px-3 pb-1" data-phone-card-shell="" data-attention={item.reasons.length > 0 || item.waitsOnPrototype ? "needs" : undefined}><RemoteAgents rows={remoteAgents} nowMs={nowMs} /></div> : null}
    </>
  );
}

/* ── Tabs and columns ───────────────────────────────────────────────────── */

function TabMeta({ column }: { column: PhoneColumn }) {
  return (
    <span className="flex items-center gap-1.5 text-label leading-none tabular-nums text-muted">
      <span data-phone-tab-count={column.count}>{column.count}</span>
      {column.working ? (
        <span data-phone-tab-working={column.working} className="inline-flex items-center gap-[3px] font-semibold text-success">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-success" />
          {column.working}
        </span>
      ) : null}
      {column.needsYou ? (
        <span data-phone-tab-needs={column.needsYou} className="inline-flex items-center gap-[2px] font-bold text-warning">
          <TriangleAlert aria-hidden className="h-[11px] w-[11px]" />
          {column.needsYou}
        </span>
      ) : null}
    </span>
  );
}

function tabName(t: TFunction, column: PhoneColumn): string {
  return [
    t(STATUS_LABEL[column.status]),
    t("mobile2.kanban.tasks", { count: column.count }),
    column.working ? t("kanban.columnWorking", { count: column.working }) : null,
    column.needsYou ? t("kanban.columnNeeds", { count: column.needsYou }) : null,
  ].filter(Boolean).join(", ");
}

function EmptyColumn({ project, column, columns, copy, onJump, onNewTask, onTellOrchestrator }: {
  project: string;
  column: PhoneColumn;
  columns: Record<TaskStatus, PhoneColumn>;
  copy?: MobileKanbanProps["emptyCopy"];
  onJump: (status: TaskStatus) => void;
  onNewTask?: () => void;
  onTellOrchestrator?: () => void;
}) {
  const { t } = useLocale();
  const Icon = STATUS_ICON[column.status];
  const nearest = nearestWithWork(columns, column.status);
  const target = nearest ? columns[nearest] : null;
  const said = copy?.(column.status, target !== null) ?? null;
  /* The orchestrator is the board's way in; a task by hand is the quieter
     one (#2166 §3.6): bordered, like the nearest-column chip under it, while
     "Tell the orchestrator" keeps the fill. */
  const action = column.status === "inbox" && onNewTask
    ? { label: t("mobile2.kanban.newTask"), run: onNewTask, icon: <Plus className="h-4 w-4" aria-hidden />, filled: false }
    : column.status === "assigned" && onTellOrchestrator
      ? { label: t(seatKey(project, "mobile2.kanban.tellOrchestrator")), run: onTellOrchestrator, icon: <MessageSquare className="h-4 w-4" aria-hidden />, filled: true }
      : null;
  return (
    <div data-phone-kanban-empty={column.status} className="flex min-h-full flex-col items-center justify-center gap-2 px-6 py-8 text-center">
      <span aria-hidden className="mb-1 grid h-12 w-12 place-items-center rounded-full bg-card text-muted shadow-1">
        <Icon className="h-[22px] w-[22px]" />
      </span>
      <span className="text-title font-semibold text-primary">{said?.title ?? t(`kanban.empty.${column.status}.title`)}</span>
      <span className="max-w-[300px] text-body text-secondary">{said?.body ?? t(`kanban.empty.${column.status}.body`)}</span>
      {action ? (
        <button
          type="button"
          data-phone-kanban-empty-action={column.status}
          className={action.filled
            ? "mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-full bg-accent px-4 text-ui font-semibold text-white active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:ring-offset-2"
            : "mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-full border border-border bg-card px-4 text-ui font-semibold text-secondary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"}
          onClick={action.run}
        >
          {action.icon}
          {action.label}
        </button>
      ) : null}
      {target ? (
        /* The other tabs keep their counts; this row is where the work is. */
        <button
          type="button"
          data-phone-kanban-nearest={target.status}
          className="mt-3 inline-flex min-h-11 max-w-full items-center gap-[5px] rounded-full border border-border bg-card px-4 text-ui tabular-nums text-secondary active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          onClick={() => onJump(target.status)}
        >
          <span className="shrink-0 font-semibold text-primary">{t(STATUS_LABEL[target.status])}</span>
          <Sep />
          <span className="shrink-0">{t("mobile2.kanban.tasks", { count: target.count })}</span>
          {target.working ? <><Sep /><span className="shrink-0 font-semibold text-success">{t("mobile2.kanban.working", { count: target.working })}</span></> : null}
          <ChevronRight aria-hidden className="ml-0.5 h-4 w-4 shrink-0 text-muted" />
        </button>
      ) : null}
    </div>
  );
}

/* ── The card sheet ─────────────────────────────────────────────────────── */

interface SheetRow {
  key: string;
  name: string;
  hint: string;
  icon: ReactNode;
  tone: MobileRowAction["tone"];
  run: () => void;
  /** The row is one of a set drawn side by side under one heading (the other columns), under this short name. */
  cell?: string;
}

function CardSheet({ title, rows, onClose }: { title: string; rows: readonly SheetRow[]; onClose: () => void }) {
  const { t } = useLocale();
  const cells = rows.filter((row) => row.cell !== undefined);
  return (
    <MobileSheet name="card" title={title} onClose={onClose}>
      <div data-phone-card-sheet="" className="flex flex-col py-1">
        {cells.length ? (
          <>
            <span className="px-4 pt-1 text-label font-semibold text-muted">{t("kanban.moveTo")}</span>
            <MobileSheetCells label={t("kanban.moveTo")} attrs={{ "data-phone-card-cells": "" }}>
              {cells.map((row) => (
                <MobileSheetCell
                  key={row.key}
                  icon={<span className={`grid h-8 w-8 place-items-center rounded-full ${ROW_ACTION_TONE[row.tone]}`}>{row.icon}</span>}
                  caption={row.cell!}
                  label={row.name}
                  onSelect={() => {
                    onClose();
                    row.run();
                  }}
                  attrs={{ "data-phone-card-action": row.key }}
                />
              ))}
            </MobileSheetCells>
          </>
        ) : null}
        {rows.filter((row) => row.cell === undefined).map((row) => (
          <button
            key={row.key}
            type="button"
            data-phone-card-action={row.key}
            className="flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
            onClick={() => {
              onClose();
              row.run();
            }}
          >
            <span aria-hidden className={`grid h-8 w-8 shrink-0 place-items-center rounded-full ${ROW_ACTION_TONE[row.tone]}`}>{row.icon}</span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className={`text-body font-semibold ${row.tone === "danger" ? "text-danger" : "text-primary"}`}>{row.name}</span>
              <span className="text-label text-muted">{row.hint}</span>
            </span>
          </button>
        ))}
      </div>
    </MobileSheet>
  );
}

/* ── Hidden tasks ───────────────────────────────────────────────────────── */

/** How many hidden rows the sheet lists before «Show more». */
const HIDDEN_WINDOW = 40;

type HiddenRow =
  | { kind: "group"; key: string; card: KanbanCardModel }
  | { kind: "task"; key: string; task: BoardTask };

/** The phone's form of the tray's older finished section: the count, then
    rows paged in as the end scrolls into view. */
function PhoneOlderSection({ older, known, projectLabel, onOpenTask, onOpenOlder }: {
  older: OlderFinished;
  known: readonly HiddenRow[];
  projectLabel?: (project: string) => string | null;
  onOpenTask: (task: BoardTask) => void;
  /** Stand the task's card on the board with its full record. It is a read:
      the stored `board` preference cannot bring back a task past its
      retention, so the row never goes through the sheet's `onShowTask`. */
  onOpenOlder: (task: BoardTask) => void;
}) {
  const { t } = useLocale();
  const knownIds = new Set(known.flatMap((row) => row.kind === "task" ? [row.task.id] : row.card.task ? [row.card.task.id] : []));
  const pages = useOlderFinishedPages(older, knownIds);
  const end = useWhenVisible<HTMLParagraphElement>(pages.more, pages.state === "idle");
  const titleOf = (text: string) => text.split(/\r?\n/, 1)[0]?.trim() || t("kanban.untitled");
  return (
    <section data-phone-older={older.count} className="flex flex-col">
      <p className="m-0 px-4 pb-1 pt-3 text-label font-semibold text-secondary">{t("kanban.trayOlderHead")}</p>
      <p className="m-0 px-4 pb-1 text-label text-muted">{t("kanban.trayOlderCount", { count: older.count })}</p>
      {pages.rows.map((task) => (
        <div key={task.id} data-phone-older-row={task.id} className="flex min-h-14 items-center gap-3 px-4 py-2">
          <button type="button" className="flex min-h-11 min-w-0 flex-1 flex-col justify-center gap-0.5 text-left"
            aria-label={t("tasks.openTaskAria", { title: titleOf(task.text) })}
            onClick={() => { if (pages.current(task)) onOpenTask(task); }}>
            <span className="line-clamp-2 text-body font-semibold leading-[1.25] text-primary [overflow-wrap:anywhere]">{titleOf(task.text)}</span>
            <span className="min-w-0 truncate text-label text-muted">
              {[projectLabel?.(task.project) ?? null, statusLabel(t, taskBoardStatus(task))].filter(Boolean).join(" · ")}
            </span>
          </button>
          <button
            type="button"
            data-phone-hidden-show=""
            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full border border-border bg-card px-3.5 text-ui font-semibold text-accent active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            data-phone-older-show=""
            onClick={() => { if (pages.current(task)) onOpenOlder(task); }}
          >
            {t("kanban.showOnBoard")}
          </button>
        </div>
      ))}
      {pages.state === "failed" ? (
        <div role="alert" data-phone-older-failed="" className="flex min-h-14 items-center gap-3 px-4 py-2">
          <span className="min-w-0 flex-1 text-label text-danger">{t("kanban.trayOlderFailed")}</span>
          <button type="button" onClick={pages.more}
            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full border border-border bg-card px-3.5 text-ui font-semibold text-accent active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
            {t("kanban.retry")}
          </button>
        </div>
      ) : pages.state !== "end" ? (
        <p ref={end} data-phone-older-more={pages.state} aria-busy={pages.state === "loading" || undefined} className="m-0 px-4 py-2 text-label text-muted">{t("common.loadingCap")}</p>
      ) : null}
    </section>
  );
}

/**
 * What the board is not drawing (§3.2: ⋯ › Hidden tasks), the phone's form of
 * the desktop's hidden tray: task groups hidden from a card's sheet or by an
 * agent, then empty tasks taken off the board. Each row brings its task back
 * with Show; nothing here stops, deletes or sends anything. The Overview's
 * list spans every project, so it is windowed, and each row names its project
 * there.
 */
function HiddenSheet({ rows, older = null, nowMs, projectLabel, onShowGroup, onOpenTask, onShowTask, onOpenOlder, onClose }: {
  rows: readonly HiddenRow[];
  older?: OlderFinished | null;
  nowMs: number;
  projectLabel?: (project: string) => string | null;
  onShowGroup: (card: KanbanCardModel) => void;
  onOpenTask: (task: BoardTask) => void;
  onShowTask: (task: BoardTask) => void;
  onOpenOlder: (task: BoardTask) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const [shown, setShown] = useState(HIDDEN_WINDOW);
  const visible = rows.slice(0, shown);
  const more = rows.length - visible.length;
  const titleOf = (text: string) => text.split(/\r?\n/, 1)[0]?.trim() || t("kanban.untitled");
  return (
    <MobileSheet name="hidden" title={`${t("kanban.hiddenTitle")} · ${rows.length + (older?.count ?? 0)}`} onClose={onClose}>
      <div data-phone-hidden-sheet={rows.length} className="flex min-h-0 flex-col overflow-y-auto overscroll-y-contain py-1">
        {visible.map((row) => {
          const status = row.kind === "group" ? row.card.status : taskBoardStatus(row.task);
          const title = row.kind === "group" ? (row.card.titlePending ? t("kanban.untitled") : row.card.title) : titleOf(row.task.text);
          const project = projectLabel?.(row.kind === "group" ? row.card.project : row.task.project) ?? null;
          let meta: string;
          if (row.kind === "group") {
            const hide = row.card.task?.groupHidden;
            const since = hide ? Date.parse(hide.at) : Number.NaN;
            /* On the board's clock, with a unit, as a card says its ages. */
            const age = Number.isFinite(since) ? (nowMs - since < 60_000 ? t("kanban.justNow") : cardAge(t, (nowMs - since) / 1000)) : "";
            meta = [
              row.card.working ? t("kanban.trayWorking", { count: row.card.working }) : null,
              t("kanban.trayConversations", { count: row.card.conversations }),
              hide ? t("kanban.trayGroupMeta", { who: t(hide.by === "agent" ? "kanban.hiddenBy.agent" : "kanban.hiddenBy.operator"), age }) : null,
            ].filter(Boolean).join(" · ");
          } else {
            meta = t("kanban.offBoardMeta");
          }
          return (
            <div key={row.key} data-phone-hidden-row={row.kind === "group" ? row.card.task?.id : row.task.id} className="flex min-h-14 items-center gap-3 px-4 py-2">
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="line-clamp-2 text-body font-semibold leading-[1.25] text-primary [overflow-wrap:anywhere]">{title}</span>
                <span className="min-w-0 truncate text-label text-muted">
                  {[project, statusLabel(t, status), meta].filter(Boolean).join(" · ")}
                </span>
              </span>
              <button
                type="button"
                data-phone-hidden-show=""
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full border border-border bg-card px-3.5 text-ui font-semibold text-accent active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                onClick={() => (row.kind === "group" ? onShowGroup(row.card) : onShowTask(row.task))}
              >
                {t("kanban.showOnBoard")}
              </button>
            </div>
          );
        })}
        {more > 0 ? (
          <button
            type="button"
            data-phone-hidden-more={more}
            className="mx-4 my-1 inline-flex min-h-11 items-center justify-center rounded-[12px] bg-quiet text-ui font-semibold text-secondary ring-1 ring-inset ring-border active:bg-sunken"
            onClick={() => setShown((count) => count + HIDDEN_WINDOW)}
          >
            {t("mobile2.kanban.showMore", { count: Math.min(HIDDEN_WINDOW, more) })}
          </button>
        ) : null}
        {older?.count ? (
          <PhoneOlderSection key={older.key} onOpenTask={onOpenTask} older={older} known={rows} projectLabel={projectLabel} onOpenOlder={(task) => { onClose(); onOpenOlder(task); }} />
        ) : null}
        <p className="px-4 pb-2 pt-1.5 text-label text-muted">{rows.length || older?.count ? t("kanban.trayNote") : t("mobile2.kanban.hiddenNothing")}</p>
      </div>
    </MobileSheet>
  );
}

/* ── The board ──────────────────────────────────────────────────────────── */

export function MobileKanban(props: MobileKanbanProps) {
  const { t } = useLocale();
  const { project, allTasks: storedTasks, now } = props;
  const timeline = useBoardTimeline(project);
  const timelineShown = !props.projectLabel && timeline.preference.view === "timeline";
  const nav = useMobileNavStore();
  const navState = useMobileNav();
  const ids = useId().replace(/:/g, "");
  /* A board that spans several projects (#2098) reads every linked project's lanes. */
  const remoteFeed = useRemoteFeed(props.projectLabel ? null : project);
  const remoteAgents = remoteFeed && !props.projectLabel ? remoteFeed.agents.filter((row) => row.p === project) : [];
  const remoteCards = useMemo(() => remoteCardsFor(storedTasks, remoteFeed), [storedTasks, remoteFeed]);

  /* The desktop's mutations: a move or a hide shows at once, is written with
     the task's revision as its guard, and a refusal puts the card back. The
     dashboard hands in the set the task screen shares, so a move made there
     is still drawn here after ‹. */
  const own = useTaskMutations(storedTasks, props.mutationPorts);
  const { controller, statuses, edits } = props.mutations ?? own;
  const { model, modelNow, projection } = usePhoneBoardModel(props, { statuses, edits });
  /* Worked out only while the Timeline is open: the columns read none of it. */
  const timelineCards = useMemo(() => timelineShown ? KANBAN_STATUSES.flatMap(status => model.columns[status].shown).filter(card => card.task) : [], [model, timelineShown]);
  const timelineTasks = useMemo(() => timelineCards.map(card => card.task!), [timelineCards]);
  const timelineMembers = useMemo(() => !timelineShown ? [] : [...KANBAN_STATUSES.flatMap(status => model.columns[status].shown)
    .flatMap(card => card.task ? card.members.filter(member => member.working).map(member => ({ taskId: card.task!.id, file: member.file })) : []),
  ...resolvedTimelineMembers(projection, timelineTasks)], [model, projection, timelineTasks, timelineShown]);
  const doneShown = usePhoneKanbanDoneShown(project);
  const phone = useMemo(
    () => buildPhoneKanban({ model, attention: props.attention, doneShown, closing: props.closing, now: modelNow }),
    [model, props.attention, doneShown, props.closing, modelNow],
  );
  const active = usePhoneKanbanColumn(project);
  const tasksById = useRef(new Map<string, BoardTask>());
  tasksById.current = new Map(storedTasks.map((task) => [task.id, task] as const));

  /* ── The pager ──────────────────────────────────────────────────────── */
  const pager = useRef<HTMLDivElement>(null);
  const boardRoot = useRef<HTMLDivElement>(null);
  const pages = useRef(new Map<TaskStatus, HTMLElement>());
  /* One callback per column for the board's life: a new one on each render would take the page away while its cards' effects run. */
  const [pageRefs] = useState(() => new Map(KANBAN_STATUSES.map((status) => [status, (element: HTMLElement | null) => {
    if (element) pages.current.set(status, element);
    else pages.current.delete(status);
  }])));
  // The saved project board has a header, tabs and a dock above and below
  // its cards. Leave the seat out of the estimate because it can be folded.
  const [firstCards] = useState(() => firstScreenCards(typeof window === "undefined" ? 0
    : Math.max(0, window.innerHeight - (props.onFirstScreen ? 144 : 0))));
  const boardCards = Object.values(phone.columns).reduce((sum, column) => sum + column.pinned.length + column.cards.length + column.unlinked.length, 0);
  const { onFirstScreen } = props;
  const columnFill = usePhoneColumnFill(project, active, pages, !onFirstScreen && boardCards <= firstCards, onFirstScreen);
  /* A tab tap steers the pager; the columns it passes on the way are not
     choices, so the tabs wait for it to arrive. */
  const steering = useRef<{ to: TaskStatus; until: number } | null>(null);
  const reducedMotion = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const place = useCallback((status: TaskStatus, smooth: boolean) => {
    const element = pager.current;
    if (!element) return;
    const left = KANBAN_STATUSES.indexOf(status) * element.clientWidth;
    if (smooth && typeof element.scrollTo === "function") element.scrollTo({ left, behavior: reducedMotion() ? "auto" : "smooth" });
    else element.scrollLeft = left;
  }, []);
  /* Every commit until a card is seen; after that it returns at once. */
  useEffect(() => { notePhoneBoard(boardRoot.current); });
  const revealedCreations = useRef(new Set<string>());
  const revealedMaterialized = useRef(new Set<string>());
  const materializedCreationIds = useMaterializedCreationIds();
  const [creationOpen, setCreationOpen] = useState<string | null>(null);
  const [holdEditingKey, setHoldEditingKey] = useState<string | null>(null);
  const creationCards = [...model.unlinkedShown, ...Object.values(model.columns).flatMap(column => column.shown)]
    .flatMap(card => card.creations ?? []);
  const openedCreation = creationCards.find(creation => creation.id === creationOpen);
  useEffect(() => {
    const cards = [...model.unlinkedShown, ...Object.values(model.columns).flatMap(column => column.shown)];
    for (const id of materializedCreationIds) {
      const card = cards.find(card => card.pipelines.some(summary => summary.pipeline.id === id));
      if (card && !revealedMaterialized.current.has(id)) {
        revealedMaterialized.current.add(id);
        writePlace(project, { column: card.status }); place(card.status, false);
      }
    }
    for (const id of revealedMaterialized.current) if (!materializedCreationIds.includes(id)) revealedMaterialized.current.delete(id);
    const current = new Set(cards.flatMap(card => card.creations?.map(creation => creation.id) ?? []));
    for (const id of revealedCreations.current) if (!current.has(id)) {
      revealedCreations.current.delete(id);
      const materialized = cards.find(card => card.pipelines.some(summary => summary.pipeline.id === id));
      if (materialized) { writePlace(project, { column: materialized.status }); place(materialized.status, false); }
    }
    for (const card of cards) for (const creation of card.creations ?? []) {
      if (revealedCreations.current.has(creation.id)) continue;
      revealedCreations.current.add(creation.id);
      writePlace(project, { column: card.status });
      place(card.status, false);
    }
  }, [model, project, place, materializedCreationIds]);
  /* The board opens where the operator left it: the column, then each page's
     offset, before the first paint. */
  useLayoutEffect(() => {
    const saved = readPlace(project);
    place(saved.column, false);
    for (const status of KANBAN_STATUSES) {
      const page = pages.current.get(status);
      if (page) page.scrollTop = saved.offsets[status] ?? 0;
    }
  }, [project, place]);
  /* A new width (a rotation, the keyboard) keeps the column in view. */
  useEffect(() => {
    const element = pager.current;
    if (!element || typeof ResizeObserver !== "function") return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      place(readPlace(project).column, false);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [project, place]);
  const choose = (status: TaskStatus) => {
    timeline.update({ view: "board" });
    steering.current = { to: status, until: performance.now() + 900 };
    writePlace(project, { column: status });
    place(status, true);
  };
  const onPagerScroll = () => {
    const element = pager.current;
    if (!element || !element.clientWidth) return;
    const status = KANBAN_STATUSES[Math.round(element.scrollLeft / element.clientWidth)];
    if (!status) return;
    const steer = steering.current;
    if (steer) {
      if (status !== steer.to && performance.now() < steer.until) return;
      steering.current = null;
    }
    if (status !== readPlace(project).column) writePlace(project, { column: status });
  };
  const onTabKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const tabs = props.projectLabel ? [...KANBAN_STATUSES] : [...KANBAN_STATUSES, "timeline"];
    const index = tabs.indexOf(timelineShown ? "timeline" : active);
    const next = event.key === "ArrowRight" ? tabs[index + 1]
      : event.key === "ArrowLeft" ? tabs[index - 1]
        : event.key === "Home" ? tabs[0]
          : event.key === "End" ? tabs[tabs.length - 1] : undefined;
    if (!next) return;
    event.preventDefault();
    if (next === "timeline") timeline.update({ view: "timeline" });
    else choose(next as TaskStatus);
    document.getElementById(`${ids}-tab-${next}`)?.focus();
  };

  /* Presence: the conversations the column on screen draws, in its order. */
  const shownKey = useMemo(() => {
    const column = phone.columns[active];
    return [...column.pinned, ...column.cards, ...column.unlinked]
      .flatMap((item) => item.card.members.map((member) => member.file.path))
      .join("\n");
  }, [phone, active]);
  const onShown = props.onShown;
  useEffect(() => {
    onShown?.(shownKey ? shownKey.split("\n") : []);
  }, [shownKey, onShown]);

  /* ── Moves, hides and the card sheet ─────────────────────────────────── */
  const move = useCallback((item: PhoneCard, to: TaskStatus, receipt = true, options: StatusMoveOptions = {}) => {
    const task = item.card.task ? tasksById.current.get(item.card.task.id) ?? item.card.task : null;
    const from = item.card.status;
    if (!task || from === to) return;
    const title = shortTitle(t, item);
    const previousHold = controller.holdFor(task) ?? null;
    const operation = controller.move(task, to, options);
    const undo = (outcome: StatusMoveOutcome) => {
      if (outcome.kind !== "saved") return;
      move({ ...item, card: { ...item.card, status: to } }, from, false, { fenced: true, lineage: outcome.lineage, restoreHold: previousHold });
    };
    void operation.then((outcome: StatusMoveOutcome) => {
      if (outcome.kind === "saved" && receipt) showReceipt(t("mobile2.kanban.moved", { column: t(STATUS_LABEL[outcome.task.status]) }), { kind: "undo", run: () => undo(outcome) });
      else if (outcome.kind === "failed") showReceipt(t("kanban.moveFailed", { title, error: outcome.error }), null, { error: true });
      else if (outcome.kind === "conflict") showReceipt(t("kanban.movedElsewhere", { title, status: t(STATUS_LABEL[outcome.serverStatus]) }), null, { error: true });
    });
  }, [controller, t]);
  const saveHold = useCallback((item: PhoneCard, hold: Partial<TaskHold> | null) => {
    const task = item.card.task ? tasksById.current.get(item.card.task.id) ?? item.card.task : null;
    if (!task) return;
    const title = shortTitle(t, item);
    void controller.move(task, "blocked", { hold }).then(outcome => {
      if (outcome.kind === "saved") {
        setHoldEditingKey(null);
        showReceipt(t("mobile2.kanban.moved", { column: t(STATUS_LABEL[outcome.task.status]) }), { kind: "undo", run: () => {
          void controller.move(outcome.task, item.card.status, { fenced: true, lineage: outcome.lineage, restoreHold: task.hold ?? null });
        } });
      } else if (outcome.kind === "failed") showReceipt(t("kanban.moveFailed", { title, error: outcome.error }), null, { error: true });
      else if (outcome.kind === "conflict") showReceipt(t("kanban.movedElsewhere", { title, status: t(STATUS_LABEL[outcome.serverStatus]) }), null, { error: true });
    });
  }, [controller, t]);
  const moveToColumn = useCallback((item: PhoneCard, to: TaskStatus) => {
    if (to === "blocked") { setHoldEditingKey(item.card.task?.id ?? item.key); return; }
    move(item, to);
  }, [move]);
  const hide = useCallback((item: PhoneCard) => {
    const raw = item.card.task ? tasksById.current.get(item.card.task.id) : undefined;
    if (!raw) return;
    const title = shortTitle(t, item);
    const unhide = () => {
      const current = tasksById.current.get(raw.id);
      if (current) void controller.edit(current, { field: "hide", value: false }).then((outcome) => {
        if (outcome.kind === "failed") showReceipt(t("kanban.showFailed", { title, error: outcome.error }), null, { error: true });
      });
    };
    showReceipt(
      item.card.working ? t("kanban.hiddenReceiptWorking", { title, count: item.card.working }) : t("kanban.hiddenReceipt", { title }),
      { kind: "undo", run: unhide },
    );
    void controller.edit(raw, { field: "hide", value: true, replaces: raw.groupHidden?.at ?? null }).then((outcome) => {
      if (outcome.kind !== "failed") return;
      showReceipt(outcome.code === "TASK_HIDE_PROTECTED" ? t("kanban.hideProtected", { title }) : t("kanban.hideFailed", { title, error: outcome.error }), null, { error: true });
    });
  }, [controller, t]);

  /* Dismiss (docs/design/needs-attention.md §5): the reasons the card counts
     stop raising needs-you on the tap, and come back only when something
     newer asks. The receipt's Undo is the same request with `undo`. */
  const sendCardDismissal = useCallback((item: PhoneCard, undo: boolean) => {
    const needs = undo ? item.card.cleared.map((entry) => entry.need) : item.reasons;
    const subjects = needs.map(subjectOf);
    if (!subjects.length) return;
    const title = shortTitle(t, item);
    const target = item.card.task ? { kind: "task" as const, taskId: item.card.task.id, subjects } : { kind: "subjects" as const, subjects };
    if (!undo) {
      showReceipt(t("needs.dismissedReceipt", { title }), {
        kind: "undo",
        run: () => void sendDismissal(target, subjects, { undo: true, surface: "phone" }),
      });
    }
    void sendDismissal(target, subjects, { undo, surface: "phone" }).then((result) => {
      if (!result.ok) showReceipt(t(undo ? "needs.undoFailed" : "needs.dismissFailed", { title, error: result.error }), null, { error: true });
      /* A lane parked again after the card was drawn: that decision is new,
         and it stays flagged. */
      else if (result.outcome.changed?.length) showReceipt(t("needs.changedReceipt", { title }), null);
    });
  }, [t]);

  /* ⋯ › Hidden tasks: the hidden groups, newest hide first, then the empty
     tasks taken off the board. Show is the desktop tray's own write. */
  const hiddenRows = useMemo<HiddenRow[]>(() => [
    ...model.hiddenGroups.map((card) => ({ kind: "group" as const, key: card.id, card })),
    ...model.offBoard.map((task) => ({ kind: "task" as const, key: `off:${task.id}`, task })),
  ], [model]);
  /* Finished tasks the board summary left out count as hidden, and the sheet
     pages them in (docs/design/board-cold-load-summary.md). */
  const older = useOlderFinished(project ?? OVERVIEW, props.displayedProjects);
  const hiddenTotal = hiddenRows.length + (older?.count ?? 0);
  const onHiddenCount = onFirstScreen ? undefined : props.onHiddenCount;
  useEffect(() => {
    onHiddenCount?.(hiddenTotal);
  }, [hiddenTotal, onHiddenCount]);
  const showGroup = useCallback((card: KanbanCardModel) => {
    const raw = card.task ? tasksById.current.get(card.task.id) : undefined;
    if (!raw) return;
    const title = card.titlePending ? t("kanban.untitled") : card.title;
    showReceipt(t("kanban.restoredReceipt", { title }));
    void controller.edit(raw, { field: "hide", value: false }).then((outcome) => {
      if (outcome.kind === "failed") showReceipt(t("kanban.showFailed", { title, error: outcome.error }), null, { error: true });
    });
  }, [controller, t]);
  /* ── Open an older finished task from the sheet ───────────────────────── */
  /* The desktop tray's read (`openOlder` in `KanbanBoard`): the board summary
     left the task out, and the stored `board` preference cannot bring back a
     task past its retention. Its full record is read for this document and its
     card stands in its column; nothing is written, so the completion date is
     as stored. The receipt waits for the card: a refused read says so with
     Retry, and a task the server no longer answers says so without one. */
  const awaitedOlder = useRef(new Map<string, { title: string; carried: boolean; retry: () => void }>());
  const [olderTick, setOlderTick] = useState(0);
  const openOlder = useCallback((task: BoardTask) => {
    const title = task.text.split(/\r?\n/, 1)[0]?.trim() || t("kanban.untitled");
    const run = () => {
      void openOlderTaskRecord(task.id).then((read) => {
        if (read !== true) {
          showReceipt(t("kanban.showFailed", { title, error: t(read === "missing" ? "kanban.olderTaskGone" : "kanban.taskReadFailed") }),
            read === "missing" ? null : { kind: "act", label: t("kanban.retry"), run }, { error: true });
          return;
        }
        awaitedOlder.current.set(task.id, { title, carried: false, retry: run });
        /* The card stands over the group hide this Show found, as the
           document now holds the record; a hide made after it holds. */
        standOlderTask(project, task.id, (readBoardTasks().find((row) => row.id === task.id) ?? task).groupHidden?.at ?? null);
        setOlderTick((tick) => tick + 1);
      });
    };
    run();
  }, [project, t]);
  useEffect(() => {
    for (const [id, awaited] of awaitedOlder.current) {
      const card = cardOfTask(model, id);
      if (card && !card.hide.hidden) {
        const column = phone.columns[card.status];
        const index = model.columns[card.status].shown.findIndex((entry) => entry.id === card.id);
        if ([...column.pinned, ...column.cards].some((item) => item.key === card.id)) {
          if (active !== card.status || timelineShown) {
            choose(card.status);
            continue;
          }
          /* Down its own column to the card: the oldest finished stands last. */
          const page = pages.current.get(card.status);
          const element = page ? [...page.querySelectorAll<HTMLElement>("[data-phone-card]")].find((entry) => entry.getAttribute("data-phone-card") === card.id) : undefined;
          if (!page || !element) continue;
          awaitedOlder.current.delete(id);
          const [outer, inner] = [page.getBoundingClientRect(), element.getBoundingClientRect()];
          if (inner.bottom > outer.bottom) page.scrollTop += inner.bottom - outer.bottom;
          else if (inner.top < outer.top) page.scrollTop -= outer.top - inner.top;
          showReceipt(t("kanban.shownReceipt", { title: awaited.title }));
        } else if (card.status === "done" && index >= doneShown) {
          // Past the Done window: the window grows to it, and the next model draws it.
          writePlace(project, { doneShown: index + 1 });
        } else {
          // Nothing this board draws: nothing is claimed.
          awaitedOlder.current.delete(id);
        }
      } else if (card) {
        // Its group is hidden: the sheet lists it there, and nothing is claimed here.
        awaitedOlder.current.delete(id);
      } else if (storedTasks.some((task) => task.id === id)) {
        if (!awaited.carried) awaitedOlder.current.set(id, { ...awaited, carried: true });
      } else if (awaited.carried) {
        // Its record left before a card could stand: the catalog no longer answers for it.
        awaitedOlder.current.delete(id);
        showReceipt(t("kanban.showFailed", { title: awaited.title, error: t("kanban.taskReadFailed") }), { kind: "act", label: t("kanban.retry"), run: awaited.retry }, { error: true });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `choose` steers the pager when called; it is no input of what stands
  }, [model, phone, storedTasks, olderTick, doneShown, project, t, active, timelineShown]);
  const columnFilled = useCallback(() => {
    if (awaitedOlder.current.size) setOlderTick(tick => tick + 1);
  }, []);

  /* Show on a row of the sheet's own list. The stored `board` preference
     draws a task only until its retention ends, so a finished task past it
     takes the read above whatever list it stands in: one this document already
     holds the record of (opened by its id, from a link or the Tasks list) is
     an ordinary row here. The sheet closes, as it does for the older rows, and
     the receipt waits for the card. Any other task is drawn in its column at
     once through the task controller; a refusal takes it off again. */
  const showTask = useCallback((task: BoardTask) => {
    if (finishedPastRetention(task, modelNow * 1000)) {
      nav.closeSheet();
      openOlder(task);
      return;
    }
    const title = task.text.split(/\r?\n/, 1)[0]?.trim() || t("kanban.untitled");
    showReceipt(t("kanban.shownReceipt", { title }));
    void controller.edit(tasksById.current.get(task.id) ?? task, { field: "board", value: "shown" }).then((outcome) => {
      if (outcome.kind === "failed") showReceipt(t("kanban.showFailed", { title, error: outcome.error }), null, { error: true });
    });
  }, [controller, modelNow, nav, openOlder, t]);

  const [sheetFor, setSheetFor] = useState<string | null>(null);
  const sheetItem = useMemo(() => {
    if (navState.sheet !== "card" || !sheetFor) return null;
    for (const column of Object.values(phone.columns)) {
      const row = [...column.pinned, ...column.cards, ...column.unlinked].find(item => item.key === sheetFor);
      if (row) return row.resolve();
    }
    return null;
  }, [phone, navState.sheet, sheetFor]);
  /* The card's own Dismiss: everything it counts, whatever kind of card it is. */
  const dismissRow = (item: PhoneCard): SheetRow[] => item.reasons.length ? [{
    key: "dismiss",
    name: t("needs.dismiss"),
    hint: t("needs.dismissRowHint"),
    icon: <Check className="h-4 w-4" aria-hidden />,
    tone: "accent",
    run: () => sendCardDismissal(item, false),
  }] : [];
  const sheetRows = (item: PhoneCard): SheetRow[] => {
    if (item.kind !== "task") {
      const target: MobileRowActionTarget | null = item.kind === "conversation" && item.firstAgent
        ? { kind: "conversation", row: { path: item.firstAgent.path, title: item.card.title } }
        : item.kind === "pipeline" && item.shown
          ? { kind: "pipeline", row: { pipeline: item.shown.pipeline, task: item.card.title } }
          : null;
      /* A row's own Dismiss would clear one subject; the card's clears what
         the card counts, so it stands in for it. */
      return [...dismissRow(item), ...(target && props.rowActions ? props.rowActions(target) : [])
        .filter((action) => action.key !== "dismiss")
        .map((action) => ({ key: action.key, name: action.name, hint: action.hint, icon: action.icon, tone: action.tone, run: action.run }))];
    }
    /* Every pipeline finished: the move it is waiting for is Done (§3.4). */
    const order = item.finished ? (["done", ...KANBAN_STATUSES.filter((status) => status !== "done")] as TaskStatus[]) : [...KANBAN_STATUSES];
    const rows: SheetRow[] = order.filter((status) => status !== item.card.status).map((status) => {
      const Icon = STATUS_ICON[status];
      return {
        key: `move-${status}`,
        name: t("mobile2.kanban.moveTo", { column: t(STATUS_LABEL[status]) }),
        hint: t(`kanban.statusHint.${status}`),
        icon: <Icon className="h-4 w-4" aria-hidden />,
        tone: "accent",
        run: () => moveToColumn(item, status),
        cell: t(STATUS_LABEL[status]),
      };
    });
    if (!item.card.holdsSeat) {
      rows.push({
        key: "hide",
        name: t("kanban.hideFromBoard"),
        hint: item.card.working ? t("kanban.hideWhyWorking", { count: item.card.working }) : t("kanban.hideWhy"),
        icon: <EyeOff className="h-4 w-4" aria-hidden />,
        tone: "neutral",
        run: () => hide(item),
      });
    }
    rows.push(...dismissRow(item));
    const first = item.firstAgent;
    if (first) {
      rows.push({
        key: "open-agent",
        name: t("mobile2.kanban.openFirstAgent"),
        hint: first.title || t("kanban.untitledConversation"),
        icon: <ArrowRight className="h-4 w-4" aria-hidden />,
        tone: "neutral",
        run: () => props.onOpenConversation(first),
      });
    }
    return rows;
  };
  /* The sheet goes with its card: a card that left the board (moved away by
     another device, hidden) takes the sheet down rather than acting on it, and
     so does an entry that came back without its card (a reload, #2105). */
  useSheetSelection("card", sheetItem !== null);
  const openSheet = (item: PhoneCard) => {
    if (!sheetRows(item).length) return;
    setSheetFor(item.key);
    nav.openSheet("card");
  };

  /* A stage's agent from its pill on the card: the conversation the board already holds, or its link when this board does not carry it. */
  const openStage = (pipeline: Pipeline, stage: PipelineStage): void => {
    const target = attemptConversation(pipeline, stage.id, latestAttempt(pipeline, stage.id));
    if (!target) return;
    const file = stageConversationFile(t, [pipeline], props.files, target);
    if (file) props.onOpenConversation(file);
    else if (!isCloudConversationPath(target.agentPath)) window.location.hash = formatConversationHash({ conversationId: target.conversationId ?? undefined, path: target.agentPath ?? "" });
  };

  const open = (item: PhoneCard): (() => void) | null => {
    if (!item.card.task && item.card.creations?.length) return () => setCreationOpen(item.card.creations![0]!.id);
    if (item.kind === "task") {
      const task = item.card.task;
      return task ? () => props.onOpenTask(tasksById.current.get(task.id) ?? task) : null;
    }
    if (item.kind === "pipeline" && item.shown) {
      const pipeline = item.shown.pipeline;
      return () => props.onOpenPipeline(pipeline);
    }
    const file = item.firstAgent;
    return file ? () => props.onOpenConversation(file) : null;
  };
  /* «Answer» goes where the answer is given: the form, the asking
     conversation, or the task screen with the lane's sheet open. */
  const answerCard = (item: PhoneCard, state: CardState) => {
    const subject = state.subject;
    const task = item.card.task;
    if (subject.kind === "form") openPrototypeReview(formAnswerTarget(subject, item.card.project));
    else if (subject.kind === "conversation") props.onOpenConversation(subject.need.file);
    else if (subject.kind === "lane" && task) {
      requestTaskLane(task.id, subject.lane.pipeline.id);
      props.onOpenTask(tasksById.current.get(task.id) ?? task);
    }
  };
  const projectLabel = props.projectLabel;
  const cardOf = (row: PhoneRow) => drawCard(row.resolve());
  const drawCard = (item: PhoneCard) => (
    <CardView
      key={item.key}
      item={item}
      now={now}
      project={projectLabel?.(item.card.project) ?? null}
      remoteAgents={item.card.task ? remoteAgents.filter((row) => row.task === item.card.task!.id) : []}
      remote={item.card.task ? remoteCards.get(item.card.task.id) ?? null : null}
      onOpen={open(item)}
      onOpenStage={openStage}
      onLongPress={() => openSheet(item)}
      lift={item.kind === "task" && item.card.task ? { status: item.card.status, onDrop: (to) => moveToColumn(item, to) } : null}
      onDismiss={item.reasons.length ? () => sendCardDismissal(item, false) : null}
      onUndo={item.cleared ? () => sendCardDismissal(item, true) : null}
      onAnswer={item.kind === "task" ? (state) => answerCard(item, state) : null}
      holdEditing={holdEditingKey === (item.card.task?.id ?? item.key)}
      onSaveHold={(hold) => saveHold(item, hold)}
      onCancelHold={() => setHoldEditingKey(null)}
    />
  );

  return (
    <div ref={boardRoot} data-phone-kanban="" data-phone-kanban-active={timelineShown ? "timeline" : active} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {props.projectLabel ? null : <SeatActionWires rootRef={boardRoot} phone seatRefs={props.seatRefs ?? null} tasks={storedTasks} pipelines={props.pipelines} files={props.files} />}
      {props.seat ? <div className="shrink-0 pb-1 pt-1.5">{props.seat}</div> : null}
      <div
        role="tablist"
        aria-label={t("mobile2.kanban.columns")}
        data-phone-kanban-tabs=""
        data-walk-anchor="board"
        className={`grid shrink-0 ${props.projectLabel ? "grid-cols-4" : "grid-cols-5"} gap-1 border-b border-border px-1.5 pt-1`}
        onKeyDown={onTabKey}
      >
        {KANBAN_STATUSES.map((status) => {
          const column = phone.columns[status];
          const selected = !timelineShown && status === active;
          return (
            <button
              key={status}
              id={`${ids}-tab-${status}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${ids}-panel-${status}`}
              aria-label={onFirstScreen ? t(STATUS_LABEL[status]) : tabName(t, column)}
              tabIndex={selected ? 0 : -1}
              data-phone-kanban-tab={status}
              className={`relative flex min-h-11 min-w-0 flex-col items-center justify-center gap-1 rounded-t-[10px] px-1 pb-2 pt-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40 ${selected ? "bg-card" : "active:bg-sunken"}`}
              onClick={() => choose(status)}
            >
              <span data-phone-tab-label="" className={`whitespace-nowrap text-ui font-semibold leading-none ${selected ? "text-primary" : "text-secondary"}`}>
                {t(STATUS_LABEL[status])}
              </span>
              {onFirstScreen ? <span aria-hidden className="invisible text-label leading-none">0</span> : <TabMeta column={column} />}
              {selected ? <span aria-hidden className="absolute inset-x-[20%] bottom-0 h-0.5 rounded-full bg-accent" /> : null}
            </button>
          );
        })}
        {props.projectLabel ? null : <button type="button" role="tab" id={`${ids}-tab-timeline`} aria-controls={`${ids}-panel-timeline`} aria-selected={timelineShown} tabIndex={timelineShown ? 0 : -1}
          data-phone-kanban-tab="timeline" className={`relative flex min-h-11 min-w-0 items-center justify-center rounded-t-[10px] px-1 pb-2 pt-1.5 text-ui font-semibold text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40 ${timelineShown ? "bg-card text-primary" : "active:bg-sunken"}`}
          onClick={() => timeline.update({ view: "timeline" })}><span data-phone-tab-label="">{t("timeline.title")}</span>{timelineShown ? <span aria-hidden className="absolute inset-x-[20%] bottom-0 h-0.5 rounded-full bg-accent" /> : null}</button>}
      </div>
      {timelineShown ? <div id={`${ids}-panel-timeline`} role="tabpanel" aria-labelledby={`${ids}-tab-timeline`} className="flex min-h-0 flex-1 flex-col">
        <BoardTimeline project={project} cards={timelineCards} members={timelineMembers}
          pipelines={props.pipelines} nowMs={now * 1000} preference={timeline.preference} onPreference={timeline.update} phone
          onOpenConversation={target => {
            const file = stageConversationFile(t, props.pipelines, props.files, target);
            if (file) props.onOpenConversation(file);
            else if (!isCloudConversationPath(target.agentPath)) window.location.hash = formatConversationHash({ conversationId: target.conversationId ?? undefined, path: target.agentPath ?? "" });
          }} />
      </div> : null}
      <div
        ref={pager}
        data-phone-kanban-pager=""
        className={`${timelineShown ? "hidden" : "flex"} min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`}
        inert={timelineShown}
        onScroll={onPagerScroll}
      >
        {KANBAN_STATUSES.map((status) => {
          const column = phone.columns[status];
          return (
            <section
              key={status}
              ref={pageRefs.get(status)}
              id={`${ids}-panel-${status}`}
              role="tabpanel"
              aria-labelledby={`${ids}-tab-${status}`}
              data-phone-kanban-column={status}
              className="h-full w-full min-w-full shrink-0 snap-start snap-always overflow-y-auto overflow-x-hidden overscroll-y-contain"
              onScroll={(event) => columnFill.scrolled(status, event.currentTarget.scrollTop)}
            >
              <PhoneColumnCards key={project} status={status} fill={columnFill} onFilled={columnFilled}>{(fill) => {
                const whole = fill === "whole";
                if (onFirstScreen && columnEmpty(column)) return null;
                return columnEmpty(column) && !(status === "inbox" && remoteAgents.some((row) => !row.task)) ? (
                  <EmptyColumn project={project} column={column} columns={phone.columns} copy={props.emptyCopy} onJump={choose} onNewTask={props.onNewTask} onTellOrchestrator={props.onTellOrchestrator} />
                ) : fill === "waiting" ? (
                  <div data-phone-kanban-waiting={status} aria-busy="true" className="flex flex-col gap-2 px-3 pb-3 pt-2">
                    {Array.from({ length: Math.min(6, column.count + column.unlinked.length) }, (_, index) => <PhoneCardSkeleton key={index} index={index} />)}
                  </div>
                ) : (
                  <div className="flex flex-col gap-2 px-3 pb-3 pt-2">
                    {(whole ? column.pinned : column.pinned.slice(0, firstCards)).map(cardOf)}
                    {(whole ? column.cards : column.cards.slice(0, Math.max(0, firstCards - column.pinned.length))).map(cardOf)}
                    {whole && column.more > 0 ? (
                      <button
                        type="button"
                        data-phone-kanban-more={column.more}
                        className={`${CARD} ${QUIET} min-h-11 items-center justify-center text-ui font-semibold text-secondary`}
                        onClick={() => writePlace(project, { doneShown: doneShown + Math.min(20, column.more) })}
                      >
                        {t("mobile2.kanban.showMore", { count: Math.min(20, column.more) })}
                      </button>
                    ) : null}
                    {column.unlinked.length && (whole || column.pinned.length + column.cards.length < firstCards) ? (
                      <>
                        <div data-phone-kanban-unlinked={column.unlinked.length} className="flex min-h-[34px] items-center px-1 pt-1.5 text-label font-semibold text-secondary">
                          {t("kanban.notOnTask", { count: column.unlinked.length })}
                        </div>
                        {(whole ? column.unlinked : column.unlinked.slice(0, firstCards - column.pinned.length - column.cards.length)).map(cardOf)}
                      </>
                    ) : null}
                    {whole && status === "inbox" && remoteAgents.some((row) => !row.task) ? <div className="rounded-xl bg-card px-3"><RemoteAgents rows={remoteAgents.filter((row) => !row.task)} nowMs={modelNow * 1000} /></div> : null}
                  </div>
                );
              }}</PhoneColumnCards>
            </section>
          );
        })}
      </div>
      <ColumnDock />
      {openedCreation ? <MobileSheet name="card" title={openedCreation.receipt?.title ?? t("pipelineCreation.restoring")} onClose={() => setCreationOpen(null)}>
        <div className="p-3"><PipelineCreationBlock creation={openedCreation} /></div>
      </MobileSheet> : null}
      {sheetItem ? (
        <CardSheet
          title={t("kanban.cardActions", { title: shortTitle(t, sheetItem) })}
          rows={sheetRows(sheetItem)}
          onClose={() => nav.closeSheet()}
        />
      ) : null}
      {navState.sheet === "hidden" ? (
        <HiddenSheet
          rows={hiddenRows}
          older={older}
          nowMs={now * 1000}
          projectLabel={projectLabel}
          onShowGroup={showGroup}
          onOpenTask={props.onOpenTask}
          onShowTask={showTask}
          onOpenOlder={openOlder}
          onClose={() => nav.closeSheet()}
        />
      ) : null}
    </div>
  );
}
