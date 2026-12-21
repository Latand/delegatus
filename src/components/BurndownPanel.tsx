"use client";

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";

import { buildSeries, burndownForAccount, burndownSegments, computePace, GAP_S, gridSegments, idealRemaining, WINDOW_SECONDS, type BurndownSegments, type GridSegment, type WindowKey } from "@/lib/burndown";
import { getLocale, useLocale, type TFunction } from "@/lib/i18n";
import { handleOverlayEscape } from "@/lib/overlay";
import type { BurndownPayload, BurndownSeries, EngineLimits, FiveHourGrid, LimitHit, LimitSample } from "@/lib/types";

import { X } from "./icons";
import { formatResetEta, windowLabel } from "./rateLimit";
import { TooltipBubble, type BubblePosition } from "./TooltipBubble";
import { engineTintOf } from "./utils";
import { Z } from "@/components/layers";

const VB_W = 320;
const VB_H = 150;
/** Drawn height. Tall enough for a popover of three lines under a curve near
    40%, clear of variant 2's strip; both tabs share it, so switching never moves them. */
const PLOT_CLASS = "h-[208px] w-full";
const PAD = { l: 4, r: 4, t: 8, b: 4 };
const PW = VB_W - PAD.l - PAD.r;
const PH = VB_H - PAD.t - PAD.b;
/** Room kept between the plot frame and the 0% and 100% levels, so a line at
    either level is visibly a line inside the chart and never the frame's edge. */
const LEVEL_INSET = 12;

/** Same amber-<30% / red-<10% thresholds the footer bars use; above that the
    curve keeps the engine's identity tint. */
function paceColor(remaining: number, tint: string): string {
  if (remaining <= 10) return "var(--color-danger)";
  if (remaining <= 30) return "var(--color-warning)";
  return tint;
}

function bcp47(): string {
  return getLocale() === "uk" ? "uk-UA" : "en-US";
}

const NBSP = "\u00a0";

function sameCalendarDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function clockOf(d: Date): string {
  return d.toLocaleTimeString(bcp47(), { hour: "2-digit", minute: "2-digit", hour12: false });
}

function dayOf(d: Date): string {
  return d.toLocaleDateString(bcp47(), { day: "numeric", month: "short" }).replace(/ /gu, NBSP);
}

/** Short absolute moment for the depletion projection: the clock time on
    today's date, else the date and the time. */
function fmtMoment(unix: number, now: number): string {
  const d = new Date(unix * 1000);
  return sameCalendarDay(d, new Date(now * 1000)) ? clockOf(d) : `${dayOf(d)} ${clockOf(d)}`;
}

/** A reading's moment as a phrase that carries its own preposition, in the
    language's own order: "at 19:02" today, "on Nov 24 at 19:02" on any other
    calendar day, «о 19:02» and «24 лист. о 19:02». */
function fmtReadingMoment(unix: number, now: number): string {
  const d = new Date(unix * 1000);
  const uk = getLocale() === "uk";
  const at = `${uk ? "о" : "at"}${NBSP}${clockOf(d)}`;
  if (sameCalendarDay(d, new Date(now * 1000))) return at;
  // One unbreakable phrase, so a wrapped line never parts the day from its time.
  return uk ? `${dayOf(d)}${NBSP}${at}` : `on${NBSP}${dayOf(d)}${NBSP}${at}`;
}

/** The plot's scales, in view-box units: shared by the drawing and by the
    popover, which has to know where the curve runs. */
function chartScales(series: BurndownSeries, now: number) {
  const { x0, x1 } = chartXRange(series, now);
  const span = x1 > x0 ? x1 - x0 : 1;
  return {
    x0,
    x1,
    xScale: (t: number) => PAD.l + (Math.max(x0, Math.min(x1, t)) - x0) / span * PW,
    yScale: (pct: number) => PAD.t + LEVEL_INSET + (100 - Math.max(0, Math.min(100, pct))) / 100 * (PH - 2 * LEVEL_INSET),
  };
}

/** A dot that stays round: the plot stretches to the panel, so a circle in it
    turns oval, while a round cap on a non-scaling stroke keeps its pixels. */
function RoundDot({ x, y, r, ring = 0, ringColor, color, ...data }: { x: number; y: number; r: number; ring?: number; ringColor?: string; color: string } & Record<`data-${string}`, string | undefined>) {
  const d = `M ${x.toFixed(2)},${y.toFixed(2)} h 0.001`;
  const shared = { d, fill: "none", strokeLinecap: "round" as const, vectorEffect: "non-scaling-stroke" };
  return (
    <>
      {ring > 0 ? <path {...shared} data-burndown-ring="" stroke={ringColor} strokeWidth={2 * (r + ring)} /> : null}
      <path {...shared} {...data} stroke={color} strokeWidth={2 * r} />
    </>
  );
}

/** The SVG plot: ideal even-pace diagonal (dashed, muted) vs the remaining-quota
    curve, with a "now" marker. What was observed is drawn solid; what the chart
    has to assume (a gap in the history, the span since the last reading, a
    window nobody has read yet) is drawn dashed, in the same colour. Stretches to
    the panel width; non-scaling strokes keep the lines crisp. */
