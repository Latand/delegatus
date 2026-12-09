"use client";

import { Filter } from "lucide-react";
import { useEffect, useState } from "react";

import { ChevronRight, X } from "@/components/icons";
import type { DecisionTab } from "@/components/decisions/DecisionColumn";
import { DecisionOriginProvider } from "@/components/decisions/decisionOrigin";
import { MobileSheet } from "@/components/mobile/MobileSheet";
import { BAR_PRESSED } from "@/components/ProjectBar";
import { fmtAgeSeconds } from "@/components/utils";
import type { AttentionNotice } from "@/lib/attention/types";
import { useLocale } from "@/lib/i18n";

import { LegatusColumn, useLegatusOrigin } from "./LegatusScreen";

/*
 * The phone's ⚠ (docs/design/legatus/build-plan.md, slice 4, variant 2): the
 * Legatus column as a sheet, «Needs you N» over every project's forms, its
 * reports and «Answered for you»; the board's «only who waits for me» filter
 * keeps its switch in the sheet's head. «Needs you» holds forms alone
 * (operator, 2026-12-04): an agent's notices to the operator have their own
 * bar button and their own sheet (`MobileNoticesSheet`).
 */

/** One notice as the sheet draws it: the host names its target. */
export interface MobileNoticeRow {
  notice: AttentionNotice;
  /** The target's own name (a conversation's title, a lane's task), or its
      kind when the board holds no row for it. */
  target: string;
  /** Who asked, in the operator's words. */
  by: string;
}

const ROW = "flex min-h-11 w-full items-center gap-3 px-4 py-1.5 text-left active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40";
const META = "flex items-center gap-[5px] overflow-hidden text-label font-medium tabular-nums text-muted";
const SEP = <span aria-hidden className="shrink-0 opacity-60">·</span>;
const NO_NOTICES: readonly MobileNoticeRow[] = [];

export function NoticeRow({ row, now, onOpen, onClear }: { row: MobileNoticeRow; now: number; onOpen?: () => void; onClear?: () => void }) {
  const { t } = useLocale();
  const asked = Date.parse(row.notice.createdAt);
  const age = Number.isFinite(asked) ? fmtAgeSeconds(Math.max(0, now - asked / 1000)) : null;
  const Tag = onOpen ? "button" : "div";
  return (
    <div className="flex min-w-0 items-center" data-mobile2-notice-row={row.notice.id}>
      <Tag
        {...(onOpen ? { type: "button" as const, onClick: onOpen, "aria-label": t("notices.open", { title: row.target }) } : {})}
        data-mobile2-notice-open={onOpen ? row.notice.target.kind : undefined}
        className={`${ROW} min-w-0 flex-1`}
      >
        <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-accent" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="min-w-0 truncate text-body font-semibold leading-[1.25] text-primary">{row.notice.reason}</span>
          <span className={META}>
            <span className="min-w-0 truncate">{row.target}</span>
            {SEP}
            <span className="shrink-0">{row.by}</span>
            {age ? <>{SEP}<span className="shrink-0">{age}</span></> : null}
          </span>
        </span>
        {onOpen ? <ChevronRight className="h-[18px] w-[18px] shrink-0 text-muted" aria-hidden /> : null}
      </Tag>
      {onClear ? (
        <button
          type="button"
          data-mobile2-notice-clear={row.notice.id}
          aria-label={t("notices.clear")}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-[8px] text-muted active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
          onClick={onClear}
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

export interface MobileNoticesSheetProps {
  /** Epoch seconds the notice ages are measured from. */
  now: number;
  onClose: () => void;
  notices?: readonly MobileNoticeRow[];
  onOpenNotice?: (notice: AttentionNotice) => void;
  onClearNotice?: (id: string) => void;
  /** Called with the notices the sheet showed, so the bar's dot goes out. */
  onNoticesSeen?: (ids: readonly string[]) => void;
}

/** The agents' notices on the phone (docs/design/needs-attention.md §6): a
    sheet of their own, opened from the bar's notices button. A tap goes where
    a notice points; × clears it on this phone. */
export function MobileNoticesSheet({ now, onClose, notices = NO_NOTICES, onOpenNotice, onClearNotice, onNoticesSeen }: MobileNoticesSheetProps) {
  const { t } = useLocale();
  const shownNotices = notices.map((row) => row.notice.id).join("\n");
  useEffect(() => {
    if (shownNotices) onNoticesSeen?.(shownNotices.split("\n"));
  }, [shownNotices, onNoticesSeen]);
  return (
    <MobileSheet name="notices" title={t("notices.title")} onClose={onClose}>
      <div className="flex flex-col" data-mobile2-notices={notices.length}>
        {notices.length ? notices.map((row) => (
          <NoticeRow
            key={row.notice.id}
            row={row}
            now={now}
            onOpen={onOpenNotice ? () => onOpenNotice(row.notice) : undefined}
            onClear={onClearNotice ? () => onClearNotice(row.notice.id) : undefined}
          />
        )) : <p data-mobile2-notices-empty="" className="m-0 px-4 py-3 text-body text-muted">{t("notices.empty")}</p>}
      </div>
    </MobileSheet>
  );
}

export interface LegatusNeedsSheetProps {
  /** The Legatus service project, for its reports; null before Legatus has an identity. */
  legatusProject: string | null;
  /** The header's «Needs you» number. */
  count: number;
  projectDisplayNames: Readonly<Record<string, string>>;
  onClose: () => void;
  filterActive?: boolean;
  onToggleFilter?: () => void;
}

export function LegatusNeedsSheet({ legatusProject, count, projectDisplayNames, onClose, filterActive = false, onToggleFilter }: LegatusNeedsSheetProps) {
  const { t } = useLocale();
  const origin = useLegatusOrigin(projectDisplayNames);
  const [tab, setTab] = useState<DecisionTab>("decisions");
  return (
    <MobileSheet
      name="attention"
      title={t("decisions.tab")}
      /* The column's own tab names it with its count, directly below: the head does not say it twice. */
      titleHidden
      onClose={onClose}
      expandable
      extra={onToggleFilter ? (
        <button
          type="button"
          data-attention-filter=""
          className={`inline-flex min-h-11 w-11 shrink-0 items-center justify-center rounded-[8px] border active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${filterActive ? BAR_PRESSED : "border-transparent text-muted"}`}
          aria-pressed={filterActive}
          title={filterActive ? t("attention.filterOffTouch") : t("attention.filterOnTouch")}
          aria-label={filterActive ? t("attention.filterOffTouch") : t("attention.filterOnTouch")}
          onClick={onToggleFilter}
        >
          <Filter className="h-[18px] w-[18px]" aria-hidden />
        </button>
      ) : undefined}
    >
      <DecisionOriginProvider value={origin}>
        <div data-legatus-sheet="" className="flex min-h-[50dvh] flex-col">
          <LegatusColumn project={legatusProject} tab={tab} onTab={setTab} count={count} touch />
        </div>
      </DecisionOriginProvider>
    </MobileSheet>
  );
}
