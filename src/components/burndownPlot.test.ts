import { expect, test } from "bun:test";

import { computePace, WINDOW_SECONDS } from "@/lib/burndown";
import type { BurndownSeries, LimitSample } from "@/lib/types";

import { axisMarks, centredInside, idealSamples, labelSpot, levelAt, linePoints, lineRange, pathOf, plotScale, sliceLine, tickSpot, type PlotPoint } from "./burndownPlot";

const DAY = 86_400;
const START = 1_790_000_000;
const WEEK = WINDOW_SECONDS.weekly;
const W = 340;
const H = 184;

const week = (samples: LimitSample[]): BurndownSeries => ({ windowStart: START, resetsAt: START + WEEK, windowSeconds: WEEK, samples });

test("100% is the plot's top edge, 0% its bottom edge, and the week runs from side to side", () => {
  const scale = plotScale(week([]), START + DAY, W, H);
  expect(scale.y(100)).toBe(0);
  expect(scale.y(0)).toBe(H);
  expect(scale.y(50)).toBe(H / 2);
  expect(scale.x(START)).toBe(0);
  expect(scale.x(START + WEEK)).toBe(W);
});

test("a line at 100% or 0% is held inside the edge by half its stroke, so none of it is cut", () => {
  const scale = plotScale(week([]), START + DAY, W, H);
  const [full, empty] = linePoints(scale, [{ t: START, remaining: 100 }, { t: START + WEEK, remaining: 0 }], 2);
  expect(full).toEqual({ x: 0, y: 1 });
  expect(empty).toEqual({ x: W, y: H - 1 });
  // A level away from the edges is not moved.
  expect(linePoints(scale, [{ t: START, remaining: 50 }], 2)[0]!.y).toBe(H / 2);
});

test("a dot on a corner or past a side stays whole inside the plot", () => {
  const scale = plotScale(week([]), START + DAY, W, H);
  expect(scale.hold(START, 100, 5)).toEqual({ x: 5, y: 5 });
  expect(scale.hold(START + WEEK, 0, 5)).toEqual({ x: W - 5, y: H - 5 });
  expect(scale.hold(START + 3 * WEEK, 40, 5).x).toBe(W - 5);
  expect(scale.x(START - DAY)).toBe(0);
});

test("the even-pace line joins the two corners", () => {
  const series = week([]);
  const scale = plotScale(series, START + DAY, W, H);
  expect(idealSamples(series, scale).map((sample) => sample.remaining)).toEqual([100, 0]);
  expect(idealSamples({ ...series, windowStart: null }, scale)).toEqual([]);
});

test("a line is read and cut at moments between its samples, and not outside them", () => {
  const line = [{ t: 0, remaining: 100 }, { t: 100, remaining: 60 }, { t: 200, remaining: 60 }];
  expect(levelAt(line, 50)).toBe(80);
  expect(levelAt(line, 200)).toBe(60);
  expect(levelAt(line, 201)).toBeNull();
  expect(sliceLine(line, 50, 150)).toEqual([{ t: 50, remaining: 80 }, { t: 100, remaining: 60 }, { t: 150, remaining: 60 }]);
  expect(sliceLine(line, -50, 50)).toEqual([{ t: 0, remaining: 100 }, { t: 50, remaining: 80 }]);
  expect(sliceLine(line, 300, 400)).toEqual([]);
});

/** The curve to now, its projection, and where the label goes for a pace. */
function labelFor(now: number, left: number, width: number, size: { width: number; height: number }) {
  const series = week([{ t: START, remaining: 100 }, { t: now, remaining: left }]);
  const projection = computePace(series, now)!.projection!;
  const scale = plotScale(series, now, width, H);
  const lines = [series.samples, [projection.from, { t: projection.at, remaining: projection.remaining }]].map((samples) => linePoints(scale, samples, 2));
  const point = scale.hold(projection.at, projection.remaining, 4);
  const faint = [linePoints(scale, idealSamples(series, scale), 1), [{ x: 0, y: H / 2 }, { x: width, y: H / 2 }]];
  const spot = labelSpot({ size, point, width, height: H, lines, faint });
  // Four px clear of every stroke, all of them 2 px wide or less.
  const crossed = [...lines, ...faint].some((line) => {
    const run = lineRange(line, spot.left - 5, spot.left + size.width + 5);
    return run !== null && run.max > spot.top - 5 && run.min < spot.top + size.height + 5;
  });
  return { spot, point, crossed };
}

const PACES = [
  ["mid-week", 3 * DAY, 40],
  ["near now", 3 * DAY, 2],
  ["near the right edge", 3 * DAY, 57.5],
  ["at the right edge, with some left", 3 * DAY, 73],
  ["at the right edge, almost untouched", 3 * DAY, 99],
  ["an hour into the week", 3_600, 97],
] as const;
const LABELS = [[370, { width: 74, height: 11 }], [330, { width: 74, height: 11 }], [370, { width: 88, height: 13 }], [330, { width: 88, height: 13 }]] as const;