function BurndownChart({ series, segments, tint, now, grid = null }: { series: BurndownSeries; segments: BurndownSegments; tint: string; now: number; grid?: GridDrawing | null }) {
  const { windowStart, resetsAt, samples } = series;
  const { x0, x1, xScale, yScale } = chartScales(series, now);
  const point = (s: LimitSample) => `${xScale(s.t).toFixed(2)},${yScale(s.remaining).toFixed(2)}`;

  const idealPath =
    windowStart !== null && resetsAt !== null
      ? `M ${xScale(windowStart).toFixed(2)},${yScale(idealRemaining(windowStart, resetsAt, x0)).toFixed(2)} L ${xScale(resetsAt).toFixed(2)},${yScale(idealRemaining(windowStart, resetsAt, x1)).toFixed(2)}`
      : null;
  const curveColor = paceColor(segments.level ?? 100, tint);
  const lastSample = samples[samples.length - 1] ?? null;
  const endDot = segments.level === null ? null : { t: segments.levelEstimated ? now : lastSample?.t ?? now, remaining: segments.level };
  const nowX = xScale(now);

  return (
    <svg viewBox={`0 0 ${VB_W} ${VB_H}`} preserveAspectRatio="none" className={PLOT_CLASS} role="img" data-proto-grid-variant={grid ? grid.variant : undefined}>
      {/* Plot frame + 50% guide. The frame stays the plot's first rect: the drivers measure levels against it. */}
      <rect x={PAD.l} y={PAD.t} width={PW} height={PH} className="fill-none stroke-border" strokeWidth={1} vectorEffect="non-scaling-stroke" />
      {grid ? <GridUnder grid={grid} xScale={xScale} /> : null}
      <line x1={PAD.l} y1={yScale(50)} x2={PAD.l + PW} y2={yScale(50)} className="stroke-border" strokeWidth={1} strokeDasharray="2 3" vectorEffect="non-scaling-stroke" opacity={0.6} />
      {idealPath ? (
        <path d={idealPath} className="fill-none stroke-muted" strokeWidth={1.5} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" opacity={0.7} />
      ) : null}
      {segments.estimated.map((pair, i) => (
        <path key={`e${i}`} data-burndown-estimated="" d={`M ${point(pair[0])} L ${point(pair[1])}`} fill="none" stroke={curveColor} strokeWidth={2} strokeDasharray="2 3" strokeLinecap="butt" vectorEffect="non-scaling-stroke" opacity={0.8} />
      ))}
      {segments.known.map((run, i) =>
        run.length > 1 ? (
          <path key={`k${i}`} data-burndown-known="" d={run.map((s, j) => `${j === 0 ? "M" : "L"} ${point(s)}`).join(" ")} fill="none" stroke={curveColor} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        ) : (
          <circle key={`k${i}`} data-burndown-known="" cx={xScale(run[0].t)} cy={yScale(run[0].remaining)} r={2} fill={curveColor} vectorEffect="non-scaling-stroke" />
        ),
      )}
      {endDot ? (
        <RoundDot x={xScale(endDot.t)} y={yScale(endDot.remaining)} r={2.5} ring={1.5} ringColor={curveColor} color={segments.levelEstimated ? "var(--surface-card)" : curveColor} />
      ) : null}
      {now > x0 && now < x1 ? (
        <line x1={nowX} y1={PAD.t} x2={nowX} y2={PAD.t + PH} className="stroke-accent" strokeWidth={1} strokeDasharray="1 2" vectorEffect="non-scaling-stroke" opacity={0.7} />
      ) : null}
      {grid ? <GridOver grid={grid} xScale={xScale} yZero={yScale(0)} tint={tint} /> : null}
    </svg>
  );
}

/** The x range the chart spans: the window, else what was read. */
function chartXRange(series: BurndownSeries, now: number): { x0: number; x1: number } {
  const { windowStart, resetsAt, windowSeconds, samples } = series;
  const x0 = windowStart ?? samples[0]?.t ?? now - windowSeconds;
  const x1 = resetsAt ?? Math.max(now, samples[samples.length - 1]?.t ?? now);
  return { x0, x1 };
}

/* ------------------------------------------------- 5-hour windows on the week */

/** Prototype switch for the three drawings (docs/design/limits-chart-5h-windows.md §5.2).
    The publish stage keeps the chosen one and deletes this. */
const PROTO_GRID_KEY = "llvProto.limitsGrid";
type GridVariant = 1 | 2 | 3;

function protoGridVariant(): GridVariant {
  try {
    const value = globalThis.localStorage?.getItem(PROTO_GRID_KEY);
    return value === "2" ? 2 : value === "3" ? 3 : 1;
  } catch {
    return 1;
  }
}

/** Strip in the bottom inset, under the 0% line (variant 2). */
const STRIP_Y = 137;
const STRIP_H = 7;
/** Where a 5-hour hit sits: on the plot's top edge, or on the strip. */
const HIT_Y = PAD.t + 5;
/** Radius of a hit dot and of the card-coloured ring around it, in CSS px. */
const HIT_R = 3;
const HIT_RING = 1;
/** The cap that joins a window's two lines along the plot's top edge (variant 1). */
const CAP_H = 2.5;
const CAP_NOTCH = 2;
/** How near a pointer must be, in CSS px, for a drawn mark to take it: a 1-px
    window line, and a hit dot of radius 3 with room for a finger's error. */
const LINE_SLOP_PX = 1.5;
const DOT_SLOP_PX = 6;

/** One selectable stretch or mark of the weekly chart: a stretch of the
    5-hour grid, or, on a week with no 5-hour window, a weekly limit hit. */
export type PlotPart = GridSegment | { kind: "weekly-hit"; from: number; to: number; hit: LimitHit };

interface GridDrawing {
  variant: GridVariant;
  /** Null when the account reported no 5-hour window this week: only the weekly hits are drawn. */
  fiveHour: FiveHourGrid | null;
  hits: LimitHit[];
  segments: PlotPart[];
  selected: PlotPart | null;
  hatchId: string;
}

/** Whether variant 1 draws window `i`'s own start line: only where no window ended just before it. */
function drawsStartLine(windows: readonly { from: number; to: number }[], i: number): boolean {
  const previous = i > 0 ? windows[i - 1]! : null;
  return !previous || windows[i]!.from - previous.to > 60;
}

/** The strip's hatch: denser and heavier than the plot's, so 7 units of it still read as one. */
function stripHatchId(hatchId: string): string {
  return `${hatchId}-strip`;
}

function hitSource(hit: LimitHit): string {
  return hit.sources.length > 1 ? "both" : hit.sources[0] ?? "reading";
}

