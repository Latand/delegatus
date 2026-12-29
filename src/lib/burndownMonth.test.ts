import { expect, test } from "bun:test";
import { buildBurndownMonth } from "./burndownMonth";

const H = 3600, D = H * 24, now = 21_000 * D;
const point = (t: number, remaining: number, resetsAt?: number | null) => ({ t, remaining, resetsAt });

test("four points including fractional readings, or more than six hours in either direction, open a window", () => {
  const t = now - D;
  const { windows } = buildBurndownMonth([
    point(t, 59.61, now), point(t + H, 63.6, now + 6 * H),
    point(t + 2 * H, 67.6, now + 6 * H),
    point(t + 3 * H, 50, now - 1), point(t + 4 * H, 48, now + 6 * H),
  ], now);
  expect(windows.map((w) => w.runs[0]![0]!.t)).toEqual([t, t + 2 * H, t + 3 * H, t + 4 * H]);
  expect(windows.map((w) => w.current)).toEqual([false, false, false, true]);
});

test("an early reset needs more than an hour of lead, a planned reset falls at its scheduled time", () => {
  for (const [lead, early] of [[H, false], [H + 1, true], [-H, false]] as const) {
    const reset = now - D;
    const { windows } = buildBurndownMonth([
      point(reset - 2 * H, 15, reset), point(reset - lead, 99, now + 6 * D),
    ], now);
    expect(windows[0]!.early).toBe(early);
    expect(windows[0]!.end).toBe(lead > 0 ? reset - lead : reset);
    expect(windows[1]!.start).toBe(windows[0]!.end);
  }
});

test("a single return to the exhausted week after reset cannot create another week or a second hit", () => {
  const t = now - H, reset = t + 7 * D;
  const { windows } = buildBurndownMonth([
    point(t - 300, 0, t), point(t, 100, reset), point(t + 300, 0, t), point(t + 600, 98, reset),
  ], now);
  expect(windows.map((w) => [w.runs[0]![0]!.t, w.exhaustedAt])).toEqual([[t - 300, t - 300], [t, null]]);
});

test("the old clock returning once after a clockless refill is stale only when the new week confirms it", () => {
  const t = now - H;
  const start = [point(t - 300, 29, t), point(t, 100, null), point(t + 300, 28, t)];
  const { windows } = buildBurndownMonth([...start, point(t + 600, 95, t + 7 * D)], now);
  expect(windows.map(w => w.remaining)).toEqual([29, 95]);
  expect(windows[1]!.runs).toEqual([[{ t, remaining: 100 }, { t: t + 600, remaining: 95 }]]);
  expect(buildBurndownMonth(start, now).windows[1]!.remaining).toBe(28);
  expect(buildBurndownMonth([...start, point(t + 600, 27, t)], now).windows[1]!.remaining).toBe(27);
  expect(buildBurndownMonth([...start, point(t + 600, 95, t)], now).windows[1]!.remaining).toBe(28);
});

test("a gap crossing the left edge is measured before clipping its hatch", () => {
  const from = now - 30 * D;
  for (const hours of [10, 11]) {
    const { gaps } = buildBurndownMonth([point(from - hours * H, 91, from + D), point(from + 2 * H, 80, from + D)], now);
    expect(gaps.filter(gap => gap.from === from)).toEqual(hours === 10 ? [] : [{ from, to: from + 2 * H }]);
  }
});

test("twelve hours can be joined, longer gaps split runs even across resets, and missing ends stay empty", () => {
  const a = now - 4 * D;
  const samples = [point(a, 81), point(a + 12 * H, 75), point(a + D + 1, 0), point(a + 3 * D, 90, now + D)];
  const { windows, gaps, from, to } = buildBurndownMonth(samples, now);
  expect(from).toBe(now - 30 * D);
  expect(to).toBe(now + 4 * D);
  expect(gaps).toEqual([{ from, to: a }, { from: a + 12 * H, to: a + D + 1 }, { from: a + D + 1, to: a + 3 * D }, { from: a + 3 * D, to: now }]);
  expect(windows.map((w) => w.runs.map((r) => r.length))).toEqual([[2, 1], [1]]);
  expect(windows[1]!.incomplete).toBe(true);
  expect(buildBurndownMonth([], now)).toEqual({ from, to, windows: [], gaps: [{ from, to: now }] });
});

