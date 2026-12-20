"use client";

import { Loader2 } from "lucide-react";

import { useNowSeconds } from "@/hooks/useNowSeconds";
import { useStoredDecisionDraft } from "@/components/prototypeReview/decisionDrafts";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { FormTimerView, OperatorDecisionView, PrototypeReviewNotice } from "@/lib/prototypeReview/types";

import type { TimerAction } from "./useOperatorDecisions";

/*
 * The answer timer of a waiting form (docs/design/legatus/build-plan.md,
 * slice 6): the deadline after which Legatus decides, drawn as a ring, a row
 * on the open form and a chip on the folded one. The contract carries no
 * moment the timer was set, so the ring's arc counts down a fixed hour.
 */

/** The ring's full circle: the contract names no start, so one hour is the scale. */
export const TIMER_SCALE_MS = 60 * 60_000;
const WARNING_MS = 15 * 60_000;
const DANGER_MS = 5 * 60_000;

/** A timer as the list and the notices carry it: only the state and the deadline matter to order and counts. */
export type TimerLike = { state: "running" | "cancelled"; at: string } | { state: "operator-only" } | undefined;

/** Milliseconds left on a running timer; null for any other state. */
export function timerRemainingMs(timer: TimerLike, nowMs: number): number | null {
  if (!timer || timer.state !== "running") return null;
  const at = Date.parse(timer.at);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

/** The deadline of a running timer as a sort key; null sorts after every deadline. */
export function timerDeadline(timer: TimerLike): number | null {
  if (!timer || timer.state !== "running") return null;
  const at = Date.parse(timer.at);
  return Number.isNaN(at) ? null : at;
}

export type TimerTone = "accent" | "warning" | "danger";
/** Accent above 15 minutes, warning from 15, danger from 5. */
export function timerTone(remainingMs: number): TimerTone {
  return remainingMs <= DANGER_MS ? "danger" : remainingMs <= WARNING_MS ? "warning" : "accent";
}
const TONE_TEXT: Record<TimerTone, string> = { accent: "text-accent", warning: "text-warning", danger: "text-danger" };

/** The time left as one short phrase: minutes, rounded up, then hours and minutes. */
export function timerLeftText(t: TFunction, remainingMs: number): string {
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  if (minutes < 60) return t("decisions.timer.min", { count: minutes });
  return t("decisions.timer.hourMin", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

/** The nearest running deadline among timers, as milliseconds left; null when none runs. */
export function nearestDeadlineMs(timers: ReadonlyArray<TimerLike>, nowMs: number): number | null {
  let nearest: number | null = null;
  for (const timer of timers) {
    const left = timerRemainingMs(timer, nowMs);
    if (left !== null && (nearest === null || left < nearest)) nearest = left;
  }
  return nearest;
}

/** The ring: a track and an arc that shrinks as the deadline nears. */
function TimerRing({ remainingMs, tone, size = 20, idle = false }: { remainingMs: number; tone: TimerTone; size?: number; idle?: boolean }) {
  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const fraction = Math.min(1, remainingMs / TIMER_SCALE_MS);
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" aria-hidden data-timer-ring={tone}
      className={`shrink-0 -rotate-90 ${TONE_TEXT[tone]} ${tone === "danger" ? "motion-safe:animate-pulse" : ""}`}>
      <circle cx="10" cy="10" r={radius} fill="none" stroke="currentColor" strokeOpacity={0.25} strokeWidth="2.5" strokeDasharray={idle ? "2 3" : undefined} />
      {idle ? null : <circle cx="10" cy="10" r={radius} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"
        strokeDasharray={circumference} strokeDashoffset={circumference * (1 - fraction)} />}
    </svg>
  );
}

/** The nearest deadline as ring and words, for the strip, the phone chip and the Legatus action.
    `short` keeps the ring and the time alone, the folded chip's own form, where the line has
    room for nothing more: the Legatus card's «Needs you» action on a 390 px phone. */
export function NearestDeadline({ timers, short = false, className = "" }: { timers: ReadonlyArray<TimerLike>; short?: boolean; className?: string }) {
  const { t } = useLocale();
  const now = useNowSeconds(15_000) * 1000;
  const left = nearestDeadlineMs(timers, now);
  if (left === null) return null;
  const tone = timerTone(left);
  return (
    <span data-timer-nearest={tone} className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-label font-semibold tabular-nums ${TONE_TEXT[tone]} ${className}`}>
      <TimerRing remainingMs={left} tone={tone} size={14} />
      {short ? timerLeftText(t, left) : t("decisions.timer.nextDeadline", { time: timerLeftText(t, left) })}
    </span>
  );
}

/** The nearest deadline of a project's notices. */
export function noticeTimers(notices: readonly PrototypeReviewNotice[]): TimerLike[] {
  return notices.filter((notice) => !notice.undelivered).map((notice) => notice.timer);
}

/** A folded row's small timer, before the chevron. */
export function TimerChip({ timer }: { timer: FormTimerView | undefined }) {
  const { t } = useLocale();
  const now = useNowSeconds(15_000) * 1000;
  if (!timer) return null;
  if (timer.state === "operator-only") {
    return <span data-timer-chip="operator-only" className="shrink-0 text-caption font-semibold text-muted">{t("decisions.timer.operatorOnlyShort")}</span>;
  }
  if (timer.state === "cancelled") {
    return <span data-timer-chip="cancelled" className="inline-flex shrink-0 items-center gap-1 text-caption font-semibold text-muted">
      <TimerRing remainingMs={0} tone="accent" size={14} idle />{t("decisions.timer.cancelledShort")}</span>;
  }
  const left = timerRemainingMs(timer, now) ?? 0;
  const tone = timerTone(left);
  return (
    <span data-timer-chip={tone} className={`inline-flex shrink-0 items-center gap-1 text-caption font-semibold tabular-nums ${TONE_TEXT[tone]}`}>
      <TimerRing remainingMs={left} tone={tone} size={14} />
      {timerLeftText(t, left)}
      {timer.extendedMs > 0 ? <span data-timer-chip-extended="" className="text-muted">· {t("decisions.timer.extendedShort")}</span> : null}
    </span>
  );
}

/** The operator-only state on an open form: «Only you» under the header's clock, the full
    sentence as its name. It takes no line of its own, so the form keeps its height. */
export function OperatorOnlyMark({ timer }: { timer: FormTimerView | undefined }) {
  const { t } = useLocale();
  if (timer?.state !== "operator-only") return null;
  const full = t("decisions.timer.operatorOnly");
  return <span data-timer-row="operator-only" role="note" aria-label={full} title={full} className="text-caption font-semibold text-muted">{t("decisions.timer.operatorOnlyShort")}</span>;
}

const clockOf = (at: string, locale: string) => new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", { hour: "2-digit", minute: "2-digit" }).format(new Date(at));

const BUTTON = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-control border border-border bg-card px-3 text-ui font-semibold text-primary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-45 [@media(pointer:coarse)]:h-11";

/** The open form's timer row: the countdown with «+30 min» and «Cancel», or the cancelled timer with «Restore the timer». */
export function TimerRow({ decision, busy, error, onAction }: {
  decision: OperatorDecisionView;
  busy: boolean;
  /** The server's reason for the last refused action. */
  error?: string | null;
  onAction: (action: TimerAction) => void;
}) {
  const { t, locale } = useLocale();
  const now = useNowSeconds(1_000) * 1000;
  /* The store holds a draft only once the operator has typed or picked something. */
  const holdsDraft = useStoredDecisionDraft(decision) !== null;
  const timer = decision.timer;
  if (!timer) return null;
  /* The operator-only note sits in the card's header (OperatorOnlyMark), not on a line of its own. */
  if (timer.state === "operator-only") return null;
  const running = timer.state === "running";
  const left = running ? timerRemainingMs(timer, now) ?? 0 : Math.max(0, timer.remainingMs ?? 0);
  const tone = running ? timerTone(left) : "accent";
  const takes = timer.takes.map((take) => take.label).join("; ");
  return (
    <div data-timer-row={timer.state} className="flex min-w-0 flex-col gap-1.5 px-3 pt-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
        <span className={`inline-flex min-w-0 items-center gap-1.5 text-ui font-semibold tabular-nums ${running ? TONE_TEXT[tone] : "text-muted"}`}>
          <TimerRing remainingMs={left} tone={tone} idle={!running} />
          <span data-timer-left="">{running ? t("decisions.timer.left", { time: timerLeftText(t, left) }) : t("decisions.timer.cancelled")}</span>
        </span>
        <span className="flex-1" />
        {running ? (
          <>
            <button type="button" data-timer-action="extend" disabled={busy} className={BUTTON} onClick={() => onAction("extend")}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}{t("decisions.timer.extend")}
            </button>
            <button type="button" data-timer-action="cancel" disabled={busy} className={BUTTON} onClick={() => onAction("cancel")}>{t("decisions.timer.cancel")}</button>
          </>
        ) : (
          <button type="button" data-timer-action="restore" disabled={busy} className={BUTTON} onClick={() => onAction("restore")}>{t("decisions.timer.restore")}</button>
        )}
      </div>
      {timer.basis ? <p data-timer-basis="" className="m-0 text-label text-muted [overflow-wrap:anywhere]">{timer.basis}</p> : null}
      {running && takes ? <p data-timer-takes="" className="m-0 text-label text-secondary [overflow-wrap:anywhere]">{t("decisions.timer.takes", { clock: clockOf(timer.at, locale), answers: takes })}</p> : null}
      {timer.extendedMs > 0 ? <p data-timer-extended="" className="m-0 text-label text-muted">{t("decisions.timer.extended", { time: timerLeftText(t, timer.extendedMs) })}</p> : null}
      {running && holdsDraft ? <p data-timer-draft="" className="m-0 text-label text-muted">{t("decisions.timer.draft")}</p> : null}
      {error ? <p role="alert" data-timer-error="" className="m-0 text-label font-semibold text-danger">{t("decisions.timer.refused", { error })}</p> : null}
    </div>
  );
}
