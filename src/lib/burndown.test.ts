import { expect, test } from "bun:test";

import { buildSeries, burndownForAccount, burndownSegments, computePace, drawnStart, fiveHourGrid, GAP_S, gridSegments, idealRemaining, mergeSamples, RESET_JITTER_S, storedSample, WINDOW_SECONDS, type FiveHourGridInput } from "./burndown";
import type { BurndownPayload, BurndownSeries, EngineBurndown, LimitSample, StoredLimitSample } from "./types";

const start = 1_000_000;
const week = WINDOW_SECONDS.weekly;
const reset = start + week;

const emptyEngine = (): EngineBurndown => ({
  session: { windowStart: null, resetsAt: null, windowSeconds: WINDOW_SECONDS.session, samples: [] },
  weekly: { windowStart: null, resetsAt: null, windowSeconds: WINDOW_SECONDS.weekly, samples: [] },
});

const burndownPayload = (over: Partial<BurndownPayload> = {}): BurndownPayload => ({
  claude: emptyEngine(),
  codex: emptyEngine(),
  claudeAccountId: "claude-a",
  codexAccountId: "codex-a",
  historySince: null,
  ...over,
});

test("burndownForAccount returns the engine series when the account stamp matches", () => {
  const payload = burndownPayload();
  expect(burndownForAccount(payload, "claude", "claude-a")).toBe(payload.claude);
  expect(burndownForAccount(payload, "codex", "codex-a")).toBe(payload.codex);
});

test("burndownForAccount masks a response whose account stamp changed (post-switch race)", () => {
  const payload = burndownPayload();
  expect(burndownForAccount(payload, "claude", "claude-b")).toBeNull();
  expect(burndownForAccount(payload, "codex", "codex-b")).toBeNull();
});

test("burndownForAccount masks on a null payload or empty account id", () => {
  expect(burndownForAccount(null, "claude", "claude-a")).toBeNull();
  expect(burndownForAccount(burndownPayload({ claudeAccountId: null }), "claude", "claude-a")).toBeNull();
  expect(burndownForAccount(burndownPayload(), "claude", "")).toBeNull();
});

test("idealRemaining runs a straight 100→0 line across the window", () => {
  expect(idealRemaining(start, reset, start)).toBe(100);
  expect(idealRemaining(start, reset, reset)).toBe(0);
  expect(idealRemaining(start, reset, start + week / 2)).toBeCloseTo(50, 5);
});

test("idealRemaining clamps outside the window and guards a zero-length window", () => {
  expect(idealRemaining(start, reset, start - 999)).toBe(100);
  expect(idealRemaining(start, reset, reset + 999)).toBe(0);
  expect(idealRemaining(start, start, start)).toBe(0);
});

test("mergeSamples dedupes by second, keeping the last value, and sorts ascending", () => {
  const merged = mergeSamples(
    [{ t: 30, remaining: 90 }, { t: 10, remaining: 100 }],
    [{ t: 30, remaining: 80 }, { t: 20, remaining: 95 }],
  );
  expect(merged).toEqual([
    { t: 10, remaining: 100 },
    { t: 20, remaining: 95 },
    { t: 30, remaining: 80 },
  ]);
});

const series = (samples: BurndownSeries["samples"]): BurndownSeries => ({
  windowStart: start,
  resetsAt: reset,
  windowSeconds: week,
  samples,
});

test("computePace flags burning ahead of pace when the curve sits below the diagonal", () => {
  // Halfway through the window the ideal says 50% left; the user has 30%.
  const now = start + week / 2;
  const pace = computePace(series([{ t: start, remaining: 100 }, { t: now, remaining: 30 }]), now);
  expect(pace).not.toBeNull();
  expect(pace!.ideal).toBeCloseTo(50, 5);
  expect(pace!.actual).toBe(30);
  expect(pace!.delta).toBeCloseTo(-20, 5);
  // Consumed 70% over half a week → hits 0 well before the reset.
  expect(pace!.zeroCrossing).not.toBeNull();
  expect(pace!.zeroCrossing! - now).toBeCloseTo((30 / 70) * (week / 2), 0);
  expect(pace!.zeroCrossing!).toBeLessThan(reset);
});

test("computePace reports underuse when the curve sits above the diagonal", () => {
  const now = start + week / 2;
  const pace = computePace(series([{ t: start, remaining: 100 }, { t: now, remaining: 80 }]), now);
  expect(pace!.delta).toBeCloseTo(30, 5);
});

