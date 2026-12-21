"use client";

import { useCallback, useEffect, useId, useRef, useState, type RefObject } from "react";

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

/** The SVG plot: ideal even-pace diagonal (dashed, muted) vs the remaining-quota
    curve, with a "now" marker. What was observed is drawn solid; what the chart
    has to assume (a gap in the history, the span since the last reading, a
    window nobody has read yet) is drawn dashed, in the same colour. Stretches to
    the panel width; non-scaling strokes keep the lines crisp. */
function BurndownChart({ series, segments, tint, now, grid = null }: { series: BurndownSeries; segments: BurndownSegments; tint: string; now: number; grid?: GridDrawing | null }) {
  const { windowStart, resetsAt, samples } = series;
  const { x0, x1 } = chartXRange(series, now);
  const span = x1 > x0 ? x1 - x0 : 1;
  const xScale = (t: number) => PAD.l + (Math.max(x0, Math.min(x1, t)) - x0) / span * PW;
  const yScale = (pct: number) => PAD.t + LEVEL_INSET + (100 - Math.max(0, Math.min(100, pct))) / 100 * (PH - 2 * LEVEL_INSET);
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
    <svg viewBox={`0 0 ${VB_W} ${VB_H}`} preserveAspectRatio="none" className="h-[150px] w-full" role="img" data-proto-grid-variant={grid ? grid.variant : undefined}>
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
        <circle cx={xScale(endDot.t)} cy={yScale(endDot.remaining)} r={2.5} fill={segments.levelEstimated ? "var(--surface-card)" : curveColor} stroke={curveColor} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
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

function hitSource(hit: LimitHit): string {
  return hit.sources.length > 1 ? "both" : hit.sources[0] ?? "reading";
}

/** What lies under the curve: the hatch, the window lines or columns, and the selection. */
function GridUnder({ grid, xScale }: { grid: GridDrawing; xScale: (t: number) => number }) {
  const { variant, fiveHour, segments, selected, hatchId } = grid;
  const windows = segments.flatMap((segment) => (segment.kind === "window" ? [segment] : []));
  const noData = fiveHour?.noData ?? [];
  const column = (from: number, to: number) => ({ x: xScale(from), width: Math.max(0, xScale(to) - xScale(from)) });
  return (
    <g data-burndown-grid="">
      <defs>
        <pattern id={hatchId} patternUnits="userSpaceOnUse" width={4} height={4} patternTransform="rotate(45)">
          <line x1={0} y1={0} x2={0} y2={4} className="stroke-muted" strokeWidth={1} />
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
            <rect key={`n${span.from}`} data-burndown-nodata="" data-reason={span.reason} {...strip(span.from, span.to)} fill={`url(#${hatchId})`} />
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
        <circle key={`h${hit.at}`} data-burndown-hit="" data-hit-kind="5h" data-source={hitSource(hit)} cx={xScale(hit.at)} cy={hitY} r={3} className="fill-danger" stroke="var(--surface-card)" strokeWidth={1} />
      ))}
      {hits.map((hit) => {
        const on = selected?.kind === "weekly-hit" && selected.hit === hit;
        return (
          <circle key={`wh${hit.at}`} data-burndown-hit="" data-hit-kind="weekly" data-source={hitSource(hit)} data-selected={on ? "" : undefined} cx={xScale(hit.at)} cy={yZero} r={3}
            className="fill-danger" stroke={on ? "var(--color-accent)" : "var(--surface-card)"} strokeWidth={on ? 1.5 : 1} />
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

/** The popover of a selected stretch: status first, at most three lines, no identifiers. */
export function gridPopover(t: TFunction, segment: PlotPart, weeklyHits: readonly LimitHit[], now: number): { state: GridPopoverState; tone: GridPopoverTone; lines: string[] } {
  const source = (hit: LimitHit) => hit.sources.map((item) => t(item === "reading" ? "burndown.grid.sourceReading" : "burndown.grid.sourceProvider")).join(", ");
  // A weekly hit on a week with no 5-hour window: the mark itself is what is selected.
  if (segment.kind === "weekly-hit") {
    return { state: "weekly-hit", tone: "danger", lines: [t("burndown.grid.weeklyHit", { at: fmtReadingMoment(segment.hit.at, now), source: source(segment.hit) })] };
  }
  const weeklyHit = weeklyHits.find((hit) => hit.at >= segment.from && hit.at < segment.to) ?? null;
  const weeklyLine = weeklyHit ? t("burndown.grid.weeklyHit", { at: fmtReadingMoment(weeklyHit.at, now), source: source(weeklyHit) }) : null;
  if (segment.kind === "window") {
    const window = segment.window;
    const running = now < window.endedAt;
    const early = window.endedAt < window.end;
    const span = fmtSpan(window.start, running ? window.end : window.endedAt, now);
    const where = running
      ? t("burndown.grid.endsIn", { span, eta: formatResetEta(window.end, now) })
      : early ? t("burndown.grid.endedEarly", { span }) : span;
    const status = window.hit
      ? t("burndown.grid.hit", { at: fmtReadingMoment(window.hit.at, now), source: source(window.hit) })
      : t(running ? "burndown.grid.running" : "burndown.grid.used", { used: Math.round(window.usedPercent) });
    const unread = window.firstReadingAt - window.start > GAP_S || Math.min(now, window.endedAt) - window.lastReadingAt > GAP_S;
    const left = 100 - window.usedPercent;
    const tone: GridPopoverTone = window.hit || weeklyHit || left <= 10 ? "danger" : left <= 30 ? "warning" : running ? "accent" : "muted";
    const state: GridPopoverState = window.hit ? "hit" : running ? "running" : "ended";
    if (weeklyLine) return { state, tone, lines: [weeklyLine, status, where] };
    if (window.hit) return { state, tone, lines: [status, where] };
    return { state, tone, lines: unread ? [status, where, t("burndown.grid.readings", { span: fmtSpan(window.firstReadingAt, window.lastReadingAt, now) })] : [status, where] };
  }
  const span = fmtSpan(segment.from, segment.to, now);
  const tone: GridPopoverTone = weeklyHit ? "danger" : "hollow";
  if (segment.kind === "idle") {
    const status = t("burndown.grid.idle");
    return { state: "idle", tone, lines: weeklyLine ? [weeklyLine, status, span] : [status, span] };
  }
  const status = t(segment.reason === "no-readings" ? "burndown.grid.noReadings" : "burndown.grid.noResetMoment");
  if (weeklyLine) return { state: segment.reason, tone, lines: [weeklyLine, status, span] };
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

/** Beside the selected column, inside the plot and clear of the hit marks on
    its top edge, so it never covers the readout or the header. */
function placeBesideColumn(plot: HTMLElement | null, column: HTMLElement | null, bubble: HTMLElement): BubblePosition | null {
  if (!plot || !column) return null;
  const area = plot.getBoundingClientRect();
  const col = column.getBoundingClientRect();
  const maxWidth = Math.max(120, Math.min(240, area.width - 8));
  bubble.style.maxWidth = `${maxWidth}px`;
  const box = bubble.getBoundingClientRect();
  const right = col.right + 6;
  const leftSide = col.left - 6 - box.width;
  const inside = (x: number) => Math.max(area.left + 4, Math.min(x, area.right - 4 - box.width));
  const left = right + box.width <= area.right - 4 ? right : leftSide >= area.left + 4 ? leftSide : inside(col.left + col.width / 2 - box.width / 2);
  const viewportWidth = globalThis.innerWidth || area.right;
  return { left: Math.max(8, Math.min(left, viewportWidth - box.width - 8)), top: area.top + 14, maxWidth };
}

function GridPopover({ id, plotRef, columnRef, popover, selectedKey }: {
  id: string;
  plotRef: RefObject<HTMLDivElement | null>;
  columnRef: RefObject<HTMLDivElement | null>;
  popover: { state: GridPopoverState; tone: GridPopoverTone; lines: string[] };
  selectedKey: string;
}) {
  // The key re-places the bubble when the selection moves.
  const place = useCallback((bubble: HTMLElement) => (selectedKey ? placeBesideColumn(plotRef.current, columnRef.current, bubble) : null), [plotRef, columnRef, selectedKey]);
  return (
    <TooltipBubble id={id} anchorRef={columnRef} place={place} className="rounded-md border border-border bg-raised px-2 py-1 text-[11px] leading-[15px] text-primary shadow-2">
      <span data-burndown-window-popover="" data-state={popover.state} data-tone={popover.tone} className="flex flex-col gap-0.5">
        {popover.lines.map((line, i) => i === 0 ? (
          <span key={i} data-line={1} className="flex items-center gap-1.5 font-semibold">
            <span aria-hidden className={`inline-block h-2 w-2 shrink-0 rounded-full ${POPOVER_DOT[popover.tone]}`} />
            <span>{line}</span>
          </span>
        ) : (
          <span key={i} data-line={i + 1} className="text-muted">{line}</span>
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
      {kind === "nodata" ? <rect x={0.5} y={0.5} width={13} height={7} fill={`url(#${hatchId})`} className="stroke-muted" strokeWidth={1} /> : null}
      {kind === "window" && variant === 1 ? (
        <>
          <line x1={2} y1={0} x2={2} y2={8} className="stroke-muted" strokeWidth={1} />
          <line x1={12} y1={0} x2={12} y2={8} className="stroke-muted" strokeWidth={1} />
        </>
      ) : null}
      {kind === "window" && variant === 2 ? <rect x={0.5} y={1} width={13} height={6} className="stroke-muted" fill={tint} fillOpacity={0.6} /> : null}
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
                {selectedPart ? (
                  <GridPopover id={popoverId} plotRef={plotRef} columnRef={columnRef} popover={gridPopover(t, selectedPart, gridHits, now)} selectedKey={`${picked5h}:${selectedPart.from}`} />
                ) : null}
              </div>
            ) : (
              <BurndownChart series={series} segments={segments} tint={tint} now={now} />
            )}
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[10px] text-muted">
              <span className="flex items-center gap-1">
                {idealDrawn ? (
                  <>
                    <LegendKey kind="ideal" color="var(--color-muted)" dash="4 3" />
                    {t("burndown.ideal")}
                  </>
                ) : null}
              </span>
              <span className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
                {segments.estimated.length > 0 ? (
                  <span className="flex items-center gap-1">
                    <LegendKey kind="estimated" color={tint} dash="2 3" />
                    {t("burndown.estimated")}
                  </span>
                ) : null}
                {segments.known.length > 0 ? (
                  <span className="flex items-center gap-1">
                    <LegendKey kind="actual" color={tint} dot={segments.known.every((run) => run.length < 2)} />
                    {t("burndown.actual")}
                  </span>
                ) : null}
                {gridDrawing?.fiveHour ? (
                  <span className="flex items-center gap-1">
                    <GridKey kind="window" variant={gridVariant} tint={tint} hatchId={hatchId} />
                    {t("burndown.grid.keyWindow")}
                  </span>
                ) : null}
                {gridDrawing?.fiveHour && gridDrawing.fiveHour.noData.length > 0 ? (
                  <span className="flex items-center gap-1">
                    <GridKey kind="nodata" variant={gridVariant} tint={tint} hatchId={hatchId} />
                    {t("burndown.grid.keyNoData")}
                  </span>
                ) : null}
                {gridDrawing && (gridHits.length > 0 || gridDrawing.fiveHour?.windows.some((item) => item.hit)) ? (
                  <span className="flex items-center gap-1">
                    <GridKey kind="hit" variant={gridVariant} tint={tint} hatchId={hatchId} />
                    {t("burndown.grid.keyHit")}
                  </span>
                ) : null}
              </span>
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
