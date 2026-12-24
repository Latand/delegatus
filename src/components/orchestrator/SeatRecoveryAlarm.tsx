"use client";

import { LoaderCircle, RefreshCw } from "lucide-react";

import { useNowSeconds } from "@/hooks/useNowSeconds";
import { useLocale } from "@/lib/i18n";
import { seatRecoveryAlarmCopy, type SeatRecoveryAlarmView } from "@/lib/orchestrator/seatRecoveryAlarm";

import { seatRecoveryLost } from "./seatState";

/**
 * The standing alarm for a seat whose recovery is blocked: who is silent and
 * since when, what that means for the messages sent to it, and the one action
 * that helps, drawn beside the words. The wording is the server's evidence
 * rendered by `seatRecoveryAlarmCopy`; this component adds nothing to it.
 *
 * Only a seat that does not respond raises it. A seat that responds and has
 * messages without a delivery confirmation draws nothing here: each message
 * says so itself in the conversation, and the composer counts them. The record
 * behind that kind stays with the server.
 *
 * «Replace» opens the seat's own rotate draft, so the operator still confirms
 * it and the server still checks the incumbent's epoch.
 */
type SeatRecoveryAlarmProps = {
  alarm: SeatRecoveryAlarmView;
  /** Opens the replace draft for this seat. Absent: no replace button is drawn. */
  onReplace?: () => void;
  /** The replace draft is opening. */
  opening?: boolean;
  /** Phone: the button takes the 44 px touch floor. */
  touch?: boolean;
  /** Inside a card of its own (the phone's seat card) rather than as a band under a header. */
  framed?: boolean;
};

export function SeatRecoveryAlarm(props: SeatRecoveryAlarmProps) {
  return seatRecoveryLost(props.alarm) ? <SeatRecoveryAlarmBody {...props} /> : null;
}

function SeatRecoveryAlarmBody({ alarm, onReplace, opening = false, touch = false, framed = false }: SeatRecoveryAlarmProps) {
  const { locale, t } = useLocale();
  /* Zero before the first client frame: the dates then read against the alarm's own day. */
  const seconds = useNowSeconds();
  const now = seconds ? seconds * 1000 : Date.parse(alarm.since);
  const copy = seatRecoveryAlarmCopy(alarm, t, locale, now);
  return (
    <div
      role="alert"
      data-seat-recovery-alarm={alarm.kind}
      data-seat-recovery-role={alarm.role}
      className={`flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 bg-warning-soft px-3 py-2 text-ui text-warning ${framed ? "basis-full rounded-[8px] border border-border" : "border-b border-border"}`}
    >
      <div className="flex min-w-0 flex-1 basis-[15rem] flex-col gap-0.5">
        <strong data-seat-recovery-title="" className="font-semibold">{copy.title}</strong>
        {copy.lines.map((line) => <span key={line} data-seat-recovery-line="">{line}</span>)}
      </div>
      {copy.action && onReplace ? (
        <button type="button" data-seat-recovery-action="replace" onClick={() => onReplace()} disabled={opening} title={copy.action.hint}
          className={`inline-flex ${touch ? "min-h-11" : "h-8"} shrink-0 items-center gap-1.5 rounded-control border border-border bg-card px-3 text-ui font-semibold text-primary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60`}>
          {opening ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden />}
          {copy.action.label}
        </button>
      ) : null}
    </div>
  );
}
