/**
 * The ageing of the operator's own requests
 * (docs/design/operator-requests-not-forgotten.md §3, §4.1). Pure over rows the
 * seat tick already holds: it reads no store.
 *
 * Movement is work: a lane created, a stage attempt started or finished, a
 * merge, a message delivered or a launch started for an assigned agent, a form
 * the owner or Legatus answered. Edits of the card never count, so a request
 * cannot be silenced by touching it.
 */
import { createHash } from "node:crypto";

import type { NeedsYouRow } from "@/lib/attention/needsYouRead";
import type { Pipeline } from "@/lib/pipelines/types";
import { ownerAnswerAt } from "@/lib/prototypeReview/model";
import { activeOperatorRequest } from "@/lib/tasks/operatorRequest";
import type { BoardTask } from "@/lib/tasks/types";

import { redactMonitorText } from "./redact";
import { recentReminderVersion } from "./seatTickReminders";
import type { SeatTickCheckInput, SeatTickRequestAgeing, SeatTickRequestPage, SeatTickTaskInput } from "./types";

/** Longer than this without movement, and with no choice recorded, is aged. */
export const OPERATOR_REQUEST_AGED_AFTER_MS = 48 * 3_600_000;
/** The longest one dated hold counts, and the age of an ask with no lane after
    which a date no longer counts at all (decision D3). */
export const OPERATOR_REQUEST_QUEUE_LIMIT_MS = 7 * 24 * 3_600_000;

/** The delivered-ledger key of one request's last naming, before its hash. */
export const OPERATOR_REQUEST_REMINDER_PREFIX = "reminder:operator-request:";

const PAGE_ROWS = 8;
const PAGE_CHARS = 1_200;
const DAY_MS = 24 * 3_600_000;

export type OperatorRequestTask = Pick<BoardTask, "id" | "status" | "operatorRequest" | "hold" | "assignments" | "prototypeReviews">
  & { pipelineIds?: readonly string[] };

/** Whether a member holds the install owner's role, for a form answer recorded
    before answers carried it. */
export type OwnerMember = (memberId: string) => boolean;

const noOwnerMember: OwnerMember = () => false;

function movement(task: OperatorRequestTask, lanes: readonly Pipeline[], askedAt: string, ownerOf: OwnerMember): number {
  let latest = Date.parse(askedAt);
  const moved = (stamp: string | null | undefined) => {
    const at = stamp ? Date.parse(stamp) : Number.NaN;
    if (at > latest) latest = at;
  };
  for (const lane of lanes) {
    moved(lane.createdAt);
    for (const run of lane.runs) for (const attempt of run.attempts) {
      moved(attempt.startedAt);
      moved(attempt.completedAt);
    }
    moved(lane.merge?.mergedAt);
  }
  /* A delivered message, or a launch seen to have started. A reservation, a
     failed launch and text left in a composer carried nothing to an agent. */
  for (const assignment of task.assignments) {
    moved(assignment.startedAt);
    if (assignment.state === "delivered") moved(assignment.at);
  }
  /* The owner or Legatus answered. A colleague's or an agent's answer moves
     nothing, and leaves an earlier owner's answer standing. An answer no newer
     than the clock needs no look at its author. */
  for (const { decision } of task.prototypeReviews ?? []) {
    if (decision && Date.parse(decision.at) > latest) moved(ownerAnswerAt(decision, ownerOf));
  }
  return latest;
}

/** A waiting form that asks about the task: a round on it, or a seat decision
    form whose text names its id or the short id the board shows. A form already
    answered waits on nobody. */
function formAsking(taskId: string, forms: readonly NeedsYouRow[]): NeedsYouRow | undefined {
  const names = [taskId.toLowerCase(), taskId.slice(0, 8).toLowerCase()];
  return forms.find(row => row.kind === "prototype"
    && !row.evidence.some(fact => typeof fact !== "string" && fact.code === "undelivered")
    && (row.taskId === taskId || row.taskId === null && !!row.taskRefs?.some(ref => names.includes(ref))));
}

/** What stands for a request that no form asks about: a dated hold still in
    force, else its age. */