/** What lies under the curve: the hatch, the window lines or columns, and the selection. */
function GridUnder({ grid, xScale }: { grid: GridDrawing; xScale: (t: number) => number }) {
  const { variant, fiveHour, segments, selected, hatchId } = grid;
  const windows = segments.flatMap((segment) => (segment.kind === "window" ? [segment] : []));
  const noData = fiveHour?.noData ?? [];
  const column = (from: number, to: number) => ({ x: xScale(from), width: Math.max(0, xScale(to) - xScale(from)) });
  const capColumn = (from: number, to: number, ownStart: boolean) => {
    const { x, width } = column(from, to);
    const inset = ownStart ? 0 : Math.min(CAP_NOTCH, width / 2);
    return { x: x + inset, width: width - inset };
  };
  return (
    <g data-burndown-grid="">
      <defs>
        <pattern id={hatchId} patternUnits="userSpaceOnUse" width={4} height={4} patternTransform="rotate(45)">
          <line x1={0} y1={0} x2={0} y2={4} className="stroke-muted" strokeWidth={1} />
        </pattern>
        <pattern id={stripHatchId(hatchId)} patternUnits="userSpaceOnUse" width={2.6} height={2.6} patternTransform="rotate(45)">
          <line x1={0} y1={0} x2={0} y2={2.6} className="stroke-muted" strokeWidth={1.8} />
        </pattern>
      </defs>
      {variant !== 2 ? noData.map((span) => (
        <rect key={`n${span.from}`} data-burndown-nodata="" data-reason={span.reason} {...column(span.from, span.to)} y={PAD.t} height={PH} fill={`url(#${hatchId})`} />
      )) : null}
      {variant !== 2 && selected && selected.to > selected.from ? (
        <rect data-burndown-selected="" {...column(selected.from, selected.to)} y={PAD.t} height={PH} className="fill-accent" opacity={0.1} />
      ) : null}
      {variant === 1 ? windows.map((segment, i) => {
        const on = selected === segment;
        const line = (t: number, edge: "start" | "end") => (
          <line shapeRendering="crispEdges" data-burndown-line={edge} x1={xScale(t)} y1={PAD.t} x2={xScale(t)} y2={PAD.t + PH} className={on ? "stroke-accent" : "stroke-muted"} strokeWidth={1} vectorEffect="non-scaling-stroke" />
        );
        return (
          <g key={`w${segment.window.end}`} data-burndown-window="" data-from={segment.from} data-to={segment.to} data-selected={on ? "" : undefined}>
            {drawsStartLine(windows, i) || on ? line(segment.from, "start") : null}
            {line(segment.to, "end")}
            {/* The cap says which strips between two lines are windows; an idle stretch has none, and a window that
                shares its first line with the one before starts its cap past it, so two caps never run into one. */}
            <rect data-burndown-cap="" {...capColumn(segment.from, segment.to, drawsStartLine(windows, i))} y={PAD.t} height={CAP_H} className={on ? "fill-accent" : "fill-muted"} shapeRendering="crispEdges" />
          </g>
        );
      }) : null}
      {variant === 3 ? windows.map((segment, i) => {
        const on = selected === segment;
        return (
          <g key={`w${segment.window.end}`} data-burndown-window="" data-from={segment.from} data-to={segment.to} data-selected={on ? "" : undefined}>
            <rect {...column(segment.from, segment.to)} y={PAD.t} height={PH}
              className={on ? "fill-muted stroke-accent" : "fill-muted stroke-muted"} fillOpacity={i % 2 === 0 ? 0.22 : 0.1}
              shapeRendering="crispEdges" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          </g>
        );
      }) : null}
    </g>
  );
}

/** What lies over the curve: the strip (variant 2) and the limit-hit marks. */
function GridOver({ grid, xScale, yZero, tint }: { grid: GridDrawing; xScale: (t: number) => number; yZero: number; tint: string }) {
  const { variant, fiveHour, hits, segments, selected, hatchId } = grid;
  const hitY = variant === 2 ? STRIP_Y : HIT_Y;
  const strip = (from: number, to: number) => {
    const x = xScale(from) + 0.5;
    return { x, width: Math.max(0.5, xScale(to) - 0.5 - x), y: STRIP_Y, height: STRIP_H };
  };
  return (
    <g data-burndown-grid-over="">
      {variant === 2 ? (
        <>
          {(fiveHour?.noData ?? []).map((span) => (
            <rect key={`n${span.from}`} data-burndown-nodata="" data-reason={span.reason} {...strip(span.from, span.to)} fill={`url(#${stripHatchId(hatchId)})`} className="stroke-muted" shapeRendering="crispEdges" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          ))}
          {segments.map((segment) => segment.kind === "window" ? (
            <rect key={`w${segment.window.end}`} data-burndown-window="" data-from={segment.from} data-to={segment.to} data-selected={selected === segment ? "" : undefined}
              {...strip(segment.from, segment.to)} className="stroke-muted" shapeRendering="crispEdges" strokeWidth={1} vectorEffect="non-scaling-stroke"
              fill={tint} fillOpacity={0.25 + 0.6 * segment.window.usedPercent / 100} />
          ) : null)}
          {selected && selected.to > selected.from ? (
            <rect data-burndown-selected="" {...strip(selected.from, selected.to)} fill="none" className="stroke-accent" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
          ) : null}
        </>
      ) : null}
      {(fiveHour?.windows ?? []).flatMap((window) => window.hit ? [window.hit] : []).map((hit) => (
        <RoundDot key={`h${hit.at}`} data-burndown-hit="" data-hit-kind="5h" data-source={hitSource(hit)} x={xScale(hit.at)} y={hitY} r={HIT_R} ring={HIT_RING} ringColor="var(--surface-card)" color="var(--color-danger)" />
      ))}
      {hits.map((hit) => {
        const on = selected?.kind === "weekly-hit" && selected.hit === hit;
        return (
          <RoundDot key={`wh${hit.at}`} data-burndown-hit="" data-hit-kind="weekly" data-source={hitSource(hit)} data-selected={on ? "" : undefined} x={xScale(hit.at)} y={yZero} r={HIT_R}
            ring={on ? HIT_RING + 0.5 : HIT_RING} ringColor={on ? "var(--color-accent)" : "var(--surface-card)"} color="var(--color-danger)" />
        );
      })}
    </g>
  );
}

/** The span a window or stretch covers, in local time: the date is named
    once per calendar day and left out for today. */
function fmtSpan(from: number, to: number, now: number): string {
  const a = new Date(from * 1000);
  const b = new Date(to * 1000);
  if (sameCalendarDay(a, b)) {
    return sameCalendarDay(a, new Date(now * 1000)) ? `${clockOf(a)} – ${clockOf(b)}` : `${dayOf(a)}, ${clockOf(a)} – ${clockOf(b)}`;
  }
  return `${dayOf(a)}, ${clockOf(a)} – ${dayOf(b)}, ${clockOf(b)}`;
}

