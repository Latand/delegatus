"use client";

import { useEffect, useState } from "react";

import { burndownForAccount } from "@/lib/burndown";
import { useLocale } from "@/lib/i18n";
import type { BurndownPayload, BurndownSeries } from "@/lib/types";

/** The line's own box: 100% remaining at the top, the baseline at the bottom. */
const VIEW = { width: 200, height: 32, inset: 2, floor: 30 };

/**
 * The week so far as points of the box, from the window's start to the latest
 * reading, or null when it has no shape: the window is unknown or not
 * reported, or fewer than two readings fall inside it.
 */
export function weekLinePoints(series: BurndownSeries | null): { x: number; y: number }[] | null {
  if (!series || series.windowUnreported) return null;
  const samples = series.samples.filter((sample) => Number.isFinite(sample.t) && Number.isFinite(sample.remaining)
    && (series.windowStart === null || sample.t >= series.windowStart));
  const last = samples.at(-1);
  const start = series.windowStart ?? samples[0]?.t ?? 0;
  if (samples.length < 2 || !last || last.t <= start) return null;
  return samples.map((sample) => ({
    x: VIEW.inset + (sample.t - start) / (last.t - start) * (VIEW.width - 2 * VIEW.inset),
    y: VIEW.inset + (100 - Math.max(0, Math.min(100, sample.remaining))) / 100 * (VIEW.floor - VIEW.inset),
  }));
}

/** One account's weekly history, read when its row opens. */
function useWeek(engine: "claude" | "codex", accountId: string): { state: "loading" | "failed" | "ready"; series: BurndownSeries | null } {
  const [week, setWeek] = useState<{ state: "loading" | "failed" | "ready"; series: BurndownSeries | null }>({ state: "loading", series: null });
  useEffect(() => {
    let live = true;
    fetch(`/api/limits/history?engine=${engine}&account=${encodeURIComponent(accountId)}&backfill=stored`)
      .then((response) => response.ok ? response.json() as Promise<BurndownPayload> : Promise.reject(new Error(String(response.status))))
      .then((payload) => { if (live) setWeek({ state: "ready", series: burndownForAccount(payload, engine, accountId)?.weekly ?? null }); })
      .catch(() => { if (live) setWeek({ state: "failed", series: null }); });
    return () => { live = false; };
  }, [engine, accountId]);
  return week;
}

/** An opened row's line of the week: how the weekly quota went down since it began. */
export function AccountWeekLine({ engine, accountId, phone }: { engine: "claude" | "codex"; accountId: string; phone: boolean }) {
  const { t } = useLocale();
  const { state, series } = useWeek(engine, accountId);
  const points = weekLinePoints(series);
  const last = points?.at(-1);
  return (
    <div data-account-line data-account-week={state === "ready" ? (points ? "line" : "empty") : state} className={`flex items-center justify-between gap-2 ${phone ? "min-h-10" : "min-h-[30px]"}`}>
      <span>{t("projectAccounts.week")}</span>
      {points && last ? (
        <svg viewBox={`0 0 ${VIEW.width} ${VIEW.height}`} preserveAspectRatio="none" role="img"
          aria-label={t("projectAccounts.weekAria", { percent: Math.round(series!.samples.at(-1)!.remaining) })}
          className="h-[30px] w-[52%] shrink-0 text-accent" fill="none" stroke="currentColor" strokeLinejoin="round" strokeLinecap="round">
          <path d={`M0 ${VIEW.floor}H${VIEW.width}`} stroke="var(--color-strong)" strokeWidth="1" strokeLinecap="butt" vectorEffect="non-scaling-stroke" />
          <path d={`M${points.map((point) => `${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join("L")}`} strokeWidth="2" vectorEffect="non-scaling-stroke" />
          {/* A stroke of no length with round ends is a dot that stays round at any width. */}
          <path d={`M${last.x.toFixed(1)} ${last.y.toFixed(1)}h0`} strokeWidth="4.5" vectorEffect="non-scaling-stroke" />
        </svg>
      ) : state === "loading" ? null : <span>{t(state === "failed" ? "projectAccounts.weekFailed" : "projectAccounts.weekEmpty")}</span>}
    </div>
  );
}
