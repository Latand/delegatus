import {
  ArrowRightLeft, BellOff, BellRing, Bot, CheckCheck, CircleX, EyeOff, GitMerge, Hourglass, Inbox, ListTree, MoveHorizontal, Palette, Pause, Pencil, Pin, Play, RotateCcw, Shapes, ShieldCheck, SkipForward, SquareX, Tag, Text, Timer, Workflow, ArrowDown, ArrowUp, Minus, Repeat2,
  type LucideIcon,
} from "lucide-react";

import type { TFunction } from "@/lib/i18n";
import { TASK_COLORS, TASK_PRIORITIES, type TaskColor, type TaskPriority, type TaskStatus } from "@/lib/tasks/types";
import { stageNames } from "@/components/pipelines/pipelineModel";
import { TASK_COLOR_HEX } from "@/components/tasks/taskColorHex";
import type { Pipeline } from "@/lib/pipelines/types";

import { laneState } from "./cardState";
import type { KanbanCard } from "./kanbanModel";
import { laneAnswerItems } from "./laneAnswerMenu";
import { pipelineTitle } from "./PipelineSection";
import { sameName } from "./taskWork";
import { pipelineActionOptions, pipelineEnded, type PipelineActionKind, type PipelineActionOption } from "./stagesModel";

/*
 * What a card's ⋯ and a column's ⋯ hold (docs/design/board-rewrite/README.md):
 * groups of short rows, the pipeline first, then the task, then what takes the
 * card away. A row says what it does and nothing more; why one cannot be
 * chosen is its tooltip. Pure: the desktop's floating menu and the phone's
 * sheet draw the same groups, and the host's ports carry the rows out.
 */

export interface MenuRow {
  id: string;
  icon?: LucideIcon;
  /** The dot before a colour. */
  swatch?: string | null;
  label: string;
  tone?: "danger";
  checked?: boolean;
  disabled?: boolean;
  /** Why it is refused, or what it acts on: the tooltip and the accessible description. */
  why?: string | null;
  /** The row moves focus itself: closing the menu hands none back. */
  keepFocus?: boolean;
  inside?: readonly MenuRow[];
  onSelect?: () => void;
}

export interface MenuGroup {
  id: string;
  rows: MenuRow[];
}

/** An action on a lane, as the pipeline route takes it. */
export interface LaneAct { quiet?: boolean; action: PipelineActionKind; stageId: string | null; stageName: string | null; expectedAttempt: number | null }

export interface CardMenuPorts {
  act(pipeline: Pipeline, act: LaneAct): void;
  openStages(pipeline: Pipeline): void;
  rename(): void;
  describe(): void;
  colour(color: TaskColor | null): void;
  icon(): void;
  move(status: TaskStatus): void;
  hold(): void;
  priority(priority: TaskPriority): void;
  /** Stop flagging what the card asks, or flag it again. */
  flag(on: boolean): void;
  hide(): void;
  /** Starts the task's first agent; absent where the board starts none. */
  addAgent?(): void;
}

export interface CardMenuInput {
  t: TFunction;
  card: KanbanCard;
  unfolded?: boolean;
  /** The lane the card's chain draws. */
  lead: Pipeline | null;
  /** An action on a lane the server has not answered yet. */
  busy: (pipeline: Pipeline) => PipelineActionKind | null;
  /** Rows the host builds itself, after the lane's: a pipeline drafted from the card's conversation. */
  extra?: readonly MenuRow[];
  ports: CardMenuPorts;
}

const STATUS_ICON: Record<TaskStatus, LucideIcon> = { inbox: Inbox, assigned: Workflow, blocked: Hourglass, done: CheckCheck };
const PRIORITY_ICON: Record<TaskPriority, LucideIcon> = { high: ArrowUp, normal: Minus, low: ArrowDown };
const ANSWER_ICON: Partial<Record<PipelineActionKind, LucideIcon>> = {
  "retry-stage": RotateCcw, "skip-stage": SkipForward, "continue-review": Repeat2, "accept-head": ShieldCheck, "retry-merge": GitMerge, dismiss: SquareX, close: CircleX,
};