test("computePace returns null without a defined window or any samples", () => {
  expect(computePace({ windowStart: null, resetsAt: reset, windowSeconds: week, samples: [{ t: 1, remaining: 5 }] }, 1)).toBeNull();
  expect(computePace(series([]), start)).toBeNull();
});

test("computePace leaves zeroCrossing null when nothing has been consumed", () => {
  const pace = computePace(series([{ t: start, remaining: 100 }]), start);
  expect(pace!.zeroCrossing).toBeNull();
});

test("computePace suppresses the projection for a flat series", () => {
  const now = start + week / 2;
  const pace = computePace(series([{ t: start, remaining: 50 }, { t: now, remaining: 50 }]), now);
  expect(pace!.zeroCrossing).toBeNull();
});

test("computePace suppresses the projection when the quota is climbing (a refill)", () => {
  const now = start + week / 2;
  const pace = computePace(series([{ t: start, remaining: 30 }, { t: now, remaining: 60 }]), now);
  expect(pace!.zeroCrossing).toBeNull();
});

test("computePace suppresses the projection for a mid-window refill even when it ends below the start", () => {
  const third = week / 3;
  // 80 → 20 → 60: net drop is positive, but the 20 → 60 rise is a refill.
  const pace = computePace(
    series([
      { t: start, remaining: 80 },
      { t: start + third, remaining: 20 },
      { t: start + 2 * third, remaining: 60 },
    ]),
    start + 2 * third,
  );
  expect(pace!.zeroCrossing).toBeNull();
});

test("computePace tolerates sub-epsilon sampling jitter on a draining series", () => {
  const day = 86_400;
  const pace = computePace(
    series([
      { t: start, remaining: 60 },
      { t: start + day, remaining: 39.8 },
      { t: start + 2 * day, remaining: 40.1 }, // +0.3 rise, within jitter tolerance
      { t: start + 3 * day, remaining: 39.5 },
    ]),
    start + 3 * day,
  );
  expect(pace!.zeroCrossing).not.toBeNull();
});

test("computePace projects from the observed slope, not an assumed full start", () => {
  // Never hit 100%: 60% → 40% over a day → 2%/half-day, so ~20 half-days to 0.
  const day = 86_400;
  const pace = computePace(series([{ t: start, remaining: 60 }, { t: start + day, remaining: 40 }]), start + day);
  // 40% remaining at 20%/day → 2 more days.
  expect(pace!.zeroCrossing! - (start + day)).toBeCloseTo(2 * day, 0);
});

test("computePace's projection runs out at the zero crossing, before the reset", () => {
  const day = 86_400;
  const last = { t: start + 3 * day, remaining: 40 };
  const pace = computePace(series([{ t: start, remaining: 100 }, last]), last.t)!;
  expect(pace.projection).toEqual({ kind: "runs-out", from: last, at: pace.zeroCrossing!, remaining: 0 });
  expect(pace.zeroCrossing!).toBeCloseTo(start + 5 * day, 0);
});

test("computePace's projection lasts to the reset with what is left then", () => {
  const day = 86_400;
  const last = { t: start + 3 * day, remaining: 79 };
  const pace = computePace(series([{ t: start, remaining: 100 }, last]), last.t)!;
  // 7 points a day: 21 spent in three days, 49 in seven.
  expect(pace.projection).toMatchObject({ kind: "lasts", from: last, at: reset });
  expect(pace.projection!.remaining).toBeCloseTo(51, 6);
  // Nothing spent yet between the readings: it lasts at the level it has.
  expect(computePace(series([{ t: start, remaining: 100 }, { t: start + day, remaining: 100 }]), start + day)!.projection).toMatchObject({ kind: "lasts", remaining: 100 });
});

test("computePace's projection meeting 0% exactly at the reset runs out there", () => {
  const half = { t: start + week / 2, remaining: 50 };
  expect(computePace(series([{ t: start, remaining: 100 }, half]), half.t)!.projection).toMatchObject({ kind: "runs-out", at: reset });
});

test("computePace's projection of an empty week is spent since its first empty reading, or since the refusal joined to it", () => {
  const empty = [{ t: start, remaining: 100 }, { t: start + 7_200, remaining: 0 }, { t: start + 7_800, remaining: 0 }];
  expect(computePace(series(empty), start + 7_800)!.projection).toMatchObject({ kind: "spent", at: start + 7_200 });
  const refused = { ...series(empty), hits: [{ at: start + 7_000, sources: ["reading" as const, "provider-event" as const] }] };
  expect(computePace(refused, start + 7_800)!.projection).toMatchObject({ kind: "spent", at: start + 7_000 });
});

