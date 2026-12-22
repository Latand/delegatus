/*
 * The chart block's schema, limits and geometry
 * (docs/investigations/intelligent-ui.md, section 3, "Charts" and "Limits").
 * Pure functions: the component draws what `layoutChart` returns, and a
 * layout that cannot produce finite coordinates returns null, which the
 * caller shows as the raw block.
 */

export { CHART_LIMITS, parseChart } from "@/lib/visual/schemas";
export type { CategoricalChart, ChartRefusal, ChartSpec, ScatterChart } from "@/lib/visual/schemas";
import type { CategoricalChart, ChartSpec, ScatterChart } from "@/lib/visual/schemas";

/* ---------- geometry ---------- */

class NotFinite extends Error {}

/** Every number written into the SVG passes through here. */
function fin(n: number): number {
  if (!Number.isFinite(n)) throw new NotFinite();
  return Math.round(n * 100) / 100;
}

const TINY = 1e-300;

/** An extent of zero width is widened to a fixed non-empty domain around the value. */
function widened(min: number, max: number): [number, number] {
  /* A span too small to divide (a subnormal value beside zero) is no span. */
  if (max - min > TINY) return [min, max];
  if (Math.abs(min) <= TINY) return [0, 1];
  const pad = Math.abs(min) * 0.5;
  return [min - pad, max + pad];
}

/** Round ticks covering [min, max]: steps of 1, 2, 2.5 or 5 times a power of ten. */
export function niceTicks(min: number, max: number, target = 4): number[] {
  const [lo, hi] = widened(min, max);
  const rough = (hi - lo) / target;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= rough) ?? 10 * power;
  const first = Math.floor(lo / step) * step;
  const ticks: number[] = [];
  for (let i = 0; i < 16; i++) {
    const tick = first + i * step;
    /* Float steps drift (0.1 * 3); snap to the step's own precision. */
    ticks.push(Number(tick.toPrecision(12)));
    if (tick >= hi) break;
  }
  return ticks;
}

export interface ChartBox {
  width: number;
  height: number;
  /** An axis title is drawn beside that axis: the plot leaves room for it. */
  xTitle?: boolean;
  yTitle?: boolean;
  /** Lines the value axis's title takes: a title longer than the plot is tall wraps onto a second. */
  yTitleLines?: 1 | 2;
}

/** The room one line of axis title takes beside its axis. */
export const AXIS_TITLE_ROOM = 16;

export interface AxisTick { at: number; text: string }

export interface CategoricalLayout {
  kind: "categorical";
  plot: { left: number; top: number; right: number; bottom: number };
  yTicks: AxisTick[];
  xTicks: AxisTick[];
  /** Centre of each category's band, and the band's width. */
  centers: number[];
  band: number;
  zero: number;
  series: {
    index: number;
    /** Line or area outline. */
    line?: string;
    area?: string;
    end?: { x: number; y: number };
    points: { x: number; y: number }[];
    bars?: { x: number; y: number; width: number; height: number; top: boolean; value: number }[];
  }[];
}

export interface ScatterLayout {
  kind: "scatter";
  plot: { left: number; top: number; right: number; bottom: number };
  yTicks: AxisTick[];
  xTicks: AxisTick[];
  /** One mark per place a series has points; `count` says how many points it stands for. */
  series: { index: number; points: ScatterMark[] }[];
}

/**
 * A scatter mark. Points of one series that would be drawn on top of each
 * other (the same value pair, or values a few pixels apart) are one mark:
 * `count` points, whose values run from `vx`..`vxMax` and `vy`..`vyMax`.
 */
export interface ScatterMark { x: number; y: number; vx: number; vy: number; vxMax: number; vyMax: number; count: number }

/** Points of one series whose centres fall within this many pixels of a mark's first point join that mark. */
export const SCATTER_MERGE_PX = 8;

/** The radius of a scatter mark: a dot for one point, a ring wide enough for its «×N» for several. */
export function scatterRadius(count: number): number {
  return count < 2 ? 4.5 : count < 10 ? 10 : 13;
}

export type ChartLayout = CategoricalLayout | ScatterLayout;

export interface ChartFormat {
  axis: (value: number, ticks: readonly number[]) => string;
  xAxis?: (value: number, ticks: readonly number[]) => string;
  category: (label: string) => string;
  /** A shorter text for a category that follows `previous` on the axis (a day
      of the month the axis already named), or null when there is none. */
  brief?: (label: string, previous: string) => string | null;
}