function unasked(
  movedAt: string,
  escalated: boolean,
  hold: OperatorRequestTask["hold"],
  now: number,
): SeatTickRequestAgeing {
  const until = !escalated && hold && (hold.kind === "postponed" || hold.kind === "limit") && hold.until
    ? Math.min(Date.parse(hold.until), Date.parse(hold.since) + OPERATOR_REQUEST_QUEUE_LIMIT_MS) : Number.NaN;
  const choice: SeatTickRequestAgeing["choice"] = until > now ? { kind: "queued", until: new Date(until).toISOString() } : null;
  return {
    state: choice ? "queued" : now - Date.parse(movedAt) > OPERATOR_REQUEST_AGED_AFTER_MS ? "aged" : "moving",
    movedAt,
    choice,
    ...(escalated ? { escalated: true as const } : {}),
  };
}

const asked = (ageing: SeatTickRequestAgeing, since: string | null): SeatTickRequestAgeing =>
  ({ ...ageing, state: "asked", choice: { kind: "asked", since } });

/**
 * With the form source read, its waiting rows decide who was asked: a withdrawn
 * round stays undecided on the task row and has no waiting row. With it unread
 * (`forms` null) the ageing stands as the task row gave it.
 */
function checkedAgainstForms(
  ageing: SeatTickRequestAgeing,
  task: Pick<OperatorRequestTask, "id" | "hold">,
  forms: readonly NeedsYouRow[] | null,
  now: number,
): SeatTickRequestAgeing {
  if (!forms) return ageing;
  const form = formAsking(task.id, forms);
  if (form) return ageing.state === "asked" ? ageing : asked(ageing, form.since);
  return ageing.state === "asked" ? unasked(ageing.movedAt, !!ageing.escalated, task.hold, now) : ageing;
}

/**
 * Where one marked, open request stands. Null for a task with no mark in force
 * and for a done one. `forms` is null when the check did not read its form
 * source; then only an undecided round on the task row counts as asked.
 */
export function operatorRequestAgeing(
  task: OperatorRequestTask,
  lanes: readonly Pipeline[],
  forms: readonly NeedsYouRow[] | null,
  now: number,
  ownerOf: OwnerMember = noOwnerMember,
): SeatTickRequestAgeing | null {
  const mark = activeOperatorRequest(task);
  if (!mark || task.status === "done") return null;
  const linked = lanes.filter(lane => lane.taskIds?.includes(task.id) || task.pipelineIds?.includes(lane.id));
  const movedAt = new Date(movement(task, linked, mark.askedAt, ownerOf)).toISOString();
  const escalated = linked.length === 0 && now - Date.parse(mark.askedAt) >= OPERATOR_REQUEST_QUEUE_LIMIT_MS;
  const round = task.prototypeReviews?.at(-1);
  const standing = unasked(movedAt, escalated, task.hold, now);
  return checkedAgainstForms(round && !round.decision ? asked(standing, round.createdAt) : standing, task, forms, now);
}

/** The lanes that name a task. */
export type TaskLanes = (taskId: string) => readonly Pipeline[];

/**
 * Fills the mark and its ageing on a check's task rows, from the stored rows
 * and the lanes the check already loaded. A board with no marked task gets its
 * own array back.
 */
export function withOperatorRequests(
  tasks: SeatTickTaskInput[],
  rows: ReadonlyMap<string, BoardTask>,
  lanesOf: TaskLanes,
  now: number,
  ownerOf: OwnerMember = noOwnerMember,
): SeatTickTaskInput[] {
  let marked = false;
  const filled = tasks.map(task => {
    const row = rows.get(task.id);
    const mark = row && activeOperatorRequest(row);
    if (!row || !mark) return task;
    marked = true;
    const ageing = operatorRequestAgeing(row, lanesOf(task.id), null, now, ownerOf);
    return { ...task, operatorRequest: { askedAt: mark.askedAt, via: mark.via }, ...(ageing ? { ageing } : {}) };
  });
  return marked ? filled : tasks;
}

/** Where a marked row sits among a check's task rows. */
export type MarkedRequest = { index: number; row: BoardTask };

export function markedRequests(tasks: readonly SeatTickTaskInput[], rows: ReadonlyMap<string, BoardTask>): MarkedRequest[] {
  return tasks.flatMap((task, index) => task.operatorRequest ? [{ index, row: rows.get(task.id)! }] : []);
}

/**
 * Ages a cached projection again as the clock moves. It visits the marked rows
 * only, and returns the same array while none of them changed.
 */
export function reagedOperatorRequests(
  tasks: SeatTickTaskInput[],
  marked: readonly MarkedRequest[],
  lanesOf: TaskLanes,
  now: number,
  ownerOf: OwnerMember = noOwnerMember,
): SeatTickTaskInput[] {
  let next: SeatTickTaskInput[] | null = null;
  for (const { index, row } of marked) {
    const task = tasks[index]!;
    const ageing = operatorRequestAgeing(row, lanesOf(row.id), null, now, ownerOf);
    if (!ageing || JSON.stringify(ageing) === JSON.stringify(task.ageing)) continue;
    next ??= tasks.slice();
    next[index] = { ...task, ageing };
  }
  return next ?? tasks;
}