/** The lane's rows: hold it, look at its stages, and answer the stage it stands on. */
function laneRows({ t, ports, ...input }: CardMenuInput, pipeline: Pipeline): MenuRow[] {
  const busy = input.busy(pipeline);
  const names = stageNames(t, pipeline);
  const nameOf = (stageId: string | null) => (stageId ? names.get(stageId) ?? stageId : null);
  const options = new Map(pipelineActionOptions(pipeline).map((option) => [option.action, option] as const));
  const refused = (option: PipelineActionOption) => (busy ? t("kanban.pipelineAct.busy", { action: t(`kanban.pipelineAct.pending.${busy}`) }) : option.refusal ? t(`kanban.pipelineAct.refusal.${option.refusal}`) : null);
  const row = (option: PipelineActionOption, label: string, icon: LucideIcon, why: string | null = null): MenuRow => ({
    id: option.action, icon, label, why: refused(option) ?? why, disabled: refused(option) !== null,
    onSelect: () => ports.act(pipeline, { action: option.action, stageId: option.stageId, stageName: nameOf(option.stageId), expectedAttempt: option.attempt }),
  });
  const resume = options.get("resume");
  const hold = resume ? row(resume, t("boardMenu.resume"), Play) : row(options.get("pause")!, t("boardMenu.pause"), Pause);
  const answers = laneAnswerItems(t, pipeline, laneState(pipeline).owner, (stage) => names.get(stage.id) ?? stage.id);
  const retry = options.get("retry-stage")!;
  const skip = options.get("skip-stage")!;
  const inside: MenuRow[] = answers.length
    ? answers.map((answer) => ({
      id: `answer:${answer.action}`, icon: ANSWER_ICON[answer.action] ?? RotateCcw, label: answer.label, why: busy ? refused(retry) : answer.why, disabled: busy !== null,
      onSelect: () => ports.act(pipeline, answer),
    }))
    : [
      row(retry, retry.stageId ? t("kanban.pipelineAct.retryStage", { stage: nameOf(retry.stageId)! }) : t("kanban.pipelineAct.retryAny"), RotateCcw),
      row(skip, skip.stageId ? t("kanban.pipelineAct.skipStage", { stage: nameOf(skip.stageId)! }) : t("kanban.pipelineAct.skipAny"), SkipForward),
    ];
  const nothing = inside.every((entry) => entry.disabled);
  const again: MenuRow = { id: "again", icon: RotateCcw, label: t("boardMenu.retryOrSkip"), ...(nothing ? { disabled: true, why: inside[0]!.why } : { inside }) };
  const stages: MenuRow = { id: "stages", icon: ListTree, label: t("boardMenu.openStages"), keepFocus: true, onSelect: () => ports.openStages(pipeline) };
  return pipelineEnded(pipeline) && !answers.length ? [stages] : [...(pipelineEnded(pipeline) ? [] : [hold]), stages, again];
}

function closeRow({ t, ports, ...input }: CardMenuInput, pipeline: Pipeline): MenuRow {
  const close = pipelineActionOptions(pipeline).find((option) => option.action === "close")!;
  return { id: "close", icon: CircleX, tone: "danger", label: t("kanban.pipelineAct.label.close", { title: "", stage: "" }), why: close.refusal ? t(`kanban.pipelineAct.refusal.${close.refusal}`) : t("kanban.pipelineAct.closeWhy"), disabled: input.busy(pipeline) !== null || close.refusal !== null, onSelect: () => ports.act(pipeline, { action: "close", stageId: close.stageId, stageName: null, expectedAttempt: close.attempt }) };
}

/** Only these lanes participate in the open track's task-wide action. */
export function hasTrackControl(pipeline: Pipeline) {
  return !pipelineEnded(pipeline) && pipeline.state !== "draft" && pipeline.state !== "needs_decision";
}