export type GridPopoverTone = "danger" | "warning" | "accent" | "muted" | "hollow";
export type GridPopoverState = "running" | "ended" | "hit" | "weekly-hit" | "no-readings" | "no-reset-moment" | "idle";

/** The popover of a selected stretch: status first, then what tells a hit's
    source, then where the stretch lies. Each fact is a line of its own, so a
    wrapped line never ends in a separator. No identifiers. */
export function gridPopover(t: TFunction, segment: PlotPart, weeklyHits: readonly LimitHit[], now: number): { state: GridPopoverState; tone: GridPopoverTone; lines: string[] } {
  const sources = (hit: LimitHit) => hit.sources.map((item) => t(item === "reading" ? "burndown.grid.sourceReading" : "burndown.grid.sourceProvider"));
  const hitLines = (key: "burndown.grid.hit" | "burndown.grid.weeklyHit", hit: LimitHit) => [t(key, { at: fmtReadingMoment(hit.at, now) }), ...sources(hit)];
  // A weekly hit on a week with no 5-hour window: the mark itself is what is selected.
  if (segment.kind === "weekly-hit") {
    return { state: "weekly-hit", tone: "danger", lines: hitLines("burndown.grid.weeklyHit", segment.hit) };
  }
  const weeklyHit = weeklyHits.find((hit) => hit.at >= segment.from && hit.at < segment.to) ?? null;
  const weeklyLines = weeklyHit ? hitLines("burndown.grid.weeklyHit", weeklyHit) : [];
  if (segment.kind === "window") {
    const window = segment.window;
    const running = now < window.endedAt;
    const early = window.endedAt < window.end;
    const where = [fmtSpan(window.start, running ? window.end : window.endedAt, now)];
    if (running) where.push(t("burndown.grid.endsIn", { eta: formatResetEta(window.end, now) }));
    else if (early) where.push(t("burndown.grid.endedEarly"));
    const status = window.hit
      ? hitLines("burndown.grid.hit", window.hit)
      : [t(running ? "burndown.grid.running" : "burndown.grid.used", { used: Math.round(window.usedPercent) })];
    const unread = window.firstReadingAt - window.start > GAP_S || Math.min(now, window.endedAt) - window.lastReadingAt > GAP_S;
    const left = 100 - window.usedPercent;
    const tone: GridPopoverTone = window.hit || weeklyHit || left <= 10 ? "danger" : left <= 30 ? "warning" : running ? "accent" : "muted";
    const state: GridPopoverState = window.hit ? "hit" : running ? "running" : "ended";
    const readings = unread && !window.hit && !weeklyHit ? [t("burndown.grid.readings", { span: fmtSpan(window.firstReadingAt, window.lastReadingAt, now) })] : [];
    return { state, tone, lines: [...weeklyLines, ...status, ...where, ...readings] };
  }
  const span = fmtSpan(segment.from, segment.to, now);
  const tone: GridPopoverTone = weeklyHit ? "danger" : "hollow";
  if (segment.kind === "idle") return { state: "idle", tone, lines: [...weeklyLines, t("burndown.grid.idle"), span] };
  const status = t(segment.reason === "no-readings" ? "burndown.grid.noReadings" : "burndown.grid.noResetMoment");
  if (weeklyHit) return { state: segment.reason, tone, lines: [...weeklyLines, status, span] };
  const note = segment.reason === "no-readings"
    ? t("burndown.grid.noReadingsNote")
    : t("burndown.grid.noResetMomentNote", { date: dayOf(new Date(segment.to * 1000)) });
  return { state: segment.reason, tone, lines: [status, span, note] };
}

const POPOVER_DOT: Record<GridPopoverTone, string> = {
  danger: "bg-danger",
  warning: "bg-warning",
  accent: "bg-accent",
  muted: "bg-muted",
  hollow: "border border-muted",
};

type PlotPoint = { x: number; y: number };

