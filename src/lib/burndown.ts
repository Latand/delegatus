import { LIMITS_FRESHNESS_S } from "./rateLimit";
import type { BurndownPayload, BurndownSeries, EngineBurndown, FiveHourGrid, FiveHourNoData, FiveHourWindow, LimitHit, LimitHitSource, LimitSample, LimitWindow, StoredLimitSample } from "./types";

/** Standard window lengths in seconds. Codex transcripts can carry an exact
    `window_minutes`, which overrides these when present. */
export const WINDOW_SECONDS = { session: 5 * 3600, weekly: 7 * 24 * 3600 } as const;
export const MONTH_GAP_S = 12 * 3600;

export type WindowKey = keyof typeof WINDOW_SECONDS;

/** Ownership gate for the burndown chart, mirroring
    `limitsForActiveAccount`: a history request started for one account can
    resolve after the chart moved to another, so its series is used only when
    the payload's account stamp still matches the account being charted. A
    mismatch (or a null/empty stamp) masks the data instead of charting the
    wrong account. */
export function burndownForAccount(payload: BurndownPayload | null, engine: "claude" | "codex", accountId: string): EngineBurndown | null {
  if (!payload || !accountId) return null;
  const payloadAccountId = engine === "claude" ? payload.claudeAccountId : payload.codexAccountId;
  if (payloadAccountId !== accountId) return null;
  return engine === "claude" ? payload.claude : payload.codex;
}

/** A reading as history stores it: the remaining share and what the provider
    said of its window (see {@link StoredLimitSample}). */
export function storedSample(t: number, window: Pick<LimitWindow, "usedPercent" | "resetsAt">): StoredLimitSample {
  const sample: StoredLimitSample = { t, remaining: clampPercent(100 - window.usedPercent) };
  if (typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt)) sample.resetsAt = Math.round(window.resetsAt);
  else if (window.usedPercent <= 0) sample.resetsAt = null;
  return sample;
}

/** One rule for keeping both sides of weekly resets and displaying them. */
export function resetBetween(before: StoredLimitSample, after: StoredLimitSample, planned = before.resetsAt): boolean {
  // Allow for roundoff on the 0–100 scale (67.6 - 63.6 falls just below 4).
  return after.remaining - before.remaining >= 4 - 100 * Number.EPSILON
    || (typeof planned === "number" && typeof after.resetsAt === "number"
      && Math.abs(after.resetsAt - planned) > 6 * 3600);
}

/** Clamp a percentage into the drawable 0–100 range. */
export function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

/** Ideal even-pace remaining % at time `t`: 100 at `windowStart`, 0 at
    `resetsAt`. Spending exactly this fast lands on empty right at the reset. */
export function idealRemaining(windowStart: number, resetsAt: number, t: number): number {
  if (resetsAt <= windowStart) return 0;
  const frac = (resetsAt - t) / (resetsAt - windowStart);
  return clampPercent(frac * 100);
}

/** Merge two sample streams into one oldest-first series, collapsing points
    that share the same second (the live "now" point coincides with a forward
    sample, forward polls can coincide with a transcript event). */
export function mergeSamples(...streams: LimitSample[][]): LimitSample[] {
  const byT = new Map<number, number>();
  for (const stream of streams) {
    for (const sample of stream) {
      if (!Number.isFinite(sample.t) || !Number.isFinite(sample.remaining)) continue;
      byT.set(sample.t, clampPercent(sample.remaining));
    }
  }
  return [...byT.entries()].map(([t, remaining]) => ({ t, remaining })).sort((a, b) => a.t - b.t);
}

export interface PaceSummary {
  /** Where even pace says the user should be right now (% remaining). */
  ideal: number;
  /** Where the user actually is (latest sample, % remaining). */
  actual: number;
  /** actual − ideal. Positive = above the diagonal (underusing / safe);
      negative = below it (burning ahead of pace). */
  delta: number;
  /** Unix seconds the current slope projects quota to hit 0%, or null when the
      window is not depleting (flat or refilled) or the start is unknown. */
  zeroCrossing: number | null;
  /** Where the curve goes from its last reading: the one moment the chart
      draws, labels and names in its sentence. Null when no pace is known. */
  projection: PaceProjection | null;
}