const CHAR = 6.4;
/** The width an 11 px axis label is given room for. */
export const textWidth = (text: string) => text.length * CHAR;

function plotBox(box: ChartBox, tickText: string[], right: number) {
  return {
    left: gutter(tickText) + (box.yTitle ? AXIS_TITLE_ROOM * (box.yTitleLines ?? 1) : 0),
    top: 8,
    right: box.width - right,
    bottom: box.height - 22 - (box.xTitle ? AXIS_TITLE_ROOM : 0),
  };
}

function gutter(labels: string[]): number {
  return Math.max(26, Math.min(72, Math.max(...labels.map(textWidth)) + 10));
}

function categoricalLayout(chart: CategoricalChart, box: ChartBox, hidden: ReadonlySet<number>, format: ChartFormat): CategoricalLayout {
  const shown = chart.series.map((series, index) => ({ series, index })).filter(({ index }) => !hidden.has(index));
  const count = chart.x.length;
  const stacked = Boolean(chart.stacked) && chart.type !== "line";
  /* Extents come from totals: a stacked chart sums positive and negative
     values separately per category. Bars and areas grow from zero. */
  let min = chart.type === "line" ? Infinity : 0;
  let max = chart.type === "line" ? -Infinity : 0;
  if (stacked) {
    for (let i = 0; i < count; i++) {
      let up = 0;
      let down = 0;
      for (const { series } of shown) {
        const v = series.data[i];
        if (v >= 0) up += v; else down += v;
      }
      max = Math.max(max, up);
      min = Math.min(min, down);
    }
  } else {
    for (const { series } of shown) for (const v of series.data) {
      max = Math.max(max, v);
      min = Math.min(min, v);
    }
  }
  if (!shown.length) [min, max] = [0, 1];
  /* A line of non-negative values still reads against zero. */
  if (chart.type === "line" && min > 0) min = 0;
  const ticks = niceTicks(min, max);
  const [lo, hi] = [ticks[0], ticks[ticks.length - 1]];
  const tickText = ticks.map((tick) => format.axis(tick, ticks));
  const plot = plotBox(box, tickText, 8);
  const y = (v: number) => fin(plot.bottom - ((v - lo) / (hi - lo)) * (plot.bottom - plot.top));
  const band = (plot.right - plot.left) / count;
  const centers = chart.x.map((_, i) => fin(plot.left + band * (i + 0.5)));
  const zero = y(Math.max(lo, Math.min(hi, 0)));

  /* Category labels are thinned until neighbours cannot touch. A label that
     continues its neighbour (the next day of a month already named) is drawn
     in its short form, so a narrow plot still names most categories. */
  const labels = chart.x.map(format.category);
  const short = chart.x.map((label, i) => (i ? format.brief?.(label, chart.x[i - 1]) : null) ?? labels[i]);
  const widest = Math.max(...(count > 1 ? short.slice(1) : short).map(textWidth)) + 10;
  const every = Math.max(1, Math.ceil(widest / band));
  const xTicks: AxisTick[] = [];
  let edge = -Infinity;
  let named: number | null = null;
  for (let i = 0; i < count; i += every) {
    const text = (named === null ? null : format.brief?.(chart.x[i], chart.x[named])) ?? labels[i];
    const half = textWidth(text) / 2;
    if (centers[i] - half < 0 || centers[i] + half > box.width || centers[i] - half < edge + 6) continue;
    xTicks.push({ at: centers[i], text });
    edge = centers[i] + half;
    named = i;
  }

  const up = new Array<number>(count).fill(0);
  const down = new Array<number>(count).fill(0);
  const barSlots = stacked ? 1 : shown.length;
  const barWidth = Math.max(2, Math.min(24, (band - 6) / Math.max(1, barSlots) - (stacked ? 0 : 2)));
  const series = shown.map(({ series: s, index }, order) => {
    const points = s.data.map((v, i) => {
      if (!stacked) return { x: centers[i], y: y(v), base: zero };
      const from = v >= 0 ? up[i] : down[i];
      const to = from + v;
      if (v >= 0) up[i] = to; else down[i] = to;
      return { x: centers[i], y: y(to), base: y(from) };
    });
    if (chart.type === "bar") {
      const group = barSlots * barWidth + (barSlots - 1) * 2;
      const last = shown.length - 1;
      return {
        index,
        points: points.map(({ x, y: py }) => ({ x, y: py })),
        bars: points.map((p, i) => {
          const left = stacked ? p.x - barWidth / 2 : p.x - group / 2 + order * (barWidth + 2);
          const top = Math.min(p.y, p.base);
          /* A 2 px surface gap separates stacked segments. */
          const gap = stacked && order > 0 && s.data[i] !== 0 ? 2 : 0;
          const height = Math.max(0, Math.abs(p.base - p.y) - gap);
          const cap = !stacked || shown.slice(order + 1).every(({ series: above }) => above.data[i] === 0) || order === last;
          return { x: fin(left), y: fin(top), width: fin(barWidth), height: fin(height), top: cap, value: s.data[i] };
        }),
      };
    }
    const line = points.map((p, i) => `${i ? "L" : "M"}${p.x},${p.y}`).join(" ");
    const area = chart.type === "area"
      ? `${line} ${points.slice().reverse().map((p) => `L${p.x},${p.base}`).join(" ")} Z`
      : undefined;
    const end = points[points.length - 1];
    return { index, line, area, end: { x: end.x, y: end.y }, points: points.map(({ x, y: py }) => ({ x, y: py })) };
  });
  return { kind: "categorical", plot, yTicks: ticks.map((tick, i) => ({ at: y(tick), text: tickText[i] })), xTicks, centers, band: fin(band), zero, series };
}

