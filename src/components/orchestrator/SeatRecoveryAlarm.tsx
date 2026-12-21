"use client";

import { useEffect, useId, useState } from "react";
import { LoaderCircle, MessageSquareText, RefreshCw } from "lucide-react";

import { operatorMessageCopy, reviewCopy } from "@/components/conversation/operatorMessageCopy";
import { roleNameById } from "@/components/builderCopy";
import { useNowSeconds } from "@/hooks/useNowSeconds";
import { useLocale } from "@/lib/i18n";
import {
  parseSeatUnconfirmedMessages,
  seatRecoveryAlarmCopy,
  seatRecoveryAlarmTime,
  type SeatRecoveryAlarmView,
  type SeatUnconfirmedMessagesView,
} from "@/lib/orchestrator/seatRecoveryAlarm";

type ReviewRead = { kind: "loading" } | { kind: "failed" } | { kind: "read"; view: SeatUnconfirmedMessagesView };

/**
 * The standing alarm for a seat whose recovery is blocked: who is silent and
 * since when, what that means for the messages sent to it, and the one action
 * that helps, drawn beside the words. The wording is the server's evidence
 * rendered by `seatRecoveryAlarmCopy`; this component adds nothing to it.
 *
 * «Replace» opens the seat's own rotate draft, so the operator still confirms
 * it and the server still checks the incumbent's epoch. «Review messages»
 * opens, under the words, the very messages the count is kept from: when each
 * was admitted, who sent it and its opening words. The operator can
 * acknowledge each operation there and refresh the seat's count.
 */
type SeatRecoveryAlarmProps = {
  alarm: SeatRecoveryAlarmView;
  /** The seat's project key: the review reads this seat's messages. */
  project: string;
  /** Opens the replace draft for this seat. Absent: no replace button is drawn. */
  onReplace?: () => void;
  /** Opens the seat's conversation from the review. Absent: the review offers no link. */
  onOpenConversation?: (from: HTMLElement) => void;
  /** Refreshes the seat status that supplies the alarm. */
  onAcknowledged: () => Promise<void>;
  /** The replace draft is opening. */
  opening?: boolean;
  /** Phone: the buttons take the 44 px touch floor. */
  touch?: boolean;
  /** Inside a card of its own (the phone's seat card) rather than as a band under a header. */
  framed?: boolean;
};

export function SeatRecoveryAlarm(props: SeatRecoveryAlarmProps) {
  const { project, alarm } = props;
  return <SeatRecoveryAlarmBody key={JSON.stringify([project, alarm.conversationId, alarm.seatEpoch])} {...props} />;
}

