import { redactSecrets } from "@/lib/review";

import type { TaskRefusal } from "./commands";
import {
  TASK_OPERATOR_CLEAR_REASON_LIMIT,
  TASK_OPERATOR_QUOTE_LIMIT,
  TASK_OPERATOR_REQUEST_VIAS,
  type BoardTask,
  type TaskOperatorRequest,
  type TaskOperatorRequestMarker,
  type TaskOperatorRequestVia,
} from "./types";

/** What one caller may do with the mark on one project's tasks. */
export interface OperatorRequestAuthority {
  markedBy: Exclude<TaskOperatorRequestMarker, { kind: "server" }>;
  /** The `via` a declaration that names none records. */
  via: TaskOperatorRequestVia;
  quoteRequired: boolean;
  clearReasonRequired: boolean;
}

/** The transport's caller rule. A write that carries none refuses the field. */
export type OperatorRequestRule = (project: string) => OperatorRequestAuthority | null;

/** The server's own mark on a path where it knows the operator is the author. */
export type OperatorRequestStamp = (project: string) => { via: TaskOperatorRequestVia; askedAt?: string } | null;

/** The mark in force: present and not cleared. */
export function activeOperatorRequest(task: Pick<BoardTask, "operatorRequest">): TaskOperatorRequest | null {
  return task.operatorRequest && !task.operatorRequest.cleared ? task.operatorRequest : null;
}

/** The operator's words are read by `get_task` only: the board feed, lists and
    write answers carry the mark without them. */
export function withoutOperatorQuote<T extends Pick<BoardTask, "operatorRequest">>(task: T): T {
  return task.operatorRequest?.quote ? { ...task, operatorRequest: { ...task.operatorRequest, quote: null } } : task;
}