test("computePace gives no projection without a pace: one reading, or a refill", () => {
  expect(computePace(series([{ t: start, remaining: 90 }]), start)!.projection).toBeNull();
  expect(computePace(series([{ t: start, remaining: 40 }, { t: start + 600, remaining: 90 }]), start + 600)!.projection).toBeNull();
});

/* ---------------------------------------------------- burndownSegments */

const NOW = start + 3 * 86_400;
const winStart = NOW - 86_400;
const seriesOf = (samples: { t: number; remaining: number }[], over: Partial<BurndownSeries> = {}): BurndownSeries => ({
  windowStart: winStart,
  resetsAt: winStart + week,
  windowSeconds: week,
  samples,
  lastReading: samples[samples.length - 1] ?? null,
  ...over,
});

test("burndownSegments joins samples within the gap threshold into one solid run", () => {
  const out = burndownSegments(seriesOf([0, 300, 600, 900].map((d, i) => ({ t: NOW - 900 + d, remaining: 90 - i }))), NOW);
  expect(out.known.length).toBe(1);
  expect(out.known[0].length).toBe(4);
  expect(out.kind).toBe("partial"); // the first sample is late: the lead from the window's opening is dashed
});

test("burndownSegments draws a gap longer than the threshold dashed and keeps both runs solid", () => {
  const a = { t: winStart, remaining: 100 };
  const b = { t: winStart + 600, remaining: 98 };
  const c = { t: winStart + 600 + GAP_S + 1, remaining: 90 };
  const d = { t: NOW, remaining: 70 };
  const out = burndownSegments(seriesOf([a, b, c, d]), NOW);
  expect(out.known.map((run) => run.length)).toEqual([2, 1, 1]);
  expect(out.estimated).toContainEqual([b, c]);
  expect(out.estimated).toContainEqual([c, d]);
  expect(out.kind).toBe("partial");
  expect(out.levelEstimated).toBe(false);
  expect(out.level).toBe(70);
});

test("burndownSegments tolerates a gap of exactly the threshold", () => {
  const a = { t: NOW - GAP_S - 10, remaining: 80 };
  const b = { t: NOW - 10, remaining: 79 };
  const out = burndownSegments(seriesOf([a, b], { windowStart: a.t, resetsAt: a.t + week }), NOW);
  expect(out.known).toEqual([[a, b]]);
  expect(out.estimated).toEqual([]);
  expect(out.kind).toBe("fresh");
});

test("burndownSegments dashes a lead from the window's opening to a late first sample", () => {
  const first = { t: winStart + 2 * 3600, remaining: 90 };
  const last = { t: NOW, remaining: 60 };
  const out = burndownSegments(seriesOf([first, { t: NOW - 300, remaining: 61 }, last]), NOW);
  expect(out.estimated[0]).toEqual([{ t: winStart, remaining: 100 }, first]);
  expect(out.kind).toBe("partial");
});

test("burndownSegments continues a stale last reading flat to now and marks the level estimated", () => {
  const last = { t: NOW - 6 * 3600, remaining: 55 };
  const out = burndownSegments(seriesOf([{ t: winStart, remaining: 100 }, { t: winStart + 300, remaining: 99 }, last]), NOW);
  expect(out.estimated).toContainEqual([last, { t: NOW, remaining: 55 }]);
  expect(out.level).toBe(55);
  expect(out.levelEstimated).toBe(true);
  expect(out.lastObservedAt).toBe(last.t);
  expect(out.kind).toBe("stale");
});

test("burndownSegments with a fresh last sample adds nothing after it", () => {
  const out = burndownSegments(seriesOf([{ t: winStart, remaining: 100 }, { t: winStart + 600, remaining: 97 }, { t: winStart + 1200, remaining: 95 }], { windowStart: winStart }), winStart + 1300);
  expect(out.estimated).toEqual([]);
  expect(out.levelEstimated).toBe(false);
  expect(out.kind).toBe("fresh");
});