/** What the observed pace leads to inside this window. */
export type PaceProjection =
  /** The limit reaches 0% at `at`, no later than the reset. */
  | { kind: "runs-out"; from: LimitSample; at: number; remaining: 0 }
  /** The pace lasts to the reset at `at`, with `remaining` percent left then. */
  | { kind: "lasts"; from: LimitSample; at: number; remaining: number }
  /** Nothing is left already; `at` is when the limit ran out. */
  | { kind: "spent"; from: LimitSample; at: number; remaining: 0 };

/** A consecutive rise beyond this (percentage points) counts as a refill rather
    than sampling jitter on an otherwise draining series. */
const REFILL_EPSILON = 0.5;

/** Percentage points spent per second between the first and the latest
    *observed* samples of the window, not from an assumed full start. Null when
    no pace can be read: fewer than two moments, a mid-series rise (a refill or
    a window reset) or an end above the start, so an 80→20→60 replenishment
    never produces a bogus forecast. A flat series is a pace of zero. */
function observedPace(samples: LimitSample[]): number | null {
  if (samples.length < 2) return null;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].remaining > samples[i - 1].remaining + REFILL_EPSILON) return null;
  }
  const first = samples[0];
  const last = samples[samples.length - 1];
  const dt = last.t - first.t;
  const drop = first.remaining - last.remaining; // positive = quota being spent
  if (dt <= 0 || drop < -REFILL_EPSILON) return null;
  return Math.max(0, drop) / dt;
}

/** When the week ran out: the weekly hit its readings gave, which a provider
    refusal just before the first empty reading can date earlier, else that reading. */
function spentAt(series: BurndownSeries): number {
  const { samples } = series;
  let first = samples.length - 1;
  while (first > 0 && samples[first - 1].remaining <= 0) first--;
  const hit = (series.hits ?? []).filter((item) => item.sources.includes("reading")).at(-1);
  return hit && Math.abs(hit.at - samples[first].t) <= GAP_S ? hit.at : samples[first].t;
}

/** Pace read for the current window: compares the latest actual sample against
    the ideal diagonal and projects the observed consumption slope to zero. */
export function computePace(series: BurndownSeries, now: number): PaceSummary | null {
  const { windowStart, resetsAt, samples } = series;
  if (windowStart === null || resetsAt === null || samples.length === 0) return null;
  const latest = samples[samples.length - 1];
  const actual = clampPercent(latest.remaining);
  const clampedNow = Math.min(Math.max(now, windowStart), resetsAt);
  const ideal = idealRemaining(windowStart, resetsAt, clampedNow);
  const perSecond = observedPace(samples);
  const zeroCrossing = perSecond ? latest.t + actual / perSecond : null;
  const projection = ((): PaceProjection | null => {
    if (actual <= 0) return { kind: "spent", from: latest, at: spentAt(series), remaining: 0 };
    if (perSecond === null || latest.t >= resetsAt) return null;
    if (zeroCrossing !== null && zeroCrossing <= resetsAt) return { kind: "runs-out", from: latest, at: zeroCrossing, remaining: 0 };
    return { kind: "lasts", from: latest, at: resetsAt, remaining: clampPercent(actual - perSecond * (resetsAt - latest.t)) };
  })();
  return { ideal, actual, delta: actual - ideal, zeroCrossing, projection };
}

/** Two observations further apart than this leave a gap the chart draws dashed.
    It is the age at which the footer marks a reading stale, four times the
    five-minute sample spacing. */
export const GAP_S = LIMITS_FRESHNESS_S;

/** Assemble one window's burndown from forward poll samples, an optional
    transcript backfill and the current live value, scoped to the current window.
    The live point sits at the moment it was observed (`live.observedAt`, else
    `liveAt`, else `now`) so a cached reading is never drawn as fresh. A reset
    moment already in the past rolls forward by whole windows: the reading then
    belongs to a window that has ended, and its samples drop out of the new one. */
