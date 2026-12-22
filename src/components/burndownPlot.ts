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

/** The least room between two boxes, or 0 where they meet. */
function boxGap(a: PlotBox, b: PlotBox): number {
  return Math.hypot(Math.max(b.left - a.left - a.width, 0, a.left - b.left - b.width), Math.max(b.top - a.top - a.height, 0, a.top - b.top - b.height));
}

/** The least room between a box and a line, or 0 where the line enters the box. */
export function lineGap(box: PlotBox, line: readonly PlotPoint[]): number {
  const right = box.left + box.width, bottom = box.top + box.height;
  const entered = lineRange(line, box.left, right);
  if (entered && entered.max >= box.top && entered.min <= bottom) return 0;
  const corners = [{ x: box.left, y: box.top }, { x: right, y: box.top }, { x: box.left, y: bottom }, { x: right, y: bottom }];
  let least = Infinity;
  for (let i = 0; i < line.length; i++) {
    const a = line[i]!, b = line[i + 1] ?? a;
    const dx = b.x - a.x, dy = b.y - a.y;
    least = Math.min(least, boxGap(box, { left: a.x, top: a.y, width: 0, height: 0 }));
    for (const at of corners) {
      const along = dx || dy ? clamp(((at.x - a.x) * dx + (at.y - a.y) * dy) / (dx * dx + dy * dy), 0, 1) : 0;
      least = Math.min(least, Math.hypot(a.x + dx * along - at.x, a.y + dy * along - at.y));
    }
  }
  return least;
}

/** Room kept between the label and every stroke, mark and side of the plot. */
const LABEL_CLEAR = 4;

/** Where what is left at the reset is written: the nearest place to its ring
    that no line, mark or edge comes near, under the ring when that is as near
    as any. With no such place it gives up the hatch first, then the marks and
    the even-pace line, and the curve last. */
export function labelSpot({ size, point, r, width, height, lines, faint = [], marks = [], hatched = [] }: {
  size: { width: number; height: number };
  /** The middle of the ring, and its radius. */
  point: PlotPoint;
  r: number;
  width: number;
  height: number;
  /** The curve and its projection, 2.5 px wide at most. */
  lines: readonly (readonly PlotPoint[])[];
  /** The hairlines of the scale. */
  faint?: readonly (readonly PlotPoint[])[];
  /** Dots and ticks. */
  marks?: readonly PlotBox[];
  hatched?: readonly PlotBox[];
}): { left: number; top: number } {
  // The frame's own hairline lies inside the plot.
  const edge = LABEL_CLEAR + 1;
  const ring = { left: point.x - r, top: point.y - r, width: 2 * r, height: 2 * r };
  const under = ring.top + ring.height + LABEL_CLEAR;
  const steps = (max: number, first: number) => {
    const list = [clamp(first, edge, Math.max(edge, max))];
    for (let at = max; at >= edge; at--) list.push(at);
    return list;
  };
  let best = { left: edge, top: edge, score: Infinity };
  for (const left of steps(width - size.width - edge, width)) {
    for (const top of steps(height - size.height - edge, under)) {
      const box = { left, top, width: size.width, height: size.height };
      const near = boxGap(box, ring);
      let score = near + (near < LABEL_CLEAR - 0.01 ? 200 : 0) + (top < point.y ? 0.5 : 0);
      if (score >= best.score) continue;
      for (const line of lines) if (lineGap(box, line) < LABEL_CLEAR + 1.25) score += 1000;
      for (const line of faint) if (lineGap(box, line) < LABEL_CLEAR + 0.5) score += 400;
      for (const mark of marks) if (boxGap(box, mark) < LABEL_CLEAR - 0.01) score += 400;
      for (const span of hatched) if (boxGap(box, span) < LABEL_CLEAR) score += 100;
      if (score < best.score) best = { left, top, score };
    }
  }
  return { left: best.left, top: best.top };
}

/** Room a tick keeps from a dot, and the shortest piece of a tick that still reads as one. */
const TICK_CLEAR = 1.5;
const TICK_MIN = 3;

/** The two ends of an upright tick centred on the curve at `point`, `reach` px
    past it either way and cut at the plot's edge. It stops short of a dot above
    or under it; where a dot covers the point itself, it keeps the end that still
    shows, and with neither it comes out from under the dot, below it unless only
    the other side has room. */
export function crossTick({ point, reach, height, dots }: {
  point: PlotPoint;
  reach: number;
  height: number;
  dots: readonly { at: PlotPoint; r: number }[];
}): { top: number; bottom: number } {
  let top = Math.max(0, point.y - reach), bottom = Math.min(height, point.y + reach);
  for (const { at, r } of dots) {
    const across = Math.max(0, Math.abs(at.x - point.x) - 0.5);
    if (across >= r + TICK_CLEAR) continue;
    const half = Math.sqrt((r + TICK_CLEAR) ** 2 - across ** 2);
    const from = at.y - half, to = at.y + half;
    if (from < point.y && to > point.y) {
      if (from - top >= TICK_MIN) { bottom = from; continue; }
      if (bottom - to >= TICK_MIN) { top = to; continue; }
      return to + reach <= height ? { top: to, bottom: to + reach } : { top: Math.max(0, from - reach), bottom: from };
    }
    if (at.y > point.y) bottom = Math.min(bottom, from); else top = Math.max(top, to);
  }
  return { top, bottom };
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