test("burndownSegments reports a reset since the last reading as an assumed-full dashed line", () => {
  const out = burndownSegments(seriesOf([], { lastReading: { t: winStart - 3600, remaining: 8 } }), NOW);
  expect(out.kind).toBe("reset");
  expect(out.estimated).toEqual([[{ t: winStart, remaining: 100 }, { t: NOW, remaining: 100 }]]);
  expect(out.level).toBe(100);
  expect(out.levelEstimated).toBe(true);
  expect(out.known).toEqual([]);
});

test("burndownSegments draws a never-observed account as a dashed 100% line with an unknown level", () => {
  const out = burndownSegments(seriesOf([], { lastReading: null }), NOW);
  expect(out.kind).toBe("none");
  expect(out.level).toBeNull();
  expect(out.estimated).toEqual([[{ t: winStart, remaining: 100 }, { t: NOW, remaining: 100 }]]);
  const unknownWindow = burndownSegments(seriesOf([], { windowStart: null, resetsAt: null, lastReading: null }), NOW);
  expect(unknownWindow.estimated).toEqual([[{ t: NOW - week, remaining: 100 }, { t: NOW, remaining: 100 }]]);
});

/* ---------------------------------------------------------- buildSeries */

const liveWindow = (usedPercent: number, extra: Partial<{ resetsAt: number | null; observedAt: number | null }> = {}) => ({ usedPercent, resetsAt: NOW + 5 * 86_400, ...extra });

test("buildSeries stamps the live point at its observation time, not at now", () => {
  const observedAt = NOW - 4 * 3600;
  const series = buildSeries([], [], liveWindow(40, { observedAt }), NOW, week, null);
  expect(series.samples).toEqual([{ t: observedAt, remaining: 60 }]);
  const viaLiveAt = buildSeries([], [], liveWindow(40), NOW, week, null, NOW - 7200);
  expect(viaLiveAt.samples).toEqual([{ t: NOW - 7200, remaining: 60 }]);
  expect(buildSeries([], [], liveWindow(40), NOW, week, null).samples).toEqual([{ t: NOW, remaining: 60 }]);
});

test("buildSeries never stamps a live point in the future", () => {
  const series = buildSeries([], [], liveWindow(40, { observedAt: NOW + 500 }), NOW, week, null);
  expect(series.samples[0].t).toBe(NOW);
});

test("buildSeries rolls a past reset forward, drops the old window's samples and keeps the last reading", () => {
  const oldReset = NOW - 3600;
  const old = { t: oldReset - 86_400, remaining: 12 };
  const series = buildSeries([old], [], liveWindow(88, { resetsAt: oldReset, observedAt: oldReset - 600 }), NOW, week, null);
  expect(series.resetsAt).toBe(oldReset + week);
  expect(series.windowStart).toBe(oldReset);
  expect(series.samples).toEqual([]);
  expect(series.lastReading).toEqual({ t: oldReset - 600, remaining: 12 });
});

test("buildSeries without a live reading charts the stored history and reports its newest sample", () => {
  const forward = [{ t: NOW - 7200, remaining: 70 }, { t: NOW - 3600, remaining: 65 }];
  const series = buildSeries(forward, [], null, NOW, week, NOW + 86_400);
  expect(series.samples).toEqual(forward);
  expect(series.lastReading).toEqual(forward[1]);
});

/* ------------------------------------------------------- 5-hour windows */

const H5 = WINDOW_SECONDS.session;
const W0 = 1_800_000_000;
const W1 = W0 + week;

/** Read times every five minutes from `a` through `b`. */
const every = (a: number, b: number, step = 300): number[] => Array.from({ length: Math.floor((b - a) / step) + 1 }, (_, i) => a + i * step);
const weeklyAt = (times: number[], remaining: (t: number) => number = () => 80): LimitSample[] => times.map((t) => ({ t, remaining: remaining(t) }));
const sessionAt = (times: number[], resetsAt: number | undefined, used: (i: number) => number): StoredLimitSample[] =>
  times.map((t, i) => (resetsAt === undefined ? { t, remaining: 100 - used(i) } : { t, remaining: 100 - used(i), resetsAt }));
const gridOf = (over: Partial<FiveHourGridInput>) => fiveHourGrid({
  session: [], weekly: [], limitEvents: [], from: W0, to: W1, windowSeconds: H5, now: W0 + 2 * 86_400, sessionReported: false, ...over,
});