test.each(PACES.flatMap(([name, age, left]) => LABELS.map(([width, size]) => [name, width, size.height, age, left, size] as const)))("the projection's label stays in the plot, near its point and clear of every line: %s, %d px wide, %d px text", (_name, width, _height, age, left, size) => {
  const { spot, point, crossed } = labelFor(START + age, left, width, size);
  expect(spot.left).toBeGreaterThanOrEqual(5);
  expect(spot.left + size.width).toBeLessThanOrEqual(width - 5);
  expect(spot.top).toBeGreaterThanOrEqual(5);
  expect(spot.top + size.height).toBeLessThanOrEqual(H - 5);
  expect(crossed).toBe(false);
  const dx = Math.max(spot.left - point.x, 0, point.x - spot.left - size.width);
  const dy = Math.max(spot.top - point.y, 0, point.y - spot.top - size.height);
  expect(Math.hypot(dx, dy)).toBeLessThan(50);
});

test("the label moves off a mark, and off the hatch when it can", () => {
  const base = { size: { width: 60, height: 11 }, point: { x: 100, y: 100 }, width: W, height: H, lines: [] };
  const free = labelSpot(base);
  expect(free.left).toBe(108);
  for (const box of [{ left: 120, top: 0, width: 1, height: H }, { left: 110, top: 95, width: 30, height: 12 }]) {
    for (const where of [{ marks: [box] }, { hatched: [box] }]) {
      const spot = labelSpot({ ...base, ...where });
      const apart = spot.left >= box.left + box.width + 5 || spot.left + 60 <= box.left - 5 || spot.top >= box.top + box.height + 5 || spot.top + 11 <= box.top - 5;
      expect(apart).toBe(true);
    }
  }
  // A plot hatched from side to side still gets its label, where it would have stood.
  expect(labelSpot({ ...base, hatched: [{ left: 0, top: 0, width: W, height: H }] })).toEqual(free);
});

test("a tick hangs under the curve, clear of a dot there, stands over it on the bottom edge, and is always whole", () => {
  const flat = (y: number) => [{ points: [{ x: 0, y }, { x: W, y }], half: 1.25 }];
  const spot = (y: number, dots: { at: PlotPoint; r: number }[] = [], lines = flat(y)) => tickSpot({ point: { x: 50, y }, length: 5, height: H, lines, dots });
  expect(spot(90)).toBe(90 + 3.5);
  expect(spot(1)).toBe(1 + 3.5);
  // Past a dot on the curve's way down, and still under it.
  const dot = { at: { x: 54, y: 95 }, r: 3.5 };
  const past = spot(90, [dot]);
  expect(past).toBeGreaterThan(90);
  expect(Math.hypot(4, Math.max(0, past - dot.at.y))).toBeGreaterThanOrEqual(dot.r + 2);
  expect(spot(H - 1)).toBe(H - 1 - 3.5 - 5);
  // Dots on both sides and no room at all: still inside the plot.
  const crowded = spot(90, Array.from({ length: 19 }, (_, i) => ({ at: { x: 50, y: i * 10 }, r: 6 })));
  expect(crowded).toBeGreaterThanOrEqual(0);
  expect(crowded + 5).toBeLessThanOrEqual(H);
});

test("a label centred on a point is moved only as far as keeps it inside", () => {
  expect(centredInside(170, 80, 0, W)).toBe(130);
  expect(centredInside(5, 80, 0, W)).toBe(0);
  expect(centredInside(W - 2, 80, 0, W)).toBe(W - 80);
});

test("the axis marks whole local days on a week, across a month's end, and hours on a 5-hour window", () => {
  const noon = new Date(2026, 10, 28, 12).getTime() / 1000;
  const days = axisMarks(noon, noon + WEEK);
  expect(days.map((mark) => new Date(mark.at * 1000).getDate())).toEqual([28, 29, 30, 1, 2, 3, 4, 5]);
  expect(days[0]!.from).toBe(noon);
  expect(days.at(-1)!.to).toBe(noon + WEEK);
  days.slice(1).forEach((mark, i) => expect(mark.from).toBe(days[i]!.to));
  expect(axisMarks(noon + 600, noon + 600 + 5 * 3600).map((mark) => new Date(mark.at * 1000).getHours())).toEqual([12, 13, 14, 15, 16, 17]);
});

test("a path names each point once", () => {
  const points: PlotPoint[] = [{ x: 0, y: 1 }, { x: 10.123, y: 20 }];
  expect(pathOf(points)).toBe("M 0.00,1.00 L 10.12,20.00");
});