export function buildSeries(
  forward: LimitSample[],
  backfill: LimitSample[],
  live: LimitWindow | null,
  now: number,
  windowSeconds: number,
  backfillResetsAt: number | null,
  liveAt: number | null = null,
): BurndownSeries {
  let resetsAt = live?.resetsAt ?? backfillResetsAt ?? null;
  if (resetsAt !== null && resetsAt <= now && windowSeconds > 0) {
    resetsAt += (Math.floor((now - resetsAt) / windowSeconds) + 1) * windowSeconds;
  }
  const windowStart = resetsAt !== null ? resetsAt - windowSeconds : null;
  const observedAt = live?.observedAt ?? liveAt ?? now;
  const livePoint: LimitSample[] = live && typeof live.usedPercent === "number" ? [{ t: Math.min(Math.round(observedAt), now), remaining: clampPercent(100 - live.usedPercent) }] : [];
  const merged = mergeSamples(forward, backfill, livePoint);
  // Strictly scope to the current window: a sample from before windowStart
  // belongs to the previous window, and after a rollover it would sit in the
  // series as a low pre-reset value ahead of the ~100% post-reset point. That
  // boundary rise reads as a refill and would suppress the pace projection for
  // the whole new window, so those pre-window samples are dropped here.
  const samples = windowStart !== null ? merged.filter((s) => s.t >= windowStart) : merged;
  return { windowStart, resetsAt, windowSeconds, samples, lastReading: merged[merged.length - 1] ?? null };
}

export type BurndownKind = "fresh" | "partial" | "stale" | "reset" | "none";

export interface BurndownSegments {
  /** Runs of observations no further apart than {@link GAP_S}, drawn solid. */
  known: LimitSample[][];
  /** Spans nobody observed, drawn dashed: a gap inside the history, a lead from
      the window's opening, a flat span from the last reading to now, or the
      whole window at full quota. */
  estimated: [LimitSample, LimitSample][];
  /** Remaining share the chart ends on, or null when nothing was ever read. */
  level: number | null;
  levelEstimated: boolean;
  lastObservedAt: number | null;
  kind: BurndownKind;
}

/** Splits a series into the part that was observed (solid) and the part the
    chart has to assume (dashed). The remaining share only falls inside a window,
    so a flat line from the last reading is the upper bound, never a forecast. */
export function burndownSegments(series: BurndownSeries, now: number): BurndownSegments {
  const { samples, windowStart, lastReading } = series;
  if (samples.length === 0) {
    const x0 = windowStart ?? now - series.windowSeconds;
    const full: [LimitSample, LimitSample] = [{ t: x0, remaining: 100 }, { t: Math.max(now, x0), remaining: 100 }];
    const resetSince = Boolean(lastReading && windowStart !== null && lastReading.t < windowStart);
    return {
      known: [],
      estimated: [full],
      level: resetSince ? 100 : null,
      levelEstimated: true,
      lastObservedAt: lastReading?.t ?? null,
      kind: resetSince ? "reset" : "none",
    };
  }
  const known: LimitSample[][] = [[samples[0]]];
  const estimated: [LimitSample, LimitSample][] = [];
  let partial = false;
  if (windowStart !== null && samples[0].t - windowStart > GAP_S) {
    estimated.push([{ t: windowStart, remaining: 100 }, samples[0]]);
    partial = true;
  }
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].t - samples[i - 1].t > GAP_S) {
      estimated.push([samples[i - 1], samples[i]]);
      known.push([samples[i]]);
      partial = true;
    } else {
      known[known.length - 1].push(samples[i]);
    }
  }
  const last = samples[samples.length - 1];
  const stale = now - last.t > GAP_S;
  if (stale) estimated.push([last, { t: now, remaining: last.remaining }]);
  return {
    known,
    estimated,
    level: last.remaining,
    levelEstimated: stale,
    lastObservedAt: last.t,
    kind: stale ? "stale" : partial ? "partial" : "fresh",
  };
}

/* ------------------------------------------------------- 5-hour windows */

/** Two reset moments this close name the same window. Claude rounds its reset
    to the second and Codex's `resets_in_seconds` drifts by a few, while two real
    windows lie hours apart. */
export const RESET_JITTER_S = 120;

const HIT_SOURCE_ORDER: LimitHitSource[] = ["reading", "provider-event"];

function joinHit(held: LimitHit | null, at: number, source: LimitHitSource): LimitHit {
  if (!held) return { at, sources: [source] };
  const sources = new Set<LimitHitSource>([...held.sources, source]);
  return { at: Math.min(held.at, at), sources: HIT_SOURCE_ORDER.filter((item) => sources.has(item)) };
}