test("fiveHourGrid places consecutive windows where their reset moments say", () => {
  const a = W0 + 3600, endA = a + H5, endB = endA + H5, now = endB + 600;
  const session = [
    ...sessionAt(every(a, endA - 300), endA, (i) => Math.min(40, i)),
    ...sessionAt(every(endA, endB - 300), endB, (i) => Math.min(25, i)),
  ];
  const { fiveHour, hits } = gridOf({ session, weekly: weeklyAt(every(W0, now)), now });
  expect(fiveHour!.windows.map((w) => [w.start, w.end, w.endedAt, w.usedPercent, w.readings])).toEqual([[a, endA, endA, 40, 60], [endA, endB, endB, 25, 60]]);
  expect(fiveHour!.windows[0]!.firstReadingAt).toBe(a);
  expect(fiveHour!.windows[0]!.lastReadingAt).toBe(endA - 300);
  expect(fiveHour!.windowSeconds).toBe(H5);
  expect(fiveHour!.noData).toEqual([]);
  expect(hits).toEqual([]);
});

test("fiveHourGrid merges reset moments within the jitter and splits them beyond it", () => {
  const reset = W0 + 600 + 3 * 3600;
  const weekly = weeklyAt(every(W0, W0 + 1200));
  const merged = gridOf({ now: W0 + 1200, weekly, session: [{ t: W0 + 600, remaining: 90, resetsAt: reset }, { t: W0 + 900, remaining: 88, resetsAt: reset + RESET_JITTER_S - 1 }] });
  expect(merged.fiveHour!.windows.map((w) => [w.end, w.readings])).toEqual([[reset + RESET_JITTER_S - 1, 2]]);
  const split = gridOf({ now: W0 + 1200, weekly, session: [{ t: W0 + 600, remaining: 90, resetsAt: reset }, { t: W0 + 900, remaining: 88, resetsAt: reset + RESET_JITTER_S + 1 }] });
  expect(split.fiveHour!.windows).toHaveLength(2);
});

test("fiveHourGrid rejoins interleaved readings to their own window", () => {
  // B opened after A's first reading; its reading comes between two of A's, as a backfill row lands between forward rows.
  const resetA = W0 + 3 * 3600, resetB = W0 + 900 + H5 - 60;
  const session: StoredLimitSample[] = [
    { t: W0 + 600, remaining: 90, resetsAt: resetA },
    { t: W0 + 900, remaining: 70, resetsAt: resetB },
    { t: W0 + 1200, remaining: 85, resetsAt: resetA + 30 },
  ];
  const { fiveHour } = gridOf({ now: W0 + 1500, weekly: weeklyAt(every(W0, W0 + 1500)), session });
  expect(fiveHour!.windows.map((w) => [w.end, w.readings, w.usedPercent])).toEqual([[resetA + 30, 2, 15], [resetB, 1, 30]]);
});

test("fiveHourGrid ends a window early where the next one began, never before its own last reading", () => {
  const a = W0 + 3600, endA = a + H5;
  // A reset two hours in: the next window's first request comes ten minutes after the last reading.
  const nextFirst = a + 7200 + 600, endB = nextFirst + H5;
  const session = [...sessionAt(every(a, a + 7200), endA, (i) => i), ...sessionAt(every(nextFirst, nextFirst + 3600), endB, () => 5)];
  const now = nextFirst + 3600;
  const { fiveHour } = gridOf({ now, weekly: weeklyAt(every(W0, now)), session });
  const [first, second] = fiveHour!.windows;
  expect(first!.end).toBe(endA);
  expect(first!.endedAt).toBe(nextFirst);
  expect(drawnStart(fiveHour!.windows, 1)).toBe(second!.start);
  // The provider places the next window's opening before this one's last reading: it is drawn from that reading.
  const lateStart = a + 7200 - 900;
  const overlap = gridOf({ now, weekly: weeklyAt(every(W0, now)), session: [...sessionAt(every(a, a + 7200), endA, (i) => i), ...sessionAt(every(a + 7500, a + 9000), lateStart + H5, () => 5)] });
  expect(overlap.fiveHour!.windows[0]!.endedAt).toBe(a + 7200);
  expect(drawnStart(overlap.fiveHour!.windows, 1)).toBe(a + 7200);
  const columns = gridSegments(overlap.fiveHour!, W0, now).filter((segment) => segment.kind === "window");
  expect(columns[0]!.to).toBeLessThanOrEqual(columns[1]!.from);
});

