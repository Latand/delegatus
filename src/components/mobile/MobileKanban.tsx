"use client";
import { stageConversationFile } from "@/components/pipelines/cloudConversation";
import { isCloudConversationPath } from "@/lib/pipelines/cloudStage";
import { taskBoardStatus } from "@/lib/tasks/boardStatus";
import { notePhoneBoard } from "@/lib/client/phoneOpen";

import { ArrowRight, ScrollText, MessageSquare, Plus, X } from "lucide-react";
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import { sendDismissal } from "@/components/attention/dismissalOverlay";
import { ChevronRight } from "@/components/icons";
import { BoardTimeline } from "@/components/kanban/BoardTimeline";
import { useBoardTimeline } from "@/components/kanban/boardTimelineStore";
import { subjectOf } from "@/components/kanban/cardDismissal";
import { cardFace } from "@/components/kanban/cardFace";
import { cardMenuGroups, type CardMenuPorts, type MenuGroup } from "@/components/kanban/cardMenu";
import { cardState, formAnswerTarget } from "@/components/kanban/cardState";
import { ShareBar } from "@/components/kanban/ColumnHeader";
import { TracksBoard } from "@/components/kanban/TracksBoard";
import { GroupMenu, menuKeys, MenuRows } from "@/components/kanban/GroupMenu";
import { dismissUnstartedLaunch, dismissUnstartedLaunches } from "@/components/kanban/kanbanAssignments";
import { statusLabel } from "@/components/kanban/KanbanCard";
import { cssEscape } from "@/components/kanban/kanbanFocus";
import { KANBAN_STATUSES, type KanbanCard as KanbanCardModel } from "@/components/kanban/kanbanModel";
import { browserPipelinePorts } from "@/components/kanban/pipelinePorts";
import { pipelineTitle } from "@/components/kanban/PipelineSection";
import { RemoteAgents, type RemoteAgentView } from "@/components/kanban/RemoteAgents";
import { remoteCardsFor, useRemoteFeed } from "@/components/kanban/remoteFeed";
import { SeatActionWires } from "@/components/kanban/SeatActionWires";
import { useStableCallback } from "@/components/kanban/useStableCallback";
import { useTaskMutations, type StatusMoveOptions, type StatusMoveOutcome, type TaskMutationPorts } from "@/components/kanban/useTaskMutations";
import { addTaskChip } from "@/components/orchestrator/taskChips";
import { blockAgeSeconds } from "@/components/pipelines/pipelineBlockModel";
import { attemptConversation, stageConfigurable } from "@/components/pipelines/pipelineModel";
import { suggestTaskIcon } from "@/lib/tasks/taskIconSuggest";
import { TaskIconPicker } from "@/components/tasks/TaskIconPicker";
import { humanizeDuration } from "@/components/turnDuration";
import { WorkLinksPanel } from "@/components/workLinks/WorkLinkChips";
import { useWorkLinks, type WorkLinkTarget } from "@/components/workLinks/workLinksContext";
import { openOlderTaskRecord, readBoardTasks, useMaterializedCreationIds } from "@/hooks/useFiles";
import { openPrototypeReview } from "@/hooks/usePrototypeReview";
import { formatConversationHash } from "@/lib/accounts/identity";
import { resolvedTimelineMembers } from "@/lib/board/taskTimelineMembers";
import { useLocale, type MessageKey, type TFunction } from "@/lib/i18n";
import { latestAttempt } from "@/lib/pipelines/stageChip";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import { seatKey } from "@/lib/seatWords";
import { taskChipTitle } from "@/lib/selection/selectedContext";
import type { BoardTask, TaskHold, TaskPriority, TaskColor, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { showReceipt } from "./MobileReceipt";
import type { MobileRowActionTarget } from "./MobileRowActions";
import { MobileSheet } from "./MobileSheet";
import type { MobileRowAction } from "./MobileSwipeRow";
import { useMobileNav, useMobileNavStore, useSheetSelection } from "./mobileNav";
import { pendingPipelineActs, usePhonePipelineActs } from "./MobilePipelineScreen";
import { PhoneCard, type PhoneCardPorts } from "./PhoneCard";
import { ColumnDock, STATUS_ICON } from "./phoneCardPress";
import { buildPhoneKanban, columnEmpty, nearestWithWork, type PhoneItem, type PhoneRow, type PhoneColumn } from "./phoneKanbanModel";
import { readPlace, usePhoneKanbanColumn, usePhoneKanbanDoneShown, usePhoneKanbanOpen, writePlace } from "./phoneKanbanPlace";
import { requestPipelineStage } from "./pipelineStageRequest";
import { requestTaskScreen, type TaskScreenRequest } from "./taskScreenRequest";
import { firstScreenCards, PhoneColumnCards, usePhoneColumnFill } from "./phoneColumnFill";
import { PhoneCardSkeleton } from "../skeletons";
import { cardOfTask, usePhoneBoardModel, type PhoneBoardInput, type TaskMutations } from "./usePhoneBoard";
import { standOlderTask } from "./phoneOpenedOlder";
import { finishedPastRetention } from "@/lib/tasks/boardVisibility";
import { OVERVIEW } from "@/components/projectModel";
import { useOlderFinished, useOlderFinishedPages, useWhenVisible, type OlderFinished } from "@/components/kanban/olderFinished";

/*
 * The phone's board (docs/design/board-rewrite/README.md, "The phone";
 * docs/design/phone-kanban.md §3.1-§3.3, §3.7-§3.9). The desktop's four
 * columns, one at a time: a tab names its column, counts it and carries the
 * column's state bar; the fifth tab is the timeline. Under them a horizontal
 * scroll-snap pager holds one column per page, each page scrolling on its own.
 * The tabs follow the pager and the pager follows the tabs; the column, every
 * page's offset and the opened cards are kept per project for the session
 * (`phoneKanbanPlace`), so ‹ from a conversation lands where the operator left.
 *
 * The cards are the desktop's cards (`useBands` → `buildKanbanModel`, with the
 * seat taken out), ordered by `phoneKanbanModel`: what needs the operator
 * first, in the attention queue's order, then the desktop's order; Done
 * windowed; Inbox ending with Not on a task. `PhoneCard` draws one. A tap
 * opens it in place; its ⋯ or a held finger opens the desktop's card menu
 * (`cardMenuGroups`) as a sheet. Moves ride the desktop's optimistic,
 * revision-guarded mutations and answer with a receipt that carries Undo.
 * Nothing on the board swipes sideways: the pager owns that gesture (§3.8).
 */

const STATUS_LABEL: Record<TaskStatus, MessageKey> = {
  inbox: "kanban.status.inbox",
  assigned: "kanban.status.assigned",
  blocked: "kanban.status.blocked",
  done: "kanban.status.done",
};
export interface MobileKanbanProps extends PhoneBoardInput {
  tracks?: boolean;
  timelineRef?: React.Ref<() => void>;
  projectName?: string;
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

function shortTitle(t: TFunction, item: PhoneItem): string {
  const title = cardTitle(t, item);
  return title.length > 48 ? `${title.slice(0, 46).trimEnd()}…` : title;
}

/** An age in the hidden list, with a unit ("4m", "1h 5m"); a day or more reads in days. */
function cardAge(t: TFunction, seconds: number): string {
  const total = Math.max(0, seconds);
  if (total >= 86_400) return t("mobile2.kanban.ageDays", { count: Math.floor(total / 86_400) });
  return humanizeDuration(blockAgeSeconds(total));
}

/* ── Tabs and columns ───────────────────────────────────────────────────── */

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
      <span className="max-w-[300px] text-balance text-body text-secondary">{said?.body ?? t(`kanban.empty.${column.status}.body`)}</span>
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
          <span aria-hidden className="shrink-0 opacity-60">·</span>
          <span className="shrink-0">{t("mobile2.kanban.tasks", { count: target.count })}</span>
          {target.working ? <><span aria-hidden className="shrink-0 opacity-60">·</span><span className="shrink-0 font-semibold text-success">{t("mobile2.kanban.working", { count: target.working })}</span></> : null}
          <ChevronRight aria-hidden className="ml-0.5 h-4 w-4 shrink-0 text-muted" />
        </button>
      ) : null}
    </div>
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