/** A source time ahead of this machine's clock is read as now. */
export function stampedOperatorRequest(stamp: { via: TaskOperatorRequestVia; askedAt?: string }, now: string): TaskOperatorRequest {
  const asked = stamp.askedAt ? Date.parse(stamp.askedAt) : NaN;
  return {
    askedAt: Number.isFinite(asked) && asked < Date.parse(now) ? new Date(asked).toISOString() : now,
    via: stamp.via,
    quote: null,
    markedBy: { kind: "server" },
    markedAt: now,
  };
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/;

function refusal(error: string, field = "operatorRequest"): TaskRefusal {
  return { ok: false, status: 400, code: "TASK_INVALID_FIELD", field, error };
}

/**
 * A declared write of the mark: an object sets or repeats it, `null` clears it.
 * `operatorRequest` is absent from a successful answer when nothing changes.
 */
export function readOperatorRequestWrite(
  input: { operatorRequest?: unknown; operatorRequestClearReason?: unknown },
  current: TaskOperatorRequest | undefined,
  project: string,
  now: string,
  rule: OperatorRequestRule | undefined,
): { ok: true; operatorRequest?: TaskOperatorRequest } | TaskRefusal {
  const authority = rule?.(project);
  if (!authority) return refusal("operatorRequest may be written only by the project's designated orchestrator seat, Legatus or the operator's own session");
  const value = input.operatorRequest;
  const reasonInput = input.operatorRequestClearReason;
  if (value !== null) {
    if (reasonInput !== undefined && reasonInput !== null) return refusal("operatorRequestClearReason goes only with operatorRequest: null", "operatorRequestClearReason");
    return declared(value, current, now, authority);
  }
  if (!current) return refusal("this task carries no operator request to clear");
  if (current.cleared) return { ok: true };
  if (reasonInput !== undefined && reasonInput !== null && typeof reasonInput !== "string") return refusal("operatorRequestClearReason must be a string", "operatorRequestClearReason");
  const reason = typeof reasonInput === "string" ? reasonInput.trim() : "";
  if (!reason && authority.clearReasonRequired) return refusal("clearing an operator request needs operatorRequestClearReason", "operatorRequestClearReason");
  if (reason.length > TASK_OPERATOR_CLEAR_REASON_LIMIT) return refusal(`operatorRequestClearReason is at most ${TASK_OPERATOR_CLEAR_REASON_LIMIT} characters`, "operatorRequestClearReason");
  return { ok: true, operatorRequest: { ...current, cleared: { at: now, by: authority.markedBy, reason: redactSecrets(reason) } } };
}

function declared(
  value: unknown,
  current: TaskOperatorRequest | undefined,
  now: string,
  authority: OperatorRequestAuthority,
): { ok: true; operatorRequest: TaskOperatorRequest } | TaskRefusal {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refusal("operatorRequest must be { askedAt, quote, via? } or null");
  const { askedAt, quote, via } = value as { askedAt?: unknown; quote?: unknown; via?: unknown };
  if (typeof askedAt !== "string" || !ISO_INSTANT.test(askedAt) || !Number.isFinite(Date.parse(askedAt))) {
    return refusal("operatorRequest.askedAt must be an ISO date or an instant with a zone");
  }
  if (Date.parse(askedAt) > Date.parse(now)) return refusal("operatorRequest.askedAt cannot be later than now");
  if (quote !== undefined && quote !== null && typeof quote !== "string") return refusal("operatorRequest.quote must be a string");
  const words = typeof quote === "string" ? quote.trim() : "";
  if (!words && authority.quoteRequired) return refusal("operatorRequest.quote is required: give the operator's words");
  if (words.length > TASK_OPERATOR_QUOTE_LIMIT) return refusal(`operatorRequest.quote is at most ${TASK_OPERATOR_QUOTE_LIMIT} characters`);
  if (via !== undefined && !TASK_OPERATOR_REQUEST_VIAS.includes(via as TaskOperatorRequestVia)) {
    return refusal(`operatorRequest.via must be one of ${TASK_OPERATOR_REQUEST_VIAS.join(", ")}`);
  }
  const asked = new Date(askedAt).toISOString();
  const stored = words ? redactSecrets(words).slice(0, TASK_OPERATOR_QUOTE_LIMIT) : null;
  if (!current || current.cleared) {
    return { ok: true, operatorRequest: { askedAt: asked, via: (via as TaskOperatorRequestVia | undefined) ?? authority.via, quote: stored, markedBy: authority.markedBy, markedAt: now } };
  }
  // A repeat keeps the first ask and records the latest one.
  const instants = [current.askedAt, current.lastAskedAt ?? current.askedAt, asked].sort((a, b) => Date.parse(a) - Date.parse(b));
  const first = instants[0]!;
  const last = instants.at(-1)!;
  const { lastAskedAt: _previous, ...rest } = current;
  return { ok: true, operatorRequest: { ...rest, askedAt: first, ...(Date.parse(last) > Date.parse(first) ? { lastAskedAt: last } : {}), quote: stored ?? current.quote } };
}

const isInstant = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

function isMarker(value: unknown): value is TaskOperatorRequestMarker {
  if (!value || typeof value !== "object") return false;
  const { kind, conversationId } = value as { kind?: unknown; conversationId?: unknown };
  if (kind === "server" || kind === "operator") return true;
  return (kind === "seat" || kind === "legatus") && typeof conversationId === "string";
}

/** A stored mark any writer above can produce. */
export function isTaskOperatorRequest(value: unknown): value is TaskOperatorRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const mark = value as Partial<TaskOperatorRequest>;
  return isInstant(mark.askedAt)
    && (mark.lastAskedAt === undefined || isInstant(mark.lastAskedAt))
    && TASK_OPERATOR_REQUEST_VIAS.includes(mark.via as TaskOperatorRequestVia)
    && (mark.quote === null || typeof mark.quote === "string")
    && isMarker(mark.markedBy)
    && isInstant(mark.markedAt)
    && (mark.cleared === undefined || (!!mark.cleared && isInstant(mark.cleared.at) && isMarker(mark.cleared.by) && typeof mark.cleared.reason === "string"));
}
