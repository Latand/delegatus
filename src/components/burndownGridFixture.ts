import type { BurndownSeries, FiveHourGrid, LimitHit, LimitHitSource, LimitSample } from "@/lib/types";

/* Weekly series with 5-hour windows for the existing evidence drivers: the
   limits-chart case of scripts/capture-board-geometry.ts and the block
   "account burndown chart on the phone" in
   src/components/mobile/issue1671Evidence.browser.test.tsx. Offsets are hours
   before `now` (negative is after it). The week is spent the way an account
   spends it: only inside its 5-hour windows, unevenly, in whole percents, and
   not at all between them. `claude-h` runs out before the reset; `codex-i` has
   run out; `lasts` reaches the reset with some left; `little` reaches it with a tenth;
   `hour` opened an hour ago.
   Three more are that first week read differently: `full` has spent nothing,
   `single` was read once, `legacy` was read before reset moments were kept. */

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
  /** Percent of the week spent so far, shared among the windows by their usage. */
  spent: number;
  /** When the last of it went, if the week has run out. */
  spentAgo?: number;
  windows: GridWindowSpec[];
  noData: { fromAgo: number; toAgo: number; reason: "no-readings" | "no-reset-moment" }[];
  weeklyHits: { atAgo: number; sources: LimitHitSource[] }[];
}

/** One reading every ten minutes from `from` to `to`, level running from `startPct` to `endPct`. */
export function denseSamples(from: number, to: number, startPct: number, endPct: number): LimitSample[] {
  const steps = Math.max(1, Math.floor((to - from) / 600));
  return Array.from({ length: steps + 1 }, (_, i) => ({ t: Math.round(from + (to - from) * i / steps), remaining: startPct + (endPct - startPct) * i / steps }));
}

/** How a window's usage grows over its open time: a rush at the start, one in the middle, a slow start. */
const BURSTS = [[0, 0.45, 0.6, 0.65, 0.9, 1], [0, 0.1, 0.55, 0.85, 0.9, 1], [0, 0.05, 0.12, 0.4, 0.8, 1]] as const;

/** One reading every ten minutes, whole percents, none inside a span with no readings. */
function weekOfWindows(spec: GridSpec, now: number): LimitSample[] {
  const total = spec.windows.reduce((sum, window) => sum + window.used, 0);
  const last = now - (spec.spentAgo ?? 0) * H;
  const spentBy = (t: number) => spec.windows.reduce((sum, window, i) => {
    const start = now - window.startAgo * H;
    const end = Math.min(now - (window.endedAgo ?? window.endAgo) * H, last);
    const part = Math.max(0, Math.min(1, (t - start) / (end - start))) * 5;
    const burst = BURSTS[i % BURSTS.length]!;
    const step = Math.min(4, Math.floor(part));
    return sum + window.used * (burst[step]! + (burst[step + 1]! - burst[step]!) * (part - step));
  }, 0) / total * spec.spent;
  const unread = spec.noData.filter((span) => span.reason === "no-readings");
  return denseSamples(now - spec.weeklyAgeOfStart * H, now, 0, 0)
    .filter(({ t }) => !unread.some((span) => t > now - span.fromAgo * H && t < now - span.toAgo * H))
    .map(({ t }) => ({ t, remaining: Math.max(spec.spentAgo !== undefined && t < last ? 1 : 0, Math.round(100 - spentBy(t))) }));
}

type SpentWeek = "claude-h" | "codex-i" | "lasts" | "little" | "hour";
export type LimitsGridAccountId = SpentWeek | "full" | "single" | "legacy";