test("a short history has no invented 100% reading, expired windows stay grey, and the first zero survives thinning", () => {
  const t = now - D;
  const samples = Array.from({ length: 60 }, (_, i) => point(t + i * 300, Math.max(0, 7 - i), t + 6 * H));
  const { windows } = buildBurndownMonth(samples, now);
  expect(windows).toHaveLength(1);
  const week = windows[0]!;
  expect(week.current).toBe(false);
  expect(week.exhaustedAt).toBe(t + 2100);
  expect(week.runs[0]!.map((p) => p.t)).toEqual([t, t + 2100, t + 6900, t + 14100, t + 17700]);
  expect(week.runs[0]![0]).toEqual({ t, remaining: 7 });
});

test("only measured runs inside the month are drawn, with the original exhaustion time for the clipped week", () => {
  const from = now - 30 * D;
  const { windows } = buildBurndownMonth([point(from - H, 0, from + D), point(from, 0, from + D), point(now + 1, 100)], now);
  expect(windows[0]!.exhaustedAt).toBe(from - H);
  expect(windows[0]!.runs).toEqual([[{ t: from, remaining: 0 }]]);
});

test("a stale poll immediately after a level-only refill is ignored, a sustained drop and a later refill are kept", () => {
  const t = now - D;
  const { windows } = buildBurndownMonth([
    point(t, 12), point(t + 300, 99), point(t + 600, 12), point(t + 900, 98),
    point(t + 1200, 40), point(t + 1500, 39), point(t + 2 * H, 99),
  ], now);
  expect(windows.map((week) => week.remaining)).toEqual([12, 39, 99]);
  expect(windows[2]!.reset).toBe(false);
  expect(windows[2]!.incomplete).toBe(true);
});

test("a missing clock keeps the current plan until a genuine refill", () => {
  const t = now - H, old = now + D, next = old + 6 * D;
  const start = [point(t, 61, old), point(t + 300, 60)];
  const { windows } = buildBurndownMonth([...start, point(t + 600, 59, next)], now);
  expect(windows.map(w => [w.remaining, w.early, w.end])).toEqual([[60, true, t + 600], [59, false, next]]);
  const refill = buildBurndownMonth([point(t, 61, old), point(t + 300, 100, null), point(t + 600, 94, next)], now);
  expect(refill.windows.map(w => w.remaining)).toEqual([61, 94]);
});

test("a stale clockless poll needs confirmation from the new week", () => {
  const t = now - H, plan = t + 7 * D;
  const start = [point(t - 300, 11, t), point(t, 100, plan), point(t + 300, 10)];
  const week = buildBurndownMonth([...start, point(t + 600, 94, plan)], now).windows;
  expect(week.map(w => w.remaining)).toEqual([11, 94]);
  expect(week[1]!.runs.flat().map(p => p.remaining)).toEqual([100, 94]);
  expect(buildBurndownMonth(start, now).windows[1]!.remaining).toBe(10);
  expect(buildBurndownMonth([...start, point(t + 600, 9, plan)], now).windows[1]!.remaining).toBe(9);
  expect(buildBurndownMonth([...start, point(t + 600, 94, plan + D)], now).windows[1]!.remaining).toBe(10);
});

test("the reset and its row survive the last measured point crossing the left edge", () => {
  const from = now - 30 * D, reset = from + 4 * H;
  const samples = [point(from - 16 * H, 63, reset), point(from - 8 * H, 57, reset),
    point(from - 2 * H, 48, reset), point(from + 5 * H, 100, reset + 7 * D)];
  for (const shift of [-3, 0, 4]) {
    const { windows } = buildBurndownMonth(samples, now + shift * H);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({ reset: true, end: reset, early: false, remaining: 48,
      last: { t: from - 2 * H, remaining: 48 } });
    expect(windows[0]!.runs).toHaveLength(shift < 0 ? 1 : 0);
  }
  expect(buildBurndownMonth(samples, now + 4 * H + 1).windows).toHaveLength(1);
});