const NO_AGENTS: readonly RemoteAgentView[] = [];
const noDone = () => undefined;

/** A card's whole title, as its sheet carries it. */
const cardTitle = (t: TFunction, item: PhoneItem): string =>
  item.kind === "pipeline" && item.card.pipelines[0] ? pipelineTitle(t, item.card.pipelines[0].pipeline) : item.card.task?.name ?? (item.card.titlePending ? t("kanban.untitled") : item.card.title);

/* ── The board ──────────────────────────────────────────────────────────── */

export function MobileKanban(props: MobileKanbanProps) {
  const { t, locale } = useLocale();
  const { project, allTasks: storedTasks, now } = props;
  const overview = Boolean(props.projectLabel);
  const timeline = useBoardTimeline(project);
  useImperativeHandle(props.timelineRef, () => () => timeline.update({ view: "timeline" }), [timeline]);
  const timelineShown = !props.projectLabel && timeline.preference.view === "timeline";
  const nav = useMobileNavStore();
  const navState = useMobileNav();
  const ids = useId().replace(/:/g, "");
  /* A board that spans several projects (#2098) reads every linked project's lanes. */
  const remoteFeed = useRemoteFeed(props.projectLabel ? null : project);
  const remoteAgents = useMemo(() => (remoteFeed && !overview ? remoteFeed.agents.filter((row) => row.p === project) : NO_AGENTS), [remoteFeed, overview, project]);
  const remoteCards = useMemo(() => remoteCardsFor(storedTasks, remoteFeed), [storedTasks, remoteFeed]);

  /* The desktop's mutations: a move or a hide shows at once, is written with
     the task's revision as its guard, and a refusal puts the card back. The
     dashboard hands in the set the task screen shares, so a move made there
     is still drawn here after ‹. */
  const own = useTaskMutations(storedTasks, props.mutationPorts);
  const { controller, statuses, edits } = props.mutations ?? own;
  const { model, modelNow, projection } = usePhoneBoardModel(props, { statuses, edits });
  /* The model's clock moves in 15 s steps, and the cards read the same one. */
  const nowMs = modelNow * 1000;
  /* Inbox draws the rows no task owns too, so its bar has their share. */
  const inboxCards = useMemo(() => [...model.columns.inbox.shown, ...model.unlinkedShown], [model]);
  /* Worked out only while the Timeline is open: the columns read none of it. */
  const timelineCards = useMemo(() => timelineShown ? KANBAN_STATUSES.flatMap(status => model.columns[status].shown).filter(card => card.task) : [], [model, timelineShown]);
  const timelineTasks = useMemo(() => timelineCards.map(card => card.task!), [timelineCards]);
  const timelineMembers = useMemo(() => !timelineShown ? [] : [...KANBAN_STATUSES.flatMap(status => model.columns[status].shown)
    .flatMap(card => card.task ? card.members.filter(member => member.working).map(member => ({ taskId: card.task!.id, file: member.file })) : []),
  ...resolvedTimelineMembers(projection, timelineTasks)], [model, projection, timelineTasks, timelineShown]);
  const doneShown = usePhoneKanbanDoneShown(project);
  const phone = useMemo(
    () => buildPhoneKanban({ model, attention: props.attention, doneShown, closing: props.closing }),
    [model, props.attention, doneShown, props.closing],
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
  const [holdEditingKey, setHoldEditingKey] = useState<string | null>(null);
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
  const openedIds = usePhoneKanbanOpen(project);
  const shownKey = useMemo(() => {
    const columns = props.tracks && !timelineShown ? Object.values(phone.columns) : [phone.columns[active]];
    const items = columns.flatMap(column => [...column.pinned, ...column.cards, ...column.unlinked]);
    const opened = props.tracks && items.find(item => item.key === openedIds.at(-1));
    return (opened ? [opened] : items)
      .flatMap((item) => item.card.members.map((member) => member.file.path))
      .join("\n");
  }, [phone, active, props.tracks, timelineShown, openedIds]);
  const onShown = props.onShown;
  useEffect(() => {
    onShown?.(shownKey ? shownKey.split("\n") : []);
  }, [shownKey, onShown]);

  /* ── Moves, hides and the card sheet ─────────────────────────────────── */
  const move = useCallback((item: PhoneItem, to: TaskStatus, receipt = true, options: StatusMoveOptions = {}) => {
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
  const saveHold = useCallback((item: PhoneItem, hold: Partial<TaskHold> | null) => {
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
  const moveToColumn = useCallback((item: PhoneItem, to: TaskStatus) => {
    if (to === "blocked") { setHoldEditingKey(item.key); return; }
    move(item, to);
  }, [move]);
  const hide = useCallback((item: PhoneItem) => {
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
  const sendCardDismissal = useCallback((item: PhoneItem, undo: boolean) => {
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
  const itemsByKey = useMemo(() => {
    const map = new Map<string, PhoneRow>();
    for (const status of KANBAN_STATUSES) {
      const column = phone.columns[status];
      for (const item of [...column.pinned, ...column.cards, ...column.unlinked]) map.set(item.key, item);
    }
    return map;
  }, [phone]);
  const acts = usePhonePipelineActs({ ports: browserPipelinePorts, acts: pendingPipelineActs });
  const workLinks = useWorkLinks();
  const [sheetFace, setSheetFace] = useState<"menu" | "icon">("menu");
  const [linksFor, setLinksFor] = useState<WorkLinkTarget | null>(null);
  const edit = useStableCallback((item: PhoneItem, change: { field: "color"; value: TaskColor | null } | { field: "priority"; value: TaskPriority } | { field: "icon"; value: string | null }, failed: MessageKey) => {
    const raw = item.card.task ? tasksById.current.get(item.card.task.id) : undefined;
    if (!raw) return;
    void controller.edit(raw, change).then((outcome) => {
      if (outcome.kind === "failed") showReceipt(t(failed, { title: shortTitle(t, item), error: outcome.error }), null, { error: true });
    });
  });
  const openTask = useStableCallback((card: KanbanCardModel, request: TaskScreenRequest | null = null) => {
    if (!card.task) return;
    if (request) requestTaskScreen(card.task.id, request);
    props.onOpenTask(tasksById.current.get(card.task.id) ?? card.task);
  });
  /* ── What a card's parts do ──────────────────────────────────────────── */
  const pageOf = (status: TaskStatus) => pages.current.get(status) ?? boardRoot.current?.querySelector<HTMLElement>("[data-tracks] [data-board]") ?? null;
  const cardElement = (id: string) => boardRoot.current?.querySelector<HTMLElement>(`[data-phone-card="${cssEscape(id)}"]`) ?? null;
  const setOpened = (id: string, open: boolean) => {
    const kept = readPlace(project).open.filter((entry) => entry !== id);
    writePlace(project, { open: open ? [...kept, id] : kept });
  };
  const openRecorded = (target: { path: string | null; conversationId: string | null }) => {
    const file = stageConversationFile(t, props.pipelines, props.files, { conversationId: target.conversationId, agentPath: target.path });
    if (file) props.onOpenConversation(file);
    else if (!isCloudConversationPath(target.path) && (target.conversationId || target.path)) window.location.hash = formatConversationHash({ conversationId: target.conversationId ?? undefined, path: target.path ?? "" });
  };
  const onToggle = useStableCallback((id: string) => {
    if (onFirstScreen) {
      const row = itemsByKey.get(id);
      if (row?.card.task) openTask(row.card);
      return;
    }
    const open = !readPlace(project).open.includes(id);
    setOpened(id, open);
    const item = itemsByKey.get(id)?.resolve();
    if (open || !item) return;
    /* Folding a card read to its end leaves its title on screen. */
    requestAnimationFrame(() => {
      const element = cardElement(id);
      const page = pageOf(item.card.status);
      if (element && page && element.getBoundingClientRect().top < page.getBoundingClientRect().top) element.scrollIntoView({ block: "start", behavior: "auto" });
    });
  });
  const onFollow = useStableCallback((id: string) => {
    const item = itemsByKey.get(id)?.resolve();
    if (item?.kind === "pipeline" && item.card.pipelines[0]) props.onOpenPipeline(item.card.pipelines[0].pipeline);
    else if (item?.firstAgent) props.onOpenConversation(item.firstAgent);
  });
  const onSheet = useStableCallback((id: string) => {
    setSheetFace("menu");
    setSheetFor(id);
    nav.openSheet("card");
  });
  const onMove = useStableCallback((id: string, to: TaskStatus) => { const item = itemsByKey.get(id)?.resolve(); if (item) moveToColumn(item, to); });
  /* «Answer» goes where the answer is given: the form, the asking
     conversation, the card itself for a stage's question, else the task's
     screen with the lane's sheet open. */
  const onAnswer = useStableCallback<Parameters<PhoneCardPorts["onAnswer"]>, void>((card, state) => {
    const { subject } = state;
    if (subject.kind === "form") openPrototypeReview(formAnswerTarget(subject, card.project));
    else if (subject.kind === "conversation") props.onOpenConversation(subject.need.file);
    else if (subject.kind === "lane" && subject.lane.answer === "question") {
      setOpened(card.id, true);
      requestAnimationFrame(() => {
        const field = cardElement(card.id)?.querySelector<HTMLElement>("[data-lane-question-field]");
        field?.scrollIntoView({ block: "center", behavior: "auto" });
        field?.focus({ preventScroll: true });
      });
    } else if (subject.kind === "lane") openTask(card, { lane: subject.lane.pipeline.id });
  });
  /* «Ask»: the task becomes a chip in the orchestrator's composer, and the operator goes there to say what about it. */
  const onAsk = useStableCallback((card: KanbanCardModel) => {
    if (!card.task) return;
    const title = card.titlePending ? t("kanban.untitled") : card.title;
    if (addTaskChip(card.project, { id: card.task.id, title: taskChipTitle(title), color: card.color, icon: card.icon })) props.onTellOrchestrator?.();
    else showReceipt(t("taskChip.full"), null, { error: true });
  });
  const onSaveHold = useStableCallback((id: string, hold: Partial<TaskHold> | null) => { const item = itemsByKey.get(id)?.resolve(); if (item) saveHold(item, hold); });
  const onCancelHold = useStableCallback(() => setHoldEditingKey(null));
  const onOpenMember = useStableCallback((file: FileEntry) => props.onOpenConversation(file));
  /* A stage with no conversation yet is configured on its pipeline's screen. */
  const onOpenStage = useStableCallback((pipeline: Pipeline, stage: PipelineStage) => {
    const target = attemptConversation(pipeline, stage.id, latestAttempt(pipeline, stage.id));
    if (target) { openRecorded({ path: target.agentPath ?? null, conversationId: target.conversationId ?? null }); return; }
    if (stageConfigurable(pipeline, stage.id)) requestPipelineStage(pipeline.id, stage.id);
    props.onOpenPipeline(pipeline);
  });
  const onFocusCard = useStableCallback((id: string) => {
    const item = itemsByKey.get(id)?.resolve();
    if (!item) return;
    choose(item.card.status);
    requestAnimationFrame(() => {
      const page = pageOf(item.card.status);
      const element = cardElement(id);
      if (page && element) page.scrollTop += element.getBoundingClientRect().top - page.getBoundingClientRect().top - 10;
      element?.querySelector<HTMLElement>(".track-hit, [data-phone-card-title]")?.focus({ preventScroll: true });
    });
  });
  const onOpenConversations = useStableCallback(() => nav.openSheet("switch"));
  const onStartEdit = useStableCallback<Parameters<PhoneCardPorts["onStartEdit"]>, void>((card, field) => openTask(card, { edit: field }));
  const onHide = useStableCallback((card: KanbanCardModel) => { const item = itemsByKey.get(card.id)?.resolve(); if (item) hide(item); });
  const onOpenAttempt = useStableCallback(openRecorded);
  const onDismissLaunch = useStableCallback<Parameters<NonNullable<PhoneCardPorts["onDismissLaunch"]>>, void>((card, launches) => {
    if (!card.task || !launches.length) return;
    void (launches.length === 1 ? dismissUnstartedLaunch(card.task.id, launches[0]!) : dismissUnstartedLaunches(card.task.id, launches)).then((result) => {
      if (!result.ok) showReceipt(t("kanban.dismissLaunchFailed", { error: result.error }), null, { error: true });
    });
  });
  const onPipelineMenu = useStableCallback((id: string, pipeline: Pipeline) => { const item = itemsByKey.get(id)?.resolve(); if (item) openTask(item.card, { lane: pipeline.id }); });
  const onWorkLinks = useStableCallback((target: WorkLinkTarget) => { setLinksFor(target); nav.openSheet("links"); });
  /* ── The card's menu, as a sheet ─────────────────────────────────────── */
  /* A row's own actions, for a conversation no task owns. A card's flag clears
     everything the card counts, so it stands in for the row's Dismiss. */
  const rowActionsOf = (item: PhoneItem) => item.kind === "conversation" && item.firstAgent && props.rowActions
    ? props.rowActions({ kind: "conversation", row: { path: item.firstAgent.path, title: item.card.title } }).filter((action) => action.key !== "dismiss")
    : [];
  const [trackAnchor, anchorMenu] = useState<HTMLElement | null>(null);
  const unfoldTrack = useStableCallback((card: KanbanCardModel) => {
    if (!card.task) { onFollow(card.id); return; }
    writePlace(project, { open: [card.id] });
  });
  const trackMenu = useStableCallback((card: KanbanCardModel, anchor: HTMLElement) => {
    anchorMenu(anchor);
    onSheet(card.id);
  });
  const tracks = props.tracks && !overview && !timelineShown && !holdEditingKey && boardCards > 0;
  const menuGroups = (item: PhoneItem): MenuGroup[] => {
    const { card } = item;
    const lead = cardFace({ t, locale, nowMs }, card, cardState(card, modelNow)).lane?.summary.pipeline ?? null;
    /* Every choice takes the sheet down first; the icon picker takes the sheet's place. */
    const then = <A extends unknown[]>(run: (...args: A) => void) => (...args: A) => { nav.closeSheet(); run(...args); };
    const ports: CardMenuPorts = {
      act: then(acts.act),
      openStages: then(props.onOpenPipeline),
      rename: then(() => openTask(card, { edit: "title" })),
      describe: then(() => openTask(card, { edit: "description" })),
      colour: then((color) => edit(item, { field: "color", value: color }, "kanban.colorFailed")),
      icon: () => setSheetFace("icon"),
      move: then((status) => onMove(item.key, status)),
      hold: then(() => setHoldEditingKey(item.key)),
      priority: then((priority) => edit(item, { field: "priority", value: priority }, "kanban.priorityFailed")),
      flag: then((on) => sendCardDismissal(item, on)),
      hide: then(() => onHide(card)),
    };
    const groups = cardMenuGroups({ t, card, lead, unfolded: !!trackAnchor?.closest("[data-opened]"), busy: (pipeline) => acts.acting(pipeline), ports });
    if (card.task && !tracks) groups.splice(-1, 0, { id: "whole", rows: [
      { id: "openTask", icon: ArrowRight, label: t("boardMenu.openTask"), keepFocus: true, onSelect: then(() => openTask(card)) },
      { id: "details", icon: ScrollText, label: t("kanban.details"), keepFocus: true, onSelect: then(() => openTask(card, { edit: "details" })) },
    ] });
    const own = rowActionsOf(item);
    if (own.length) groups.push({ id: "row", rows: own.map((action) => ({ id: action.key, icon: X, label: action.name, ...(action.tone === "danger" ? { tone: "danger" as const } : {}), onSelect: then(action.run) })) });
    return groups;
  };
  const sheetItem = navState.sheet === "card" && sheetFor ? itemsByKey.get(sheetFor)?.resolve() ?? null : null;
  const sheetGroups = sheetItem ? menuGroups(sheetItem) : [];
  /* The sheet goes with its card: a card that left the board (moved away by
     another device, hidden) takes the sheet down rather than acting on it, and
     so does an entry that came back without its card (a reload, #2105). */
  useSheetSelection("card", sheetItem !== null);
  useSheetSelection("links", linksFor !== null);

  /* One object for the board's life, so a poll re-renders only the cards it changed. */
  const cardPorts = useMemo<PhoneCardPorts>(
    () => ({ onToggle, onFollow, onSheet, onMove, onAnswer, onAsk, onSaveHold, onCancelHold, onOpenMember, onOpenStage, onFocusCard, onOpenConversations, onStartEdit, onHide, onOpenAttempt, onDismissLaunch, onPipelineMenu, onWorkLinks, pipelinePorts: browserPipelinePorts }),
    [onToggle, onFollow, onSheet, onMove, onAnswer, onAsk, onSaveHold, onCancelHold, onOpenMember, onOpenStage, onFocusCard, onOpenConversations, onStartEdit, onHide, onOpenAttempt, onDismissLaunch, onPipelineMenu, onWorkLinks],
  );
  const { seatRefs, projectLabel } = props;
  const seatConversationIds = useMemo(() => [...(seatRefs?.conversationIds ?? []), ...(seatRefs?.previous?.conversationIds ?? [])], [seatRefs]);
  const remoteAgentsOf = useMemo(() => {
    const byTask = new Map<string, RemoteAgentView[]>();
    for (const row of remoteAgents) if (row.task) byTask.set(row.task, [...(byTask.get(row.task) ?? []), row]);
    return byTask;
  }, [remoteAgents]);
  const cardOf = (row: PhoneRow, grouped = false) => drawCard(row.resolve(), grouped);
  const drawCard = (item: PhoneItem, grouped: boolean) => (
    <PhoneCard
      key={item.key}
      card={item.card}
      kind={item.kind}
      open={openedIds.includes(item.key)}
      nowMs={nowMs}
      waits={item.waits}
      projectName={projectLabel?.(item.card.project) ?? null}
      asks={Boolean(props.onTellOrchestrator)}
      remote={item.card.task ? remoteCards.get(item.card.task.id) ?? null : null}
      remoteAgents={item.card.task ? remoteAgentsOf.get(item.card.task.id) ?? NO_AGENTS : NO_AGENTS}
      seatConversationIds={seatConversationIds}
      hasSheet={item.kind === "task" || item.kind === "pipeline" && item.card.pipelines.length > 0 || item.reasons.length > 0 || rowActionsOf(item).length > 0}
      holdEditing={holdEditingKey === item.key}
      grouped={grouped}
      ports={cardPorts}
    />
  );

  return (
    <div ref={boardRoot} data-phone-kanban="" data-mobile2-board={tracks ? "" : undefined} data-phone-kanban-active={timelineShown ? "timeline" : active} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {props.projectLabel ? null : <SeatActionWires rootRef={boardRoot} phone seatRefs={props.seatRefs ?? null} tasks={storedTasks} pipelines={props.pipelines} files={props.files} />}
      {tracks ? <TracksBoard key={project} model={model} now={nowMs} phone projectName={props.projectName}
        opened={openedIds.at(-1) ?? null} hidden={hiddenTotal} showHidden={() => nav.openSheet("hidden")}
        firstRows={onFirstScreen ? Math.max(firstCards, 48) : undefined}
        ports={{ files: props.files, open: unfoldTrack, close: () => writePlace(project, { open: [] }),
          whole: openTask, menu: trackMenu, conversation: onOpenAttempt, ask: onAsk,
          act: (_card, pipeline, act) => acts.act(pipeline, act), busy: pipeline => !!acts.acting(pipeline) }} /> : <>
      {props.seat ? <div className="shrink-0 pb-1 pt-1.5">{props.seat}</div> : null}
      <div role="tablist" aria-label={t("mobile2.kanban.columns")} data-phone-kanban-tabs="" data-walk-anchor="board" className="pk-tabs" onKeyDown={onTabKey}>
        {KANBAN_STATUSES.map((status) => {
          const column = phone.columns[status];
          const selected = !timelineShown && status === active;
          return (
            <button key={status} id={`${ids}-tab-${status}`} type="button" role="tab" aria-selected={selected} aria-controls={`${ids}-panel-${status}`} aria-label={onFirstScreen ? t(STATUS_LABEL[status]) : tabName(t, column)} tabIndex={selected ? 0 : -1}
              data-phone-kanban-tab={status} onClick={() => choose(status)}>
              <span><span data-phone-tab-label="">{t(STATUS_LABEL[status])}</span>{onFirstScreen || columnEmpty(column) ? null : <b data-phone-tab-count={column.count}>{column.count}</b>}</span>
              {onFirstScreen ? <span aria-hidden className="mt-[5px] h-[3px]" /> : columnEmpty(column) ? <span className="bc-empty-word" data-phone-tab-empty="">{t("boardCard.columnEmpty")}</span> : <ShareBar cards={status === "inbox" ? inboxCards : model.columns[status].shown} nowMs={nowMs} />}
            </button>
          );
        })}
        {overview ? null : (
          <button type="button" role="tab" id={`${ids}-tab-timeline`} aria-controls={`${ids}-panel-timeline`} aria-selected={timelineShown} tabIndex={timelineShown ? 0 : -1} data-phone-kanban-tab="timeline" onClick={() => timeline.update({ view: "timeline" })}>
            <span data-phone-tab-label="">{t("timeline.title")}</span>
          </button>
        )}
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
                    {(whole ? column.pinned : column.pinned.slice(0, firstCards)).map(row => cardOf(row))}
                    {(whole ? column.cards : column.cards.slice(0, Math.max(0, firstCards - column.pinned.length))).map(row => cardOf(row))}
                    {whole && column.more > 0 ? (
                      <button
                        type="button"
                        data-phone-kanban-more={column.more}
                        className="min-h-11 rounded-xl border border-border text-ui font-semibold text-secondary"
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
                        {(whole ? column.unlinked : column.unlinked.slice(0, firstCards - column.pinned.length - column.cards.length)).map(row => cardOf(row, true))}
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
      </>}
      {sheetItem && tracks && trackAnchor && sheetFace === "menu" ? (
        <GroupMenu anchor={trackAnchor} groups={sheetGroups} label={cardTitle(t, sheetItem)} kind="card"
          onClose={focus => { nav.closeSheet(); if (focus) trackAnchor.focus(); anchorMenu(null); }} />
      ) : sheetItem ? (
        <MobileSheet name="card" title={sheetFace === "icon" ? t("boardMenu.icon") : cardTitle(t, sheetItem)} titleWraps onClose={() => nav.closeSheet()}>
          {sheetFace === "icon" ? (
            <div className="px-3 pb-2" data-phone-card-icons=""><TaskIconPicker value={sheetItem.card.icon} suggestion={sheetItem.card.titlePending ? null : suggestTaskIcon(sheetItem.card.title)} columns={6} autoFocus={false} onPick={(icon) => { nav.closeSheet(); edit(sheetItem, { field: "icon", value: icon }, "kanban.iconFailed"); }} /></div>
          ) : (
            <div className="pc-menu" role="menu" aria-label={t("kanban.cardActions", { title: cardTitle(t, sheetItem) })} data-phone-card-menu="" onKeyDown={menuKeys}>
              <MenuRows groups={sheetGroups} onDone={noDone} onRefused={(why) => showReceipt(why)} />
            </div>
          )}
        </MobileSheet>
      ) : null}
      {navState.sheet === "links" && linksFor ? (
        <MobileSheet name="links" title={t("workLinks.listTitle")} onClose={() => nav.closeSheet()}>
          <div data-mobile2-links-sheet={linksFor.id} className="px-3 pb-3 [&_button]:min-h-11 [&_input]:min-h-11"><WorkLinksPanel target={linksFor} resolved={workLinks.of(linksFor)} /></div>
        </MobileSheet>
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