const GRIDS: Record<SpentWeek, GridSpec> = {
  "claude-h": {
    weeklyAgeOfStart: 72,
    spent: 60,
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
    weeklyAgeOfStart: 62,
    spent: 100,
    spentAgo: 16,
    windows: [
      { startAgo: 56, endAgo: 51, used: 63 },
      { startAgo: 50, endAgo: 45, used: 100, hitAgo: 46 + 10 / 60, sources: ["provider-event"] },
      { startAgo: 43, endAgo: 38, used: 100, hitAgo: 41, sources: ["reading", "provider-event"], endedAgo: 40 }, // ended early
      { startAgo: 40, endAgo: 35, used: 22 }, // began before the previous end
      { startAgo: 31, endAgo: 26, used: 45 },
      { startAgo: 24, endAgo: 19, used: 88 },
      { startAgo: 18, endAgo: 13, used: 51 }, // the week ran out inside it
      { startAgo: 2, endAgo: -3, used: 0 }, // running, with nothing left to spend
    ],
    noData: [{ fromAgo: 62, toAgo: 57, reason: "no-reset-moment" }],
    weeklyHits: [{ atAgo: 16, sources: ["reading"] }],
  },
  "lasts": {
    weeklyAgeOfStart: 72,
    spent: 27,
    windows: [
      { startAgo: 68, endAgo: 63, used: 31 },
      { startAgo: 61, endAgo: 56, used: 54 },
      { startAgo: 47, endAgo: 42, used: 22 },
      { startAgo: 41, endAgo: 36, used: 61 },
      { startAgo: 24, endAgo: 19, used: 38 },
      { startAgo: 17, endAgo: 12, used: 17 },
      { startAgo: 3, endAgo: -2, used: 26 }, // running
    ],
    noData: [{ fromAgo: 35, toAgo: 27, reason: "no-readings" }],
    weeklyHits: [],
  },
  "little": {
    weeklyAgeOfStart: 120,
    spent: 64,
    windows: [
      { startAgo: 116, endAgo: 111, used: 42 },
      { startAgo: 100, endAgo: 95, used: 35 },
      { startAgo: 92, endAgo: 87, used: 71 },
      { startAgo: 76, endAgo: 71, used: 28 },
      { startAgo: 69, endAgo: 64, used: 55 },
      { startAgo: 52, endAgo: 47, used: 63 },
      { startAgo: 46, endAgo: 41, used: 19 },
      { startAgo: 28, endAgo: 23, used: 47 },
      { startAgo: 21, endAgo: 16, used: 80 },
      { startAgo: 4, endAgo: -1, used: 33 }, // running
    ],
    noData: [{ fromAgo: 64, toAgo: 54, reason: "no-readings" }],
    weeklyHits: [],
  },
  "hour": {
    weeklyAgeOfStart: 1,
    spent: 3,
    windows: [{ startAgo: 55 / 60, endAgo: 55 / 60 - 5, used: 22 }], // running
    noData: [],
    weeklyHits: [],
  },
};

/** What a driver must find on the chart of each grid account. */
export const LIMITS_GRID_EXPECT: Record<"claude-h" | "codex-i", {
  windows: number;
  noData: ("no-readings" | "no-reset-moment")[];
  /** `data-source` of every hit mark, 5-hour windows first, then the week. */
  hitSources: string[];
  /** The window the driver hovers: its index among the windows and its drawn span, hours before now. */
  hitWindow: { index: number; fromAgo: number; toAgo: number };
  /** Whether the hovered window ended early, so the popover says so. */
  earlyEnd: boolean;
  /** Sources of the hovered window's hit; its popover names a provider's refusal. */
  sources: LimitHitSource[];
}> = {
  "claude-h": { windows: 10, noData: ["no-readings"], hitSources: ["reading"], hitWindow: { index: 1, fromAgo: 60, toAgo: 55 }, earlyEnd: false, sources: ["reading"] },
  "codex-i": { windows: 8, noData: ["no-reset-moment"], hitSources: ["provider-event", "both", "reading"], hitWindow: { index: 2, fromAgo: 43, toAgo: 40 }, earlyEnd: true, sources: ["reading", "provider-event"] },
};

export function isLimitsGridAccount(id: string): id is keyof typeof LIMITS_GRID_EXPECT {
  return id === "claude-h" || id === "codex-i";
}

/** The weekly series of a grid account as `GET /api/limits/history` answers it at `now`. */
export function limitsGridWeekly(id: LimitsGridAccountId, now: number): BurndownSeries {
  if (id === "full" || id === "single" || id === "legacy") {
    const week = limitsGridWeekly("claude-h", now);
    const from = week.windowStart!, last = week.samples.at(-1)!, running = week.fiveHour!.windows.at(-1)!;
    const samples = id === "full" ? denseSamples(from, now, 100, 100) : id === "single" ? [last] : week.samples;
    const grid: Pick<FiveHourGrid, "windows" | "noData"> = id === "full" ? { windows: [], noData: [] }
      : id === "single" ? { windows: [{ ...running, firstReadingAt: last.t, lastReadingAt: last.t, readings: 1 }], noData: [{ from, to: last.t, reason: "no-readings" }] }
      : { windows: [], noData: [{ from, to: now, reason: "no-reset-moment" }] };
    return { ...week, samples, lastReading: samples.at(-1)!, fiveHour: { windowSeconds: 5 * H, ...grid }, hits: [] };
  }
  const spec = GRIDS[id];
  const at = (ago: number) => Math.round(now - ago * H);
  const windowStart = now - spec.weeklyAgeOfStart * H;
  const samples = weekOfWindows(spec, now);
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