const singleLine = (text: string, max: number) => redactMonitorText(text).replace(/\s+/g, " ").slice(0, max);

/**
 * The wake's Operator requests section: the aged requests no wake named in the
 * last 24 hours. A request never named comes first, oldest movement first; then
 * the one named longest ago, so daily wakes reach every request. The delivered
 * reminder ledger is the cursor, so only a landed wake credits a row. The
 * operator's words are not on the check input and never reach this text.
 */
export function seatTickRequestPage(input: SeatTickCheckInput): SeatTickRequestPage | undefined {
  /* A skipped read and one kept from an earlier build both say nothing about
     which forms still wait. */
  const read = input.workerAsksObserved !== false && !input.decisionForms?.stale ? input.decisionForms : undefined;
  const forms = read?.rows ?? null;
  const marked = input.tasks.flatMap(task => task.ageing && task.operatorRequest
    ? [{ task, mark: task.operatorRequest, ageing: checkedAgainstForms(task.ageing, task, forms, input.now) }] : []);
  const aged = marked.filter(entry => entry.ageing.state === "aged")
    .sort((a, b) => Date.parse(a.ageing.movedAt) - Date.parse(b.ageing.movedAt) || a.task.id.localeCompare(b.task.id));
  if (!aged.length) return undefined;
  const key = (id: string) => `${OPERATOR_REQUEST_REMINDER_PREFIX}${createHash("sha256").update(id).digest("hex")}`;
  const ledger = input.state.itemsShown ?? [];
  const shown = new Set(ledger.filter(version => recentReminderVersion(version, input.now)).map(version => version.split("@")[0]));
  /* One wake stamps every row it names with the same time. Delivery appends
     them to the ledger in page order, so the ledger position breaks that tie
     and a row named late in a wake does not return ahead of its page mates. */
  const namedAt = new Map(ledger.map((version, index) => [version.split("@")[0]!, { at: Number(version.split("@")[1]) || 0, index }]));
  const never = { at: 0, index: -1 };
  const due = aged.filter(entry => !shown.has(key(entry.task.id)))
    .sort((a, b) => {
      const x = namedAt.get(key(a.task.id)) ?? never, y = namedAt.get(key(b.task.id)) ?? never;
      return x.at - y.at || x.index - y.index;
    });
  const count = (state: SeatTickRequestAgeing["state"]) => marked.filter(entry => entry.ageing.state === state).length;
  const header = (page: number) => `Operator requests: ${aged.length} without movement over 48 h and no choice, ${count("queued")} queued, ${count("asked")} waiting for the operator, ${count("moving")} moving. This page: ${page}. For each row: queue it (postponed hold with until, at most 7 days), close it with a note, or ask the operator in a form (publish_prototype_review with taskId).`;
  const rows: SeatTickRequestPage["rows"] = [];
  /* The bound covers the whole section; the page's row count is one digit. */
  let length = header(PAGE_ROWS).length;
  for (const { task, mark, ageing } of due) {
    const hold = task.hold;
    const holdText = !hold ? "none"
      : `${hold.kind}, ${hold.until ? `until ${hold.until.slice(0, 10)}` : "no date"}${hold.note.trim() ? `: ${singleLine(hold.note, 60)}` : ""}`;
    const line = [`- ${task.id}`, `asked ${mark.askedAt.slice(0, 10)} via ${mark.via}`,
      `no movement ${Math.floor((input.now - Date.parse(ageing.movedAt)) / DAY_MS)}d`, task.status, `hold: ${holdText}`,
      ...(ageing.escalated ? ["a date no longer counts"] : []),
      ...(forms ? [] : ["form source not read"]),
      singleLine(task.title, 60)].join(" | ");
    if (rows.length === PAGE_ROWS || length + line.length + 1 > PAGE_CHARS) break;
    rows.push({ line, item: { kind: "task", reminderKind: "operator-request", id: task.id, label: task.title,
      occurredAt: ageing.movedAt, itemVersion: `${key(task.id)}@${input.now}` } });
    length += line.length + 1;
  }
  if (!rows.length) return undefined;
  return { lines: [header(rows.length), ...rows.map(row => row.line)], rows, due: due.length, aged: aged.length };
}
