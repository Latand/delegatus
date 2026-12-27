import { linkedWaiting } from "@/lib/tasks/boardStatus";
import { prototypeWaitsOnOperator } from "@/lib/prototypeReview/model";
import type { TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { needOwesAnswer, type NeedReason } from "@/components/attention/needReason";
import { KANBAN_STATUSES, laneAsks, type KanbanCard, type KanbanModel } from "@/components/kanban/kanbanModel";

/*
 * The phone's columns (#2072 slice 4; docs/design/phone-kanban.md §3.2, §3.4),
 * as one pure projection over the desktop's own `buildKanbanModel`. Nothing
 * here decides membership, status or counts again: a card is the desktop's
 * card, in the desktop's column, counted the way the desktop counts it. What
 * the phone adds is how a column of five or six visible cards is read:
 *
 * - Everything that needs the operator comes first, in the attention queue's
 *   order — the order the bar's ⚠ sheet and its Next › walk — task cards and
 *   Not on a task rows alike, so a tab's ⚠n counts exactly its first n items.
 *   The rest keep the desktop's order (latest agent work first).
 * - Done shows a window of the newest cards and counts them all.
 * - Inbox ends with Not on a task: the work no recorded task owns, less what
 *   the pin already drew. A draft is not work yet and has no row.
 * - Seat conversations and seat-only tasks never reach a column: the model is
 *   built with the seat, which takes them out (#1841).
 * - A lane the operator set aside — hidden for the decision it waits on
 *   (#1671), or closing inside its receipt's window — needs nothing from them
 *   here either, exactly as the ⚠ queue reads it; a closing lane no task owns
 *   is off the board on the tap.
 *
 * What a card says about itself is `cardFace`'s, for the desktop and the phone
 * alike. i18n-free: this answers with facts, and `PhoneCard` says them.
 */

import { DONE_WINDOW } from "./phoneKanbanDefaults";
export { DEFAULT_COLUMN, DONE_WINDOW } from "./phoneKanbanDefaults";

export type PhoneCardKind = "task" | "pipeline" | "conversation" | "flow";

export interface PhoneItem {
  /** The band id, stable across polls. */
  key: string;
  kind: PhoneCardKind;
  card: KanbanCard;
  /** Every reason the card carries that the column counts: what its Dismiss clears. */
  reasons: NeedReason[];
  /** The operator has something to answer or to choose here: the «Needs you» filter keeps the card lit. */
  waits: boolean;
  /** The conversation a Not on a task row opens: a working one first, else the band's first. */
  firstAgent: FileEntry | null;
}

/** Ordering, presence and counts only need identity. Resolve the display
    details once, when this row reaches the drawn slice or an open sheet. */
export interface PhoneRow extends Pick<PhoneItem, "key" | "kind" | "card"> {
  resolve(): PhoneItem;
}

export interface PhoneColumn {
  status: TaskStatus;
  /** The desktop column's count: every task it draws. A project's board draws
      them all; the Overview narrows to the cards with live work (#2098), and
      its tabs count what it draws. */
  count: number;
  /** Agents working on the column's cards (and, in Inbox, on its unlinked rows). */
  working: number;
  /** Items that need the operator; they are the column's first `needsYou` items. */
  needsYou: number;
  /** Everything that needs the operator, in attention order. */
  pinned: PhoneRow[];
  /** The column's other task cards, in the desktop's order; Done windowed. */
  cards: PhoneRow[];
  /** Inbox only: Not on a task, after the pin. */
  unlinked: PhoneRow[];
  /** Done cards past the window. */
  more: number;
}

export interface PhoneKanbanModel {
  columns: Record<TaskStatus, PhoneColumn>;
}

export interface PhoneKanbanInput {
  model: KanbanModel;
  /** The attention queue's order as `attentionKey` keys: the order the bar's
      ⚠ sheet lists and its Next › walks. */
  attention?: readonly string[];
  /** How many Done cards the operator has asked to see; `DONE_WINDOW` first. */
  doneShown?: number;
  /** Lanes whose close is on its way (#1671). */
  closing?: readonly string[];
}

/** The key an attention item carries into `PhoneKanbanInput.attention`. */
export const attentionKey = {
  conversation: (path: string) => `conversation:${path}`,
  pipeline: (id: string) => `pipeline:${id}`,
};

function kindOf(card: KanbanCard): PhoneCardKind | null {
  if (card.task) return "task";
  if (card.origin === "pipeline") return "pipeline";
  if (card.origin === "flow") return "flow";
  if (card.origin === "conversation") return "conversation";
  return null;
}

function firstAgentOf(card: KanbanCard): FileEntry | null {
  return card.members.find((member) => member.working)?.file
    ?? card.members[0]?.file
    ?? card.mirrors[0]?.file
    ?? null;
}

/** The card's reasons the ⚠ queue counts: a closing lane asks nothing. */
function liveReasons(card: KanbanCard, closing: ReadonlySet<string>): NeedReason[] {
  return card.reasons.filter((need) => need.subject !== "pipeline" || !closing.has(need.pipeline.id));
}

/** The task's prototype review still waits for the operator's choice. */
function prototypeWaits(card: KanbanCard): boolean {
  return prototypeWaitsOnOperator(card.task?.prototypeReview, card.task);
}

/** Whether the card needs the operator, as the ⚠ queue reads it. */
function cardNeeds(card: KanbanCard, closing: ReadonlySet<string>): boolean {
  const live = liveReasons(card, closing);
  const motionReason = typeof card.motion.reason === "object" ? card.motion.reason : null;
  /* A stuck delivery or a failed launch is named on the card and pins nothing:
     the ⚠ counts what waits on the operator, as «Needs you» does. */
  return (card.task && linkedWaiting(card.task, card.status) === "operator") || live.some(needOwesAnswer) || prototypeWaits(card) || card.pipelines.some(({ pipeline }) => !closing.has(pipeline.id) && laneAsks(pipeline)) || (card.motion.key === "needs-you"
    && (motionReason?.kind === "operator" || (card.stepSummary?.needsYou ?? 0) > 0));
}

/** Where a reason stands in the attention queue, or Infinity when the queue
    does not rank it. */
function rankOf(need: NeedReason, rank: ReadonlyMap<string, number>): number {
  const key = need.subject === "pipeline" ? attentionKey.pipeline(need.pipeline.id) : attentionKey.conversation(need.file.path);
  return rank.get(key) ?? Infinity;
}

function phoneItem(card: KanbanCard, kind: PhoneCardKind, closing: ReadonlySet<string>): PhoneItem {
  const reasons = liveReasons(card, closing);
  /* A lane whose close is held is gone from its card on the tap, as its row is. */
  const drawn = card.pipelines.some((summary) => closing.has(summary.pipeline.id))
    ? { ...card, pipelines: card.pipelines.filter((summary) => !closing.has(summary.pipeline.id)), reasons }
    : card;
  return { key: card.id, kind, card: drawn, reasons, waits: reasons.length > 0 || cardNeeds(card, closing), firstAgent: firstAgentOf(card) };
}

/** Where each card stands in the attention queue: its earliest ask. */
function askRank(card: KanbanCard, rank: ReadonlyMap<string, number>, closing: ReadonlySet<string>): number {
  return Math.min(Infinity, ...liveReasons(card, closing).filter(needOwesAnswer).map((need) => rankOf(need, rank)));
}

export function buildPhoneKanban({ model, attention = [], doneShown = DONE_WINDOW, closing: closingIds = [] }: PhoneKanbanInput): PhoneKanbanModel {
  const closing = new Set(closingIds);
  const rank = new Map<string, number>();
  attention.forEach((key, index) => {
    if (!rank.has(key)) rank.set(key, index);
  });
  /* Unlinked rows the phone can draw, in the desktop's order. `unlinkedShown`
     and each column's `shown` are what the model's narrowing keeps: every
     card on a project's board, the ones with live work on the Overview. */
  const unlinked = model.unlinkedShown.flatMap((card) => {
    const kind = kindOf(card);
    if (!kind || kind === "task") return [];
    /* A lane no task owns leaves with its close, as the queue's row did. */
    if (kind === "pipeline" && card.pipelines.length > 0 && card.pipelines.every((summary) => closing.has(summary.pipeline.id))) return [];
    return [{ card, kind }];
  });
  function row(card: KanbanCard, kind: PhoneCardKind): PhoneRow {
    let details: PhoneItem | undefined;
    return { key: card.id, kind, card, resolve: () => details ??= phoneItem(card, kind, closing) };
  }
  const columns = Object.fromEntries(KANBAN_STATUSES.map((status) => {
    const column = model.columns[status];
    /* The desktop's order is the tie-break inside the pin: a need the queue
       does not rank keeps its place among the other unranked ones. */
    const candidates = [
      ...column.shown.map((card) => ({ card, kind: "task" as const })),
      ...(status === "inbox" ? unlinked : []),
    ].map((entry, order) => ({ ...entry, order }));
    const pinned = candidates
      .filter((entry) => cardNeeds(entry.card, closing))
      .map((entry) => ({ ...entry, at: askRank(entry.card, rank, closing) }))
      .sort((a, b) => a.at - b.at || a.order - b.order)
      .map((entry) => row(entry.card, entry.kind));
    const rest = column.shown.filter((card) => !cardNeeds(card, closing));
    const windowed = status === "done" ? rest.slice(0, Math.max(0, doneShown)) : rest;
    const loose = status === "inbox" ? unlinked.filter((entry) => !cardNeeds(entry.card, closing)) : [];
    const looseWorking = status === "inbox" ? unlinked.reduce((sum, entry) => sum + entry.card.working, 0) : 0;
    return [status, {
      status,
      count: column.shown.length,
      working: column.working + looseWorking,
      needsYou: pinned.length,
      pinned,
      cards: windowed.map((card) => row(card, "task")),
      unlinked: loose.map((entry) => row(entry.card, entry.kind)),
      more: rest.length - windowed.length,
    } satisfies PhoneColumn];
  })) as Record<TaskStatus, PhoneColumn>;
  return { columns };
}

/** The column an empty column points to (§3.9): the nearest one with work,
    the earlier of two at the same distance. */
export function nearestWithWork(columns: Record<TaskStatus, PhoneColumn>, from: TaskStatus): TaskStatus | null {
  const index = KANBAN_STATUSES.indexOf(from);
  for (let distance = 1; distance < KANBAN_STATUSES.length; distance += 1) {
    for (const candidate of [KANBAN_STATUSES[index - distance], KANBAN_STATUSES[index + distance]]) {
      if (!candidate) continue;
      const column = columns[candidate];
      if (column.count > 0 || column.unlinked.length > 0 || column.pinned.length > 0) return candidate;
    }
  }
  return null;
}

/** Whether a column draws nothing at all. */
export function columnEmpty(column: PhoneColumn): boolean {
  return column.pinned.length === 0 && column.cards.length === 0 && column.unlinked.length === 0 && column.more === 0;
}
