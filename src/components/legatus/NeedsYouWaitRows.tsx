"use client";

import { Bot, GitBranch, RefreshCw } from "lucide-react";

import { ChevronRight } from "@/components/icons";
import type { MobileAttentionEntry } from "@/components/attention/attentionQueue";
import { attentionEntryProject } from "@/components/attention/attentionQueue";
import { needsYouRowText } from "@/components/attention/needsYouPanel";
import { NeedsYouAskText } from "@/components/attention/NeedsYouAskText";
import { useDecisionOrigin } from "@/components/decisions/decisionOrigin";
import { useLocale } from "@/lib/i18n";

/*
 * The waits in «Needs you» that are not forms (docs/design/legatus/build-plan.md,
 * slices 1 and 4): until slice 9 hands seatless projects to Legatus, a lane or
 * a conversation of a project with no seat that waits on the operator, and the
 * update decision, still count in the header. They are listed after the forms
 * in the same column, each a row that opens its card, so the column holds as
 * many rows as the header counts.
 */

/** The entries the decisions read does not list: everything but forms. */
export function nonFormWaits(entries: readonly MobileAttentionEntry[]): MobileAttentionEntry[] {
  return entries.filter((entry) => entry.kind !== "prototype" && entry.kind !== "secret-request");
}

const MARK = { conversation: Bot, pipeline: GitBranch, update: RefreshCw } as const;

export function NeedsYouWaitRows({ entries, onOpen, touch = false }: { entries: readonly MobileAttentionEntry[]; onOpen: (entry: MobileAttentionEntry) => void; touch?: boolean }) {
  const { t } = useLocale();
  const origin = useDecisionOrigin();
  return (
    <>
      {entries.map((entry) => {
        if (entry.kind === "prototype" || entry.kind === "secret-request") return null;
        const text = needsYouRowText(t, entry);
        const project = attentionEntryProject(entry);
        const where = project && origin ? origin.projectName(project) : null;
        const Mark = MARK[entry.kind];
        return (
          <button
            key={entry.id}
            type="button"
            data-legatus-wait={entry.kind}
            data-legatus-wait-id={entry.id}
            onClick={() => onOpen(entry)}
            className="flex min-h-11 w-full min-w-0 shrink-0 items-center gap-2 rounded-surface border border-border bg-card px-3 text-left hover:border-accent/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <Mark className="h-4 w-4 shrink-0 text-accent" aria-hidden />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-2">
              <span className="flex min-w-0 items-center gap-1 text-label text-muted">
                {where ? <span className="min-w-0 shrink truncate">{where} ·</span> : null}
                <span data-legatus-wait-label="" className="min-w-0 truncate">{text.label}</span>
              </span>
              <span className="min-w-0 truncate text-ui font-semibold text-primary">{text.title}</span>
              {/* What it asks, whole, in the words the old panel used: the question, its choices and what to do. */}
              <NeedsYouAskText ask={{ question: text.question, options: text.options, recommended: text.recommended, sentence: text.line }} size={touch ? "touch" : "panel"} />
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          </button>
        );
      })}
    </>
  );
}