export function cardMenuGroups(input: CardMenuInput): MenuGroup[] {
  const { t, card, lead, ports } = input;
  /* The pipelines the closed card draws a chain for (`cardLanes`): one whose merge stopped is among them. */
  const open = card.pipelines.map((entry) => entry.pipeline).filter((pipeline) => laneState(pipeline).owner !== "done" && pipeline.stages.length);
  /* With several each has a row of its own name, and what can be done with it stands under that. */
  const several = open.length > 1;
  /* A row that repeats the card's title would read as the task itself. */
  const nameOf = (pipeline: Pipeline) => { const name = pipelineTitle(t, pipeline); return sameName(name, card.title) ? t("boardCard.taskLane") : name; };
  const lane = several
    ? open.map((pipeline): MenuRow => ({ id: `lane:${pipeline.id}`, icon: Workflow, label: nameOf(pipeline), inside: [...laneRows(input, pipeline).flatMap((row) => row.inside ?? [row]), ...(pipelineEnded(pipeline) ? [] : [closeRow(input, pipeline)])] }))
    : lead && lead.stages.length ? laneRows(input, lead) : [];
  const groups: MenuGroup[] = [{ id: "lane", rows: [...lane, ...(input.extra ?? [])] }];
  if (card.task) {
    groups.push({ id: "task", rows: [
      /* A task with a conversation has the same thing in the large window's ⋯; without one there is no window to open. */
      ...(ports.addAgent && !card.conversations ? [{ id: "addAgent", icon: Bot, label: t("boardMenu.startAgent"), keepFocus: true, onSelect: ports.addAgent }] : []),
      { id: "rename", icon: Pencil, label: t("kanban.rename"), keepFocus: true, onSelect: ports.rename },
      { id: "describe", icon: Text, label: t(card.description ? "kanban.editDescription" : "kanban.addDescription"), keepFocus: true, onSelect: ports.describe },
      { id: "look", icon: Palette, label: t("boardMenu.look"), inside: [
        ...[null, ...TASK_COLORS].map((color): MenuRow => ({ id: `colour:${color ?? "none"}`, ...(color ? {} : { icon: Tag }), swatch: color ? TASK_COLOR_HEX[color] : null, label: t(`kanban.color.${color ?? "none"}`), checked: (card.task?.color ?? null) === color, onSelect: () => ports.colour(color) })),
        { id: "icon", icon: Shapes, label: t("boardMenu.icon"), keepFocus: true, onSelect: ports.icon },
      ] },
      { id: "move", icon: ArrowRightLeft, label: t("boardMenu.move"), inside: [
        ...(["inbox", "assigned", "blocked", "done"] as const).filter((status) => status !== card.status).map((status): MenuRow => ({ id: `status:${status}`, icon: STATUS_ICON[status], label: t(`kanban.status.${status}`), keepFocus: true, onSelect: () => ports.move(status) })),
        { id: "hold", icon: Timer, label: t("boardMenu.hold"), keepFocus: true, onSelect: ports.hold },
        ...TASK_PRIORITIES.map((priority): MenuRow => ({ id: `priority:${priority}`, icon: PRIORITY_ICON[priority], label: `${t("kanban.priority")}: ${t(`kanban.priority.${priority}`).toLocaleLowerCase()}`, checked: card.priority === priority, why: priority === "normal" || card.status !== "inbox" ? null : t(`kanban.priorityHint.${priority}`), onSelect: () => ports.priority(priority) })),
      ] },
    ] });
  }
  const last: MenuRow[] = [];
  if (card.reasons.length) last.push({ id: "dismissFlag", icon: BellOff, label: t("cardState.dismissMenu"), why: t("needs.dismissHint"), onSelect: () => ports.flag(false) });
  else if (!card.needsYou && card.cleared.length) last.push({ id: "undoFlag", icon: BellRing, label: t("cardState.undoMenu"), onSelect: () => ports.flag(true) });
  if (card.task) last.push({ id: "hide", icon: EyeOff, label: t("kanban.hideFromBoard"), keepFocus: true, ...(card.holdsSeat ? { disabled: true, why: t("kanban.seatProtected") } : { why: card.working ? t("kanban.hideWhyWorking", { count: card.working }) : null }), onSelect: ports.hide });
  if (!several && lead && !pipelineEnded(lead)) last.push(closeRow(input, lead));
  groups.push({ id: "away", rows: last });
  if (input.unfolded) {
    // The open track already shows the stages and the task-wide control.
    const visible = (row: MenuRow) => row.id !== "stages" && (several || !lead || !hasTrackControl(lead) || (row.id !== "pause" && row.id !== "resume"));
    groups[0]!.rows = groups[0]!.rows.filter(visible);
  }
  return groups.filter((group) => group.rows.length);
}

export interface ColumnMenuInput {
  t: TFunction;
  /** Null where every column has its full width: no width rows then. */
  width: { wide: boolean; /** Null on the workspace column, which has nothing to keep. */ pinned: boolean | null; /** The workspace column with no other widened holds the share by default. */ byDefault: boolean } | null;
  hide: { kind: "idle" | "finished"; count: number; kept: number } | null;
  hidden: number;
  ports: { widen(): void; narrow(): void; keepWide(): void; hide(): void; showHidden(): void };
}

export function columnMenuGroups({ t, width, hide, hidden, ports }: ColumnMenuInput): MenuGroup[] {
  const rows: MenuRow[] = [];
  if (width && !width.byDefault) {
    rows.push(width.wide
      ? { id: "narrow", icon: MoveHorizontal, label: t("boardMenu.narrow"), onSelect: ports.narrow }
      : { id: "widen", icon: MoveHorizontal, label: t("boardMenu.widen"), onSelect: ports.widen });
    if (width.pinned !== null) rows.push({ id: "keepWide", icon: Pin, label: t("boardMenu.keepWide"), checked: width.pinned, onSelect: ports.keepWide });
  }
  if (hide) rows.push({
    id: hide.kind === "idle" ? "hideIdle" : "hideFinished", icon: EyeOff, keepFocus: true, disabled: !hide.count, onSelect: ports.hide,
    label: t(hide.kind === "idle" ? "boardMenu.hideIdle" : "boardMenu.hideFinished", { count: hide.count }),
    why: hide.kind === "idle" ? t("kanban.hideIdleWhy") : hide.kept ? t("kanban.hideFinishedKeeps", { count: hide.kept }) : t("kanban.hideFinishedWhy"),
  });
  /* The bar leads to the same tray, so the row stands only where the menu would be empty. */
  if (!rows.length) rows.push({ id: "showHidden", icon: EyeOff, label: t("kanban.showHiddenTasks", { count: hidden }), disabled: !hidden, onSelect: ports.showHidden });
  return [{ id: "column", rows }];
}