interface WindowDraft {
  end: number;
  /** Read time of the reading whose reset moment `end` holds. */
  endFrom: number;
  readings: StoredLimitSample[];
}

/** The last sample at or before `t` in an oldest-first list, or null. */
function lastAtOrBefore<T extends { t: number }>(samples: readonly T[], t: number): T | null {
  let found: T | null = null;
  for (const sample of samples) {
    if (sample.t > t) break;
    found = sample;
  }
  return found;
}

export interface FiveHourGridInput {
  /** Session (5-hour) readings with their reset moments, any order. */
  session: readonly StoredLimitSample[];
  /** Weekly readings: their times are the account's read times. */
  weekly: readonly LimitSample[];
  /** Times the provider refused a request for a limit (Codex `usage_limit`). */
  limitEvents: readonly number[];
  /** The weekly window's span. */
  from: number;
  to: number;
  windowSeconds: number;
  now: number;
  /** Whether the current snapshot reports a 5-hour window at all. */
  sessionReported: boolean;
}

/**
 * The 5-hour windows of one weekly window, rebuilt from the reset moments the
 * readings carried (docs/design/limits-chart-5h-windows.md). A window opens
 * at its first request, so it is never placed on a fixed grid: each one is
 * where its readings say it is. Stretches nobody read, and readings stored
 * before reset moments were kept, are no-data spans; no window is ever made
 * up inside them. Read time with no window open is idle and left implicit.
 */
export function fiveHourGrid(input: FiveHourGridInput): { fiveHour: FiveHourGrid | null; hits: LimitHit[] } {
  const { from, to, windowSeconds, now } = input;
  const horizon = Math.min(now, to);
  const byTime = new Map<number, StoredLimitSample>();
  for (const sample of input.session) {
    if (!Number.isFinite(sample.t) || !Number.isFinite(sample.remaining)) continue;
    const held = byTime.get(sample.t);
    // The same tick read twice (forward history and backfill): keep the one that says more of its window.
    if (!held || (typeof held.resetsAt !== "number" && sample.resetsAt !== undefined)) byTime.set(sample.t, sample);
  }
  const session = [...byTime.values()].filter((sample) => sample.t >= from - windowSeconds && sample.t <= horizon).sort((a, b) => a.t - b.t);
  const weekly = input.weekly.filter((sample) => Number.isFinite(sample.t) && sample.t >= from && sample.t <= horizon).slice().sort((a, b) => a.t - b.t);
  const hits = weeklyHits(weekly);
  const sessionInSpan = session.filter((sample) => sample.t >= from);
  if (sessionInSpan.length === 0 && !input.sessionReported) {
    return { fiveHour: null, hits: provideWeeklyEvents(hits, input.limitEvents.filter((at) => at >= from && at <= horizon)) };
  }

  /* Clustering: a reading joins the window whose reset moment lies within the
     jitter of its own, even past another window, because forward and backfill
     readings interleave. */
  const drafts: WindowDraft[] = [];
  for (const sample of session) {
    const resetsAt = sample.resetsAt;
    if (typeof resetsAt !== "number" || resetsAt <= sample.t) continue;
    let best: WindowDraft | null = null;
    for (const draft of drafts) {
      const distance = Math.abs(draft.end - resetsAt);
      if (distance <= RESET_JITTER_S && (!best || distance < Math.abs(best.end - resetsAt))) best = draft;
    }
    if (!best) { drafts.push({ end: resetsAt, endFrom: sample.t, readings: [sample] }); continue; }
    best.readings.push(sample);
    if (sample.t >= best.endFrom) { best.end = resetsAt; best.endFrom = sample.t; }
  }
  drafts.sort((a, b) => a.end - b.end);
  /* Each window's own readings, as clustering assigned them: a refusal is
     weighed against these, never against a reading the clustering left out
     (one read after its own reset moment, which no window holds). */
  const clustered = drafts.map((draft) => draft.readings.slice().sort((a, b) => a.t - b.t));
  const windows: FiveHourWindow[] = drafts.map((draft, i) => {
    const readings = clustered[i]!;
    const usedPercent = Math.max(...readings.map((sample) => clampPercent(100 - sample.remaining)));
    const empty = readings.find((sample) => sample.remaining <= 0);
    return {
      start: draft.end - windowSeconds,
      end: draft.end,
      endedAt: draft.end,
      usedPercent,
      firstReadingAt: readings[0]!.t,
      lastReadingAt: readings[readings.length - 1]!.t,
      readings: readings.length,
      hit: empty ? { at: empty.t, sources: ["reading"] } : null,
    };
  });
  /* A window the next one began inside of ended early: after a reset credit or
     a provider reset. It ended no earlier than its own last reading. */
  for (let i = 0; i + 1 < windows.length; i++) {
    const current = windows[i]!;
    const next = windows[i + 1]!;
    if (next.start < current.end) current.endedAt = Math.min(current.end, Math.max(next.start, current.lastReadingAt));
  }

  /* Provider refusals: the refused window is the one using the larger share,
     the rule `governingWindow` applies to a live rejection. */
  const weeklyEvents: number[] = [];
  for (const at of input.limitEvents) {
    if (at < from || at > horizon) continue;
    const index = windows.findIndex((window, i) => at >= drawnStart(windows, i) && at < window.endedAt);
    const window = index >= 0 ? windows[index]! : null;
    const fiveHourReading = index >= 0 ? lastAtOrBefore(clustered[index]!, at) : null;
    const weeklyReading = lastAtOrBefore(weekly, at);
    const fiveHourUsed = fiveHourReading ? 100 - fiveHourReading.remaining : null;
    const weeklyUsed = weeklyReading ? 100 - weeklyReading.remaining : null;
    if (window && fiveHourUsed !== null && (weeklyUsed === null || fiveHourUsed >= weeklyUsed)) window.hit = joinHit(window.hit, at, "provider-event");
    else weeklyEvents.push(at);
  }

  const visible = windows.filter((window) => window.endedAt > from && window.start <= horizon);
  return {
    fiveHour: { windowSeconds, windows: visible, noData: noDataSpans(session, weekly, from, horizon) },
    hits: provideWeeklyEvents(hits, weeklyEvents),
  };
}

