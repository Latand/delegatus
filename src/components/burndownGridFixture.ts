import type { BurndownSeries, FiveHourGrid, LimitHit, LimitHitSource, LimitSample } from "@/lib/types";

/* Weekly series with 5-hour windows for the existing evidence drivers: the
   limits-chart case of scripts/capture-board-geometry.ts and the phone block
   "account burndown chart on the phone" in
   src/components/mobile/issue1671Evidence.browser.test.tsx. The data follows
   docs/design/limits-chart-5h-windows.md §6.1: offsets are hours before `now`
   (negative is after it), and every case the design names appears once — a
   reading hit, a provider refusal, both sources on one window, an early reset,
   idle stretches, a span with no readings, readings with no reset moment, a
   weekly hit on the curve and a running window past now. */

const H = 3600;
const WEEK = 7 * 86_400;

/** Hours before `now`. */
interface GridWindowSpec {
  startAgo: number;
  endAgo: number;
  used: number;
  hitAgo?: number;
  sources?: LimitHitSource[];
  endedAgo?: number;
  firstAgo?: number;
  lastAgo?: number;
}

interface GridSpec {
  weeklyAgeOfStart: number;
  weekly: (windowStart: number, now: number) => LimitSample[];
  windows: GridWindowSpec[];
  noData: { fromAgo: number; toAgo: number; reason: "no-readings" | "no-reset-moment" }[];
  weeklyHits: { atAgo: number; sources: LimitHitSource[] }[];
}

/** One reading every ten minutes from `from` to `to`, level running from `startPct` to `endPct`. */
export function denseSamples(from: number, to: number, startPct: number, endPct: number): LimitSample[] {
  const steps = Math.max(1, Math.floor((to - from) / 600));
  return Array.from({ length: steps + 1 }, (_, i) => ({ t: Math.round(from + (to - from) * i / steps), remaining: startPct + (endPct - startPct) * i / steps }));
}

export type LimitsGridAccountId = "claude-h" | "codex-i";

const GRIDS: Record<LimitsGridAccountId, GridSpec> = {
  "claude-h": {
    weeklyAgeOfStart: 72 * H,
    weekly: (ws, now) => [...denseSamples(ws, now - 49 * H, 100, 70), ...denseSamples(now - 38 * H, now, 66, 40)],
    windows: [
      { startAgo: 67, endAgo: 62, used: 34 },
      { startAgo: 60, endAgo: 55, used: 100, hitAgo: 56 + 20 / 60, sources: ["reading"] },
      { startAgo: 54, endAgo: 49, used: 58, lastAgo: 49 },
      { startAgo: 40, endAgo: 35, used: 47, firstAgo: 38 }, // partly inside the no-data span
      { startAgo: 35, endAgo: 30, used: 72 },
      { startAgo: 29, endAgo: 24, used: 12 },
      { startAgo: 20, endAgo: 15, used: 88 },
      { startAgo: 14, endAgo: 9, used: 64 },
      { startAgo: 8, endAgo: 3, used: 41 },
      { startAgo: 2, endAgo: -3, used: 29 }, // running
    ],
    noData: [{ fromAgo: 49, toAgo: 38, reason: "no-readings" }],
    weeklyHits: [],
  },
  "codex-i": {
    weeklyAgeOfStart: 48 * H,
    weekly: (ws, now) => [...denseSamples(ws, now - 2 * H, 100, 0), ...denseSamples(now - 2 * H, now, 0, 0)],
    windows: [
      { startAgo: 42, endAgo: 37, used: 63 },
      { startAgo: 36, endAgo: 31, used: 100, hitAgo: 32 + 10 / 60, sources: ["provider-event"] },
      { startAgo: 29, endAgo: 24, used: 100, hitAgo: 27, sources: ["reading", "provider-event"], endedAgo: 26 }, // ended early
      { startAgo: 26, endAgo: 21, used: 22 }, // began before the previous end
      { startAgo: 17, endAgo: 12, used: 45 },
      { startAgo: 10, endAgo: 5, used: 88 },
      { startAgo: 4, endAgo: -1, used: 51 }, // running
    ],
    noData: [{ fromAgo: 48, toAgo: 43, reason: "no-reset-moment" }],
    weeklyHits: [{ atAgo: 2, sources: ["reading"] }],
  },
};

/** What a driver must find on the chart of each grid account. */
export const LIMITS_GRID_EXPECT: Record<LimitsGridAccountId, {
  windows: number;
  noData: ("no-readings" | "no-reset-moment")[];
  /** `data-source` of every hit mark, 5-hour windows first, then the week. */
  hitSources: string[];
  /** The window the driver hovers: its index among the windows and its drawn span, hours before now. */
  hitWindow: { index: number; fromAgo: number; toAgo: number };
  /** Whether the hovered window ended early, so the popover says so. */
  earlyEnd: boolean;
  /** Sources the hovered window's popover names. */
  sources: LimitHitSource[];
}> = {
  "claude-h": { windows: 10, noData: ["no-readings"], hitSources: ["reading"], hitWindow: { index: 1, fromAgo: 60, toAgo: 55 }, earlyEnd: false, sources: ["reading"] },
  "codex-i": { windows: 7, noData: ["no-reset-moment"], hitSources: ["provider-event", "both", "reading"], hitWindow: { index: 2, fromAgo: 29, toAgo: 26 }, earlyEnd: true, sources: ["reading", "provider-event"] },
};

export function isLimitsGridAccount(id: string): id is LimitsGridAccountId {
  return id === "claude-h" || id === "codex-i";
}

/** The weekly series of a grid account as `GET /api/limits/history` answers it at `now`. */
export function limitsGridWeekly(id: LimitsGridAccountId, now: number): BurndownSeries {
  const spec = GRIDS[id];
  const at = (ago: number) => Math.round(now - ago * H);
  const windowStart = now - spec.weeklyAgeOfStart;
  const samples = spec.weekly(windowStart, now);
  const fiveHour: FiveHourGrid = {
    windowSeconds: 5 * H,
    windows: spec.windows.map((window) => {
      const start = at(window.startAgo);
      const end = at(window.endAgo);
      const endedAt = window.endedAgo !== undefined ? at(window.endedAgo) : end;
      const firstReadingAt = window.firstAgo !== undefined ? at(window.firstAgo) : start + 120;
      const lastReadingAt = window.lastAgo !== undefined ? at(window.lastAgo) : Math.min(endedAt, now) - 120;
      const hit: LimitHit | null = window.hitAgo !== undefined ? { at: at(window.hitAgo), sources: window.sources ?? ["reading"] } : null;
      return { start, end, endedAt, usedPercent: window.used, firstReadingAt, lastReadingAt, readings: Math.floor((lastReadingAt - firstReadingAt) / 300) + 1, hit };
    }),
    noData: spec.noData.map((span) => ({ from: at(span.fromAgo), to: at(span.toAgo), reason: span.reason })),
  };
  return {
    windowStart,
    resetsAt: windowStart + WEEK,
    windowSeconds: WEEK,
    samples,
    lastReading: samples[samples.length - 1] ?? null,
    fiveHour,
    hits: spec.weeklyHits.map((hit) => ({ at: at(hit.atAgo), sources: hit.sources })),
  };
}

/** The localStorage key the prototype reads its drawing from, and the three drawings. */
export const LIMITS_GRID_VARIANT_KEY = "llvProto.limitsGrid";
export const LIMITS_GRID_VARIANTS = [1, 2, 3] as const;