function scatterLayout(chart: ScatterChart, box: ChartBox, hidden: ReadonlySet<number>, format: ChartFormat): ScatterLayout {
  const shown = chart.series.map((series, index) => ({ series, index })).filter(({ index }) => !hidden.has(index));
  /* One extent per axis. */
  let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const { series } of shown) for (const [vx, vy] of series.data) {
    x0 = Math.min(x0, vx); x1 = Math.max(x1, vx);
    y0 = Math.min(y0, vy); y1 = Math.max(y1, vy);
  }
  if (!shown.length) [x0, x1, y0, y1] = [0, 1, 0, 1];
  if (y0 > 0) y0 = 0;
  if (x0 > 0) x0 = 0;
  const yt = niceTicks(y0, y1);
  const xt = niceTicks(x0, x1, box.width < 420 ? 4 : 6);
  const yText = yt.map((tick) => format.axis(tick, yt));
  const plot = plotBox(box, yText, 12);
  const x = (v: number) => fin(plot.left + ((v - xt[0]) / (xt[xt.length - 1] - xt[0])) * (plot.right - plot.left));
  const y = (v: number) => fin(plot.bottom - ((v - yt[0]) / (yt[yt.length - 1] - yt[0])) * (plot.bottom - plot.top));
  const merged = {
    kind: "scatter" as const,
    plot,
    yTicks: yt.map((tick, i) => ({ at: y(tick), text: yText[i] })),
    xTicks: xt.map((tick) => ({ at: x(tick), text: (format.xAxis ?? format.axis)(tick, xt) })),
    series: shown.map(({ series, index }) => {
      /* Points that would be drawn on top of each other (the same value pair,
         or values a few pixels apart on this plot) read as a pile of discs:
         they become one mark that carries their count and their value range.
         Each point joins the first mark, in the series' own order, whose first
         point is within SCATTER_MERGE_PX of it, so the grouping is the same on
         every render and never drifts along a chain of points. */
      const marks: (ScatterMark & { x0: number; y0: number; sx: number; sy: number })[] = [];
      for (const [vx, vy] of series.data) {
        const [px, py] = [x(vx), y(vy)];
        const mark = marks.find((candidate) => Math.hypot(candidate.x0 - px, candidate.y0 - py) <= SCATTER_MERGE_PX);
        if (!mark) {
          marks.push({ x: px, y: py, x0: px, y0: py, sx: px, sy: py, vx, vy, vxMax: vx, vyMax: vy, count: 1 });
          continue;
        }
        mark.count++;
        mark.sx += px; mark.sy += py;
        mark.vx = Math.min(mark.vx, vx); mark.vxMax = Math.max(mark.vxMax, vx);
        mark.vy = Math.min(mark.vy, vy); mark.vyMax = Math.max(mark.vyMax, vy);
      }
      /* A merged mark sits at the middle of its points and is drawn larger, so
         it can come to touch another mark of the series: those join too, the
         later into the earlier, until no two marks of the series touch. */
      const centre = (mark: (typeof marks)[number]) => ({ x: mark.sx / mark.count, y: mark.sy / mark.count });
      /* Each pass is quadratic; a mark that grows is checked again against
         every later one, and a further pass runs only when one grew. */
      for (let joined = true; joined;) {
        joined = false;
        for (let i = 0; i < marks.length; i++) for (let j = i + 1; j < marks.length; j++) {
          const [a, b] = [marks[i]!, marks[j]!];
          const [ca, cb] = [centre(a), centre(b)];
          if (Math.hypot(ca.x - cb.x, ca.y - cb.y) > scatterRadius(a.count) + scatterRadius(b.count)) continue;
          a.count += b.count; a.sx += b.sx; a.sy += b.sy;
          a.vx = Math.min(a.vx, b.vx); a.vxMax = Math.max(a.vxMax, b.vxMax);
          a.vy = Math.min(a.vy, b.vy); a.vyMax = Math.max(a.vyMax, b.vyMax);
          marks.splice(j, 1);
          j = i;
          joined = true;
        }
      }
      return { index, points: marks.map(({ x0: _x0, y0: _y0, sx, sy, ...mark }) => ({ ...mark, x: fin(sx / mark.count), y: fin(sy / mark.count) })) };
    }),
  };
  dodge(merged.series);
  return merged;
}