test("fiveHourGrid calls a read gap of 19 minutes observed and one of 21 minutes no data", () => {
  const gapAt = W0 + 3600;
  const reads = (gap: number) => weeklyAt([...every(W0, gapAt), ...every(gapAt + gap, gapAt + gap + 3600)]);
  const observed = gridOf({ now: gapAt + 19 * 60 + 3600, weekly: reads(19 * 60), sessionReported: true });
  expect(observed.fiveHour!.noData).toEqual([]);
  const missing = gridOf({ now: gapAt + 21 * 60 + 3600, weekly: reads(21 * 60), sessionReported: true });
  expect(missing.fiveHour!.noData).toEqual([{ from: gapAt, to: gapAt + 21 * 60, reason: "no-readings" }]);
});

test("fiveHourGrid counts the lead and the tail as no data only past the gap threshold", () => {
  const atEdge = (offset: number) => {
    const first = W0 + GAP_S + offset;
    const last = first + 300 * 24;
    return gridOf({ now: last + GAP_S + offset, weekly: weeklyAt(every(first, last)), sessionReported: true });
  };
  expect(atEdge(0).fiveHour!.noData).toEqual([]);
  const past = atEdge(1);
  const last = W0 + GAP_S + 1 + 300 * 24;
  expect(past.fiveHour!.noData).toEqual([
    { from: W0, to: W0 + GAP_S + 1, reason: "no-readings" },
    { from: last, to: last + GAP_S + 1, reason: "no-readings" },
  ]);
});

test("fiveHourGrid reads a session sample whose reset already passed as idle", () => {
  const times = every(W0, W0 + 3600);
  const { fiveHour } = gridOf({ now: W0 + 3600, weekly: weeklyAt(times), session: times.map((t) => ({ t, remaining: 100, resetsAt: t - 10 })) });
  expect(fiveHour!.windows).toEqual([]);
  expect(fiveHour!.noData).toEqual([]);
  expect(gridSegments(fiveHour!, W0, W0 + 3600)).toEqual([{ kind: "idle", from: W0, to: W0 + 3600 }]);
});

test("fiveHourGrid reads a weekly reading with no session window as idle when the plan reports one", () => {
  const { fiveHour } = gridOf({ now: W0 + 3600, weekly: weeklyAt(every(W0, W0 + 3600)), sessionReported: true });
  expect(fiveHour).toEqual({ windowSeconds: H5, windows: [], noData: [] });
});

test("fiveHourGrid reads a reading that names no open window as idle, between two windows and after readings with no reset moment", () => {
  const a = W0 + 3600, endA = a + H5, b = endA + 2 * 3600, endB = b + H5, now = b + 3600;
  const session = [
    ...sessionAt(every(W0, a - 300), undefined, () => 10),
    ...sessionAt(every(a, endA - 300), endA, () => 40),
    ...every(endA, b - 300).map((t) => ({ t, remaining: 100, resetsAt: null })),
    ...sessionAt(every(b, now), endB, () => 5),
  ];
  const { fiveHour } = gridOf({ now, weekly: weeklyAt(every(W0, now)), session });
  expect(gridSegments(fiveHour!, W0, now).map((part) => [part.kind, part.from, part.to])).toEqual([
    ["no-data", W0, a], ["window", a, endA], ["idle", endA, b], ["window", b, endB],
  ]);
});

test("a stored sample keeps the reset moment, says when no window is open, and leaves an unknown window unnamed", () => {
  expect(storedSample(5, { usedPercent: 12, resetsAt: 900.4 })).toEqual({ t: 5, remaining: 88, resetsAt: 900 });
  expect(storedSample(5, { usedPercent: 0, resetsAt: 900 })).toEqual({ t: 5, remaining: 100, resetsAt: 900 });
  expect(storedSample(5, { usedPercent: 0, resetsAt: null })).toEqual({ t: 5, remaining: 100, resetsAt: null });
  expect("resetsAt" in storedSample(5, { usedPercent: 12, resetsAt: null })).toBe(false);
});

