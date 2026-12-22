import { expect, test } from "bun:test";

import { computePace, WINDOW_SECONDS } from "@/lib/burndown";
import type { BurndownSeries, LimitSample } from "@/lib/types";

import { axisMarks, centredInside, crossTick, idealSamples, labelSpot, levelAt, lineGap, linePoints, lineRange, pathOf, plotScale, sliceLine, type PlotPoint } from "./burndownPlot";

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

test("the room between a box and a line is measured to its nearest corner, side or end, and is 0 across it", () => {
  const box = { left: 10, top: 10, width: 20, height: 10 };
  expect(lineGap(box, [{ x: 0, y: 25 }, { x: 100, y: 25 }])).toBe(5);
  expect(lineGap(box, [{ x: 33, y: 24 }, { x: 60, y: 90 }])).toBe(5);
  expect(lineGap(box, [{ x: 0, y: 30 }, { x: 40, y: -10 }])).toBe(0);
  expect(lineGap(box, [{ x: 0, y: 40 }, { x: 40, y: 0 }])).toBe(0);
  // Past the corner (30, 20), 45 degrees away from the line x + y = 60.
  expect(lineGap(box, [{ x: 0, y: 60 }, { x: 60, y: 0 }])).toBeCloseTo(10 / Math.SQRT2, 6);
});

const RING = 3.5;

/** The curve to now, its projection to the reset, and where what is left then is written. */
function labelFor(now: number, left: number, width: number, size: { width: number; height: number }) {
  const series = week([{ t: START, remaining: 100 }, { t: now, remaining: left }]);
  const projection = computePace(series, now)!.projection!;
  expect(projection.kind).toBe("lasts");
  const scale = plotScale(series, now, width, H);
  const lines = [series.samples, [projection.from, { t: projection.at, remaining: projection.remaining }]].map((samples) => linePoints(scale, samples, 2));
  const point = scale.hold(projection.at, projection.remaining, RING);
  const faint = [linePoints(scale, idealSamples(series, scale), 1), [{ x: 0, y: H / 2 }, { x: width, y: H / 2 }]];
  const spot = labelSpot({ size, point, r: RING, width, height: H, lines, faint });
  const box = { ...spot, ...size };
  const dx = Math.max(box.left - point.x - RING, 0, point.x - RING - box.left - size.width);
  const dy = Math.max(box.top - point.y - RING, 0, point.y - RING - box.top - size.height);
  return { box, point, ring: Math.hypot(dx, dy), clear: Math.min(...lines.map((line) => lineGap(box, line) - 1), ...faint.map((line) => lineGap(box, line) - 0.5)) };
}

const WIDTHS = [[370, { width: 80, height: 9 }], [330, { width: 80, height: 9 }], [330, { width: 46, height: 9 }]] as const;

test.each([["at a third", 73], ["almost untouched", 99]].flatMap(([name, left]) => WIDTHS.map(([width, size]) => [name, width, size.width, left, size] as const)))("what is left at the reset is written under its ring, clear of every line: %s, %d px wide, a label of %d px", (_name, width, _w, left, size) => {
  const { box, point, ring, clear } = labelFor(START + 3 * DAY, left as number, width, size);
  expect(ring).toBeLessThan(8);
  expect(ring).toBeGreaterThanOrEqual(3.99);
  expect(clear).toBeGreaterThanOrEqual(4);
  expect(box.top).toBeGreaterThan(point.y);
  expect(box.left + size.width).toBeGreaterThan(width - 13);
});

test.each(WIDTHS.flatMap(([width, size]) => [58, 60, 65].map((left) => [left, width, size.width, size] as const)))("a level near the corner leaves no room beside its ring, and the label stays whole and off the lines: %d%% now, %d px wide, a label of %d px", (left, width, _w, size) => {
  const { box, clear } = labelFor(START + 3 * DAY, left, width, size);
  expect(box.left).toBeGreaterThanOrEqual(5);
  expect(box.left + size.width).toBeLessThanOrEqual(width - 5);
  expect(box.top).toBeGreaterThanOrEqual(5);
  expect(box.top + size.height).toBeLessThanOrEqual(H - 5);
  expect(clear).toBeGreaterThanOrEqual(4);
});

test("the label moves off a mark, and off the hatch when it can", () => {
  const base = { size: { width: 60, height: 11 }, point: { x: W - RING, y: 100 }, r: RING, width: W, height: H, lines: [] };
  const free = labelSpot(base);
  expect(free).toEqual({ left: W - 65, top: 107.5 });
  for (const box of [{ left: W - 40, top: 104, width: 1, height: H - 104 }, { left: W - 30, top: 106, width: 30, height: 12 }]) {
    for (const where of [{ marks: [box] }, { hatched: [box] }]) {
      const spot = labelSpot({ ...base, ...where });
      const apart = spot.left >= box.left + box.width + 3.9 || spot.left + 60 <= box.left - 3.9 || spot.top >= box.top + box.height + 3.9 || spot.top + 11 <= box.top - 3.9;
      expect(apart).toBe(true);
    }
  }
  // A plot hatched from side to side still gets its label, where it would have stood.
  expect(labelSpot({ ...base, hatched: [{ left: 0, top: 0, width: W, height: H }] })).toEqual(free);
});

test("every tick is centred on the curve, cut at the plot's edge, and stops short of a dot or comes out from under it", () => {
  const tick = (point: PlotPoint, dots: { at: PlotPoint; r: number }[] = []) => crossTick({ point, reach: 5, height: H, dots });
  expect(tick({ x: 50, y: 90 })).toEqual({ top: 85, bottom: 95 });
  expect(tick({ x: 50, y: 1 })).toEqual({ top: 0, bottom: 6 });
  expect(tick({ x: 50, y: H - 1 })).toEqual({ top: H - 6, bottom: H });
  // A dot further down the curve shortens the lower half only; one out of reach changes nothing.
  const near = tick({ x: 50, y: 90 }, [{ at: { x: 54, y: 96 }, r: 3.5 }]);
  expect(near.top).toBe(85);
  expect(near.bottom).toBeGreaterThan(90);
  expect(Math.hypot(3.5, 96 - near.bottom)).toBeCloseTo(5, 6);
  expect(tick({ x: 50, y: 90 }, [{ at: { x: 60, y: 92 }, r: 3.5 }])).toEqual({ top: 85, bottom: 95 });
  // A dot that only just covers the point leaves the upper half standing.
  const grazed = tick({ x: 50, y: 90 }, [{ at: { x: 54.5, y: 92 }, r: 3.5 }]);
  expect(grazed.top).toBe(85);
  expect(grazed.bottom).toBeCloseTo(92 - 3, 6);
  // An hour into the week the dot on now covers the window's start: the tick goes on below it.
  const hidden = tick({ x: 3.5, y: 1 }, [{ at: { x: 5, y: 5.5 }, r: 3.5 }]);
  expect(hidden.top).toBeGreaterThan(5.5 + 3.5);
  expect(hidden.bottom - hidden.top).toBeCloseTo(5, 6);
  // At the foot of the plot only the upper side has room.
  const foot = tick({ x: 50, y: H - 1 }, [{ at: { x: 50, y: H - 5 }, r: 3.5 }]);
  expect(foot.bottom).toBeCloseTo(H - 10, 6);
  expect(foot.bottom - foot.top).toBeCloseTo(5, 6);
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
