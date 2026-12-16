import { parseOperatorState, type OperatorMessageState } from "@/lib/runtime/operatorMessageState";
import type { TFunction } from "@/lib/i18n/core";

/**
 * The operator-facing reading of a blocked seat recovery: who is silent, since
 * when, what that means for the messages sent to it, and the one action that
 * helps. The server builds it from durable seat-tick state and the delivery
 * registry; every surface renders the same fields through the same words.
 * Nothing here claims a restore, a wait or a retry the fields do not prove.
 */
export type SeatRecoveryAlarmKind = "unfinished-session" | "replacement-failed" | "unconfirmed-messages";

export interface SeatRecoveryAlarmView {
  kind: SeatRecoveryAlarmKind;
  /** The seat's real role: Legatus, or the orchestrator of one project. */
  role: "legatus" | "orchestrator";
  /** The project as the operator reads it; empty for Legatus. */
  projectName: string;
  conversationId: string;
  seatEpoch: number;
  /** First loss of response the receipts establish, else the first check that saw the block. Stable across checks. */
  since: string;
  /** Latest check that still found the session silent. Only a recovered session shows it. */
  lastUnresponsiveAt: string | null;
  /** The session answered again and the existing host-loss settlement confirmed it. */
  recovered: boolean;
  /** Deliveries whose outcome is unverified right now; null when unreadable. */
  unconfirmed: number | null;
  /** Messages waiting in the seat's queue; null when unreadable or beyond one page. */
  waiting: number | null;
  /** The recorded automatic retry, only while it lies ahead. */
  nextAttemptAt: string | null;
}

/** One message behind the alarm's count, as it was admitted to the seat. */
export interface SeatUnconfirmedMessage {
  delivery?: OperatorMessageState;
  /** The delivery's own operation: its identity, never offered for a resend. */
  operationId: string;
  admittedAt: string;
  sender: { kind: "operator" } | { kind: "agent"; role: string | null; project: string | null };
  /** The message's opening words, redacted and cut to one short paragraph. */
  text: string;
  images: number;
  /** Its delivery attempt has ended without a confirmation; false while it is still open. */
  settled: boolean;
}

/** The review the alarm's «Review messages» opens: the seat's unconfirmed messages, oldest first. */
export interface SeatUnconfirmedMessagesView {
  unconfirmedListed?: number;
  conversationId: string;
  seatEpoch: number;
  /** The count the alarm states; null when unreadable. */
  total: number | null;
  rows: SeatUnconfirmedMessage[];
  /** Retained messages older than the list's bound: kept, only not listed here. */
  notListed: number;
  /** Counted messages whose records are no longer retained, so nothing can show them. */
  notKept: number;
}

/** Crash-safe read of the review as the route carries it; null for anything malformed. */
export function parseSeatUnconfirmedMessages(value: unknown): SeatUnconfirmedMessagesView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (typeof body.conversationId !== "string" || !Number.isSafeInteger(body.seatEpoch) || !Array.isArray(body.rows)) return null;
  const rows = body.rows.flatMap((raw): SeatUnconfirmedMessage[] => {
    if (!raw || typeof raw !== "object") return [];
    const row = raw as Record<string, unknown>;
    const sender = row.sender as Record<string, unknown> | undefined;
    if (typeof row.operationId !== "string" || !iso(row.admittedAt) || typeof row.text !== "string" || !sender) return [];
    return [{
      ...(sender.kind === "operator" && row.delivery ? { delivery: parseOperatorState(row.delivery) } : {}),
      operationId: row.operationId, admittedAt: row.admittedAt, text: row.text,
      sender: sender.kind === "agent"
        ? { kind: "agent", role: typeof sender.role === "string" ? sender.role : null, project: typeof sender.project === "string" ? sender.project : null }
        : { kind: "operator" },
      images: count(row.images) ? row.images : 0, settled: row.settled === true,
    }];
  });
  return { conversationId: body.conversationId, seatEpoch: body.seatEpoch as number, total: count(body.total) ? body.total : null,
    ...(count(body.unconfirmedListed) ? { unconfirmedListed: body.unconfirmedListed } : {}),
    rows, notListed: count(body.notListed) ? body.notListed : 0, notKept: count(body.notKept) ? body.notKept : 0 };
}