test("fiveHourGrid marks session readings without a reset moment as their own no-data span", () => {
  const known = W0 + 7200 + 300, reset = known + H5;
  const session = [...sessionAt(every(W0, W0 + 7200), undefined, () => 10), ...sessionAt(every(known, known + 1800), reset, () => 12)];
  const now = known + 1800;
  const { fiveHour } = gridOf({ now, weekly: weeklyAt(every(W0, now)), session });
  expect(fiveHour!.noData).toEqual([{ from: W0, to: known, reason: "no-reset-moment" }]);
  expect(fiveHour!.windows.map((w) => w.end)).toEqual([reset]);
  // With no reset moment anywhere the grid still exists, so the chart never claims the plan has no 5-hour window.
  const old = gridOf({ now: W0 + 7200, weekly: weeklyAt(every(W0, W0 + 7200)), session: sessionAt(every(W0, W0 + 7200), undefined, () => 10) });
  expect(old.fiveHour).not.toBeNull();
  expect(old.fiveHour!.noData.map((span) => [span.from, span.reason])).toEqual([[W0, "no-reset-moment"]]);
});

test("fiveHourGrid marks a reading hit and attributes refusals by the governing window", () => {
  const a = W0 + 3600, endA = a + H5;
  const b = endA + 3600, endB = b + H5;
  const c = endB + 3600, endC = c + H5;
  const now = endC + 600;
  const session = [
    ...sessionAt(every(a, a + 7200), endA, (i) => Math.min(100, i * 5)),
    ...sessionAt(every(b, b + 10_800), endB, () => 70),
    ...sessionAt(every(c, c + 3600), endC, () => 20),
  ];
  const weekly = weeklyAt(every(W0, now), (t) => (t >= c ? 5 : 60));
  const refusedA = a + 6300, refusedB = b + 10_800 + 60, refusedWeek = c + 3600;
  const { fiveHour, hits } = gridOf({ now, weekly, session, limitEvents: [refusedA, refusedB, refusedWeek] });
  const [windowA, windowB, windowC] = fiveHour!.windows;
  // The reading reached 100% at the twentieth read; the later refusal adds its source and keeps the earlier moment.
  expect(windowA!.hit).toEqual({ at: a + 6000, sources: ["reading", "provider-event"] });
  // 70% used in the 5-hour window against 40% of the week: the 5-hour window refused.
  expect(windowB!.hit).toEqual({ at: refusedB, sources: ["provider-event"] });
  // 20% against 95%: the week refused.
  expect(windowC!.hit).toBeNull();
  expect(hits).toEqual([{ at: refusedWeek, sources: ["provider-event"] }]);
});

test("fiveHourGrid gives one weekly hit per run of 0% readings and joins a refusal inside it", () => {
  const empty = W0 + 7200, now = W0 + 4 * 3600;
  const weekly = weeklyAt(every(W0, now), (t) => (t >= empty && t < empty + 3600 ? 0 : t >= empty + 7200 ? 0 : 30));
  const { hits } = gridOf({ now, weekly, sessionReported: true, limitEvents: [empty + 600] });
  expect(hits).toEqual([{ at: empty, sources: ["reading", "provider-event"] }, { at: empty + 7200, sources: ["reading"] }]);
});

test("fiveHourGrid is null when the account reported no 5-hour window this week", () => {
  const { fiveHour, hits } = gridOf({ now: W0 + 3600, weekly: weeklyAt(every(W0, W0 + 3600)) });
  expect(fiveHour).toBeNull();
  expect(hits).toEqual([]);
});

test("fiveHourGrid keeps the running window past now and the grid splits the rest into idle and no data", () => {
  const now = W0 + 12 * 3600;
  const a = now - 3600, endA = a + H5;
  const session = sessionAt(every(a, now), endA, (i) => i);
  // Read from the start, then nobody read for two hours before the window opened.
  const weekly = weeklyAt([...every(W0, W0 + 8 * 3600), ...every(a, now)]);
  const { fiveHour } = gridOf({ now, weekly, session });
  expect(fiveHour!.windows.map((w) => [w.start, w.endedAt])).toEqual([[a, endA]]);
  expect(endA).toBeGreaterThan(now);
  const parts = gridSegments(fiveHour!, W0, now);
  expect(parts.map((part) => [part.kind, part.from, part.to])).toEqual([
    ["idle", W0, W0 + 8 * 3600],
    ["no-data", W0 + 8 * 3600, a],
    ["window", a, endA],
  ]);
});

test("fiveHourGrid keeps the reading that names its window when two share a second", () => {
  const t0 = W0 + 600, reset = t0 + H5;
  const { fiveHour } = gridOf({ now: t0 + 300, weekly: weeklyAt(every(W0, t0 + 300)), session: [{ t: t0, remaining: 90 }, { t: t0, remaining: 90, resetsAt: reset }] });
  expect(fiveHour!.windows.map((w) => w.end)).toEqual([reset]);
  expect(fiveHour!.noData).toEqual([]);
});