/** The stretches of `[from, horizon]` where the 5-hour windows are unknown.
    The read timeline is every session and weekly read: one tick writes both,
    so a weekly read with no session read is a moment the provider reported no
    5-hour window, which is observed. A pause in it longer than {@link GAP_S},
    including the lead and the tail, is a span with no readings. A run of
    session reads with no reset moment (history written before reset moments
    were stored) is a span of its own, ending at the read after its last one;
    when no read follows, it holds through `horizon` unless a no-readings tail
    takes over, so even one such reading leaves its reason on the chart. */
function noDataSpans(session: readonly StoredLimitSample[], weekly: readonly LimitSample[], from: number, horizon: number): FiveHourNoData[] {
  if (horizon <= from) return [];
  const sessionAt = new Map<number, StoredLimitSample>();
  for (const sample of session) if (sample.t >= from) sessionAt.set(sample.t, sample);
  const reads = [...new Set([...sessionAt.keys(), ...weekly.map((sample) => sample.t)])].sort((a, b) => a - b);
  const spans: FiveHourNoData[] = [];
  if (reads.length === 0) {
    if (horizon - from > GAP_S) spans.push({ from, to: horizon, reason: "no-readings" });
    return spans;
  }
  let run: { start: number; last: number; after: number | null } | null = null;
  const closeRun = (until: number | null = null) => {
    if (run) {
      const to = run.after ?? until ?? run.last;
      if (to > run.start) spans.push({ from: run.start, to, reason: "no-reset-moment" });
    }
    run = null;
  };
  let previous = from;
  for (const read of reads) {
    if (read - previous > GAP_S) {
      closeRun();
      spans.push({ from: previous, to: read, reason: "no-readings" });
    }
    const sample = sessionAt.get(read);
    if (sample && sample.resetsAt === undefined) {
      if (run) { run.last = read; run.after = null; } else run = { start: read, last: read, after: null };
    } else if (run) {
      const open: { start: number; last: number; after: number | null } = run;
      if (open.after === null && read - open.last <= GAP_S) open.after = read;
      // A read that names its window, or says none is open, ends the unknown stretch.
      if (sample) closeRun();
    }
    previous = read;
  }
  // With no read after the legacy run, its reason holds to the horizon unless the tail is unread.
  const unreadTail = horizon - previous > GAP_S;
  closeRun(unreadTail ? null : horizon);
  if (unreadTail) spans.push({ from: previous, to: horizon, reason: "no-readings" });
  return spans.sort((a, b) => a.from - b.from);
}

