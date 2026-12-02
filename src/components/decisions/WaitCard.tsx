"use client";

import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode, type RefObject } from "react";

import { layerDismissal, sendDismissal } from "@/components/attention/dismissalOverlay";
import { showReceipt } from "@/components/mobile/MobileReceipt";
import type { DismissalSubjectRequest, DismissalTarget } from "@/lib/attention/dismissalTypes";
import { useLocale } from "@/lib/i18n";

/*
 * The short card of «Needs you» (docs/design/needs-attention.md §5.1): a
 * stopped lane, a failed launch or a secret request in two lines, the reason
 * in plain words over the project, with everything else under «Details». Its
 * one action takes it off the list through the needs-you dismissal; the lane
 * or the request behind it is untouched, and Undo is the same request again.
 */

/** Takes a card off the list. `name` is the card's own words, for a lane that moved meanwhile. */
export type DismissWait = (subject: DismissalSubjectRequest, name: string) => void;

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40";
const ACTION = `shrink-0 rounded-control px-3 text-ui font-semibold text-accent hover:bg-accent-soft [@media(pointer:coarse)]:min-h-11 ${FOCUS}`;

export function WaitCard({ reason, clip = false, where, age, open, onToggle, onDismiss, touch = false, toggleId, children, ...data }: {
  reason: string;
  /** The reason is the asker's own sentence: it keeps to its line, whole under «Details». */
  clip?: boolean;
  /** The project, in the list that holds every project's cards. */
  where: string | null;
  age?: string | null;
  open: boolean;
  onToggle: () => void;
  onDismiss?: () => void;
  touch?: boolean;
  /** The list's own handle on the row, which takes the focus back when its form folds. */
  toggleId?: string;
  /** What «Details» shows; absent where opening turns the card into its form. */
  children?: ReactNode;
} & { [data: `data-${string}`]: string | undefined }) {
  const { t } = useLocale();
  return (
    <div {...data} data-wait-card="" className="flex min-w-0 shrink-0 flex-col rounded-surface border border-border bg-card">
      <div className="flex min-w-0 items-stretch">
        <button
          type="button"
          data-wait-details=""
          data-decision-row={toggleId}
          aria-expanded={open}
          onClick={onToggle}
          className={`group flex min-h-11 min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-surface py-2 pl-3 text-left ${FOCUS}`}
        >
          <span data-wait-reason="" className={`block w-full text-ui font-semibold text-primary ${clip ? "truncate" : "[overflow-wrap:anywhere]"}`}>{reason}</span>
          <span className="flex w-full min-w-0 items-start gap-2 text-label text-muted">
            {where || age ? (
              /* One line: the age gives way whole before the project's name is cut. */
              <span className="flex h-[1lh] min-w-0 flex-1 flex-wrap gap-x-1 overflow-hidden">
                {where ? <span data-wait-project="" className="max-w-full truncate">{where}</span> : null}
                {age ? <span data-attention-age="" className="shrink-0">{where ? "· " : ""}{age}</span> : null}
              </span>
            ) : null}
            <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 font-semibold group-hover:text-primary">
              {t("secretRequest.details")}<ChevronDown className={`h-3.5 w-3.5 ${open ? "rotate-180" : ""}`} aria-hidden />
            </span>
          </span>
        </button>
        {onDismiss ? <DismissButton name={[reason, where].filter(Boolean).join(", ")} onDismiss={onDismiss} touch={touch} /> : null}
      </div>
      {open && children ? <div data-wait-detail="" className="flex min-w-0 flex-col gap-2 border-t border-border px-3 py-2">{children}</div> : null}
    </div>
  );
}

/** «Прибрати»: the card's one action, as tall as the card, at least 44 px on touch. */
export function DismissButton({ name, onDismiss, touch = false }: { name: string; onDismiss: () => void; touch?: boolean }) {
  const { t } = useLocale();
  return (
    <button type="button" data-wait-dismiss="" aria-label={`${t("needs.row.dismiss")}: ${name}`} onClick={onDismiss}
      className={`${ACTION} ${touch ? "min-h-11" : "min-h-9"}`}>
      {t("needs.row.dismiss")}
    </button>
  );
}

const UNDO_MS = 6_000;

/**
 * One touch off the list, with a short Undo: the phone's receipt, and on the
 * desktop a line under the list, so no card moves when it comes or goes.
 */
export function useWaitDismissal(listRef: RefObject<HTMLElement | null>, touch: boolean): { dismiss: DismissWait; line: ReactNode } {
  const { t } = useLocale();
  const [said, setSaid] = useState<{ text: string; undo: (() => void) | null; error?: true } | null>(null);
  useEffect(() => {
    if (!said) return;
    const timer = window.setTimeout(() => setSaid(null), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [said]);
  const say = useCallback((text: string, undo: (() => void) | null, error?: true) => {
    if (touch) showReceipt(text, undo ? { kind: "undo", run: undo } : null, error ? { error } : undefined);
    else setSaid({ text, undo, ...(error ? { error } : {}) });
  }, [touch]);
  const dismiss = useCallback<DismissWait>((subject, name) => {
    const surface = touch ? "phone" : "desktop";
    const target: DismissalTarget = subject.kind === "report" ? { kind: "subjects", subjects: [subject] } : subject;
    /* The pressed button leaves with its card: the next card's takes the focus. */
    const buttons = () => [...listRef.current?.querySelectorAll<HTMLElement>("[data-wait-dismiss]") ?? []];
    const at = buttons().findIndex((button) => button === document.activeElement);
    const sent = sendDismissal(target, [subject], { surface });
    say(t("needs.row.gone"), () => {
      layerDismissal([subject], null, true);
      setSaid(null);
      /* After the answer to the first request, so the two never cross. */
      void sent.then((first) => first.ok ? sendDismissal(target, [subject], { undo: true, surface }) : null)
        .then((result) => { if (result && !result.ok) say(t("needs.row.undoFailed"), null, true); });
    });
    if (at >= 0) requestAnimationFrame(() => { const left = buttons(); left[Math.min(at, left.length - 1)]?.focus({ preventScroll: true }); });
    void sent.then((result) => {
      if (!result.ok) say(t("needs.row.failed"), null, true);
      else if (result.outcome.changed?.length) say(t("needs.changedReceipt", { title: name }), null);
    });
  }, [listRef, say, t, touch]);
  const line = said ? (
    <div role={said.error ? "alert" : "status"} data-wait-said="" className={`flex min-h-11 shrink-0 items-center gap-2 border-t border-border bg-card pl-4 pr-2 text-ui ${said.error ? "text-danger" : "text-primary"}`}>
      <span className="min-w-0 flex-1">{said.text}</span>
      {said.undo ? <button type="button" data-wait-undo="" onClick={said.undo} className={`${ACTION} min-h-9`}>{t("needs.undo")}</button> : null}
    </div>
  ) : null;
  return { dismiss, line };
}