test("fiveHourGrid weighs a refusal against its window's own readings, never an expired reading near its reset", () => {
  const at = (h: number, m: number, s = 0) => W0 + h * 3600 + m * 60 + s;
  // 40% used at 10:55 opens the window ending 11:01. At 11:00:30 a reading names the reset 11:00, already past:
  // it is idle, so no window holds it, though its reset lies within the jitter of this window's.
  const session: StoredLimitSample[] = [
    { t: at(10, 55), remaining: 60, resetsAt: at(11, 1) },
    { t: at(11, 0, 30), remaining: 10, resetsAt: at(11, 0) },
  ];
  const refused = at(11, 0, 45), now = at(11, 2);
  const weekly = weeklyAt(every(at(10, 40), now, 60), () => 50);
  const { fiveHour, hits } = gridOf({ now, session, weekly, limitEvents: [refused] });
  expect(fiveHour!.windows.map((w) => [w.end, w.readings, w.usedPercent])).toEqual([[at(11, 1), 1, 40]]);
  // 40% of the 5-hour window against 50% of the week: the week governs.
  expect(fiveHour!.windows[0]!.hit).toBeNull();
  expect(hits).toEqual([{ at: refused, sources: ["provider-event"] }]);
});

test("fiveHourGrid keeps one legacy reading's reason through the horizon, and up to an unread tail", () => {
  // One session reading with no reset moment and one weekly reading at the week's start, opened five minutes later.
  const single = gridOf({ now: W0 + 300, weekly: [{ t: W0, remaining: 80 }], session: [{ t: W0, remaining: 90 }] });
  expect(single.fiveHour!.windows).toEqual([]);
  expect(single.fiveHour!.noData).toEqual([{ from: W0, to: W0 + 300, reason: "no-reset-moment" }]);
  expect(gridSegments(single.fiveHour!, W0, W0 + 300)).toEqual([{ kind: "no-data", from: W0, to: W0 + 300, reason: "no-reset-moment" }]);
  // Past the gap threshold the tail is unread, and the legacy run ends at its last reading.
  const last = W0 + 600, now = last + GAP_S + 1;
  const tail = gridOf({ now, weekly: weeklyAt(every(W0, last)), session: sessionAt(every(W0, last), undefined, () => 10) });
  expect(tail.fiveHour!.noData).toEqual([
    { from: W0, to: last, reason: "no-reset-moment" },
    { from: last, to: now, reason: "no-readings" },
  ]);
});

test("gridSegments keeps a short observed idle stretch between windows and leaves out a sliver inside the reset jitter", () => {
  const at = (h: number, m: number) => W0 + h * 3600 + m * 60;
  // A window ends at 11:00; a weekly-only read at 11:05 sees none open; the next window opens at 11:10.
  const session = [...sessionAt(every(at(10, 0), at(10, 55)), at(11, 0), () => 30), ...sessionAt(every(at(11, 10), at(11, 30)), at(16, 10), () => 5)];
  const now = at(11, 30);
  const weekly = weeklyAt([...every(at(9, 55), at(10, 55)), at(11, 5), ...every(at(11, 10), now)]);
  const { fiveHour } = gridOf({ now, weekly, session });
  const parts = gridSegments(fiveHour!, at(9, 55), now);
  expect(parts.map((part) => [part.kind, part.from, part.to])).toEqual([
    ["window", at(9, 55), at(11, 0)],
    ["idle", at(11, 0), at(11, 10)],
    ["window", at(11, 10), at(16, 10)],
  ]);
  // Sixty seconds between two windows is within the uncertainty of their bounds.
  const sliver = gridSegments({ windowSeconds: H5, noData: [], windows: [
    { start: at(6, 0), end: at(11, 0), endedAt: at(11, 0), usedPercent: 30, firstReadingAt: at(10, 0), lastReadingAt: at(10, 55), readings: 12, hit: null },
    { start: at(11, 1), end: at(16, 1), endedAt: at(16, 1), usedPercent: 5, firstReadingAt: at(11, 1), lastReadingAt: at(11, 30), readings: 6, hit: null },
  ] }, at(10, 0), now);
  expect(sliver.map((part) => part.kind)).toEqual(["window", "window"]);
});
