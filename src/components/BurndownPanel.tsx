"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode, type RefObject } from "react";

import { buildSeries, burndownForAccount, burndownSegments, computePace, GAP_S, gridSegments, WINDOW_SECONDS, type BurndownSegments, type GridSegment, type PaceProjection, type WindowKey } from "@/lib/burndown";
import type { MonthPayload } from "@/lib/burndownMonth";
import { getLocale, useLocale, type TFunction } from "@/lib/i18n";
import { handleOverlayEscape } from "@/lib/overlay";
import type { BurndownPayload, BurndownSeries, EngineLimits, FiveHourGrid, LimitHit, LimitSample } from "@/lib/types";

import { axisMarks, centredInside, chartXRange, idealSamples, labelSpot, levelAt, linePoints, lineRange, pathOf, PLOT_H, PLOT_W, plotScale, rangeScale, type PlotBox, type PlotPoint, type PlotScale } from "./burndownPlot";
import { X } from "./icons";
import { formatResetEta, windowLabel } from "./rateLimit";
import { TooltipBubble, type BubblePosition } from "./TooltipBubble";
import { engineTintOf } from "./utils";
import { Z } from "@/components/layers";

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

/** The moment a limit runs out, as the chart's label and the sentence below it
    both write it: always with its date on the week, and with the clock alone on
    a window that ends today. One unbreakable phrase. */
