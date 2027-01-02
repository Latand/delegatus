import { clampPercent, MONTH_GAP_S as GAP, resetBetween, WINDOW_SECONDS } from "./burndown";
import type { LimitSample, StoredLimitSample } from "./types";

const HOUR = 3600;
const DAY = 24 * HOUR;
const MONTH_DAYS = 30;
export const MONTH_HISTORY_DAYS = MONTH_DAYS + WINDOW_SECONDS.weekly / DAY;

export interface MonthWindow {
  start: number;
  end: number;
  reset: boolean;
  current: boolean;
  early: boolean;
  remaining: number;
  /** The row can outlive its final visible point when the axis moves. */
  last: LimitSample;
  exhaustedAt: number | null;
  /** A long unobserved tail makes the final balance unknown. */
  incomplete: boolean;
  runs: LimitSample[][];
}

export interface BurndownMonth {
  from: number;
  to: number;
  windows: MonthWindow[];
  gaps: { from: number; to: number }[];
}

export interface MonthPayload extends BurndownMonth {
  engine: "claude" | "codex";
  accountId: string;
}

/** A poll just after a reset can briefly report the old week again. Only
    discard a single excursion bracketed by readings of the same week. */
function flicker(before: StoredLimitSample, point: StoredLimitSample, next: StoredLimitSample,
  opened: number, planned: number | null, previousReset: number | null): boolean {
  if (next.t - before.t > HOUR || resetBetween(before, next, planned)) return false;
  // The first full reading can lack a clock. The previous week's clock
  // returning once before the new clock arrives identifies a stale poll.
  if (before.t === opened && before.resetsAt == null && previousReset !== null
    && point.resetsAt === previousReset && typeof next.resetsAt === "number"
    && next.resetsAt > previousReset + 6 * HOUR) return true;
  const oldWeek = typeof point.resetsAt === "number" && planned !== null
    && point.resetsAt < planned - 6 * HOUR;
  // The new clock can confirm a return even if spending has resumed.
  const confirmed = point.resetsAt == null && planned !== null && next.resetsAt === planned;
  return resetBetween(point, next) && (oldWeek || (point.t - opened <= HOUR
    && (confirmed || Math.abs(next.remaining - before.remaining) < 4)));
}

/** Input is the store's ordered series. Read one extra week so a window
    crossing the left edge still has its original dates and first zero. */
export function buildBurndownMonth(samples: readonly StoredLimitSample[], now: number): BurndownMonth {
  const from = now - MONTH_DAYS * DAY;
  const gaps: BurndownMonth["gaps"] = [];
  const groups: { points: StoredLimitSample[]; planned: number | null }[] = [];
  let previous: StoredLimitSample | undefined;
  for (const [index, point] of samples.entries()) {
    if (point.t > now || point.t < from - WINDOW_SECONDS.weekly) continue;
    const next = samples[index + 1];
    let group = groups.at(-1);
    if (group && previous && next && next.t <= now && flicker(previous, point, next,
      groups.length > 1 ? group.points[0]!.t : -Infinity, group.planned, groups.at(-2)?.planned ?? null)) continue;
    if (!group || !previous || resetBetween(previous, point, group.planned)) {
      group = { points: [], planned: null };
      groups.push(group);
    }
    group.points.push(point);
    if (typeof point.resetsAt === "number") group.planned = point.resetsAt;
    const last = previous?.t ?? from;
    if (point.t > from && point.t - last > GAP) gaps.push({ from: Math.max(from, last), to: point.t });
    previous = point;
  }
  const lastVisible = Math.max(from, previous?.t ?? from);
  if (now - lastVisible > GAP) gaps.push({ from: lastVisible, to: now });

  const windows: MonthWindow[] = [];
  let boundary: number | undefined;
  for (const [index, { points, planned }] of groups.entries()) {
    const first = points[0]!, last = points.at(-1)!;
    const next = groups[index + 1]?.points[0];
    const early = !!next && planned !== null && next.t < planned - HOUR;
    const current = !next && (planned !== null ? planned > now : now - last.t <= GAP);
    const start = boundary ?? Math.min(first.t, planned === null ? first.t : planned - WINDOW_SECONDS.weekly);
    // A scheduled reset inside a gap closes the old week. Never stretch it
    // through later weeks which have no readings at all.
    const scheduled = planned !== null && planned >= last.t ? planned : null;
    const end = early || scheduled === null ? next?.t ?? last.t : Math.min(scheduled, next?.t ?? Infinity);
    const reset = !!next || (scheduled !== null && scheduled <= now);
    boundary = next && next.t - end <= GAP ? end : undefined;
    if (end < from) continue;

    const runs: LimitSample[][] = [];
    let remaining = 100;
    let exhaustedAt: number | null = null;
    for (const [i, point] of points.entries()) {
      const level = clampPercent(point.remaining);
      remaining = Math.min(remaining, level);
      const firstZero = level === 0 && exhaustedAt === null;
      if (firstZero) exhaustedAt = point.t;
      if (point.t < from) continue;
      const before = points[i - 1], after = points[i + 1];
      const begins = !before || before.t < from || point.t - before.t > GAP;
      if (begins) runs.push([]);
      // Keep both ends of each measured run and the first zero. Decide
      // gaps before thinning so sampling cannot create a false break.
      if (begins || firstZero || !after || after.t - point.t > GAP
        || Math.floor(point.t / (2 * HOUR)) !== Math.floor(after.t / (2 * HOUR))) {
        runs.at(-1)!.push({ t: point.t, remaining: level });
      }
    }
    windows.push({ start, end, reset, early, current, remaining, exhaustedAt, runs,
      last: { t: last.t, remaining: clampPercent(last.remaining) },
      incomplete: (reset ? end : now) - last.t > GAP });
  }
  return { from, to: now + 4 * DAY, windows, gaps };
}