/** Where window `i` is drawn from: its nominal opening, or where the previous
    window ended when that was later, so columns never overlap. */
export function drawnStart(windows: readonly FiveHourWindow[], i: number): number {
  const window = windows[i]!;
  const previous = i > 0 ? windows[i - 1]! : null;
  return previous ? Math.max(window.start, Math.min(previous.endedAt, window.endedAt)) : window.start;
}

/** A weekly hit and the last moment of its run, for joining refusals to it. */
interface WeeklyRun extends LimitHit {
  until: number;
}

/** The weekly hits a run of readings at 0% gives: the first reading of each run. */
function weeklyHits(weekly: readonly LimitSample[]): WeeklyRun[] {
  const runs: WeeklyRun[] = [];
  let run: WeeklyRun | null = null;
  for (const sample of weekly) {
    if (sample.remaining > 0) { run = null; continue; }
    if (run) run.until = sample.t;
    else { run = { at: sample.t, until: sample.t, sources: ["reading"] }; runs.push(run); }
  }
  return runs;
}

/** Adds the refusals that belong to the week. A refusal inside a run of 0%
    readings, or within {@link GAP_S} of one, joins that run's hit; refusals
    apart from every run are hits of their own, and refusals no further apart
    than {@link GAP_S} are one hit. */
function provideWeeklyEvents(runs: readonly WeeklyRun[], events: readonly number[]): LimitHit[] {
  const result: WeeklyRun[] = runs.map((run) => ({ ...run, sources: [...run.sources] }));
  for (const at of [...events].sort((a, b) => a - b)) {
    const run = result.find((held) => at >= held.at - GAP_S && at <= held.until + GAP_S);
    if (run) {
      const joined = joinHit(run, at, "provider-event");
      run.at = joined.at;
      run.sources = joined.sources;
      run.until = Math.max(run.until, at);
    } else result.push({ at, until: at, sources: ["provider-event"] });
  }
  return result.sort((a, b) => a.at - b.at).map(({ at, sources }) => ({ at, sources }));
}

/** One selectable stretch of the weekly chart's 5-hour grid. */
export type GridSegment =
  | { kind: "window"; from: number; to: number; window: FiveHourWindow }
  | { kind: "no-data"; from: number; to: number; reason: FiveHourNoData["reason"] }
  | { kind: "idle"; from: number; to: number };

/**
 * The grid as the chart selects it, oldest first: each window from where it is
 * drawn to where it ended (the running one reaches past `horizon`), then the
 * rest of `[from, horizon]` split into no-data spans and idle time. A window
 * wins over a no-data span it lies in, because its reset moment fixes its
 * bounds. Idle is kept however short it is, down to {@link RESET_JITTER_S}:
 * below that the stretch lies inside the uncertainty of the window bounds
 * beside it, which are known only to the provider's reset jitter.
 */
export function gridSegments(grid: FiveHourGrid, from: number, horizon: number): GridSegment[] {
  const windows: GridSegment[] = grid.windows
    .map((window, i) => ({ kind: "window" as const, from: Math.max(from, drawnStart(grid.windows, i)), to: window.endedAt, window }))
    .filter((segment) => segment.to > segment.from);
  const rest: GridSegment[] = [];
  const idle = (a: number, b: number) => { if (b - a > RESET_JITTER_S) rest.push({ kind: "idle", from: a, to: b }); };
  const noData = [...grid.noData].sort((a, b) => a.from - b.from);
  const fill = (a: number, b: number) => {
    let at = a;
    for (const span of noData) {
      const start = Math.max(at, span.from);
      const end = Math.min(b, span.to);
      if (end <= start) continue;
      idle(at, start);
      rest.push({ kind: "no-data", from: start, to: end, reason: span.reason });
      at = end;
    }
    idle(at, b);
  };
  let cursor = from;
  for (const segment of windows) {
    if (segment.from > cursor) fill(cursor, Math.min(segment.from, horizon));
    cursor = Math.max(cursor, segment.to);
  }
  if (horizon > cursor) fill(cursor, horizon);
  return [...windows, ...rest].sort((a, b) => a.from - b.from);
}
