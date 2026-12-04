"use client";

import { LoaderCircle, MessageSquareText, RefreshCw } from "lucide-react";

import { useNowSeconds } from "@/hooks/useNowSeconds";
import { useLocale } from "@/lib/i18n";
import { seatRecoveryAlarmCopy, type SeatRecoveryAlarmView } from "@/lib/orchestrator/seatRecoveryAlarm";

/**
 * The standing alarm for a seat whose recovery is blocked: who is silent and
 * since when, what that means for the messages sent to it, and the one action
 * that helps, drawn beside the words. The wording is the server's evidence
 * rendered by `seatRecoveryAlarmCopy`; this component adds nothing to it.
 *
 * «Replace» opens the seat's own rotate draft, so the operator still confirms
 * it and the server still checks the incumbent's epoch. «Review messages»
 * opens the seat's conversation. Nothing here sends, resends or replaces.
 */
export function SeatRecoveryAlarm({ alarm, onReplace, onReview, opening = false, touch = false, framed = false }: {
  alarm: SeatRecoveryAlarmView;
  /** Opens the replace draft for this seat. Absent: no replace button is drawn. */
  onReplace?: () => void;
  /** Opens the seat's conversation. Absent: no review button is drawn. */
  onReview?: (from: HTMLElement) => void;
  /** The replace draft is opening. */
  opening?: boolean;
  /** Phone: the buttons take the 44 px touch floor. */
  touch?: boolean;
  /** Inside a card of its own (the phone's seat card) rather than as a band under a header. */
  framed?: boolean;
}) {
  const { locale, t } = useLocale();
  /* Zero before the first client frame: the dates then read against the alarm's own day. */
  const seconds = useNowSeconds();
  const copy = seatRecoveryAlarmCopy(alarm, t, locale, seconds ? seconds * 1000 : Date.parse(alarm.since));
  const act = copy.action.kind === "replace" ? onReplace && (() => onReplace()) : onReview;
  return (
    <div
      role="alert"
      data-seat-recovery-alarm={alarm.kind}
      {...(alarm.recovered ? { "data-seat-recovery-recovered": "" } : {})}
      className={`flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 bg-warning-soft px-3 py-2 text-ui text-warning ${framed ? "basis-full rounded-[8px] border border-border" : "border-b border-border"}`}
    >
      <div className="flex min-w-0 flex-1 basis-[15rem] flex-col gap-0.5">
        <strong data-seat-recovery-title="" className="font-semibold">{copy.title}</strong>
        {copy.lines.map((line) => <span key={line} data-seat-recovery-line="">{line}</span>)}
      </div>
      {act ? (
        <button
          type="button"
          data-seat-recovery-action={copy.action.kind}
          onClick={(event) => act(event.currentTarget)}
          disabled={opening}
          title={copy.action.hint}
          className={`inline-flex ${touch ? "min-h-11" : "h-8"} shrink-0 items-center gap-1.5 rounded-control border border-border bg-card px-3 text-ui font-semibold text-primary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60`}
        >
          {opening ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden />
            : copy.action.kind === "replace" ? <RefreshCw className="h-3.5 w-3.5" aria-hidden /> : <MessageSquareText className="h-3.5 w-3.5" aria-hidden />}
          {copy.action.label}
        </button>
      ) : null}
    </div>
  );
}