function fmtMoment(unix: number, now: number, dated: boolean): string {
  const d = new Date(unix * 1000);
  return !dated && sameCalendarDay(d, new Date(now * 1000)) ? clockOf(d) : `${dayOf(d)}${NBSP}${clockOf(d)}`;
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

/* ------------------------------------------------- 5-hour windows on the week */

/** Width of the curve, in CSS px like every size below, and of the thinner projection. */
const LINE_W = 2;
const PROJECTION_W = 1.5;
/** The dot on the last reading, and the card-coloured ring that parts a dot from the lines under it. */
const DOT_R = 3.5;
const HIT_R = 3;
const DOT_RING = 1.5;
/** The ring a projection ends in: hollow, for nothing has happened there yet. */
const END_R = 3.5;
const END_W = 1.5;
/** The tick at a window's start, standing on the 0% edge. */
const TICK_H = 7;
/** The nearest a tick's middle comes to the plot's sides, so the frame never swallows it. */
const TICK_SIDE = 3.5;
/** How near a pointer must be, in CSS px, for a weekly hit's dot to take it: its radius and room for a finger's error. */
const DOT_SLOP_PX = 6;
/** The even-pace line: a quiet solid hairline, so only the projection is dashed. */
const IDEAL_COLOR = "color-mix(in srgb, var(--color-muted) 60%, var(--surface-card))";
/** Wide apart and thin, yet 3:1 on the card in both schemes. */
const HATCH_OPACITY = 0.75;

/** One selectable stretch or mark of the weekly chart: a stretch of the
    5-hour grid, or, on a week with no 5-hour window, a weekly limit hit. */
export type PlotPart = GridSegment | { kind: "weekly-hit"; from: number; to: number; hit: LimitHit };

interface GridDrawing {
  /** Null when the account reported no 5-hour window this week: only the weekly hits are drawn. */
  fiveHour: FiveHourGrid | null;
  hits: LimitHit[];
  segments: PlotPart[];
  selected: PlotPart | null;
  hatchId: string;
}

/** The projection as the chart shows it: its end, and the words on that end. */
interface Forecast {
  projection: PaceProjection;
  text: string;
}

/** The projection's own line: from the last reading to where it ends. A limit already spent has none. */
function projectedLine(forecast: Forecast | null): LimitSample[][] {
  if (!forecast || forecast.projection.kind === "spent") return [];
  const { from, at, remaining } = forecast.projection;
  return [[from, { t: at, remaining }]];
}

function hitSource(hit: LimitHit): string {
  return hit.sources.length > 1 ? "both" : hit.sources[0] ?? "reading";
}

function Dot({ at, r, color, hollow = false, ...data }: { at: PlotPoint; r: number; color: string; hollow?: boolean } & Record<`data-${string}`, string | undefined>) {
  return (
    <>
      <circle cx={at.x} cy={at.y} r={r + DOT_RING} fill="var(--surface-card)" data-burndown-ring="" />
      <circle {...data} cx={at.x} cy={at.y} r={hollow ? r - 0.75 : r} fill={hollow ? "var(--surface-card)" : color} stroke={hollow ? color : undefined} strokeWidth={hollow ? 1.5 : undefined} />
    </>
  );
}

function HatchPattern({ id }: { id: string }) {
  return (
    <pattern id={id} patternUnits="userSpaceOnUse" width={6} height={6} patternTransform="rotate(45)">
      <line x1={0.5} y1={0} x2={0.5} y2={6} className="stroke-muted" strokeWidth={1} opacity={HATCH_OPACITY} />
    </pattern>
  );
}

type WindowPart = Extract<GridSegment, { kind: "window" }>;
type PlotDot = { at: PlotPoint; r: number };

/** Where a tick at a window's start stands across the plot: on a whole pixel, clear of the frame. */
function tickX(scale: PlotScale, segment: WindowPart): number {
  return Math.max(TICK_SIDE, Math.min(scale.width - TICK_SIDE, Math.round(scale.x(segment.from)) + 0.5));
}

/** What lies under the curve: the hatch and the selected stretch. */
function GridUnder({ grid, scale }: { grid: GridDrawing; scale: PlotScale }) {
  const { fiveHour, selected, hatchId } = grid;
  const column = (from: number, to: number) => ({ x: scale.x(from), width: Math.max(0, scale.x(to) - scale.x(from)), y: 0, height: scale.height });
  return (
    <g data-burndown-grid="">
      {(fiveHour?.noData ?? []).map((span) => (
        <rect key={`n${span.from}`} data-burndown-nodata="" data-reason={span.reason} {...column(span.from, span.to)} fill={`url(#${hatchId})`} />
      ))}
      {selected && selected.to > selected.from ? <rect data-burndown-selected="" {...column(selected.from, selected.to)} className="fill-accent" opacity={0.2} /> : null}
    </g>
  );
}

/** One tick per window, where it starts. On a week already at 0% they stand on the curve lying along that edge. */
function windowTicks(grid: GridDrawing, scale: PlotScale, line: LimitSample[]): { segment: WindowPart; box: PlotBox }[] {
  return grid.segments.filter((segment): segment is WindowPart => segment.kind === "window").map((segment) => {
    const level = levelAt(line, segment.from);
    const foot = scale.height - (level !== null && scale.height - scale.y(level) < LINE_W ? LINE_W : 0);
    return { segment, box: { left: tickX(scale, segment) - 0.5, top: foot - TICK_H, width: 1, height: TICK_H } };
  });
}

function WindowTick({ segment, box, on }: { segment: WindowPart; box: PlotBox; on: boolean }) {
  const x = box.left + box.width / 2;
  return (
    <line data-burndown-window="" data-from={segment.from} data-to={segment.to} data-selected={on ? "" : undefined}
      x1={x} x2={x} y1={box.top} y2={box.top + box.height} className={on ? "stroke-accent" : "stroke-muted"} strokeWidth={1} />
  );
}

/** The middle of the ring a projection ends in, held whole inside the plot. */
function projectionEnd(scale: PlotScale, { at, remaining }: PaceProjection): PlotPoint {
  return scale.hold(at, remaining, END_R);
}

/** The curve's continuation at the observed pace, to where it runs out or the week resets: a
    dashed line thinner than the curve, in one colour from its first dash to its last. It leans
    towards the text colour, which keeps its few pixels 3:1 on the card in both schemes. */
function Projection({ forecast, scale, color, now }: { forecast: Forecast; scale: PlotScale; color: string; now: PlotPoint | null }) {
  const { projection } = forecast;
  if (projection.kind === "spent") return null;
  const ring = projectionEnd(scale, projection);
  /* It runs from the dot on now to its ring at the levels themselves: near 100% the plot's edge holds
     those two lower than the level, and the line stays on the edge with the curve. */
  const [start, last] = linePoints(scale, [projection.from, { t: projection.at, remaining: projection.remaining }], PROJECTION_W) as [PlotPoint, PlotPoint];
  const from = { x: now?.x ?? start.x, y: start.y };
  const to = projection.kind === "lasts" ? { x: ring.x, y: last.y } : ring;
  const drawn = `color-mix(in srgb, var(--color-primary) 20%, ${color})`;
  return (
    <g data-burndown-projection={projection.kind}>
      <path data-burndown-projected="" d={pathOf([from, to])} fill="none" stroke={drawn} strokeWidth={PROJECTION_W} strokeDasharray="4 4" />
      <circle data-burndown-projection-end="" cx={ring.x} cy={ring.y} r={END_R - END_W / 2} fill="var(--surface-card)" stroke={drawn} strokeWidth={END_W} />
    </g>
  );
}

/** Limit hits of this week on the curve, at the level it had at that moment: 5-hour windows first, then the week. */
function hitDots(grid: GridDrawing, scale: PlotScale, line: LimitSample[]): (PlotDot & { hit: LimitHit; kind: "5h" | "weekly"; level: number })[] {
  const dot = (hit: LimitHit, kind: "5h" | "weekly", unread: number) => {
    const level = levelAt(line, hit.at) ?? unread;
    return { hit, kind, level, at: scale.hold(hit.at, level, HIT_R + DOT_RING), r: HIT_R };
  };
  return [
    // A window that opened before the week may have been used up before it too.
    ...(grid.fiveHour?.windows ?? []).flatMap((window) => window.hit && window.hit.at >= scale.x0 ? [dot(window.hit, "5h", 100)] : []),
    ...grid.hits.map((hit) => dot(hit, "weekly", 0)),
  ];
}

function HitMarks({ dots, selected, scale }: { dots: ReturnType<typeof hitDots>; selected: PlotPart | null; scale: PlotScale }) {
  return (
    <g>
      {dots.map(({ hit, kind, level, at, r }) => {
        const on = kind === "weekly" && selected?.kind === "weekly-hit" && selected.hit === hit;
        const halo = on ? scale.hold(hit.at, level, r + 2 * DOT_RING) : null;
        return (
          <g key={`${kind}${hit.at}`}>
            {halo ? <circle cx={halo.x} cy={halo.y} r={r + 2 * DOT_RING} className="fill-accent" /> : null}
            <Dot data-burndown-hit="" data-hit-kind={kind} data-source={hitSource(hit)} data-selected={on ? "" : undefined} at={at} r={r} color="var(--color-danger)" />
          </g>
        );
      })}
    </g>
  );
}

/** Measured size of an element, read before paint and again when `key` changes. */
function useSize(key: string, fallback: { width: number; height: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(fallback);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const read = () => {
      const { width, height } = element.getBoundingClientRect();
      if (width > 0 && height > 0) setSize((held) => (held.width === width && held.height === height ? held : { width, height }));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [key]);
  return [ref, size] as const;
}

/** Room a day's name needs under the plot; today's, cut short by the week's end or start, leans into the plot instead. */
const DAY_W = 34;
const TODAY_W = 24;
const TODAY_HALF = 15;

/** Days under the plot, or hours on a 5-hour window. A name that does not fit its day is left out. */
function PlotAxis({ scale, now }: { scale: PlotScale; now: number }) {
  return (
    <>
      {axisMarks(scale.x0, scale.x1).map((mark) => {
        const left = scale.x(mark.from);
        const right = scale.x(mark.to);
        const today = mark.kind === "day" && now >= mark.from && now < mark.to;
        const middle = (left + right) / 2;
        const centre = mark.kind === "hour" ? scale.x(mark.at) : today ? Math.max(TODAY_HALF, Math.min(scale.width - TODAY_HALF, middle)) : middle;
        const fits = mark.kind === "day" ? right - left >= (today ? TODAY_W : DAY_W) : mark.at >= scale.x0 && centre >= DAY_W / 2 && centre <= scale.width - DAY_W / 2;
        const d = new Date(mark.at * 1000);
        return (
          <span key={mark.at}>
            {mark.at > scale.x0 ? <span aria-hidden className="absolute top-0 h-1 w-px bg-strong" style={{ left: scale.x(mark.at) }} /> : null}
            {fits ? (
              <span data-burndown-day="" data-today={today ? "" : undefined} className={`absolute top-1 -translate-x-1/2 whitespace-nowrap text-[10px] leading-3 tabular-nums ${today ? "font-semibold text-primary" : "text-muted"}`} style={{ left: centre }}>
                {mark.kind === "day" ? `${d.toLocaleDateString(bcp47(), { weekday: "short" })} ${d.getDate()}` : clockOf(d)}
              </span>
            ) : null}
          </span>
        );
      })}
    </>
  );
}

/** The plot: the remaining-quota curve from 100% at the top edge to 0% at the
    bottom edge, its projection with the moment it ends on, the even-pace line,
    and the week's 5-hour windows. What was observed is solid; what the chart has
    to assume (a gap in the history, the span since the last reading, a window
    nobody has read yet) is dotted. Drawn in CSS pixels of the measured panel. */
function BurndownPlot({ series, segments, tint, now, grid, forecast, plotRef, interaction, children }: {
  series: BurndownSeries;
  segments: BurndownSegments;
  tint: string;
  now: number;
  grid: GridDrawing | null;
  forecast: Forecast | null;
  plotRef: RefObject<HTMLDivElement | null>;
  /** The handlers of a plot whose stretches can be selected, or null. */
  interaction: HTMLAttributes<HTMLDivElement> | null;
  children: ReactNode;
}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const [frameRef, frame] = useSize("plot", { width: PLOT_W, height: PLOT_H });
  const [labelRef, labelSize] = useSize(forecast?.text ?? "", { width: 88, height: 9 });
  const scale = plotScale(series, now, frame.width);
  const { width, height } = scale;
  const curveColor = paceColor(segments.level ?? 100, tint);
  const line = [...segments.known, ...segments.estimated].flat().sort((a, b) => a.t - b.t);
  const projected = projectedLine(forecast);
  const ideal = linePoints(scale, idealSamples(series, scale), 1);
  const lastSample = series.samples[series.samples.length - 1] ?? null;
  const last = segments.level === null ? null : { t: segments.levelEstimated ? now : lastSample?.t ?? now, remaining: segments.level };
  /* At 0% the curve's own end is now, and a dot there would read as one more limit hit. */
  const nowDot = last && (segments.levelEstimated || last.remaining > 0) ? { at: scale.hold(last.t, last.remaining, DOT_R + DOT_RING), r: DOT_R } : null;
  // In a week's first hour the whole curve lies behind the dot on now, and only a speck of it would show beside the dot.
  const behindNow = (run: LimitSample[]) => nowDot !== null && run.length > 1 && run[0]!.t <= scale.x0 && linePoints(scale, run, LINE_W).every((point) => Math.hypot(point.x - nowDot.at.x, point.y - nowDot.at.y) < 2 * DOT_R);
  const hits = grid ? hitDots(grid, scale, line) : [];
  const end = forecast ? projectionEnd(scale, forecast.projection) : null;
  const lines = [...segments.known, ...segments.estimated, ...projected].map((samples) => linePoints(scale, samples, LINE_W));
  const dots: PlotDot[] = [...hits, ...(nowDot ? [nowDot] : []), ...(end && projected.length > 0 ? [{ at: end, r: END_R }] : [])].map(({ at, r }) => ({ at, r }));
  const ticks = grid ? windowTicks(grid, scale, line) : [];

  // What is left at the reset is a level, so it stands in the plot by its point when there is room; a moment stands under its point, in a row of its own below the days.
  const middle = Math.floor(height / 2) + 0.5;
  const beside = forecast?.projection.kind === "lasts" && end ? labelSpot({
    size: labelSize, point: end, r: END_R, width, height, lines,
    faint: [ideal, [{ x: 0, y: middle }, { x: width, y: middle }]],
    marks: [
      ...ticks.map(({ box }) => box), ...dots.map(({ at, r }) => ({ left: at.x - r, top: at.y - r, width: 2 * r, height: 2 * r })),
      ...(grid?.fiveHour?.noData ?? []).map((span) => ({ left: scale.x(span.from), top: 0, width: scale.x(span.to) - scale.x(span.from), height })),
    ],
  }) : null;
  const onAxis = forecast !== null && beside === null;
  const spot = beside ?? (end ? { left: centredInside(end.x, labelSize.width, 0, width), top: 19 } : null);
  // Its box is as tall as its digits, so the room kept round it is the room the eye sees.
  const label = forecast && spot ? (
    <div ref={labelRef} data-burndown-forecast="" className="pointer-events-none absolute w-max whitespace-nowrap text-[11px] font-semibold leading-[9px] text-primary" style={spot}>
      {forecast.text}
    </div>
  ) : null;

  return (
    <div className="flex gap-1.5">
      {/* The scale's ends, level with the plot's edges. */}
      <div aria-hidden className="relative w-7 shrink-0 text-right text-[10px] leading-none tabular-nums text-muted" style={{ height }}>
        <span className="absolute right-0 top-0">100%</span>
        <span className="absolute right-0 top-1/2 -translate-y-1/2">50%</span>
        <span className="absolute bottom-0 right-0">0%</span>
      </div>
      <div className="min-w-0 flex-1">
        <div
          ref={plotRef}
          data-burndown-plot={interaction ? "" : undefined}
          className="relative touch-pan-y rounded-[4px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          style={{ height }}
          {...interaction}
        >
          <div ref={frameRef} className="absolute inset-0">
            <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="block h-full w-full overflow-hidden" role="img">
              <defs>
                <clipPath id={`${id}-clip`}><rect x={0} y={0} width={width} height={height} /></clipPath>
                {grid ? <HatchPattern id={grid.hatchId} /> : null}
              </defs>
              <g clipPath={`url(#${id}-clip)`} data-burndown-clip="">
                {grid ? <GridUnder grid={grid} scale={scale} /> : null}
                <line x1={0} y1={middle} x2={width} y2={middle} className="stroke-border" strokeWidth={1} />
                {/* The frame lies on the plot's own edges: its top is 100% and its bottom is 0%. */}
                <rect data-burndown-frame="" x={0.5} y={0.5} width={width - 1} height={height - 1} className="fill-none stroke-border" strokeWidth={1} />
                {ideal.length > 0 ? <path data-burndown-ideal="" d={pathOf(ideal)} fill="none" stroke={IDEAL_COLOR} strokeWidth={1} /> : null}
                {segments.estimated.map((pair, i) => (
                  <path key={`e${i}`} data-burndown-estimated="" d={pathOf(linePoints(scale, pair, LINE_W))} fill="none" stroke={curveColor} strokeWidth={LINE_W} strokeDasharray="2 3" />
                ))}
                {forecast ? <Projection forecast={forecast} scale={scale} color={curveColor} now={nowDot?.at ?? null} /> : null}
                {segments.known.map((run, i) => behindNow(run) ? null :
                  run.length > 1 ? (
                    <path key={`k${i}`} data-burndown-known="" d={pathOf(linePoints(scale, run, LINE_W))} fill="none" stroke={curveColor} strokeWidth={LINE_W} strokeLinejoin="round" />
                  ) : (
                    <circle key={`k${i}`} data-burndown-known="" cx={scale.hold(run[0].t, run[0].remaining, 2).x} cy={scale.hold(run[0].t, run[0].remaining, 2).y} r={2} fill={curveColor} />
                  ),
                )}
                {/* Red belongs to a limit hit, so on a red curve now is neutral. */}
                {nowDot ? <Dot {...nowDot} color={(segments.level ?? 100) <= 10 ? "var(--color-primary)" : curveColor} hollow={segments.levelEstimated} data-burndown-now="" /> : null}
                {grid ? <HitMarks dots={hits} selected={grid.selected} scale={scale} /> : null}
                {grid ? ticks.map(({ segment, box }) => <WindowTick key={segment.window.end} segment={segment} box={box} on={grid.selected === segment} />) : null}
              </g>
            </svg>
          </div>
          {onAxis ? null : label}
          {children}
        </div>
        <div className={`relative ${onAxis ? "h-[30px]" : "h-[18px]"}`} data-burndown-axis="">
          <PlotAxis scale={scale} now={now} />
          {onAxis ? label : null}
        </div>
      </div>
    </div>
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

/** The popover of a selected stretch: status first, then a provider's refusal
    if one marked the hit, then where the stretch lies. Each fact is a line of its own, so a
    wrapped line never ends in a separator. No identifiers. */
export function gridPopover(t: TFunction, segment: PlotPart, weeklyHits: readonly LimitHit[], now: number): { state: GridPopoverState; tone: GridPopoverTone; lines: string[] } {
  // A hit read at 100% says no more than its own first line; a refusal is a fact of its own.
  const refusal = (hit: LimitHit) => hit.sources.includes("provider-event") ? [t("burndown.grid.sourceProvider")] : [];
  const hitLines = (key: "burndown.grid.hit" | "burndown.grid.weeklyHit", hit: LimitHit) => [t(key, { at: fmtReadingMoment(hit.at, now) }), ...refusal(hit)];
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

/** Room kept between the popover and the curve or its end dot, in CSS px. */
const CURVE_CLEAR = 6;
const COLUMN_GAP = 6;
/** What standing over its own column costs a popover, in px of distance from it. */
const OVER_COLUMN = 160;
const POPOVER_MAX_W = 320;

/** Where a box goes in the plot: beside the selected column, on the side of the
    curve with room for it, and as near the column as the curve allows. Hiding
    the curve costs most, then distance from the column, then the even-pace
    line. All in one coordinate space, CSS px. Exported for its tests. */
export function popoverSpot({ size, column, area, curve, pace, keep = [] }: {
  size: { width: number; height: number };
  column: { left: number; right: number };
  /** The part of the plot a popover may take. */
  area: { left: number; right: number; top: number; bottom: number };
  curve: readonly (readonly PlotPoint[])[];
  pace: readonly PlotPoint[];
  /** Boxes it may not cover: the label on the projection. */
  keep?: readonly PlotBox[];
}): { left: number; top: number; hidden: number; score: number } {
  const lefts: { left: number; distance: number }[] = [];
  for (let left = column.right + COLUMN_GAP; left + size.width <= area.right; left += 4) lefts.push({ left, distance: left - column.right });
  for (let left = column.left - COLUMN_GAP - size.width; left >= area.left; left -= 4) lefts.push({ left, distance: column.left - left - size.width });
  /* Over the column, clear of the curve: only when neither side holds it without hiding the curve. */
  const middle = (column.left + column.right - size.width) / 2;
  for (let left = area.left; left + size.width <= area.right; left += 4) {
    if (left < column.right + COLUMN_GAP && left + size.width > column.left - COLUMN_GAP) lefts.push({ left, distance: OVER_COLUMN + Math.abs(left - middle) });
  }
  if (lefts.length === 0) lefts.push({ left: area.left, distance: OVER_COLUMN });
  let best: { left: number; top: number; hidden: number; score: number } | null = null;
  for (const { left, distance } of lefts) {
    const runs = curve.flatMap((line) => lineRange(line, left - CURVE_CLEAR, left + size.width + CURVE_CLEAR) ?? []);
    const even = lineRange(pace, left, left + size.width);
    for (const top of [area.bottom - size.height, area.top]) {
      const covered = (run: { min: number; max: number }, clear: number) => Math.max(0, Math.min(top + size.height + clear, run.max) - Math.max(top - clear, run.min));
      // A level line has no height of its own, so touching it counts as a pixel at least.
      const touches = (run: { min: number; max: number }, clear: number) => run.max > top - clear && run.min < top + size.height + clear;
      const labels = keep.reduce((sum, box) => {
        const wide = Math.min(left + size.width, box.left + box.width) - Math.max(left, box.left);
        return sum + (wide > -COLUMN_GAP && touches({ min: box.top, max: box.top + box.height }, COLUMN_GAP) ? 1 + covered({ min: box.top, max: box.top + box.height }, COLUMN_GAP) : 0);
      }, 0);
      const hidden = labels + runs.reduce((sum, run) => sum + (touches(run, CURVE_CLEAR) ? 1 + covered(run, CURVE_CLEAR) : 0), 0);
      // Under the curve by default, so neighbouring stretches open at one height; over it when that spares the even-pace line.
      const score = hidden * 100 + distance + (top === area.top ? 8 : 0) + (even && touches(even, 0) ? 0.4 * covered(even, 0) : 0);
      if (!best || score < best.score) best = { left, top, hidden, score };
    }
  }
  return best!;
}

/** What the popover must keep clear of, on a plot of the size it is placed on. */
type PopoverField = (width: number, height: number) => { curve: PlotPoint[][]; pace: PlotPoint[]; floor: number };

/** Places the measured bubble with {@link popoverSpot}, trying three widths
    and preferring the widest, so its lines wrap only when that keeps the curve clear. */
function placeBesideColumn(plot: HTMLElement | null, column: HTMLElement | null, field: PopoverField, bubble: HTMLElement): BubblePosition | null {
  if (!plot || !column) return null;
  const box = plot.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const col = column.getBoundingClientRect();
  const toPx = (point: PlotPoint) => ({ x: box.left + point.x, y: box.top + point.y });
  const drawn = field(box.width, box.height);
  const curve = drawn.curve.map((line) => line.map(toPx));
  const pace = drawn.pace.map(toPx);
  const label = plot.querySelector("[data-burndown-forecast]")?.getBoundingClientRect();
  const keep = label ? [label] : [];
  const viewportWidth = globalThis.innerWidth || box.right;
  const area = {
    left: Math.max(8, box.left + 4),
    right: Math.min(viewportWidth - 8, box.right - 4),
    top: box.top + 4,
    bottom: box.bottom - 4 - drawn.floor,
  };
  // A fixed box shrinks to the room right of its left edge, so it is measured from the window's own edge.
  const previousLeft = bubble.style.left;
  bubble.style.left = "0px";
  let best: { left: number; top: number; score: number; maxWidth: number } | null = null;
  for (const wanted of [POPOVER_MAX_W, 240, 180]) {
    const maxWidth = Math.min(wanted, area.right - area.left);
    bubble.style.maxWidth = `${maxWidth}px`;
    const size = bubble.getBoundingClientRect();
    const spot = popoverSpot({ size, column: col, area, curve, pace, keep });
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
function GridKey({ kind, hatchId }: { kind: "window" | "nodata" | "hit"; hatchId: string }) {
  return (
    <svg data-burndown-key={kind} width={16} height={10} viewBox="0 0 16 10" aria-hidden className="shrink-0">
      {kind === "hit" ? <circle cx={8} cy={5} r={HIT_R} className="fill-danger" /> : null}
      {kind === "nodata" ? <rect width={16} height={10} fill={`url(#${hatchId})`} /> : null}
      {kind === "window" ? (
        <>
          <line x1={0} y1={9.5} x2={16} y2={9.5} className="stroke-border" strokeWidth={1} />
          {[3.5, 11.5].map((x) => <line key={x} x1={x} y1={10 - TICK_H} x2={x} y2={10} className="stroke-muted" strokeWidth={1} />)}
        </>
      ) : null}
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
      <line x1={0} y1={2} x2={14} y2={2} stroke={color} strokeWidth={kind === "ideal" ? 1 : 2} strokeDasharray={dash} />
    </svg>
  );
}

/** A legend mark with its word, never parted by a wrap. */
function LegendItem({ mark, text }: { mark: ReactNode; text: string }) {
  return <span className="flex items-center gap-1 whitespace-nowrap">{mark}{text}</span>;
}

/** The month is loaded only while its tab is open. The response names its
    owner even when this panel was reopened during the request. */
function MonthView({ engine, accountId, tint, hatchId }: Pick<MonthPayload, "engine" | "accountId"> & { tint: string; hatchId: string }) {
  const { t } = useLocale();
  const [data, setData] = useState<MonthPayload | "failed" | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/limits/history?engine=${engine}&account=${encodeURIComponent(accountId)}&view=month`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const month: MonthPayload = await response.json();
        if (!controller.signal.aborted) setData(month.engine === engine && month.accountId === accountId ? month : "failed");
      })
      .catch(() => { if (!controller.signal.aborted) setData("failed"); });
    return () => controller.abort();
  }, [engine, accountId]);

  if (!data || data === "failed") {
    return <div className="py-6 text-center text-xs text-muted">{t(data ? "burndown.failed" : "burndown.loading")}</div>;
  }
  return <MonthChart data={data} tint={tint} hatchId={hatchId} />;
}

function MonthChart({ data, tint, hatchId }: { data: MonthPayload; tint: string; hatchId: string }) {
  const { t } = useLocale();
  const { from, to, windows, gaps } = data;
  const [ref, { width }] = useSize("month", { width: PLOT_W, height: PLOT_H });
  const compact = width < 510;
  const height = compact ? 144 : PLOT_H;
  const scale = rangeScale(from, to, width, height);
  const { x } = scale;
  const past = "var(--color-muted)";
  const ink = `color-mix(in srgb, var(--color-primary) 20%, ${tint})`;
  const current = windows.find((week) => week.current);
  const day = (at: number) => dayOf(new Date(at * 1000));
  const dates: number[] = [];
  const monday = new Date(from * 1000);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() + (8 - monday.getDay()) % 7);
  for (; monday.getTime() < to * 1000; monday.setDate(monday.getDate() + 7)) {
    const at = monday.getTime() / 1000;
    if (x(at) >= 26 && x(at) <= width - 26) dates.push(at);
  }
  const reset = (early: boolean) => early ? "var(--color-warning)" : past;
  const columns = compact ? "grid-cols-[minmax(0,1.4fr)_1fr_54px]" : "grid-cols-[142px_1fr_54px_2.8fr]";
  const row = `grid items-center gap-x-2 px-1.5 ${columns}`;
  return (
    <div className="text-xs tabular-nums">
      <div className="flex gap-2 text-[11px] leading-none text-muted">
        <div className="flex w-8 flex-col justify-between text-right" style={{ height }}><span>100%</span><span>50%</span><span>0%</span></div>
        <div ref={ref} className="min-w-0 flex-1">
          <svg width={width} height={height} role="img" aria-label={t("burndown.month.chart")}>
            <defs><HatchPattern id={hatchId} /></defs>
            {current ? <rect x={x(current.start)} width={x(current.end) - x(current.start)} height={height} fill={tint} opacity={0.09} /> : null}
            {gaps.map((gap) => <rect key={gap.from} data-burndown-nodata="" x={x(gap.from)} width={x(gap.to) - x(gap.from)} height={height} fill={`url(#${hatchId})`} />)}
            {[0.5, height / 2, height - 0.5].map((y) => <line key={y} x2={width} y1={y} y2={y} className="stroke-border" />)}
            {windows.map((week) => {
              const color = week.current ? ink : past;
              const stroke = week.current ? 2.25 : 1.6;
              const { last } = week;
              return (
                <g key={week.start}>
                  {week.reset && week.end >= from && week.end <= to ? (
                    <line data-month-reset={week.early ? "early" : "planned"} x1={x(week.end)} x2={x(week.end)} y2={height}
                      stroke={reset(week.early)} strokeWidth={1.5} strokeDasharray={week.early ? "4 3" : undefined} />
                  ) : null}
                  {week.runs.map((run) => run.length === 1 ? (
                    <Dot key={run[0]!.t} at={scale.hold(run[0]!.t, run[0]!.remaining, 3.5)} r={2} color={color} />
                  ) : (
                    <path key={run[0]!.t} d={pathOf(linePoints(scale, run, stroke))} stroke={color} strokeWidth={stroke} strokeLinejoin="round" fill="none" />
                  ))}
                  {week.exhaustedAt !== null && week.exhaustedAt >= from ? (
                    <Dot at={scale.hold(week.exhaustedAt, 0, 5)} r={DOT_R} color="var(--color-danger)" data-burndown-hit="" />
                  ) : week.current && last.t >= from && last.remaining > 0 ? <Dot at={scale.hold(last.t, last.remaining, 5)} r={DOT_R} color={ink} /> : null}
                </g>
              );
            })}
          </svg>
          <div className="relative h-6">
            {dates.map((at) => <span key={at} className="absolute top-1.5 -translate-x-1/2" style={{ left: x(at) }}>{day(at)}</span>)}
          </div>
        </div>
      </div>
      <div className="mb-2 mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted">
        {current ? <LegendItem mark={<LegendKey kind="current" color={ink} />} text={t("burndown.month.current")} /> : null}
        {windows.some((week) => !week.current) ? <LegendItem mark={<LegendKey kind="past" color={past} />} text={t("burndown.month.past")} /> : null}
        {[false, true].map((early) => windows.some((week) => week.reset && week.early === early) ? (
          <LegendItem key={String(early)} mark={<svg width="8" height="12" aria-hidden><line x1="4" x2="4" y2="12" stroke={reset(early)} strokeWidth="1.5" strokeDasharray={early ? "4 3" : undefined} /></svg>}
            text={t(early ? "burndown.month.earlyKey" : "burndown.month.reset")} />
        ) : null)}
        {gaps.length ? <LegendItem mark={<GridKey kind="nodata" hatchId={hatchId} />} text={t("burndown.grid.keyNoData")} /> : null}
      </div>
      {windows.length ? <div className={`${row} border-t border-border py-1 text-[11px] text-muted`}>
        <span>{t("burndown.month.week")}</span><span className="col-span-2 text-right">{t("burndown.month.used")}</span>
      </div> : null}
      {windows.slice().reverse().map((week) => {
        const used = Math.round(100 - week.remaining);
        const hit = week.exhaustedAt !== null;
        const color = hit ? "var(--color-danger)" : week.current ? ink : past;
        const { last } = week;
        const note = week.exhaustedAt !== null ? t("burndown.month.hit", { at: fmtMoment(week.exhaustedAt, to, true) })
          : week.incomplete ? t("burndown.month.last", { pct: Math.round(last.remaining), at: fmtReadingMoment(last.t, to) })
          : t("burndown.month.left", { pct: 100 - used });
        return (
          <div key={week.start} data-month-row="" className={`${row} rounded-md py-1 leading-4 ${week.current ? "font-semibold" : ""}`}
            style={week.current ? { background: `color-mix(in srgb, ${tint} 9%, transparent)` } : undefined}>
            <span>{day(week.start)} – {day(week.end)}</span>
            <span className="h-1.5 overflow-hidden rounded-full bg-border"><span className="block h-full" style={{ width: `${used}%`, background: color }} /></span>
            <span className="text-right">{t("burndown.month.spent", { pct: used })}</span>
            <span className={`flex flex-wrap gap-x-1 font-normal text-muted ${compact ? "col-span-3" : ""}`}>
              <span className={hit ? "font-semibold text-danger" : ""}>{note}</span>
              {week.incomplete && !hit ? <span>{t("burndown.month.unknown")}</span> : null}
              {week.current && week.end > last.t ? <span>· {t("burndown.month.until", { at: fmtMoment(week.end, to, true) })}</span> : null}
              {week.early ? <span>· {t("burndown.month.early")}</span> : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** Floating burndown panel for one account of one engine, anchored off the rail
    like the cleanup panel: ideal-pace vs remaining quota for the 5h and weekly
    windows. Any listed account opens it, active or not. The chart always draws;
    where history is missing, partial or stale the missing span is dashed. Opened
    from the panel an account's line opens; closed via ✕/Esc/outside click (owned
    by the caller). */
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
  const [picked, setPicked] = useState<WindowKey | "month" | null>(null);
  const [now] = useState(() => Math.round(Date.now() / 1000));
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

  // One fetch per mount. EngineAccountLines keys this panel by the charted account, so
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
  const window = picked ?? (engineData?.weekly.windowUnreported && !engineData.session.windowUnreported ? "session" : "weekly");
  // Each tab is named by the horizon its own series carries, so a plan whose
  // "5h" window is really a weekly one is never labelled 5h (issue #606).
  const tabLabel = (key: WindowKey | "month") => key === "month" ? t("burndown.month") : windowLabel(t, key, engineData ? engineData[key].windowSeconds / 60 : null);
  const series = loading || window === "month" ? null : engineData ? engineData[window] : readingSeries(reading, window, now);
  const tint = engineTintOf(engine).color;
  const segments = series && !series.windowUnreported ? burndownSegments(series, now) : null;
  const observed = segments?.kind === "fresh" || segments?.kind === "partial";
  const pace = series && observed ? computePace(series, now) : null;
  const idealDrawn = series !== null && series.windowStart !== null && series.resetsAt !== null;
  const atText = segments?.lastObservedAt != null ? fmtReadingMoment(segments.lastObservedAt, now) : "";

  const paceText = (() => {
    // With nothing left there is no pace to keep.
    if (!pace || pace.projection?.kind === "spent") return null;
    if (pace.delta < -2) return t("burndown.fast", { pct: Math.round(-pace.delta) });
    if (pace.delta > 2) return t("burndown.slow", { pct: Math.round(pace.delta) });
    return t("burndown.even");
  })();
  /* The projection's moment is written once here: the label on the chart and the sentence below take this text. */
  const projection = pace?.projection ?? null;
  const momentText = projection && projection.kind !== "lasts" ? fmtMoment(projection.at, now, series !== null && series.windowSeconds > 2 * 86_400) : null;
  const leftThen = projection ? Math.round(projection.remaining) : 0;
  const projectText = !projection ? null
    : projection.kind === "lasts" ? t("burndown.lasts", { pct: leftThen })
    : t(projection.kind === "spent" ? "burndown.spent" : "burndown.emptyBy", { at: momentText! });
  const forecast: Forecast | null = projection ? {
    projection,
    text: projection.kind === "lasts" ? t("burndown.leftAtReset", { pct: leftThen }) : projection.kind === "spent" ? projectText! : momentText!,
  } : null;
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
    ? { fiveHour, hits: gridHits, segments: gridParts, selected: selectedPart, hatchId }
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
    const at = gridFrom + (clientX - rect.left) / rect.width * span;
    // A weekly hit has no width of its own: the nearest one within a finger's error takes the pointer.
    const slop = DOT_SLOP_PX / rect.width * span;
    const hits = gridParts.flatMap((part, index) => (part.kind === "weekly-hit" ? [{ index, distance: Math.abs(at - part.from) }] : []));
    const nearest = hits.filter((hit) => hit.distance <= slop).sort((a, b) => a.distance - b.distance)[0];
    if (nearest) return nearest.index;
    const index = gridParts.findIndex((part) => at >= part.from && at < part.to);
    return index >= 0 ? index : null;
  };
  const columnStyle = selectedPart ? (() => {
    const span = gridTo > gridFrom ? gridTo - gridFrom : 1;
    const xOf = (at: number) => (Math.max(gridFrom, Math.min(gridTo, at)) - gridFrom) / span * 100;
    return { left: `${xOf(selectedPart.from)}%`, width: `${Math.max(0, xOf(selectedPart.to) - xOf(selectedPart.from))}%` };
  })() : null;
  const gridKey = (kind: "window" | "nodata" | "hit") => <GridKey kind={kind} hatchId={hatchId} />;
  /* A dashed span the hatch already covers is explained by the hatch's key. */
  const estimatedAlone = segments !== null && segments.estimated.some(([a, b]) => !(fiveHour?.noData ?? []).some((span) => span.from <= a.t && span.to >= b.t));
  const popoverField: PopoverField = (width, height) => {
    if (!series || !segments) return { curve: [], pace: [], floor: 0 };
    const scale = plotScale(series, now, width, height);
    const lines = [...segments.known, ...segments.estimated, ...projectedLine(forecast)];
    return { curve: lines.map((line) => linePoints(scale, line, LINE_W)), pace: linePoints(scale, idealSamples(series, scale), 1), floor: TICK_H };
  };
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
        : window === "month" ? "bottom-3 left-1/2 max-h-[calc(100dvh-24px)] w-[calc(100vw-16px)] -translate-x-1/2 rounded-[12px] sm:absolute sm:bottom-1 sm:left-full sm:ml-2 sm:w-[min(636px,calc(100vw-100%-16px))] sm:translate-x-0"
        : "bottom-3 left-1/2 w-[min(430px,calc(100vw-16px))] -translate-x-1/2 rounded-[12px] sm:absolute sm:bottom-1 sm:left-full sm:ml-2 sm:translate-x-0"}`}
    >
      <header className={`flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 ${sheet ? "max-[365px]:flex-wrap max-[365px]:gap-y-1" : ""}`}>
        <span className="min-w-0 truncate text-[12.5px] font-bold" style={{ color: tint }}>{who}</span>
        <span className="hidden text-[11px] text-muted sm:inline">{t("burndown.title")}</span>
        {plan ? <span className="truncate text-[10px] text-muted">{plan}</span> : null}
        <div className={`ml-auto flex shrink-0 items-center gap-1 ${sheet ? "max-[365px]:w-full max-[365px]:justify-between" : ""}`}>
          <div className="flex rounded-[8px] border border-border p-0.5" role="tablist" aria-label={t("burndown.windowAria")}>
            {(["weekly", "session", "month"] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={window === key}
                onClick={() => { setPicked(key); setGridPick(null); }}
                className={`${sheet ? "min-h-11 min-w-11" : ""} whitespace-nowrap rounded-[6px] px-2 py-1 text-[11.5px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${window === key ? "bg-sunken text-primary" : "text-muted hover:text-primary"}`}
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
            className={`grid place-items-center rounded-[6px] p-1 text-muted hover:bg-canvas hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${sheet ? "size-11" : ""}`}
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      </header>
      <div className={`px-3 py-2.5 ${window === "month" ? "overflow-y-auto overscroll-contain" : ""}`}>
        {window === "month" ? (
          <MonthView key={`${engine}:${accountId}`} engine={engine} accountId={accountId} tint={tint} hatchId={hatchId} />
        ) : loading ? (
          <div className="py-6 text-center text-[12px] text-muted">{t("burndown.loading")}</div>
        ) : series?.windowUnreported ? (
          // A precise reason beats a blank chart: the engine reports no window
          // of this horizon at all, so no sampling will ever fill it.
          <div className="py-6 text-center text-[12px] text-muted">{t("burndown.windowUnreported", { window: tabLabel(window) })}</div>
        ) : series && segments ? (
          <>
            <BurndownPlot
              series={series} segments={segments} tint={tint} now={now} grid={gridDrawing} forecast={forecast} plotRef={plotRef}
              interaction={gridDrawing ? {
                role: "group",
                tabIndex: 0,
                "aria-label": t(fiveHour ? "burndown.grid.aria" : "burndown.grid.hitsAria"),
                "aria-describedby": selectedPart ? popoverId : undefined,
                onFocus: () => setGridPick((current) => current ?? currentPart),
                onKeyDown: onPlotKey,
                onPointerDown: (event) => {
                  const index = partAt(event.clientX);
                  if (index !== null) setGridPick(index);
                },
                onPointerMove: (event) => {
                  // A mouse hovers; a finger selects while it is down and drags.
                  if (event.pointerType !== "mouse" && event.buttons === 0) return;
                  const index = partAt(event.clientX);
                  if (index !== null || event.pointerType === "mouse") setGridPick(index);
                },
                onPointerLeave: (event) => {
                  if (event.pointerType === "mouse") setGridPick(null);
                },
              } : null}
            >
              {columnStyle ? <div ref={columnRef} aria-hidden data-burndown-column="" className="pointer-events-none absolute top-0 h-full" style={columnStyle} /> : null}
              {selectedPart ? (
                <GridPopover id={popoverId} plotRef={plotRef} columnRef={columnRef} popover={gridPopover(t, selectedPart, gridHits, now)} field={popoverField} />
              ) : null}
            </BurndownPlot>
            {/* Only what the drawing does not say itself: with windows on the chart the curve is named by the sentence below, and the projection by its own label. */}
            <div data-burndown-legend="" className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-muted">
              {!gridDrawing?.fiveHour && segments.known.length > 0 ? <LegendItem mark={<LegendKey kind="actual" color={tint} dot={segments.known.every((run) => run.length < 2)} />} text={t("burndown.actual")} /> : null}
              {estimatedAlone ? <LegendItem mark={<LegendKey kind="estimated" color={tint} dash="2 3" />} text={t("burndown.estimated")} /> : null}
              {idealDrawn ? <LegendItem mark={<LegendKey kind="ideal" color={IDEAL_COLOR} />} text={t("burndown.ideal")} /> : null}
              {gridDrawing?.fiveHour && gridDrawing.fiveHour.windows.length > 0 ? <LegendItem mark={gridKey("window")} text={t("burndown.grid.keyWindow")} /> : null}
              {gridDrawing?.fiveHour && gridDrawing.fiveHour.noData.length > 0 ? <LegendItem mark={gridKey("nodata")} text={t("burndown.grid.keyNoData")} /> : null}
              {gridDrawing && (gridHits.length > 0 || gridDrawing.fiveHour?.windows.some((item) => item.hit && item.hit.at >= gridFrom)) ? <LegendItem mark={gridKey("hit")} text={t("burndown.grid.keyHit")} /> : null}
            </div>
            <div data-burndown-readout="" className="mt-2 text-[11.5px] font-semibold text-primary">
              {readout}
              {paceText ? <span className="ml-1 font-semibold">·{NBSP}{paceText}</span> : null}
              {projectText ? <span className="ml-1 font-normal text-muted">·{NBSP}{projectText}</span> : null}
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