const KINDS: readonly SeatRecoveryAlarmKind[] = ["unfinished-session", "replacement-failed", "unconfirmed-messages"];
const iso = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Crash-safe read of the alarm as a route carries it. Anything malformed reads as no alarm. */
export function parseSeatRecoveryAlarmView(value: unknown): SeatRecoveryAlarmView | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (!KINDS.includes(row.kind as SeatRecoveryAlarmKind) || (row.role !== "legatus" && row.role !== "orchestrator")
    || typeof row.projectName !== "string" || typeof row.conversationId !== "string" || !Number.isSafeInteger(row.seatEpoch)
    || !iso(row.since)) return;
  return {
    kind: row.kind as SeatRecoveryAlarmKind, role: row.role, projectName: row.projectName, conversationId: row.conversationId,
    seatEpoch: row.seatEpoch as number, since: row.since,
    lastUnresponsiveAt: iso(row.lastUnresponsiveAt) ? row.lastUnresponsiveAt : null,
    recovered: row.recovered === true,
    unconfirmed: count(row.unconfirmed) ? row.unconfirmed : null,
    waiting: count(row.waiting) ? row.waiting : null,
    nextAttemptAt: iso(row.nextAttemptAt) ? row.nextAttemptAt : null,
  };
}

/** A local clock time; the date joins it only when it is not today's. 24-hour in every locale. */
export function seatRecoveryAlarmTime(at: string, locale: "uk" | "en", now: number, timeZone?: string | null): string {
  const tag = locale === "uk" ? "uk-UA" : "en-GB";
  const zone = timeZone ? { timeZone } : {};
  const day = (ms: number) => new Intl.DateTimeFormat("en-CA", { ...zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
  const time = new Intl.DateTimeFormat(tag, { ...zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(Date.parse(at));
  if (day(Date.parse(at)) === day(now)) return time;
  return `${new Intl.DateTimeFormat(tag, { ...zone, day: "numeric", month: "short" }).format(Date.parse(at))}, ${time}`;
}

export interface SeatRecoveryAlarmCopy {
  title: string;
  /** For a block with messages already sent: when the session last did not respond, or when the block was noticed. */
  timeLine: string | null;
  /** What happened, what it means for the messages, and the retry only when one is recorded. */
  lines: string[];
  /** The one action that helps, with its words. */
  action: { kind: "replace" | "review"; label: string; hint: string };
}

export function seatRecoveryAlarmCopy(
  view: SeatRecoveryAlarmView, t: TFunction, locale: "uk" | "en", now: number, timeZone?: string | null,
): SeatRecoveryAlarmCopy {
  const at = (value: string) => seatRecoveryAlarmTime(value, locale, now, timeZone);
  const subject = view.role === "legatus" ? t("seatAlarm.role.legatus") : t("seatAlarm.role.orchestrator", { project: view.projectName });
  const loss = view.kind !== "unconfirmed-messages";
  const lines: string[] = [];
  let timeLine: string | null = null;
  if (loss) {
    lines.push(t(view.kind === "unfinished-session" ? "seatAlarm.what.unfinished" : "seatAlarm.what.failed"));
    if (view.nextAttemptAt) lines.push(t("seatAlarm.retry", { time: at(view.nextAttemptAt) }));
    lines.push(view.waiting === null ? t("seatAlarm.queueUnknown")
      : view.waiting === 0 ? t("seatAlarm.queueEmpty") : t("seatAlarm.queue", { count: view.waiting }));
  } else {
    lines.push(view.unconfirmed === null ? t("seatAlarm.unconfirmedUnknown") : t("seatAlarm.unconfirmed", { count: view.unconfirmed }));
    timeLine = view.recovered ? view.lastUnresponsiveAt ? t("seatAlarm.lastSilent", { time: at(view.lastUnresponsiveAt) }) : null
      : t("seatAlarm.firstSeen", { time: at(view.since) });
    if (timeLine) lines.push(timeLine);
  }
  const title = loss ? t("seatAlarm.silent", { subject, time: at(view.since) })
    : view.recovered ? t("seatAlarm.recovered", { subject }) : t("seatAlarm.unconfirmedTitle", { subject });
  return {
    title, timeLine, lines,
    action: loss
      ? { kind: "replace", label: t(view.role === "legatus" ? "seatAlarm.replace.legatus" : "seatAlarm.replace.orchestrator"), hint: t("seatAlarm.replaceTitle") }
      : { kind: "review", label: t("seatAlarm.review"), hint: t("seatAlarm.reviewTitle") },
  };
}

/** The board card's text: the same title and what happened, with no count or retry that would change between checks. */
export function seatRecoveryAlarmCardText(
  view: SeatRecoveryAlarmView, t: TFunction, locale: "uk" | "en", now: number, timeZone?: string | null,
): string {
  const copy = seatRecoveryAlarmCopy({ ...view, waiting: null, unconfirmed: null, nextAttemptAt: null }, t, locale, now, timeZone);
  const loss = view.kind !== "unconfirmed-messages";
  const body = loss
    ? [t(view.kind === "unfinished-session" ? "seatAlarm.what.unfinished" : "seatAlarm.what.failed"), t("seatAlarm.card.action")]
    : [copy.timeLine ?? "", t("seatAlarm.card.review")];
  return [copy.title, body.filter(Boolean).join(" ")].join("\n");
}