/** How far a scatter mark may be moved sideways from its value to clear a mark of another series. */
export const SCATTER_DODGE_PX = 11;

/*
 * Marks of two series that would overlap (a run of points of one series at
 * one round, beside another's) are moved apart sideways, the one already
 * further left (or, at one x, the earlier series) to the left, each by half the overlap and never more than SCATTER_DODGE_PX
 * from its value, so two series read as two. Deterministic: the
 * same marks move the same way on every layout.
 */
function dodge(series: { index: number; points: ScatterMark[] }[]): void {
  const all = series.flatMap((entry) => entry.points.map((mark) => ({ mark, series: entry.index, home: mark.x })));
  /* A step never lands on the next mark of the same series: how far this one can go that way. */
  const ownEdge = (one: (typeof all)[number], way: 1 | -1): number => {
    let edge = way * Infinity;
    for (const other of all) {
      if (other === one || other.series !== one.series || Math.sign(other.mark.x - one.mark.x) !== way) continue;
      const need = scatterRadius(one.mark.count) + scatterRadius(other.mark.count);
      const dy = Math.abs(one.mark.y - other.mark.y);
      if (dy >= need) continue;
      const at = other.mark.x - way * Math.sqrt(need * need - dy * dy);
      edge = way > 0 ? Math.max(one.mark.x, Math.min(edge, at)) : Math.min(one.mark.x, Math.max(edge, at));
    }
    return edge;
  };
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
      const [a, b] = [all[i]!, all[j]!];
      if (a.series === b.series) continue;
      const need = scatterRadius(a.mark.count) + scatterRadius(b.mark.count) + 1;
      const dy = a.mark.y - b.mark.y;
      if (Math.abs(dy) >= need) continue;
      const dx = Math.sqrt(need * need - dy * dy);
      const gap = Math.abs(a.mark.x - b.mark.x);
      if (gap >= dx) continue;
      /* The one already further left goes left; on the same x, the earlier series. */
      const [left, right] = a.mark.x < b.mark.x || (a.mark.x === b.mark.x && a.series < b.series) ? [a, b] : [b, a];
      const push = (dx - gap) / 2;
      left.mark.x = fin(Math.max(left.home - SCATTER_DODGE_PX, left.mark.x - push, ownEdge(left, -1)));
      right.mark.x = fin(Math.min(right.home + SCATTER_DODGE_PX, right.mark.x + push, ownEdge(right, 1)));
    }
  }
}

/** The chart's marks at `box`, or null when a coordinate would not be finite. */
export function layoutChart(chart: ChartSpec, box: ChartBox, hidden: ReadonlySet<number>, format: ChartFormat): ChartLayout | null {
  try {
    return chart.type === "scatter" ? scatterLayout(chart, box, hidden, format) : categoricalLayout(chart, box, hidden, format);
  } catch (error) {
    if (error instanceof NotFinite) return null;
    throw error;
  }
}
