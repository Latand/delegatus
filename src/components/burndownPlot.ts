import { idealRemaining } from "@/lib/burndown";
import type { BurndownSeries, LimitSample } from "@/lib/types";

/* The geometry of the limits chart, in CSS pixels. 100% is the plot's top edge
   and 0% its bottom edge, with no inset; what is drawn on an edge is held inside
   it by its own half width, so a line at either level stays whole. */

/** Drawn height of the plot. Both tabs share it, so switching never moves them. */
export const PLOT_H = 184;
/** The plot's width before the panel is measured, and where nothing can measure it. */
export const PLOT_W = 376;

export type PlotPoint = { x: number; y: number };
export type PlotBox = { left: number; top: number; width: number; height: number };

/** The x range the chart spans: the window, else what was read. */
export function chartXRange(series: BurndownSeries, now: number): { x0: number; x1: number } {
  const { windowStart, resetsAt, windowSeconds, samples } = series;
  const x0 = windowStart ?? samples[0]?.t ?? now - windowSeconds;
  const x1 = resetsAt ?? Math.max(now, samples[samples.length - 1]?.t ?? now);
  return { x0, x1 };
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export interface PlotScale {
  x0: number;
  x1: number;
  width: number;
  height: number;
  x: (t: number) => number;
  /** The level itself: 0 at 100%, `height` at 0%. */
  y: (remaining: number) => number;
  /** Where a mark reaching `half` px from its centre goes: at its place, or
      just inside the edge it would otherwise cross. */
  hold: (t: number, remaining: number, half: number) => PlotPoint;
}

export function plotScale(series: BurndownSeries, now: number, width: number, height = PLOT_H): PlotScale {
  const { x0, x1 } = chartXRange(series, now);
  const span = x1 > x0 ? x1 - x0 : 1;
  const x = (t: number) => (clamp(t, x0, Math.max(x0, x1)) - x0) / span * width;
  const y = (remaining: number) => (100 - clamp(remaining, 0, 100)) / 100 * height;
  return { x0, x1, width, height, x, y, hold: (t, remaining, half) => ({ x: clamp(x(t), half, width - half), y: clamp(y(remaining), half, height - half) }) };
}

/** A line of `stroke` px through samples: whole at 100% and 0%, and ending exactly at the plot's sides. */
export function linePoints(scale: PlotScale, samples: readonly LimitSample[], stroke: number): PlotPoint[] {
  return samples.map((sample) => ({ x: scale.x(sample.t), y: scale.hold(sample.t, sample.remaining, stroke / 2).y }));
}

export function pathOf(points: readonly PlotPoint[]): string {
  return points.map((point, i) => `${i === 0 ? "M" : "L"} ${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(" ");
}

/** The even-pace line's two ends, or none when the window is unknown. */
export function idealSamples(series: BurndownSeries, scale: PlotScale): LimitSample[] {
  const { windowStart, resetsAt } = series;
  if (windowStart === null || resetsAt === null) return [];
  return [scale.x0, scale.x1].map((t) => ({ t, remaining: idealRemaining(windowStart, resetsAt, t) }));
}

/** The level a line of samples has at `t`, or null outside it. */
export function levelAt(line: readonly LimitSample[], t: number): number | null {
  for (let i = 0; i < line.length; i++) {
    const a = line[i]!;
    if (a.t === t) return a.remaining;
    const b = line[i + 1];
    if (b && t > a.t && t < b.t) return a.remaining + (b.remaining - a.remaining) * (t - a.t) / (b.t - a.t);
  }
  return null;
}

/** The part of a line between two moments, cut exactly at both. */
export function sliceLine(line: readonly LimitSample[], from: number, to: number): LimitSample[] {
  if (line.length === 0 || to <= from) return [];
  const a = Math.max(from, line[0]!.t);
  const b = Math.min(to, line[line.length - 1]!.t);
  if (b < a) return [];
  const ends = (t: number) => ({ t, remaining: levelAt(line, t)! });
  return b === a ? [ends(a)] : [ends(a), ...line.filter((sample) => sample.t > a && sample.t < b), ends(b)];
}

/** The y range a line covers between two x, or null where it does not run. */
export function lineRange(line: readonly PlotPoint[], from: number, to: number): { min: number; max: number } | null {
  let min = Infinity, max = -Infinity;
  const take = (y: number) => { min = Math.min(min, y); max = Math.max(max, y); };
  for (let i = 0; i < line.length; i++) {
    const a = line[i]!;
    if (a.x >= from && a.x <= to) take(a.y);
    const b = line[i + 1];
    if (!b || b.x <= a.x) continue;
    for (const x of [from, to]) if (x > a.x && x < b.x) take(a.y + (b.y - a.y) * (x - a.x) / (b.x - a.x));
  }
  return max >= min ? { min, max } : null;
}

/** Room kept between the label's box and the middle of a line: 4 px clear of its stroke. */
const LABEL_CLEAR = 5;
/** Room kept between the label and the point it names. */
const LABEL_GAP = 8;
const LABEL_STEP = 2;

/** Where the projection's label goes inside the plot: the nearest place to its
    point that no line, mark or edge comes near, on the right when both sides
    are as near. With no such place it gives up the hatch first, then the marks
    and the even-pace line, and the curve last. */
export function labelSpot({ size, point, width, height, lines, faint = [], marks = [], hatched = [] }: {
  size: { width: number; height: number };
  point: PlotPoint;
  width: number;
  height: number;
  /** The curve and its projection. */
  lines: readonly (readonly PlotPoint[])[];
  /** The hairlines of the scale. */
  faint?: readonly (readonly PlotPoint[])[];
  /** Dots and ticks. */
  marks?: readonly PlotBox[];
  hatched?: readonly PlotBox[];
}): { left: number; top: number } {
  const steps = (length: number, own: number) => {
    const max = Math.max(LABEL_CLEAR, length - LABEL_CLEAR);
    const list = [clamp(own, LABEL_CLEAR, max), max];
    for (let at = LABEL_CLEAR; at < max; at += LABEL_STEP) list.push(at);
    return list;
  };
  let best = { left: LABEL_CLEAR, top: LABEL_CLEAR, score: Infinity };
  for (const left of steps(width - size.width, point.x + LABEL_GAP)) {
    const right = left + size.width;
    const ranges = (set: readonly (readonly PlotPoint[])[]) => set.flatMap((line) => lineRange(line, left - LABEL_CLEAR, right + LABEL_CLEAR) ?? []);
    const beside = (set: readonly PlotBox[]) => set.filter((box) => box.left < right + LABEL_CLEAR && box.left + box.width > left - LABEL_CLEAR).map((box) => ({ min: box.top, max: box.top + box.height }));
    const costs = [[1000, ranges(lines)], [400, ranges(faint)], [400, beside(marks)], [100, beside(hatched)]] as const;
    for (const top of steps(height - size.height, point.y - size.height / 2)) {
      const dx = Math.max(left - point.x, 0, point.x - right);
      const dy = Math.max(top - point.y, 0, point.y - top - size.height);
      const near = Math.hypot(dx, dy);
      // A label level with its point reads as that point's sooner than one over or under it, across another line.
      const away = Math.hypot(dx, 2 * dy);
      const met = costs.reduce((sum, [cost, set]) => sum + cost * set.filter((range) => range.max > top - LABEL_CLEAR && range.min < top + size.height + LABEL_CLEAR).length, 0);
      const score = away + (near < LABEL_GAP ? 200 : 0) + met + (left < point.x ? 6 : 0);
      if (score < best.score) best = { left, top, score };
    }
  }
  return { left: best.left, top: best.top };
}

function distanceTo(line: readonly PlotPoint[], at: PlotPoint): number {
  let least = Infinity;
  for (let i = 0; i < line.length; i++) {
    const a = line[i]!, b = line[i + 1] ?? a;
    const dx = b.x - a.x, dy = b.y - a.y;
    const along = dx || dy ? clamp(((at.x - a.x) * dx + (at.y - a.y) * dy) / (dx * dx + dy * dy), 0, 1) : 0;
    least = Math.min(least, Math.hypot(a.x + dx * along - at.x, a.y + dy * along - at.y));
  }
  return least;
}

/** Room a tick beside the curve keeps from every stroke and dot. */
const TICK_CLEAR = 2;

/** The top of an upright tick hanging under the curve at `point`: the nearest
    place where it is whole and separate. It stands over the curve only where
    nothing under it is free, as on the 0% edge, so a week's ticks keep to one
    side; with no free place at all it takes the clearest one. */
export function tickSpot({ point, length, height, lines, dots }: {
  point: PlotPoint;
  length: number;
  height: number;
  lines: readonly { points: readonly PlotPoint[]; half: number }[];
  dots: readonly { at: PlotPoint; r: number }[];
}): number {
  let best = { top: clamp(point.y - length / 2, TICK_CLEAR, height - TICK_CLEAR - length), clear: -Infinity };
  for (const side of ["under", "over"] as const) {
    for (const gap of [3.5, 5, 7, 9, 12]) {
      const top = side === "under" ? point.y + gap : point.y - gap - length;
      if (top < TICK_CLEAR || top + length > height - TICK_CLEAR) continue;
      let clear = Infinity;
      for (let y = top; y <= top + length; y++) {
        const at = { x: point.x, y };
        for (const line of lines) clear = Math.min(clear, distanceTo(line.points, at) - line.half);
        for (const dot of dots) clear = Math.min(clear, Math.hypot(dot.at.x - at.x, dot.at.y - y) - dot.r);
      }
      if (clear >= TICK_CLEAR) return top;
      if (clear > best.clear) best = { top, clear };
    }
  }
  return best.top;
}

/** A label of `size` centred on `x`, moved only as far as keeps it inside `[min, max]`. */
export function centredInside(x: number, size: number, min: number, max: number): number {
  return Math.max(min, Math.min(x - size / 2, max - size));
}

export interface AxisMark { at: number; from: number; to: number; kind: "day" | "hour" }

/** The scale under the plot: one mark per local calendar day, or per hour on a
    window shorter than two days. A day spans midnight to midnight, cut to the plot. */
export function axisMarks(x0: number, x1: number): AxisMark[] {
  const marks: AxisMark[] = [];
  const first = new Date(x0 * 1000);
  const days = x1 - x0 > 2 * 86_400;
  const edge = (i: number) => (days
    ? new Date(first.getFullYear(), first.getMonth(), first.getDate() + i)
    : new Date(first.getFullYear(), first.getMonth(), first.getDate(), first.getHours() + i)).getTime() / 1000;
  for (let i = 0; i < 64 && edge(i) < x1; i++) {
    marks.push({ at: edge(i), from: Math.max(x0, edge(i)), to: Math.min(x1, edge(i + 1)), kind: days ? "day" : "hour" });
  }
  return marks;
}