/** The y range a line covers between two x, or null where it does not run. */
function lineRange(line: readonly PlotPoint[], from: number, to: number): { min: number; max: number } | null {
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

/** Room kept between the popover and the curve or its end dot, in CSS px. */
const CURVE_CLEAR = 6;
const COLUMN_GAP = 6;
const POPOVER_MAX_W = 320;

/** Where a box goes in the plot: beside the selected column, on the side of the
    curve with room for it, and as near the column as the curve allows. Hiding
    the curve costs most, then distance from the column, then the even-pace
    line. All in one coordinate space, CSS px. Exported for its tests. */
export function popoverSpot({ size, column, area, curve, pace }: {
  size: { width: number; height: number };
  column: { left: number; right: number };
  /** The part of the plot a popover may take: between the hit marks and the strip or the frame. */
  area: { left: number; right: number; top: number; bottom: number };
  curve: readonly (readonly PlotPoint[])[];
  pace: readonly PlotPoint[];
}): { left: number; top: number; hidden: number; score: number } {
  const lefts: { left: number; distance: number }[] = [];
  for (let left = column.right + COLUMN_GAP; left + size.width <= area.right; left += 4) lefts.push({ left, distance: left - column.right });
  for (let left = column.left - COLUMN_GAP - size.width; left >= area.left; left -= 4) lefts.push({ left, distance: column.left - left - size.width });
  if (lefts.length === 0) {
    // Neither side holds it: over the column, which only a very narrow plot asks for.
    lefts.push({ left: Math.max(area.left, Math.min((column.left + column.right - size.width) / 2, area.right - size.width)), distance: 1_000 });
  }
  let best: { left: number; top: number; hidden: number; score: number } | null = null;
  for (const { left, distance } of lefts) {
    const runs = curve.flatMap((line) => lineRange(line, left - CURVE_CLEAR, left + size.width + CURVE_CLEAR) ?? []);
    const even = lineRange(pace, left, left + size.width);
    for (const top of [area.bottom - size.height, area.top]) {
      const covered = (run: { min: number; max: number }, clear: number) => Math.max(0, Math.min(top + size.height + clear, run.max) - Math.max(top - clear, run.min));
      // A level line has no height of its own, so touching it counts as a pixel at least.
      const touches = (run: { min: number; max: number }, clear: number) => run.max > top - clear && run.min < top + size.height + clear;
      const hidden = runs.reduce((sum, run) => sum + (touches(run, CURVE_CLEAR) ? 1 + covered(run, CURVE_CLEAR) : 0), 0);
      // Under the curve by default, so neighbouring stretches open at one height; over it when that spares the even-pace line.
      const score = hidden * 100 + distance + (top === area.top ? 8 : 0) + (even && touches(even, 0) ? 0.4 * covered(even, 0) : 0);
      if (!best || score < best.score) best = { left, top, hidden, score };
    }
  }
  return best!;
}

/** What the popover must keep clear of, in view-box units. */
export interface PopoverField { curve: PlotPoint[][]; pace: PlotPoint[]; top: number; bottom: number }

/** Places the measured bubble with {@link popoverSpot}, trying three widths
    and preferring the widest, so its lines wrap only when that keeps the curve clear. */
function placeBesideColumn(plot: HTMLElement | null, column: HTMLElement | null, field: PopoverField, bubble: HTMLElement): BubblePosition | null {
  if (!plot || !column) return null;
  const box = plot.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const col = column.getBoundingClientRect();
  const toPx = (point: PlotPoint) => ({ x: box.left + point.x / VB_W * box.width, y: box.top + point.y / VB_H * box.height });
  const curve = field.curve.map((line) => line.map(toPx));
  const pace = field.pace.map(toPx);
  const viewportWidth = globalThis.innerWidth || box.right;
  const area = {
    left: Math.max(8, box.left + 4),
    right: Math.min(viewportWidth - 8, box.right - 4),
    top: box.top + field.top / VB_H * box.height,
    bottom: box.top + field.bottom / VB_H * box.height,
  };
  // A fixed box shrinks to the room right of its left edge, so it is measured from the window's own edge.
  const previousLeft = bubble.style.left;
  bubble.style.left = "0px";
  let best: { left: number; top: number; score: number; maxWidth: number } | null = null;
  for (const wanted of [POPOVER_MAX_W, 240, 180]) {
    const maxWidth = Math.min(wanted, area.right - area.left);
    bubble.style.maxWidth = `${maxWidth}px`;
    const size = bubble.getBoundingClientRect();
    const spot = popoverSpot({ size, column: col, area, curve, pace });
    const score = spot.score + (POPOVER_MAX_W - wanted) / 10;
    if (!best || score < best.score) best = { left: spot.left, top: spot.top, score, maxWidth };
  }
  bubble.style.left = previousLeft;
  bubble.style.maxWidth = `${best!.maxWidth}px`;
  return { left: best!.left, top: best!.top, maxWidth: best!.maxWidth };
}

function GridPopover({ id, plotRef, columnRef, popover, field }: {
  id: string;
  plotRef: RefObject<HTMLDivElement | null>;
  columnRef: RefObject<HTMLDivElement | null>;
  popover: { state: GridPopoverState; tone: GridPopoverTone; lines: string[] };
  field: PopoverField;
}) {
  // A new function each render on purpose: the panel renders when the selection moves, and the bubble is placed again.
  const place = (bubble: HTMLElement) => placeBesideColumn(plotRef.current, columnRef.current, field, bubble);
  return (
    <TooltipBubble id={id} anchorRef={columnRef} place={place} className="rounded-md border border-border bg-raised px-2 py-1 text-[11px] leading-[15px] text-primary shadow-2">
      <span data-burndown-window-popover="" data-state={popover.state} data-tone={popover.tone} className="flex flex-col">
        {popover.lines.map((line, i) => i === 0 ? (
          <span key={i} data-line={1} className="flex items-center gap-1.5 font-semibold">
            <span aria-hidden className={`inline-block h-2 w-2 shrink-0 rounded-full ${POPOVER_DOT[popover.tone]}`} />
            <span className="text-balance">{line}</span>
          </span>
        ) : (
          <span key={i} data-line={i + 1} className="text-balance text-muted">{line}</span>
        ))}
      </span>
    </TooltipBubble>
  );
}

/** Legend keys for the grid, drawn as the chart draws each mark. */
function GridKey({ kind, variant, tint, hatchId }: { kind: "window" | "nodata" | "hit"; variant: GridVariant; tint: string; hatchId: string }) {
  return (
    <svg data-burndown-key={kind} width={14} height={8} viewBox="0 0 14 8" aria-hidden className="shrink-0">
      {kind === "hit" ? <circle cx={7} cy={4} r={3} className="fill-danger" /> : null}
      {kind === "nodata" ? <rect x={0.5} y={0.5} width={13} height={7} fill={`url(#${variant === 2 ? stripHatchId(hatchId) : hatchId})`} className="stroke-muted" strokeWidth={1} /> : null}
      {kind === "window" && variant === 1 ? (
        <>
          {/* On half pixels, so a 1-px line keeps the full strength it has on the chart. */}
          <line x1={1.5} y1={0} x2={1.5} y2={8} className="stroke-muted" strokeWidth={1} shapeRendering="crispEdges" />
          <line x1={12.5} y1={0} x2={12.5} y2={8} className="stroke-muted" strokeWidth={1} shapeRendering="crispEdges" />
          <rect x={1} y={0} width={12} height={3} className="fill-muted" shapeRendering="crispEdges" />
        </>
      ) : null}
      {kind === "window" && variant === 2 ? <rect x={0.5} y={0.5} width={13} height={7} className="stroke-muted" fill={tint} fillOpacity={0.6} /> : null}
      {kind === "window" && variant === 3 ? <rect x={0.5} y={0.5} width={13} height={7} className="fill-muted stroke-muted" fillOpacity={0.22} strokeWidth={1} /> : null}
    </svg>
  );
}

/** The series the panel draws when the history request failed or its payload
    carries no series for the account: the reading the account's own row shows,
    so the chart still says how much is left. */
function readingSeries(reading: EngineLimits | null, key: WindowKey, now: number): BurndownSeries {
  const live = reading?.[key] ?? null;
  const windowSeconds = live?.windowMinutes ? live.windowMinutes * 60 : WINDOW_SECONDS[key];
  return buildSeries([], [], live, now, windowSeconds, null, reading?.capturedAt ?? null);
}

/** A legend key drawn with the chart's own dash pattern: a border on a 12 px
    box renders solid however it is styled, so the key is a short SVG line. */
function LegendKey({ kind, color, dash, dot = false }: { kind: string; color: string; dash?: string; dot?: boolean }) {
  // Readings with no solid stretch between them are drawn as dots, so their key is a dot.
  if (dot) {
    return (
      <svg data-burndown-key={kind} width={14} height={4} viewBox="0 0 14 4" aria-hidden className="shrink-0">
        <circle cx={7} cy={2} r={2} fill={color} />
      </svg>
    );
  }
  return (
    <svg data-burndown-key={kind} width={14} height={4} viewBox="0 0 14 4" aria-hidden className="shrink-0">
      <line x1={0} y1={2} x2={14} y2={2} stroke={color} strokeWidth={dash === "4 3" ? 1.5 : 2} strokeDasharray={dash} opacity={dash === "4 3" ? 0.7 : undefined} />
    </svg>
  );
}

/** A legend mark with its word, never parted by a wrap. */
function LegendItem({ mark, text }: { mark: ReactNode; text: string }) {
  return <span className="flex items-center gap-1 whitespace-nowrap">{mark}{text}</span>;
}

/** Floating burndown panel for one account of one engine, anchored off the rail
    like the cleanup panel: ideal-pace vs remaining quota for the 5h and weekly
    windows. Any listed account opens it, active or not. The chart always draws;
    where history is missing, partial or stale the missing span is dashed. Opened
    from {@link LimitsFooter}; closed via ✕/Esc/outside click (owned by the
    caller). */
export function BurndownPanel({
  engine,
  label,
  plan,
  accountId,
  accountLabel,
  reading,
  sheet = false,
  onClose,
}: {
  engine: "claude" | "codex";
  label: string;
  plan: string | null;
  /** The account being charted; a history response stamped for any other
      account is discarded so a switch never charts the previous account. */
  accountId: string;
  accountLabel: string;
  /** The reading the account's footer line shows: the chart's fallback when
      the history request fails. */
  reading: EngineLimits | null;
  /** Always the bottom sheet: the phone's accounts screen has no rail to anchor beside. */
  sheet?: boolean;
  onClose: () => void;
}) {
  const { t, locale } = useLocale();
  const [data, setData] = useState<BurndownPayload | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<WindowKey | null>(null);
  const [now] = useState(() => Math.round(Date.now() / 1000));
  const [gridVariant] = useState(protoGridVariant);
  const [gridPick, setGridPick] = useState<number | null>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const hatchId = `burndown-hatch-${useId().replace(/[^a-zA-Z0-9_-]/gu, "")}`;
  const closeRef = useRef<HTMLButtonElement>(null);
  const who = `${label} · ${accountLabel}`;

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // One fetch per mount. LimitsFooter keys this panel by the charted account, so
  // another account remounts it and re-fetches with fresh state; the cleanup's
  // `alive` flag drops a response that arrives after that. The render-time
  // ownership gate below is the second guard for an in-flight account race.
  useEffect(() => {
    let alive = true;
    fetch(`/api/limits/history?engine=${engine}&account=${encodeURIComponent(accountId)}`)
      .then((res) => (res.ok ? (res.json() as Promise<BurndownPayload>) : Promise.reject(new Error(String(res.status)))))
      .then((json) => {
        if (alive) setData(json);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [engine, accountId]);

  const engineData = burndownForAccount(data, engine, accountId);
  const stampedForAccount = Boolean(data && (engine === "claude" ? data.claudeAccountId : data.codexAccountId) === accountId);
  // A response stamped for another account is treated as not-yet-loaded so a
  // stale-account curve never shows; the effect above will refetch.
  const ownershipPending = Boolean(data && !stampedForAccount);
  const loading = !failed && (!data || ownershipPending);
  // The weekly tab opens first, unless this plan reports no weekly window.
  const window: WindowKey = picked ?? (engineData?.weekly.windowUnreported && !engineData.session.windowUnreported ? "session" : "weekly");
  // Each tab is named by the horizon its own series carries, so a plan whose
  // "5h" window is really a weekly one is never labelled 5h (issue #606).
  const tabLabel = (key: WindowKey) => windowLabel(t, key, engineData ? engineData[key].windowSeconds / 60 : null);
  const series = loading ? null : engineData ? engineData[window] : readingSeries(reading, window, now);
  const tint = engineTintOf(engine).color;
  const segments = series && !series.windowUnreported ? burndownSegments(series, now) : null;
  const observed = segments?.kind === "fresh" || segments?.kind === "partial";
  const pace = series && observed ? computePace(series, now) : null;
  const idealDrawn = series !== null && series.windowStart !== null && series.resetsAt !== null;
  const atText = segments?.lastObservedAt != null ? fmtReadingMoment(segments.lastObservedAt, now) : "";

  const paceText = (() => {
    if (!pace) return null;
    if (pace.delta < -2) return t("burndown.fast", { pct: Math.round(-pace.delta) });
    if (pace.delta > 2) return t("burndown.slow", { pct: Math.round(pace.delta) });
    return t("burndown.even");
  })();
  const projectText = pace?.zeroCrossing ? t("burndown.emptyBy", { at: fmtMoment(pace.zeroCrossing, now) }) : null;
  const readout = (() => {
    if (!segments) return null;
    if (segments.kind === "none") return t("burndown.noReading");
    if (segments.kind === "reset") return t("burndown.resetSince", { at: atText });
    if (segments.kind === "stale") return t("burndown.leftEstimated", { pct: Math.round(segments.level ?? 0), at: atText });
    return t("burndown.left", { pct: Math.round(segments.level ?? 0) });
  })();
  /* The 5-hour grid and the weekly hits: the weekly tab of a panel read. A
     week with no 5-hour window (`fiveHour === null`) still draws its hits, each
     a selectable mark, and creates no window. */
  const panelSeries = window === "weekly" && series && !series.windowUnreported && series.fiveHour !== undefined && series.windowStart !== null && series.resetsAt !== null ? series : null;
  const panelRead = panelSeries !== null;
  const fiveHour = panelSeries?.fiveHour ?? null;
  const { x0: gridFrom, x1: gridTo } = series ? chartXRange(series, now) : { x0: now, x1: now };
  const gridHorizon = Math.min(now, gridTo);
  const gridHits = panelSeries?.hits ?? [];
  const gridParts: PlotPart[] = !panelRead ? []
    : fiveHour ? gridSegments(fiveHour, gridFrom, gridHorizon)
    : gridHits.map((hit) => ({ kind: "weekly-hit" as const, from: hit.at, to: hit.at, hit }));
  const picked5h = gridPick !== null && gridPick < gridParts.length ? gridPick : null;
  const selectedPart = picked5h !== null ? gridParts[picked5h]! : null;
  const gridDrawing: GridDrawing | null = panelRead && gridParts.length > 0
    ? { variant: gridVariant, fiveHour, hits: gridHits, segments: gridParts, selected: selectedPart, hatchId }
    : null;
  /** The segment the week is in now: the running window, else the last one. */
  const currentPart = (() => {
    const at = gridParts.findIndex((part) => now >= part.from && now < part.to);
    return at >= 0 ? at : gridParts.length - 1;
  })();
  const partAt = (clientX: number): number | null => {
    const rect = plotRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    const span = gridTo > gridFrom ? gridTo - gridFrom : 1;
    const clientXOf = (t: number) => rect.left + (PAD.l + (Math.max(gridFrom, Math.min(gridTo, t)) - gridFrom) / span * PW) / VB_W * rect.width;
    /* A drawn mark selects what it marks, nearest first: a weekly hit dot its
       hit, and in variant 1 a window's lines that window. An end line belongs
       to the window that ends there, which the half-open rule below would
       give to the stretch after it, or to nothing past a running window's end. */
    const windowsDrawn = gridParts.flatMap((part, index) => (part.kind === "window" ? [{ from: part.from, to: part.to, index }] : []));
    const marks: { at: number; slop: number; index: number }[] = gridParts.flatMap((part, index) => (part.kind === "weekly-hit" ? [{ at: part.from, slop: DOT_SLOP_PX, index }] : []));
    if (gridVariant === 1) {
      // Leave the middle half of even a narrow gap available for inspection.
      const lineSlop = (end: number, start: number) => start > end
        ? Math.min(LINE_SLOP_PX, (clientXOf(start) - clientXOf(end)) / 4)
        : LINE_SLOP_PX;
      windowsDrawn.forEach((drawn, i) => {
        const next = windowsDrawn[i + 1];
        const previous = windowsDrawn[i - 1];
        marks.push({ at: drawn.to, slop: next ? lineSlop(drawn.to, next.from) : LINE_SLOP_PX, index: drawn.index });
        if (drawsStartLine(windowsDrawn, i)) {
          marks.push({ at: drawn.from, slop: previous ? lineSlop(previous.to, drawn.from) : LINE_SLOP_PX, index: drawn.index });
        }
      });
    }
    let marked: { index: number; distance: number } | null = null;
    for (const mark of marks) {
      const distance = Math.abs(clientX - clientXOf(mark.at));
      if (distance <= mark.slop && (!marked || distance < marked.distance)) marked = { index: mark.index, distance };
    }
    if (marked) return marked.index;
    const at = gridFrom + ((clientX - rect.left) / rect.width * VB_W - PAD.l) / PW * span;
    const index = gridParts.findIndex((part) => at >= part.from && at < part.to);
    return index >= 0 ? index : null;
  };
  const columnStyle = selectedPart ? (() => {
    const span = gridTo > gridFrom ? gridTo - gridFrom : 1;
    const xOf = (at: number) => (PAD.l + (Math.max(gridFrom, Math.min(gridTo, at)) - gridFrom) / span * PW) / VB_W * 100;
    return { left: `${xOf(selectedPart.from)}%`, width: `${Math.max(0, xOf(selectedPart.to) - xOf(selectedPart.from))}%` };
  })() : null;
  const gridKey = (kind: "window" | "nodata" | "hit") => <GridKey kind={kind} variant={gridVariant} tint={tint} hatchId={hatchId} />;
  /* Where the popover may stand: under the hit marks on the top edge, over variant 2's strip and its dots, off the curve. */
  const popoverField: PopoverField | null = gridDrawing && series && segments ? (() => {
    const { x0, x1, xScale, yScale } = chartScales(series, now);
    const line = (samples: readonly LimitSample[]) => samples.map((sample) => ({ x: xScale(sample.t), y: yScale(sample.remaining) }));
    const { windowStart, resetsAt } = series;
    return {
      curve: [...segments.known, ...segments.estimated].map(line),
      pace: windowStart !== null && resetsAt !== null ? line([x0, x1].map((at) => ({ t: at, remaining: idealRemaining(windowStart, resetsAt, at) }))) : [],
      top: gridVariant === 2 ? PAD.t + 3 : HIT_Y + 4,
      bottom: gridVariant === 2 ? STRIP_Y - 4 : PAD.t + PH - 3,
    };
  })() : null;
  const onPlotKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (gridParts.length === 0) return;
    const last = gridParts.length - 1;
    const move: Record<string, (current: number | null) => number> = {
      ArrowLeft: (current) => (current === null ? currentPart : Math.max(0, current - 1)),
      ArrowRight: (current) => (current === null ? currentPart : Math.min(last, current + 1)),
      Home: () => 0,
      End: () => currentPart,
    };
    const step = move[event.key];
    if (step) {
      event.preventDefault();
      setGridPick((current) => step(current !== null && current <= last ? current : null));
      return;
    }
    // The first Escape closes the popover; the dialog's own handler takes the next one.
    if (event.key === "Escape" && picked5h !== null) {
      event.preventDefault();
      event.stopPropagation();
      setGridPick(null);
    }
  };

  const sinceText =
    engine === "claude" && (series?.samples.length ?? 0) < 2 && data?.historySince
      ? t("burndown.buildsFrom", { date: new Date(data.historySince).toLocaleDateString(locale === "uk" ? "uk-UA" : "en-US", { day: "numeric", month: "short" }) })
      : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-burndown-dialog=""
      aria-label={t("burndown.openAria", { engine: who })}
      tabIndex={-1}
      onKeyDown={(event) => {
        // An open window popover takes the first Escape, wherever focus is in the dialog.
        if (event.key === "Escape" && picked5h !== null) {
          event.stopPropagation();
          setGridPick(null);
          return;
        }
        handleOverlayEscape(event, onClose);
        // The phone sheet is modal: Tab cycles inside it rather than into the screen behind.
        if (sheet && event.key === "Tab" && !event.defaultPrevented) {
          const stops = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex='-1'])"));
          const first = stops[0];
          const last = stops[stops.length - 1];
          const active = document.activeElement;
          if (!first || !last) event.preventDefault();
          else if (event.shiftKey && (active === first || active === event.currentTarget)) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
        }
      }}
      className={`fixed ${Z.modal} flex flex-col border border-border bg-card shadow-2 ${sheet
        ? "inset-x-0 bottom-0 max-h-[85dvh] w-full overflow-y-auto rounded-t-[12px] border-b-0 pb-[env(safe-area-inset-bottom)]"
        : "bottom-3 left-1/2 w-[min(430px,calc(100vw-16px))] -translate-x-1/2 rounded-[12px] sm:absolute sm:bottom-1 sm:left-full sm:ml-2 sm:translate-x-0"}`}
    >
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="min-w-0 truncate text-[12.5px] font-bold" style={{ color: tint }}>{who}</span>
        <span className="text-[11px] text-muted">{t("burndown.title")}</span>
        {plan ? <span className="truncate text-[10px] text-muted">{plan}</span> : null}
        <div className="ml-auto flex items-center gap-1">
          <div className="flex rounded-[8px] border border-border p-0.5" role="tablist" aria-label={t("burndown.windowAria")}>
            {(["weekly", "session"] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={window === key}
                onClick={() => { setPicked(key); setGridPick(null); }}
                className={`rounded-[6px] px-2 py-0.5 text-[10.5px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${window === key ? "bg-sunken text-primary" : "text-muted hover:text-primary"}`}
              >
                {tabLabel(key)}
              </button>
            ))}
          </div>
          <button
            ref={closeRef}
            type="button"
            aria-label={t("burndown.close")}
            onClick={onClose}
            className="rounded-[6px] p-1 text-muted hover:bg-canvas hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      </header>
      <div className="px-3 py-2.5">
        {loading ? (
          <div className="py-6 text-center text-[12px] text-muted">{t("burndown.loading")}</div>
        ) : series?.windowUnreported ? (
          // A precise reason beats a blank chart: the engine reports no window
          // of this horizon at all, so no sampling will ever fill it.
          <div className="py-6 text-center text-[12px] text-muted">{t("burndown.windowUnreported", { window: tabLabel(window) })}</div>
        ) : series && segments ? (
          <>
            {gridDrawing ? (
              <div
                ref={plotRef}
                data-burndown-plot=""
                role="group"
                tabIndex={0}
                aria-label={t(fiveHour ? "burndown.grid.aria" : "burndown.grid.hitsAria")}
                aria-describedby={selectedPart ? popoverId : undefined}
                className="relative touch-pan-y rounded-[4px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                onFocus={() => setGridPick((current) => current ?? currentPart)}
                onKeyDown={onPlotKey}
                onPointerDown={(event) => {
                  const index = partAt(event.clientX);
                  if (index !== null) setGridPick(index);
                }}
                onPointerMove={(event) => {
                  // A mouse hovers; a finger selects while it is down and drags.
                  if (event.pointerType !== "mouse" && event.buttons === 0) return;
                  const index = partAt(event.clientX);
                  if (index !== null || event.pointerType === "mouse") setGridPick(index);
                }}
                onPointerLeave={(event) => {
                  if (event.pointerType === "mouse") setGridPick(null);
                }}
              >
                <BurndownChart series={series} segments={segments} tint={tint} now={now} grid={gridDrawing} />
                {columnStyle ? <div ref={columnRef} aria-hidden data-burndown-column="" className="pointer-events-none absolute top-0 h-full" style={columnStyle} /> : null}
                {selectedPart && popoverField ? (
                  <GridPopover id={popoverId} plotRef={plotRef} columnRef={columnRef} popover={gridPopover(t, selectedPart, gridHits, now)} field={popoverField} />
                ) : null}
              </div>
            ) : (
              <BurndownChart series={series} segments={segments} tint={tint} now={now} />
            )}
            {/* One row from the left edge. When it wraps, it wraps between the curve's keys and the windows' keys. */}
            <div data-burndown-legend="" className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-muted">
              {[
                [
                  idealDrawn ? <LegendItem key="ideal" mark={<LegendKey kind="ideal" color="var(--color-muted)" dash="4 3" />} text={t("burndown.ideal")} /> : null,
                  segments.estimated.length > 0 ? <LegendItem key="estimated" mark={<LegendKey kind="estimated" color={tint} dash="2 3" />} text={t("burndown.estimated")} /> : null,
                  segments.known.length > 0 ? <LegendItem key="actual" mark={<LegendKey kind="actual" color={tint} dot={segments.known.every((run) => run.length < 2)} />} text={t("burndown.actual")} /> : null,
                ],
                [
                  gridDrawing?.fiveHour ? <LegendItem key="window" mark={gridKey("window")} text={t("burndown.grid.keyWindow")} /> : null,
                  gridDrawing?.fiveHour && gridDrawing.fiveHour.noData.length > 0 ? <LegendItem key="nodata" mark={gridKey("nodata")} text={t("burndown.grid.keyNoData")} /> : null,
                  gridDrawing && (gridHits.length > 0 || gridDrawing.fiveHour?.windows.some((item) => item.hit)) ? <LegendItem key="hit" mark={gridKey("hit")} text={t("burndown.grid.keyHit")} /> : null,
                ],
              ].map((keys, i) => keys.some(Boolean) ? <span key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1">{keys}</span> : null)}
            </div>
            <div data-burndown-readout="" className="mt-2 text-[11.5px] font-semibold text-primary">
              {readout}
              {paceText ? <span className="ml-1 font-semibold">· {paceText}</span> : null}
              {projectText ? <span className="ml-1 font-normal text-muted">· {projectText}</span> : null}
            </div>
            {failed ? <div className="mt-1 text-[11px] text-muted">{t("burndown.failed")}</div> : null}
            {sinceText ? <div className="mt-1 text-[11px] text-muted">{sinceText}</div> : null}
            {window === "weekly" && series.fiveHour === null ? <div data-burndown-grid-note="" className="mt-1 text-[11px] text-muted">{t("burndown.grid.unreported")}</div> : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
