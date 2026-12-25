"use client";

import { CalendarRange } from "lucide-react";
import { useId, useRef, useState } from "react";

import type { Locale, MessageKey, TFunction } from "@/lib/i18n";

import { RING } from "./controls";
import { datesLabel } from "./format";
import { clampDates, RANGE_PRESETS, validDate, type PageRange } from "./pageParams";

/*
 * The period of the whole page: five usual ones and any two dates. The dates
 * open as a line of the header, over nothing, and apply as soon as both are
 * valid; a span over a year keeps its end and starts a year before it, as the
 * server would clamp it.
 */

const LABELS: Record<(typeof RANGE_PRESETS)[number], MessageKey> = {
  today: "activity.range.today", "7d": "activity.range.7d", "30d": "activity.range.30d", "90d": "activity.range.90d", "365d": "activityPage.year",
};
export const presetLabel = (preset: (typeof RANGE_PRESETS)[number], t: TFunction) => t(LABELS[preset]);

export function PeriodControl({ range, shown, today, onChange, locale, t }: {
  range: PageRange;
  /** The dates the page is drawing, to start the fields from. */
  shown: { from: string; to: string } | null;
  /** Today in the page's zone: the last date a field offers. */
  today: string | null;
  onChange(range: PageRange): void;
  locale: Locale;
  t: TFunction;
}) {
  const opener = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({ from: "", to: "" });
  const fields = useId();
  const custom = range.preset === null;

  const apply = (next: { from: string; to: string }) => {
    if (!validDate(next.from) || !validDate(next.to)) { setDraft(next); return; }
    const dates = clampDates(next.from, next.to);
    setDraft(dates);
    onChange({ preset: null, ...dates });
  };
  const choice = (selected: boolean) => `h-8 rounded-[6px] px-3 text-body font-semibold whitespace-nowrap max-sm:h-11 max-sm:flex-auto max-sm:px-1.5 max-[359px]:px-0.5 min-[360px]:min-w-11 ${RING} ${selected ? "bg-raised text-primary shadow-1" : "text-secondary hover:text-primary"}`;

  return (
    <>
      <div role="group" aria-label={t("activity.rangeAria")} className="ml-auto flex rounded-control bg-sunken p-0.5 max-sm:ml-0 max-sm:w-full" data-activity-range={open ? "open" : "closed"}>
        {RANGE_PRESETS.map((preset) => (
          <button key={preset} type="button" aria-pressed={range.preset === preset} onClick={() => { setOpen(false); onChange({ preset }); }} className={choice(range.preset === preset)} data-activity-option={preset}>
            {presetLabel(preset, t)}
          </button>
        ))}
        <button
          ref={opener}
          type="button"
          aria-pressed={custom}
          aria-expanded={open}
          aria-controls={open ? fields : undefined}
          aria-label={custom ? `${t("activity.range.dialog")}: ${datesLabel(range.from, range.to, locale)}` : t("activity.range.dialog")}
          title={t("activity.range.dialog")}
          onClick={() => { setDraft(custom ? { from: range.from, to: range.to } : shown ?? { from: "", to: "" }); setOpen(!open); }}
          className={`${choice(custom)} inline-flex items-center justify-center gap-1.5`}
          data-activity-option="custom"
        >
          <CalendarRange className="h-4 w-4 shrink-0" aria-hidden />
          {custom ? <span className="max-sm:hidden">{datesLabel(range.from, range.to, locale)}</span> : null}
        </button>
      </div>
      {open ? (
        <div
          id={fields}
          role="group"
          aria-label={t("activity.range.dialog")}
          onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setOpen(false); opener.current?.focus(); } }}
          className="flex basis-full justify-end gap-4 max-sm:gap-3"
          data-activity-dates=""
        >
          {(["from", "to"] as const).map((side) => (
            <label key={side} className="flex min-w-0 items-center gap-2 text-body font-semibold text-secondary max-sm:flex-1 max-sm:flex-col max-sm:items-stretch max-sm:gap-1">
              {t(side === "from" ? "activity.range.from" : "activity.range.to")}
              <input
                type="date"
                autoFocus={side === "from"}
                value={draft[side]}
                max={today ?? undefined}
                onChange={(event) => apply({ ...draft, [side]: event.target.value })}
                className={`h-9 w-[150px] min-w-0 rounded-control border border-border bg-card px-2 text-body font-normal tabular-nums text-primary max-sm:h-11 max-sm:w-full ${RING}`}
                data-activity-range-input={side}
              />
            </label>
          ))}
        </div>
      ) : null}
    </>
  );
}
