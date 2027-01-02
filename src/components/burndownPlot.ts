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
  return rangeScale(x0, x1, width, height);
}

export function rangeScale(x0: number, x1: number, width: number, height: number): PlotScale {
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

/** The furthest from its ring a label still reads as the ring's own. */
const LABEL_NEAR = 8;

/** Where what is left at the reset is written: the nearest place to its ring
    that no line, mark, hatch or edge comes near, under the ring when that is as
    near as any. Null when the lines leave none beside the ring, as they do where
    little is left and the even-pace line ends in the same corner. */
export function labelSpot({ size, point, r, width, height, lines, faint = [], marks = [] }: {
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
  /** Dots, ticks and hatched spans. */
  marks?: readonly PlotBox[];
}): { left: number; top: number } | null {
  // The frame's own hairline lies inside the plot.
  const edge = LABEL_CLEAR + 1;
  const ring = { left: point.x - r, top: point.y - r, width: 2 * r, height: 2 * r };
  const steps = (max: number, least: number, first: number) => {
    const list = first >= edge && first <= max ? [first] : [];
    for (let at = max; at >= Math.max(edge, least); at--) list.push(at);
    return list;
  };
  let best: { left: number; top: number; score: number } | null = null;
  for (const left of steps(width - size.width - edge, ring.left - LABEL_NEAR - size.width, width)) {
    for (const top of steps(height - size.height - edge, ring.top - LABEL_NEAR - size.height, ring.top + ring.height + LABEL_CLEAR)) {
      const box = { left, top, width: size.width, height: size.height };
      const near = boxGap(box, ring);
      const score = near + (top < point.y ? 0.5 : 0);
      if (near < LABEL_CLEAR - 0.01 || near > LABEL_NEAR || (best && score >= best.score)) continue;
      if (lines.some((line) => lineGap(box, line) < LABEL_CLEAR + 1.25) || faint.some((line) => lineGap(box, line) < LABEL_CLEAR + 0.5) || marks.some((mark) => boxGap(box, mark) < LABEL_CLEAR - 0.01)) continue;
      best = { left, top, score };
    }
  }
  return best && { left: best.left, top: best.top };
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
