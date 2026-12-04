"use client";

import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

/*
 * The short card of «Needs you» (docs/design/needs-attention.md §5.1): a
 * secret request in two lines, what it asks the secret for over the project.
 * Opening it turns the card into its entry form.
 */

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40";

export function WaitCard({ reason, clip = false, where, age, open, onToggle, toggleId, children, ...data }: {
  reason: string;
  /** The reason is the asker's own sentence: it keeps to its line, whole once the card opens. */
  clip?: boolean;
  /** The project, in the list that holds every project's cards. */
  where: string | null;
  age?: string | null;
  open: boolean;
  onToggle: () => void;
  /** The list's own handle on the row, which takes the focus back when its form folds. */
  toggleId?: string;
  /** What «Details» shows; absent where opening turns the card into its form. */
  children?: ReactNode;
} & { [data: `data-${string}`]: string | undefined }) {
  const { t } = useLocale();
  return (
    <div {...data} data-wait-card="" className="flex min-w-0 shrink-0 flex-col rounded-surface border border-border bg-card">
      <button
        type="button"
        data-wait-details=""
        data-decision-row={toggleId}
        aria-expanded={open}
        onClick={onToggle}
        className={`group flex min-h-11 min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-surface px-3 py-2 text-left ${FOCUS}`}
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
      {open && children ? <div data-wait-detail="" className="flex min-w-0 flex-col gap-2 border-t border-border px-3 py-2">{children}</div> : null}
    </div>
  );
}
