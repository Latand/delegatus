"use client";

import { Bot, RefreshCw } from "lucide-react";
import { useState } from "react";

import { ChevronRight } from "@/components/icons";
import { stoppedForText } from "@/components/pipelines/stoppedAge";
import { fmtAge } from "@/components/utils";
import { BOARD_CLOCK_MS, useNowSeconds } from "@/hooks/useNowSeconds";
import type { MobileAttentionEntry } from "@/components/attention/attentionQueue";
import { attentionEntryProject } from "@/components/attention/attentionQueue";
import { needsYouEntrySince, needsYouRowText, needsYouSubject } from "@/components/attention/needsYouPanel";
import { NeedsYouAskText } from "@/components/attention/NeedsYouAskText";
import { PermissionActions } from "@/components/attention/PermissionActions";
import { laneWaitRaw, laneWaitReason } from "@/components/attention/waitReason";
import { useDecisionOrigin } from "@/components/decisions/decisionOrigin";
import { WaitCard, type DismissWait } from "@/components/decisions/WaitCard";
import { useLocale } from "@/lib/i18n";

/*
 * The waits in «Needs you» that are not forms (docs/design/legatus/build-plan.md,
 * slices 1 and 4): until slice 9 hands seatless projects to Legatus, a lane or
 * a conversation of a project with no seat that waits on the operator, and the
 * update decision, still count in the header. They are listed after the forms
 * in the same column, so the column holds as many rows as the header counts.
 * One that asks (a question, a permission, the update) is a row that opens its
 * card. A stopped lane and a failed launch ask nothing that can be answered
 * here: each is a short card with its raw words under «Details» and one touch
 * that takes it off the list (`WaitCard`).
 */

/** The entries the decisions read does not list: everything but forms. */
export function nonFormWaits(entries: readonly MobileAttentionEntry[]): MobileAttentionEntry[] {
  return entries.filter((entry) => entry.kind !== "prototype" && entry.kind !== "secret-request");
}

const MARK = { conversation: Bot, update: RefreshCw } as const;

/** An entry that stopped rather than asked: it draws as the short card. */
function stoppedWait(entry: MobileAttentionEntry): entry is Extract<MobileAttentionEntry, { kind: "pipeline" | "conversation" }> {
  return entry.kind === "pipeline" || (entry.kind === "conversation" && entry.item.reason.kind === "launch");
}

function StoppedWaitCard({ entry, where, nowMs, onOpen, onDismiss, touch }: {
  entry: Extract<MobileAttentionEntry, { kind: "pipeline" | "conversation" }>;
  where: string | null; nowMs: number; onOpen: () => void; onDismiss?: DismissWait; touch: boolean;
}) {
  const { t, locale } = useLocale();
  const [open, setOpen] = useState(false);
  const { title, question } = needsYouRowText(t, entry);
  const since = needsYouEntrySince(entry);
  const reason = entry.kind === "pipeline" ? laneWaitReason(t, locale, entry.row.pipeline, nowMs) : t("needs.why.launch");
  const raw = entry.kind === "pipeline" ? laneWaitRaw(entry.row.pipeline) : entry.item.reason.header ?? "";
  return (
    <WaitCard
      data-legatus-wait={entry.kind}
      data-legatus-wait-id={entry.id}
      reason={reason}
      where={where}
      age={since === null ? null : entry.kind === "pipeline" ? stoppedForText(t, locale, since * 1000, nowMs) : fmtAge(since)}
      open={open}
      onToggle={() => setOpen((held) => !held)}
      onDismiss={onDismiss ? () => onDismiss(needsYouSubject(entry), title) : undefined}
      touch={touch}
    >
      <button type="button" data-wait-open="" onClick={onOpen}
        className={`flex w-full min-w-0 items-center gap-1 rounded-control text-left text-ui font-semibold text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${touch ? "min-h-11" : "min-h-9"}`}>
        <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
        <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />
      </button>
      {question ? <p data-needs-you-question="" className="m-0 whitespace-pre-line text-ui text-primary [overflow-wrap:anywhere]">{question}</p> : null}
      {raw && raw !== question ? <p data-wait-raw="" className="m-0 whitespace-pre-wrap text-label text-secondary [overflow-wrap:anywhere]">{raw}</p> : null}
    </WaitCard>
  );
}

export function NeedsYouWaitRows({ entries, onOpen, onDismiss, touch = false }: { entries: readonly MobileAttentionEntry[]; onOpen: (entry: MobileAttentionEntry) => void; onDismiss?: DismissWait; touch?: boolean }) {
  const { t } = useLocale();
  const origin = useDecisionOrigin();
  const nowSeconds = useNowSeconds(BOARD_CLOCK_MS);
  return (
    <>
      {entries.map((entry) => {
        if (entry.kind === "prototype" || entry.kind === "secret-request") return null;
        const project = attentionEntryProject(entry);
        const where = project && origin ? origin.projectName(project) : null;
        if (stoppedWait(entry)) return <StoppedWaitCard key={entry.id} entry={entry} where={where} nowMs={nowSeconds * 1000} onOpen={() => onOpen(entry)} onDismiss={onDismiss} touch={touch} />;
        const text = needsYouRowText(t, entry);
        const Mark = MARK[entry.kind];
        /* How long it has waited. */
        const since = needsYouEntrySince(entry);
        /* A structured tool permission is answered right here, Allow once or Deny (#2215), as on the panel these rows replace. */
        const permission = entry.kind === "conversation" && entry.item.reason.kind === "permission" && entry.item.file.pendingPermission ? entry.item.file : null;
        const row = (
          <button
            key={entry.id}
            type="button"
            data-legatus-wait={entry.kind}
            data-legatus-wait-id={entry.id}
            {...(entry.kind === "conversation" ? { "data-attention-row": entry.id } : {})}
            onClick={() => onOpen(entry)}
            className="flex min-h-11 w-full min-w-0 shrink-0 items-center gap-2 rounded-surface border border-border bg-card px-3 text-left hover:border-accent/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <Mark className="h-4 w-4 shrink-0 text-accent" aria-hidden />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-2">
              <span className="flex min-w-0 items-center gap-1 text-label text-muted">
                {where ? <span className="min-w-0 shrink truncate">{where} ·</span> : null}
                <span data-legatus-wait-label="" className="min-w-0 truncate">{text.label}</span>
                {since !== null ? <span data-attention-age="" className="shrink-0">· {fmtAge(since)}</span> : null}
              </span>
              <span className="min-w-0 truncate text-ui font-semibold text-primary">{text.title}</span>
              {/* What it asks, whole, in the words the old panel used: the question, its choices and what to do. */}
              <NeedsYouAskText ask={{ question: text.question, options: text.options, recommended: text.recommended, sentence: text.line }} size={touch ? "touch" : "panel"} />
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          </button>
        );
        return permission ? (
          <div key={entry.id} data-legatus-wait-permission="" className="flex min-w-0 shrink-0 flex-col gap-1.5">
            {row}
            <PermissionActions file={permission} size={touch ? "touch" : "compact"} />
          </div>
        ) : row;
      })}
    </>
  );
}