function SeatRecoveryAlarmBody({ alarm, project, onReplace, onOpenConversation, onAcknowledged, opening = false, touch = false, framed = false }: SeatRecoveryAlarmProps) {
  const { locale, t } = useLocale();
  /* Zero before the first client frame: the dates then read against the alarm's own day. */
  const seconds = useNowSeconds();
  const now = seconds ? seconds * 1000 : Date.parse(alarm.since);
  const copy = seatRecoveryAlarmCopy(alarm, t, locale, now);
  const [reviewing, setReviewing] = useState(false);
  const [read, setRead] = useState<ReviewRead>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [acknowledging, setAcknowledging] = useState<string | null>(null);
  const [acknowledgeFailed, setAcknowledgeFailed] = useState<string | null>(null);
  const listId = useId();
  const reviewUrl = `/api/orchestrator/seat/unconfirmed?project=${encodeURIComponent(project)}`;
  useEffect(() => {
    if (!reviewing) return;
    const controller = new AbortController();
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- each opening of the review reads afresh */
    setRead({ kind: "loading" });
    void (async () => {
      try {
        const response = await fetch(reviewUrl, { cache: "no-store", signal: controller.signal });
        const view = response.ok ? parseSeatUnconfirmedMessages(await response.json()) : null;
        if (controller.signal.aborted) return;
        /* The answer must be for the seat this alarm stands for; another one's messages are never shown under it. */
        setRead(view && view.conversationId === alarm.conversationId && view.seatEpoch === alarm.seatEpoch ? { kind: "read", view } : { kind: "failed" });
      } catch {
        if (!controller.signal.aborted) setRead({ kind: "failed" });
      }
    })();
    return () => controller.abort();
  }, [reviewing, attempt, reviewUrl, alarm.conversationId, alarm.seatEpoch]);
  async function acknowledge(operationId: string) {
    setAcknowledging(operationId);
    setAcknowledgeFailed(null);
    try {
      const { conversationId, seatEpoch } = alarm;
      const response = await fetch(reviewUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId, seatEpoch, operationId }),
      });
      if (!response.ok) {
        setAcknowledgeFailed(operationId);
        return;
      }
      setRead({ kind: "loading" });
      setAttempt(value => value + 1);
      await onAcknowledged();
    } catch { setAcknowledgeFailed(operationId); }
    finally { setAcknowledging(null); }
  }
  const button = `inline-flex ${touch ? "min-h-11" : "h-8"} shrink-0 items-center gap-1.5 rounded-control border border-border bg-card px-3 text-ui font-semibold text-primary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60`;
  const replace = copy.action.kind === "replace" ? onReplace : undefined;
  return (
    <div
      role="alert"
      data-seat-recovery-alarm={alarm.kind}
      data-seat-recovery-role={alarm.role}
      {...(alarm.recovered ? { "data-seat-recovery-recovered": "" } : {})}
      className={`flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 bg-warning-soft px-3 py-2 text-ui text-warning ${framed ? "basis-full rounded-[8px] border border-border" : "border-b border-border"}`}
    >
      <div className="flex min-w-0 flex-1 basis-[15rem] flex-col gap-0.5">
        <strong data-seat-recovery-title="" className="font-semibold">{copy.title}</strong>
        {copy.lines.map((line) => <span key={line} data-seat-recovery-line="">{line}</span>)}
      </div>
      {copy.action.kind === "replace" ? (replace ? (
        <button type="button" data-seat-recovery-action="replace" onClick={() => replace()} disabled={opening} title={copy.action.hint} className={button}>
          {opening ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden />}
          {copy.action.label}
        </button>
      ) : null) : (
        <button
          type="button"
          data-seat-recovery-action="review"
          aria-expanded={reviewing}
          aria-controls={listId}
          onClick={() => setReviewing((open) => !open)}
          title={copy.action.hint}
          className={button}
        >
          <MessageSquareText className="h-3.5 w-3.5" aria-hidden />
          {copy.action.label}
        </button>
      )}
      {reviewing ? (
        <div id={listId} data-seat-unconfirmed-review={read.kind} className="flex basis-full flex-col gap-1.5 text-secondary">
          {read.kind === "loading" ? (
            <span className="inline-flex items-center gap-1.5"><LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden />{t("seatAlarm.list.loading")}</span>
          ) : read.kind === "failed" ? (
            <span className="flex flex-wrap items-center gap-2">
              <span data-seat-unconfirmed-failed="">{t("seatAlarm.list.failed")}</span>
              <button type="button" data-seat-unconfirmed-retry="" onClick={() => setAttempt((value) => value + 1)} className={button}>{t("keys.retry")}</button>
            </span>
          ) : (
            <>
              <strong className="font-semibold text-primary">{read.view.unconfirmedListed === undefined ? t("seatAlarm.list.title") : reviewCopy(locale, read.view.unconfirmedListed)}</strong>
              {read.view.rows.length ? (
                <ol className="flex flex-col gap-1.5" data-seat-unconfirmed-list="">
                  {read.view.rows.map((row) => (
                    <li key={row.operationId} data-seat-unconfirmed-row={row.operationId}
                      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-[8px] border border-border bg-card px-2.5 py-1.5">
                      <div className="flex min-w-0 flex-1 basis-32 flex-col gap-0.5">
                        <span className="text-label text-muted">
                          {[
                            seatRecoveryAlarmTime(row.admittedAt, locale, now),
                            row.sender.kind === "operator" ? t("seatAlarm.list.fromYou")
                              : t("seatAlarm.list.fromAgent", { role: row.sender.role ? roleNameById(t, row.sender.role) : t("seatAlarm.list.agent") }),
                            row.delivery ? Object.values(operatorMessageCopy(locale, row.delivery)).filter(Boolean).join(" · ")
                              : t(row.settled ? "seatAlarm.list.ended" : "seatAlarm.list.open"),
                          ].join(" · ")}
                        </span>
                        <span data-seat-unconfirmed-text="" className="whitespace-pre-wrap break-words text-primary">
                          {row.text || t("seatAlarm.list.noText")}
                          {row.images ? ` ${t("seatAlarm.list.images", { count: row.images })}` : ""}
                        </span>
                      </div>
                      <button type="button" data-seat-unconfirmed-acknowledge=""
                        onClick={() => void acknowledge(row.operationId)} disabled={acknowledging !== null} className={button}>
                        {acknowledging === row.operationId ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
                        {t("seatAlarm.list.acknowledge")}
                      </button>
                      {acknowledgeFailed === row.operationId ? <span role="status" className="basis-full">{t("seatAlarm.list.acknowledgeFailed")}</span> : null}
                    </li>
                  ))}
                </ol>
              ) : <span data-seat-unconfirmed-empty="">{t("seatAlarm.list.empty")}</span>}
              {read.view.notListed ? <span data-seat-unconfirmed-not-listed="">{t("seatAlarm.list.notListed", { count: read.view.notListed })}</span> : null}
              {read.view.notKept ? <span data-seat-unconfirmed-not-kept="">{t("seatAlarm.list.notKept", { count: read.view.notKept })}</span> : null}
            </>
          )}
          {onOpenConversation ? (
            <button type="button" data-seat-unconfirmed-conversation="" onClick={(event) => onOpenConversation(event.currentTarget)}
              className={`${button} self-start`}>
              {t("seatAlarm.list.openConversation")}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
