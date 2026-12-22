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

/** Room kept between the label and the lines, and between it and its point. */
const LABEL_CLEAR = 4;
const LABEL_GAP = 8;
const LABEL_STEP = 4;
/** Room kept between the label and the sides of the plot. */
const LABEL_SIDE = 3;

/** Where the projection's label goes inside the plot: the nearest place to its
    point that no line runs through, on the right when both sides are as near.
    It never leaves the plot, whichever edge the point is near. */
export function labelSpot({ size, point, width, height, floor = 0, lines, faint }: {
  size: { width: number; height: number };
  point: PlotPoint;
  width: number;
  height: number;
  /** Height at the bottom edge that marks take, kept free of the label. */
  floor?: number;
  /** Lines the label may not touch. */
  lines: readonly (readonly PlotPoint[])[];
  /** Lines it avoids when a place as good is free. */
  faint: readonly (readonly PlotPoint[])[];
}): { left: number; top: number } {
  const right = Math.max(0, width - size.width - LABEL_SIDE);
  const bottom = Math.max(0, height - floor - size.height - 2);
  const steps = (max: number, own: number) => {
    const list = [clamp(own, 0, max), max];
    for (let at = 0; at < max; at += LABEL_STEP) list.push(at);
    return list;
  };
  let best = { left: clamp(point.x + LABEL_GAP, 0, right), top: bottom, score: Infinity };
  for (const left of steps(right, point.x + LABEL_GAP)) {
    const ranges = (set: readonly (readonly PlotPoint[])[]) => set.flatMap((line) => lineRange(line, left - LABEL_CLEAR, left + size.width + LABEL_CLEAR) ?? []);
    const hard = ranges(lines);
    const soft = ranges(faint);
    for (const top of steps(bottom, point.y - size.height / 2)) {
      const hits = (range: { min: number; max: number }) => range.max > top - LABEL_CLEAR && range.min < top + size.height + LABEL_CLEAR;
      const dx = Math.max(left - point.x, 0, point.x - left - size.width);
      const dy = Math.max(top - point.y, 0, point.y - top - size.height);
      const near = Math.hypot(dx, dy);
      const score = near + (near < LABEL_GAP ? 200 : 0) + 1000 * hard.filter(hits).length + 24 * soft.filter(hits).length + (left < point.x ? 6 : 0);
      if (score < best.score) best = { left, top, score };
    }
  }
  return { left: best.left, top: best.top };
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
